// The LittleBulls API for AI agents: one table of tools, served as REST at /api/v1 and as an MCP server at /api/mcp.
// Market tools need no sign-in. Account tools need an access key (made in Settings, or through OAuth), which says
// what it may do and which portfolios it may touch. Everything an agent changes is written to the portfolio's history
// with its name, and to the key's own activity list.
import { createHash, randomBytes } from 'node:crypto'
import { addAlert, addOrder, addPlan, analytics, canAfford, cancelOrder, ended, hydrate, marketOrder, marketable, round8, stopPlan, summary, uid, type Portfolio, type Side } from '../src/engine.ts'
import { EXCHANGES, exchange, fractional, matches } from '../src/markets.ts'

export type Doc = Record<string, any>
/** A document store: Firestore in production, a Map in tests. `update` runs as a transaction; returning null deletes. */
export interface Store {
  get(path: string): Promise<Doc | null>
  set(path: string, doc: Doc): Promise<void>
  del(path: string): Promise<void>
  list(collection: string, where?: [string, string]): Promise<[string, Doc][]>
  update(path: string, fn: (d: Doc | null) => Doc | null): Promise<Doc | null>
}
export type Env = { store: Store; market: (path: string) => Promise<any>; verifyUser: (idToken: string) => Promise<{ uid: string } | null>; origin: string }

export type Scope = 'read' | 'trade' | 'lists'
export const SCOPES: Record<Scope, string> = { read: 'see your portfolios', trade: 'place pretend trades and plans', lists: 'change watchlists and alerts' }
type Key = { uid: string; id: string; name: string; scopes: Scope[]; portfolios: string[]; expires: number; created: number; lastUsed: number; client: 'key' | 'oauth'; activity: { at: number; text: string }[] }
type Ctx = { env: Env; key?: Key; hash?: string }

class Fail extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status } }
const fail = (status: number, message: string): never => { throw new Fail(status, message) }

const sha = (s: string) => createHash('sha256').update(s).digest()
const hex = (s: string) => sha(s).toString('hex')
const secret = (prefix: string) => prefix + randomBytes(32).toString('base64url')
const ID = /^[\w-]{1,40}$/ // ids end up in database paths, so only plain ones get through
const SYM = /^\^?[A-Z0-9&=-]{1,20}(\.[A-Z]{1,3})?$/ // the same shape the market API accepts
const DAYS = [7, 30, 90, 365, 0] // 0 is never
const MAX_KEYS = 20

// ---------- input checking, shared by REST and MCP ----------
type Prop = { type: 'string' | 'number' | 'integer' | 'boolean'; description: string; enum?: (string | number)[]; minimum?: number }
type Schema = { type: 'object'; properties: Record<string, Prop>; required: string[]; additionalProperties: false }
const s = (description: string, more: Partial<Prop> = {}): Prop => ({ type: 'string', description, ...more })
const n = (description: string, more: Partial<Prop> = {}): Prop => ({ type: 'number', description, ...more })
const obj = (properties: Record<string, Prop>, required: string[] = []): Schema => ({ type: 'object', properties, required, additionalProperties: false })

function check(schema: Schema, args: Record<string, unknown>) {
  const out: Record<string, any> = {}
  for (const k of schema.required) if (args[k] == null || args[k] === '') fail(400, `${k} is needed`)
  for (const [k, p] of Object.entries(schema.properties)) {
    let v = args[k]
    if (v == null || v === '') continue
    if ((p.type === 'number' || p.type === 'integer') && typeof v === 'string') v = Number(v) // query strings
    if (p.type === 'boolean' && typeof v === 'string') v = v === 'true'
    const ok = p.type === 'integer' ? Number.isInteger(v) : p.type === 'number' ? typeof v === 'number' && Number.isFinite(v) : typeof v === p.type
    if (!ok) fail(400, `${k} should be a ${p.type}`)
    if (p.enum && !p.enum.includes(v as string)) fail(400, `${k} should be one of: ${p.enum.join(', ')}`)
    if (p.minimum != null && (v as number) < p.minimum) fail(400, `${k} should be at least ${p.minimum}`)
    if (typeof v === 'string' && v.length > 200) fail(400, `${k} is too long`)
    out[k] = v
  }
  return out
}
const symbol = (raw: string) => { const x = raw.trim().toUpperCase(); if (!SYM.test(x)) fail(400, `${raw} isn't a symbol LittleBulls knows the shape of`); return x }
const symbols = (raw: string) => [...new Set(raw.split(',').filter(Boolean).map(symbol))].slice(0, 40)

// ---------- market data, from the app's own market API ----------
export const httpMarket = (origin: string) => async (path: string) => {
  const r = await fetch(`${origin}/api/${path}`)
  if (!r.ok) fail(r.status === 404 || r.status === 400 ? r.status : 502, (await r.json().catch(() => null))?.detail ?? 'The market data didn’t load. Try again.')
  return r.json()
}
type Q = { symbol: string; name: string; price: number; prev: number; open: boolean; kind?: string }
async function quotes(env: Env, syms: string[]): Promise<Record<string, Q>> {
  if (!syms.length) return {}
  const r = await env.market('quote?symbols=' + encodeURIComponent(syms.join(',')))
  return Object.fromEntries((r.quotes as Q[]).map(q => [q.symbol, q]))
}

// ---------- portfolios ----------
const at = (k: Key, id: string) => { if (!ID.test(id)) fail(400, 'That isn’t a portfolio id'); return `users/${k.uid}/portfolios/${id}` }
const can = (k: Key, id: string) => k.portfolios.includes('*') || k.portfolios.includes(id)
async function load(ctx: Ctx, id: string) {
  const k = ctx.key!
  const d = can(k, id) ? await ctx.env.store.get(at(k, id)) : null
  if (!d) fail(404, 'No portfolio with that id that this key can see. list_portfolios shows the ones it can.')
  return hydrate(d!)
}
const logged = (p: Portfolio, text: string): Portfolio => ({ ...p, log: [{ at: Date.now(), text }, ...p.log].slice(0, 200) })
/** Saves a change made by an agent. Every history line the change wrote gets the agent's name in front. */
async function change(ctx: Ctx, id: string, fn: (p: Portfolio) => Portfolio) {
  const k = ctx.key!, mark = `🤖 ${k.name}: `
  let out: Portfolio | undefined
  await ctx.env.store.update(at(k, id), d => {
    if (!d || !can(k, id)) fail(404, 'No portfolio with that id that this key can see.')
    const p = hydrate(d!), next = fn(p)
    const i = p.log.length ? next.log.indexOf(p.log[0]) : next.log.length
    out = { ...next, log: next.log.map((e, j) => j < i ? { ...e, text: mark + e.text } : e), rev: uid() }
    return out
  })
  return out!
}
const fits = (p: Portfolio, sym: string) => {
  if (!matches(p.exchange, sym)) fail(400, `${p.name} trades on ${exchange(p.exchange).name} in ${exchange(p.exchange).currency}; ${sym} isn’t sold there.`)
}
const tradable = (p: Portfolio, sym: string) => {
  if (p.game && ended(p.game.ends)) fail(409, 'This portfolio’s game is over, so it can’t trade any more.')
  fits(p, sym)
}

async function view(env: Env, p: Portfolio) {
  const syms = [...new Set([...Object.keys(p.positions), ...p.orders.map(o => o.sym)])]
  const q = await quotes(env, syms).catch(() => ({} as Record<string, Q>)) // a portfolio still shows when prices don't load
  const prices = Object.fromEntries(Object.values(q).map(x => [x.symbol, x.price]))
  const sm = summary(p, prices), a = analytics(p)
  return {
    id: p.id, name: p.name, exchange: p.exchange, currency: exchange(p.exchange).currency, startedWith: p.start, feePercent: p.fee, game: p.game ?? null,
    money: { cash: p.balance, worth: sm.equity, free: sm.available, unrealized: sm.unrealized, realized: p.realized, deposit: sm.margin + sm.ordersMargin },
    positions: Object.entries(p.positions).map(([sym, x]) => ({ symbol: sym, quantity: x.qty, average: x.avg, price: prices[sym] ?? null, gain: prices[sym] != null ? x.qty * (prices[sym] - x.avg) : null })),
    orders: p.orders, alerts: p.alerts, plans: p.plans ?? [], watchlists: p.watchlists,
    stats: { finishedTrades: a.count, winRatePercent: a.winRate, totalWinLoss: a.total, fees: a.fees, dividends: a.dividends, best: a.best, worst: a.worst, biggestDrop: a.drawdown },
    recentTrades: p.trades.slice(0, 20), history: p.log.slice(0, 20),
  }
}
const brief = (p: Portfolio) => ({ id: p.id, name: p.name, exchange: p.exchange, currency: exchange(p.exchange).currency, cash: p.balance, startedWith: p.start, holdings: Object.keys(p.positions).length, waitingOrders: p.orders.length, game: p.game ?? null })

// ---------- the tools ----------
type Op = { name: string; title: string; description: string; scope: Scope | null; method: 'GET' | 'POST' | 'DELETE'; path: string; input: Schema; say?: (a: any) => string; run: (a: any, ctx: Ctx) => Promise<unknown> }
const pf = s('Portfolio id, from list_portfolios')
const exch = s('Exchange id, like NSE, NASDAQ or LSE (list_exchanges has them all)')
const pass = (name: string, title: string, description: string, path: string, input: Schema, url: (a: any) => string): Op =>
  ({ name, title, description, scope: null, method: 'GET', path, input, run: (a, ctx) => ctx.env.market(url(a)) })

export const OPS: Op[] = [
  pass('get_quotes', 'Prices', 'Latest prices for up to 40 symbols, with yesterday’s close and whether each market is open now.', '/market/quote',
    obj({ symbols: s('Comma-separated Yahoo Finance symbols, like RELIANCE.NS,AAPL,BTC-INR,^NSEI') }, ['symbols']), a => 'quote?symbols=' + encodeURIComponent(symbols(a.symbols).join(','))),
  pass('get_history', 'Price history', 'Candles (t in seconds, o, h, l, c) for a symbol over a range.', '/market/history',
    obj({ symbol: s('Symbol'), range: s('How far back', { enum: ['1D', '5D', '1M', '6M', '1Y', '5Y'] }) }, ['symbol', 'range']), a => `history?symbol=${encodeURIComponent(symbol(a.symbol))}&range=${a.range}`),
  pass('search', 'Search', 'Find stocks, funds, coins and indexes a portfolio on an exchange can trade, by name or ticker.', '/market/search',
    obj({ query: s('Name or ticker'), exchange: exch }, ['query', 'exchange']), a => `search?q=${encodeURIComponent(a.query)}&ex=${encodeURIComponent(a.exchange)}`),
  pass('get_stock_info', 'About a stock', 'Name, key facts and recent news for a symbol.', '/market/stock',
    obj({ symbol: s('Symbol') }, ['symbol']), a => 'stock?symbol=' + encodeURIComponent(symbol(a.symbol))),
  pass('discover', 'Discover', 'Lists of an exchange’s stocks: biggest climbers or drops today, busiest, giants, or best dividend payers.', '/market/discover',
    obj({ list: s('Which list', { enum: ['climbers', 'drops', 'busiest', 'giants', 'payers'] }), exchange: exch, count: { type: 'integer', description: 'How many, up to 30', minimum: 1 } }, ['list', 'exchange']),
    a => `discover?list=${a.list}&ex=${encodeURIComponent(a.exchange)}&n=${Math.min(30, a.count ?? 8)}`),
  pass('list_funds', 'Funds', 'ETFs and bond funds an exchange’s portfolios can buy.', '/market/funds', obj({ exchange: exch }, ['exchange']), a => 'funds?ex=' + encodeURIComponent(a.exchange)),
  {
    name: 'list_exchanges', title: 'Exchanges', description: 'Every exchange a LittleBulls portfolio can trade on, with its currency, symbol ending and indexes.', scope: null, method: 'GET', path: '/market/exchanges', input: obj({}),
    run: async () => EXCHANGES.map(x => ({ id: x.id, name: x.name, currency: x.currency, symbolEnding: x.suffix, indexes: x.indexes.map(([symbol, name]) => ({ symbol, name })) })),
  },
  {
    name: 'whoami', title: 'This key', description: 'What this access key is allowed to do, which portfolios it can see, and when it stops working.', scope: 'read', method: 'GET', path: '/me', input: obj({}),
    run: async (_, { key: k }) => ({ name: k!.name, allowedTo: k!.scopes.map(x => SCOPES[x]), scopes: k!.scopes, portfolios: k!.portfolios.includes('*') ? 'all' : k!.portfolios, expires: k!.expires ? new Date(k!.expires).toISOString() : 'never' }),
  },
  {
    name: 'list_portfolios', title: 'Portfolios', description: 'The portfolios this key can see. All money in LittleBulls is pretend.', scope: 'read', method: 'GET', path: '/portfolios', input: obj({}),
    say: () => 'Looked at the list of portfolios',
    run: async (_, ctx) => {
      const k = ctx.key!
      return (await ctx.env.store.list(`users/${k.uid}/portfolios`)).filter(([id]) => can(k, id)).map(([, d]) => brief(hydrate(d))).sort((a, b) => a.name.localeCompare(b.name))
    },
  },
  {
    name: 'get_portfolio', title: 'One portfolio', description: 'A portfolio in full: money, holdings at today’s prices, waiting orders, alerts, plans, watchlists, stats, recent trades and history.', scope: 'read', method: 'GET', path: '/portfolios/{portfolio}',
    input: obj({ portfolio: pf }, ['portfolio']), say: a => `Looked at portfolio ${a.portfolio}`,
    run: async (a, ctx) => view(ctx.env, await load(ctx, a.portfolio)),
  },
  {
    name: 'place_order', title: 'Trade', scope: 'trade', method: 'POST', path: '/portfolios/{portfolio}/orders',
    description: 'Buys or sells with pretend money. market trades now (only while that market is open); limit and stop wait for a price, and fill now if the price is already past it. ' +
      'Selling more than you hold sells first (a short). Shares and funds trade in whole numbers; coins and indexes in parts. Can set a take-profit and a stop-loss.',
    input: obj({
      portfolio: pf, symbol: s('Symbol'), side: s('buy or sell', { enum: ['buy', 'sell'] }), quantity: n('How many shares or units', { minimum: 0 }),
      type: s('market (default), limit or stop', { enum: ['market', 'limit', 'stop'] }), price: n('The price for a limit or stop order'),
      take_profit: n('Optional price to take the win at'), stop_loss: n('Optional price to stop the loss at'),
    }, ['portfolio', 'symbol', 'side', 'quantity']),
    say: a => `${a.side === 'buy' ? 'Buy' : 'Sell'} ${a.quantity} ${a.symbol} (${a.type ?? 'market'}) in ${a.portfolio}`,
    run: async (a, ctx) => {
      const p = await load(ctx, a.portfolio), sym = symbol(a.symbol), side: Side = a.side, type: 'market' | 'limit' | 'stop' = a.type ?? 'market'
      tradable(p, sym)
      const qty = round8(a.quantity)
      if (!(qty > 0)) fail(400, 'quantity should be more than 0')
      if (!fractional(sym) && !Number.isInteger(qty)) fail(400, 'Shares and funds trade in whole numbers.')
      if (type !== 'market' && !(a.price > 0)) fail(400, 'A limit or stop order needs a price.')
      const q = await quotes(ctx.env, [...new Set([sym, ...Object.keys(p.positions)])]), now = q[sym]
      if (!(now?.price > 0)) fail(404, `There’s no price for ${sym} right now.`)
      const instant = type === 'market' || (now.open && marketable(side, type, a.price, now.price))
      if (instant && !now.open) fail(409, `${sym}’s market is closed right now. A limit or stop order can wait for it to open.`)
      const price = instant ? now.price : a.price, up = side === 'buy' ? 1 : -1, tp = a.take_profit || undefined, sl = a.stop_loss || undefined
      if ((tp && (tp - price) * up <= 0) || (sl && (sl - price) * up >= 0)) fail(400, 'take_profit should be past the price in your favour, and stop_loss on the other side of it.')
      const prices = Object.fromEntries(Object.values(q).map(x => [x.symbol, x.price]))
      const next = await change(ctx, p.id, c => {
        tradable(c, sym)
        if (!canAfford(c, prices, sym, side, qty, price)) fail(409, 'That’s more than this portfolio’s free money covers. Try a smaller quantity.')
        return instant ? marketOrder(c, sym, side, qty, price, { tp, sl }, false, type) : addOrder(c, { sym, side, qty, type, price, tp, sl })
      })
      return { filled: instant, price, order: instant ? next.done[0] : next.orders[0], cash: next.balance, holding: next.positions[sym] ?? null }
    },
  },
  {
    name: 'cancel_order', title: 'Cancel an order', description: 'Cancels a waiting limit, stop, take-profit or stop-loss order.', scope: 'trade', method: 'DELETE', path: '/portfolios/{portfolio}/orders/{order}',
    input: obj({ portfolio: pf, order: s('Order id, from get_portfolio') }, ['portfolio', 'order']), say: a => `Cancelled order ${a.order} in ${a.portfolio}`,
    run: async (a, ctx) => {
      await change(ctx, a.portfolio, p => p.orders.some(o => o.id === a.order) ? cancelOrder(p, a.order) : fail(404, 'No waiting order with that id.'))
      return { cancelled: a.order }
    },
  },
  {
    name: 'start_plan', title: 'Start a plan', scope: 'trade', method: 'POST', path: '/portfolios/{portfolio}/plans',
    description: 'Starts a repeating plan: sip puts the same money into one holding every week or month, swp takes the same money out. It runs while the market is open, starting with the next run.',
    input: obj({ portfolio: pf, symbol: s('Symbol'), kind: s('sip or swp', { enum: ['sip', 'swp'] }), amount: n('Money each time', { minimum: 0 }), every: s('week or month', { enum: ['week', 'month'] }) }, ['portfolio', 'symbol', 'kind', 'amount', 'every']),
    say: a => `Started a ${a.kind.toUpperCase()} of ${a.amount} in ${a.symbol} every ${a.every} in ${a.portfolio}`,
    run: async (a, ctx) => {
      const p = await load(ctx, a.portfolio), sym = symbol(a.symbol)
      tradable(p, sym)
      if (!(a.amount > 0)) fail(400, 'amount should be more than 0')
      const now = (await quotes(ctx.env, [sym]))[sym]
      if (!fractional(sym) && now?.price > a.amount) fail(400, `One share of ${sym} costs more than ${a.amount}, so the plan could never buy any.`)
      const next = await change(ctx, p.id, c => addPlan(c, { sym, kind: a.kind, amount: a.amount, every: a.every }))
      return next.plans!.at(-1)
    },
  },
  {
    name: 'stop_plan', title: 'Stop a plan', description: 'Stops a SIP or SWP plan.', scope: 'trade', method: 'DELETE', path: '/portfolios/{portfolio}/plans/{plan}',
    input: obj({ portfolio: pf, plan: s('Plan id, from get_portfolio') }, ['portfolio', 'plan']), say: a => `Stopped plan ${a.plan} in ${a.portfolio}`,
    run: async (a, ctx) => {
      await change(ctx, a.portfolio, p => p.plans?.some(x => x.id === a.plan) ? stopPlan(p, a.plan) : fail(404, 'No plan with that id.'))
      return { stopped: a.plan }
    },
  },
  {
    name: 'add_alert', title: 'Add a price alert', description: 'Tells the owner when a symbol reaches a price (while LittleBulls is open).', scope: 'lists', method: 'POST', path: '/portfolios/{portfolio}/alerts',
    input: obj({ portfolio: pf, symbol: s('Symbol'), price: n('The price to tell them at', { minimum: 0 }) }, ['portfolio', 'symbol', 'price']), say: a => `Set an alert for ${a.symbol} at ${a.price} in ${a.portfolio}`,
    run: async (a, ctx) => {
      const p = await load(ctx, a.portfolio), sym = symbol(a.symbol)
      fits(p, sym)
      const now = (await quotes(ctx.env, [sym]))[sym]
      if (!(now?.price > 0)) fail(404, `There’s no price for ${sym} right now.`)
      return (await change(ctx, p.id, c => addAlert(c, sym, a.price, now.price))).alerts.at(-1)
    },
  },
  {
    name: 'remove_alert', title: 'Remove an alert', description: 'Removes a price alert.', scope: 'lists', method: 'DELETE', path: '/portfolios/{portfolio}/alerts/{alert}',
    input: obj({ portfolio: pf, alert: s('Alert id, from get_portfolio') }, ['portfolio', 'alert']), say: a => `Removed alert ${a.alert} in ${a.portfolio}`,
    run: async (a, ctx) => {
      await change(ctx, a.portfolio, p => {
        const x = p.alerts.find(y => y.id === a.alert) ?? fail(404, 'No alert with that id.')
        return logged({ ...p, alerts: p.alerts.filter(y => y.id !== a.alert) }, `Removed the alert for ${x.sym} at ${x.price.toFixed(2)}`)
      })
      return { removed: a.alert }
    },
  },
  {
    name: 'watch', title: 'Add to a watchlist', description: 'Adds a symbol to a watchlist (the first one unless list is given).', scope: 'lists', method: 'POST', path: '/portfolios/{portfolio}/watchlist',
    input: obj({ portfolio: pf, symbol: s('Symbol'), list: s('Watchlist id, from get_portfolio') }, ['portfolio', 'symbol']), say: a => `Added ${a.symbol} to a watchlist in ${a.portfolio}`,
    run: async (a, ctx) => {
      const sym = symbol(a.symbol)
      const next = await change(ctx, a.portfolio, p => {
        fits(p, sym)
        const l = (a.list ? p.watchlists.find(x => x.id === a.list) : p.watchlists[0]) ?? fail(404, 'No watchlist with that id.')
        if (l.syms.includes(sym)) return p
        return logged({ ...p, watchlists: p.watchlists.map(x => x === l ? { ...x, syms: [...x.syms, sym] } : x) }, `Added ${sym} to ${l.name}`)
      })
      return next.watchlists
    },
  },
  {
    name: 'unwatch', title: 'Remove from a watchlist', description: 'Takes a symbol off a watchlist (the first one unless list is given).', scope: 'lists', method: 'DELETE', path: '/portfolios/{portfolio}/watchlist/{symbol}',
    input: obj({ portfolio: pf, symbol: s('Symbol'), list: s('Watchlist id') }, ['portfolio', 'symbol']), say: a => `Took ${a.symbol} off a watchlist in ${a.portfolio}`,
    run: async (a, ctx) => {
      const sym = symbol(a.symbol)
      const next = await change(ctx, a.portfolio, p => {
        const l = (a.list ? p.watchlists.find(x => x.id === a.list) : p.watchlists[0]) ?? fail(404, 'No watchlist with that id.')
        if (!l.syms.includes(sym)) return p
        return logged({ ...p, watchlists: p.watchlists.map(x => x === l ? { ...x, syms: x.syms.filter(y => y !== sym) } : x) }, `Took ${sym} off ${l.name}`)
      })
      return next.watchlists
    },
  },
]

async function run(op: Op, args: Record<string, unknown>, ctx: Ctx) {
  if (op.scope && !ctx.key!.scopes.includes(op.scope)) fail(403, `This key isn’t allowed to ${SCOPES[op.scope]}. Its owner can make one that is in LittleBulls → Settings → AI agents.`)
  const a = check(op.input, args && typeof args === 'object' ? args : {})
  const out = await op.run(a, ctx)
  if (op.scope) {
    const now = Date.now(), text = op.say?.(a) ?? op.title
    await ctx.env.store.update('agentKeys/' + ctx.hash, d => d && { ...d, lastUsed: now, activity: [{ at: now, text }, ...(d.activity ?? [])].slice(0, 50) })
  }
  return out
}
const visible = (ctx: Ctx) => OPS.filter(o => !o.scope || ctx.key?.scopes.includes(o.scope))

// ---------- auth ----------
const bearer = (req: Request) => /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1]
async function agent(req: Request, env: Env): Promise<Ctx> {
  const t = bearer(req)
  if (!t?.startsWith('lb_')) fail(401, 'Sign in: send an access key from LittleBulls → Settings → AI agents as "Authorization: Bearer lb_…", or connect with OAuth.')
  const hash = hex(t!), k = await env.store.get('agentKeys/' + hash) as Key | null
  if (!k) fail(401, 'That access key isn’t valid, or it was turned off.')
  if (k!.expires && k!.expires < Date.now()) fail(401, 'That access key has expired.')
  return { env, key: k!, hash }
}
async function person(req: Request, env: Env) {
  const t = bearer(req), u = t && !t.startsWith('lb_') ? await env.verifyUser(t).catch(() => null) : null
  return u ?? fail(401, 'Sign in to LittleBulls first.')
}

const shown = ({ uid: _uid, ...k }: Key) => k
async function makeKey(env: Env, uid: string, a: any, client: Key['client']) {
  const name = String(a?.name ?? '').trim().slice(0, 40) || fail(400, 'Give the key a name, like the app it’s for.')
  const scopes: Scope[] = ['read', ...(['trade', 'lists'] as Scope[]).filter(x => Array.isArray(a.scopes) && a.scopes.includes(x))]
  const portfolios: string[] = Array.isArray(a.portfolios) && a.portfolios.length ? a.portfolios.map(String) : fail(400, 'Pick at least one portfolio, or all of them.')
  if (!portfolios.includes('*')) for (const id of portfolios) if (!ID.test(id) || !await env.store.get(`users/${uid}/portfolios/${id}`)) fail(400, 'One of those portfolios doesn’t exist.')
  const days = Number(a.days ?? 30)
  if (!DAYS.includes(days)) fail(400, `days should be one of ${DAYS.join(', ')} (0 is never)`)
  if ((await env.store.list('agentKeys', ['uid', uid])).length >= MAX_KEYS) fail(409, `You have ${MAX_KEYS} keys already. Turn one off first.`)
  const token = secret('lb_'), now = Date.now()
  const k: Key = { uid, id: randomBytes(6).toString('hex'), name, scopes, portfolios: portfolios.includes('*') ? ['*'] : [...new Set(portfolios)], expires: days ? now + days * 86400000 : 0, created: now, lastUsed: 0, client, activity: [] }
  await env.store.set('agentKeys/' + hex(token), k)
  return { token, key: shown(k) }
}

async function keys(req: Request, env: Env, rest: string) {
  const { uid } = await person(req, env)
  const mine = () => env.store.list('agentKeys', ['uid', uid])
  if (req.method === 'GET' && !rest) return json((await mine()).map(([, k]) => shown(k as Key)).sort((a, b) => b.created - a.created))
  if (req.method === 'POST' && !rest) return json(await makeKey(env, uid, await body(req), 'key'), 201)
  if (req.method === 'DELETE' && rest) {
    const hit = (await mine()).find(([, k]) => k.id === rest) ?? fail(404, 'No key with that id.')
    await env.store.del('agentKeys/' + hit[0])
    return json({ removed: rest })
  }
  return fail(405, 'Not something this address does.')
}

// ---------- OAuth 2.1 with PKCE, for apps like Claude that connect by themselves ----------
const okRedirect = (u: string) => { try { const x = new URL(u); return x.protocol === 'https:' || (x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname)) } catch { return false } }
const withQuery = (u: string, q: Record<string, string | undefined>) => { const x = new URL(u); for (const [k, v] of Object.entries(q)) if (v != null) x.searchParams.set(k, v); return x.toString() }
async function take(store: Store, path: string) { let got: Doc | null = null; await store.update(path, d => { got = d; return null }); return got as Doc | null }

async function oauth(req: Request, env: Env, step: string, url: URL) {
  const { store, origin } = env
  if (step === 'register' && req.method === 'POST') {
    const a = await body(req), uris: string[] = Array.isArray(a.redirect_uris) ? a.redirect_uris : []
    if (!uris.length || uris.length > 10 || !uris.every(u => typeof u === 'string' && u.length < 500 && okRedirect(u))) return oerr('invalid_redirect_uri', 'redirect_uris should be https addresses, or http on localhost.')
    const client = { client_id: 'c_' + randomBytes(12).toString('hex'), client_name: String(a.client_name ?? 'An AI app').slice(0, 60), redirect_uris: uris, created: Date.now() }
    await store.set('oauthClients/' + client.client_id, client)
    return json({ ...client, token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] }, 201)
  }
  if (step === 'authorize' && req.method === 'GET') {
    const q = Object.fromEntries(url.searchParams)
    const c = q.client_id && ID.test(q.client_id) ? await store.get('oauthClients/' + q.client_id) : null
    const redirect = q.redirect_uri ?? (c?.redirect_uris.length === 1 ? c.redirect_uris[0] : '')
    if (!c || !c.redirect_uris.includes(redirect)) return new Response('This app isn’t registered with LittleBulls, or its return address doesn’t match.', { status: 400 })
    const back = (error: string) => Response.redirect(withQuery(redirect, { error, state: q.state }), 302)
    if (q.response_type !== 'code') return back('unsupported_response_type')
    if (!q.code_challenge || q.code_challenge_method !== 'S256') return back('invalid_request')
    const rid = secret('r_')
    await store.set('oauthRequests/' + hex(rid), { client: c.client_id, name: c.client_name, redirect, challenge: q.code_challenge, state: q.state ?? null, scope: q.scope ?? 'read trade lists', created: Date.now() })
    return Response.redirect(`${origin}/#/connect?req=${encodeURIComponent(rid)}`, 302)
  }
  if (step === 'request' && req.method === 'GET') { // what the consent page shows
    const r = await store.get('oauthRequests/' + hex(url.searchParams.get('req') ?? ''))
    if (!r || r.created < Date.now() - 600000) return fail(404, 'This request has expired. Start connecting again from the app.')
    return json({ name: r.name, site: new URL(r.redirect).host, scopes: String(r.scope).split(' ').filter(x => x in SCOPES) })
  }
  if (step === 'approve' && req.method === 'POST') {
    const { uid } = await person(req, env), a = await body(req)
    const r = await take(store, 'oauthRequests/' + hex(String(a.req ?? '')))
    if (!r || r.created < Date.now() - 600000) return fail(404, 'This request has expired. Start connecting again from the app.')
    if (!a.allow) return json({ redirect: withQuery(r.redirect, { error: 'access_denied', state: r.state }) })
    const code = secret('o_')
    const grant = { uid, client: r.client, redirect: r.redirect, challenge: r.challenge, name: r.name, scopes: a.scopes, portfolios: a.portfolios, days: a.days, created: Date.now() }
    if (!Array.isArray(a.portfolios) || !a.portfolios.length) fail(400, 'Pick at least one portfolio, or all of them.')
    await store.set('oauthCodes/' + hex(code), grant)
    return json({ redirect: withQuery(r.redirect, { code, state: r.state }) })
  }
  if (step === 'token' && req.method === 'POST') {
    const a = await body(req)
    if (a.grant_type !== 'authorization_code') return oerr('unsupported_grant_type', 'Only authorization_code is supported.')
    const g = await take(store, 'oauthCodes/' + hex(String(a.code ?? '')))
    if (!g || g.created < Date.now() - 300000 || g.client !== a.client_id || (a.redirect_uri && a.redirect_uri !== g.redirect)) return oerr('invalid_grant', 'That code isn’t valid, has been used, or has expired.')
    if (sha(String(a.code_verifier ?? '')).toString('base64url') !== g.challenge) return oerr('invalid_grant', 'The code_verifier doesn’t match.')
    const { token, key } = await makeKey(env, g.uid, g, 'oauth')
    return json({ access_token: token, token_type: 'Bearer', scope: key.scopes.join(' '), ...(key.expires ? { expires_in: Math.floor((key.expires - Date.now()) / 1000) } : {}) }, 200, { 'Cache-Control': 'no-store' })
  }
  return fail(404, 'Not found')
}
const oerr = (error: string, error_description: string) => json({ error, error_description }, 400)

const meta = (origin: string) => ({
  resource: { resource: origin + '/api/mcp', authorization_servers: [origin], scopes_supported: Object.keys(SCOPES), bearer_methods_supported: ['header'], resource_name: 'LittleBulls' },
  server: {
    issuer: origin, authorization_endpoint: origin + '/api/oauth/authorize', token_endpoint: origin + '/api/oauth/token', registration_endpoint: origin + '/api/oauth/register',
    response_types_supported: ['code'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], scopes_supported: Object.keys(SCOPES),
  },
})

// ---------- MCP (Streamable HTTP, answered as plain JSON) ----------
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const INSTRUCTIONS = 'LittleBulls is a stock market game for learning: every portfolio uses pretend money. Each portfolio trades on one exchange in its currency. ' +
  'Symbols are Yahoo Finance style: RELIANCE.NS (India), AAPL (USA), VOD.L (London), BTC-INR (a coin in rupees), ^NSEI (an index). ' +
  'Start with list_portfolios, then get_portfolio. Use search with the portfolio’s exchange to find symbols it can trade. Market orders only work while that market is open.'
async function mcp(req: Request, env: Env, pub: boolean) {
  if (req.method !== 'POST') return json({ error: 'Send MCP messages with POST.' }, 405, { Allow: 'POST, OPTIONS' })
  const ctx = pub ? { env } : await agent(req, env)
  const m = await req.json().catch(() => null)
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }, 400)
  if (m.id === undefined) return new Response(null, { status: 202, headers: CORS }) // a notification
  const ok = (result: unknown) => json({ jsonrpc: '2.0', id: m.id, result })
  const err = (code: number, message: string) => json({ jsonrpc: '2.0', id: m.id, error: { code, message } })
  switch (m.method) {
    case 'initialize': return ok({
      protocolVersion: VERSIONS.includes(m.params?.protocolVersion) ? m.params.protocolVersion : VERSIONS[0],
      capabilities: { tools: {} }, serverInfo: { name: 'littlebulls', title: 'LittleBulls', version: '1.0.0' }, instructions: INSTRUCTIONS,
    })
    case 'ping': return ok({})
    case 'tools/list': return ok({ tools: visible(ctx).map(o => ({ name: o.name, title: o.title, description: o.description, inputSchema: o.input, annotations: { title: o.title, readOnlyHint: o.method === 'GET', destructiveHint: o.method === 'DELETE', openWorldHint: false } })) })
    case 'tools/call': {
      const op = visible(ctx).find(o => o.name === m.params?.name)
      if (!op) return err(-32602, `No tool called ${m.params?.name}${pub ? ' here. Account tools are at /api/mcp with an access key.' : ' that this key can use.'}`)
      try { return ok({ content: [{ type: 'text', text: JSON.stringify(await run(op, m.params.arguments ?? {}, ctx)) }] }) }
      catch (e) { if (e instanceof Fail) return ok({ content: [{ type: 'text', text: e.message }], isError: true }); throw e }
    }
    default: return err(-32601, `${m.method} isn’t supported`)
  }
}

// ---------- OpenAPI ----------
function openapi(origin: string) {
  const paths: Record<string, any> = {}
  for (const o of OPS) {
    const inPath = [...o.path.matchAll(/\{(\w+)\}/g)].map(x => x[1]), props = Object.entries(o.input.properties)
    const e: any = {
      operationId: o.name, summary: o.title, description: o.description, tags: [o.scope ? 'Account' : 'Market'],
      parameters: props.filter(([k]) => inPath.includes(k) || o.method !== 'POST').map(([k, p]) => ({ name: k, in: inPath.includes(k) ? 'path' : 'query', required: inPath.includes(k) || o.input.required.includes(k), description: p.description, schema: { ...p, description: undefined } })),
      responses: { 200: { description: 'OK' }, 400: { description: 'Something in the request is wrong; error says what' }, ...(o.scope ? { 401: { description: 'No valid key' }, 403: { description: 'The key isn’t allowed to' } } : {}) },
    }
    if (o.method === 'POST') e.requestBody = { required: true, content: { 'application/json': { schema: { ...o.input, properties: Object.fromEntries(props.filter(([k]) => !inPath.includes(k))), required: o.input.required.filter(k => !inPath.includes(k)) } } } }
    if (o.scope) e.security = [{ key: [o.scope] }]
    ;(paths['/api/v1' + o.path] ??= {})[o.method.toLowerCase()] = e
  }
  return {
    openapi: '3.1.0', info: { title: 'LittleBulls API', version: '1.0.0', description: INSTRUCTIONS + ' Account calls need "Authorization: Bearer <key>" with a key from Settings → AI agents. Errors are {"error": "…"}. MCP: ' + origin + '/api/mcp (account) and ' + origin + '/api/mcp/public (market only).' },
    servers: [{ url: origin }], paths,
    components: { securitySchemes: { key: { type: 'http', scheme: 'bearer', description: 'An access key from Settings → AI agents, or an OAuth access token' } } },
  }
}

// ---------- the router ----------
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id', 'Access-Control-Expose-Headers': 'WWW-Authenticate' }
const DAY = { 'Cache-Control': 's-maxage=86400, stale-while-revalidate=604800' }
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS, ...headers } })
async function body(req: Request): Promise<any> {
  const text = await req.text()
  if (text.length > 20000) fail(413, 'That’s too much to send.')
  if ((req.headers.get('content-type') ?? '').includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(text))
  try { return text ? JSON.parse(text) : {} } catch { return fail(400, 'The body should be JSON.') }
}
function match(method: string, path: string) {
  const parts = path.split('/')
  for (const op of OPS) {
    const t = op.path.split('/')
    if (op.method !== method || t.length !== parts.length) continue
    const params: Record<string, string> = {}
    if (t.every((x, i) => x.startsWith('{') ? (params[x.slice(1, -1)] = decodeURIComponent(parts[i])) !== '' : x === parts[i])) return { op, params }
  }
  return null
}

export async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url), path = url.pathname.replace(/\/+$/, '') || '/'
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  try {
    if (path.startsWith('/.well-known/oauth-protected-resource')) return json(meta(env.origin).resource, 200, DAY)
    if (path.startsWith('/.well-known/oauth-authorization-server') || path.startsWith('/.well-known/openid-configuration')) return json(meta(env.origin).server, 200, DAY)
    if (path === '/api/mcp' || path === '/api/mcp/public') return await mcp(req, env, path.endsWith('public'))
    if (path.startsWith('/api/oauth/')) return await oauth(req, env, path.slice(11), url)
    if (path === '/api/v1' || path === '/api/v1/openapi.json') return json(openapi(env.origin), 200, DAY)
    if (path === '/api/v1/keys' || path.startsWith('/api/v1/keys/')) return await keys(req, env, path.slice(13))
    if (path.startsWith('/api/v1/')) {
      const m = match(req.method, path.slice(7)) ?? fail(404, 'No such call. /api/v1/openapi.json lists them all.')
      const args = { ...Object.fromEntries(url.searchParams), ...(req.method === 'POST' ? await body(req) : {}), ...m.params }
      // Public market reads are the same for everyone, so the CDN answers repeats without running this function.
      return json(await run(m.op, args, m.op.scope ? await agent(req, env) : { env }), req.method === 'POST' ? 201 : 200, m.op.scope ? { 'Cache-Control': 'no-store' } : { 'Cache-Control': 's-maxage=5, stale-while-revalidate=30' })
    }
    return fail(404, 'Not found')
  } catch (e) {
    if (e instanceof Fail) return json({ error: e.message }, e.status, e.status === 401 ? { 'WWW-Authenticate': `Bearer resource_metadata="${env.origin}/.well-known/oauth-protected-resource"` } : {})
    console.error(e)
    return json({ error: 'Something went wrong on our side. Try again.' }, 500)
  }
}
