/**
 * @vitest-environment node
 *
 * The posting core's organizer surface through the tRPC caller: create,
 * schedule, the compare-and-set conflict path, stale-publishing refusal, and
 * tenancy. The Sanity store is mocked at `@/lib/social/sanity`; the tenancy
 * guard runs for REAL against a mocked `clientReadUncached.fetch`, so a
 * cross-tenant id is refused by the guard itself, not by a stub.
 */

vi.mock('@/lib/auth', () => ({
  getAuthSession: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/events/registry', () => ({}))
const ceilings = vi.hoisted(() => ({
  ceilingWarningsFor: vi.fn(async (): Promise<string[]> => []),
}))
vi.mock('@/lib/marketing/ceiling-check', () => ceilings)
const marketing = vi.hoisted(() => ({
  getTaskForVariant: vi.fn(async (): Promise<string | null> => null),
  getTaskLinkInputs: vi.fn(async () => null),
}))
vi.mock('@/lib/marketing/sanity', () => marketing)
const verify = vi.hoisted(() => ({
  withManualBody: vi.fn(async <T>(data: T) => data),
  manualPostBody: vi.fn(
    async (): Promise<{
      body: string
      untagged: string[]
      removed: number
    } | null> => null,
  ),
}))
vi.mock('@/lib/marketing/tagging/verify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/marketing/tagging/verify')>()),
  withManualBody: verify.withManualBody,
  manualPostBody: verify.manualPostBody,
}))
vi.mock('next/cache', () => ({
  revalidateTag: vi.fn(),
  cacheLife: vi.fn(),
  cacheTag: vi.fn(),
}))

const h = vi.hoisted(() => ({
  getConference: vi.fn(),
  tenantRead: vi.fn(),
  createSocialPost: vi.fn(),
  deleteSocialPost: vi.fn(),
  updateSocialPostDefaultTime: vi.fn(),
  listSocialPostVariants: vi.fn(),
  getSocialPostVariant: vi.fn(),
  getSocialPostDefaultTime: vi.fn(),
  transition: vi.fn(),
  resolveAdapter: vi.fn(),
  getSocialVariantEditorData: vi.fn(),
  getConferenceDomains: vi.fn(),
  getSocialPostEditorInputs: vi.fn(),
  updateSocialVariantContent: vi.fn(),
  addSocialPostAttachment: vi.fn(),
  readMarketingAssetForPost: vi.fn(),
  privateAlbumAssets: vi.fn(),
}))
vi.mock('@/lib/marketing-asset/sanity', () => ({
  readMarketingAssetForPost: h.readMarketingAssetForPost,
}))
const gallery = vi.hoisted(() => ({
  getGalleryImageTenant: vi.fn(),
  getGalleryImage: vi.fn(),
  getPreviousEditions: vi.fn(),
  isAssetInPrivateAlbum: vi.fn(async () => false),
}))
vi.mock('@/lib/gallery/folders', () => ({
  isAssetInPrivateAlbum: gallery.isAssetInPrivateAlbum,
}))
vi.mock('@/lib/gallery/sanity', () => ({
  getGalleryImageTenant: gallery.getGalleryImageTenant,
  getGalleryImage: gallery.getGalleryImage,
}))
vi.mock('@/lib/gallery/editions', () => ({
  getPreviousEditions: gallery.getPreviousEditions,
}))

vi.mock('@/lib/conference/sanity', () => ({
  getConferenceForCurrentDomain: h.getConference,
}))
vi.mock('@/lib/sanity/client', () => ({
  clientWrite: { patch: vi.fn(), fetch: vi.fn() },
  clientReadUncached: { fetch: h.tenantRead },
}))
vi.mock('@/lib/social/sanity', () => ({
  createSocialPost: h.createSocialPost,
  deleteSocialPost: h.deleteSocialPost,
  updateSocialPostDefaultTime: h.updateSocialPostDefaultTime,
  listSocialPostVariants: h.listSocialPostVariants,
  getSocialPostVariant: h.getSocialPostVariant,
  getSocialPostDefaultTime: h.getSocialPostDefaultTime,
  sanitySocialVariantStore: {
    transition: h.transition,
    privateAlbumAssets: h.privateAlbumAssets,
  },
  getSocialVariantEditorData: h.getSocialVariantEditorData,
  getConferenceDomainsForRule: h.getConferenceDomains,
  getSocialPostEditorInputs: h.getSocialPostEditorInputs,
  updateSocialVariantContent: h.updateSocialVariantContent,
  addSocialPostAttachment: h.addSocialPostAttachment,
}))
// A PASSTHROUGH spy: the real rules run, and a test can read what they saw.
const constraints = vi.hoisted(() => ({ validate: vi.fn() }))
vi.mock('@/lib/social/provider/constraints', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('@/lib/social/provider/constraints')>()
  constraints.validate.mockImplementation(real.validatePublishInput)
  return { ...real, validatePublishInput: constraints.validate }
})
// The tenant secret store behind `social.connections` (#1130): the real
// derivation runs; only the store answers are scripted.
const secretsStore = vi.hoisted(() => ({
  resolveTenantSecrets: vi.fn<
    (orgId: string | null | undefined, family: string) => Promise<object | null>
  >(async () => null),
}))
vi.mock('@/lib/secrets/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/secrets/store')>()),
  resolveTenantSecrets: secretsStore.resolveTenantSecrets,
}))
vi.mock('@/lib/social/provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/social/provider')>()),
  resolveSocialPublishAdapter: h.resolveAdapter,
}))

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { initTRPC, TRPCError } from '@trpc/server'
import { TenantEnvSlugUnavailableError } from '@/lib/secrets/env-per-org'
import type { Context } from '@/server/trpc'
import type { SocialPostVariant } from '@/lib/social/types'
import type { PublishInput, ValidationIssue } from '@/lib/social/provider/types'
import { socialRouter } from './social'
import { notFoundMessage } from '@/server/tenancy'
import { revalidateTag } from 'next/cache'
import { normalizeShortCode } from '@/lib/marketing/short-code'
import { shortLinkIndexTag } from '@/lib/cache/tags'

const t = initTRPC.context<Context>().create()
const ORG_A = 'org-A'
const CONF_A = 'conf-A'
const CONF_B = 'conf-B'
const ADMIN_ID = 'sp-admin'

/** The tenancy the guard reads for each fixture id. */
const TENANTS: Record<string, { _type: string; conferenceId: string }> = {
  'variant-ours': { _type: 'socialPostVariant', conferenceId: CONF_A },
  'variant-theirs': { _type: 'socialPostVariant', conferenceId: CONF_B },
  'post-ours': { _type: 'socialPost', conferenceId: CONF_A },
  'post-theirs': { _type: 'socialPost', conferenceId: CONF_B },
}

/** Marketing assets are owned by an ORGANIZATION, not a conference. */
const ORG_TENANTS: Record<string, { _type: string; orgId: string }> = {
  'asset-ours': { _type: 'marketingAsset', orgId: ORG_A },
  // A Studio draft of ours: the tenancy guard alone would admit it.
  'drafts.asset-ours': { _type: 'marketingAsset', orgId: ORG_A },
  'asset-theirs': { _type: 'marketingAsset', orgId: 'org-B' },
}

function ctx(orgId: string = ORG_A): Context {
  const speaker = { _id: ADMIN_ID, name: 'Admin', organizerOrgIds: [orgId] }
  const user = { email: 'a@example.com', name: 'Admin', picture: '' }
  return {
    req: {
      headers: new Headers(),
      url: 'http://localhost:3000',
    } as unknown as Context['req'],
    session: {
      expires: new Date(Date.now() + 86_400_000).toISOString(),
      user,
      speaker,
    } as unknown as Context['session'],
    speaker: speaker as unknown as Context['speaker'],
    user,
    workosUser: null,
    ipAddress: '127.0.0.1',
  } as unknown as Context
}

const social = (orgId?: string) =>
  t.createCallerFactory(socialRouter)(ctx(orgId))

function variant(
  overrides: Partial<SocialPostVariant> = {},
): SocialPostVariant {
  return {
    _id: 'variant-ours',
    _rev: 'rev-7',
    postId: 'post-ours',
    conferenceId: CONF_A,
    orgId: ORG_A,
    platform: 'linkedin',
    body: 'Tickets are live',
    status: 'draft',
    scheduledAt: '2026-10-01T08:00:00.000Z',
    usesCustomTime: false,
    claimedAt: null,
    submission: null,
    shortCode: null,
    link: null,
    attachments: [],
    publishResult: null,
    attempts: [],
    attemptCount: 0,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.getConferenceDomains.mockResolvedValue([])
  h.getConference.mockResolvedValue({
    conference: { _id: CONF_A, organization: { _ref: ORG_A } },
    domain: 'localhost',
    error: null,
  })
  h.tenantRead.mockImplementation(
    async (_query: string, params: { id?: string }) => {
      const owned = params?.id ? ORG_TENANTS[params.id] : undefined
      if (owned) {
        return {
          _type: owned._type,
          orgId: owned.orgId,
          conferenceId: null,
          conferenceOrgId: null,
          memberOrgIds: [],
        }
      }
      const tenant = params?.id ? TENANTS[params.id] : undefined
      if (!tenant) return null
      return {
        _type: tenant._type,
        orgId: null,
        conferenceId: tenant.conferenceId,
        conferenceOrgId: ORG_A,
        memberOrgIds: [],
      }
    },
  )
  h.createSocialPost.mockResolvedValue({
    postId: 'post-new',
    variantIds: ['v1', 'v2'],
  })
  h.updateSocialPostDefaultTime.mockResolvedValue({ rewritten: 2 })
  h.deleteSocialPost.mockResolvedValue({ deleted: true, variants: 2 })
  h.listSocialPostVariants.mockResolvedValue([])
  h.getSocialPostVariant.mockResolvedValue(variant())
  h.getSocialPostDefaultTime.mockResolvedValue('2026-10-01T08:00:00.000Z')
  h.transition.mockResolvedValue(true)
  h.resolveAdapter.mockResolvedValue(null)
  h.getSocialPostEditorInputs.mockResolvedValue({
    attachments: [POST_IMAGE],
    defaultScheduledAt: '2026-10-01T08:00:00.000Z',
    rev: 'post-rev-3',
  })
  h.getSocialVariantEditorData.mockResolvedValue({
    variant: variant(),
    post: { attachments: [POST_IMAGE], defaultScheduledAt: null },
    conferenceDomains: ['cloudnativebergen.no'],
  })
  h.updateSocialVariantContent.mockResolvedValue(true)
  // Cleared calls keep implementations, so each test starts unowned.
  marketing.getTaskForVariant.mockResolvedValue(null)
  h.addSocialPostAttachment.mockResolvedValue({ key: 'att-new' })
  h.readMarketingAssetForPost.mockResolvedValue(ORG_ASSET)
})

/** An organization-wide logo: no document of THIS conference references it. */
const ORG_ASSET = {
  rev: 'asset-rev-4',
  imageAssetId: 'image-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1200x1200-png',
  alt: 'The conference logo on dark blue',
  hotspot: null,
  crop: null,
  attachable: true,
}

const ASSET_ID = 'image-0123456789abcdef0123456789abcdef01234567-2000x1000-jpg'
const POST_IMAGE = {
  _key: 'att-1',
  assetId: ASSET_ID,
  width: 2000,
  height: 1000,
  hotspot: null,
  crop: null,
  alt: 'Keynote crowd',
}

describe('social.createPost', () => {
  it('creates the post for the REQUEST conference with one draft variant per platform', async () => {
    const result = await social().createPost({
      body: 'Tickets are live',
      defaultScheduledAt: '2026-10-01T08:00:00.000Z',
      platforms: ['linkedin', 'bluesky'],
    })

    expect(result).toEqual({ postId: 'post-new', variantIds: ['v1', 'v2'] })
    expect(h.createSocialPost).toHaveBeenCalledWith({
      conferenceId: CONF_A,
      body: 'Tickets are live',
      defaultScheduledAt: '2026-10-01T08:00:00.000Z',
      platforms: ['linkedin', 'bluesky'],
      createdBy: ADMIN_ID,
    })
  })

  it('refuses a duplicate platform', async () => {
    await expect(
      social().createPost({ body: 'x', platforms: ['bluesky', 'bluesky'] }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.createSocialPost).not.toHaveBeenCalled()
  })

  it('denies a non-organizer of this org', async () => {
    await expect(
      social('org-Z').createPost({ body: 'x', platforms: ['bluesky'] }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(h.createSocialPost).not.toHaveBeenCalled()
  })
})

describe('social.updatePostDefaultTime', () => {
  it('rewrites the default time through the cascade for our post', async () => {
    const result = await social().updatePostDefaultTime({
      postId: 'post-ours',
      defaultScheduledAt: '2026-10-02T09:00:00.000Z',
    })
    expect(result).toEqual({ rewritten: 2, ceilingWarnings: [] })
    expect(h.updateSocialPostDefaultTime).toHaveBeenCalledWith(
      'post-ours',
      CONF_A,
      '2026-10-02T09:00:00.000Z',
    )
  })

  it('normalizes an offset timestamp to UTC before it reaches storage', async () => {
    await social().updatePostDefaultTime({
      postId: 'post-ours',
      defaultScheduledAt: '2026-10-02T11:00:00+02:00',
    })
    expect(h.updateSocialPostDefaultTime).toHaveBeenCalledWith(
      'post-ours',
      CONF_A,
      '2026-10-02T09:00:00.000Z',
    )
  })

  it('surfaces a lost compare-and-set in the cascade as CONFLICT', async () => {
    h.updateSocialPostDefaultTime.mockResolvedValue({ conflict: true })
    await expect(
      social().updatePostDefaultTime({
        postId: 'post-ours',
        defaultScheduledAt: '2026-10-02T09:00:00.000Z',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it("refuses another conference's post with NOT_FOUND and never writes", async () => {
    await expect(
      social().updatePostDefaultTime({
        postId: 'post-theirs',
        defaultScheduledAt: '2026-10-02T09:00:00.000Z',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.updateSocialPostDefaultTime).not.toHaveBeenCalled()
  })
})

describe('social.deletePost', () => {
  it('deletes our post and its variants', async () => {
    const result = await social().deletePost({ postId: 'post-ours' })
    expect(result).toEqual({ deleted: true, variants: 2 })
    expect(h.deleteSocialPost).toHaveBeenCalledWith('post-ours', CONF_A)
  })

  it('refuses when a variant has been published, keeping the record', async () => {
    h.deleteSocialPost.mockResolvedValue({
      deleted: false,
      reason: 'published',
    })
    await expect(
      social().deletePost({ postId: 'post-ours' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('returns the referencing Marketing Task instead of deleting (spec §2.3)', async () => {
    h.deleteSocialPost.mockResolvedValue({
      deleted: false,
      reason: 'task',
      taskId: 'task-1',
    })
    await expect(social().deletePost({ postId: 'post-ours' })).resolves.toEqual(
      { deleted: false, reason: 'task', taskId: 'task-1' },
    )
  })

  it('surfaces a variant that changed under the delete as CONFLICT', async () => {
    h.deleteSocialPost.mockResolvedValue({ deleted: false, reason: 'changed' })
    await expect(
      social().deletePost({ postId: 'post-ours' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it("refuses another conference's post before touching it", async () => {
    await expect(
      social().deletePost({ postId: 'post-theirs' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.deleteSocialPost).not.toHaveBeenCalled()
  })
})

describe('social.scheduleVariant', () => {
  it('refuses to schedule a Task post whose body or alt still carries a placeholder', async () => {
    marketing.getTaskForVariant.mockResolvedValue('task-ours')
    h.getSocialPostVariant.mockResolvedValue(
      variant({ body: '{name} ({company}) is speaking' }),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('{name}, {company}'),
    })
    h.getSocialPostVariant.mockResolvedValue(
      variant({
        attachments: [
          { source: 'att-1', crop: null, altOverride: 'Card: {name}' },
        ],
      } as Partial<SocialPostVariant>),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('alt text'),
    })
    expect(h.transition).not.toHaveBeenCalled()

    // A post written by hand in the posts table may say {whatever} it likes.
    marketing.getTaskForVariant.mockResolvedValue(null)
    h.getSocialPostVariant.mockResolvedValue(
      variant({ body: '{name} ({company}) is speaking' }),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).resolves.toMatchObject({ success: true })
  })

  it('returns the Channel ceiling warnings the scheduled post is part of', async () => {
    ceilings.ceilingWarningsFor.mockResolvedValueOnce(['Too many'])
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).resolves.toMatchObject({ ceilingWarnings: ['Too many'] })
    expect(ceilings.ceilingWarningsFor).toHaveBeenCalledWith(CONF_A, {
      variantIds: ['variant-ours'],
    })
  })

  it('moves a draft to scheduled on the POST default via CAS on the revision read', async () => {
    const result = await social().scheduleVariant({ variantId: 'variant-ours' })

    expect(result).toEqual({
      success: true,
      status: 'scheduled',
      ceilingWarnings: [],
      tagWarnings: [],
    })
    expect(h.transition).toHaveBeenCalledWith(
      'variant-ours',
      {
        status: 'scheduled',
        scheduledAt: '2026-10-01T08:00:00.000Z',
        attemptCount: 0,
        usesCustomTime: false,
      },
      { ifRevision: 'rev-7' },
    )
  })

  it('a retry without a time re-attaches to the post default, dropping the engine backoff override', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({
        status: 'failed',
        usesCustomTime: true,
        scheduledAt: '2026-10-01T08:15:00.000Z',
      }),
    )
    await social().scheduleVariant({ variantId: 'variant-ours' })
    expect(h.getSocialPostDefaultTime).toHaveBeenCalledWith('post-ours', CONF_A)
    expect(h.transition).toHaveBeenCalledWith(
      'variant-ours',
      expect.objectContaining({
        scheduledAt: '2026-10-01T08:00:00.000Z',
        usesCustomTime: false,
      }),
      { ifRevision: 'rev-7' },
    )
  })

  it('refuses a draft twin id before reading anything', async () => {
    await expect(
      social().scheduleVariant({ variantId: 'drafts.variant-ours' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.tenantRead).not.toHaveBeenCalled()
    expect(h.getSocialPostVariant).not.toHaveBeenCalled()
  })

  it('refuses a time whose UTC form overflows four-digit years', async () => {
    await expect(
      social().scheduleVariant({
        variantId: 'variant-ours',
        scheduledAt: '9999-12-31T23:59:59-23:59',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it('with no post default, keeps the time the variant carries', async () => {
    h.getSocialPostDefaultTime.mockResolvedValue(null)
    h.getSocialPostVariant.mockResolvedValue(
      variant({
        usesCustomTime: true,
        scheduledAt: '2026-10-03T08:00:00.000Z',
      }),
    )
    await social().scheduleVariant({ variantId: 'variant-ours' })
    expect(h.transition).toHaveBeenCalledWith(
      'variant-ours',
      expect.objectContaining({
        scheduledAt: '2026-10-03T08:00:00.000Z',
        usesCustomTime: true,
      }),
      { ifRevision: 'rev-7' },
    )
  })

  it('a supplied time becomes a per-variant override', async () => {
    await social().scheduleVariant({
      variantId: 'variant-ours',
      scheduledAt: '2026-10-05T12:00:00.000Z',
    })
    expect(h.transition).toHaveBeenCalledWith(
      'variant-ours',
      {
        status: 'scheduled',
        scheduledAt: '2026-10-05T12:00:00.000Z',
        attemptCount: 0,
        usesCustomTime: true,
      },
      { ifRevision: 'rev-7' },
    )
    expect(h.getSocialPostDefaultTime).not.toHaveBeenCalled()
  })

  it('refuses a variant with no time at all', async () => {
    h.getSocialPostDefaultTime.mockResolvedValue(null)
    h.getSocialPostVariant.mockResolvedValue(variant({ scheduledAt: null }))
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it('re-schedules a failed variant with a fresh retry budget (organizer retry)', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'failed', attemptCount: 3 }),
    )
    const result = await social().scheduleVariant({ variantId: 'variant-ours' })
    expect(result.status).toBe('scheduled')
    expect(h.transition).toHaveBeenCalledWith(
      'variant-ours',
      expect.objectContaining({ status: 'scheduled', attemptCount: 0 }),
      { ifRevision: 'rev-7' },
    )
  })

  it('surfaces a lost compare-and-set as CONFLICT', async () => {
    h.transition.mockResolvedValue(false)
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('a variant stuck in publishing cannot be re-scheduled by hand — it must fail first', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'publishing', claimedAt: '2026-09-13T09:00:00Z' }),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it('a published variant is terminal', async () => {
    h.getSocialPostVariant.mockResolvedValue(variant({ status: 'published' }))
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it("blocks scheduling when the platform's adapter rejects the body", async () => {
    h.resolveAdapter.mockResolvedValue({
      validate: () => [{ field: 'body', message: 'exceeds 300 graphemes' }],
    })
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'body: exceeds 300 graphemes',
    })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it("refuses another conference's variant BEFORE reading it (no existence oracle)", async () => {
    await expect(
      social().scheduleVariant({ variantId: 'variant-theirs' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.getSocialPostVariant).not.toHaveBeenCalled()
    expect(h.transition).not.toHaveBeenCalled()
  })

  it('refuses an unknown id the same way', async () => {
    await expect(
      social().scheduleVariant({ variantId: 'variant-nope' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.getSocialPostVariant).not.toHaveBeenCalled()
  })

  it('refuses an id that is a different document type in our conference', async () => {
    await expect(
      social().scheduleVariant({ variantId: 'post-ours' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.getSocialPostVariant).not.toHaveBeenCalled()
  })
})

describe('social.unscheduleVariant', () => {
  it('pulls a scheduled variant back to draft via CAS on the revision read', async () => {
    h.getSocialPostVariant.mockResolvedValue(variant({ status: 'scheduled' }))
    const result = await social().unscheduleVariant({
      variantId: 'variant-ours',
    })
    expect(result.status).toBe('draft')
    expect(h.transition).toHaveBeenCalledWith(
      'variant-ours',
      { status: 'draft' },
      { ifRevision: 'rev-7' },
    )
  })

  it('cannot pull back a variant the cron has already claimed', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'publishing', claimedAt: '2026-09-13T09:00:00Z' }),
    )
    await expect(
      social().unscheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it("refuses another conference's variant before reading it", async () => {
    await expect(
      social().unscheduleVariant({ variantId: 'variant-theirs' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.getSocialPostVariant).not.toHaveBeenCalled()
  })
})

describe('social.markPosted', () => {
  it('completes an awaiting-manual variant with the URL and a manual attempt by the caller', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'awaiting-manual' }),
    )
    const result = await social().markPosted({
      variantId: 'variant-ours',
      url: 'https://www.linkedin.com/posts/abc',
    })

    expect(result.status).toBe('published')
    expect(h.transition).toHaveBeenCalledWith(
      'variant-ours',
      expect.objectContaining({
        status: 'published',
        publishResult: { url: 'https://www.linkedin.com/posts/abc' },
        attempt: expect.objectContaining({ outcome: 'manual', by: ADMIN_ID }),
      }),
      { ifRevision: 'rev-7' },
    )
  })

  it('a Bluesky post marked posted by hand records the CHECKED text, in the same compare-and-set (final round, T5)', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({
        platform: 'bluesky',
        status: 'awaiting-manual',
        body: 'Hello @alice.dev',
      }),
    )
    verify.manualPostBody.mockResolvedValueOnce({
      body: 'Hello Alice Smith',
      untagged: ['Alice Smith'],
      removed: 0,
    })
    await social().markPosted({
      variantId: 'variant-ours',
      url: 'https://bsky.app/profile/x/post/1',
    })
    expect(verify.manualPostBody).toHaveBeenCalledWith({
      conferenceId: CONF_A,
      variantId: 'variant-ours',
      body: 'Hello @alice.dev',
    })
    expect(h.transition).toHaveBeenCalledWith(
      'variant-ours',
      expect.objectContaining({
        status: 'published',
        body: 'Hello Alice Smith',
      }),
      { ifRevision: 'rev-7' },
    )
  })

  it('a check that cannot run never blocks recording a live post: the stored text is kept', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.getSocialPostVariant.mockResolvedValue(
      variant({ platform: 'bluesky', status: 'awaiting-manual' }),
    )
    verify.manualPostBody.mockRejectedValueOnce(new Error('Sanity down'))
    const result = await social().markPosted({
      variantId: 'variant-ours',
      url: 'https://bsky.app/profile/x/post/1',
    })
    expect(result.status).toBe('published')
    expect(h.transition.mock.calls.at(-1)![1]).not.toHaveProperty('body')
    error.mockRestore()
  })

  it('supplies a MISSING address on a published variant (#1128)', async () => {
    // An asynchronous confirmation may name a post without a URL —
    // `ConfirmCheck.published` carries `url` optionally. The post is live, so
    // it is `published`; but a publishing Task reads `publishResult.url` to
    // know it is done, so without this the Task stays outstanding forever
    // with no affordance anywhere to enter the address.
    h.getSocialPostVariant.mockResolvedValue(
      variant({
        status: 'published',
        publishResult: { externalId: 'urn:li:share:1' },
      }),
    )

    const result = await social().markPosted({
      variantId: 'variant-ours',
      url: 'https://www.linkedin.com/posts/abc',
    })

    expect(result.status).toBe('published')
    expect(h.transition).toHaveBeenCalledWith(
      'variant-ours',
      expect.objectContaining({
        // ON THE VALUE: the URN the confirmation recorded SURVIVES. `patch.set`
        // replaces the whole object, so `{ url }` alone would have deleted the
        // platform's own receipt while filling in the address.
        publishResult: {
          externalId: 'urn:li:share:1',
          url: 'https://www.linkedin.com/posts/abc',
        },
      }),
      { ifRevision: 'rev-7' },
    )
    // The vendor published this post, so supplying its address records NO
    // manual attempt — an `attempts[]` entry saying `manual` would name the
    // organizer as the publisher. The awaiting-manual and failed paths above
    // and below are the controls that still record one.
    expect(h.transition.mock.calls[0][1]).not.toHaveProperty('attempt')
  })

  it('REFUSES to overwrite an address the variant already has', async () => {
    // The control for the transition above. Opening `published → published`
    // must not become a way to rewrite where a live post is recorded to
    // point; the state machine cannot see the URL, so the router refuses.
    h.getSocialPostVariant.mockResolvedValue(
      variant({
        status: 'published',
        publishResult: { url: 'https://www.linkedin.com/posts/original' },
      }),
    )

    await expect(
      social().markPosted({
        variantId: 'variant-ours',
        url: 'https://www.linkedin.com/posts/different',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    // On the ACTION not happening, not on an error shape alone.
    expect(h.transition).not.toHaveBeenCalled()
  })

  it('refuses a URL that is not on the platform domain and never writes (#1006)', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'awaiting-manual', platform: 'linkedin' }),
    )
    await expect(
      social().markPosted({
        variantId: 'variant-ours',
        url: 'https://bsky.app/profile/cndn/post/3k',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('linkedin.com'),
    })
    await expect(
      social().markPosted({
        variantId: 'variant-ours',
        url: 'https://www.linkedin.com.evil.example/posts/abc',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('linkedin.com'),
    })
    await expect(
      social().markPosted({
        variantId: 'variant-ours',
        url: 'http://www.linkedin.com/posts/abc',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('https'),
    })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it('accepts a regional LinkedIn host and writes the URL as pasted', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'awaiting-manual', platform: 'linkedin' }),
    )
    await social().markPosted({
      variantId: 'variant-ours',
      url: 'https://no.linkedin.com/posts/cndn_activity-42',
    })
    expect(h.transition).toHaveBeenCalledWith(
      'variant-ours',
      expect.objectContaining({
        status: 'published',
        publishResult: {
          url: 'https://no.linkedin.com/posts/cndn_activity-42',
        },
      }),
      { ifRevision: 'rev-7' },
    )
  })

  it('validates against the VARIANT platform: a LinkedIn URL is refused for a Bluesky variant', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'awaiting-manual', platform: 'bluesky' }),
    )
    await expect(
      social().markPosted({
        variantId: 'variant-ours',
        url: 'https://www.linkedin.com/posts/abc',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('bsky.app'),
    })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it('refuses a variant whose stored platform is not in the registry (no domain to validate against)', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({
        status: 'awaiting-manual',
        platform: 'constructor' as unknown as SocialPostVariant['platform'],
      }),
    )
    await expect(
      social().markPosted({
        variantId: 'variant-ours',
        url: 'https://anything.example/post/1',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('Unknown platform'),
    })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it('never resolves an adapter or publishes: marking posted is a record, not a post', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'awaiting-manual' }),
    )
    await social().markPosted({
      variantId: 'variant-ours',
      url: 'https://www.linkedin.com/posts/abc',
    })
    expect(h.resolveAdapter).not.toHaveBeenCalled()
  })

  it('requires a web URL (spec §3.2)', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'awaiting-manual' }),
    )
    await expect(
      social().markPosted({
        variantId: 'variant-ours',
        url: 'javascript:alert(1)',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it("refuses to mark a scheduled variant posted — a variant the cron may still take is not the organizer's to complete", async () => {
    h.getSocialPostVariant.mockResolvedValue(variant({ status: 'scheduled' }))
    await expect(
      social().markPosted({
        variantId: 'variant-ours',
        url: 'https://www.linkedin.com/posts/abc',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.transition).not.toHaveBeenCalled()
  })

  // #1128, spec §5: the manual FALLBACK. A connected organization's variant
  // never reaches `awaiting-manual`, so a Buffer error — or an `ambiguous`
  // post that did go out — is recorded from `failed`.
  it('completes a FAILED variant with the same URL check and the same manual attempt', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'failed', platform: 'linkedin' }),
    )
    const result = await social().markPosted({
      variantId: 'variant-ours',
      url: 'https://www.linkedin.com/posts/abc',
    })
    expect(result.status).toBe('published')
    expect(h.transition).toHaveBeenCalledWith(
      'variant-ours',
      expect.objectContaining({
        status: 'published',
        publishResult: { url: 'https://www.linkedin.com/posts/abc' },
        attempt: expect.objectContaining({ outcome: 'manual', by: ADMIN_ID }),
      }),
      { ifRevision: 'rev-7' },
    )
  })

  it('still checks the URL on the failed path — a bad host is refused and nothing is written', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'failed', platform: 'linkedin' }),
    )
    await expect(
      social().markPosted({
        variantId: 'variant-ours',
        url: 'https://bsky.app/profile/cndn/post/3k',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('linkedin.com'),
    })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it('refuses to mark a SUBMITTED variant posted — the publisher holds it and only the sweep settles it', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({
        status: 'submitted',
        submission: {
          vendorPostId: 'buffer-1',
          submittedAt: '2026-09-13T09:00:00Z',
          lastCheckedAt: null,
        },
      }),
    )
    await expect(
      social().markPosted({
        variantId: 'variant-ours',
        url: 'https://www.linkedin.com/posts/abc',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('submitted'),
    })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it('a submitted variant cannot be re-scheduled by hand either', async () => {
    h.getSocialPostVariant.mockResolvedValue(variant({ status: 'submitted' }))
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.transition).not.toHaveBeenCalled()
  })

  it("refuses another conference's variant before reading it", async () => {
    await expect(
      social().markPosted({
        variantId: 'variant-theirs',
        url: 'https://www.linkedin.com/posts/abc',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.getSocialPostVariant).not.toHaveBeenCalled()
  })
})

describe('social.connections (#1130)', () => {
  it("derives the REQUEST organization's modes, LinkedIn via Buffer, and sends no secret", async () => {
    secretsStore.resolveTenantSecrets.mockImplementation(
      async (_orgId, family) =>
        family === 'buffer'
          ? { apiKey: 'SECRET-KEY', linkedinChannelId: 'SECRET-CHANNEL' }
          : null,
    )
    const rows = await social().connections()
    expect(
      new Set(secretsStore.resolveTenantSecrets.mock.calls.map(([o]) => o)),
    ).toEqual(new Set([ORG_A]))
    expect(rows.find((r) => r.platform === 'linkedin')).toEqual({
      platform: 'linkedin',
      mode: 'automatic',
      via: 'buffer',
    })
    expect(JSON.stringify(rows)).not.toMatch(/SECRET/)
    secretsStore.resolveTenantSecrets.mockReset()
    secretsStore.resolveTenantSecrets.mockResolvedValue(null)
  })

  it('reads the org the authz waist GATED on, never a second resolution', async () => {
    // The domain answers A for the waist, then B: a handler that resolved the
    // org again would read B's connection state for a caller authorized on A.
    h.getConference
      .mockResolvedValueOnce({
        conference: { _id: CONF_A, organization: { _ref: ORG_A } },
        domain: 'localhost',
        error: null,
      })
      .mockResolvedValue({
        conference: { _id: CONF_B, organization: { _ref: 'org-B' } },
        domain: 'localhost',
        error: null,
      })
    await social().connections()
    expect(
      new Set(secretsStore.resolveTenantSecrets.mock.calls.map(([o]) => o)),
    ).toEqual(new Set([ORG_A]))
  })

  it("never sends the secret store's reason — a slug or another org's id — to the client", async () => {
    // The REAL error class and reason format the discrete store raises when
    // two organizations claim one slug (env-per-org.ts).
    secretsStore.resolveTenantSecrets.mockRejectedValue(
      new TenantEnvSlugUnavailableError(
        ORG_A,
        'secretEnvSlug ACME is claimed by 2 organizations (org-A, org-OTHER); they would read the same credentials',
      ),
    )
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const error = await social()
        .connections()
        .then(
          () => null,
          (e: unknown) => e,
        )
      expect(error).toBeInstanceOf(TRPCError)
      const { code, message } = error as TRPCError
      // The client-visible VALUE: a generic refusal, not a mode and not the reason.
      expect({ code, message }).toEqual({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Could not check how posts are published right now',
      })
      expect(JSON.stringify(error)).not.toMatch(/ACME|org-OTHER/)
      // The detail is kept, server-side.
      expect(String(logged.mock.calls.flat().at(-1))).toMatch(/ACME.*org-OTHER/)
    } finally {
      logged.mockRestore()
      secretsStore.resolveTenantSecrets.mockReset()
      secretsStore.resolveTenantSecrets.mockResolvedValue(null)
    }
  })

  it('refuses rather than claiming manual when the organization is unresolvable', async () => {
    h.getConference.mockResolvedValue({
      conference: { _id: CONF_A, organization: null },
      domain: 'localhost',
      error: null,
    })
    // The org-scoped authz waist refuses first (FORBIDDEN); the procedure's
    // own NOT_FOUND guard behind it is defence in depth that this caller
    // cannot reach. On the VALUE: no mode is claimed and the secret store is
    // never asked.
    await expect(social().connections()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    expect(secretsStore.resolveTenantSecrets).not.toHaveBeenCalled()
  })
})

describe('social.listVariants', () => {
  it('lists for the REQUEST conference only', async () => {
    await social().listVariants()
    expect(h.listSocialPostVariants).toHaveBeenCalledWith(CONF_A)
  })
})

describe('social.getVariantEditor', () => {
  it('returns our variant with the post inputs the editor needs', async () => {
    const result = await social().getVariantEditor({
      variantId: 'variant-ours',
    })
    expect(result.variant._id).toBe('variant-ours')
    expect(result.post.attachments).toEqual([POST_IMAGE])
    expect(h.getSocialVariantEditorData).toHaveBeenCalledWith('variant-ours')
  })

  it('returns the body that passes the approval check, for a variant posted by hand (tagging §4.4)', async () => {
    const manualBody = { body: 'Alice Smith speaks', untagged: ['Alice Smith'] }
    verify.withManualBody.mockImplementationOnce(async (data: unknown) => ({
      ...(data as object),
      manualBody,
    }))
    const result = await social().getVariantEditor({
      variantId: 'variant-ours',
      opening: 'opening-1',
    })
    expect(result.manualBody).toEqual(manualBody)
    // Checked against the conference the guard resolved.
    expect(verify.withManualBody).toHaveBeenCalledWith(
      expect.objectContaining({ post: expect.anything() }),
      CONF_A,
    )
  })

  it('re-checks the photos of a post handed over by hand, for the REQUEST tenant (#2273)', async () => {
    h.getSocialVariantEditorData.mockResolvedValueOnce({
      variant: variant({
        status: 'awaiting-manual',
        attachments: [{ source: 'att-1', crop: null, altOverride: null }],
      }),
      post: { attachments: [POST_IMAGE], defaultScheduledAt: null },
      conferenceDomains: [],
    })
    h.privateAlbumAssets.mockResolvedValueOnce(new Set([ASSET_ID]))
    const result = await social().getVariantEditor({
      variantId: 'variant-ours',
      opening: 'opening-1',
    })
    expect(result.mediaCheck).toEqual({ held: true })
    expect(h.privateAlbumAssets).toHaveBeenCalledWith(ORG_A, CONF_A, [ASSET_ID])
  })

  it('the ordinary editor read (no `opening`) runs no tag check: only a manual view pays for it (round 4, T3)', async () => {
    const result = await social().getVariantEditor({
      variantId: 'variant-ours',
    })
    expect(result.variant._id).toBe('variant-ours')
    expect(verify.withManualBody).not.toHaveBeenCalled()
  })

  it("refuses another conference's variant before reading it", async () => {
    await expect(
      social().getVariantEditor({ variantId: 'variant-theirs' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.getSocialVariantEditorData).not.toHaveBeenCalled()
  })
})

describe('social.updateVariant', () => {
  const content = {
    body: 'Tickets are live 🎟️',
    link: 'https://2027.cloudnativebergen.dev/tickets?utm_campaign=x',
    attachments: [
      {
        source: 'att-1',
        // A 1.91:1 window on the 2000×1000 source (LinkedIn's feed aspect).
        crop: { x: 0.02, y: 0, width: 0.955, height: 1 },
        altOverride: 'Crowd at the keynote',
      },
    ],
  }

  it('saves body, link, attachments and a custom time with compare-and-set', async () => {
    const result = await social().updateVariant({
      variantId: 'variant-ours',
      rev: 'rev-7',
      ...content,
      timing: { mode: 'custom', scheduledAt: '2026-10-05T14:00:00+02:00' },
    })
    expect(result).toEqual({
      success: true,
      ceilingWarnings: [],
      tagWarnings: [],
    })
    expect(h.updateSocialVariantContent).toHaveBeenCalledWith(
      'variant-ours',
      {
        body: 'Tickets are live 🎟️',
        link: 'https://2027.cloudnativebergen.dev/tickets?utm_campaign=x',
        attachments: content.attachments,
        scheduledAt: '2026-10-05T12:00:00.000Z',
        usesCustomTime: true,
      },
      { ifRevision: 'rev-7' },
    )
  })

  it("records that an organizer wrote a Task's copy, from either editor", async () => {
    marketing.getTaskForVariant.mockResolvedValue('task-ours')
    await social().updateVariant({
      variantId: 'variant-ours',
      rev: 'rev-7',
      ...content,
      body: 'Our own words',
      timing: { mode: 'default' },
    })
    expect(h.updateSocialVariantContent.mock.calls[0][2]).toMatchObject({
      copyEditedTaskId: 'task-ours',
    })

    // The same body back again is not an edit.
    h.updateSocialVariantContent.mockClear()
    h.getSocialPostVariant.mockResolvedValue(variant({ body: 'Our own words' }))
    await social().updateVariant({
      variantId: 'variant-ours',
      rev: 'rev-7',
      ...content,
      body: 'Our own words',
      timing: { mode: 'default' },
    })
    expect(h.updateSocialVariantContent.mock.calls[0][2]).not.toHaveProperty(
      'copyEditedTaskId',
    )
  })

  it('keeps a placeholder out of a queued Task post, and lets a draft carry one', async () => {
    const withHook = { ...content, body: 'Ada is bringing {hook} to the stage' }
    marketing.getTaskForVariant.mockResolvedValue('task-ours')
    h.getSocialPostVariant.mockResolvedValue(variant({ status: 'scheduled' }))
    await expect(
      social().updateVariant({
        variantId: 'variant-ours',
        rev: 'rev-7',
        ...withHook,
        timing: { mode: 'custom', scheduledAt: '2026-10-05T14:00:00+02:00' },
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('{hook}'),
    })
    expect(h.updateSocialVariantContent).not.toHaveBeenCalled()

    h.getSocialPostVariant.mockResolvedValue(variant({ status: 'draft' }))
    await expect(
      social().updateVariant({
        variantId: 'variant-ours',
        rev: 'rev-7',
        ...withHook,
        timing: { mode: 'custom', scheduledAt: '2026-10-05T14:00:00+02:00' },
      }),
    ).resolves.toMatchObject({ success: true })
  })

  it('re-attaches to the post default time when timing follows the post', async () => {
    await social().updateVariant({
      variantId: 'variant-ours',
      rev: 'rev-7',
      body: 'x',
      link: null,
      attachments: [],
      timing: { mode: 'default' },
    })
    expect(h.updateSocialVariantContent).toHaveBeenCalledWith(
      'variant-ours',
      expect.objectContaining({
        scheduledAt: '2026-10-01T08:00:00.000Z',
        usesCustomTime: false,
        link: null,
      }),
      // Following the default: the post is compare-and-set too, so a
      // default-time cascade racing this save cannot strand the variant.
      {
        ifRevision: 'rev-7',
        followsPost: { id: 'post-ours', rev: 'post-rev-3' },
      },
    )
  })

  it('refuses a body over the platform limit and never writes', async () => {
    h.getSocialPostVariant.mockResolvedValue(variant({ platform: 'bluesky' }))
    await expect(
      social().updateVariant({
        variantId: 'variant-ours',
        rev: 'rev-7',
        body: 'a'.repeat(301),
        link: null,
        attachments: [],
        timing: { mode: 'default' },
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/301.*300/),
    })
    expect(h.updateSocialVariantContent).not.toHaveBeenCalled()
  })

  it('refuses an attachment whose alt override blanks the alt text on Bluesky', async () => {
    h.getSocialPostVariant.mockResolvedValue(variant({ platform: 'bluesky' }))
    await expect(
      social().updateVariant({
        variantId: 'variant-ours',
        rev: 'rev-7',
        body: 'x',
        link: null,
        attachments: [{ source: 'att-1', crop: null, altOverride: '  ' }],
        timing: { mode: 'default' },
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/alt/i),
    })
    expect(h.updateSocialVariantContent).not.toHaveBeenCalled()
  })

  it('refuses a crop override that is not the platform aspect', async () => {
    await expect(
      social().updateVariant({
        variantId: 'variant-ours',
        rev: 'rev-7',
        body: 'x',
        link: null,
        attachments: [
          {
            source: 'att-1',
            // A square window on a 1.91:1 platform (LinkedIn).
            crop: { x: 0, y: 0, width: 0.5, height: 1 },
            altOverride: null,
          },
        ],
        timing: { mode: 'default' },
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/aspect/),
    })
    expect(h.updateSocialVariantContent).not.toHaveBeenCalled()
  })

  it('refuses an attachment that is not on the post', async () => {
    await expect(
      social().updateVariant({
        variantId: 'variant-ours',
        rev: 'rev-7',
        body: 'x',
        link: null,
        attachments: [{ source: 'att-missing', crop: null, altOverride: null }],
        timing: { mode: 'default' },
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.updateSocialVariantContent).not.toHaveBeenCalled()
  })

  it.each(['publishing', 'submitted', 'awaiting-manual', 'published'] as const)(
    'refuses to edit a %s variant',
    async (status) => {
      h.getSocialPostVariant.mockResolvedValue(variant({ status }))
      await expect(
        social().updateVariant({
          variantId: 'variant-ours',
          rev: 'rev-7',
          body: 'x',
          link: null,
          attachments: [],
          timing: { mode: 'default' },
        }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
      expect(h.updateSocialVariantContent).not.toHaveBeenCalled()
    },
  )

  it('compare-and-sets on the revision the EDITOR loaded, not the one just read', async () => {
    h.getSocialPostVariant.mockResolvedValue(variant({ _rev: 'rev-9' }))
    await social().updateVariant({
      variantId: 'variant-ours',
      rev: 'rev-7',
      body: 'x',
      link: null,
      attachments: [],
      timing: { mode: 'default' },
    })
    expect(h.updateSocialVariantContent).toHaveBeenCalledWith(
      'variant-ours',
      expect.anything(),
      expect.objectContaining({ ifRevision: 'rev-7' }),
    )
  })

  it('refuses an empty body on a platform with no rules', async () => {
    h.getSocialPostVariant.mockResolvedValue(variant({ platform: 'mastodon' }))
    await expect(
      social().updateVariant({
        variantId: 'variant-ours',
        rev: 'rev-7',
        body: '   ',
        link: null,
        attachments: [],
        timing: { mode: 'default' },
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.updateSocialVariantContent).not.toHaveBeenCalled()
  })

  it('surfaces a lost compare-and-set as CONFLICT', async () => {
    h.updateSocialVariantContent.mockResolvedValue(false)
    await expect(
      social().updateVariant({
        variantId: 'variant-ours',
        rev: 'rev-7',
        body: 'x',
        link: null,
        attachments: [],
        timing: { mode: 'default' },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it("refuses another conference's variant before reading it", async () => {
    await expect(
      social().updateVariant({
        variantId: 'variant-theirs',
        rev: 'rev-7',
        body: 'x',
        link: null,
        attachments: [],
        timing: { mode: 'default' },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.getSocialPostVariant).not.toHaveBeenCalled()
    expect(h.updateSocialVariantContent).not.toHaveBeenCalled()
  })
})

/**
 * A GALLERY pick by image id (#1191). Ownership is proven from the image's
 * tenant before its content is read: the current conference's pictures and
 * the organization's previous editions' attach; another organization's, a
 * future sibling's and a missing id refuse with NOT_FOUND and no image read.
 */
describe('social.addPostAttachmentFromGallery', () => {
  const GALLERY_IMAGE = {
    _id: 'img-2025',
    _rev: 'img-rev-4',
    image: {
      _type: 'image',
      asset: { _type: 'reference', _ref: ASSET_ID },
      alt: 'Keynote crowd, 2025',
      hotspot: { x: 0.5, y: 0.4, width: 0.6, height: 0.6 },
      crop: { top: 0, bottom: 0.1, left: 0, right: 0 },
    },
    imageAlt: 'Keynote crowd, 2025',
  }
  beforeEach(() => {
    h.getConference.mockResolvedValue({
      conference: {
        _id: CONF_A,
        startDate: '2026-10-01',
        organization: { _ref: ORG_A },
      },
      domain: 'localhost',
      error: null,
    })
    gallery.getPreviousEditions.mockResolvedValue([
      { _id: 'conf-A-2025', title: 'CND 2025' },
    ])
    gallery.getGalleryImage.mockResolvedValue(GALLERY_IMAGE)
    h.addSocialPostAttachment.mockResolvedValue({ key: 'att-gallery' })
  })

  it("attaches a PREVIOUS edition's picture, compare-and-set on the image's revision", async () => {
    gallery.getGalleryImageTenant.mockResolvedValue({
      conferenceId: 'conf-A-2025',
      orgId: ORG_A,
    })
    const result = await social().addPostAttachmentFromGallery({
      postId: 'post-ours',
      imageId: 'img-2025',
    })
    expect(result).toEqual({ key: 'att-gallery' })
    // The by-id read is scoped to the image's OWN conference.
    expect(gallery.getGalleryImage).toHaveBeenCalledWith(
      'img-2025',
      'conf-A-2025',
    )
    expect(h.addSocialPostAttachment).toHaveBeenCalledWith(
      'post-ours',
      CONF_A,
      {
        assetId: ASSET_ID,
        alt: 'Keynote crowd, 2025',
        hotspot: { x: 0.5, y: 0.4, width: 0.6, height: 0.6 },
        crop: { top: 0, bottom: 0.1, left: 0, right: 0 },
      },
      { assetProvenBy: 'previous-edition-image' },
    )
    // MUTATIONS STAY SINGLE-EDITION: no compare-and-set (a write) names the
    // previous edition's document.
    const options = h.addSocialPostAttachment.mock.calls[0][3]
    expect(options).not.toHaveProperty('heldBy')
  })

  it.each(['speakers', 'tagged'])(
    'refuses a gallery photo in a %s album (#2263)',
    async (visibility) => {
      gallery.getGalleryImageTenant.mockResolvedValue({
        conferenceId: CONF_A,
        orgId: ORG_A,
      })
      gallery.getGalleryImage.mockResolvedValue({
        ...GALLERY_IMAGE,
        folder: { _id: 'f-1', name: 'Dinner', visibility },
      })
      await expect(
        social().addPostAttachmentFromGallery({
          postId: 'post-ours',
          imageId: 'img-2025',
        }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
      expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
    },
  )

  it("attaches the CURRENT edition's picture compare-and-set on ITS revision", async () => {
    gallery.getGalleryImageTenant.mockResolvedValue({
      conferenceId: CONF_A,
      orgId: ORG_A,
    })
    await social().addPostAttachmentFromGallery({
      postId: 'post-ours',
      imageId: 'img-2025',
    })
    expect(h.addSocialPostAttachment.mock.calls[0][3]).toEqual({
      heldBy: { id: 'img-2025', rev: 'img-rev-4' },
    })
  })

  it("attaches the CURRENT edition's picture without consulting previous editions", async () => {
    gallery.getGalleryImageTenant.mockResolvedValue({
      conferenceId: CONF_A,
      orgId: ORG_A,
    })
    await expect(
      social().addPostAttachmentFromGallery({
        postId: 'post-ours',
        imageId: 'img-2025',
      }),
    ).resolves.toEqual({ key: 'att-gallery' })
    expect(gallery.getPreviousEditions).not.toHaveBeenCalled()
    expect(gallery.getGalleryImage).toHaveBeenCalledWith('img-2025', CONF_A)
  })

  it("refuses another ORGANIZATION's picture: NOT_FOUND, image never read, nothing written", async () => {
    gallery.getGalleryImageTenant.mockResolvedValue({
      conferenceId: 'conf-B-2025',
      orgId: 'org-B',
    })
    // A misbehaving edition list that DOES contain the foreign conference:
    // the org comparison must refuse before the list is even consulted.
    gallery.getPreviousEditions.mockResolvedValue([
      { _id: 'conf-A-2025', title: 'CND 2025' },
      { _id: 'conf-B-2025', title: 'Theirs 2025' },
    ])
    await expect(
      social().addPostAttachmentFromGallery({
        postId: 'post-ours',
        imageId: 'img-theirs',
      }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: notFoundMessage('imageGallery'),
    })
    expect(gallery.getPreviousEditions).not.toHaveBeenCalled()
    expect(gallery.getGalleryImage).not.toHaveBeenCalled()
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
  })

  it('refuses a draft id at the input boundary, before any tenant read', async () => {
    await expect(
      social().addPostAttachmentFromGallery({
        postId: 'post-ours',
        imageId: 'drafts.img-2025',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(gallery.getGalleryImageTenant).not.toHaveBeenCalled()
  })

  it('refuses a same-org sibling that is NOT a previous edition (future), the same way', async () => {
    gallery.getGalleryImageTenant.mockResolvedValue({
      conferenceId: 'conf-A-2027',
      orgId: ORG_A,
    })
    await expect(
      social().addPostAttachmentFromGallery({
        postId: 'post-ours',
        imageId: 'img-2027',
      }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: notFoundMessage('imageGallery'),
    })
    expect(gallery.getGalleryImage).not.toHaveBeenCalled()
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
  })

  it('a missing image refuses identically (no existence oracle)', async () => {
    gallery.getGalleryImageTenant.mockResolvedValue(null)
    await expect(
      social().addPostAttachmentFromGallery({
        postId: 'post-ours',
        imageId: 'img-missing',
      }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: notFoundMessage('imageGallery'),
    })
  })

  it("another conference's POST refuses before the image tenant is even read", async () => {
    await expect(
      social().addPostAttachmentFromGallery({
        postId: 'post-theirs',
        imageId: 'img-2025',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(gallery.getGalleryImageTenant).not.toHaveBeenCalled()
  })

  it('a picture without alt text is BAD_REQUEST and nothing is written', async () => {
    gallery.getGalleryImageTenant.mockResolvedValue({
      conferenceId: CONF_A,
      orgId: ORG_A,
    })
    gallery.getGalleryImage.mockResolvedValue({
      ...GALLERY_IMAGE,
      image: { ...GALLERY_IMAGE.image, alt: '  ' },
      imageAlt: undefined,
    })
    await expect(
      social().addPostAttachmentFromGallery({
        postId: 'post-ours',
        imageId: 'img-2025',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
  })

  it('a picture deleted while attaching is CONFLICT', async () => {
    gallery.getGalleryImageTenant.mockResolvedValue({
      conferenceId: CONF_A,
      orgId: ORG_A,
    })
    h.addSocialPostAttachment.mockResolvedValue({ refused: 'holder-changed' })
    await expect(
      social().addPostAttachmentFromGallery({
        postId: 'post-ours',
        imageId: 'img-2025',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })
})

describe('social.addPostAttachment', () => {
  it('refuses an asset held by a photo in a non-public album (#2263)', async () => {
    gallery.isAssetInPrivateAlbum.mockResolvedValueOnce(true)
    await expect(
      social().addPostAttachment({
        postId: 'post-ours',
        assetId: ASSET_ID,
        alt: 'x',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(gallery.isAssetInPrivateAlbum).toHaveBeenCalledWith(ASSET_ID, ORG_A)
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
  })

  it('appends an image asset with alt text to our post', async () => {
    const result = await social().addPostAttachment({
      postId: 'post-ours',
      assetId: ASSET_ID,
      alt: 'Keynote crowd',
    })
    expect(result).toEqual({ key: 'att-new' })
    expect(h.addSocialPostAttachment).toHaveBeenCalledWith(
      'post-ours',
      CONF_A,
      {
        assetId: ASSET_ID,
        alt: 'Keynote crowd',
        hotspot: null,
        crop: null,
      },
    )
  })

  it('reports a post deleted between the guard and the write as NOT_FOUND', async () => {
    h.addSocialPostAttachment.mockResolvedValue({ refused: 'post-gone' })
    await expect(
      social().addPostAttachment({
        postId: 'post-ours',
        assetId: ASSET_ID,
        alt: 'x',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it("refuses an asset only another conference's documents reference", async () => {
    h.addSocialPostAttachment.mockResolvedValue({ refused: 'foreign-asset' })
    await expect(
      social().addPostAttachment({
        postId: 'post-ours',
        assetId: ASSET_ID,
        alt: 'x',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('refuses a Studio crop that leaves nothing of the image', async () => {
    await expect(
      social().addPostAttachment({
        postId: 'post-ours',
        assetId: ASSET_ID,
        alt: 'x',
        crop: { left: 0.6, right: 0.6, top: 0, bottom: 0 },
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
  })

  it('refuses an asset id that is not one of our image assets', async () => {
    await expect(
      social().addPostAttachment({
        postId: 'post-ours',
        assetId: 'https://evil.example/x.jpg',
        alt: 'x',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
  })

  it('refuses an audio track from the gallery: its FILE is not an image (#1178)', async () => {
    // A well-formed Sanity file asset id, as an audio marketing asset holds:
    // our post, alt text, no crop — only the asset kind is wrong.
    await expect(
      social().addPostAttachment({
        postId: 'post-ours',
        assetId: 'file-3f7a1c9e0b2d4f6a8c1e3b5d7f9a1c3e5b7d9f1a-mp3',
        alt: 'x',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
  })

  it("refuses another conference's post before writing", async () => {
    await expect(
      social().addPostAttachment({
        postId: 'post-theirs',
        assetId: ASSET_ID,
        alt: 'x',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
  })
})

describe('social.addPostAttachmentFromAsset (#1163)', () => {
  it("copies an asset's image reference and alt text onto our post, without the foreign-reference check", async () => {
    const result = await social().addPostAttachmentFromAsset({
      postId: 'post-ours',
      marketingAssetId: 'asset-ours',
    })
    expect(result).toEqual({ key: 'att-new' })
    expect(h.readMarketingAssetForPost).toHaveBeenCalledWith(
      ORG_A,
      'asset-ours',
    )
    expect(h.addSocialPostAttachment).toHaveBeenCalledWith(
      'post-ours',
      CONF_A,
      {
        assetId: ORG_ASSET.imageAssetId,
        alt: ORG_ASSET.alt,
        hotspot: null,
        crop: null,
      },
      // The attach is compare-and-set on the asset as it was read.
      { heldBy: { id: 'asset-ours', rev: 'asset-rev-4' } },
    )
  })

  it("refuses another organization's asset exactly as a nonexistent one, reading neither", async () => {
    const refusal = async (marketingAssetId: string) => {
      const error = await social()
        .addPostAttachmentFromAsset({ postId: 'post-ours', marketingAssetId })
        .then(
          () => null,
          (e: unknown) => e as { code: string; message: string },
        )
      return error && { code: error.code, message: error.message }
    }
    const foreign = await refusal('asset-theirs')
    const missing = await refusal('asset-nowhere')
    expect(foreign).toEqual({
      code: 'NOT_FOUND',
      message: 'No marketingAsset with that id for this request',
    })
    expect(missing).toEqual(foreign)
    expect(h.readMarketingAssetForPost).not.toHaveBeenCalled()
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
  })

  it('refuses a draft or release copy of an asset with the same answer', async () => {
    await expect(
      social().addPostAttachmentFromAsset({
        postId: 'post-ours',
        marketingAssetId: 'drafts.asset-ours',
      }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'No marketingAsset with that id for this request',
    })
    expect(h.readMarketingAssetForPost).not.toHaveBeenCalled()
  })

  it("refuses another conference's post before the asset is read", async () => {
    await expect(
      social().addPostAttachmentFromAsset({
        postId: 'post-theirs',
        marketingAssetId: 'asset-ours',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.readMarketingAssetForPost).not.toHaveBeenCalled()
  })

  it('refuses a GIF, video or track the picker marks as not attachable yet', async () => {
    h.readMarketingAssetForPost.mockResolvedValue({
      ...ORG_ASSET,
      attachable: false,
    })
    await expect(
      social().addPostAttachmentFromAsset({
        postId: 'post-ours',
        marketingAssetId: 'asset-ours',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: "GIFs and videos can't be attached to a post yet.",
    })
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
  })

  it('refuses an asset whose Studio alt text is longer than a post may hold', async () => {
    h.readMarketingAssetForPost.mockResolvedValue({
      ...ORG_ASSET,
      alt: 'a'.repeat(1001),
    })
    await expect(
      social().addPostAttachmentFromAsset({
        postId: 'post-ours',
        marketingAssetId: 'asset-ours',
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message:
        "This asset's alt text is longer than 1000 characters. Shorten it in the asset gallery first.",
    })
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
    // At the limit it goes in.
    h.readMarketingAssetForPost.mockResolvedValue({
      ...ORG_ASSET,
      alt: 'a'.repeat(1000),
    })
    await social().addPostAttachmentFromAsset({
      postId: 'post-ours',
      marketingAssetId: 'asset-ours',
    })
    expect(h.addSocialPostAttachment).toHaveBeenCalledWith(
      'post-ours',
      CONF_A,
      expect.objectContaining({ alt: 'a'.repeat(1000) }),
      expect.anything(),
    )
  })

  it('refuses an asset without alt text, which a post cannot carry', async () => {
    h.readMarketingAssetForPost.mockResolvedValue({ ...ORG_ASSET, alt: ' ' })
    await expect(
      social().addPostAttachmentFromAsset({
        postId: 'post-ours',
        marketingAssetId: 'asset-ours',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(h.addSocialPostAttachment).not.toHaveBeenCalled()
  })

  it('answers an asset deleted or changed during the attach with CONFLICT', async () => {
    h.addSocialPostAttachment.mockResolvedValue({ refused: 'holder-changed' })
    await expect(
      social().addPostAttachmentFromAsset({
        postId: 'post-ours',
        marketingAssetId: 'asset-ours',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('reports a post deleted between the guard and the write as NOT_FOUND', async () => {
    h.addSocialPostAttachment.mockResolvedValue({ refused: 'post-gone' })
    await expect(
      social().addPostAttachmentFromAsset({
        postId: 'post-ours',
        marketingAssetId: 'asset-ours',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('social.updateVariant timing on a queued variant', () => {
  it('refuses to follow a post default that does not exist while scheduled', async () => {
    h.getSocialPostVariant.mockResolvedValue(
      variant({ status: 'scheduled', usesCustomTime: true }),
    )
    h.getSocialPostEditorInputs.mockResolvedValue({
      attachments: [],
      defaultScheduledAt: null,
    })
    await expect(
      social().updateVariant({
        variantId: 'variant-ours',
        rev: 'rev-7',
        body: 'x',
        link: null,
        attachments: [],
        timing: { mode: 'default' },
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/no default time/),
    })
    expect(h.updateSocialVariantContent).not.toHaveBeenCalled()
  })

  it('lets a draft follow a missing default (no time yet)', async () => {
    h.getSocialPostEditorInputs.mockResolvedValue({
      attachments: [],
      defaultScheduledAt: null,
      rev: 'post-rev-3',
    })
    await social().updateVariant({
      variantId: 'variant-ours',
      rev: 'rev-7',
      body: 'x',
      link: null,
      attachments: [],
      timing: { mode: 'default' },
    })
    expect(h.updateSocialVariantContent).toHaveBeenCalledWith(
      'variant-ours',
      expect.objectContaining({ scheduledAt: null, usesCustomTime: false }),
      expect.objectContaining({ ifRevision: 'rev-7' }),
    )
  })
})

/**
 * Spec §3.1 (#1134). The rule lives in the shared validator; what is proven
 * HERE is that the two write paths reach it WITH the request conference's
 * `domains[]` — a router that forgot them would accept the post and look
 * green, which is the whole failure mode.
 */
describe('LinkedIn: the link is the first comment', () => {
  const OURS =
    'https://cloudnativebergen.no/tickets?utm_source=linkedin&utm_medium=social&utm_campaign=earlyBird&utm_content=ticketsOpen%3Alinkedin'
  const withDomains = () =>
    h.getConferenceDomains.mockResolvedValue(['cloudnativebergen.no'])

  it('never reads the domains for a card platform: a Bluesky save cannot depend on, or fail with, that read', async () => {
    h.getConferenceDomains.mockRejectedValue(new Error('verification down'))
    h.getSocialPostVariant.mockResolvedValue(
      variant({
        platform: 'bluesky',
        body: `Tickets → https://cloudnativebergen.no/tickets`,
        link: 'https://cloudnativebergen.no/tickets',
      }),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).resolves.toMatchObject({ success: true })
    expect(h.getConferenceDomains).not.toHaveBeenCalled()
  })

  it('reads the domains UNCACHED by the resolved conference id, not from the cached conference', async () => {
    // The cached loader can hold a list edited in the hosted Studio for as
    // long as its tag lives. Here the cached conference carries a STALE list
    // with the domain removed, the live read still has it: the live one
    // decides. Also proves the rule never takes the id from the client.
    h.getConference.mockResolvedValue({
      conference: { _id: CONF_A, organization: { _ref: ORG_A }, domains: [] },
      domain: 'cloudnativebergen.no',
      error: null,
    })
    withDomains()
    h.getSocialPostVariant.mockResolvedValue(
      variant({ body: `Tickets are live → ${OURS}`, link: OURS }),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('first comment'),
    })
    expect(h.getConferenceDomains).toHaveBeenCalledWith(CONF_A)
  })

  const save = (body: string, link: string | null = null) =>
    social().updateVariant({
      variantId: 'variant-ours',
      rev: 'rev-7',
      body,
      link,
      attachments: [],
      timing: { mode: 'default' },
    })

  it('refuses to SCHEDULE a LinkedIn variant whose body links to our own site', async () => {
    withDomains()
    h.getSocialPostVariant.mockResolvedValue(
      variant({ body: `Tickets are live → ${OURS}`, link: OURS }),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('first comment'),
    })
    // The refusal is the rule's, not an absence: nothing was written.
    expect(h.transition).not.toHaveBeenCalled()
  })

  it('refuses to SAVE the same body, and names the URL to remove', async () => {
    withDomains()
    await expect(save(`Tickets are live → ${OURS}`)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(OURS),
    })
    expect(h.updateSocialVariantContent).not.toHaveBeenCalled()
  })

  it('accepts the same body on BLUESKY, and a LinkedIn body linking elsewhere', async () => {
    withDomains()
    h.getSocialPostVariant.mockResolvedValue(
      variant({
        platform: 'bluesky',
        body: `Tickets → https://cloudnativebergen.no/tickets`,
        link: 'https://cloudnativebergen.no/tickets',
      }),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).resolves.toMatchObject({ success: true })

    h.getSocialPostVariant.mockResolvedValue(
      variant({ body: 'Our friends at https://landscape.cncf.io have a map.' }),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).resolves.toMatchObject({ success: true })
  })

  it('has nothing to compare against when the conference lists no domains: the rule fails OPEN', async () => {
    // The default `h.getConference` fixture carries NO `domains`, which is
    // what a misconfigured tenant looks like. Deliberate: the rule is an
    // editorial constraint, not a tenancy boundary, and refusing a body it
    // cannot judge would block every save. Pinned so the choice is visible.
    h.getSocialPostVariant.mockResolvedValue(
      variant({ body: `Tickets are live → ${OURS}`, link: OURS }),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).resolves.toMatchObject({ success: true })
    // …and the SAME body is refused the moment the conference has the domain,
    // so this is the domains being empty, not the rule being absent.
    withDomains()
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('accepts a LinkedIn body that says the link is in the comments', async () => {
    withDomains()
    h.getSocialPostVariant.mockResolvedValue(
      variant({
        body: 'Tickets are live — link in the first comment.',
        link: OURS,
      }),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).resolves.toMatchObject({ success: true })
    await expect(
      save('Tickets are live — link in the first comment.', OURS),
    ).resolves.toMatchObject({ success: true })
  })
})

describe('validation sees the link the tick posts (#1143)', () => {
  const LONG =
    'https://cloudnativebergen.no/tickets?utm_source=bluesky&utm_medium=social&utm_campaign=cfp&utm_content=ticketsOpen%3Abluesky'
  const SHORT = 'https://cloudnativebergen.no/go/abc234'
  beforeEach(() => {
    h.getConference.mockResolvedValue({
      conference: {
        _id: CONF_A,
        organization: { _ref: ORG_A },
        domains: ['cloudnativebergen.no'],
      },
      domain: 'cloudnativebergen.no',
      error: null,
    })
  })

  it("scheduling a Task's variant validates its /go/<code> link with the long link as destination", async () => {
    const validate = vi.fn<(input: PublishInput) => ValidationIssue[]>(() => [])
    h.resolveAdapter.mockResolvedValue({ validate })
    h.getSocialPostVariant.mockResolvedValue(
      variant({ platform: 'bluesky', link: LONG, shortCode: 'abc234' }),
    )
    await social().scheduleVariant({ variantId: 'variant-ours' })
    expect(validate.mock.calls[0][0]).toMatchObject({
      link: SHORT,
      linkDestination: LONG,
    })
  })

  it('scheduling a Task variant that predates the field BACKFILLS its code, validates /go/<code> and persists the code (§2.2)', async () => {
    const validate = vi.fn<(input: PublishInput) => ValidationIssue[]>(() => [])
    h.resolveAdapter.mockResolvedValue({ validate })
    marketing.getTaskForVariant.mockResolvedValue('task-ours')
    h.getSocialPostVariant.mockResolvedValue(
      variant({ platform: 'bluesky', link: LONG, shortCode: null }),
    )
    // The conference already holds `abc234`: the mint must draw another.
    const tenancy = h.tenantRead.getMockImplementation()!
    h.tenantRead.mockImplementation(async (query: string, params) =>
      query.includes('defined(shortCode)')
        ? ['abc234']
        : tenancy(query, params),
    )

    await social().scheduleVariant({ variantId: 'variant-ours' })

    const written = h.transition.mock.calls[0][1].shortCode as string
    expect(normalizeShortCode(written)).toBe(written)
    expect(written).not.toBe('abc234')
    expect(h.transition.mock.calls[0][1]).toMatchObject({
      status: 'scheduled',
    })
    expect(h.transition.mock.calls[0][2]).toEqual({ ifRevision: 'rev-7' })
    expect(validate.mock.calls[0][0]).toMatchObject({
      link: `https://cloudnativebergen.no/go/${written}`,
      linkDestination: LONG,
    })
    expect(revalidateTag).toHaveBeenCalledWith(shortLinkIndexTag(CONF_A), {
      expire: 0,
    })
  })

  it('scheduling a Task variant that already has a code writes no code and keeps the index', async () => {
    h.resolveAdapter.mockResolvedValue({ validate: () => [] })
    marketing.getTaskForVariant.mockResolvedValue('task-ours')
    h.getSocialPostVariant.mockResolvedValue(
      variant({ platform: 'bluesky', link: LONG, shortCode: 'abc234' }),
    )
    await social().scheduleVariant({ variantId: 'variant-ours' })
    expect(h.transition.mock.calls[0][1]).not.toHaveProperty('shortCode')
    expect(revalidateTag).not.toHaveBeenCalled()
  })

  it('scheduling a standalone variant validates the link the organizer typed', async () => {
    const validate = vi.fn<(input: PublishInput) => ValidationIssue[]>(() => [])
    h.resolveAdapter.mockResolvedValue({ validate })
    const typed = 'https://example.org/x'
    h.getSocialPostVariant.mockResolvedValue(
      variant({ platform: 'bluesky', link: typed, shortCode: null }),
    )
    await social().scheduleVariant({ variantId: 'variant-ours' })
    const input = validate.mock.calls[0][0]
    expect(input.link).toBe(typed)
    expect(input).not.toHaveProperty('linkDestination')
    expect(h.transition.mock.calls[0][1]).not.toHaveProperty('shortCode')
  })

  it("refuses to schedule or save a Task's variant when the conference does not resolve, rather than validating the long link", async () => {
    const validate = vi.fn<(input: PublishInput) => ValidationIssue[]>(() => [])
    h.resolveAdapter.mockResolvedValue({ validate })
    // ONLY the short-link origin read fails (picked out by its caller on the
    // stack): every other read of the conference — the admin guard, the
    // tenancy guard — still resolves, so the refusal asserted below can come
    // from no other guard.
    const resolved = await h.getConference()
    h.getConference.mockImplementation(async () =>
      new Error().stack?.includes('currentShortLinkOrigin')
        ? {
            conference: null,
            domain: 'cloudnativebergen.no',
            error: new Error('Sanity down'),
          }
        : resolved,
    )
    h.getSocialPostVariant.mockResolvedValue(
      variant({ platform: 'bluesky', link: LONG, shortCode: 'abc234' }),
    )
    await expect(
      social().scheduleVariant({ variantId: 'variant-ours' }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Could not resolve the conference to build the short link',
    })
    expect(validate).not.toHaveBeenCalled()
    expect(h.transition).not.toHaveBeenCalled()

    marketing.getTaskForVariant.mockResolvedValue('task-ours')
    await expect(
      social().updateVariant({
        variantId: 'variant-ours',
        rev: 'rev-7',
        body: 'Tickets are live',
        link: null,
        attachments: [],
        timing: { mode: 'default' },
      }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Could not resolve the conference to build the short link',
    })
    expect(h.updateSocialVariantContent).not.toHaveBeenCalled()
  })

  it("saving a Task's variant from the posts table validates its /go/<code> link", async () => {
    marketing.getTaskForVariant.mockResolvedValue('task-ours')
    h.getSocialPostVariant.mockResolvedValue(
      variant({ platform: 'bluesky', link: LONG, shortCode: 'abc234' }),
    )
    await social().updateVariant({
      variantId: 'variant-ours',
      rev: 'rev-7',
      body: 'Tickets are live',
      link: 'https://ignored.example/typed',
      attachments: [],
      timing: { mode: 'default' },
    })
    expect(constraints.validate.mock.calls[0][1]).toMatchObject({
      link: SHORT,
      linkDestination: LONG,
    })
    // The stored link is still the LONG tagged URL.
    expect(h.updateSocialVariantContent.mock.calls[0][1].link).toBe(LONG)
  })
})

/**
 * SURFACE TRIPWIRE, as in `marketingAsset.test.ts`: a new mutation here must
 * decide which client ids it takes and how each is proven ours.
 */
describe('the social mutation surface is pinned', () => {
  it('lists every mutation', () => {
    const procedures = (
      socialRouter as unknown as {
        _def: { procedures: Record<string, { _def?: { type?: string } }> }
      }
    )._def.procedures
    const mutations = Object.entries(procedures)
      .filter(([, p]) => p._def?.type === 'mutation')
      .map(([path]) => path)
    expect(mutations.sort()).toMatchSnapshot()
  })
})
