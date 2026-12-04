import { StrictMode, Suspense, lazy, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { AnimatePresence, LayoutGroup, MotionConfig, motion } from 'motion/react'
import {
  GoogleAuthProvider, createUserWithEmailAndPassword, onAuthStateChanged, sendPasswordResetEmail,
  signInWithEmailAndPassword, signInWithPopup, updateProfile, type User,
} from 'firebase/auth'
import { TESTER, api, auth, blip, enterTester, isTesterEmail, useTester, candles, events, mutate, nameOf, notify, savePlayer, savePortfolio, useQuotes, usePortfolios, useSettings } from './data'
import { cancelOrder, clearAlerts, corporate, ended, firedAlerts, marketOrder, newPortfolio, runPlans, settle, stopPlan, summary, type Portfolio } from './engine'
import { award, facts, progress } from './badges'
import { exchange, fractional, short, units } from './markets'
import { Games, StartFields } from './Games'
import { Markets } from './Browse'
import { Landing, Tour } from './Intro'
import { Analytics, History, Icon, SettingsPage, Watchlist } from './More'
const Connect = lazy(() => import('./Agents').then(m => ({ default: m.Connect })))
import { Bully, Empty, Modal, Num, Tabs, Term, Tick, Toaster, money, setCurrency, signedMoney, spring, tone, useToast } from './ui'
import './styles.css'

// The chart library is big, so it arrives after login, in the background, before a stock is opened.
const loadStock = () => import('./Stock')
const Stock = lazy(() => loadStock().then(m => ({ default: m.Stock })))
const Achievements = lazy(() => import('./Achievements').then(m => ({ default: m.Achievements })))
const Discover = lazy(() => import('./Discover').then(m => ({ default: m.Discover })))
// A tab left open across a new release asks for files that are gone; reloading picks up the new ones.
addEventListener('vite:preloadError', () => location.reload())

const useHash = () => useSyncExternalStore(cb => {
  addEventListener('hashchange', cb)
  return () => removeEventListener('hashchange', cb)
}, () => location.hash || '#/')

const FRIENDLY: Record<string, string> = {
  'auth/invalid-credential': 'That email and password don’t match.',
  'auth/email-already-in-use': 'That email already has an account. Try logging in.',
  'auth/weak-password': 'Pick a password with at least 6 characters.',
  'auth/invalid-email': 'That doesn’t look like an email address.',
  'auth/popup-closed-by-user': 'The Google window was closed. Try again when you’re ready.',
}

function Login({ start }: { start: 'in' | 'up' }) {
  const [mode, setMode] = useState(start)
  const [nick, setNick] = useState('')
  const [email, setEmail] = useState('')
  const [pass, setPass] = useState('')
  const [msg, setMsg] = useState('')
  const fail = (e: { code?: string }) => setMsg(FRIENDLY[e.code ?? ''] ?? `Something went wrong (${e.code ?? 'unknown'}). Try again.`)

  const tester = isTesterEmail(email)
  const [asking, setAsking] = useState(false)
  const [code, setCode] = useState('')

  async function submit(e: FormEvent) {
    e.preventDefault(); setMsg('')
    if (tester) return setAsking(true)
    try {
      if (mode === 'in') await signInWithEmailAndPassword(auth, email, pass)
      else {
        const c = await createUserWithEmailAndPassword(auth, email, pass)
        await updateProfile(c.user, { displayName: nick.trim() })
      }
    } catch (err) { fail(err as { code?: string }) }
  }

  return (
    <main className="login">
      <section className="login-art">
        <a className="link back" href="#/">← About LittleBulls</a>
        <motion.div initial={{ scale: 0.9, rotate: -4 }} animate={{ scale: 1, rotate: 0 }} transition={{ type: 'spring', bounce: 0.5, duration: 0.7 }}><Bully size={168} /></motion.div>
        <h1>LittleBulls<small>Paper trading for kids</small></h1>
        <p>Learn the stock market with real prices and pretend money. Nobody can lose real money here.</p>
      </section>
      {asking ? <section className="login-form">
        <h2>Tester code</h2>
        <form onSubmit={e => { e.preventDefault(); if (!enterTester(code)) setMsg('That code isn’t right.') }}>
          <label>6-digit code<input required autoFocus inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} /></label>
          {msg && <p className="note bad" role="alert">{msg}</p>}
          <motion.button className="primary buy" whileTap={{ scale: 0.97 }}>Open the tester portal</motion.button>
        </form>
        <button className="link" onClick={() => { setAsking(false); setCode(''); setMsg('') }}>← Back</button>
      </section> : <section className="login-form">
        <h2>{mode === 'up' ? 'Make your account' : 'Welcome back'}</h2>
        <form onSubmit={submit}>
          {mode === 'up' && <label>Nickname<input required={!tester} maxLength={24} value={nick} onChange={e => setNick(e.target.value)} autoComplete="nickname" /></label>}
          <label>Email<input required type="email" value={email} onChange={e => setEmail(e.target.value)} autoComplete="email" /></label>
          <label>Password<input required={!tester} type="password" minLength={6} value={pass} onChange={e => setPass(e.target.value)} autoComplete={mode === 'up' ? 'new-password' : 'current-password'} /></label>
          {msg && <p className="note bad" role="alert">{msg}</p>}
          <motion.button className="primary buy" whileTap={{ scale: 0.97 }}>{mode === 'up' ? 'Start trading' : 'Log in'}</motion.button>
        </form>
        <button className="ghost" onClick={() => signInWithPopup(auth, new GoogleAuthProvider()).catch(fail)}>
          <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.7 1.2 9.2 3.6l6.9-6.9C35.9 2.4 30.5 0 24 0 14.6 0 6.5 5.4 2.6 13.2l8 6.2C12.5 13.6 17.8 9.5 24 9.5z" /><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.5 2.9-2.2 5.4-4.6 7l7.2 5.6c4.2-3.9 7.2-9.6 7.2-17.1z" /><path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-8-6.2C.9 16.5 0 20.1 0 24s.9 7.5 2.6 10.8l7.9-6.2z" /><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.2-5.6c-2.2 1.5-5 2.4-8.7 2.4-6.2 0-11.5-4.1-13.4-9.8l-8 6.2C6.5 42.6 14.6 48 24 48z" /></svg>
          Continue with Google
        </button>
        <p className="muted">
          <button className="link" onClick={() => { setMode(mode === 'up' ? 'in' : 'up'); setMsg('') }}>{mode === 'up' ? 'I already have an account' : 'I need a new account'}</button>
          {mode === 'in' && <> · <button className="link" onClick={() => email ? sendPasswordResetEmail(auth, email).then(() => setMsg('Check your email for a reset link.')).catch(fail) : setMsg('Type your email first.')}>Forgot password</button></>}
        </p>
      </section>}
    </main>
  )
}

function NewPortfolio({ uid, onDone, onClose, first }: { uid: string; onDone: (id: string) => void; onClose?: () => void; first: boolean }) {
  const [name, setName] = useState(first ? 'My first portfolio' : '')
  const [amount, setAmount] = useState(100000)
  const [ex, setEx] = useState('NSE')
  const busy = useRef(false) // a ref because a double click can land before React redraws, and would make two portfolios
  const toast = useToast()
  function submit(e: FormEvent) {
    e.preventDefault()
    if (busy.current) return
    busy.current = true
    const p = newPortfolio(name.trim(), amount, ex)
    onDone(p.id) // the database shows a new portfolio to this tab at once; the save carries on behind it
    savePortfolio(uid, p).catch(() => { busy.current = false; toast({ title: 'That didn’t go through', body: 'Check your internet and try again.', mood: 'hmm' }) })
  }
  return (
    <Modal onClose={onClose} label="New portfolio">
      <Bully size={64} />
      <h2>{first ? 'Let’s fill your piggy bank' : 'New portfolio'}</h2>
      <p className="muted">A portfolio is your collection of trades. Try different ideas in different ones.</p>
      <form onSubmit={submit}>
        <label>Name it<input required maxLength={30} value={name} onChange={e => setName(e.target.value)} /></label>
        <StartFields ex={ex} setEx={setEx} amount={amount} setAmount={setAmount} what="This portfolio" />
        <motion.button className="primary buy" disabled={!amount} whileTap={{ scale: 0.97 }}>Create portfolio</motion.button>
      </form>
    </Modal>
  )
}

function Home({ uid, p }: { uid: string; p: Portfolio }) {
  const toast = useToast()
  const syms = [...Object.keys(p.positions), ...p.orders.map(o => o.sym)]
  const q = useQuotes(syms)
  const prices = Object.fromEntries(Object.values(q.bySym).map(x => [x.symbol, x.price]))
  const s = summary(p, prices)
  const [tab, setTab] = useState<'own' | 'wait' | 'plans'>('own')
  const plans = p.plans ?? []
  const gain = s.equity - p.start
  const parts = [['free', Math.max(s.available, 0)], ['dep', s.margin], ['hold', s.ordersMargin]] as const
  const total = parts.reduce((a, [, v]) => a + v, 0) || 1
  const held = Object.entries(p.positions)

  const close = (sym: string) => {
    const pos = p.positions[sym], px = prices[sym]
    if (!px) return
    mutate(uid, p.id, c => c.positions[sym] ? marketOrder(c, sym, pos.qty > 0 ? 'sell' : 'buy', Math.abs(c.positions[sym].qty), px) : null)
      .then(() => blip()).then(() => toast({ title: `Closed ${nameOf(sym)}`, body: 'That win or loss is now locked in.' }))
  }

  return (
    <div className="home">
      <header className="title">
        <div><h1>{p.name}</h1>
          <p className="muted">{gain === 0 ? `You started with ${money(p.start)}.` : <>You’re <b className={tone(gain)}>{gain > 0 ? 'up' : 'down'} {money(Math.abs(gain))}</b> since you started with {money(p.start)}.</>}</p>
        </div>
        <a className="primary buy small" href="#/stocks">Find something to trade</a>
      </header>
      <section className="card worth">
        <div className="worth-top">
          <div><Term k="worth">Total worth</Term><b className="answer"><Num value={s.equity} /></b></div>
          <Bully size={72} mood={s.equity < p.start ? 'hmm' : 'happy'} />
        </div>
        <div className="jar" role="img" aria-label={`Free ${money(s.available)}, deposit ${money(s.margin)}, on hold ${money(s.ordersMargin)}`}>
          {parts.map(([k, v]) => v > 0 && <motion.i key={k} className={k} initial={false} animate={{ flexGrow: v / total }} transition={spring} />)}
        </div>
        <dl className="legend">
          <div><dt><i className="free" /><Term k="available">Free</Term></dt><dd className="num"><Num value={s.available} /></dd></div>
          <div><dt><i className="dep" /><Term k="margin">Deposit</Term></dt><dd className="num"><Num value={s.margin} /></dd></div>
          <div><dt><i className="hold" /><Term k="ordersMargin">On hold</Term></dt><dd className="num"><Num value={s.ordersMargin} /></dd></div>
          <div><dt><Term k="balance">Your money</Term></dt><dd className="num"><Num value={s.balance} /></dd></div>
          <div><dt><Term k="realized">Locked in</Term></dt><dd className={'num ' + tone(s.realized)}><Num value={s.realized} format={signedMoney} /></dd></div>
          <div><dt><Term k="unrealized" end>Still open</Term></dt><dd className={'num ' + tone(s.unrealized)}><Num value={s.unrealized} format={signedMoney} /></dd></div>
        </dl>
        <p className="muted small-note">You can trade up to twice your money. <Term k="marginCall">What if I lose too much?</Term></p>
      </section>
      <section className="card">
        <Tabs id="home" value={tab} onChange={setTab} options={[['own', `What I have (${held.length})`], ['wait', `Waiting orders (${p.orders.length})`], ['plans', `Plans (${plans.length})`]]} />
        {tab === 'own' && (held.length ? (
          <div className="scroll"><table><thead><tr><th>Holding</th><th className="r">Amount</th><th className="r">My price</th><th className="r">Now</th><th className="r"><Term k="unrealized" end>Win or loss</Term></th><th /></tr></thead><tbody>
            <AnimatePresence initial={false}>{held.map(([sym, pos]) => {
              const px = prices[sym]; const pl = px ? (px - pos.avg) * pos.qty : null
              return <motion.tr key={sym} layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={spring}>
                <td><a href={'#/stock/' + sym}><b>{nameOf(sym)}</b></a><small>{pos.qty < 0 ? 'Sold first, buy back later' : short(sym)}</small></td>
                <td className="r num">{units(Math.abs(pos.qty))}</td><td className="r num">{money(pos.avg)}</td>
                <td className="r">{px ? <Tick value={px} /> : '—'}</td>
                <td className={'r num ' + tone(pl ?? 0)}>{pl === null ? '—' : signedMoney(pl)}</td>
                <td className="r"><button className="ghost tiny" disabled={!q.bySym[sym]?.open || !px || ended(p.game?.ends ?? 0)} title={q.bySym[sym]?.open ? '' : 'The market is closed'} onClick={() => close(sym)}>Close</button></td>
              </motion.tr>
            })}</AnimatePresence></tbody></table></div>
        ) : <Empty text="Nothing here yet. Find a stock you know, like the company behind your favourite biscuits." />)}
        {tab === 'wait' && (p.orders.length ? (
          <div className="scroll"><table><thead><tr><th>Holding</th><th>Plan</th><th className="r">Amount</th><th className="r">Price</th><th /></tr></thead><tbody>
            {p.orders.map(o => <tr key={o.id}>
              <td><a href={'#/stock/' + o.sym}><b>{nameOf(o.sym)}</b></a></td>
              <td>{o.side === 'buy' ? 'Buy' : 'Sell'} <Term k={o.type}>{o.type === 'limit' ? 'at my price' : 'if it reaches'}</Term></td>
              <td className="r num">{units(o.qty)}</td><td className="r num">{money(o.price)}</td>
              <td className="r"><button className="ghost tiny" onClick={() => mutate(uid, p.id, c => cancelOrder(c, o.id))}>Cancel</button></td>
            </tr>)}</tbody></table></div>
        ) : <Empty text="No waiting orders. When the market is closed, you can set a price and let your order wait for it." />)}
        {tab === 'plans' && (plans.length ? (
          <div className="scroll"><table><thead><tr><th>Holding</th><th>Plan</th><th className="r">Amount</th><th className="r">Next</th><th /></tr></thead><tbody>
            {plans.map(x => <tr key={x.id}>
              <td><a href={'#/stock/' + x.sym}><b>{nameOf(x.sym)}</b></a></td>
              <td><Term k={x.kind}>{x.kind === 'sip' ? 'Buy' : 'Sell'}</Term> every {x.every}</td>
              <td className="r num">{money(x.amount)}</td><td className="r muted">{new Date(x.next).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</td>
              <td className="r"><button className="ghost tiny" onClick={() => mutate(uid, p.id, c => stopPlan(c, x.id))}>Stop</button></td>
            </tr>)}</tbody></table></div>
        ) : <Empty text="No plans yet. On any stock’s page, tap Repeat to buy (SIP) or sell (SWP) the same amount every week or month." />)}
      </section>
    </div>
  )
}

/** Fills waiting orders and checks for margin calls, even for trades placed days ago. */
function useSettler(uid: string, p: Portfolio | undefined) {
  const toast = useToast()
  const latest = useRef(p)
  latest.current = p
  const key = p ? [p.id, ...p.orders.map(o => o.id), ...Object.keys(p.positions), ...p.alerts.map(a => a.id), ...(p.plans ?? []).map(x => x.id + x.next)].join() : ''
  useEffect(() => {
    if (!p || (!p.orders.length && !p.alerts.length && !p.plans?.length && !Object.keys(p.positions).length)) return
    let wait = 0
    const run = async () => {
      const now = latest.current!
      // Only alerts and orders need a hidden tab to keep working. A closed market can't reach anything, so it's checked rarely.
      const due = (now.plans ?? []).some(x => x.next <= Date.now())
      if (Date.now() < wait || (document.hidden && !now.orders.length && !now.alerts.length && !due)) return
      const orderSyms = [...new Set(now.orders.map(o => o.sym))]
      const syms = [...new Set([...orderSyms, ...(now.plans ?? []).map(x => x.sym), ...Object.keys(now.positions), ...now.alerts.map(a => a.sym)])]
      const oldest = (s: string) => Math.min(...now.orders.filter(o => o.sym === s).map(o => o.at))
      const [ev, hist, quotes] = await Promise.all([
        events(now).catch(() => null),
        Promise.all(orderSyms.map(async s => {
          const recent = await candles(s, 'orders') // small candles only go back a few days, so older orders also check daily ones
          return Date.now() - oldest(s) < 4 * 86400000 ? recent : [...await candles(s, '6M'), ...recent].sort((a, b) => a.t - b.t)
        })),
        api<{ open: boolean; quotes: { symbol: string; price: number; open: boolean }[] }>('quote?symbols=' + encodeURIComponent(syms.slice(0, 40).join(','))),
      ])
      wait = quotes.open ? 0 : Date.now() + 300000
      const byS = Object.fromEntries(orderSyms.map((s, i) => [s, hist[i]]))
      const prices = Object.fromEntries(quotes.quotes.map(x => [x.symbol, x.price]))
      const live = Object.fromEntries(quotes.quotes.map(x => [x.symbol, x]))
      // Splits come first, so waiting orders are compared with prices in today's share sizes.
      const change = (c: Portfolio) => {
        const acted = ev ? corporate(c, ev) : null, base = acted ?? c
        const settled = settle(base, byS, prices), hits = firedAlerts(settled ?? base, prices)
        const alerted = hits.length ? clearAlerts(settled ?? base, hits) : settled ?? acted, planned = runPlans(alerted ?? base, live, fractional)
        return { next: planned ?? alerted, settled, hits, base, planned, paid: base.trades.slice(0, base.trades.length - c.trades.length).reduce((s, t) => s + (t.div ? t.pnl : 0), 0) }
      }
      if (!change(now).next) return // nothing happened, which is nearly always, so no database read is spent finding that out
      let before = 0, after = 0, forced = false, fired: Portfolio['alerts'] = [], paid = 0, ran = 0
      await mutate(uid, now.id, c => {
        const { next, settled, hits, base, paid: got, planned } = change(c)
        before = base.trades.length; after = settled?.trades.length ?? before; forced = !!settled?.trades[0]?.forced; fired = hits; paid = got
        ran = planned ? planned.trades.length - (settled ?? base).trades.length : 0
        return next
      }, false)
      for (const a of fired) {
        const body = `${nameOf(a.sym)} reached ${money(a.price)}.`
        toast({ title: 'Your alert went off', body, mood: 'wow' })
        blip()
        notify('LittleBulls alert', body)
      }
      if (paid) toast(paid > 0
        ? { title: 'You got dividends', body: `Companies you own paid you ${money(paid)} as a thank-you for owning their shares.`, mood: 'wow' }
        : { title: 'You paid dividends', body: `You sold shares you don’t own, so you paid their owners ${money(-paid)}.`, mood: 'hmm' })
      if (after > before) notify('LittleBulls', forced ? 'Bully closed your trades to protect your money.' : 'A waiting order happened.')
      if (after > before) blip()
      if (ran) { blip(); toast({ title: ran > 1 ? 'Your plans ran' : 'Your plan ran', body: 'Bully bought or sold the amount you planned. See History for the details.', mood: 'wow' }) }
      if (forced) toast({ title: 'Bully closed your trades', body: 'Losses ate half your deposit, so your trades were closed to protect your money.', mood: 'hmm' })
      else if (after > before) toast({ title: 'A waiting order happened', body: 'The market reached your price. Check your portfolio.', mood: 'wow' })
    }
    run().catch(() => {})
    const t = setInterval(() => run().catch(() => {}), 30000)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid, key])
}

const NAV: [string, string][] = [['home', 'My money'], ['stocks', 'Markets'], ['watchlist', 'Watchlist'], ['discover', 'Discover'], ['games', 'Games'], ['analytics', 'Analytics'], ['history', 'History'], ['badges', 'Badges'], ['settings', 'Settings']]

function Shell({ user }: { user: User }) {
  const hash = useHash()
  const list = usePortfolios(user.uid)
  const [pid, setPid] = useState(() => { try { return localStorage.getItem('pid') ?? '' } catch { return '' } })
  const [adding, setAdding] = useState(false)
  const p = list?.find(x => x.id === pid) ?? list?.[0]
  const pick = (id: string) => { setPid(id); setAdding(false); try { localStorage.setItem('pid', id) } catch { /* private window */ } }
  const seenKey = 'tour:' + user.uid
  const [seen, setSeen] = useState(() => { try { return !!localStorage.getItem(seenKey) } catch { return true } })
  const [again, setAgain] = useState(false)
  useEffect(() => { if (hash === '#/tour') setAgain(true) }, [hash])
  // Runs once the first portfolio is made, so every tab has something to show, or when asked for again from the menu.
  const tour = !!list?.length && (again || !seen)
  const endTour = () => {
    setSeen(true); setAgain(false); try { localStorage.setItem(seenKey, '1') } catch { /* private window */ }
    if (location.hash === '#/tour') location.hash = '#/'
  }
  useSettler(user.uid, p)
  const set = useSettings(), toast = useToast()
  const nav = set.badges ? NAV : NAV.filter(([id]) => id !== 'badges')
  const badgeKey = 'badges:' + user.uid
  const [earned, setEarned] = useState<Record<string, number>>(() => { try { return JSON.parse(localStorage.getItem(badgeKey) ?? '{}') } catch { return {} } })
  const known = list ? facts(list, seen) : null
  // ponytail: dates live on this device; another device works them out again from the portfolios, dated the day it first sees them.
  useEffect(() => {
    if (!known) return
    let first = false
    try { first = localStorage.getItem(badgeKey) == null } catch { /* private window */ }
    const { earned: all, fresh } = award(earned, known)
    if (!fresh.length && !first) return
    setEarned(all); try { localStorage.setItem(badgeKey, JSON.stringify(all)) } catch { /* private window */ }
    if (!set.badges || !fresh.length) return
    if (first && fresh.length > 1) toast({ title: `You have ${fresh.length} badges`, body: 'See them all in the Badges tab.', mood: 'wow' })
    else for (const x of fresh) toast({ title: `New badge: ${x.icon} ${x.name}`, body: x.how, mood: 'wow' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(known)])
  // A game's leaderboard works out everyone's worth from what they hold, so holdings go to the game whenever they change.
  const hold = p?.game && !ended(p.game.ends) ? JSON.stringify([p.balance, p.positions]) : ''
  useEffect(() => {
    if (!p?.game || !hold) return
    const t = setTimeout(() => savePlayer(p.game!.code, user.uid, { name: p.game!.as, start: p.start, balance: p.balance, positions: p.positions, at: Date.now() }).catch(() => {}), 1000)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hold, p?.id])
  const stockSym = hash.startsWith('#/stock/') ? decodeURIComponent(hash.slice(8)) : ''
  const route = stockSym ? 'stock' : nav.some(([id]) => id === hash.slice(2)) ? hash.slice(2) : 'home'
  useEffect(() => { loadStock().catch(() => {}) }, [])
  useEffect(() => { document.querySelector('.nav.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [route]) // small phones scroll the tab bar
  const m = p ? exchange(p.exchange) : null
  if (m) setCurrency(m.currency, m.locale)

  return (
    <div className="shell">
      <nav className="side" aria-label="Main">
        <a className="brand" href="#/"><Bully size={36} /><span>LittleBulls</span></a>
        <label className="switch">Portfolio
          <select value={p?.id ?? ''} onChange={e => e.target.value === '+' ? setAdding(true) : pick(e.target.value)}>
            {list?.map(x => <option key={x.id} value={x.id}>{x.name} · {x.exchange}</option>)}
            <option value="+">+ New portfolio</option>
          </select>
        </label>
        <LayoutGroup>
          <div className="nav-links">{nav.map(([id, label]) => {
            const on = route === id || (id === 'stocks' && route === 'stock')
            return <a key={id} href={id === 'home' ? '#/' : '#/' + id} className={'nav' + (on ? ' on' : '')} aria-current={on ? 'page' : undefined}>
              {on && <motion.i layoutId="nav" transition={spring} />}<Icon name={id} /><span>{label}</span>
            </a>
          })}</div>
        </LayoutGroup>
        <div className="me"><span>{user.displayName || 'Trader'}</span><a className="link" href="#/tour">Take the tour</a></div>
      </nav>
      <main className="canvas">
        {list === null ? <div className="boot"><Bully size={72} /><p className="muted">Opening your piggy bank…</p></div> : p && (
          <>
            {route === 'home' && <Home uid={user.uid} p={p} />}
            {route === 'stocks' && <Markets key={p.exchange} ex={p.exchange} />}
            {route === 'watchlist' && <Watchlist uid={user.uid} p={p} />}
            {route === 'analytics' && <Analytics p={p} />}
            {route === 'history' && <History p={p} />}
            {route === 'settings' && <SettingsPage user={user} p={p} list={list ?? []} />}
            {route === 'games' && <Games user={user} p={p} list={list} pick={pick} />}
            <Suspense fallback={<div className="boot"><Bully size={72} /></div>}>
              {route === 'badges' && <Achievements name={user.displayName || 'A LittleBulls trader'} earned={earned} progress={progress(known!)} />}
              {route === 'discover' && <Discover key={p.exchange} ex={p.exchange} />}
              {route === 'stock' && <Stock key={stockSym + p.id} uid={user.uid} p={p} symbol={stockSym} />}
            </Suspense>
          </>
        )}
      </main>
      <AnimatePresence>
        {tour && <Tour key="tour" route={route} onClose={endTour} />}
        {list && !tour && (list.length === 0 || adding) && (
          <NewPortfolio uid={user.uid} first={list.length === 0} onDone={pick} onClose={list.length ? () => setAdding(false) : undefined} />
        )}
      </AnimatePresence>
    </div>
  )
}

function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined)
  const tester = useTester()
  useEffect(() => onAuthStateChanged(auth, setUser), [])
  const hash = useHash()
  useEffect(() => { document.getElementById('about')!.hidden = true }, []) // index.html's text is for search engines; the landing page says it all
  if (user === undefined) return <div className="boot full"><Bully size={72} /></div>
  if (tester) return <Shell key={TESTER} user={{ uid: TESTER, displayName: 'Tester', email: null, providerData: [] } as unknown as User} />
  if (hash.startsWith('#/connect')) return user ? <Suspense fallback={null}><Connect user={user} /></Suspense> : <Login start="in" />
  if (user) return <Shell key={user.uid} user={user} />
  return hash === '#/login' || hash === '#/signin' ? <Login key={hash} start={hash === '#/login' ? 'up' : 'in'} /> : <Landing />
}

function Root() {
  const { calm } = useSettings()
  return <MotionConfig reducedMotion={calm ? 'always' : 'user'}><Toaster><App /></Toaster></MotionConfig>
}

if (import.meta.env.PROD) navigator.serviceWorker?.register('/sw.js').catch(() => {})

createRoot(document.getElementById('root')!).render(<StrictMode><Root /></StrictMode>)
