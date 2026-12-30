/**
 * @vitest-environment node
 *
 * DUAL-ROLE tenant isolation for the proposal router (S1 follow-up, PR #984).
 *
 * The persona is the exact actor `withOrgOrganizer`'s contract names: one
 * person who is an ORGANIZER of org A and a SPEAKER at tenant B, making
 * requests on org A's domain. `getProposal`'s owner-∨-organizer read admits
 * their OWN tenant-B proposal through the OWNER arm — and that read success
 * must never be mistaken for organizer privilege over the document:
 *
 *  - `getById` / `admin.getById` must not hand them tenant B's confidential
 *    reviews (admin surface: NOT_FOUND outright, as before S1);
 *  - `action` must not let the org-A organizer bit accept/reject their own
 *    tenant-B proposal (cross-tenant self-acceptance), while owner transitions
 *    (withdraw) stay available;
 *  - `admin.submitReview` must not write a review into tenant B's conference.
 *
 * REAL routers, REAL middlewares, REAL GROQ: only the Sanity clients are
 * mocked, and every data read evaluates the module's actual query through
 * `groq-js` over a two-tenant dataset (the domain-conference read is canned,
 * exactly as `message.reads.test.ts` does).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('next/headers', () => ({
  headers: async () => new Map([['host', 'a.test']]),
}))
vi.mock('next/cache', () => ({
  cacheTag: () => {},
  cacheLife: () => {},
  revalidateTag: () => {},
}))

const { fetchMock, patchCalls, createCalls } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  patchCalls: [] as { id: string; fields: Record<string, unknown> }[],
  createCalls: [] as Record<string, unknown>[],
}))

vi.mock('@/lib/sanity/client', () => {
  const patchChain = (id: string) => {
    const fields: Record<string, unknown> = {}
    const chain = {
      set: (data: Record<string, unknown>) => {
        Object.assign(fields, data)
        return chain
      },
      unset: () => chain,
      setIfMissing: () => chain,
      append: () => chain,
      commit: async () => {
        patchCalls.push({ id, fields })
        // As Sanity does: the whole stored document, patched.
        return { ...DATASET.find((d) => d._id === id), _id: id, ...fields }
      },
    }
    return chain
  }
  return {
    clientRead: { fetch: (...a: unknown[]) => fetchMock(...a) },
    clientReadUncached: { fetch: (...a: unknown[]) => fetchMock(...a) },
    clientReadCached: { fetch: (...a: unknown[]) => fetchMock(...a) },
    clientWrite: {
      fetch: (...a: unknown[]) => fetchMock(...a),
      patch: (id: string) => patchChain(id),
      create: async (doc: Record<string, unknown>) => {
        createCalls.push(doc)
        return { _id: 'rev-new', ...doc }
      },
    },
  }
})

const { transferMock, createInvitationMock, sendInvitationMock } = vi.hoisted(
  () => ({
    transferMock: vi.fn(),
    createInvitationMock: vi.fn(),
    sendInvitationMock: vi.fn(),
  }),
)
vi.mock('@/lib/attachment/blob', () => ({
  transferBlobToSanity: transferMock,
}))
vi.mock('@/lib/cospeaker/server', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCoSpeakerInvitation: createInvitationMock,
  sendInvitationEmail: sendInvitationMock,
}))

import { parse, evaluate } from 'groq-js'
import { proposalRouter } from './proposal'
import { Action, Audience, Format, Language, Level } from '@/lib/proposal/types'
import type { Context } from '@/server/trpc'

const ref = (id: string) => ({ _type: 'reference', _ref: id })

/** Org A's domain conference — what `a.test` resolves to. */
const DOMAIN_CONFERENCE = {
  _id: 'conf-A',
  title: 'Conf A',
  organization: { _ref: 'org-A' },
  domains: ['a.test'],
}

const RECORDING = {
  _key: 'rec-1',
  _type: 'urlAttachment',
  url: 'https://video.test/rec',
  attachmentType: 'recording',
}

const DATASET = [
  { _id: 'org-A', _type: 'organization', name: 'Org A' },
  { _id: 'org-B', _type: 'organization', name: 'Org B' },
  { _id: 'conf-A', _type: 'conference', organization: ref('org-A') },
  { _id: 'conf-B', _type: 'conference', organization: ref('org-B') },
  // An earlier edition of org A; its domain was released on createEdition.
  { _id: 'conf-A-old', _type: 'conference', organization: ref('org-A') },
  {
    _id: 'talk-A-old',
    _type: 'talk',
    title: 'Last year',
    status: 'confirmed',
    format: 'presentation_40',
    conference: ref('conf-A-old'),
    speakers: [ref('sp-other')],
  },
  {
    _id: 'inv-old',
    _type: 'coSpeakerInvitation',
    status: 'pending',
    invitedEmail: 'new@x.test',
    proposal: ref('talk-A-old'),
    conference: ref('conf-A-old'),
    expiresAt: '2999-01-01T00:00:00Z',
  },
  { _id: 'sp-dual', _type: 'speaker', name: 'Dual Role', email: 'd@x.test' },
  { _id: 'sp-other', _type: 'speaker', name: 'Other', email: 'o@x.test' },
  {
    _id: 'talk-A',
    _type: 'talk',
    title: 'Org A talk',
    status: 'submitted',
    format: 'presentation_40',
    conference: ref('conf-A'),
    speakers: [ref('sp-other')],
    attachments: [RECORDING],
  },
  // The dual-role caller's OWN proposal at tenant B.
  {
    _id: 'talk-B',
    _type: 'talk',
    title: 'Own talk at tenant B',
    status: 'submitted',
    conference: ref('conf-B'),
    speakers: [ref('sp-dual')],
    attachments: [RECORDING],
  },
  // The caller's own DRAFT at tenant B (#249 follow-up).
  {
    _id: 'talk-B-draft',
    _type: 'talk',
    title: 'Own draft at tenant B',
    status: 'draft',
    conference: ref('conf-B'),
    speakers: [ref('sp-dual')],
  },
  {
    _id: 'rev-A',
    _type: 'review',
    proposal: ref('talk-A'),
    reviewer: ref('sp-other'),
    comment: 'org-A internal review',
    score: { content: 3, relevance: 3, speaker: 3 },
  },
  // Tenant B's confidential review of the caller's own talk.
  {
    _id: 'rev-B',
    _type: 'review',
    proposal: ref('talk-B'),
    reviewer: ref('sp-other'),
    comment: 'SECRET tenant-B review',
    score: { content: 1, relevance: 2, speaker: 3 },
  },
]

/** ORGANIZER of org A ∧ SPEAKER at tenant B — the dual-role caller. */
function dualRoleCtx(): Context {
  const speaker = {
    _id: 'sp-dual',
    name: 'Dual Role',
    email: 'd@x.test',
    organizerOrgIds: ['org-A'],
  }
  const session = { speaker, user: { email: 'd@x.test' } }
  return {
    req: {},
    session,
    speaker,
    user: session.user,
  } as unknown as Context
}

const caller = () => proposalRouter.createCaller(dualRoleCtx())

/** A plain speaker who owns talk-A, the domain conference's talk. */
function ownerOfTalkA() {
  const speaker = {
    _id: 'sp-other',
    name: 'Other',
    email: 'o@x.test',
    organizerOrgIds: [],
  }
  const session = { speaker, user: { email: 'o@x.test' } }
  return proposalRouter.createCaller({
    req: {},
    session,
    speaker,
    user: session.user,
  } as unknown as Context)
}

beforeEach(() => {
  vi.clearAllMocks()
  patchCalls.length = 0
  createCalls.length = 0
  fetchMock.mockImplementation(
    async (query: string, params: Record<string, unknown> = {}) => {
      if (query.includes('_type == "conference" && ($domain in domains')) {
        return DOMAIN_CONFERENCE
      }
      return await (
        await evaluate(parse(query), { dataset: DATASET, params })
      ).get()
    },
  )
})

describe('dual-role organizer ∧ foreign-tenant speaker (owner arm ≠ organizer privilege)', () => {
  it('getById serves their own tenant-B proposal WITHOUT tenant B’s reviews', async () => {
    const proposal = await caller().getById({ id: 'talk-B' })

    expect(proposal).toMatchObject({ _id: 'talk-B' })
    expect(proposal.reviews ?? []).toEqual([])
    expect(JSON.stringify(proposal)).not.toContain('SECRET')
  })

  it('admin.getById answers NOT_FOUND for the foreign-tenant own proposal (as main did)', async () => {
    await expect(
      caller().admin.getById({ id: 'talk-B' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('admin.getById still serves the REQUEST org’s proposal, reviews included', async () => {
    const proposal = await caller().admin.getById({ id: 'talk-A' })

    expect(proposal).toMatchObject({ _id: 'talk-A' })
    expect(proposal.reviews?.map((r) => r._id)).toEqual(['rev-A'])
  })

  it('action refuses organizer transitions on the foreign own proposal — no cross-tenant self-acceptance', async () => {
    // The read SUCCEEDS (owner arm) — the refusal must be the state machine
    // denying an organizer-only transition, not a failed fetch.
    await expect(
      caller().action({ id: 'talk-B', action: Action.accept, notify: false }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('Invalid action accept'),
    })
    expect(patchCalls).toEqual([])
  })

  it('action keeps OWNER transitions on their own foreign proposal (withdraw)', async () => {
    const result = await caller().action({
      id: 'talk-B',
      action: Action.withdraw,
      notify: false,
      reason: 'Cannot attend after all',
    })

    expect(result.proposalStatus).toBe('withdrawn')
    expect(patchCalls.map((p) => p.id)).toEqual(['talk-B'])
    expect(patchCalls[0].fields).toMatchObject({ status: 'withdrawn' })
  })

  it('action refuses to submit their own draft at another tenant from this host', async () => {
    // CFP window and late link are judged against the HOST conference, so a
    // foreign draft must not be promoted here at all.
    await expect(
      caller().action({
        id: 'talk-B-draft',
        action: Action.submit,
        notify: false,
      }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This proposal belongs to another conference',
    })
    expect(patchCalls).toEqual([])
  })

  it('admin.submitReview refuses to write a review into the foreign tenant', async () => {
    await expect(
      caller().admin.submitReview({
        id: 'talk-B',
        comment: 'sneaky',
        score: { content: 5, relevance: 5, speaker: 5 },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(createCalls).toEqual([])
  })

  it('admin.submitReview still reviews the REQUEST org’s proposals', async () => {
    const review = await caller().admin.submitReview({
      id: 'talk-A',
      comment: 'solid',
      score: { content: 4, relevance: 4, speaker: 4 },
    })

    expect(review).toMatchObject({ _id: 'rev-new' })
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]).toMatchObject({
      proposal: { _ref: 'talk-A' },
      conference: { _ref: 'conf-A' },
      reviewer: { _ref: 'sp-dual' },
    })
  })
})

describe('updateAttachments keeps the recording-deletion rule of deleteAttachment', () => {
  it('puts back a stored recording a speaker left out', async () => {
    await caller().updateAttachments({ id: 'talk-B', attachments: [] })
    expect(patchCalls[0].fields.attachments).toEqual([RECORDING])
  })

  it('refuses a NEW recording from a speaker and writes nothing', async () => {
    await expect(
      caller().updateAttachments({
        id: 'talk-B',
        attachments: [{ ...RECORDING, _key: 'rec-new' } as never],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(patchCalls).toEqual([])
  })

  it('drops duplicate keys, keeping the first', async () => {
    const slides = {
      _key: 's-1',
      _type: 'urlAttachment' as const,
      url: 'https://slides.test/a',
      attachmentType: 'slides' as const,
    }
    await caller().updateAttachments({
      id: 'talk-A',
      attachments: [slides, { ...slides, url: 'https://slides.test/b' }],
    })
    expect(patchCalls[0].fields.attachments).toEqual([slides])
  })

  it('keeps the stored recording when a speaker sends an altered copy', async () => {
    await caller().updateAttachments({
      id: 'talk-B',
      attachments: [
        { ...RECORDING, url: 'https://evil.test/x' } as typeof RECORDING & {
          _type: 'urlAttachment'
          attachmentType: 'recording'
        },
      ],
    })
    expect(patchCalls[0].fields.attachments).toEqual([RECORDING])
  })

  it('lets an organizer of the proposal’s org remove a recording', async () => {
    await caller().updateAttachments({ id: 'talk-A', attachments: [] })
    expect(patchCalls.map((p) => p.id)).toEqual(['talk-A'])
    expect(patchCalls[0].fields.attachments).toEqual([])
  })
})

describe('speaker writes to a talk go through the domain conference only', () => {
  beforeEach(() => {
    transferMock.mockResolvedValue({ asset: { _id: 'file-1' }, error: null })
    createInvitationMock.mockImplementation(async (i: object) => ({
      _id: 'inv-1',
      token: 'secret',
      ...i,
    }))
    sendInvitationMock.mockResolvedValue(true)
  })

  const upload = (id: string) => ({
    id,
    blobUrl: 'https://blob.test/f.pdf',
    filename: 'f.pdf',
    attachmentType: 'slides' as const,
  })

  it('uploadAttachment refuses the caller’s own talk from another org’s domain', async () => {
    await expect(
      caller().uploadAttachment(upload('talk-B')),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(transferMock).not.toHaveBeenCalled()
    expect(patchCalls).toEqual([])
  })

  it('uploadAttachment still works for the owner on the right domain', async () => {
    await ownerOfTalkA().uploadAttachment(upload('talk-A'))
    expect(patchCalls.map((p) => p.id)).toEqual(['talk-A'])
  })

  it('uploadAttachment lets the owner upload to an earlier edition of the same org', async () => {
    await ownerOfTalkA().uploadAttachment(upload('talk-A-old'))
    expect(patchCalls.map((p) => p.id)).toEqual(['talk-A-old'])
  })

  it('uploadAttachment refuses a recording from a speaker', async () => {
    await expect(
      ownerOfTalkA().uploadAttachment({
        ...upload('talk-A'),
        attachmentType: 'recording',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(transferMock).not.toHaveBeenCalled()
    expect(patchCalls).toEqual([])
  })

  it('invitation.resend refuses an invitation for another conference’s talk', async () => {
    await expect(
      ownerOfTalkA().invitation.resend({ invitationId: 'inv-old' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(sendInvitationMock).not.toHaveBeenCalled()
    expect(patchCalls).toEqual([])
  })

  it('invitation.send refuses the caller’s own talk from another conference’s domain', async () => {
    await expect(
      caller().invitation.send({
        proposalId: 'talk-B',
        invitedEmail: 'new@x.test',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(createInvitationMock).not.toHaveBeenCalled()
    expect(sendInvitationMock).not.toHaveBeenCalled()
  })

  it('invitation.send still works for the owner on the right domain', async () => {
    await ownerOfTalkA().invitation.send({
      proposalId: 'talk-A',
      invitedEmail: 'new@x.test',
    })
    expect(createInvitationMock).toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: 'talk-A', conferenceId: 'conf-A' }),
    )
    expect(sendInvitationMock).toHaveBeenCalled()
  })
})

describe('talk changes return only what their callers use', () => {
  const SLIDES = {
    _key: 's-1',
    _type: 'urlAttachment' as const,
    url: 'https://slides.test/a',
    attachmentType: 'slides' as const,
  }
  const talkA = DATASET.find((d) => d._id === 'talk-A') as Record<
    string,
    unknown
  >
  const before = { ...talkA }

  // A complete confirmed talk without the optional fields (capacity, video,
  // prerequisites, outline).
  beforeEach(() => {
    Object.assign(talkA, {
      status: 'confirmed',
      description: [
        {
          _type: 'block',
          _key: 'b',
          style: 'normal',
          markDefs: [],
          children: [{ _type: 'span', _key: 's', text: 'Text', marks: [] }],
        },
      ],
      language: 'english',
      level: 'beginner',
      audiences: ['developer'],
      tos: true,
      topics: [ref('topic-1')],
      attachments: [RECORDING, SLIDES],
    })
    DATASET.push({ _id: 'topic-1', _type: 'topic', title: 'T' } as never)
  })
  afterEach(() => {
    DATASET.pop()
    for (const key of Object.keys(talkA)) delete talkA[key]
    Object.assign(talkA, before)
  })

  it('update returns the id, and writes only the fields it was sent', async () => {
    const data = {
      title: 'New',
      description: talkA.description as never[],
      language: Language.english,
      format: Format.presentation_40,
      level: Level.beginner,
      audiences: [Audience.developer],
      topics: [ref('topic-1') as never],
      tos: true,
    }
    expect(await ownerOfTalkA().update({ id: 'talk-A', data })).toEqual({
      _id: 'talk-A',
    })
    expect(patchCalls).toEqual([
      { id: 'talk-A', fields: { ...data, topics: [expect.anything()] } },
    ])
  })

  it('uploadAttachment returns the asset and all the attachments', async () => {
    transferMock.mockResolvedValue({ asset: { _id: 'file-1' }, error: null })
    const { proposal, asset } = await ownerOfTalkA().uploadAttachment({
      id: 'talk-A',
      blobUrl: 'https://blob.test/f.pdf',
      filename: 'f.pdf',
      attachmentType: 'slides',
    })
    expect(asset).toEqual({ _id: 'file-1' })
    expect(proposal).toEqual({
      _id: 'talk-A',
      attachments: [
        RECORDING,
        SLIDES,
        expect.objectContaining({ filename: 'f.pdf' }),
      ],
    })
  })

  it('uploadAttachment returns the same shape for a file already attached', async () => {
    const attached = {
      _key: 'f-1',
      _type: 'fileAttachment',
      file: { _type: 'file', asset: ref('file-1') },
      filename: 'f.pdf',
      attachmentType: 'slides',
    }
    talkA.attachments = [attached]
    transferMock.mockResolvedValue({ asset: { _id: 'file-1' }, error: null })
    const { proposal } = await ownerOfTalkA().uploadAttachment({
      id: 'talk-A',
      blobUrl: 'https://blob.test/f.pdf',
      filename: 'f.pdf',
      attachmentType: 'slides',
    })
    expect(proposal).toEqual({ _id: 'talk-A', attachments: [attached] })
    expect(patchCalls).toEqual([])
  })

  it('updateAttachments returns the id and the attachments', async () => {
    expect(
      await ownerOfTalkA().updateAttachments({
        id: 'talk-A',
        attachments: [RECORDING as never, { ...SLIDES, title: 'Slides' }],
      }),
    ).toEqual({
      _id: 'talk-A',
      attachments: [RECORDING, { ...SLIDES, title: 'Slides' }],
    })
  })

  it('deleteAttachment returns the id and the attachments left', async () => {
    expect(
      await ownerOfTalkA().deleteAttachment({
        id: 'talk-A',
        attachmentKey: 's-1',
      }),
    ).toEqual({ _id: 'talk-A', attachments: [RECORDING] })
  })
})
