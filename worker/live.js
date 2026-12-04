// Live updates (was Supabase realtime). One Durable Object holds every open screen's WebSocket; the Worker hands it
// each change it makes ({ table, type: INSERT | UPDATE | DELETE, row }) and it sends that to everyone. The site
// (src/lib/realtime.ts) picks out the tables and rows each screen is watching.
//
// It uses the hibernation API, so an idle hub costs nothing between messages, and answers the site's "ping" with
// "pong" without waking up.

import { DurableObject } from 'cloudflare:workers'

export class LiveHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  async fetch(req) {
    if (req.headers.get('upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 })
    const pair = new WebSocketPair()
    this.ctx.acceptWebSocket(pair[1])
    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  /** Called by the Worker (RPC) after it changes something. */
  async broadcast(events) {
    if (!events?.length) return
    const msg = JSON.stringify({ events })
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg) } catch { /* already closing */ }
    }
  }

  async webSocketMessage() { /* the site only sends pings, answered above */ }

  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 ? 1000 : code, 'bye') } catch { /* already closed */ }
  }

  async webSocketError(ws) {
    try { ws.close(1011, 'error') } catch { /* already closed */ }
  }
}
