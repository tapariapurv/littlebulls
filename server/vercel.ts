// The Vercel function: core.ts with Firestore behind it. Built into api/agent.js by `npm run build:api`.
import { cert, getApps, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { getFirestore, type Firestore } from 'firebase-admin/firestore'
import { handle, httpMarket, type Doc, type Store } from './core.ts'

let db: Firestore | undefined
const app = () => getApps()[0] ?? initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT ?? '{}')) })
const fs = () => { if (!db) { db = getFirestore(app()); db.settings({ ignoreUndefinedProperties: true }) } return db } // like the app's own client

const store: Store = {
  get: async path => (await fs().doc(path).get()).data() ?? null,
  set: async (path, d) => { await fs().doc(path).set(d) },
  del: async path => { await fs().doc(path).delete() },
  list: async (coll, where) => {
    const c = fs().collection(coll), s = await (where ? c.where(where[0], '==', where[1]) : c).get()
    return s.docs.map(d => [d.id, d.data()] as [string, Doc])
  },
  update: (path, fn) => fs().runTransaction(async t => {
    const ref = fs().doc(path), s = await t.get(ref), next = fn(s.exists ? s.data()! : null)
    if (next) t.set(ref, next); else if (s.exists) t.delete(ref)
    return next
  }),
}
const verifyUser = async (token: string) => ({ uid: (await getAuth(app()).verifyIdToken(token)).uid })

function serve(req: Request) {
  const u = new URL(req.url), origin = process.env.PUBLIC_ORIGIN ?? `${req.headers.get('x-forwarded-proto') ?? 'https'}://${req.headers.get('x-forwarded-host') ?? u.host}`
  return handle(req, { store, verifyUser, origin, market: httpMarket(process.env.MARKET_ORIGIN ?? origin) })
}
export { serve as GET, serve as POST, serve as DELETE, serve as OPTIONS }
