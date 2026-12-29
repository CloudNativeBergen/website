/**
 * @vitest-environment node
 *
 * #2119: only a tenant-directory assertion over the exact body moves an org's
 * short address.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// vitest.config.ts stubs `jose`; load the real one so signatures are checked.
vi.mock('jose', async () => {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const require = createRequire(import.meta.url)
  return import(pathToFileURL(require.resolve('jose')).href)
})
vi.mock('next/cache', () => ({ unstable_noStore: () => {} }))
const takeAliasHost = vi.fn()
const refreshEditionHosts = vi.fn()
vi.mock('@/lib/conference/platformEditionHosts', () => ({
  takeAliasHost: (...a: unknown[]) => takeAliasHost(...a),
  refreshEditionHosts: (...a: unknown[]) => refreshEditionHosts(...a),
}))

const { SignJWT, exportSPKI, generateKeyPair } = await import('jose')
const { POST } = await import('./route')
const { bodyHash } = await import('@/lib/provisioning/service')

const body = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    orgId: 'organization.nova',
    conferenceId: 'conf_2028',
    host: 'nova.konf.run',
    incumbentId: 'conf_2027',
    ...over,
  })
let key: CryptoKey

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA')
  key = pair.privateKey
  process.env.TENANT_DIRECTORY_PUBLIC_KEYS = JSON.stringify({
    td1: await exportSPKI(pair.publicKey),
  })
})
beforeEach(() => {
  takeAliasHost.mockReset().mockResolvedValue({ ok: true, moved: true })
  refreshEditionHosts.mockReset().mockResolvedValue(true)
})

const post = async (raw = body(), signed = raw) => {
  const now = Math.floor(Date.now() / 1000)
  const assertion = await new SignJWT({ bh: bodyHash(signed) })
    .setProtectedHeader({ alg: 'EdDSA', kid: 'td1' })
    .setIssuer('konf-tenant-directory')
    .setAudience('konf-site-provisioning')
    .setSubject('u_1')
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(key)
  return POST(
    new NextRequest('https://site.test/api/provisioning/service/alias', {
      method: 'POST',
      headers: { 'x-konf-service': assertion },
      body: raw,
    }),
  )
}

describe('POST /api/provisioning/service/alias', () => {
  it.each([true, false])('answers moved: %s', async (moved) => {
    takeAliasHost.mockResolvedValue({ ok: true, moved })
    const res = await post()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ moved })
    expect(takeAliasHost).toHaveBeenCalledWith({
      organizationId: 'organization.nova',
      conferenceId: 'conf_2028',
      host: 'nova.konf.run',
      incumbentId: 'conf_2027',
    })
  })

  it('refuses an assertion made for another body', async () => {
    const res = await post(body({ conferenceId: 'conf_other' }), body())
    expect(res.status).toBe(401)
    expect(takeAliasHost).not.toHaveBeenCalled()
  })

  it('refuses a host that could break out of the unset path', async () => {
    const res = await post(body({ host: 'a"] || true || ["' }))
    expect(res.status).toBe(400)
    expect(takeAliasHost).not.toHaveBeenCalled()
  })

  it.each([
    'not_an_edition',
    'domain_claimed',
    'platform_host_unavailable',
    'last_address',
  ])('answers 409 %s', async (code) => {
    takeAliasHost.mockResolvedValue({ ok: false, code })
    const res = await post()
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe(code)
  })

  it('a failed write is 500, never a refusal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    takeAliasHost.mockRejectedValue(new Error('revision mismatch'))
    expect((await post()).status).toBe(500)
  })

  describe('without an address to move (#2308)', () => {
    const only = { orgId: 'organization.nova', conferenceId: 'conf_2028' }

    it("refreshes the edition's hosts and moves nothing", async () => {
      const res = await post(JSON.stringify(only))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ moved: false })
      expect(refreshEditionHosts).toHaveBeenCalledWith({
        organizationId: 'organization.nova',
        conferenceId: 'conf_2028',
      })
      expect(takeAliasHost).not.toHaveBeenCalled()
    })

    it('answers 409 when the organization has no such edition', async () => {
      refreshEditionHosts.mockResolvedValue(false)
      const res = await post(JSON.stringify(only))
      expect(res.status).toBe(409)
      expect((await res.json()).code).toBe('not_an_edition')
    })

    it('needs an assertion over the exact body too', async () => {
      expect((await post(JSON.stringify(only), body())).status).toBe(401)
      expect(refreshEditionHosts).not.toHaveBeenCalled()
    })

    it.each([{ host: 'nova.konf.run' }, { incumbentId: 'conf_2027' }])(
      'refuses half a move: %o',
      async (half) => {
        const res = await post(JSON.stringify({ ...only, ...half }))
        expect(res.status).toBe(400)
        expect(refreshEditionHosts).not.toHaveBeenCalled()
        expect(takeAliasHost).not.toHaveBeenCalled()
      },
    )
  })
})
