// AI agents: keys that let an AI app use your account, and the page where you approve an app that connects by itself.
import { useEffect, useState } from 'react'
import type { User } from 'firebase/auth'
import { auth, usePortfolios } from './data'
import type { Portfolio } from './engine'
import { Toggle } from './More'
import { Bully, FA, LogText, useToast } from './ui'
import { faKey, faLink } from '@fortawesome/free-solid-svg-icons'

type Key = { id: string; name: string; scopes: string[]; portfolios: string[]; expires: number; created: number; lastUsed: number; client: 'key' | 'oauth'; activity: { at: number; text: string }[] }
type Grant = { scopes: string[]; portfolios: string[]; days: number }

async function call<T>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
  const token = await auth.currentUser!.getIdToken()
  const r = await fetch('/api' + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const d = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(d.error ?? 'That didn’t work. Try again.')
  return d
}

const CAN: [string, string][] = [['trade', 'Place pretend trades and plans'], ['lists', 'Change watchlists and alerts']]
const WHEN: [number, string][] = [[7, 'A week'], [30, 'A month'], [90, '3 months'], [365, 'A year'], [0, 'Never']]
const day = (t: number) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
const when = (t: number) => new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })

function Choose({ g, set, list }: { g: Grant; set: (g: Grant) => void; list: Portfolio[] }) {
  const flip = (xs: string[], x: string, on: boolean) => on ? [...xs, x] : xs.filter(y => y !== x)
  const all = g.portfolios.includes('*')
  return <>
    <p className="muted">It can always see the portfolios you pick. It can also:</p>
    {CAN.map(([k, label]) => <Toggle key={k} on={g.scopes.includes(k)} set={v => set({ ...g, scopes: flip(g.scopes, k, v) })} label={label} />)}
    <Toggle on={all} set={v => set({ ...g, portfolios: v ? ['*'] : [] })} label="All my portfolios, and new ones too" />
    {!all && list.map(p => <Toggle key={p.id} on={g.portfolios.includes(p.id)} set={v => set({ ...g, portfolios: flip(g.portfolios, p.id, v) })} label={p.name} />)}
    <label className="toggle"><span>Stops working after</span>
      <select aria-label="Stops working after" value={g.days} onChange={e => set({ ...g, days: Number(e.target.value) })}>{WHEN.map(([d, l]) => <option key={d} value={d}>{l}</option>)}</select></label>
  </>
}

/** The Settings section: make keys, see what each one did, turn them off. */
export function Agents({ list }: { list: Portfolio[] }) {
  const toast = useToast()
  const [keys, setKeys] = useState<Key[] | null>(null)
  const [name, setName] = useState('')
  const [g, setG] = useState<Grant>({ scopes: [], portfolios: ['*'], days: 30 })
  const [made, setMade] = useState('')
  const load = () => call<Key[]>('/v1/keys').then(setKeys).catch(() => setKeys([]))
  useEffect(() => { load() }, [])
  const oops = (e: Error) => toast({ title: 'That didn’t work', body: e.message, mood: 'hmm' })
  const names = (k: Key) => k.portfolios.includes('*') ? 'all portfolios' : k.portfolios.map(id => list.find(p => p.id === id)?.name ?? 'a deleted portfolio').join(', ')
  const mcp = location.origin + '/api/mcp'
  return (
    <section className="card agents">
      <h2>AI agents</h2>
      <p className="muted">Let AI apps see your portfolios and trade pretend money for you. You pick what each one may do. Everything they change shows in History with their name.</p>
      <p className="muted">Apps that connect by themselves, like Claude: add <code>{mcp}</code> as a connector, then approve it here. Other apps: make a key, then send it as <code>Authorization: Bearer</code>. <a className="link" href="/api/v1/openapi.json" target="_blank" rel="noreferrer">API docs</a></p>
      {made && <div className="made" role="status">
        <p><b>Copy this key now.</b> You won’t see it again.</p>
        <code className="token">{made}</code>
        <div className="button-row">
          <button className="ghost tiny" onClick={() => navigator.clipboard.writeText(made).then(() => toast({ title: 'Copied', body: 'Paste it into your AI app.' }))}>Copy</button>
          <button className="ghost tiny" onClick={() => setMade('')}>Done</button>
        </div>
      </div>}
      <form onSubmit={e => {
        e.preventDefault()
        call<{ token: string }>('/v1/keys', { name: name.trim(), ...g }).then(r => { setMade(r.token); setName(''); load() }).catch(oops)
      }}>
        <input required aria-label="Key name" maxLength={40} placeholder="A name, like the app it’s for" value={name} onChange={e => setName(e.target.value)} />
        <Choose g={g} set={setG} list={list} />
        <button className="ghost tiny" disabled={!g.portfolios.length}>Make a key</button>
      </form>
      {keys?.map(k => (
        <div key={k.id} className="agent">
          <div className="toggle"><span><FA i={k.client === 'oauth' ? faLink : faKey} /> {k.name}
            <small>Can see {names(k)}{k.scopes.includes('trade') ? ', trade' : ''}{k.scopes.includes('lists') ? ', change lists and alerts' : ''}.
              {' '}{k.expires ? (k.expires < Date.now() ? 'Expired ' : 'Works until ') + day(k.expires) : 'Never expires'}. {k.lastUsed ? 'Last used ' + when(k.lastUsed) : 'Not used yet'}.</small></span>
            <button className="ghost tiny danger" onClick={() => { if (confirm(`Turn off ${k.name}? Apps using it stop working right away.`)) call('/v1/keys/' + k.id, undefined, 'DELETE').then(load).catch(oops) }}>Turn off</button>
          </div>
          {k.activity.length > 0 && <details><summary>What it did</summary>
            <ul>{k.activity.map((a, i) => <li key={i}><small>{when(a.at)}</small> <LogText text={a.text} /></li>)}</ul></details>}
        </div>
      ))}
    </section>
  )
}

/** Where an app that connected by itself sends you to say yes or no. */
export function Connect({ user }: { user: User }) {
  const list = usePortfolios(user.uid) ?? []
  const req = new URLSearchParams(location.hash.split('?')[1] ?? '').get('req') ?? ''
  const [info, setInfo] = useState<{ name: string; site: string } | null | 'gone'>(null)
  const [g, setG] = useState<Grant>({ scopes: [], portfolios: ['*'], days: 30 })
  const [msg, setMsg] = useState('')
  useEffect(() => {
    fetch('/api/oauth/request?req=' + encodeURIComponent(req)).then(r => r.ok ? r.json() : Promise.reject())
      .then(i => { setInfo(i); setG(x => ({ ...x, scopes: i.scopes.filter((s: string) => s !== 'read') })) }).catch(() => setInfo('gone'))
  }, [req])
  const answer = (allow: boolean) => call<{ redirect: string }>('/oauth/approve', { req, allow, ...g }).then(r => { location.href = r.redirect }).catch((e: Error) => setMsg(e.message))
  return (
    <main className="login">
      <section className="login-art">
        <a className="link back" href="#/">← Back to LittleBulls</a>
        <div><Bully size={120} mood="wow" /></div>
        <h1>Connect an app</h1>
        <p>It will use your account with pretend money only, and only in the ways you allow.</p>
      </section>
      <section className="login-form">
        {info === null ? <p className="muted">Loading…</p> : info === 'gone' ? <>
          <h2>This request has expired</h2><p className="muted">Start connecting again from the app.</p>
        </> : <>
          <h2>{info.name} wants to use your LittleBulls</h2>
          <p className="muted">Signed in as {user.displayName || user.email}. It will send you back to {info.site}.</p>
          <Choose g={g} set={setG} list={list} />
          {msg && <p className="note bad" role="alert">{msg}</p>}
          <button className="primary buy" disabled={!g.portfolios.length} onClick={() => answer(true)}>Allow</button>
          <button className="ghost" onClick={() => answer(false)}>Don’t allow</button>
          <p className="muted">You can turn it off any time in Settings → AI agents.</p>
        </>}
      </section>
    </main>
  )
}
