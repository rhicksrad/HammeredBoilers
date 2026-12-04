// The site's backend on Cloudflare (it replaced Supabase). One Worker:
// - Sign-in and sessions (auth.js), the data API with the crew's rules (db.js) on D1, live updates (live.js).
// - The file service for photos, videos, chat pics and avatars, stored in R2:
//   - Only signed-in crew members can sign links, upload or delete.
//   - You can only upload or delete under your own "<user id>/" folder.
//   - Files are private; the site gets short-lived signed links.
//
// Routes:
//   POST   /auth/<action>                                                          (see auth.js)
//   POST   /db          { table, action, ... }  -> { data }                       (crew only, see db.js)
//   POST   /rpc/<name>  { ...args }             -> { data }                       (crew only)
//   GET    /live?token=<session>                WebSocket of every change          (crew only)
//   POST   /sign        { paths, ttl?, download? }  -> { urls: [{ path, url }] }    (crew only)
//   PUT    /o/<path>    body = the file                                            (crew only, own folder)
//   POST   /delete      { paths }                                                  (crew only, own folder)
//   GET    /usage       -> { bytes, files, limit }  total stored in R2                (crew only)
//   POST   /hashes      { paths }  -> { hashes: { <path>: <md5> } }  to spot duplicates (crew only)
//   GET    /f/<path>?e=<expires>&s=<signature>[&d=<download name>]                 (signed link)
//   PUT    /migrate/<path>  header x-migrate-token                                 (one-time copy from Supabase)

import { authRoute, crew, whoIs } from './auth.js'
import { ApiError, TABLES, fromDb, runQuery, friendly } from './db.js'
export { LiveHub } from './live.js'

const MAX_BYTES = 100 * 1024 * 1024 // Workers' request body cap on the free plan
const MAX_TTL = 24 * 3600
const FREE_BYTES = 10 * 1024 ** 3 // R2 free tier: 10 GB-month of storage

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, PUT, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, range, x-migrate-token',
  'access-control-expose-headers': 'content-length, content-range, content-disposition, etag',
  'access-control-max-age': '86400',
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
    try {
      const url = new URL(req.url)
      const route = url.pathname.split('/')[1]
      const path = decodeURIComponent(url.pathname.slice(route.length + 2))
      if (route === 'f' && (req.method === 'GET' || req.method === 'HEAD')) return await serve(req, env, url, path)
      if (route === 'auth') {
        const res = await authRoute(req, env, path)
        // A brand-new account: show its profile on everyone's screen.
        if (res?.created) {
          const row = await env.DB.prepare('SELECT * FROM profiles WHERE id = ?').bind(res.created).first()
          if (row) ctx.waitUntil(hub(env).broadcast([{ table: 'profiles', type: 'INSERT', row: fromDb(TABLES.profiles, row) }]).catch(() => {}))
          delete res.created
        }
        return json(res)
      }
      if (route === 'db' && req.method === 'POST') return await data(req, env, ctx)
      if (route === 'rpc' && req.method === 'POST') return await rpc(req, env, path)
      if (route === 'live') return await live(req, env, url)
      if (route === 'sign' && req.method === 'POST') return await sign(req, env, url)
      if (route === 'o' && req.method === 'PUT') return await upload(req, env, path)
      if (route === 'delete' && req.method === 'POST') return await remove(req, env)
      if (route === 'usage' && req.method === 'GET') return await usage(req, env)
      if (route === 'hashes' && req.method === 'POST') return await hashes(req, env)
      if (route === 'migrate' && req.method === 'PUT') return await migrate(req, env, path)
      return text('Not found', 404)
    } catch (e) {
      if (e instanceof Response) return e
      const err = friendly(e)
      return json({ error: { message: err.message, ...(err.code ? { code: err.code } : {}) } }, err.status)
    }
  },

  // Keep the old Supabase project awake (it pauses after a week idle) until it's retired after the move.
  async scheduled(_event, env, ctx) {
    if (env.SUPABASE_URL) ctx.waitUntil(fetch(`${env.SUPABASE_URL}/rest/v1/games?select=id&limit=1`, { headers: { apikey: env.SUPABASE_KEY } }))
  },
}

const text = (body, status = 200) => new Response(body, { status, headers: { ...CORS, 'content-type': 'text/plain' } })
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } })

const validPath = (p) => typeof p === 'string' && p.length > 0 && p.length < 512 && !p.startsWith('/') && !p.split('/').includes('..')

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
const hub = (env) => env.LIVE.get(env.LIVE.idFromName('crew'))

async function data(req, env, ctx) {
  const me = await crew(env.DB, req)
  const q = await req.json().catch(() => null)
  if (!q) throw new ApiError('Bad request')
  const { data, events } = await runQuery(env.DB, me, q)
  if (events.length) ctx.waitUntil(hub(env).broadcast(events).catch(() => {}))
  return json({ data })
}

// The few things that aren't one table.
async function rpc(req, env, name) {
  const me = await crew(env.DB, req)
  const args = await req.json().catch(() => ({}))
  if (name === 'my_food_scores') {
    // Your own ratings on one game's food (ratings are anonymous: nobody else's are readable).
    const { results } = await env.DB.prepare(
      `SELECT r.item_id, r.score FROM food_ratings r JOIN list_items i ON i.id = r.item_id
        WHERE r.user_id = ? AND i.game_id = ?`,
    ).bind(me.id, String(args.game_id ?? '')).all()
    return json({ data: results })
  }
  throw new ApiError('Not found', 404)
}

// The WebSocket for live updates. Browsers can't set headers on a WebSocket, so the session rides in the query.
async function live(req, env, url) {
  const me = await whoIs(env.DB, url.searchParams.get('token') || '')
  if (!me) return text('Sign in first', 401)
  if (!me.member) return text('Crew only', 403)
  return hub(env).fetch(req)
}

const crewMember = async (req, env) => (await crew(env.DB, req)).id

const ownedBy = (uid, p) => validPath(p) && p.startsWith(`${uid}/`)

// ---------------------------------------------------------------------------
// Signed links
// ---------------------------------------------------------------------------
// The signing key, imported once per instance instead of once per link (a gallery signs hundreds at a time).
let signingKey = null
async function hmac(env, message) {
  signingKey ??= crypto.subtle.importKey('raw', new TextEncoder().encode(env.SIGNING_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const key = await signingKey
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function same(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b)
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y)
}

async function sign(req, env, url) {
  await crewMember(req, env)
  const { paths, ttl = 3600, download } = await req.json()
  if (!Array.isArray(paths) || paths.length > 1000) return text('Bad request', 400)
  // Round the expiry up to the hour, so the same file gets the same link for a while and the browser can cache it.
  const life = Math.min(Math.max(Number(ttl) || 3600, 60), MAX_TTL)
  const e = Math.ceil((Date.now() / 1000 + life) / 3600) * 3600
  const d = typeof download === 'string' ? download : ''
  const valid = paths.filter(validPath)
  const inR2 = await inBucket(env, valid)
  const urls = await Promise.all(valid.filter((_, i) => inR2[i]).map(async (p) => {
    const s = await hmac(env, `${p}\n${e}\n${d}`)
    const q = new URLSearchParams({ e: String(e), s, ...(d ? { d } : {}) })
    return { path: p, url: `${url.origin}/f/${p.split('/').map(encodeURIComponent).join('/')}?${q}` }
  }))
  return json({ urls })
}

async function serve(req, env, url, path) {
  const e = Number(url.searchParams.get('e'))
  const s = url.searchParams.get('s') || ''
  const d = url.searchParams.get('d') || ''
  if (!validPath(path) || !e || e < Date.now() / 1000) return text('Link expired', 403)
  if (!same(s, await hmac(env, `${path}\n${e}\n${d}`))) return text('Bad link', 403)

  const obj = await env.FILES.get(path, { range: req.headers, onlyIf: req.headers })
  if (!obj) return text('Not found', 404)
  const headers = new Headers(CORS)
  obj.writeHttpMetadata(headers)
  headers.set('etag', obj.httpEtag)
  headers.set('accept-ranges', 'bytes')
  // A path never gets new contents (every upload is a new name), so the browser needn't re-check it while the link lives.
  headers.set('cache-control', `private, max-age=${Math.max(0, Math.floor(e - Date.now() / 1000))}, immutable`)
  if (d) headers.set('content-disposition', `attachment; filename="${d.replace(/["\\\r\n]/g, '')}"`)
  if (!('body' in obj)) return new Response(null, { status: 304, headers })

  let status = 200
  if (req.headers.has('range') && obj.range) {
    const r = obj.range
    const offset = r.suffix != null ? obj.size - r.suffix : (r.offset ?? 0)
    const length = r.suffix != null ? r.suffix : (r.length ?? obj.size - offset)
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${obj.size}`)
    status = 206
  }
  return new Response(req.method === 'HEAD' ? null : obj.body, { status, headers })
}

// ---------------------------------------------------------------------------
// Upload and delete
// ---------------------------------------------------------------------------
async function putFile(req, env, path) {
  const type = req.headers.get('content-type') || ''
  if (!/^(image|video)\//.test(type)) return text('Only photos and videos', 415)
  const size = Number(req.headers.get('content-length'))
  if (!size) return text('Missing file', 411)
  if (size > MAX_BYTES) return text(`Files can be up to ${MAX_BYTES / 1024 / 1024} MB`, 413)
  const obj = await env.FILES.put(path, req.body, { httpMetadata: { contentType: type } })
  dropIndex()
  return json({ path, hash: obj?.etag ?? null })
}

async function upload(req, env, path) {
  const uid = await crewMember(req, env)
  if (!ownedBy(uid, path)) return text('You can only upload to your own folder', 403)
  return putFile(req, env, path)
}

async function remove(req, env) {
  const uid = await crewMember(req, env)
  const { paths } = await req.json()
  if (!Array.isArray(paths)) return text('Bad request', 400)
  const mine = paths.filter((p) => ownedBy(uid, p))
  if (mine.length) {
    await env.FILES.delete(mine)
    dropIndex()
  }
  return json({ deleted: mine })
}

// One-time copy of the old Supabase files (scripts/migrate-to-r2.mjs). Off unless MIGRATE_TOKEN is set.
async function migrate(req, env, path) {
  if (!env.MIGRATE_TOKEN || req.headers.get('x-migrate-token') !== env.MIGRATE_TOKEN) return text('Forbidden', 403)
  if (!validPath(path)) return text('Bad path', 400)
  if (await env.FILES.head(path)) return json({ path, skipped: true })
  return putFile(req, env, path)
}

// ---------------------------------------------------------------------------
// Content hashes, so the same file uploaded by two people shows once. R2's etag for a single-part upload (all of
// ours) is the MD5 of the file, so this reads nothing but each file's metadata.
// ---------------------------------------------------------------------------
async function hashes(req, env) {
  await crewMember(req, env)
  const { paths } = await req.json()
  if (!Array.isArray(paths) || paths.length > 1000) return text('Bad request', 400)
  const valid = paths.filter(validPath)
  const { etags } = await bucketIndex(env)
  const objs = await Promise.all(valid.map((p) => (etags.has(p) ? null : env.FILES.head(p))))
  return json({ hashes: Object.fromEntries(valid.flatMap((p, i) => {
    const h = etags.get(p) ?? objs[i]?.etag
    return h ? [[p, h]] : []
  })) })
}

// ---------------------------------------------------------------------------
// What's in the bucket: every file's MD5 (etag) and the total size, from listing it 1000 at a time. Cached for a
// few minutes and dropped whenever this instance uploads or deletes something. Signing links and finding
// duplicates read from it instead of looking up every file one by one.
// ---------------------------------------------------------------------------
const INDEX_TTL_MS = 5 * 60_000
let indexCache = null

async function bucketIndex(env) {
  if (!indexCache || indexCache.until < Date.now()) {
    indexCache = (async () => {
      const etags = new Map()
      let bytes = 0, cursor
      do {
        const page = await env.FILES.list({ cursor, limit: 1000 })
        for (const o of page.objects) { bytes += o.size; etags.set(o.key, o.etag) }
        cursor = page.truncated ? page.cursor : undefined
      } while (cursor)
      return { etags, bytes }
    })()
    indexCache.until = Date.now() + INDEX_TTL_MS
    indexCache.catch(() => { indexCache = null })
  }
  return indexCache
}
const dropIndex = () => { indexCache = null }

/** Which of these paths are in R2. Only files newer than the cached listing are looked up one by one. */
async function inBucket(env, paths) {
  const { etags } = await bucketIndex(env)
  return Promise.all(paths.map(async (p) => etags.has(p) || Boolean(await env.FILES.head(p))))
}

// Storage used, for the meter on the Gallery page.
async function usage(req, env) {
  await crewMember(req, env)
  const { etags, bytes } = await bucketIndex(env)
  return json({ bytes, files: etags.size, limit: FREE_BYTES })
}
