import { Suspense, lazy, useEffect, useState, type FormEvent } from 'react'
import { sendPasswordResetEmail, updateProfile, type User } from 'firebase/auth'
// Pro tools load only when someone turns them on.
const Agents = lazy(() => import('./Agents').then(m => ({ default: m.Agents })))
import { TESTER, askToNotify, auth, deletePortfolio, logOut, mutate, nameOf, preload, remember, removePlayer, setSetting, useQuotes, useSearch, useSettings } from './data'
import { FEE, analytics, balanceHistory, resetPortfolio, uid as newId, type Portfolio } from './engine'
import { exchange, short, units } from './markets'
import { Empty, Tabs, Term, Tick, money, signedMoney, tone, useToast, LogText } from './ui'

const ICONS: Record<string, string> = {
  home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z',
  stocks: 'M4 19l5-6 4 4 7-9M15 8h5v5',
  watchlist: 'M12 4l2.4 5 5.6.8-4 3.9.9 5.5-4.9-2.6-4.9 2.6.9-5.5-4-3.9 5.6-.8z',
  discover: 'M12 21a9 9 0 100-18 9 9 0 000 18zM15.5 8.5l-2 5-5 2 2-5z',
  analytics: 'M5 20v-7M12 20V5M19 20v-11',
  history: 'M4 12a8 8 0 108-8 8 8 0 00-6 2.7L4 9M4 4v5h5M12 8v4l3 2',
  settings: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 4.5v5h4v-5zM6 14.5v5h4v-5z',
  badges: 'M8 3h8l-2.5 6h-3zM12 21a6 6 0 100-12 6 6 0 000 12zM12 13l1 2 2 .3-1.5 1.4.4 2.1-1.9-1-1.9 1 .4-2.1L9 15.3l2-.3z',
  games: 'M8 4h8v5a4 4 0 01-8 0zM8 6H5a3 3 0 003 4M16 6h3a3 3 0 01-3 4M12 13v4M8 20h8M10 17h4',
}
export const Icon = ({ name }: { name: string }) => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={ICONS[name]} /></svg>
)

const Curve = lazy(() => import('./Curve')) // the chart library only loads for those who open a chart

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
const time = (at: number) => `${day(at)}, ${new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`

export function Watchlist({ uid, p }: { uid: string; p: Portfolio }) {
  const set = useSettings()
  const list = p.watchlists.find(l => l.id === set.list) ?? p.watchlists[0]
  const [naming, setNaming] = useState('')
  const [adding, setAdding] = useState(false)
  const [text, setText] = useState('')
  const found = useSearch(text, p.exchange) ?? []
  const q = useQuotes(list.syms)
  const change = (id: string, syms: (s: string[]) => string[]) => mutate(uid, p.id, c => ({ ...c, watchlists: c.watchlists.map(l => l.id === id ? { ...l, syms: syms(l.syms) } : l) }))
  function create(e: FormEvent) {
    e.preventDefault()
    const id = newId(), name = naming.trim().slice(0, 24)
    mutate(uid, p.id, c => ({ ...c, watchlists: [...c.watchlists, { id, name, syms: [] }] })).then(() => setSetting({ list: id }))
    setNaming(''); setAdding(false)
  }
  return (
    <div className="stocks">
      <header className="title"><div><h1>Watchlist</h1><p className="muted">Stocks you want to keep an eye on, without buying them.</p></div></header>
      <div className="list-bar">
        <Tabs id="lists" value={list.id} onChange={id => setSetting({ list: id })} options={p.watchlists.map(l => [l.id, l.name])} />
        <button className="ghost tiny" onClick={() => setAdding(a => !a)}>New list</button>
        {p.watchlists.length > 1 && <button className="ghost tiny" onClick={() => {
          if (confirm(`Delete the list “${list.name}”?`)) mutate(uid, p.id, c => ({ ...c, watchlists: c.watchlists.filter(l => l.id !== list.id) }))
        }}>Delete list</button>}
      </div>
      {adding && <form className="inline-form" onSubmit={create}><input autoFocus required aria-label="List name" placeholder="Name your list" maxLength={24} value={naming} onChange={e => setNaming(e.target.value)} /><button className="primary buy small">Create</button></form>}
      <input className="search" type="search" aria-label="Add a stock" placeholder={`Add a stock to ${list.name}`} value={text} onChange={e => setText(e.target.value)} />
      {found.length > 0 && <section className="card stock-list">{found.slice(0, 6).map(r => (
        <button key={r.symbol} className="row-btn" onClick={() => { remember(r.symbol, r.name); change(list.id, s => s.includes(r.symbol) ? s : [...s, r.symbol]); setText('') }}>
          <span><b>{r.name}</b><small>{short(r.symbol)}</small></span><span className="muted">Add</span>
        </button>
      ))}</section>}
      <section className="card stock-list">
        {!list.syms.length && <Empty text="Nothing here yet. Search above, or tap Watch on any stock’s page." />}
        {list.syms.map(sym => {
          const x = q.bySym[sym]; const pct = x ? (x.price - x.prev) / x.prev * 100 : 0
          return <div className="watch-row" key={sym}>
            <a href={'#/stock/' + sym} onPointerEnter={() => preload(sym)}>
              <span><b>{x?.name ?? nameOf(sym)}</b><small>{short(sym)}</small></span>
              {x && <span className="r"><Tick value={x.price} /><small className={'num ' + tone(pct)}>{pct >= 0 ? '+' : ''}{pct.toFixed(2)}%</small></span>}
            </a>
            <button className="ghost tiny" aria-label={`Remove ${nameOf(sym)}`} onClick={() => change(list.id, s => s.filter(y => y !== sym))}>Remove</button>
          </div>
        })}
      </section>
    </div>
  )
}

export function Analytics({ p }: { p: Portfolio }) {
  const a = analytics(p)
  const stats: [string, string, string, string][] = [
    ['winRate', 'Trades that won', `${a.winRate.toFixed(0)}%`, `${a.wins} of ${a.count}`],
    ['profitFactor', 'Wins vs losses', a.profitFactor == null ? '—' : a.profitFactor.toFixed(2), 'Above 1 is good'],
    ['expectancy', 'Average trade', signedMoney(a.expectancy), 'Per finished trade'],
    ['', 'Average win', money(a.avgWin), `Best ${money(a.best)}`],
    ['', 'Average loss', money(a.avgLoss), `Worst ${money(Math.abs(a.worst))}`],
    ['drawdown', 'Toughest stretch', money(a.drawdown), `Best stretch ${money(a.runup)}`],
    ['fee', 'Trading costs paid', money(a.fees), p.fee ? `${p.fee}% of every trade` : 'Costs are off'],
    ['dividend', 'Dividends', signedMoney(a.dividends), 'Paid to you while you owned shares'],
  ]
  return (
    <div className="stocks">
      <header className="title"><div><h1>Analytics</h1><p className="muted">How your finished trades in {p.name} have gone.</p></div></header>
      {!a.count && !a.fees && !a.dividends ? <section className="card"><Empty text="Finish a trade and Bully will start working out how you’re doing." /></section> : <>
        <section className="card">
          <h2>Wins and losses added up <b className={'num ' + tone(a.total)}>{signedMoney(a.total)}</b></h2>
          {a.curve.length > 0 && <Suspense fallback={<div className="curve" />}><Curve points={a.curve} /></Suspense>} {/* costs or dividends alone leave no line to draw */}
        </section>
        <section className="stats">{stats.map(([k, label, value, sub]) => (
          <div className="card" key={label}><Term k={k}>{label}</Term><b className="num">{value}</b><small>{sub}</small></div>
        ))}</section>
        <section className="card">
          <h2>Stock by stock</h2>
          <dl className="rows">{a.byStock.map(([sym, pnl]) => <div key={sym}><dt><a href={'#/stock/' + sym}>{nameOf(sym)}</a></dt><dd className={'num ' + tone(pnl)}>{signedMoney(pnl)}</dd></div>)}</dl>
        </section>
      </>}
    </div>
  )
}

const KIND = { market: 'Right now', limit: 'At my price', stop: 'If it reaches' }

export function History({ p }: { p: Portfolio }) {
  const [tab, setTab] = useState<'orders' | 'trades' | 'money' | 'log'>('orders')
  const balances = balanceHistory(p)
  return (
    <div className="stocks">
      <header className="title"><div><h1>History</h1><p className="muted">Everything that has happened in {p.name}.</p></div></header>
      <section className="card">
        <Tabs id="hist" value={tab} onChange={setTab} options={[['orders', 'Orders'], ['trades', 'Trades'], ['money', 'Money'], ['log', 'Activity']]} />
        {tab === 'orders' && (p.done.length ? (
          <div className="scroll"><table><thead><tr><th>Stock</th><th>Plan</th><th className="r">Shares</th><th className="r">Price</th><th>Result</th><th className="r">When</th></tr></thead><tbody>
            {p.done.map(o => <tr key={o.id}>
              <td><a href={'#/stock/' + o.sym}><b>{nameOf(o.sym)}</b></a></td>
              <td>{o.side === 'buy' ? 'Buy' : 'Sell'}<small>{o.exit === 'tp' ? 'Take my win' : o.exit === 'sl' ? 'Stop my loss' : KIND[o.type]}</small></td>
              <td className="r num">{units(o.qty)}</td><td className="r num">{money(o.price)}</td>
              <td>{o.status === 'filled' ? 'Happened' : 'Cancelled'}</td><td className="r muted">{time(o.closed)}</td>
            </tr>)}</tbody></table></div>
        ) : <Empty text="Orders that happened or were cancelled will show up here." />)}
        {tab === 'trades' && (p.trades.length ? (
          <div className="scroll"><table><thead><tr><th>Stock</th><th>What happened</th><th className="r">Price</th><th className="r"><Term k="realized" end>Locked in</Term></th><th className="r">When</th></tr></thead><tbody>
            {p.trades.slice(0, 200).map(t => <tr key={t.id}>
              <td><a href={'#/stock/' + t.sym}><b>{nameOf(t.sym)}</b></a></td>
              <td>{t.div ? `Dividend on ${units(t.qty)}` : <>{t.forced ? 'Bully closed ' : t.side === 'buy' ? 'Bought ' : 'Sold '}{units(t.qty)}</>}{t.forced && <small>Losses ate half the deposit</small>}{t.fee ? <small>Cost {money(t.fee)}</small> : null}</td>
              <td className="r num">{money(t.price)}</td>
              <td className={'r num ' + tone(t.pnl)}>{t.pnl ? signedMoney(t.pnl) : '—'}</td>
              <td className="r muted">{time(t.at)}</td>
            </tr>)}</tbody></table></div>
        ) : <Empty text="Your trades will show up here." />)}
        {tab === 'money' && (balances.length ? (
          <div className="scroll"><table><thead><tr><th>From</th><th className="r">Change</th><th className="r"><Term k="balance" end>Your money</Term></th><th className="r">When</th></tr></thead><tbody>
            {balances.slice(0, 200).map((b, i) => <tr key={i}><td>{nameOf(b.sym)}{b.div ? <small>Dividend</small> : b.fee ? <small>Includes a {money(b.fee)} cost</small> : null}</td><td className={'r num ' + tone(b.change)}>{signedMoney(b.change)}</td><td className="r num">{money(b.balance)}</td><td className="r muted">{time(b.at)}</td></tr>)}
          </tbody></table></div>
        ) : <Empty text={`You started with ${money(p.start)}. It changes when you finish a trade.`} />)}
        {tab === 'log' && (p.log.length ? <ul className="plain">{p.log.map((l, i) => <li key={i}><span><LogText text={l.text} /></span><small>{time(l.at)}</small></li>)}</ul>
          : <Empty text="Everything you do in this portfolio will be listed here." />)}
      </section>
    </div>
  )
}

// Chrome and Android offer an install prompt; it has to be caught when it fires and used later.
let installer: (Event & { prompt: () => void }) | null = null
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installer = e as typeof installer })

export const Toggle = ({ on, set, label, hint }: { on: boolean; set: (v: boolean) => void; label: string; hint?: string }) => (
  <label className="toggle"><span>{label}{hint && <small>{hint}</small>}</span><input type="checkbox" role="switch" checked={on} onChange={e => set(e.target.checked)} /></label>
)

export function SettingsPage({ user, p, list }: { user: User; p: Portfolio; list: Portfolio[] }) {
  const toast = useToast()
  const s = useSettings()
  const [nick, setNick] = useState(user.displayName ?? '')
  const [start, setStart] = useState(p.start)
  const [name, setName] = useState(p.name)
  const blocked = 'Notification' in window && Notification.permission === 'denied'
  useEffect(() => { setName(p.name); setStart(p.start) }, [p.id, p.name, p.start])
  return (
    <div className="stocks settings">
      <header className="title"><div><h1>Settings</h1></div></header>
      <section className="card">
        <h2>Trading</h2>
        <Toggle on={s.chartButtons} set={v => setSetting({ chartButtons: v })} label="Buy and Sell buttons on the chart" />
        <Toggle on={s.askFirst} set={v => setSetting({ askFirst: v })} label="Ask me before those buttons trade" hint="Turn this off for one-tap trading." />
        <Toggle on={s.chartLines} set={v => setSetting({ chartLines: v })} label="Show my orders and shares on the chart" />
        <Toggle on={s.sound} set={v => setSetting({ sound: v })} label="Play a sound when a trade happens" />
        <label className="toggle"><span>Shares to start with on each stock</span>
          <input className="tiny-input" inputMode="numeric" aria-label="Shares to start with" value={s.shares} onChange={e => setSetting({ shares: Math.max(1, Math.floor(Number(e.target.value)) || 1) })} /></label>
      </section>
      <section className="card">
        <h2>Alerts</h2>
        <Toggle on={s.notify} set={v => { if (v) askToNotify().then(ok => { if (!ok) toast({ title: 'Your browser said no', body: 'Allow notifications for this site in your browser’s settings.', mood: 'hmm' }) }); else setSetting({ notify: false }) }}
          label="Browser notifications" hint={blocked ? 'Blocked in your browser’s settings for this site.' : 'For price alerts and waiting orders, while LittleBulls is open.'} />
      </section>
      <section className="card">
        <h2>This portfolio</h2>
        <p className="muted">Trades on {exchange(p.exchange).name}, in {exchange(p.exchange).currency}.</p>
        <form className="inline-form" onSubmit={e => { e.preventDefault(); mutate(user.uid, p.id, c => ({ ...c, name: name.trim() })).then(() => toast({ title: 'Renamed', body: name.trim() })) }}>
          <input required aria-label="Portfolio name" maxLength={30} value={name} onChange={e => setName(e.target.value)} /><button className="ghost tiny">Rename</button>
        </form>
        {p.game ? <p className="muted">Part of a game, code <b className="code">{p.game.code}</b>. Every player has the same money, market and costs, so it can’t be started again or changed.</p> : <>
        <label className="toggle"><span>Trading costs<small>Real brokers charge for every trade. Off makes trading free, which real trading never is.</small></span>
          <select aria-label="Cost of each trade" value={p.fee} onChange={e => { const fee = Number(e.target.value); mutate(user.uid, p.id, c => ({ ...c, fee })) }}>
            {[...new Set([0, 0.05, FEE, 0.25, 0.5, 1, p.fee])].sort((a, b) => a - b).map(f => <option key={f} value={f}>{f ? `${f}% a trade` : 'Off'}</option>)}
          </select></label>
        <form className="inline-form" onSubmit={e => {
          e.preventDefault()
          if (confirm(`Start ${p.name} again with ${money(start)}? All its trades, orders and alerts will be gone.`))
            mutate(user.uid, p.id, c => resetPortfolio(c, start)).then(() => toast({ title: 'Fresh start', body: `You have ${money(start)} again.` }))
        }}>
          <input aria-label="Money to start again with" inputMode="numeric" value={start || ''} onChange={e => setStart(Math.min(1e9, Number(e.target.value.replace(/\D/g, ''))))} />
          <button className="ghost tiny" disabled={!start}>Start again</button>
        </form></>}
        <button className="ghost tiny danger" onClick={() => {
          if (!confirm(`Delete ${p.name} for good?${p.game ? ' You’ll also leave its game.' : ''} This can’t be undone.`)) return
          if (p.game) removePlayer(p.game.code, user.uid).catch(() => {}) // a game that's over or gone keeps its board as it was
          deletePortfolio(user.uid, p.id)
        }}>{p.game ? 'Leave the game and delete this portfolio' : 'Delete this portfolio'}</button>
      </section>
      <section className="card">
        <h2>App</h2>
        <Toggle on={s.calm} set={v => setSetting({ calm: v })} label="Fewer animations" />
        <Toggle on={s.badges} set={v => setSetting({ badges: v })} label="Badges and achievements" hint="Off hides the Badges tab and its pop-ups. Badges you earn are still kept." />
        {user.uid !== TESTER && <Toggle on={s.pro} set={v => setSetting({ pro: v })} label="Pro tools" hint="Let AI apps like Claude trade for you, and use the API." />}
        <div className="toggle"><span>Install LittleBulls<small>On iPhone or iPad: open it in Safari, tap Share, then Add to Home Screen.</small></span>
          <button className="ghost tiny" onClick={() => {
            if (installer) installer.prompt()
            else toast({ title: 'Nothing to install here', body: 'It’s either installed already, or this browser installs from its own menu.', mood: 'hmm' })
          }}>Install</button></div>
      </section>
      {s.pro && user.uid !== TESTER && <Suspense fallback={null}><Agents list={list} /></Suspense>}
      <section className="card">
        <h2>Account</h2>
        <form className="inline-form" onSubmit={e => { e.preventDefault(); updateProfile(user, { displayName: nick.trim() }).then(() => toast({ title: 'Nickname saved', body: nick.trim() })) }}>
          <input required aria-label="Nickname" maxLength={30} value={nick} onChange={e => setNick(e.target.value)} /><button className="ghost tiny">Save nickname</button>
        </form>
        <div className="button-row">
          {user.providerData.some(x => x.providerId === 'password') && <button className="ghost tiny" onClick={() => sendPasswordResetEmail(auth, user.email!).then(() => toast({ title: 'Check your email', body: 'A link to change your password is on its way.' }))}>Change password</button>}
          <button className="ghost tiny" onClick={logOut}>Log out</button>
        </div>
      </section>
    </div>
  )
}
