/**
 * @vitest-environment node
 *
 * What `pnpm erase-sponsor-contact --commit` prints and exits with. The core
 * has its own tests and is mocked here.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const erase = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sponsor-crm/contact-erasure', () => ({
  eraseSponsorContactSendRecords: erase,
}))

const argv = process.argv

beforeEach(() => {
  vi.resetModules()
  process.argv = ['node', 'cli', '--email', 'a@x.test', '--actor', 't']
  process.argv.push('--commit')
})
afterEach(() => {
  process.argv = argv
  vi.restoreAllMocks()
})

async function run(result: object) {
  erase.mockResolvedValue({
    emails: ['a@x.test'],
    matched: 1,
    patches: [],
    refusals: [],
    revocations: [],
    audienceFailures: [],
    committed: true,
    residual: 0,
    err: null,
    ...result,
  })
  const out: string[] = []
  vi.spyOn(console, 'log').mockImplementation((line) => void out.push(line))
  vi.spyOn(console, 'error').mockImplementation((line) => void out.push(line))
  const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never)
  await import('../../scripts/erase-sponsor-contact')
  await vi.waitFor(() => expect(exit).toHaveBeenCalled())
  return { code: exit.mock.calls[0][0], out: out.join('\n') }
}

it('exits 0 when the records and the lists are done', async () => {
  const { code, out } = await run({})
  expect(code).toBe(0)
  expect(out).toContain('Verification: CLEAN')
  expect(out).not.toContain('NOT REMOVED')
})

it('exits 1 and names the list when a removal failed', async () => {
  const { code, out } = await run({ audienceFailures: ['conf-a: down'] })
  expect(code).toBe(1)
  expect(out).toContain('NOT REMOVED')
  expect(out).toContain('conf-a: down')
})

it('exits 1 when data is left', async () => {
  expect((await run({ residual: 2 })).code).toBe(1)
})

it.each([
  [{ committed: false, outcomeUnknown: true }, 'OUTCOME UNKNOWN'],
  [{ committed: true, outcomeUnknown: false }, 'ERASED, NOT VERIFIED'],
  [{ committed: false, outcomeUnknown: false }, 'FAILED'],
])('says what an error left behind: %o', async (state, wording) => {
  const { code, out } = await run({
    ...state,
    err: new Error('late'),
    audienceFailures: ['conf-a: down'],
  })
  expect(code).toBe(1)
  expect(out).toContain(`\n${wording}`)
  expect(out).toContain('conf-a: down')
})
