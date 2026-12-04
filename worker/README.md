# Backend (Cloudflare Worker)

Everything behind the site: sign-in and sessions, the data, live updates, and photos and videos. It replaced Supabase
in December 2026. One Worker, `hammered-boilers-files` (the name is from when it only held files; keeping it kept the URL):

| File | What |
|---|---|
| [`auth.js`](auth.js) | Sign-in. Passwords are bcrypt hashes (carried over from Supabase unchanged); sessions are random tokens, stored hashed |
| [`db.js`](db.js) | The data API: each table's rules (who may read, add, change or delete what), what row-level security did before |
| [`schema.sql`](schema.sql) | The D1 database `hammered-boilers`: tables, checks, and triggers for rating totals and new games' starter lists |
| [`live.js`](live.js) | A Durable Object that pushes every change to everyone's open screens over a WebSocket |
| [`index.js`](index.js) | Routes, and the file service on R2 (`hammered-boilers-files` bucket) |

Pushing `worker/` to `main` deploys it (`.github/workflows/deploy-worker.yml`), or deploy by hand:
`cd worker && npm ci && npx wrangler deploy`.

The secrets (`SIGNING_SECRET` signs the photo links, `MIGRATE_TOKEN` was for the one-time photo copy) are set with
`wrangler secret put` or the deploy workflow, never in `wrangler.toml`.

## Moving off Supabase

- `node scripts/supabase-to-d1.mjs --apply` copies accounts (with their password hashes), the crew list and every table
  from Supabase into D1, adding only rows D1 doesn't have (`--replace` empties D1 first). Needs the Supabase CLI and
  wrangler logged in.
- Anyone still signed in from the Supabase days is swapped onto a new session without typing anything
  (`POST /auth/exchange`, which checks their old token with Supabase). That only works while the Supabase project is up.
- All photos were copied from the Supabase bucket to R2 with `scripts/migrate-to-r2.mjs`.

## Data and auth routes

| Route | Who | What |
|---|---|---|
| `POST /auth/status` `{ email }` | anyone | `not_member`, `new`, `set_password` or `password`: which sign-in screen to show |
| `POST /auth/login` `{ email, password }` | crew | A session `{ token, user }` |
| `POST /auth/signup`, `/auth/first-password` `{ email, password }` | crew emails | First password for a new account, or after a Reset |
| `GET /auth/me` | signed in | `{ user, member, dj }` |
| `POST /auth/password` `{ password }` | signed in | Change your own password |
| `POST /auth/reset` `{ email }` | crew | Clear someone's password; they pick a new one next sign-in |
| `POST /auth/logout` | signed in | End this session |
| `POST /db` `{ table, action, columns, filters, order, limit, single, values, onConflict, returning }` | crew | One query, built by `src/lib/api.ts` |
| `POST /rpc/my_food_scores` `{ game_id }` | crew | Your own food ratings for one game |
| `GET /live?token=…` | crew | WebSocket: `{ events: [{ table, type, row }] }` for every change |

The session token goes in `authorization: Bearer <token>` (in the query for the WebSocket).

## File routes

| Route | Who | What |
|---|---|---|
| `POST /sign` `{ paths, ttl?, download? }` | crew | Signed links, like Supabase's `createSignedUrls` |
| `PUT /o/<path>` | crew, own folder | Upload (photos and videos only, up to 100 MB); returns the file's MD5 |
| `POST /delete` `{ paths }` | crew, own folder | Delete |
| `GET /usage` | crew | Total bytes and files in the bucket, against the 10 GB free tier (shown on the Gallery page) |
| `POST /hashes` `{ paths }` | crew | Each file's MD5 (its R2 etag), so the site can stack duplicate uploads |
| `GET /f/<path>?e=…&s=…` | anyone with the link | The file, with range requests for video |
| `PUT /migrate/<path>` | `x-migrate-token` | One-time copy from Supabase |

"Crew" means a signed-in account whose email is on the crew list (`members`).
