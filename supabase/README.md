# Old backend (Supabase), retired

The site ran on Supabase until December 2026 and now runs on Cloudflare (see [`worker/`](../worker/README.md)).
This folder is kept for reference until the Supabase project (`hammered-boilers`, ref `noyvywdgqugdvsuvtwty`) is
deleted. Nothing in the site uses it any more. After the switch its tables were made read-only for signed-in users,
so a phone still running the old version of the site can't write data that would be left behind.
