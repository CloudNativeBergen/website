/**
 * @vitest-environment node
 *
 * konf-cfp's signed call to the site (#2302): real signatures, checked with the
 * site's own verifier; only `fetch` and `cloudflare:workers` are faked. When it
 * is made is tested in mine.test.ts.
 */
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exportJWK, exportSPKI, generateKeyPair } from 'jose'
import {
  CFP_CALLER,
  TENANT_DIRECTORY_CALLER,
  verifyServiceAssertion,
} from '../../../src/lib/provisioning/service'
import { siteEffects } from './data/site-effects'

// vitest.config.ts stubs `jose`; load the real one so signatures are checked.
vi.mock('jose', async () => {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const require = createRequire(import.meta.url)
  return import(pathToFileURL(require.resolve('jose')).href)
})

const pending = vi.hoisted(() => [] as Promise<unknown>[])
vi.mock('cloudflare:workers', () => ({
  waitUntil: (p: Promise<unknown>) => pending.push(p),
}))

const pair = await generateKeyPair('EdDSA', { extractable: true })
const jwk = await exportJWK(pair.privateKey)
const KEY = JSON.stringify({ ...jwk, kid: 'cfp-1' })
const PUBLIC_KEYS = JSON.stringify({
  'cfp-1': await exportSPKI(pair.publicKey),
})
const SITE = 'https://auth.konf.app'

const site = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>()
const token = (call: number) =>
  new Headers(site.mock.calls[call][1].headers).get('x-konf-service')
const answer = (status: number) => async () => new Response('Kari', { status })
const logged = vi.spyOn(console, 'error')
const lines = () => logged.mock.calls.map((c) => JSON.parse(String(c[0])))
const FAILED = {
  event: 'site_effects.failed',
  effect: 'withdrawn',
  proposalId: 't1',
}

/** One withdrawal by speaker `sp1`, until every waitUntil promise is done. */
async function run(env: Parameters<typeof siteEffects>[0]) {
  siteEffects(env)({
    event: 'withdrawn',
    proposalId: 't1',
    actorSpeakerId: 'sp1',
  })
  await vi.waitFor(() => expect(pending).toHaveLength(1))
  await Promise.all(pending)
}
const live = { SITE_URL: SITE, SITE_EFFECTS_SIGNING_KEY: KEY }

beforeEach(() => {
  pending.length = 0
  site.mockReset().mockImplementation(answer(200))
  logged.mockReset().mockImplementation(() => {})
  vi.stubGlobal('fetch', site)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('the call', () => {
  it("is accepted by the site's verifier, for the acting speaker", async () => {
    await run(live)
    expect(site).toHaveBeenCalledTimes(1)
    const [url, init] = site.mock.calls[0]
    expect(String(url)).toBe(`${SITE}/api/cfp/service/proposal-effects`)
    expect(init.method).toBe('POST')
    const body = init.body as string
    expect(JSON.parse(body)).toEqual({ proposalId: 't1', event: 'withdrawn' })
    const verify = (caller: typeof CFP_CALLER, over = body) =>
      verifyServiceAssertion(token(0), PUBLIC_KEYS, over, caller)
    expect(await verify(CFP_CALLER)).toBe('sp1')
    expect(await verify(TENANT_DIRECTORY_CALLER)).toBeNull()
    expect(await verify(CFP_CALLER, `${body} `)).toBeNull()
    expect(logged).not.toHaveBeenCalled()
  })

  it('does not follow a redirect, and does not repeat the call', async () => {
    site.mockImplementation(async (_, init) =>
      init.redirect === 'manual'
        ? new Response(null, {
            status: 307,
            headers: { location: 'https://evil.test' },
          })
        : new Response(null, { status: 200 }),
    )
    await run(live)
    expect(site).toHaveBeenCalledTimes(1)
    expect(lines()).toEqual([{ ...FAILED, reason: 'refused', status: 307 }])
  })
})

describe('one retry', () => {
  it('repeats a 5xx once, with a new signature', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.now()
    site.mockImplementationOnce(async () => {
      vi.setSystemTime(start + 9_000)
      return new Response(null, { status: 500 })
    })
    await run(live)
    expect(site).toHaveBeenCalledTimes(2)
    expect(token(1)).not.toBe(token(0))
    expect(
      await verifyServiceAssertion(
        token(1),
        PUBLIC_KEYS,
        site.mock.calls[1][1].body as string,
        CFP_CALLER,
      ),
    ).toBe('sp1')
    expect(logged).not.toHaveBeenCalled()
  })

  it('gives up after the second 5xx, with one log line', async () => {
    site.mockImplementation(answer(503))
    await run(live)
    expect(site).toHaveBeenCalledTimes(2)
    expect(lines()).toEqual([{ ...FAILED, reason: 'refused', status: 503 }])
  })

  it('repeats a network error once, and logs nothing of the error', async () => {
    site.mockRejectedValue(new Error('kari@example.no'))
    await run(live)
    expect(site).toHaveBeenCalledTimes(2)
    expect(lines()).toEqual([{ ...FAILED, reason: 'no_answer' }])
  })

  it('stops each attempt after 10 seconds', async () => {
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => AbortSignal.abort())
    try {
      site.mockImplementation(async (_, init) => {
        init.signal?.throwIfAborted()
        return new Response(null, { status: 200 })
      })
      await run(live)
      expect(timeout.mock.calls).toEqual([[10_000], [10_000]])
      expect(lines()).toEqual([{ ...FAILED, reason: 'no_answer' }])
    } finally {
      timeout.mockRestore()
    }
  })

  it.each([400, 401, 404])('never repeats a %i', async (status) => {
    site.mockImplementation(answer(status))
    await run(live)
    expect(site).toHaveBeenCalledTimes(1)
    expect(lines()).toEqual([{ ...FAILED, reason: 'refused', status }])
  })
})

describe('configuration', () => {
  it.each([
    ['no SITE_URL', { ...live, SITE_URL: undefined }],
    ['another host', { ...live, SITE_URL: 'https://konf.app' }],
    ['a lookalike host', { ...live, SITE_URL: `${SITE}.evil.test` }],
    ['http', { ...live, SITE_URL: 'http://auth.konf.app' }],
    ['a SITE_URL that is no URL', { ...live, SITE_URL: 'auth.konf.app' }],
    ['no key', { ...live, SITE_EFFECTS_SIGNING_KEY: undefined }],
    ['a key that is not JSON', { ...live, SITE_EFFECTS_SIGNING_KEY: 's3cret' }],
    [
      'a key without a kid',
      { ...live, SITE_EFFECTS_SIGNING_KEY: JSON.stringify(jwk) },
    ],
    [
      'a public key',
      {
        ...live,
        SITE_EFFECTS_SIGNING_KEY: JSON.stringify({
          ...jwk,
          d: undefined,
          kid: 'cfp-1',
        }),
      },
    ],
  ])('makes no call and logs one line with %s', async (_, env) => {
    await run(env)
    expect(site).not.toHaveBeenCalled()
    expect(lines()).toEqual([{ ...FAILED, reason: 'not_configured' }])
  })

  it('only production has a SITE_URL', () => {
    const cfg = readFileSync(
      new URL('../wrangler.jsonc', import.meta.url),
      'utf8',
    )
    expect(cfg.match(/"SITE_URL": "[^"]*"/g)).toEqual([`"SITE_URL": "${SITE}"`])
    expect(cfg.indexOf('"SITE_URL"')).toBeGreaterThan(
      cfg.indexOf('"production": {'),
    )
  })
})
