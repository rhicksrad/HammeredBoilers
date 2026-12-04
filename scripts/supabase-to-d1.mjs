// Copies everything from the old Supabase database into Cloudflare D1: accounts (with their bcrypt password
// hashes, so nobody has to pick a new password), the crew list and every table.
//
//   node scripts/supabase-to-d1.mjs              # writes worker/.import.sql (gitignored) and prints row counts
//   node scripts/supabase-to-d1.mjs --apply      # also runs it on the live D1 database
//   node scripts/supabase-to-d1.mjs --replace    # empty D1 first (only for the first copy: it signs everyone out)
//
// Without --replace it only adds rows D1 doesn't have yet, so it's safe to run again after the switch to pick
// up anything written to Supabase in between. Needs the Supabase CLI logged in, and wrangler logged in to
// Cloudflare. Run it from the repo root.

import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const REF = 'noyvywdgqugdvsuvtwty'
const apply = process.argv.includes('--apply')
const replace = process.argv.includes('--replace')

// [D1 table, Supabase query, boolean columns, time columns]. In foreign-key order.
const TABLES = [
  ['users', `select id, lower(email) as email, coalesce(encrypted_password, '') as password_hash, created_at,
             coalesce(updated_at, created_at) as updated_at from auth.users where email is not null`, [], ['created_at', 'updated_at']],
  ['members', 'select email, invited_by, created_at, dj from public.members', ['dj'], ['created_at']],
  ['profiles', 'select id, email, display_name, emoji, avatar_path, onboarded, created_at from public.profiles', ['onboarded'], ['created_at']],
  ['games', `select id, espn_id, opponent, opponent_logo, kickoff, time_tbd, venue, tv, status, purdue_score, opp_score,
             lot, notes, created_at from public.games`, ['time_tbd'], ['kickoff', 'created_at']],
  ['list_template', 'select id, kind, label, sort from public.list_template', [], []],
  ['list_items', `select id, game_id, kind, label, note, owner_id, owner_name, status, sort, created_by, created_at,
                  rating_sum, rating_count from public.list_items`, [], ['created_at']],
  ['messages', 'select id, game_id, author_id, body, image_path, created_at from public.messages', [], ['created_at']],
  ['photos', `select id, game_id, uploader_id, path, thumb_path, mime, caption, created_at, taken_at, content_hash
              from public.photos`, [], ['created_at', 'taken_at']],
  ['song_requests', `select id, game_id, requested_by, song, artist, note, status, dj_note, decided_at, created_at
                     from public.song_requests`, [], ['decided_at', 'created_at']],
  ['rsvps', 'select id, game_id, user_id, status, guests, updated_at from public.rsvps', [], ['updated_at']],
  ['food_ratings', 'select item_id, user_id, score from public.food_ratings', [], []],
  ['song_scores', 'select id, rating_sum, rating_count from public.song_scores', [], []],
  ['song_ratings', 'select song_id, user_id, score from public.song_ratings', [], []],
  ['photo_comments', 'select id, photo_id, author_id, body, created_at from public.photo_comments', [], ['created_at']],
  ['reactions', 'select id, target_type, target_id, owner_id, user_id, emoji, created_at from public.reactions', [], ['created_at']],
]

// Triggers that would double up on rows copied as they are (a game's starter list, rating totals).
const TRIGGERS = ['games_seed_list', 'food_ratings_ins', 'food_ratings_upd', 'food_ratings_del',
  'song_ratings_ins', 'song_ratings_upd', 'song_ratings_del',
  'photos_drop_reactions', 'messages_drop_reactions', 'photo_comments_drop_reactions']

function query(sql) {
  const out = execFileSync('supabase', ['db', 'query', '--linked', '--project-ref', REF, '-o', 'json',
    `select coalesce(json_agg(t), '[]'::json) as rows from (${sql}) t`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const parsed = JSON.parse(out.slice(out.indexOf('{') < out.indexOf('[') && out.indexOf('{') >= 0 ? out.indexOf('{') : out.indexOf('[')))
  const first = Array.isArray(parsed) ? parsed[0] : (parsed.rows?.[0] ?? parsed)
  const rows = first?.rows ?? first
  return typeof rows === 'string' ? JSON.parse(rows) : rows
}

const iso = (v) => (v == null ? null : new Date(v).toISOString())
const lit = (v) => (v == null ? 'NULL' : typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (v ? '1' : '0')
  : `'${String(v).replace(/'/g, "''")}'`)

const sql = ['PRAGMA foreign_keys = ON;', ...TRIGGERS.map((t) => `DROP TRIGGER IF EXISTS ${t};`)]
if (replace) for (const [t] of [...TABLES].reverse()) sql.push(`DELETE FROM ${t};`)

const counts = {}
for (const [table, q, bools, times] of TABLES) {
  const rows = query(q)
  counts[table] = rows.length
  for (const r of rows) {
    for (const c of bools) r[c] = r[c] ? 1 : 0
    for (const c of times) r[c] = iso(r[c])
    const cols = Object.keys(r)
    sql.push(`INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => lit(r[c])).join(', ')});`)
  }
}

// Totals straight from the ratings, whatever was there before.
sql.push(`UPDATE list_items SET
  rating_sum = (SELECT coalesce(sum(score), 0) FROM food_ratings WHERE item_id = list_items.id),
  rating_count = (SELECT count(*) FROM food_ratings WHERE item_id = list_items.id);`)
sql.push(`INSERT OR IGNORE INTO song_scores (id) SELECT DISTINCT song_id FROM song_ratings;`)
sql.push(`UPDATE song_scores SET
  rating_sum = (SELECT coalesce(sum(score), 0) FROM song_ratings WHERE song_id = song_scores.id),
  rating_count = (SELECT count(*) FROM song_ratings WHERE song_id = song_scores.id);`)

const file = new URL('../worker/.import.sql', import.meta.url).pathname
writeFileSync(file, sql.join('\n') + '\n')
console.log('Rows in Supabase:', counts)
console.log(`Wrote ${file}`)

if (apply) {
  const run = (f) => execFileSync('npx', ['wrangler', 'd1', 'execute', 'hammered-boilers', '--remote', '--file', f, '-y'],
    { cwd: new URL('../worker/', import.meta.url).pathname, stdio: 'inherit' })
  run('.import.sql')
  run('schema.sql') // puts the triggers back
  console.log('Copied into D1.')
}
