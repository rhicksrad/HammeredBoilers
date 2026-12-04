// Sign-in for the crew (was Supabase Auth + the sign-in functions in supabase/schema.sql).
//
// Passwords are bcrypt hashes, copied over from Supabase as they were, so everyone keeps the password they have.
// A sign-in hands the browser a random session token; only its SHA-256 is stored (sessions table).
//
// Routes (all JSON):
//   POST /auth/status        { email }                -> { status: 'not_member' | 'new' | 'set_password' | 'password' }
//   POST /auth/login         { email, password }      -> { token, user }
//   POST /auth/signup        { email, password }      -> { token, user }   first sign-in for a crew email
//   POST /auth/first-password { email, password }     -> { token, user }   account with no password yet (new or Reset)
//   POST /auth/exchange      { access_token, refresh_token } -> { token, user }   swap a Supabase session (see below)
//   GET  /auth/me                                      -> { user, member, dj }
//   POST /auth/password      { password }             -> {}   change your own password
//   POST /auth/reset         { email }                -> {}   crew: clear someone's password (they pick one next time)
//   POST /auth/logout                                  -> {}

import bcrypt from 'bcryptjs'
import { ApiError } from './db.js'

bcrypt.setRandomFallback((n) => Array.from(crypto.getRandomValues(new Uint8Array(n))))

const SESSION_DAYS = 365
const MIN_PASSWORD = 6
const MAX_FAILURES = 10 // wrong passwords per email per 15 minutes before it says wait
const ISO = () => new Date().toISOString()

const cleanEmail = (e) => String(e ?? '').trim().toLowerCase()

async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const isMember = async (db, email) => Boolean(await db.prepare('SELECT 1 AS x FROM members WHERE email = ?').bind(email).first())

async function startSession(db, user) {
  const token = newToken()
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString()
  await db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .bind(await sha256(token), user.id, expires).run()
  return { token, user: { id: user.id, email: user.email } }
}

// ---------------------------------------------------------------------------
// Who's asking. Cached briefly per Worker instance, so a screen full of requests is one lookup.
// ---------------------------------------------------------------------------
const cache = new Map()
const CACHE_MS = 30_000

export const tokenOf = (req) => (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '')

/** The signed-in account for this request: { id, email, member, dj }, or null. */
export async function whoIs(db, token) {
  if (!token) return null
  const hit = cache.get(token)
  if (hit && hit.until > Date.now()) return hit.me
  const row = await db.prepare(
    `SELECT u.id, u.email, m.email AS member, m.dj FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN members m ON m.email = u.email
      WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).bind(await sha256(token), ISO()).first()
  const me = row ? { id: row.id, email: row.email, member: Boolean(row.member), dj: Boolean(row.dj) } : null
  if (cache.size > 500) cache.clear()
  cache.set(token, { me, until: Date.now() + CACHE_MS })
  return me
}

/** A signed-in crew member, or throws 401/403. */
export async function crew(db, req) {
  const me = await whoIs(db, tokenOf(req))
  if (!me) throw new ApiError('Sign in first', 401)
  if (!me.member) throw new ApiError('Crew only', 403)
  return me
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
export async function authRoute(req, env, action) {
  const db = env.DB
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {}

  switch (action) {
    case 'status': {
      const email = cleanEmail(body.email)
      if (!(await isMember(db, email))) return { status: 'not_member' }
      const u = await db.prepare('SELECT password_hash FROM users WHERE email = ?').bind(email).first()
      return { status: !u ? 'new' : u.password_hash ? 'password' : 'set_password' }
    }

    case 'login': {
      const email = cleanEmail(body.email)
      await checkFailures(db, email)
      const u = await db.prepare('SELECT id, email, password_hash FROM users WHERE email = ?').bind(email).first()
      const ok = u?.password_hash && bcrypt.compareSync(String(body.password ?? ''), u.password_hash)
      if (!ok) {
        await db.prepare('INSERT INTO login_failures (email) VALUES (?)').bind(email).run()
        throw new ApiError('Invalid login credentials', 400)
      }
      if (!(await isMember(db, email))) throw new ApiError('That email is not on the crew list', 403)
      return startSession(db, u)
    }

    case 'signup': {
      const email = cleanEmail(body.email)
      const password = checkPassword(body.password)
      if (!(await isMember(db, email))) throw new ApiError('That email is not on the crew list', 403)
      if (await db.prepare('SELECT 1 AS x FROM users WHERE email = ?').bind(email).first()) {
        throw new ApiError('That account already exists. Sign in instead.', 409)
      }
      const user = { id: crypto.randomUUID(), email }
      const name = email.split('@')[0] || 'Boiler'
      await db.batch([
        db.prepare('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)').bind(user.id, email, bcrypt.hashSync(password, 10)),
        db.prepare('INSERT OR IGNORE INTO profiles (id, email, display_name) VALUES (?, ?, ?)').bind(user.id, email, name),
      ])
      return { ...(await startSession(db, user)), created: user.id }
    }

    case 'first-password': {
      // Same trade-off as before: whoever first signs in with a crew email (or after a Reset) picks its password.
      const email = cleanEmail(body.email)
      const password = checkPassword(body.password)
      if (!(await isMember(db, email))) throw new ApiError('That email is not on the crew list', 403)
      const u = await db.prepare(
        `UPDATE users SET password_hash = ?, updated_at = ? WHERE email = ? AND password_hash = '' RETURNING id, email`,
      ).bind(bcrypt.hashSync(password, 10), ISO(), email).first()
      if (!u) throw new ApiError('That account already has a password', 409)
      return startSession(db, u)
    }

    case 'exchange': return exchange(db, env, body)

    case 'me': {
      const me = await whoIs(db, tokenOf(req))
      if (!me) throw new ApiError('Sign in first', 401)
      return { user: { id: me.id, email: me.email }, member: me.member, dj: me.dj }
    }

    case 'password': {
      const me = await whoIs(db, tokenOf(req))
      if (!me) throw new ApiError('Sign in first', 401)
      const password = checkPassword(body.password)
      await db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').bind(bcrypt.hashSync(password, 10), ISO(), me.id).run()
      return {}
    }

    case 'reset': {
      await crew(db, req)
      await db.prepare(`UPDATE users SET password_hash = '', updated_at = ? WHERE email = ?`).bind(ISO(), cleanEmail(body.email)).run()
      return {}
    }

    case 'logout': {
      const token = tokenOf(req)
      if (token) {
        await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run()
        cache.delete(token)
      }
      return {}
    }

    default: throw new ApiError('Not found', 404)
  }
}

function checkPassword(p) {
  const password = String(p ?? '')
  if (password.length < MIN_PASSWORD) throw new ApiError(`Password needs at least ${MIN_PASSWORD} characters`)
  if (password.length > 72) throw new ApiError('Password can be up to 72 characters') // bcrypt's limit
  return password
}

async function checkFailures(db, email) {
  const since = new Date(Date.now() - 15 * 60_000).toISOString()
  await db.prepare('DELETE FROM login_failures WHERE at < ?').bind(since).run()
  const n = await db.prepare('SELECT count(*) AS n FROM login_failures WHERE email = ? AND at >= ?').bind(email, since).first()
  if ((n?.n ?? 0) >= MAX_FAILURES) throw new ApiError('Too many wrong passwords. Wait a few minutes and try again.', 429)
}

// ---------------------------------------------------------------------------
// The move off Supabase: someone still signed in from before (a Supabase session saved in their browser) gets a
// new session here without typing anything. Their Supabase token is checked with Supabase itself, so this works
// only while the old Supabase project is still up.
// ---------------------------------------------------------------------------
async function exchange(db, env, body) {
  if (!env.SUPABASE_URL || !env.SUPABASE_KEY) throw new ApiError('Sign in again', 401)
  const headers = { apikey: env.SUPABASE_KEY, 'content-type': 'application/json' }
  let user = null
  if (body.access_token) {
    const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { ...headers, authorization: `Bearer ${body.access_token}` } })
    if (r.ok) user = await r.json()
  }
  if (!user && body.refresh_token) {
    const r = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST', headers, body: JSON.stringify({ refresh_token: body.refresh_token }),
    })
    if (r.ok) user = (await r.json()).user ?? null
  }
  if (!user?.id) throw new ApiError('Sign in again', 401)
  const u = await db.prepare('SELECT id, email FROM users WHERE id = ?').bind(user.id).first()
  if (!u) throw new ApiError('Sign in again', 401)
  return startSession(db, u)
}
