// The site's data API: a small stand-in for what Supabase's PostgREST + row-level security did.
//
// The site sends one query per request, built by src/lib/api.ts in the same shape the old supabase-js calls had:
//   POST /db { table, action, columns, filters, order, limit, single, values, onConflict, returning }
// Every table, column and operator is checked against the lists below, so nothing from the request is ever
// pasted into SQL as-is, and the rules for each table (who may read, add, change or delete what) are the same
// ones supabase/schema.sql had as policies and triggers.
//
// Every change is also sent to the live hub (live.js) so other screens update, like Supabase realtime did.

const ISO = () => new Date().toISOString()
const uuid = () => crypto.randomUUID()

export class ApiError extends Error {
  constructor(message, status = 400, code) { super(message); this.status = status; this.code = code }
}

// ---------------------------------------------------------------------------
// Tables
//   cols      every column (the only names a request may use)
//   bools     columns stored as 0/1 that the site expects as true/false
//   key       the columns that pick out one row (realtime sends key 'id' for deletes)
//   live      changes are pushed to everyone's screen
//   read      (me) → extra WHERE for reads, updates and deletes: [sql, params]
//   insert    (row, me, db) → the row to store, or throws. Missing = no adding from the site.
//   update    columns the site may change, or (changes, me) → changes. Missing = no editing.
//   upsert    conflict targets allowed for upsert
//   remove    (me) → extra WHERE for deletes: [sql, params]. Missing = no deleting.
// ---------------------------------------------------------------------------
const all = () => ['1', []]
const own = (col) => (me) => [`${col} = ?`, [me.id]]

const pick = (row, cols) => Object.fromEntries(cols.filter((c) => c in row).map((c) => [c, row[c]]))

const GAME_EDIT = ['espn_id', 'opponent', 'opponent_logo', 'kickoff', 'time_tbd', 'venue', 'tv', 'status',
  'purdue_score', 'opp_score', 'lot', 'notes']

export const TABLES = {
  members: {
    cols: ['email', 'invited_by', 'created_at', 'dj'],
    bools: ['dj'],
    key: ['email'],
    read: all,
    insert: (row, me) => {
      const email = String(row.email ?? '').trim().toLowerCase()
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError('That doesn’t look like an email')
      return { email, invited_by: me.id, created_at: ISO(), dj: 0 }
    },
    // Remove anyone but yourself. The DJ flag is set in SQL only.
    remove: (me) => ['email <> ?', [me.email]],
  },

  profiles: {
    cols: ['id', 'email', 'display_name', 'emoji', 'avatar_path', 'onboarded', 'created_at'],
    bools: ['onboarded'],
    key: ['id'],
    live: true,
    read: all,
    write: own('id'),
    update: ['display_name', 'emoji', 'avatar_path', 'onboarded'],
  },

  games: {
    cols: ['id', 'espn_id', 'opponent', 'opponent_logo', 'kickoff', 'time_tbd', 'venue', 'tv', 'status',
      'purdue_score', 'opp_score', 'lot', 'notes', 'created_at'],
    bools: ['time_tbd'],
    key: ['id'],
    live: true,
    read: all,
    insert: (row) => ({ lot: 'W Lot', ...pick(row, GAME_EDIT), id: uuid(), created_at: ISO() }),
    update: GAME_EDIT,
    upsert: ['espn_id'],
    // Only games added by hand can be deleted (ESPN ones would just come back).
    remove: () => ['espn_id IS NULL', []],
  },

  list_template: {
    cols: ['id', 'kind', 'label', 'sort'],
    key: ['id'],
    read: all,
  },

  list_items: {
    cols: ['id', 'game_id', 'kind', 'label', 'note', 'owner_id', 'owner_name', 'status', 'sort', 'created_by',
      'created_at', 'rating_sum', 'rating_count'],
    key: ['id'],
    live: true,
    read: all,
    insert: (row, me) => ({
      ...pick(row, ['game_id', 'kind', 'label', 'note', 'owner_id', 'owner_name', 'status', 'sort']),
      id: uuid(), created_by: me.id, created_at: ISO(), rating_sum: 0, rating_count: 0,
    }),
    // Anyone can edit an item, but only the rating triggers touch the totals.
    update: ['kind', 'label', 'note', 'owner_id', 'owner_name', 'status', 'sort'],
    remove: all,
  },

  messages: {
    cols: ['id', 'game_id', 'author_id', 'body', 'image_path', 'created_at'],
    key: ['id'],
    live: true,
    read: all,
    insert: (row, me) => ({ ...pick(row, ['game_id', 'body', 'image_path']), id: uuid(), author_id: me.id, created_at: ISO() }),
    remove: own('author_id'),
    dropsReactions: true,
  },

  photos: {
    cols: ['id', 'game_id', 'uploader_id', 'path', 'thumb_path', 'mime', 'caption', 'created_at', 'taken_at', 'content_hash'],
    key: ['id'],
    live: true,
    read: all,
    insert: (row, me) => {
      const r = pick(row, ['game_id', 'path', 'thumb_path', 'mime', 'caption', 'taken_at', 'content_hash'])
      // Same folder rule as the file service: your uploads live under "<your id>/".
      for (const p of [r.path, r.thumb_path]) {
        if (p != null && !String(p).startsWith(`${me.id}/`)) throw new ApiError('That file isn’t yours', 403)
      }
      return { mime: 'image/jpeg', ...r, id: uuid(), uploader_id: me.id, created_at: ISO() }
    },
    write: own('uploader_id'),
    update: ['game_id', 'caption', 'taken_at', 'content_hash'],
    remove: own('uploader_id'),
    dropsReactions: true,
  },

  song_requests: {
    cols: ['id', 'game_id', 'requested_by', 'song', 'artist', 'note', 'status', 'dj_note', 'decided_at', 'created_at'],
    key: ['id'],
    live: true,
    read: all,
    // A non-DJ's request always starts out pending; a DJ's own adds can go straight on the list.
    insert: (row, me) => {
      const r = { ...pick(row, ['game_id', 'song', 'artist', 'note', 'status', 'dj_note']), id: uuid(), requested_by: me.id, created_at: ISO() }
      if (!me.dj) { r.status = 'pending'; r.dj_note = null }
      r.decided_at = (r.status ?? 'pending') === 'pending' ? null : ISO()
      return r
    },
    // Only the DJ rules on a request, and nobody can move it to another game or requester.
    write: (me) => (me.dj ? ['1', []] : ['0', []]),
    update: (changes) => {
      const c = pick(changes, ['song', 'artist', 'note', 'status', 'dj_note'])
      if ('status' in c) c.decided_at = c.status === 'pending' ? null : ISO()
      return c
    },
    remove: (me) => (me.dj ? ['1', []] : ['requested_by = ?', [me.id]]),
  },

  rsvps: {
    cols: ['id', 'game_id', 'user_id', 'status', 'guests', 'updated_at'],
    key: ['id'],
    live: true,
    read: all,
    insert: (row, me) => ({ ...pick(row, ['game_id', 'status', 'guests']), id: uuid(), user_id: me.id, updated_at: ISO() }),
    write: own('user_id'),
    update: (changes) => ({ ...pick(changes, ['status', 'guests']), updated_at: ISO() }),
    upsert: ['game_id,user_id'],
    remove: own('user_id'),
  },

  // Ratings are anonymous: you only ever see your own rows.
  food_ratings: {
    cols: ['item_id', 'user_id', 'score'],
    key: ['item_id', 'user_id'],
    read: own('user_id'),
    insert: async (row, me, db) => {
      const item = await db.prepare('SELECT kind FROM list_items WHERE id = ?').bind(row.item_id ?? '').first()
      if (item?.kind !== 'food') throw new ApiError('Only food can be rated')
      return { item_id: row.item_id, user_id: me.id, score: row.score }
    },
    update: ['score'],
    upsert: ['item_id,user_id'],
    remove: own('user_id'),
  },

  song_ratings: {
    cols: ['song_id', 'user_id', 'score'],
    key: ['song_id', 'user_id'],
    read: own('user_id'),
    insert: (row, me) => {
      // A Spotify id, or local:<title> for songs that aren't on Spotify.
      if (!/^([A-Za-z0-9]{22}|local:[a-z0-9-]{1,60})$/.test(String(row.song_id ?? ''))) throw new ApiError('Unknown song')
      return { song_id: row.song_id, user_id: me.id, score: row.score }
    },
    update: ['score'],
    upsert: ['song_id,user_id'],
    remove: own('user_id'),
  },

  song_scores: {
    cols: ['id', 'rating_sum', 'rating_count'],
    key: ['id'],
    live: true,
    read: all,
  },

  photo_comments: {
    cols: ['id', 'photo_id', 'author_id', 'body', 'created_at'],
    key: ['id'],
    live: true,
    read: all,
    insert: (row, me) => ({ ...pick(row, ['photo_id', 'body']), id: uuid(), author_id: me.id, created_at: ISO() }),
    remove: own('author_id'),
    dropsReactions: true,
  },

  reactions: {
    cols: ['id', 'target_type', 'target_id', 'owner_id', 'user_id', 'emoji', 'created_at'],
    key: ['id'],
    live: true,
    read: all,
    // owner_id is whose thing it is, so the bell can say "reacted to your photo".
    insert: async (row, me, db) => {
      const src = { photo: ['photos', 'uploader_id'], message: ['messages', 'author_id'], comment: ['photo_comments', 'author_id'] }[row.target_type]
      if (!src) throw new ApiError('Can’t react to that')
      const target = await db.prepare(`SELECT ${src[1]} AS owner FROM ${src[0]} WHERE id = ?`).bind(String(row.target_id ?? '')).first()
      if (!target?.owner) throw new ApiError('That is gone')
      return { id: uuid(), target_type: row.target_type, target_id: row.target_id, owner_id: target.owner, user_id: me.id, emoji: row.emoji, created_at: ISO() }
    },
    remove: own('user_id'),
  },

  game_stats: {
    cols: ['game_id', 'message_count', 'photo_count', 'food_total', 'food_claimed', 'asks_open', 'coming', 'maybe'],
    key: ['game_id'],
    read: all,
  },
}


// ---------------------------------------------------------------------------
// Values in and out
// ---------------------------------------------------------------------------
const toDb = (v) => (v === true ? 1 : v === false ? 0 : v === undefined ? null
  : v !== null && typeof v === 'object' ? JSON.stringify(v) : v)

export function fromDb(t, row) {
  if (!row) return row
  for (const c of t.bools ?? []) if (c in row && row[c] !== null) row[c] = Boolean(row[c])
  return row
}

// ---------------------------------------------------------------------------
// WHERE clauses from the site's filters: [{ col, op, value }]
// ---------------------------------------------------------------------------
const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }

function whereOf(t, filters = []) {
  const parts = [], params = []
  if (!Array.isArray(filters)) throw new ApiError('Bad filters')
  for (const f of filters) {
    const col = column(t, f?.col)
    if (f.op in OPS) {
      if (f.value === null) throw new ApiError(`Use is() to compare ${col} with null`)
      parts.push(`${col} ${OPS[f.op]} ?`); params.push(toDb(f.value))
    } else if (f.op === 'in') {
      if (!Array.isArray(f.value)) throw new ApiError('in() takes a list')
      if (!f.value.length) { parts.push('0'); continue }
      parts.push(`${col} IN (${f.value.map(() => '?').join(', ')})`); params.push(...f.value.map(toDb))
    } else if (f.op === 'is' || f.op === 'not.is') {
      const not = f.op === 'not.is' ? ' NOT' : ''
      if (f.value === null || f.value === 'null') parts.push(`${col} IS${not} NULL`)
      else if (f.value === true || f.value === false) { parts.push(`${col} IS${not} ?`); params.push(toDb(f.value)) }
      else throw new ApiError('is() takes null, true or false')
    } else {
      throw new ApiError(`Unsupported filter ${f.op}`)
    }
  }
  return [parts, params]
}

function column(t, c) {
  if (typeof c !== 'string' || !t.cols.includes(c)) throw new ApiError(`Unknown column ${c}`)
  return c
}

function columnsOf(t, sel) {
  if (sel == null || sel === '*' || sel === '') return t.cols
  const cols = String(sel).split(',').map((s) => s.trim()).filter(Boolean)
  cols.forEach((c) => column(t, c))
  return cols
}

const project = (rows, cols) => rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null])))


// ---------------------------------------------------------------------------
// Running a query
// ---------------------------------------------------------------------------
/** Runs one query for a signed-in crew member. Returns { data, events } (events go to the live hub). */
export async function runQuery(db, me, q) {
  const t = TABLES[q?.table]
  if (!t) throw new ApiError(`Unknown table ${q?.table}`)
  const name = q.table
  switch (q.action) {
    case 'select': return { data: await select(db, me, t, name, q), events: [] }
    case 'insert': return write(db, me, t, name, q, false)
    case 'upsert': return write(db, me, t, name, q, true)
    case 'update': return update(db, me, t, name, q)
    case 'delete': return remove(db, me, t, name, q)
    default: throw new ApiError(`Unknown action ${q.action}`)
  }
}

function shape(t, q, rows) {
  const out = project(rows.map((r) => fromDb(t, { ...r })), columnsOf(t, q.columns))
  if (q.single === 'one') {
    if (out.length !== 1) throw new ApiError(out.length ? 'More than one row came back' : 'No rows came back', 406)
    return out[0]
  }
  if (q.single === 'maybe') {
    if (out.length > 1) throw new ApiError('More than one row came back', 406)
    return out[0] ?? null
  }
  return out
}

async function select(db, me, t, name, q) {
  const cols = columnsOf(t, q.columns)
  const [parts, params] = whereOf(t, q.filters)
  const [rs, rp] = t.read(me)
  parts.push(rs); params.push(...rp)
  let sql = `SELECT ${cols.join(', ')} FROM ${name} WHERE ${parts.join(' AND ')}`
  if (Array.isArray(q.order) && q.order.length) {
    sql += ' ORDER BY ' + q.order.map((o) => `${column(t, o.col)} ${o.asc === false ? 'DESC NULLS FIRST' : 'ASC NULLS LAST'}`).join(', ')
  }
  if (q.limit != null) { sql += ' LIMIT ?'; params.push(Math.max(0, Math.min(5000, Number(q.limit) | 0))) }
  const { results } = await db.prepare(sql).bind(...params).all()
  return shape(t, { ...q, columns: cols.join(',') }, results)
}

// Insert or upsert one or more rows.
async function write(db, me, t, name, q, upsert) {
  if (!t.insert) throw new ApiError(`Can’t add to ${name}`, 403)
  const input = Array.isArray(q.values) ? q.values : [q.values]
  if (!input.length || input.length > 500 || input.some((r) => !r || typeof r !== 'object')) throw new ApiError('Nothing to save')
  let conflict = null
  if (upsert) {
    const oc = String(q.onConflict ?? '').replace(/\s/g, '')
    if (!(t.upsert ?? []).includes(oc)) throw new ApiError(`Can’t upsert ${name} on ${oc || 'nothing'}`, 403)
    conflict = oc.split(',')
  }

  const rows = []
  for (const r of input) {
    const row = await t.insert(r, me, db)
    for (const c of Object.keys(row)) column(t, c)
    rows.push([r, row])
  }

  const stmts = []
  const checks = [] // upsert: which rows already existed, so realtime can say INSERT or UPDATE
  if (conflict) {
    for (const [, row] of rows) {
      stmts.push(db.prepare(`SELECT 1 AS hit FROM ${name} WHERE ${conflict.map((c) => `${c} IS ?`).join(' AND ')}`)
        .bind(...conflict.map((c) => toDb(row[c]))))
      checks.push(stmts.length - 1)
    }
  }
  const firstWrite = stmts.length
  for (const [input, row] of rows) {
    const cols = Object.keys(row)
    let sql = `INSERT INTO ${name} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
    if (conflict) {
      // On conflict, change only what the site sent and may edit (never the id, defaults, or who it belongs to).
      // The conflict columns include user_id wherever a row is someone's own, so it can only ever hit your row.
      const allowed = Array.isArray(t.update) ? t.update : t.update ? Object.keys(t.update(input, me)) : []
      const auto = typeof t.update === 'function' ? Object.keys(t.update({}, me)) : [] // updated_at and the like
      const sets = cols.filter((c) => !conflict.includes(c) && allowed.includes(c) && (c in input || auto.includes(c)))
      sql += sets.length
        ? ` ON CONFLICT (${conflict.join(', ')}) DO UPDATE SET ${sets.map((c) => `${c} = excluded.${c}`).join(', ')}`
        : ` ON CONFLICT (${conflict.join(', ')}) DO NOTHING`
    }
    stmts.push(db.prepare(sql + ' RETURNING *').bind(...cols.map((c) => toDb(row[c]))))
  }
  const res = await batch(db, stmts)
  const writes = res.slice(firstWrite)
  const saved = writes.flatMap((r) => r.results)
  const existed = new Set(checks.filter((i) => res[i].results.length).map((i) => i)) // index n of rows == check index n
  const isNew = (n) => !conflict || !existed.has(checks[n])
  const added = writes.flatMap((r, n) => (isNew(n) ? r.results : []))

  const events = []
  if (t.live) {
    writes.forEach((r, n) => r.results.forEach((row) =>
      events.push({ table: name, type: isNew(n) ? 'INSERT' : 'UPDATE', row: fromDb(t, { ...row }) })))
  }
  events.push(...(await sideEffects(db, name, 'write', saved, added)))
  return { data: q.returning ? shape(t, q, saved) : null, events }
}

async function update(db, me, t, name, q) {
  if (!t.update) throw new ApiError(`Can’t edit ${name}`, 403)
  const v = q.values
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ApiError('Nothing to save')
  const changes = typeof t.update === 'function' ? t.update(v, me) : pick(v, t.update)
  const cols = Object.keys(changes)
  cols.forEach((c) => column(t, c))
  if (!cols.length) throw new ApiError('Nothing you can change there', 403)
  const [parts, params] = whereOf(t, q.filters)
  if (!parts.length) throw new ApiError('An update needs a filter')
  for (const fn of [t.read, t.write]) {
    if (!fn) continue
    const [s, p] = fn(me)
    parts.push(s); params.push(...p)
  }
  const sql = `UPDATE ${name} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE ${parts.join(' AND ')} RETURNING *`
  const { results } = await db.prepare(sql).bind(...cols.map((c) => toDb(changes[c])), ...params).all()
  const events = t.live ? results.map((row) => ({ table: name, type: 'UPDATE', row: fromDb(t, { ...row }) })) : []
  events.push(...(await sideEffects(db, name, 'write', results)))
  return { data: q.returning ? shape(t, q, results) : null, events }
}

async function remove(db, me, t, name, q) {
  if (!t.remove) throw new ApiError(`Can’t delete from ${name}`, 403)
  const [parts, params] = whereOf(t, q.filters)
  if (!parts.length) throw new ApiError('A delete needs a filter')
  for (const fn of [t.read, t.remove]) {
    const [s, p] = fn(me)
    parts.push(s); params.push(...p)
  }
  const where = parts.join(' AND ')
  const stmts = []
  // Reactions go with the thing they were on (a trigger does it); collect their ids first to tell everyone.
  if (t.dropsReactions) {
    stmts.push(db.prepare(`SELECT id FROM reactions WHERE target_id IN (SELECT id FROM ${name} WHERE ${where})`).bind(...params))
  }
  stmts.push(db.prepare(`DELETE FROM ${name} WHERE ${where} RETURNING *`).bind(...params))
  const res = await batch(db, stmts)
  const deleted = res[res.length - 1].results
  const events = []
  if (t.live) deleted.forEach((row) => events.push({ table: name, type: 'DELETE', row: { id: row.id } }))
  if (t.dropsReactions) res[0].results.forEach((r) => events.push({ table: 'reactions', type: 'DELETE', row: { id: r.id } }))
  events.push(...(await sideEffects(db, name, 'delete', deleted)))
  return { data: q.returning ? shape(t, q, deleted) : null, events }
}

// What the triggers changed elsewhere, for realtime: rating totals, a new game's starter list.
async function sideEffects(db, name, kind, rows, added = []) {
  if (!rows.length) return []
  const ids = (col) => [...new Set(rows.map((r) => r[col]).filter(Boolean))]
  const fetch = async (table, col, list) => {
    if (!list.length) return []
    const { results } = await db.prepare(`SELECT * FROM ${table} WHERE ${col} IN (${list.map(() => '?').join(', ')})`).bind(...list).all()
    return results.map((row) => ({ table, type: 'UPDATE', row: fromDb(TABLES[table], row) }))
  }
  if (name === 'food_ratings') return fetch('list_items', 'id', ids('item_id'))
  if (name === 'song_ratings') return fetch('song_scores', 'id', ids('song_id'))
  if (name === 'games' && kind === 'write') {
    // Only brand-new games got a starter list; their items are all INSERTs.
    return (await fetch('list_items', 'game_id', added.map((r) => r.id))).map((e) => ({ ...e, type: 'INSERT' }))
  }
  return []
}

async function batch(db, stmts) {
  try {
    return await db.batch(stmts)
  } catch (e) {
    throw friendly(e)
  }
}

/** Database errors in words the site can show. */
export function friendly(e) {
  const m = String(e?.message ?? e)
  if (/UNIQUE constraint failed/i.test(m)) return new ApiError(`duplicate key value violates unique constraint (${m.replace(/.*UNIQUE constraint failed:\s*/i, '')})`, 409, '23505') // Postgres's code, which the site checks
  if (/FOREIGN KEY constraint failed/i.test(m)) return new ApiError('That is gone', 409)
  if (/CHECK constraint failed/i.test(m)) return new ApiError(`That doesn’t fit (${m.replace(/.*CHECK constraint failed:\s*/i, '')})`, 400)
  if (/NOT NULL constraint failed/i.test(m)) return new ApiError(`Missing ${m.replace(/.*NOT NULL constraint failed:\s*\w+\./i, '')}`, 400)
  return e instanceof ApiError ? e : new ApiError(m, 500)
}
