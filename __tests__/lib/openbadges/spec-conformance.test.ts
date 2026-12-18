import { describe, it, expect, vi, afterEach } from 'vitest'
import { generateKeyPairSync, createPublicKey } from 'crypto'
import { SignJWT, importPKCS8 } from 'jose'
import { NextRequest } from 'next/server'
import {
  createCredential,
  validateCredential,
  signCredential,
  verifyCredential,
  signCredentialJWT,
  verifyCredentialJWT,
  bakeBadge,
  extractBadge,
  seedToMultikey,
  encodeMultibase,
  ConfigurationError,
  VerificationError,
} from '@/lib/openbadges'
import { generateBadgeSVG } from '@/lib/badge/svg'
import { generateBadgeCredential } from '@/lib/badge/generator'
import { validateBadge } from '@/lib/badge/validation'
import { createTestConfiguration } from '@/lib/badge/config'

const TEST_SEED =
  '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'

function makeCredential(overrides: Record<string, unknown> = {}) {
  return createCredential({
    credentialId: 'https://example.org/api/badge/badge-1',
    name: 'Speaker Badge',
    validFrom: '2026-06-01T10:00:00Z',
    issuer: {
      id: 'https://example.org/api/badge/issuer',
      name: 'Example Conf',
      url: 'https://example.org',
    },
    subject: {
      id: 'mailto:speaker@example.org',
      type: ['AchievementSubject'],
    },
    achievement: {
      id: 'https://example.org/api/badge/badge-1/achievement',
      name: 'Speaker',
      description: 'Spoke at Example Conf',
      image: {
        id: 'https://example.org/api/badge/badge-1/image',
        type: 'Image',
      },
      criteria: { narrative: 'Gave a talk' },
    },
    ...overrides,
  })
}

describe('OpenBadges 3.0 spec conformance guards', () => {
  describe('Phase 1: crypto & verification guards', () => {
    it('rejects mismatched RSA public/private keypair on JWT sign', async () => {
      const pairA = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })
      const pairB = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })

      await expect(
        signCredentialJWT(makeCredential(), {
          privateKey: pairA.privateKey,
          publicKey: pairB.publicKey,
          verificationMethod: 'https://example.org/api/badge/keys/key-1',
        }),
      ).rejects.toThrow(ConfigurationError)
    })

    it('rejects JWT whose iss/sub/jti/nbf disagree with credential fields', async () => {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })
      const key = await importPKCS8(privateKey, 'RS256')
      const cred = makeCredential()

      const badIssJwt = await new SignJWT({ ...cred })
        .setProtectedHeader({
          alg: 'RS256',
          typ: 'JWT',
          kid: 'https://example.org/api/badge/keys/key-1',
        })
        .setIssuer('https://evil.example/issuer')
        .setSubject('mailto:speaker@example.org')
        .setJti(cred.id)
        .setNotBefore(Math.floor(Date.parse(cred.validFrom) / 1000))
        .sign(key)

      await expect(verifyCredentialJWT(badIssJwt, publicKey)).rejects.toThrow(
        VerificationError,
      )

      const badNbfJwt = await new SignJWT({ ...cred })
        .setProtectedHeader({
          alg: 'RS256',
          typ: 'JWT',
          kid: 'https://example.org/api/badge/keys/key-1',
        })
        .setIssuer('https://example.org/api/badge/issuer')
        .setSubject('mailto:speaker@example.org')
        .setJti(cred.id)
        .setNotBefore(Math.floor(Date.parse(cred.validFrom) / 1000) - 60)
        .sign(key)

      await expect(verifyCredentialJWT(badNbfJwt, publicKey)).rejects.toThrow(
        VerificationError,
      )

      const badSubJwt = await new SignJWT({ ...cred })
        .setProtectedHeader({
          alg: 'RS256',
          typ: 'JWT',
          kid: 'https://example.org/api/badge/keys/key-1',
        })
        .setIssuer('https://example.org/api/badge/issuer')
        .setSubject('mailto:other@example.org')
        .setJti(cred.id)
        .setNotBefore(Math.floor(Date.parse(cred.validFrom) / 1000))
        .sign(key)

      await expect(verifyCredentialJWT(badSubJwt, publicKey)).rejects.toThrow(
        VerificationError,
      )

      const badJtiJwt = await new SignJWT({ ...cred })
        .setProtectedHeader({
          alg: 'RS256',
          typ: 'JWT',
          kid: 'https://example.org/api/badge/keys/key-1',
        })
        .setIssuer('https://example.org/api/badge/issuer')
        .setSubject('mailto:speaker@example.org')
        .setJti('https://example.org/api/badge/other-id')
        .setNotBefore(Math.floor(Date.parse(cred.validFrom) / 1000))
        .sign(key)

      await expect(verifyCredentialJWT(badJtiJwt, publicKey)).rejects.toThrow(
        VerificationError,
      )

      const credWithExpiry = makeCredential({
        validUntil: '2027-06-01T10:00:00Z',
      })
      const badExpJwt = await new SignJWT({ ...credWithExpiry })
        .setProtectedHeader({
          alg: 'RS256',
          typ: 'JWT',
          kid: 'https://example.org/api/badge/keys/key-1',
        })
        .setIssuer('https://example.org/api/badge/issuer')
        .setSubject('mailto:speaker@example.org')
        .setJti(credWithExpiry.id)
        .setNotBefore(Math.floor(Date.parse(credWithExpiry.validFrom) / 1000))
        .setExpirationTime(
          Math.floor(Date.parse('2027-06-01T10:00:00Z') / 1000) + 120,
        )
        .sign(key)

      await expect(verifyCredentialJWT(badExpJwt, publicKey)).rejects.toThrow(
        VerificationError,
      )
    })

    it('rejects JWT with mismatched expectedKid or embedded header jwk', async () => {
      const pairA = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })
      const pairB = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })
      const cred = makeCredential()
      const jwt = await signCredentialJWT(cred, {
        privateKey: pairA.privateKey,
        publicKey: pairA.publicKey,
        verificationMethod: 'https://example.org/api/badge/keys/key-1',
      })

      await expect(
        verifyCredentialJWT(jwt, pairA.publicKey, {
          expectedKid: 'https://example.org/api/badge/keys/other-key',
        }),
      ).rejects.toThrow(VerificationError)

      const keyA = await importPKCS8(pairA.privateKey, 'RS256')
      const wrongJwk = createPublicKey(pairB.publicKey).export({
        format: 'jwk',
      })
      const badJwkJwt = await new SignJWT({ ...cred })
        .setProtectedHeader({
          alg: 'RS256',
          typ: 'JWT',
          kid: 'https://example.org/api/badge/keys/key-1',
          jwk: wrongJwk,
        })
        .setIssuer('https://example.org/api/badge/issuer')
        .setSubject('mailto:speaker@example.org')
        .setJti(cred.id)
        .setNotBefore(Math.floor(Date.parse(cred.validFrom) / 1000))
        .sign(keyA)

      await expect(
        verifyCredentialJWT(badJwkJwt, pairA.publicKey),
      ).rejects.toThrow(VerificationError)
    })

    it('rejects non-base58btc proofValue, wrong-length signature, and untrusted issuer/VM in Data Integrity verify', async () => {
      const { publicKeyMultibase } = await seedToMultikey(TEST_SEED)
      const vm = 'https://example.org/api/badge/keys/key-ed25519'
      const signed = await signCredential(makeCredential(), {
        privateKey: TEST_SEED,
        verificationMethod: vm,
      })

      // Non-z proofValue
      const badProof = structuredClone(signed)
      badProof.proof[0].proofValue = 'u' + badProof.proof[0].proofValue.slice(1)
      const r1 = await verifyCredential(badProof, publicKeyMultibase)
      expect(r1.status).toBe('invalid')

      // Wrong-length signature (32 bytes instead of 64)
      const shortSig = structuredClone(signed)
      shortSig.proof[0].proofValue = encodeMultibase(new Uint8Array(32))
      const rShort = await verifyCredential(shortSig, publicKeyMultibase)
      expect(rShort.status).toBe('invalid')

      // Untrusted issuer
      const r2 = await verifyCredential(signed, publicKeyMultibase, {
        trustedIssuerId: 'https://other.example/api/badge/issuer',
        authorizedVerificationMethods: [vm],
      })
      expect(r2.status).toBe('invalid')

      // Unauthorized verification method
      const r3 = await verifyCredential(signed, publicKeyMultibase, {
        trustedIssuerId: 'https://example.org/api/badge/issuer',
        authorizedVerificationMethods: [
          'https://example.org/api/badge/keys/other-key',
        ],
      })
      expect(r3.status).toBe('invalid')
    })
  })

  describe('Phase 2: timestamps & schema semantics', () => {
    it('rejects validFrom without timezone and validFrom > validUntil', () => {
      expect(() =>
        makeCredential({ validFrom: '2026-06-01T10:00:00' }),
      ).toThrow(ConfigurationError)
      expect(() =>
        makeCredential({
          validFrom: '2026-06-02T10:00:00Z',
          validUntil: '2026-06-01T10:00:00Z',
        }),
      ).toThrow(ConfigurationError)
    })

    it('rejects wrong @context order and missing subject identifiers', () => {
      const badCtx = makeCredential()
      ;(badCtx as unknown as Record<string, unknown>)['@context'] = [
        'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json',
        'https://www.w3.org/ns/credentials/v2',
      ]
      expect(validateCredential(badCtx).valid).toBe(false)

      const noSubId = makeCredential()
      delete (noSubId.credentialSubject as unknown as Record<string, unknown>)
        .id
      expect(validateCredential(noSubId).valid).toBe(false)
    })
  })

  describe('Phase 4: SVG baking & XML escaping', () => {
    it('re-baking replaces existing credential element and preserves $& sequences', async () => {
      const cred = makeCredential({
        name: "Speaker $& $' Badge",
      })
      const signed = await signCredential(cred, {
        privateKey: TEST_SEED,
        verificationMethod: 'https://example.org/api/badge/keys/key-ed25519',
      })
      const baseSvg =
        '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>'
      const bakedOnce = bakeBadge(baseSvg, signed)
      const bakedTwice = bakeBadge(bakedOnce, signed)

      const matches = bakedTwice.match(/<openbadges:credential/g) ?? []
      expect(matches).toHaveLength(1)

      const extracted = extractBadge(bakedTwice)
      expect(typeof extracted).toBe('object')
      expect((extracted as { name?: string }).name).toBe("Speaker $& $' Badge")
    })

    it('extracts self-closing and single-quoted verify attribute', () => {
      const svg =
        "<svg xmlns='http://www.w3.org/2000/svg' xmlns:openbadges='https://purl.imsglobal.org/spec/ob/v3p0/schema/svg'><openbadges:credential verify='eyJhbGciOiJSUzI1NiJ9.eyJpZCI6IjEifQ.sig'/></svg>"
      expect(extractBadge(svg)).toBe('eyJhbGciOiJSUzI1NiJ9.eyJpZCI6IjEifQ.sig')
    })

    it('XML-escapes conference title and date and strips trailing year from top arc', () => {
      const svg = generateBadgeSVG({
        conferenceTitle: 'Cloud & Native <Days> 2026',
        conferenceYear: '2026',
        conferenceDate: 'June 1 & 2, 2026',
        badgeType: 'speaker',
      })
      expect(svg).toContain('CLOUD &amp; NATIVE &lt;DAYS&gt;')
      expect(svg).not.toContain('&lt;DAYS&gt; 2026')
      expect(svg).toContain('JUNE 1 &amp; 2, 2026')
    })

    it('scales top-arc font-size down for long titles and clamps at 52', () => {
      const svg24 = generateBadgeSVG({
        conferenceTitle: 'Cloud Native Days Norway 2026',
        conferenceYear: '2026',
        conferenceDate: 'Oktober 2026',
        badgeType: 'speaker',
      })
      expect(svg24).toContain('font-size="63"')

      const svg40 = generateBadgeSVG({
        conferenceTitle: 'A'.repeat(40),
        conferenceYear: '2026',
        conferenceDate: 'Oktober 2026',
        badgeType: 'speaker',
      })
      expect(svg40).toContain('font-size="52"')
    })
  })

  describe('Phase 1-3 integration: timestamps, Multikey SVG validation & achievement @context', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('mints whole-second validFrom so JWT nbf equals validFrom literally', async () => {
      const config = createTestConfiguration()
      const { credentialJson, credentialJwt } = await generateBadgeCredential(
        {
          speakerId: 'speaker-1',
          speakerName: 'Ada Lovelace',
          speakerEmail: 'ada@example.org',
          conferenceId: 'conf-1',
          conferenceTitle: 'Cloud Native Days',
          conferenceYear: '2026',
          conferenceDate: 'October 2026',
          badgeType: 'speaker',
        },
        config,
      )

      expect(credentialJson.validFrom).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
      )
      const jwtClaims = JSON.parse(
        Buffer.from(credentialJwt.split('.')[1], 'base64url').toString('utf8'),
      ) as { nbf?: number }
      expect(jwtClaims.nbf).toBe(Date.parse(credentialJson.validFrom) / 1000)
    })

    it('validateBadgeSVG verifies an Ed25519 Multikey published on an HTTP issuer profile', async () => {
      const { publicKeyMultibase } = await seedToMultikey(TEST_SEED)
      const vm = 'https://example.org/api/badge/keys/key-ed25519'
      const signed = await signCredential(makeCredential(), {
        privateKey: TEST_SEED,
        verificationMethod: vm,
      })
      const baked = bakeBadge(
        '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>',
        signed,
      )

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input)
        if (url === 'https://example.org/api/badge/issuer') {
          return new Response(
            JSON.stringify({
              id: 'https://example.org/api/badge/issuer',
              type: ['Profile'],
              verificationMethod: [
                {
                  id: vm,
                  type: 'Multikey',
                  controller: 'https://example.org/api/badge/issuer',
                  publicKeyMultibase,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/ld+json' } },
          )
        }
        return new Response(JSON.stringify({ id: url }), {
          status: 200,
          headers: { 'Content-Type': 'application/ld+json' },
        })
      })

      const result = await validateBadge(baked)
      const proofCheck = result.checks.find((c) => c.name === 'proof')
      expect(proofCheck?.status).toBe('success')
    })

    it('GET /api/badge/[badgeId]/achievement includes @context and bumped ETag', async () => {
      const signed = await signCredential(makeCredential(), {
        privateKey: TEST_SEED,
        verificationMethod: 'https://example.org/api/badge/keys/key-ed25519',
      })
      const sanityMod = await import('@/lib/badge/sanity')
      vi.spyOn(sanityMod, 'getBadgeById').mockResolvedValue({
        badge: {
          _id: 'badge-doc-1',
          _rev: 'rev-1',
          badgeId: 'badge-1',
          badgeType: 'speaker',
          issuedAt: signed.validFrom,
          badgeJson: JSON.stringify(signed),
        } as never,
      })

      const { GET } =
        await import('@/app/api/badge/[badgeId]/achievement/route')
      const res = await GET(
        new NextRequest('https://example.org/api/badge/badge-1/achievement'),
        { params: Promise.resolve({ badgeId: 'badge-1' }) },
      )
      expect(res.status).toBe(200)
      expect(res.headers.get('etag')).toContain('achievement-ld')
      const body = await res.json()
      expect(body['@context']).toEqual([
        'https://www.w3.org/ns/credentials/v2',
        'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json',
      ])
    })
  })
})
