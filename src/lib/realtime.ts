import { useEffect, useRef } from 'react'
import { apiUrl, auth, currentToken } from './api'

type Row = { id: string } & Record<string, unknown>
type Handlers<T extends Row> = {
  onInsert?: (row: T) => void // new rows only; falls back to onUpsert when not given
  onUpsert?: (row: T) => void
  onDelete?: (id: string) => void
  onResync?: () => void // the connection dropped and came back (phone slept, signal blipped): changes may have been missed
}
type Event = { table: string; type: 'INSERT' | 'UPDATE' | 'DELETE'; row: Row }
type Sub = { table: string; match: (row: Row) => boolean; handlers: { current: Handlers<any> }; joined: boolean }

// ---------------------------------------------------------------------------
// One WebSocket to the Worker's live hub (worker/live.js) for the whole app. Every change anyone makes comes
// through it; each useLiveTable picks out its table and rows. It reconnects on its own, and tells every
// screen to reload what it shows when it does, since nothing is replayed.
// ---------------------------------------------------------------------------
const subs = new Set<Sub>()
let ws: WebSocket | null = null
let open = false
let retry: ReturnType<typeof setTimeout> | undefined
let ping: ReturnType<typeof setInterval> | undefined
let backoff = 1000
let socketToken = ''

function connect() {
  clearTimeout(retry)
  const token = currentToken()
  if (!subs.size || !token || ws) return
  socketToken = token
  const sock = new WebSocket(`${apiUrl.replace(/^http/, 'ws')}/live?token=${encodeURIComponent(token)}`)
  ws = sock
  sock.onopen = () => {
    open = true
    backoff = 1000
    for (const s of subs) {
      if (s.joined) s.handlers.current.onResync?.()
      s.joined = true
    }
    ping = setInterval(() => { try { sock.send('ping') } catch { /* closing */ } }, 25_000)
  }
  sock.onmessage = (m) => {
    if (m.data === 'pong') return
    let events: Event[] = []
    try { events = JSON.parse(m.data).events ?? [] } catch { return }
    for (const e of events) {
      for (const s of subs) {
        if (s.table !== e.table) continue
        const h = s.handlers.current
        // Like before, deletes aren't filtered: a screen just ignores ids it doesn't have.
        if (e.type === 'DELETE') { if (e.row?.id) h.onDelete?.(e.row.id); continue }
        if (!s.match(e.row)) continue
        if (e.type === 'INSERT') (h.onInsert ?? h.onUpsert)?.(e.row)
        else h.onUpsert?.(e.row)
      }
    }
  }
  sock.onclose = () => {
    if (ws !== sock) return
    ws = null
    open = false
    clearInterval(ping)
    if (subs.size && currentToken()) {
      retry = setTimeout(connect, backoff)
      backoff = Math.min(backoff * 2, 30_000)
    }
  }
  sock.onerror = () => { try { sock.close() } catch { /* already closed */ } }
}

function disconnect() {
  clearTimeout(retry)
  clearInterval(ping)
  const sock = ws
  ws = null
  open = false
  sock?.close()
}

// A phone that slept may have a dead socket it doesn't know about yet: check right away when it wakes.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    if (!ws) { backoff = 1000; connect() } else if (open) { try { ws.send('ping') } catch { /* closing */ } }
  })
  window.addEventListener('online', () => { if (!ws) { backoff = 1000; connect() } })
}
// Signed in, out, or as someone else: start over with the new session.
auth.onAuthStateChange(() => {
  if (currentToken() === socketToken && ws) return
  disconnect()
  for (const s of subs) s.joined = false
  connect()
})

/** "game_id=eq.123" or "photo_id=in.(a,b)", the filters the pages pass, as a row test. */
function matcher(filter: string | undefined): (row: Row) => boolean {
  if (!filter) return () => true
  const m = /^(\w+)=(eq|in)\.(.*)$/.exec(filter)
  if (!m) return () => true
  const [, col, op, val] = m
  if (op === 'eq') return (row) => String(row[col]) === val
  const set = new Set(val.replace(/^\(|\)$/g, '').split(','))
  return (row) => set.has(String(row[col]))
}

/**
 * Live inserts/updates (optionally filtered, e.g. "game_id=eq.123") and deletes for one table.
 * Deletes aren't filtered, so callers just ignore ids they don't have.
 * Nothing is replayed after a reconnect, so `onResync` is the cue to reload.
 */
export function useLiveTable<T extends Row>(table: string, filter: string | undefined, h: Handlers<T>, enabled = true) {
  const handlers = useRef(h)
  handlers.current = h
  useEffect(() => {
    if (!enabled) return
    const sub: Sub = { table, match: matcher(filter), handlers, joined: open }
    subs.add(sub)
    connect()
    return () => {
      subs.delete(sub)
      if (!subs.size) disconnect()
    }
  }, [table, filter, enabled])
}

/** Insert-or-replace by id, keeping order stable. */
export function upsertById<T extends { id: string }>(list: T[], row: T): T[] {
  const i = list.findIndex((x) => x.id === row.id)
  if (i === -1) return [...list, row]
  const next = list.slice()
  next[i] = { ...next[i], ...row }
  return next
}
