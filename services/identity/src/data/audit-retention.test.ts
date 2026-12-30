// Audit log retention on the hourly member sync, against a real D1 (Miniflare).
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { createData, type DataEnv } from '.'
import { PURGE_BATCH } from './audit-retention'
import { syncMembers } from './member-sync'

vi.mock('./member-sync', () => ({ syncMembers: vi.fn() }))

const NOW = Date.parse('2028-12-30T12:00:00.000Z')
const CUTOFF = Date.parse('2026-12-30T12:00:00.000Z')

let mf: Miniflare
let d1: D1Database
const logs: Record<string, unknown>[] = []

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {}',
      compatibilityDate: '2026-08-01',
      d1Databases: ['DB'],
    }),
  )
  d1 = (await mf.getD1Database('DB')) as unknown as D1Database
  const dir = join(import.meta.dirname, '../../migrations')
  const sql = readdirSync(dir)
    .sort()
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join(';\n')
  for (const s of sql
    .split(/;\s*\n/)
    .map((s) => s.replace(/^--.*$/gm, '').trim()))
    if (s) await d1.prepare(s).run()
})
afterAll(() => mf.dispose())

beforeEach(async () => {
  await d1.prepare('DELETE FROM audit_event').run()
  vi.mocked(syncMembers).mockReset().mockResolvedValue(undefined)
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
  logs.length = 0
  for (const level of ['log', 'error'] as const)
    vi.spyOn(console, level).mockImplementation((s: string) => {
      logs.push({ level, ...JSON.parse(s) })
    })
})
afterEach(() => vi.restoreAllMocks())

const add = (action: string, at: number | string) =>
  d1
    .prepare("INSERT INTO audit_event (at, action, userId) VALUES (?, ?, 'u')")
    .bind(at, action)
    .run()
const left = async () =>
  (
    await d1
      .prepare('SELECT action FROM audit_event ORDER BY id')
      .all<{ action: string }>()
  ).results.map((r) => r.action)
const hourlyRun = (DB = d1) => createData({ DB } as DataEnv).syncMembers()

describe('audit log retention (#2330)', () => {
  it('deletes rows older than two years and keeps one exactly two years old', async () => {
    await add('older', CUTOFF - 1)
    await add('exact', CUTOFF)
    await add('newer', CUTOFF + 1)
    await hourlyRun()
    expect(await left()).toEqual(['exact', 'newer'])
    expect(logs).toEqual([{ level: 'log', event: 'audit.purged', count: 1 }])
  })

  it('deletes nothing early on 29 February', async () => {
    vi.mocked(Date.now).mockReturnValue(Date.parse('2028-02-29T12:00:00Z'))
    await add('28 February', Date.parse('2026-02-28T11:59:59Z'))
    await add('1 March', Date.parse('2026-03-01T09:00:00Z'))
    await hourlyRun()
    expect(await left()).toEqual(['1 March'])
  })

  it('keeps a row stamped by the column default, and logs nothing', async () => {
    vi.mocked(Date.now).mockRestore()
    await d1
      .prepare("INSERT INTO audit_event (action, userId) VALUES ('today', 'u')")
      .run()
    await hourlyRun()
    expect(await left()).toEqual(['today'])
    expect(logs).toEqual([])
  })

  it('deletes a row stamped by the column default after two years', async () => {
    await d1
      .prepare("INSERT INTO audit_event (action, userId) VALUES ('today', 'u')")
      .run()
    const later = new Date()
    later.setUTCFullYear(later.getUTCFullYear() + 2)
    later.setUTCDate(later.getUTCDate() + 2)
    vi.mocked(Date.now).mockReturnValue(later.getTime())
    await hourlyRun()
    expect(await left()).toEqual([])
  })

  it('has deleted the rows by the time the sync resolves', async () => {
    await add('older', CUTOFF - 1)
    const slow = {
      prepare: (sql: string) => ({
        bind: (...values: unknown[]) => ({
          run: async () => {
            await new Promise((resolve) => setTimeout(resolve, 50))
            return d1
              .prepare(sql)
              .bind(...values)
              .run()
          },
        }),
      }),
    } as unknown as D1Database
    await hourlyRun(slow)
    expect(await left()).toEqual([])
  })

  it.each([
    ['seconds', CUTOFF / 1000],
    ['text', '2020-01-01'],
    ['microseconds', CUTOFF * 1000],
  ])('is not blocked by a batch of %s at the lowest ids', async (_, at) => {
    await d1
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
        INSERT INTO audit_event (at, action, userId) SELECT ?2, 'unusable', 'u' FROM n`,
      )
      .bind(PURGE_BATCH, at)
      .run()
    await add('older', CUTOFF - 1)
    await hourlyRun()
    expect(await left()).toEqual(Array(PURGE_BATCH).fill('unusable'))
  })

  it('does not read the whole table when nothing has expired', async () => {
    await d1
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
        INSERT INTO audit_event (at, action, userId) SELECT ?2, 'new', 'u' FROM n`,
      )
      .bind(10 * PURGE_BATCH, NOW - 1)
      .run()
    let read = 0
    const counting = {
      prepare: (sql: string) => ({
        bind: (...values: unknown[]) => ({
          run: async () => {
            const result = await d1
              .prepare(sql)
              .bind(...values)
              .run()
            read += result.meta.rows_read
            return result
          },
        }),
      }),
    } as unknown as D1Database
    await hourlyRun(counting)
    expect(read).toBeGreaterThan(0)
    expect(read).toBeLessThanOrEqual(3 * PURGE_BATCH)
  })

  it('keeps rows whose timestamp is not epoch milliseconds', async () => {
    await add('seconds', CUTOFF / 1000 - 1)
    await add('zero', 0)
    await add('iso text', '2020-01-01T00:00:00Z')
    await add('older', CUTOFF - 1)
    await hourlyRun()
    expect(await left()).toEqual(['seconds', 'zero', 'iso text'])
  })

  it('deletes at most one batch a run, lowest id first, and finishes on the next', async () => {
    // Inserted newest first: the order is by id, not by age.
    await d1
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
        INSERT INTO audit_event (at, action, userId) SELECT ?2 - i, 'row-' || i, 'u' FROM n`,
      )
      .bind(PURGE_BATCH + 2, CUTOFF)
      .run()
    await hourlyRun()
    expect(await left()).toEqual([
      `row-${PURGE_BATCH + 1}`,
      `row-${PURGE_BATCH + 2}`,
    ])
    await hourlyRun()
    expect(await left()).toEqual([])
  })

  it('a failed deletion is logged and leaves the outcome of the sync alone', async () => {
    vi.mocked(syncMembers).mockResolvedValue('synced' as never)
    const failing = new Proxy(d1, {
      get: (t, p) =>
        p === 'prepare'
          ? () => {
              throw new TypeError('ann@example.org')
            }
          : Reflect.get(t, p),
    })
    await expect(hourlyRun(failing)).resolves.toBe('synced')
    // The error name only: a message may hold personal data.
    expect(logs).toEqual([
      { level: 'error', event: 'audit.purge_failed', error: 'TypeError' },
    ])
  })

  it('still runs when the sync fails, and passes the failure of the sync on', async () => {
    const error = new Error('sync')
    vi.mocked(syncMembers).mockRejectedValue(error)
    await add('older', CUTOFF - 1)
    await expect(hourlyRun()).rejects.toBe(error)
    expect(await left()).toEqual([])
  })
})
