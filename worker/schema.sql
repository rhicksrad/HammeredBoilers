-- ============================================================================
--  Hammered Boilers — Cloudflare D1 schema (SQLite)
--  Replaces supabase/schema.sql. Apply with:
--    cd worker && npx wrangler d1 execute hammered-boilers --remote --file schema.sql
--  Safe to re-run: every statement is idempotent.
--
--  Who may read or change what (what row-level security did in Supabase) is enforced by the Worker in
--  worker/db.js. The triggers here keep the derived data right no matter who writes.
--
--  Ids are UUID strings. Times are ISO 8601 UTC strings with milliseconds ("2026-10-27T20:28:20.215Z"), so
--  they sort correctly as text. Booleans are 0/1 (the Worker turns them back into true/false).
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- Accounts and sign-in sessions (was Supabase auth.users).
-- password_hash is bcrypt ($2a$10$…), carried over from Supabase unchanged so nobody has to pick a new
-- password. '' means "no password yet": the next sign-in picks one (first time, or after a Reset).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- token_hash = SHA-256 of the session token the browser holds; the token itself is never stored.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);

-- Failed password tries, to slow down guessing (see worker/auth.js).
CREATE TABLE IF NOT EXISTS login_failures (
  email TEXT NOT NULL,
  at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS login_failures_idx ON login_failures (email, at);

-- ---------------------------------------------------------------------------
-- Crew allowlist. Only emails in here can sign in or see anything.
-- dj can't be changed from the site; set it here:  UPDATE members SET dj = (email = 'his@email');
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS members (
  email      TEXT PRIMARY KEY CHECK (email = lower(email)),
  invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  dj         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS members_invited_by_idx ON members (invited_by);

-- Profiles: one per account, made with it.
CREATE TABLE IF NOT EXISTS profiles (
  id           TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email        TEXT,
  display_name TEXT NOT NULL DEFAULT 'Boiler',
  emoji        TEXT NOT NULL DEFAULT 'train',
  avatar_path  TEXT,
  onboarded    INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- ---------------------------------------------------------------------------
-- Games. Home games are synced from ESPN by the site; extras can be added by hand.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS games (
  id            TEXT PRIMARY KEY,
  espn_id       TEXT UNIQUE,
  opponent      TEXT NOT NULL,
  opponent_logo TEXT,
  kickoff       TEXT NOT NULL,
  time_tbd      INTEGER NOT NULL DEFAULT 0,
  venue         TEXT,
  tv            TEXT,
  status        TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'in', 'final')),
  purdue_score  INTEGER,
  opp_score     INTEGER,
  lot           TEXT DEFAULT 'W Lot',
  notes         TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS games_kickoff_idx ON games (kickoff);

-- The default list every new game starts with (edit it here).
CREATE TABLE IF NOT EXISTS list_template (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  kind  TEXT NOT NULL CHECK (kind IN ('food', 'ask')),
  label TEXT NOT NULL UNIQUE,
  sort  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS list_items (
  id           TEXT PRIMARY KEY,
  game_id      TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('food', 'ask')),
  label        TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  note         TEXT CHECK (length(note) <= 500),
  owner_id     TEXT REFERENCES profiles(id) ON DELETE SET NULL,
  owner_name   TEXT CHECK (length(owner_name) <= 40),
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'yes', 'no')),
  sort         INTEGER NOT NULL DEFAULT 1000,
  created_by   TEXT REFERENCES profiles(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  rating_sum   INTEGER NOT NULL DEFAULT 0,
  rating_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS list_items_game_idx ON list_items (game_id);
CREATE INDEX IF NOT EXISTS list_items_owner_idx ON list_items (owner_id);
CREATE INDEX IF NOT EXISTS list_items_created_by_idx ON list_items (created_by);

-- New games get the template list.
CREATE TRIGGER IF NOT EXISTS games_seed_list AFTER INSERT ON games
BEGIN
  INSERT INTO list_items (id, game_id, kind, label, sort, created_by)
  SELECT
    lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' ||
    substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
    NEW.id, t.kind, t.label, t.sort, NULL FROM list_template t;
END;

-- ---------------------------------------------------------------------------
-- Chat. game_id set = that game's thread · game_id null = the Playground.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS messages (
  id         TEXT PRIMARY KEY,
  game_id    TEXT REFERENCES games(id) ON DELETE CASCADE,
  author_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  body       TEXT NOT NULL CHECK (length(body) <= 2000 AND (length(body) >= 1 OR image_path IS NOT NULL)),
  image_path TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS messages_game_idx ON messages (game_id, created_at DESC);
CREATE INDEX IF NOT EXISTS messages_author_idx ON messages (author_id);

-- ---------------------------------------------------------------------------
-- Gallery. Files live in R2 (worker/index.js).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS photos (
  id           TEXT PRIMARY KEY,
  game_id      TEXT REFERENCES games(id) ON DELETE SET NULL,
  uploader_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  path         TEXT NOT NULL UNIQUE,
  thumb_path   TEXT,
  mime         TEXT NOT NULL DEFAULT 'image/jpeg',
  caption      TEXT CHECK (length(caption) <= 300),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  taken_at     TEXT,
  content_hash TEXT
);
CREATE INDEX IF NOT EXISTS photos_game_idx ON photos (game_id, created_at DESC);
CREATE INDEX IF NOT EXISTS photos_hash_idx ON photos (content_hash);
CREATE INDEX IF NOT EXISTS photos_uploader_idx ON photos (uploader_id);

-- ---------------------------------------------------------------------------
-- DJ booth.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS song_requests (
  id           TEXT PRIMARY KEY,
  game_id      TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  requested_by TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  song         TEXT NOT NULL CHECK (length(song) BETWEEN 1 AND 200),
  artist       TEXT CHECK (length(artist) <= 200),
  note         TEXT CHECK (length(note) <= 300),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
  dj_note      TEXT CHECK (length(dj_note) <= 300),
  decided_at   TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS song_requests_game_idx ON song_requests (game_id, created_at);
CREATE INDEX IF NOT EXISTS song_requests_requester_idx ON song_requests (requested_by);

-- ---------------------------------------------------------------------------
-- RSVPs: one row per crew member per game.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS rsvps (
  id         TEXT PRIMARY KEY,
  game_id    TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  status     TEXT NOT NULL CHECK (status IN ('yes', 'maybe', 'no')),
  guests     INTEGER NOT NULL DEFAULT 0 CHECK (guests BETWEEN 0 AND 20),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (game_id, user_id)
);
CREATE INDEX IF NOT EXISTS rsvps_user_idx ON rsvps (user_id);

-- ---------------------------------------------------------------------------
-- Food ratings, 1–10, anonymous. The totals live on list_items and are kept by these triggers.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS food_ratings (
  item_id TEXT NOT NULL REFERENCES list_items(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  score   INTEGER NOT NULL CHECK (score BETWEEN 1 AND 10),
  PRIMARY KEY (item_id, user_id)
);
CREATE INDEX IF NOT EXISTS food_ratings_user_idx ON food_ratings (user_id);

CREATE TRIGGER IF NOT EXISTS food_ratings_ins AFTER INSERT ON food_ratings
BEGIN
  UPDATE list_items SET rating_sum = rating_sum + NEW.score, rating_count = rating_count + 1 WHERE id = NEW.item_id;
END;
CREATE TRIGGER IF NOT EXISTS food_ratings_upd AFTER UPDATE ON food_ratings
BEGIN
  UPDATE list_items SET rating_sum = rating_sum - OLD.score, rating_count = rating_count - 1 WHERE id = OLD.item_id;
  UPDATE list_items SET rating_sum = rating_sum + NEW.score, rating_count = rating_count + 1 WHERE id = NEW.item_id;
END;
CREATE TRIGGER IF NOT EXISTS food_ratings_del AFTER DELETE ON food_ratings
BEGIN
  UPDATE list_items SET rating_sum = rating_sum - OLD.score, rating_count = rating_count - 1 WHERE id = OLD.item_id;
END;

-- ---------------------------------------------------------------------------
-- Song ratings for the crew playlist (src/data/playlist.json). Totals in song_scores, kept by triggers.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS song_scores (
  id           TEXT PRIMARY KEY,
  rating_sum   INTEGER NOT NULL DEFAULT 0,
  rating_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS song_ratings (
  song_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  score   INTEGER NOT NULL CHECK (score BETWEEN 1 AND 10),
  PRIMARY KEY (song_id, user_id)
);
CREATE INDEX IF NOT EXISTS song_ratings_user_idx ON song_ratings (user_id);

CREATE TRIGGER IF NOT EXISTS song_ratings_ins AFTER INSERT ON song_ratings
BEGIN
  INSERT INTO song_scores (id, rating_sum, rating_count) VALUES (NEW.song_id, NEW.score, 1)
  ON CONFLICT (id) DO UPDATE SET rating_sum = rating_sum + excluded.rating_sum, rating_count = rating_count + 1;
END;
CREATE TRIGGER IF NOT EXISTS song_ratings_upd AFTER UPDATE ON song_ratings
BEGIN
  UPDATE song_scores SET rating_sum = rating_sum - OLD.score, rating_count = rating_count - 1 WHERE id = OLD.song_id;
  INSERT INTO song_scores (id, rating_sum, rating_count) VALUES (NEW.song_id, NEW.score, 1)
  ON CONFLICT (id) DO UPDATE SET rating_sum = rating_sum + excluded.rating_sum, rating_count = rating_count + 1;
END;
CREATE TRIGGER IF NOT EXISTS song_ratings_del AFTER DELETE ON song_ratings
BEGIN
  UPDATE song_scores SET rating_sum = rating_sum - OLD.score, rating_count = rating_count - 1 WHERE id = OLD.song_id;
END;

-- ---------------------------------------------------------------------------
-- Photo comments and emoji reactions.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS photo_comments (
  id         TEXT PRIMARY KEY,
  photo_id   TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  author_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  body       TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS photo_comments_photo_idx ON photo_comments (photo_id, created_at);
CREATE INDEX IF NOT EXISTS photo_comments_author_idx ON photo_comments (author_id);

-- owner_id = whose thing it is (filled in by the Worker), so the bell can say "reacted to your photo".
CREATE TABLE IF NOT EXISTS reactions (
  id          TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('photo', 'message', 'comment')),
  target_id   TEXT NOT NULL,
  owner_id    TEXT REFERENCES profiles(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  emoji       TEXT NOT NULL CHECK (length(emoji) BETWEEN 1 AND 16),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (target_type, target_id, user_id, emoji)
);
CREATE INDEX IF NOT EXISTS reactions_target_idx ON reactions (target_id);
CREATE INDEX IF NOT EXISTS reactions_owner_idx ON reactions (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS reactions_user_idx ON reactions (user_id);

-- Deleting a photo, message or comment takes its reactions with it.
CREATE TRIGGER IF NOT EXISTS photos_drop_reactions AFTER DELETE ON photos
BEGIN DELETE FROM reactions WHERE target_id = OLD.id; END;
CREATE TRIGGER IF NOT EXISTS messages_drop_reactions AFTER DELETE ON messages
BEGIN DELETE FROM reactions WHERE target_id = OLD.id; END;
CREATE TRIGGER IF NOT EXISTS photo_comments_drop_reactions AFTER DELETE ON photo_comments
BEGIN DELETE FROM reactions WHERE target_id = OLD.id; END;

-- ---------------------------------------------------------------------------
-- Per-game rollup for the schedule cards.
-- ---------------------------------------------------------------------------
DROP VIEW IF EXISTS game_stats;
CREATE VIEW game_stats AS
SELECT
  g.id AS game_id,
  (SELECT count(*) FROM messages m WHERE m.game_id = g.id) AS message_count,
  (SELECT count(*) FROM photos p WHERE p.game_id = g.id) AS photo_count,
  (SELECT count(*) FROM list_items i WHERE i.game_id = g.id AND i.kind = 'food') AS food_total,
  (SELECT count(*) FROM list_items i WHERE i.game_id = g.id AND i.kind = 'food'
     AND (i.owner_id IS NOT NULL OR i.owner_name IS NOT NULL)) AS food_claimed,
  (SELECT count(*) FROM list_items i WHERE i.game_id = g.id AND i.kind = 'ask' AND i.status = 'open') AS asks_open,
  (SELECT coalesce(sum(1 + r.guests), 0) FROM rsvps r WHERE r.game_id = g.id AND r.status = 'yes') AS coming,
  (SELECT count(*) FROM rsvps r WHERE r.game_id = g.id AND r.status = 'maybe') AS maybe
FROM games g;

-- ---------------------------------------------------------------------------
-- Default list for new games. The live list was copied from Supabase; on an empty database, run this once:
-- ---------------------------------------------------------------------------
--   INSERT OR IGNORE INTO list_template (kind, label, sort) VALUES
--     ('food', 'Brats / burgers for the grill',     10),
--     ('food', 'Buns & condiments',                 20),
--     ('food', 'Chips & dip',                       30),
--     ('food', 'A side (wings, mac, pasta salad…)', 40),
--     ('food', 'Dessert',                           50),
--     ('food', 'Beer',                              60),
--     ('food', 'Seltzers / mixers',                 70),
--     ('food', 'Water & pop',                       80),
--     ('food', 'Ice (lots)',                        90),
--     ('food', 'Plates, cups, napkins',            100),
--     ('ask',  'Do we have power? (generator / inverter)', 10),
--     ('ask',  'Who has the parking pass?',         20),
--     ('ask',  'Tent / canopy?',                    30),
--     ('ask',  'Grill + propane / charcoal?',       40),
--     ('ask',  'Tables & chairs?',                  50),
--     ('ask',  'Coolers?',                          60),
--     ('ask',  'TV + feed for the early games?',    70),
--     ('ask',  'Speaker + playlist?',               80),
--     ('ask',  'Cornhole / games?',                 90),
--     ('ask',  'Trash bags & cleanup?',            100),
--     ('ask',  'Ride plan / DD sorted?',           110),
--     ('ask',  'Everyone got tickets?',            120);

-- ---------------------------------------------------------------------------
-- FIRST RUN on an empty database: add yourself so you can get in, then invite the rest from the site.
--   INSERT INTO members (email) VALUES ('you@example.com');
-- ---------------------------------------------------------------------------
