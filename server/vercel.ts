// The Vercel function: core.ts with Firestore behind it. Built into api/agent.js by `npm run build:api`.
import { createVerify } from 'node:crypto'
import type { Firestore } from 'firebase-admin/firestore'
import { handle, httpMarket, type Doc, type Store } from './core.ts'

const sa = () => JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT ?? '{}')
// Firebase loads only for account calls, so market calls and docs start fast and use less CPU.
let db: Promise<Firestore> | undefined
const fs = () => db ??= (async () => {
  const [{ cert, getApps, initializeApp }, { getFirestore }] = await Promise.all([import('firebase-admin/app'), import('firebase-admin/firestore')])
  const d = getFirestore(getApps()[0] ?? initializeApp({ credential: cert(sa()) }))
  d.settings({ ignoreUndefinedProperties: true }) // like the app's own client
  return d
})()
const store: Store = {
  get: async path => (await (await fs()).doc(path).get()).data() ?? null,
  set: async (path, d) => { await (await fs()).doc(path).set(d) },
  del: async path => { await (await fs()).doc(path).delete() },
  list: async (coll, where) => {
    const c = (await fs()).collection(coll), s = await (where ? c.where(where[0], '==', where[1]) : c).get()
    return s.docs.map(d => [d.id, d.data()] as [string, Doc])
  },
  update: async (path, fn) => { const f = await fs(); return f.runTransaction(async t => {
    const ref = f.doc(path), s = await t.get(ref), next = fn(s.exists ? s.data()! : null)
    if (next) t.set(ref, next); else if (s.exists) t.delete(ref)
    return next
  }) },
}
// Checks a Firebase ID token by hand: firebase-admin/auth pulls in a library Vercel's runtime can't load.
let certs: { at: number; keys: Record<string, string> } | undefined
const b64 = (s: string) => Buffer.from(s, 'base64url')
async function verifyUser(token: string) {
  const [h, p, sig] = token.split('.'), head = JSON.parse(b64(h).toString()), body = JSON.parse(b64(p).toString())
  if (!certs || certs.at < Date.now()) {
    const r = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com')
    certs = { at: Date.now() + 3600_000, keys: await r.json() }
  }
  const pid = sa().project_id, now = Date.now() / 1000, key = certs.keys[head.kid]
  const ok = head.alg === 'RS256' && key && createVerify('RSA-SHA256').update(h + '.' + p).verify(key, b64(sig))
    && body.aud === pid && body.iss === 'https://securetoken.google.com/' + pid && body.exp > now && body.iat <= now + 60 && body.sub
  if (!ok) throw new Error('bad token')
  return { uid: body.sub as string }
}

function serve(req: Request) {
  const u = new URL(req.url), origin = process.env.PUBLIC_ORIGIN ?? `${req.headers.get('x-forwarded-proto') ?? 'https'}://${req.headers.get('x-forwarded-host') ?? u.host}`
  return handle(req, { store, verifyUser, origin, market: httpMarket(process.env.MARKET_ORIGIN ?? origin) })
}
export { serve as GET, serve as POST, serve as DELETE, serve as OPTIONS }
