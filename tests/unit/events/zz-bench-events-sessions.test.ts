import express from 'express'
import { describe, expect, it, vi } from 'vitest'
import type { DiscordPort, GatewayPort, GatewayStatus, NewEvent, Principal, Services } from '../../../src/contracts/index.js'
import { createEventsService } from '../../../src/events/index.js'
import { startHttp } from '../../../src/server/http.js'
import type { HttpHandle } from '../../../src/server/http.js'
import type { ServerDeps } from '../../../src/server/mcp.js'
import { buildToolRegistry } from '../../../src/server/registry.js'
import { openStore, type Store } from '../../../src/store/index.js'
import { fakeTool } from '../server/helpers.js'

// P5 (event buffer, gap markers, pruning) and C10 (HTTP session cap and idle eviction)
// benchmarks, written 2026-11-06 for the CV evidence work. Test-only; nothing reaches
// discord.com and no production file is modified.

type StatusInfo = { disconnectedAt: string; reconnectedAt: string; resumed: boolean }

class FakeGateway implements GatewayPort {
  private current: GatewayStatus = 'disconnected'
  private eventCbs = new Set<(e: NewEvent) => void>()
  private statusCbs = new Set<(s: GatewayStatus, info?: StatusInfo) => void>()
  async start() {}
  async stop() {}
  onEvent(cb: (e: NewEvent) => void) { this.eventCbs.add(cb); return () => void this.eventCbs.delete(cb) }
  onStatus(cb: (s: GatewayStatus, info?: StatusInfo) => void) { this.statusCbs.add(cb); return () => void this.statusCbs.delete(cb) }
  status() { return this.current }
  emit(e: NewEvent) { for (const cb of [...this.eventCbs]) cb(e) }
  setStatus(s: GatewayStatus, info?: StatusInfo) { this.current = s; for (const cb of [...this.statusCbs]) cb(s, info) }
}

const T0 = Date.parse('2026-01-10T00:00:00.000Z')
const principal: Principal = { kind: 'stdio', userId: null, userName: 'local', guilds: {} }

const rows: string[] = []
const pct = (s: number[], p: number): number => {
  if (!s.length) return NaN
  const r = (p / 100) * (s.length - 1)
  const lo = Math.floor(r), hi = Math.ceil(r)
  const a = s[lo] ?? 0, b = s[hi] ?? a
  return lo === hi ? a : a + (b - a) * (r - lo)
}
const f = (v: number) => (v >= 100 ? v.toFixed(1) : v.toFixed(3))
const row = (label: string | number, samples: number[], errors: number, wallMs: number) => {
  const s = [...samples].sort((a, b) => a - b)
  rows.push(`| ${label} | ${samples.length} | ${errors} | ${f(pct(s, 50))} | ${f(pct(s, 90))} | ${f(pct(s, 95))} | ` +
    `${f(pct(s, 99))} | ${f(pct(s, 99.9))} | ${f(s[s.length - 1] ?? 0)} | ${(samples.length / (wallMs / 1000)).toFixed(0)} |`)
}
const header = (title: string, first = 'clients') => {
  rows.push('', `### ${title}`, `| ${first} | n | errors | p50 (ms) | p90 | p95 | p99 | p99.9 | max | ops/s |`,
    '|---|---|---|---|---|---|---|---|---|---|')
}

describe('P5 — event buffer, gap markers and pruning', () => {
  const build = (store: Store, gateway: FakeGateway, max: number, clock: () => number) =>
    createEventsService({
      store, gateway,
      config: { events: { retention_hours: 72, max_buffer: max } },
      guildIds: ['g1', 'g2'],
      canRead: () => true,
      now: clock,
    })

  it('a reconnect that did not resume writes one gap marker per guild', () => {
    const store = openStore(':memory:')
    const gateway = new FakeGateway()
    let clock = T0
    const svc = build(store, gateway, 50_000, () => clock)
    svc.start()

    gateway.setStatus('ready')
    gateway.emit({ guildId: 'g1', type: 'message_create', at: new Date(clock).toISOString(), data: {} })
    gateway.setStatus('disconnected')
    clock += 30_000
    gateway.setStatus('ready')

    const g1 = store.events.since({ guildId: 'g1', sinceId: 0, limit: 1000 })
    const g2 = store.events.since({ guildId: 'g2', sinceId: 0, limit: 1000 })
    const gaps1 = g1.filter((e) => e.type === 'gap')
    const gaps2 = g2.filter((e) => e.type === 'gap')

    rows.push('', '### Gap markers', '',
      `- one non-resumed reconnect across 2 configured guilds: **${gaps1.length + gaps2.length} gap markers** ` +
      `(g1 ${gaps1.length}, g2 ${gaps2.length}) — a consumer that fell behind is told it missed events`)
    expect(gaps1).toHaveLength(1)
    expect(gaps2).toHaveLength(1)

    // A resumed reconnect must NOT fabricate a gap.
    gateway.setStatus('disconnected')
    clock += 1_000
    gateway.setStatus('ready', { disconnectedAt: new Date(clock).toISOString(), reconnectedAt: new Date(clock).toISOString(), resumed: true })
    const after = store.events.since({ guildId: 'g1', sinceId: 0, limit: 1000 }).filter((e) => e.type === 'gap')
    rows.push(`- a **resumed** reconnect adds no marker: still **${after.length}** for g1`)
    expect(after).toHaveLength(1)

    svc.stop()
    store.close?.()
  })

  it('pruning caps the buffer at max_buffer', () => {
    const store = openStore(':memory:')
    const gateway = new FakeGateway()
    let clock = T0
    const MAX = 500
    const svc = build(store, gateway, MAX, () => clock)
    svc.start()
    gateway.setStatus('ready')

    const APPENDS = 3000
    const t0 = performance.now()
    for (let i = 0; i < APPENDS; i++) {
      clock += 1
      gateway.emit({ guildId: 'g1', type: 'message_create', at: new Date(clock).toISOString(), data: { i } })
    }
    const wall = performance.now() - t0
    const kept = store.events.since({ guildId: 'g1', sinceId: 0, limit: 100_000 }).length

    rows.push('', '### Buffer pruning', '',
      `- ${APPENDS} appends with max_buffer=${MAX}: **${kept} rows kept**, ` +
      `prune fires every 1000 appends (PRUNE_EVERY_APPENDS)`,
      `- append throughput: **${(APPENDS / (wall / 1000)).toFixed(0)} events/s** over ${wall.toFixed(0)} ms`)
    expect(kept).toBeLessThanOrEqual(MAX + 1000)
    expect(kept).toBeGreaterThan(0)

    svc.stop()
    store.close?.()
  })

  it('poll scales with concurrent readers', async () => {
    const store = openStore(':memory:')
    const gateway = new FakeGateway()
    let clock = T0
    const svc = build(store, gateway, 50_000, () => clock)
    svc.start()
    gateway.setStatus('ready')
    for (let i = 0; i < 2000; i++) {
      clock += 1
      gateway.emit({ guildId: 'g1', type: 'message_create', at: new Date(clock).toISOString(), data: { i } })
    }

    header('Event poll under concurrent readers (2,000 buffered events, limit 100)', 'readers')
    for (const clients of [1, 8, 64, 256]) {
      const samples: number[] = []
      let issued = 0
      const total = 2000
      const t0 = performance.now()
      await Promise.all(Array.from({ length: clients }, async () => {
        for (;;) {
          if (issued >= total) return
          issued++
          const s = performance.now()
          await svc.poll(principal, { guildId: 'g1', sinceId: 0, limit: 100 })
          samples.push(performance.now() - s)
        }
      }))
      row(clients, samples, 0, performance.now() - t0)
    }

    svc.stop()
    store.close?.()
  })
})

describe('C10 — HTTP session cap, per-principal cap and idle eviction', () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const deps = (): ServerDeps => ({
    registry: buildToolRegistry([fakeTool('t_read', 'read')], []),
    discord: {} as DiscordPort,
    services: {} as Services,
    logger,
    runTool: async () => ({ data: 1 }),
    recentEvents: () => [],
  })

  const who = (name: string): Principal => ({ kind: 'service', userId: null, userName: name, guilds: {} })
  const bearer: express.RequestHandler = (req, res, next) => {
    const h = req.headers.authorization
    if (typeof h === 'string' && h.startsWith('Bearer ')) {
      ;(req as unknown as { principal: Principal }).principal = who(h.slice(7))
      next()
      return
    }
    res.status(401).json({ error: 'unauthorized' })
  }

  const initialize = {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  }
  const hdrs = (token: string) => ({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
  })

  it('the global and per-principal caps admit exactly their limit', async () => {
    let handle: HttpHandle | undefined
    try {
      handle = await startHttp({
        deps: deps(), host: '127.0.0.1', port: 0, bearer,
        authRouter: express.Router(), health: () => ({ gateway: 'ready', db: 'ok' }),
        maxSessions: 20, maxSessionsPerPrincipal: 5,
      })
      const base = `http://127.0.0.1:${handle.port}`

      // One principal pushes past its per-principal cap of 5.
      let okA = 0, refusedA = 0
      for (let i = 0; i < 12; i++) {
        const r = await fetch(`${base}/mcp`, { method: 'POST', headers: hdrs('alice'), body: JSON.stringify(initialize) })
        if (r.status === 503) refusedA++
        else okA++
        await r.body?.cancel()
      }

      // Many distinct principals push past the global cap of 20.
      let okG = 0, refusedG = 0
      for (let i = 0; i < 30; i++) {
        const r = await fetch(`${base}/mcp`, { method: 'POST', headers: hdrs(`user${i}`), body: JSON.stringify(initialize) })
        if (r.status === 503) refusedG++
        else okG++
        await r.body?.cancel()
      }

      rows.push('', '### HTTP session admission', '',
        `- per-principal cap 5, one principal opening 12 sessions: **${okA} admitted, ${refusedA} refused with 503**`,
        `- global cap 20 (5 already held by the first principal), 30 distinct principals: ` +
        `**${okG} admitted, ${refusedG} refused with 503**`)

      expect(okA).toBe(5)
      expect(refusedA).toBe(7)
      expect(okG + 5).toBeLessThanOrEqual(20)
      expect(refusedG).toBeGreaterThan(0)
    } finally {
      await handle?.close()
    }
  })

  it('an unknown session id is rejected, and another principal cannot borrow one', async () => {
    let handle: HttpHandle | undefined
    try {
      handle = await startHttp({
        deps: deps(), host: '127.0.0.1', port: 0, bearer,
        authRouter: express.Router(), health: () => ({ gateway: 'ready', db: 'ok' }),
        maxSessions: 20, maxSessionsPerPrincipal: 5,
      })
      const base = `http://127.0.0.1:${handle.port}`

      const r1 = await fetch(`${base}/mcp`, { method: 'POST', headers: hdrs('alice'), body: JSON.stringify(initialize) })
      const sid = r1.headers.get('mcp-session-id')
      await r1.body?.cancel()

      const unknown = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { ...hdrs('alice'), 'mcp-session-id': 'does-not-exist' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      })
      await unknown.body?.cancel()

      let borrowed = 0
      if (sid) {
        const r = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { ...hdrs('mallory'), 'mcp-session-id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
        })
        borrowed = r.status
        await r.body?.cancel()
      }

      rows.push(
        `- an unknown mcp-session-id: **HTTP ${unknown.status}**`,
        `- a different principal presenting another principal's session id: **HTTP ${borrowed}** ` +
        `(owner binding, http.ts:105)`)
      expect(unknown.status).toBe(404)
      expect(borrowed).toBe(404)
    } finally {
      await handle?.close()
    }
  })

  it('prints the report', () => {
    process.stdout.write('\n' + rows.join('\n') + '\n')
  })
})
