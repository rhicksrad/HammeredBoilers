// Where the site's backend lives: the Cloudflare Worker in worker/ (sign-in, data, live updates, photos and videos).
// Safe to publish: the Worker only lets signed-in crew members in.
window.HB_CONFIG = {
  apiUrl: 'https://hammered-boilers-files.hicksrch.workers.dev',
}
