// The site's connection to its backend: the Cloudflare Worker in worker/ (sign-in, data on D1, live updates,
// files on R2). It replaced Supabase, and `db` keeps the shape of the supabase-js calls the pages already made:
//
//   const { data, error } = await db.from('messages').select('*').eq('game_id', id).order('created_at')
//
// Each query goes to the Worker as one JSON request (POST /db); the Worker checks it against the crew's rules
// (worker/db.js) and runs it on D1.

declare global {
  interface Window {
    HB_CONFIG?: { apiUrl?: string; filesUrl?: string }
  }
}

// public/config.js wins (that's what the GitHub Pages build ships); .env is a local-dev fallback.
export const apiUrl = (window.HB_CONFIG?.apiUrl || window.HB_CONFIG?.filesUrl || import.meta.env.VITE_API_URL || '').replace(/\/$/, '')
export const isConfigured = Boolean(apiUrl)

export type User = { id: string; email: string }
export type Session = { access_token: string; user: User }
export type ApiError = { message: string; status?: number; code?: string }
export type Result<T = any> = { data: T; error: ApiError | null }

// ---------------------------------------------------------------------------
// Session (kept in localStorage, like Supabase did)
// ---------------------------------------------------------------------------
const SESSION_KEY = 'hb-session'
const OLD_SUPABASE_KEY = 'sb-noyvywdgqugdvsuvtwty-auth-token'

let session: Session | null = (() => {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null') } catch { return null }
})()
const listeners = new Set<(s: Session | null) => void>()

function setSession(s: Session | null) {
  session = s
  try {
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s))
    else localStorage.removeItem(SESSION_KEY)
  } catch { /* private mode */ }
  listeners.forEach((fn) => fn(s))
}

export const currentToken = () => session?.access_token ?? ''

async function request<T>(path: string, body?: unknown, method = 'POST'): Promise<Result<T>> {
  try {
    const res = await fetch(`${apiUrl}/${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(session ? { authorization: `Bearer ${session.access_token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const json = await res.json().catch(() => null)
    if (!res.ok) {
      // The session is gone (signed out elsewhere, or expired): back to the sign-in screen.
      if (res.status === 401 && session && !path.startsWith('auth/login')) setSession(null)
      return { data: null as T, error: { message: json?.error?.message || `Something went wrong (${res.status})`, status: res.status, code: json?.error?.code } }
    }
    return { data: (json?.data !== undefined ? json.data : json) as T, error: null }
  } catch (e) {
    return { data: null as T, error: { message: e instanceof Error ? e.message : 'No connection' } }
  }
}

// Someone still signed in from the Supabase days gets a new session for the same account, without typing anything.
const ready: Promise<void> = (async () => {
  let old: { access_token?: string; refresh_token?: string } | null = null
  try { old = JSON.parse(localStorage.getItem(OLD_SUPABASE_KEY) || 'null') } catch { /* unreadable: ignore */ }
  if (!old) return
  if (!session) {
    const { data } = await request<{ token: string; user: User }>('auth/exchange', {
      access_token: old.access_token, refresh_token: old.refresh_token,
    })
    if (data?.token) setSession({ access_token: data.token, user: data.user })
  }
  try { localStorage.removeItem(OLD_SUPABASE_KEY) } catch { /* private mode */ }
})()

async function startWith(path: string, body: unknown): Promise<Result<{ session: Session | null }>> {
  const { data, error } = await request<{ token: string; user: User }>(path, body)
  if (error || !data?.token) return { data: { session: null }, error: error ?? { message: 'Sign-in failed' } }
  const s = { access_token: data.token, user: data.user }
  setSession(s)
  return { data: { session: s }, error: null }
}

export type EmailStatus = 'not_member' | 'new' | 'set_password' | 'password'

export const auth = {
  async getSession() {
    await ready
    return { data: { session } }
  },
  onAuthStateChange(cb: (event: string, s: Session | null) => void) {
    const fn = (s: Session | null) => cb(s ? 'SIGNED_IN' : 'SIGNED_OUT', s)
    listeners.add(fn)
    return { data: { subscription: { unsubscribe: () => { listeners.delete(fn) } } } }
  },
  /** Which sign-in screen an email gets. */
  async emailStatus(email: string): Promise<Result<EmailStatus>> {
    const { data, error } = await request<{ status: EmailStatus }>('auth/status', { email })
    return { data: data?.status as EmailStatus, error }
  },
  signInWithPassword: (c: { email: string; password: string }) => startWith('auth/login', c),
  /** First sign-in for a crew email: makes the account. */
  signUp: (c: { email: string; password: string }) => startWith('auth/signup', c),
  /** An account with no password yet (or after a Reset): pick one and sign in. */
  setFirstPassword: (c: { email: string; password: string }) => startWith('auth/first-password', c),
  /** Is the signed-in account on the crew list (and the DJ)? */
  me: () => request<{ user: User; member: boolean; dj: boolean }>('auth/me', undefined, 'GET'),
  async updatePassword(password: string) { return request('auth/password', { password }) },
  /** Clears a crew mate's password; they pick a new one next time they sign in. */
  async resetPassword(email: string) { return request('auth/reset', { email }) },
  async signOut() {
    if (session) await request('auth/logout', {})
    setSession(null)
    return { error: null }
  },
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------
type Filter = { col: string; op: string; value: unknown }
type Spec = {
  table: string
  action: 'select' | 'insert' | 'update' | 'upsert' | 'delete'
  columns?: string
  filters: Filter[]
  order: { col: string; asc: boolean }[]
  limit?: number
  single?: 'one' | 'maybe'
  values?: unknown
  onConflict?: string
  returning?: boolean
}

export class Query<T = any[]> implements PromiseLike<Result<T>> {
  private spec: Spec
  constructor(table: string) { this.spec = { table, action: 'select', filters: [], order: [] } }

  /** On a read: the columns to get. After insert/update/upsert/delete: send back the rows it touched. */
  select(columns = '*') {
    if (this.spec.action === 'select') this.spec.columns = columns
    else { this.spec.returning = true; this.spec.columns = columns }
    return this
  }
  insert(values: unknown) { this.spec.action = 'insert'; this.spec.values = values; return this }
  upsert(values: unknown, opts: { onConflict: string }) {
    this.spec.action = 'upsert'; this.spec.values = values; this.spec.onConflict = opts.onConflict; return this
  }
  update(values: unknown) { this.spec.action = 'update'; this.spec.values = values; return this }
  delete() { this.spec.action = 'delete'; return this }

  private f(col: string, op: string, value: unknown) { this.spec.filters.push({ col, op, value }); return this }
  eq(col: string, v: unknown) { return this.f(col, 'eq', v) }
  neq(col: string, v: unknown) { return this.f(col, 'neq', v) }
  gt(col: string, v: unknown) { return this.f(col, 'gt', v) }
  gte(col: string, v: unknown) { return this.f(col, 'gte', v) }
  lt(col: string, v: unknown) { return this.f(col, 'lt', v) }
  lte(col: string, v: unknown) { return this.f(col, 'lte', v) }
  in(col: string, v: unknown[]) { return this.f(col, 'in', v) }
  is(col: string, v: null | boolean) { return this.f(col, 'is', v) }
  not(col: string, op: 'is', v: null | boolean) { return this.f(col, `not.${op}`, v) }

  order(col: string, opts?: { ascending?: boolean }) { this.spec.order.push({ col, asc: opts?.ascending !== false }); return this }
  limit(n: number) { this.spec.limit = n; return this }
  single() { this.spec.single = 'one'; return this as unknown as Query<any> }
  maybeSingle() { this.spec.single = 'maybe'; return this as unknown as Query<any> }

  then<A = Result<T>, B = never>(ok?: ((r: Result<T>) => A | PromiseLike<A>) | null, fail?: ((e: unknown) => B | PromiseLike<B>) | null) {
    return request<T>('db', this.spec).then(ok, fail)
  }
}

export const db = {
  from: <T = any[]>(table: string) => new Query<T>(table),
  /** The few server-side calls that aren't one table (see rpc() in worker/index.js). */
  rpc: <T = any>(name: string, args: Record<string, unknown> = {}) => request<T>(`rpc/${name}`, args),
}
