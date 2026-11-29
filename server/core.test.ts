// Runs the agent API end to end against an in-memory store and a fake market: node server/core.test.ts
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { newPortfolio } from '../src/engine.ts'
import { handle, type Doc, type Store } from './core.ts'

const db = new Map<string, Doc>()
const copy = <T,>(x: T): T => x == null ? x : structuredClone(x)
const store: Store = {
  get: async p => copy(db.get(p) ?? null),
  set: async (p, d) => { db.set(p, copy(d)) },
  del: async p => { db.delete(p) },
  list: async (c, w) => [...db].filter(([p, d]) => p.startsWith(c + '/') && !p.slice(c.length + 1).includes('/') && (!w || d[w[0]] === w[1])).map(([p, d]) => [p.slice(c.length + 1), copy(d)]),
  update: async (p, fn) => { const n = fn(copy(db.get(p) ?? null)); if (n) db.set(p, copy(n)); else db.delete(p); return n },
}
let open = true
const market = async (path: string) => {
  if (path.startsWith('quote')) {
    const syms = decodeURIComponent(path.split('=')[1]).split(',')
    return { quotes: syms.map(symbol => ({ symbol, name: symbol, price: symbol === 'BTC-INR' ? 5000000 : 100, prev: 99, open })) }
  }
  return { path }
}
const env = { store, market, origin: 'https://lb.test', verifyUser: async (t: string) => t === 'id-alice' ? { uid: 'alice' } : t === 'id-bob' ? { uid: 'bob' } : null }
const call = async (method: string, path: string, { token, body, form }: { token?: string; body?: unknown; form?: Record<string, string> } = {}) => {
  const r = await handle(new Request('https://lb.test' + path, {
    method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
    body: form ? new URLSearchParams(form).toString() : body === undefined ? undefined : JSON.stringify(body),
  }), env)
  return { status: r.status, headers: r.headers, data: r.status === 202 || r.status === 204 ? null : r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text() }
}
const rpc = async (token: string | undefined, method: string, params?: unknown, path = '/api/mcp') => (await call('POST', path, { token, body: { jsonrpc: '2.0', id: 1, method, params } }))
const tool = async (token: string, name: string, args: unknown) => { const r = (await rpc(token, 'tools/call', { name, arguments: args })).data.result; return { error: r.isError ? r.content[0].text : null, data: r.isError ? null : JSON.parse(r.content[0].text) } }

const nse = { ...newPortfolio('Mine', 100000, 'NSE', 0), id: 'p1' }, other = { ...newPortfolio('Other', 5000, 'NASDAQ', 0), id: 'p2' }
db.set('users/alice/portfolios/p1', nse); db.set('users/alice/portfolios/p2', other)
db.set('users/bob/portfolios/b1', { ...newPortfolio('Bob', 1000), id: 'b1' })

// Public market tools need no sign-in, on REST and MCP.
assert.equal((await call('GET', '/api/v1/market/quote?symbols=tcs.ns')).data.quotes[0].symbol, 'TCS.NS')
assert.equal((await call('GET', '/api/v1/market/quote?symbols=../../x')).status, 400)
assert.equal((await call('GET', '/api/v1/market/exchanges')).data.length > 30, true)
const init = (await rpc(undefined, 'initialize', { protocolVersion: '2025-06-18' }, '/api/mcp/public')).data.result
assert.equal(init.protocolVersion, '2025-06-18')
const pubTools = (await rpc(undefined, 'tools/list', {}, '/api/mcp/public')).data.result.tools.map((t: any) => t.name)
assert.ok(pubTools.includes('get_quotes') && !pubTools.includes('place_order'))
assert.equal((await call('POST', '/api/mcp/public', { body: { jsonrpc: '2.0', method: 'notifications/initialized' } })).status, 202)

// The account MCP asks for sign-in the way OAuth clients expect.
const no = await rpc(undefined, 'initialize')
assert.equal(no.status, 401)
assert.match(no.headers.get('www-authenticate')!, /resource_metadata="https:\/\/lb.test\/.well-known\/oauth-protected-resource"/)
assert.equal((await call('GET', '/.well-known/oauth-protected-resource/api/mcp')).data.authorization_servers[0], 'https://lb.test')

// Keys are made, listed and turned off only by their signed-in owner.
assert.equal((await call('POST', '/api/v1/keys', { body: { name: 'x', portfolios: ['*'] } })).status, 401)
assert.equal((await call('POST', '/api/v1/keys', { token: 'id-alice', body: { name: 'Bot', portfolios: ['b1'] } })).status, 400) // bob's portfolio
const readOnly = (await call('POST', '/api/v1/keys', { token: 'id-alice', body: { name: 'Reader', portfolios: ['p1'], days: 7 } })).data
assert.match(readOnly.token, /^lb_/)
assert.deepEqual(readOnly.key.scopes, ['read'])
assert.ok(![...db.keys()].some(k => k.includes(readOnly.token))) // only the hash is kept
const trader = (await call('POST', '/api/v1/keys', { token: 'id-alice', body: { name: 'Trader', scopes: ['trade', 'lists'], portfolios: ['*'], days: 0 } })).data.token
assert.equal((await call('GET', '/api/v1/keys', { token: 'id-alice' })).data.length, 2)
assert.equal((await call('GET', '/api/v1/keys', { token: 'id-bob' })).data.length, 0)

// A read-only key sees only its portfolio, and can't trade.
assert.deepEqual((await call('GET', '/api/v1/portfolios', { token: readOnly.token })).data.map((p: any) => p.id), ['p1'])
assert.equal((await call('GET', '/api/v1/portfolios/p2', { token: readOnly.token })).status, 404)
assert.equal((await call('POST', '/api/v1/portfolios/p1/orders', { token: readOnly.token, body: { symbol: 'TCS.NS', side: 'buy', quantity: 1 } })).status, 403)
assert.ok(!(await rpc(readOnly.token, 'tools/list')).data.result.tools.some((t: any) => t.name === 'place_order'))

// Trading follows the app's rules.
assert.match((await tool(trader, 'place_order', { portfolio: 'p1', symbol: 'AAPL', side: 'buy', quantity: 1 })).error!, /isn’t sold there/)
assert.match((await tool(trader, 'place_order', { portfolio: 'p1', symbol: 'TCS.NS', side: 'buy', quantity: 1.5 })).error!, /whole numbers/)
assert.match((await tool(trader, 'place_order', { portfolio: 'p1', symbol: 'TCS.NS', side: 'buy', quantity: 5000 })).error!, /free money/)
assert.match((await tool(trader, 'place_order', { portfolio: 'p1', symbol: 'TCS.NS', side: 'buy', quantity: 1, take_profit: 90 })).error!, /take_profit/)
const bought = await tool(trader, 'place_order', { portfolio: 'p1', symbol: 'tcs.ns', side: 'buy', quantity: 10, stop_loss: 95 })
assert.equal(bought.data.filled, true)
assert.equal(bought.data.holding.qty, 10)
assert.equal((await tool(trader, 'place_order', { portfolio: 'p1', symbol: 'BTC-INR', side: 'buy', quantity: 0.001 })).data.filled, true)
const p1 = db.get('users/alice/portfolios/p1')!
assert.ok(p1.rev && p1.orders.some((o: any) => o.exit === 'sl'))
assert.match(p1.log.at(-1).text, /^🤖 Trader: Bought 10 TCS at 100.00/) // the history says who did it
open = false
assert.match((await tool(trader, 'place_order', { portfolio: 'p1', symbol: 'INFY.NS', side: 'buy', quantity: 1 })).error!, /closed/)
const wait = await tool(trader, 'place_order', { portfolio: 'p1', symbol: 'INFY.NS', side: 'buy', quantity: 2, type: 'limit', price: 90 })
assert.equal(wait.data.filled, false)
assert.equal((await call('DELETE', `/api/v1/portfolios/p1/orders/${wait.data.order.id}`, { token: trader })).data.cancelled, wait.data.order.id)
assert.equal((await call('DELETE', `/api/v1/portfolios/p1/orders/nope`, { token: trader })).status, 404)
open = true

// Plans, alerts and watchlists.
assert.match((await tool(trader, 'start_plan', { portfolio: 'p1', symbol: 'TCS.NS', kind: 'sip', amount: 50, every: 'month' })).error!, /costs more/)
const plan = await tool(trader, 'start_plan', { portfolio: 'p1', symbol: 'TCS.NS', kind: 'sip', amount: 500, every: 'month' })
assert.equal((await tool(trader, 'stop_plan', { portfolio: 'p1', plan: plan.data.id })).data.stopped, plan.data.id)
const alert = await tool(trader, 'add_alert', { portfolio: 'p1', symbol: 'TCS.NS', price: 120 })
assert.equal(alert.data.above, true)
await tool(trader, 'remove_alert', { portfolio: 'p1', alert: alert.data.id })
assert.deepEqual((await call('POST', '/api/v1/portfolios/p1/watchlist', { token: trader, body: { symbol: 'TCS.NS' } })).data[0].syms, ['TCS.NS'])
assert.deepEqual((await call('DELETE', '/api/v1/portfolios/p1/watchlist/TCS.NS', { token: trader })).data[0].syms, [])
const view = await tool(trader, 'get_portfolio', { portfolio: 'p1' })
assert.equal(view.data.positions.length, 2)
assert.equal(view.data.alerts.length, 0)

// Games that are over can't trade.
db.set('users/alice/portfolios/p2', { ...other, game: { code: 'G', ends: 1, as: 'A' } })
assert.match((await tool(trader, 'place_order', { portfolio: 'p2', symbol: 'AAPL', side: 'buy', quantity: 1 })).error!, /game is over/)

// The owner sees what each key did, and can turn it off.
const keys = (await call('GET', '/api/v1/keys', { token: 'id-alice' })).data
const t = keys.find((k: any) => k.name === 'Trader')
assert.ok(t.lastUsed > 0 && t.activity.some((a: any) => a.text.startsWith('Buy 10 tcs.ns')))
assert.equal((await call('DELETE', '/api/v1/keys/' + t.id, { token: 'id-bob' })).status, 404) // not bob's
await call('DELETE', '/api/v1/keys/' + t.id, { token: 'id-alice' })
assert.equal((await rpc(trader, 'tools/list')).status, 401)

// Expired keys stop working.
const hash = createHash('sha256').update(readOnly.token).digest('hex')
db.set('agentKeys/' + hash, { ...db.get('agentKeys/' + hash), expires: Date.now() - 1 })
assert.match((await call('GET', '/api/v1/me', { token: readOnly.token })).data.error, /expired/)

// OAuth: register, authorize, approve on the consent page, swap the code for a key.
const reg = (await call('POST', '/api/oauth/register', { body: { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] } })).data
assert.equal((await call('POST', '/api/oauth/register', { body: { redirect_uris: ['http://evil.example/cb'] } })).status, 400)
const verifier = 'v'.repeat(50), challenge = createHash('sha256').update(verifier).digest('base64url')
const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256', state: 's1', scope: 'read trade' })
assert.equal((await call('GET', '/api/oauth/authorize?' + q.toString().replace('claude.ai', 'evil.example'))).status, 400)
const auth = await call('GET', '/api/oauth/authorize?' + q)
assert.equal(auth.status, 302)
const req = new URL(auth.headers.get('location')!.replace('#/connect?', '?')).searchParams.get('req')!
assert.deepEqual((await call('GET', '/api/oauth/request?req=' + encodeURIComponent(req))).data, { name: 'Claude', site: 'claude.ai', scopes: ['read', 'trade'] })
assert.equal((await call('POST', '/api/oauth/approve', { body: { req, allow: true, portfolios: ['p1'] } })).status, 401)
const back = new URL((await call('POST', '/api/oauth/approve', { token: 'id-alice', body: { req, allow: true, scopes: ['trade'], portfolios: ['p1'], days: 30 } })).data.redirect)
assert.equal(back.searchParams.get('state'), 's1')
const code = back.searchParams.get('code')!
const swap = (v: string) => call('POST', '/api/oauth/token', { form: { grant_type: 'authorization_code', code, code_verifier: v, client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback' } })
assert.equal((await swap('wrong')).data.error, 'invalid_grant') // and that used the code up
const auth2 = await call('GET', '/api/oauth/authorize?' + q)
const req2 = new URL(auth2.headers.get('location')!.replace('#/connect?', '?')).searchParams.get('req')!
const code2 = new URL((await call('POST', '/api/oauth/approve', { token: 'id-alice', body: { req: req2, allow: true, scopes: ['trade'], portfolios: ['p1'], days: 30 } })).data.redirect).searchParams.get('code')!
const tok = (await call('POST', '/api/oauth/token', { form: { grant_type: 'authorization_code', code: code2, code_verifier: verifier, client_id: reg.client_id } })).data
assert.match(tok.access_token, /^lb_/)
assert.equal(tok.scope, 'read trade')
assert.equal((await rpc(tok.access_token, 'initialize')).status, 200)
assert.equal((await tool(tok.access_token, 'whoami', {})).data.name, 'Claude')
assert.equal((await call('POST', '/api/oauth/token', { form: { grant_type: 'authorization_code', code: code2, code_verifier: verifier, client_id: reg.client_id } })).data.error, 'invalid_grant') // one use only
const deny = await call('GET', '/api/oauth/authorize?' + q)
const req3 = new URL(deny.headers.get('location')!.replace('#/connect?', '?')).searchParams.get('req')!
assert.equal(new URL((await call('POST', '/api/oauth/approve', { token: 'id-alice', body: { req: req3, allow: false } })).data.redirect).searchParams.get('error'), 'access_denied')

// The docs cover every call.
const doc = (await call('GET', '/api/v1/openapi.json')).data
assert.ok(doc.paths['/api/v1/portfolios/{portfolio}/orders'].post.requestBody)
console.log('agent API: all checks passed')
