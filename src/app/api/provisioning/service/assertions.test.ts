/**
 * @vitest-environment node
 *
 * Which assertions the provisioning routes refuse: those of `konf-cfp`, which
 * signs for another site route, and those not signed with EdDSA.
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
vi.mock('@/lib/conference/platformEditionHosts', () => ({}))
vi.mock('@/lib/onboarding/provision', () => ({}))
vi.mock('@/lib/provisioning/rateLimit', () => ({}))
vi.mock('@/lib/sanity/client', () => ({}))
vi.mock('@/server/routers/conference', () => ({}))

const { SignJWT, UnsecuredJWT, exportSPKI, generateKeyPair } =
  await import('jose')
const { bodyHash } = await import('@/lib/provisioning/service')
const routes = {
  alias: (await import('./alias/route')).POST,
  conferences: (await import('./conferences/route')).POST,
  organizations: (await import('./organizations/route')).POST,
}

const TENANT_DIRECTORY = {
  kid: 'td1',
  iss: 'konf-tenant-directory',
  aud: 'konf-site-provisioning',
}
const CFP = { kid: 'cfp1', iss: 'konf-cfp', aud: 'konf-site-effects' }
/** Signed and verified, it gets 400 from every route. */
const BODY = '{}'

let tenantDirectoryKey: CryptoKey
let tenantDirectoryPem: string
let cfpKey: CryptoKey
let cfpPem: string

beforeAll(async () => {
  const td = await generateKeyPair('EdDSA')
  const cfp = await generateKeyPair('EdDSA')
  tenantDirectoryKey = td.privateKey
  tenantDirectoryPem = await exportSPKI(td.publicKey)
  cfpKey = cfp.privateKey
  cfpPem = await exportSPKI(cfp.publicKey)
})
beforeEach(() => {
  vi.stubEnv(
    'TENANT_DIRECTORY_PUBLIC_KEYS',
    JSON.stringify({ td1: tenantDirectoryPem }),
  )
  vi.stubEnv('CFP_PUBLIC_KEYS', JSON.stringify({ cfp1: cfpPem }))
  return () => vi.unstubAllEnvs()
})

const claims = (caller: typeof CFP) => {
  const iat = Math.floor(Date.now() / 1000)
  return {
    iss: caller.iss,
    aud: caller.aud,
    sub: 'u_1',
    iat,
    exp: iat + 60,
    bh: bodyHash(BODY),
  }
}
const sign = (caller: typeof CFP, key: CryptoKey | Uint8Array, alg = 'EdDSA') =>
  new SignJWT(claims(caller))
    .setProtectedHeader({ alg, kid: caller.kid })
    .sign(key)

describe.each(Object.entries(routes))(
  'POST /api/provisioning/service/%s',
  (name, POST) => {
    const send = async (assertion: string) =>
      (
        await POST(
          new NextRequest(
            `https://site.test/api/provisioning/service/${name}`,
            {
              method: 'POST',
              headers: { 'x-konf-service': assertion },
              body: BODY,
            },
          ),
        )
      ).status

    it("lets tenant-directory's own EdDSA assertion through to the body check", async () => {
      expect(await send(await sign(TENANT_DIRECTORY, tenantDirectoryKey))).toBe(
        400,
      )
    })

    it.each<[string, () => Promise<string>]>([
      ['a konf-cfp assertion', () => sign(CFP, cfpKey)],
      [
        "tenant-directory's claims under the konf-cfp key",
        () => sign({ ...TENANT_DIRECTORY, kid: 'cfp1' }, cfpKey),
      ],
      [
        "konf-cfp's claims under the tenant-directory key",
        () => sign({ ...CFP, kid: 'td1' }, tenantDirectoryKey),
      ],
    ])('refuses %s', async (_, assertion) => {
      expect(await send(await assertion())).toBe(401)
    })

    it.each<[string, () => string | Promise<string>]>([
      // The same key and signature under jose's other name for the algorithm.
      ['Ed25519', () => sign(TENANT_DIRECTORY, tenantDirectoryKey, 'Ed25519')],
      [
        'HS256 with the public key as the secret',
        () =>
          sign(
            TENANT_DIRECTORY,
            new TextEncoder().encode(tenantDirectoryPem),
            'HS256',
          ),
      ],
      ['none', () => new UnsecuredJWT(claims(TENANT_DIRECTORY)).encode()],
    ])('refuses alg %s', async (_, assertion) => {
      expect(await send(await assertion())).toBe(401)
    })
  },
)
