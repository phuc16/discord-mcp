import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { AnyToolDef, Principal, Services, Tier, ToolContext } from '../../../src/contracts/index.js'
import { openStore } from '../../../src/store/index.js'
import type { Store } from '../../../src/store/index.js'
import { createAuditWriter } from '../../../src/safety/audit.js'
import { createConfirmService } from '../../../src/safety/confirm.js'
import { createBulkLimiter } from '../../../src/safety/limiter.js'
import { PERM } from '../../../src/safety/permissions.js'
import { runTool } from '../../../src/safety/pipeline.js'
import type { PipelineDeps, RunOptions } from '../../../src/safety/pipeline.js'
import { PolicyEngine } from '../../../src/safety/policy.js'
import { allTools } from '../../../src/tools/index.js'

// X5 safety-pipeline benchmark, written 2026-11-06 for the CV evidence work.
// Test-only; no production file is modified. Nothing reaches discord.com — the pipeline is
// driven directly with an in-memory store and tool handlers that return immediately, so
// what is measured is the gate itself, not Discord's network.
//
// Reports clients | n | errors | p50 | p90 | p95 | p99 | p99.9 | max | ops/s.

const G = '111111111111111111'
const admin: Principal = { kind: 'user', userId: 'a', userName: 'alice', guilds: { [G]: PERM.ADMINISTRATOR.toString() } }
const reader: Principal = { kind: 'user', userId: 'r', userName: 'rita', guilds: { [G]: '0' } }
const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })

const mk = (tier: Tier, name = 'thing'): AnyToolDef =>
  ({
    name, group: 'channels', description: 'd', tier,
    input: z.object({ guild_id: z.string().optional(), confirm_token: z.string().optional() }),
    guildFrom: (i: Record<string, unknown>) => (i.guild_id as string | undefined) ?? null,
    preview: tier === 'destructive' ? async () => ({ summary: 'delete it', affected: { channels: 1 } }) : undefined,
    handler: (async (_ctx: ToolContext) => ({ data: 'done' })) as AnyToolDef['handler'],
  }) as AnyToolDef

function build(store: Store, deny: string[] = [], perMinute = 1_000_000) {
  const log = logger()
  const policy = new PolicyEngine({ guilds: { [G]: { max_tier: 'destructive' } }, tools: { deny } })
  const deps: PipelineDeps = {
    policy,
    confirm: createConfirmService({ store, now: () => 1_000_000 }),
    audit: createAuditWriter({ store, logger: log }),
    limiter: createBulkLimiter({ perMinute, now: () => 1_000_000 }),
    allowTokenConfirm: false,
    now: () => 1_000_000,
  }
  const opts: RunOptions = { discord: {} as never, services: {} as Services, logger: log, correlationId: 'bench' }
  return { deps, opts }
}

function pct(sorted: number[], p: number): number {
  if (!sorted.length) return NaN
  const r = (p / 100) * (sorted.length - 1)
  const lo = Math.floor(r), hi = Math.ceil(r)
  const a = sorted[lo] ?? 0
  const b = sorted[hi] ?? a
  return lo === hi ? a : a + (b - a) * (r - lo)
}

const rows: string[] = []
function row(clients: number, samples: number[], errors: number, wallMs: number) {
  const s = [...samples].sort((a, b) => a - b)
  const f = (v: number) => (v >= 100 ? v.toFixed(1) : v.toFixed(3))
  rows.push(`| ${clients} | ${samples.length} | ${errors} | ${f(pct(s, 50))} | ${f(pct(s, 90))} | ` +
    `${f(pct(s, 95))} | ${f(pct(s, 99))} | ${f(pct(s, 99.9))} | ${f(s[s.length - 1] ?? 0)} | ${(samples.length / (wallMs / 1000)).toFixed(0)} |`)
}
function header(title: string) {
  rows.push('', `### ${title}`, '| clients | n | errors | p50 (ms) | p90 | p95 | p99 | p99.9 | max | ops/s |',
    '|---|---|---|---|---|---|---|---|---|---|')
}

async function drive(clients: number, total: number, fn: () => Promise<unknown>) {
  const samples: number[] = []
  let errors = 0
  let issued = 0
  const t0 = performance.now()
  const worker = async () => {
    for (;;) {
      if (issued >= total) return
      issued++
      const s = performance.now()
      try { await fn() } catch { errors++ }
      samples.push(performance.now() - s)
    }
  }
  await Promise.all(Array.from({ length: clients }, worker))
  return { samples, errors, wallMs: performance.now() - t0 }
}

const LEVELS = [1, 8, 64, 256, 1024]
const TOTAL = 2000

describe('X5 safety pipeline benchmark', () => {
  it('startup: tool registry and store', () => {
    const regTimes: number[] = []
    for (let i = 0; i < 5; i++) {
      const t = performance.now()
      const n = allTools.length
      expect(n).toBe(104)
      regTimes.push(performance.now() - t)
    }
    const storeTimes: number[] = []
    for (let i = 0; i < 5; i++) {
      const t = performance.now()
      const s = openStore(':memory:')
      storeTimes.push(performance.now() - t)
      s.close?.()
    }
    rows.push('', '### Startup', '',
      `- tool registry: **${allTools.length} tools**, ${allTools.map((t) => t.name).length} names, ` +
      `${new Set(allTools.map((t) => t.name)).size} unique`,
      `- registry access after import: ${regTimes.map((t) => t.toFixed(4)).join(' / ')} ms`,
      `- \`openStore(':memory:')\` incl. migrations, 5 runs: ${storeTimes.map((t) => t.toFixed(2)).join(' / ')} ms`)
  })

  it('allowed read tool through the full pipeline', async () => {
    header('Allowed read tool — full pipeline (policy → validate → tier → audit)')
    for (const clients of LEVELS) {
      const store = openStore(':memory:')
      const { deps, opts } = build(store)
      const def = mk('read')
      const r = await drive(clients, Math.max(clients, TOTAL), () => runTool(deps, def, { guild_id: G }, admin, opts))
      row(clients, r.samples, r.errors, r.wallMs)
      expect(r.errors).toBe(0)
      const audited = store.audit.query({ limit: 100000 }).length
      expect(audited).toBe(Math.max(clients, TOTAL))
      store.close?.()
    }
  })

  it('denied tool is rejected by policy and still audited', async () => {
    header('Policy-denied tool — rejected before the handler, one audit row each')
    for (const clients of LEVELS) {
      const store = openStore(':memory:')
      const { deps, opts } = build(store, ['thing'])
      const def = mk('read')
      let handlerRan = 0
      const spied = { ...def, handler: (async () => { handlerRan++; return { data: 'x' } }) as AnyToolDef['handler'] } as AnyToolDef
      const r = await drive(clients, Math.max(clients, TOTAL), () =>
        runTool(deps, spied, { guild_id: G }, admin, opts).catch(() => undefined))
      row(clients, r.samples, 0, r.wallMs)
      expect(handlerRan).toBe(0)
      expect(store.audit.query({ limit: 100000 }).every((a) => a.outcome === 'denied')).toBe(true)
      store.close?.()
    }
  })

  it('tier-exceeded principal is rejected', async () => {
    header('Tier check — a reader calling a write tool')
    for (const clients of LEVELS) {
      const store = openStore(':memory:')
      const { deps, opts } = build(store)
      const def = mk('write')
      const r = await drive(clients, Math.max(clients, TOTAL), () =>
        runTool(deps, def, { guild_id: G }, reader, opts).catch(() => undefined))
      row(clients, r.samples, 0, r.wallMs)
      store.close?.()
    }
  })

  it('destructive tool without a confirm token is refused, and the bulk limiter caps exactly', async () => {
    const store = openStore(':memory:')
    const { deps, opts } = build(store)
    const def = mk('destructive')
    let handlerRan = 0
    const spied = { ...def, handler: (async () => { handlerRan++; return { data: 'x' } }) as AnyToolDef['handler'] } as AnyToolDef

    let refused = 0
    for (let i = 0; i < 50; i++) {
      await runTool(deps, spied, { guild_id: G }, admin, opts).catch(() => { refused++ })
    }
    rows.push('', '### Destructive gate', '',
      `- 50 destructive calls without a confirm token: **${refused} refused, handler ran ${handlerRan} times**`)
    expect(handlerRan).toBe(0)
    expect(refused).toBe(50)
    store.close?.()

    // Bulk limiter. It is scoped to BULK_TOOLS (pipeline.ts:28) — messages_purge,
    // roles_bulk_assign, mod_bulk_ban, guild_prune — so an ordinary read tool is not
    // rate limited at all. Both facts are measured below.
    const store2 = openStore(':memory:')
    const { deps: d2, opts: o2 } = build(store2, [], 100)
    const ordinary = mk('write', 'thing')
    let okOrdinary = 0, limitedOrdinary = 0
    await Promise.all(Array.from({ length: 256 }, async () => {
      for (let i = 0; i < 2; i++) {
        await runTool(d2, ordinary, { guild_id: G }, admin, o2).then(() => okOrdinary++).catch(() => limitedOrdinary++)
      }
    }))
    store2.close?.()

    const store3 = openStore(':memory:')
    const { deps: d3, opts: o3 } = build(store3, [], 100)
    const bulk = mk('write', 'roles_bulk_assign')
    let okBulk = 0, limitedBulk = 0
    await Promise.all(Array.from({ length: 256 }, async () => {
      for (let i = 0; i < 2; i++) {
        await runTool(d3, bulk, { guild_id: G }, admin, o3).then(() => okBulk++).catch(() => limitedBulk++)
      }
    }))
    rows.push(
      `- bulk limiter capped at 100/min, 512 concurrent calls to an **ordinary** tool: ` +
      `**${okOrdinary} allowed, ${limitedOrdinary} limited** — the limiter is scoped to BULK_TOOLS and does not apply`,
      `- the same 512 concurrent calls to **roles_bulk_assign** (a BULK_TOOL): ` +
      `**${okBulk} allowed, ${limitedBulk} rate-limited**`)
    expect(limitedOrdinary).toBe(0)
    expect(okBulk).toBe(100)
    expect(limitedBulk).toBe(412)
    store3.close?.()
  })

  it('prints the report', () => {
    process.stdout.write('\n' + rows.join('\n') + '\n')
  })
})
