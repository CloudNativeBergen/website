/** @vitest-environment node */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { siteAssertion } from '../../packages/tenancy/src/site'
import {
  CFP_CALLER,
  verifyServiceAssertion,
} from '../../src/lib/provisioning/service'

// vitest.config.ts stubs `jose`; load the real one so signatures are checked.
vi.mock('jose', async () => {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const require = createRequire(import.meta.url)
  return import(pathToFileURL(require.resolve('jose')).href)
})

const ROOT = path.resolve(__dirname, '../..')
const SCRIPT = '../../scripts/cfp-effects-key'

describe('scripts/cfp-effects-key.ts', () => {
  const isTTY = process.stdout.isTTY
  afterEach(() => {
    process.stdout.isTTY = isTTY
    vi.restoreAllMocks()
  })

  it('makes a pair the signer and the site accept, the private half on stdout only', async () => {
    const run = spawnSync(
      'pnpm',
      ['--silent', 'tsx', 'scripts/cfp-effects-key.ts'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    )
    expect(run.status).toBe(0)
    const { d } = JSON.parse(run.stdout) as { d: string }
    expect(d).toBeTruthy()
    expect(run.stderr).not.toContain(d)
    const token = await siteAssertion(run.stdout, CFP_CALLER, 'sp1', '{}')
    expect(
      await verifyServiceAssertion(token, run.stderr, '{}', CFP_CALLER),
    ).toBe('sp1')
  }, 40_000)

  it('writes nothing to a terminal', async () => {
    process.stdout.isTTY = true
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit')
    })
    await import(SCRIPT).catch(() => {})
    const written = write.mock.calls.map((c) => String(c[0])).join('')
    vi.restoreAllMocks()
    expect(written.includes('"d"')).toBe(false)
    expect(process.stdout.isTTY).toBe(true)
  })
})
