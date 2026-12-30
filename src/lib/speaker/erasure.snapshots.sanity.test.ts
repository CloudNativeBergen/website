/**
 * @vitest-environment node
 *
 * Speaker erasure and the talk profile snapshot (#2078, #2120), on the STORED
 * DOCUMENTS of `versionedSanityStore`: the queries run through groq-js, and
 * the merge and erasure transactions are built by the real `@sanity/client`
 * and applied with `@sanity/mutator`, revision guards included.
 * `releases::all()` is answered here, as production answers it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VersionedSanityStore } from '../../../__tests__/helpers/versionedSanityStore'

type Doc = Record<string, unknown> & { _id: string }
type Fetch = (
  query: string,
  params?: Record<string, unknown>,
  options?: Record<string, unknown>,
) => Promise<unknown>
interface Writer {
  fetch: Fetch
  [key: string]: unknown
}

const h = vi.hoisted(() => ({
  store: null as null | VersionedSanityStore,
  releases: [] as { name: string; state: string }[],
  releasesFail: false,
  /** Queries holding this text answer null, as a failed read can. */
  nullFor: null as null | string,
}))

vi.mock('@/lib/sanity/client', async () => {
  const { createVersionedSanityStore } =
    await import('../../../__tests__/helpers/versionedSanityStore')
  h.store = createVersionedSanityStore()
  const { clientWrite } = h.store.clients as {
    clientWrite: Writer & { withConfig: (c: { apiVersion: string }) => Writer }
  }
  return {
    ...h.store.clients,
    clientWrite: {
      ...clientWrite,
      withConfig: (c: { apiVersion: string }) => {
        const writer = clientWrite.withConfig(c)
        const fetch: Fetch = async (query, params, options) => {
          if (h.nullFor && query.includes(h.nullFor)) return null
          if (!query.includes('releases::all()')) {
            return writer.fetch(query, params, options)
          }
          if (h.releasesFail) throw new Error('503 releases unavailable')
          return h.releases.map((r) => ({
            _id: `_.releases.${r.name}`,
            state: r.state,
          }))
        }
        return { ...writer, fetch }
      },
    },
  }
})

import { eraseSpeakerInPlace, verifySpeakerErasure } from './erasure'
import { mergeSpeakers } from './merge'

const store = () => h.store!
const ADA = 'spkada0001'
const DUP = 'spkdup0002'
const BOB = 'spkbob0003'
const GONE = 'spkgone004'

/** What an erasure leaves of a merge with DUP until no snapshot is found. */
const BARE_TRAIL = [{ _key: DUP, _type: 'speakerMergeRecord', loserId: DUP }]

const ref = (id: string, key?: string) => ({
  _type: 'reference',
  _ref: id,
  ...(key && { _key: key }),
})

const speaker = (id: string, extra: object = {}): Doc => ({
  _id: id,
  _type: 'speaker',
  _rev: `rev-${id}`,
  name: `Name ${id}`,
  email: `${id}@example.com`,
  slug: { _type: 'slug', current: id },
  ...extra,
})

/** What cfp writes; `owner` undefined is a snapshot with no reference. */
const snapshot = (owner?: string) => ({
  ...(owner && { speaker: { ...ref(owner), _weak: true } }),
  name: `Snapshot of ${owner ?? 'nobody'}`,
  bio: 'A biography',
  links: ['https://example.com/profile'],
  photoKey: 'photo-key',
  takenAt: '2026-01-01T00:00:00.000Z',
})

const talk = (id: string, speakers: string[], extra: object = {}): Doc => ({
  _id: id,
  _type: 'talk',
  _rev: `rev-${id}`,
  conference: ref('conf-1'),
  status: 'confirmed',
  title: `Title of ${id}`,
  speakers: speakers.map((s, i) => ref(s, `k${i}`)),
  ...extra,
})

const seed = (...docs: Doc[]) =>
  store().reset([
    { _id: 'conf-1', _type: 'conference', title: 'Conf' },
    speaker(ADA),
    speaker(BOB),
    ...docs,
  ])

const erase = () =>
  eraseSpeakerInPlace({
    speakerId: ADA,
    actor: 'op',
    waitForInFlightSubmits: async () => {},
  })

const snapshotOf = (id: string) => store().doc(id)?.speakerSnapshot

beforeEach(() => {
  h.releases = []
  h.releasesFail = false
  h.nullFor = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('erasing the talk profile snapshot', () => {
  it('clears it on the published talk, the draft and a release copy, and a second run writes nothing', async () => {
    h.releases = [{ name: 'rel', state: 'active' }]
    const ids = ['talk-1', 'drafts.talk-1', 'versions.rel.talk-1']
    seed(
      ...ids.map((id) => talk(id, [ADA], { speakerSnapshot: snapshot(ADA) })),
    )

    const result = await erase()

    expect(result.err).toBeNull()
    for (const id of ids) {
      expect(store().doc(id)?.title).toBe('Title of ' + id)
      expect(snapshotOf(id)).toBeUndefined()
    }
    expect(result.verification).toMatchObject({
      clean: true,
      residual: {
        talkSnapshots: 0,
        talkSnapshotIds: [],
        talkSnapshotsUnlisted: 0,
      },
    })

    const commits = store().commits.length
    const again = await erase()
    expect(again.plan?.noop).toBe(true)
    expect(again.verification?.clean).toBe(true)
    expect(store().commits.length).toBe(commits)
  })

  it('says committed when a step after the commit throws', async () => {
    seed(talk('talk-1', [ADA], { feedbackCode: 'CODE01' }))

    const result = await eraseSpeakerInPlace({
      speakerId: ADA,
      actor: 'op',
      waitForInFlightSubmits: async () => {
        throw new Error('late')
      },
    })

    expect(store().doc(ADA)?.name).toBe('Deleted speaker')
    expect(result.err?.message).toBe('late')
    expect(result.committed).toBe(true)
    expect(result.outcomeUnknown).toBe(false)
  })

  it("leaves a co-speaker's snapshot untouched, and is clean with it there", async () => {
    seed(talk('talk-1', [BOB, ADA], { speakerSnapshot: snapshot(BOB) }))

    const result = await erase()

    expect(result.err).toBeNull()
    expect(snapshotOf('talk-1')).toEqual(snapshot(BOB))
    expect(store().doc('talk-1')?._rev).toBe('rev-talk-1')
    expect(result.verification?.clean).toBe(true)
  })

  it('patches a talk once when it holds a snapshot, a ticket and a Feedback Code', async () => {
    seed(
      talk('talk-1', [ADA], {
        speakerSnapshot: snapshot(ADA),
        feedbackCode: 'CODE01',
        issuedSpeakerTickets: [
          { _key: 't1', speakerId: ADA, email: `${ADA}@example.com` },
        ],
      }),
    )

    const result = await erase()

    expect(result.err).toBeNull()
    expect(
      store().commits[0].filter((m) => 'patch' in m && m.patch.id === 'talk-1'),
    ).toHaveLength(1)
    expect(store().doc('talk-1')).toMatchObject({ issuedSpeakerTickets: [] })
    expect(snapshotOf('talk-1')).toBeUndefined()
    expect(store().doc('talk-1')?.feedbackCode).toBeUndefined()
    expect(result.verification?.clean).toBe(true)
  })
})

describe('merge, then erase', () => {
  const merge = () =>
    mergeSpeakers({ survivorId: ADA, loserId: DUP, actor: { _id: BOB } })

  it('clears the snapshot the merge moved to the survivor', async () => {
    seed(
      speaker(DUP),
      talk('talk-1', [DUP, BOB], { speakerSnapshot: snapshot(DUP) }),
      talk('drafts.talk-1', [DUP, BOB], { speakerSnapshot: snapshot(DUP) }),
    )

    expect((await merge()).err).toBeNull()
    expect(snapshotOf('talk-1')).toMatchObject({ speaker: { _ref: ADA } })

    const result = await erase()

    expect(result.err).toBeNull()
    expect(snapshotOf('talk-1')).toBeUndefined()
    expect(snapshotOf('drafts.talk-1')).toBeUndefined()
    expect(result.verification?.clean).toBe(true)
  })

  it('clears a release copy the merge could not see, though it still names the deleted duplicate', async () => {
    h.releases = [{ name: 'rel', state: 'active' }]
    // The only version, and its snapshot is its only tie to the person: only
    // the survivor's merge trail leads here.
    seed(
      speaker(DUP),
      talk('versions.rel.talk-1', [BOB], { speakerSnapshot: snapshot(DUP) }),
    )

    expect((await merge()).err).toBeNull()
    expect(store().doc(DUP)).toBeUndefined()
    expect(snapshotOf('versions.rel.talk-1')).toMatchObject({
      speaker: { _ref: DUP },
    })

    const result = await erase()

    expect(result.err).toBeNull()
    expect(snapshotOf('versions.rel.talk-1')).toBeUndefined()
    expect(result.verification?.clean).toBe(true)
  })

  it.each([
    ['its release is locked', [{ name: 'rel', state: 'scheduled' }], false],
    ['releases cannot be listed', [], true],
  ])(
    'holds such a copy when %s, and a re-run still finds and clears it',
    async (_, releases, releasesFail) => {
      h.releases = releases
      h.releasesFail = releasesFail
      seed(
        speaker(DUP),
        talk('versions.rel.talk-1', [BOB], { speakerSnapshot: snapshot(DUP) }),
      )
      expect((await merge()).err).toBeNull()

      const result = await erase()

      expect(result.err).toBeNull()
      // Only the opaque id is left of the trail while the copy is held.
      expect(store().doc(ADA)?.mergedWith).toEqual(BARE_TRAIL)
      expect(result.verification).toMatchObject({
        clean: false,
        residual: releasesFail
          ? { talkSnapshotsUnlisted: 1 }
          : { talkSnapshotIds: ['versions.rel.talk-1'] },
      })
      // A standalone check, and a repeat, change and hide nothing.
      expect((await verifySpeakerErasure(ADA))?.clean).toBe(false)
      expect((await erase()).plan?.noop).toBe(true)

      h.releases = [{ name: 'rel', state: 'active' }]
      h.releasesFail = false
      const rerun = await erase()

      expect(rerun.err).toBeNull()
      expect(snapshotOf('versions.rel.talk-1')).toBeUndefined()
      expect(store().doc(ADA)?.mergedWith).toBeUndefined()
      expect(rerun.verification?.clean).toBe(true)
    },
  )

  it('counts one put back under the duplicate during the run', async () => {
    h.releases = [{ name: 'rel', state: 'active' }]
    const copy = talk('versions.rel.talk-1', [BOB], {
      speakerSnapshot: snapshot(DUP),
    })
    seed(speaker(DUP), copy)
    expect((await merge()).err).toBeNull()
    store().afterNextCommit(() => store().put(copy))

    const result = await erase()

    expect(result.err).toBeNull()
    // Only this id leads a re-run to the copy.
    expect(store().doc(ADA)?.mergedWith).toEqual(BARE_TRAIL)
    expect(result.verification).toMatchObject({
      clean: false,
      residual: { talkSnapshotIds: ['versions.rel.talk-1'] },
    })
    expect((await verifySpeakerErasure(ADA))?.clean).toBe(false)

    const rerun = await erase()

    expect(rerun.err).toBeNull()
    expect(snapshotOf('versions.rel.talk-1')).toBeUndefined()
    expect(store().doc(ADA)?.mergedWith).toBeUndefined()
    expect(rerun.verification?.clean).toBe(true)
  })

  it('counts it even when a parallel run dropped the merged ids meanwhile', async () => {
    h.releases = [{ name: 'rel', state: 'active' }]
    const copy = talk('versions.rel.talk-1', [BOB], {
      speakerSnapshot: snapshot(DUP),
    })
    seed(speaker(DUP), copy)
    expect((await merge()).err).toBeNull()
    store().afterNextCommit(() => {
      const doc = store().doc(ADA)!
      store().put({ ...doc, _rev: 'rev-parallel', mergedWith: undefined })
      store().put(copy)
    })

    expect((await erase()).verification).toMatchObject({
      clean: false,
      residual: { talkSnapshotIds: ['versions.rel.talk-1'] },
    })
  })

  it('is not CLEAN while the merged ids cannot be dropped, and a re-run drops them', async () => {
    seed(speaker(DUP), talk('talk-1', [DUP]))
    expect((await merge()).err).toBeNull()
    store().afterNextCommit(() => store().failPatchesOf(ADA))

    const result = await erase()

    expect(result.err).toBeNull()
    expect(store().doc(ADA)?.mergedWith).toEqual(BARE_TRAIL)
    expect(result.verification).toMatchObject({
      clean: false,
      residual: { speakerFields: ['mergedWith'], talkSnapshots: 0 },
    })

    store().allowPatchesOf(ADA)
    const rerun = await erase()

    expect(rerun.committed).toBe(true)
    expect(store().doc(ADA)?.mergedWith).toBeUndefined()
    expect(rerun.verification?.clean).toBe(true)
    // Finished: a third run writes nothing.
    const commits = store().commits.length
    expect((await erase()).committed).toBe(false)
    expect(store().commits.length).toBe(commits)
  })

  it('keeps the merged ids when the speaker changed after the verification read them', async () => {
    seed(speaker(DUP), talk('talk-1', [DUP]))
    expect((await merge()).err).toBeNull()
    const late = { _key: GONE, _type: 'speakerMergeRecord', loserId: GONE }
    store().afterNextCommit(() =>
      // Runs before the erasure's next write, which is the drop.
      store().beforeNextCommit(() => {
        const doc = store().doc(ADA)!
        store().put({
          ...doc,
          _rev: 'rev-late-merge',
          mergedWith: [...(doc.mergedWith as object[]), late],
        })
      }),
    )

    const result = await erase()

    expect(store().doc(ADA)?.mergedWith).toEqual([...BARE_TRAIL, late])
    expect(result.verification?.clean).toBe(false)
  })

  it('leaves a snapshot that names a duplicate merged into the CO-SPEAKER', async () => {
    h.releases = [{ name: 'rel', state: 'active' }]
    seed(
      speaker(BOB, { mergedWith: [{ _key: 'm', loserId: GONE }] }),
      talk('versions.rel.talk-1', [ADA, BOB], {
        speakerSnapshot: snapshot(GONE),
      }),
    )

    const result = await erase()

    expect(result.err).toBeNull()
    expect(snapshotOf('versions.rel.talk-1')).toEqual(snapshot(GONE))
    expect(result.verification?.clean).toBe(true)
  })
})

describe('a snapshot that names nobody', () => {
  it.each([
    ['has no speaker reference', undefined],
    ['names a speaker that is gone', GONE],
  ])('is cleared when it %s and the subject speaks alone', async (_, owner) => {
    seed(talk('talk-1', [ADA], { speakerSnapshot: snapshot(owner) }))

    const result = await erase()

    expect(result.err).toBeNull()
    expect(snapshotOf('talk-1')).toBeUndefined()
    expect(result.verification?.clean).toBe(true)
  })

  it.each([
    ['has no speaker reference', undefined],
    ['names a speaker that is gone', GONE],
  ])(
    'is kept, reported and never CLEAN when it %s and there is a co-speaker',
    async (_, owner) => {
      seed(talk('talk-1', [ADA, BOB], { speakerSnapshot: snapshot(owner) }))

      const result = await erase()

      expect(result.err).toBeNull()
      expect(snapshotOf('talk-1')).toEqual(snapshot(owner))
      expect(result.plan?.snapshotsHeld.map((x) => x.id)).toEqual(['talk-1'])
      expect(result.verification).toMatchObject({
        clean: false,
        residual: { talkSnapshots: 1, talkSnapshotIds: ['talk-1'] },
      })
    },
  )
})

describe('a snapshot that names nobody, on a talk whose versions differ', () => {
  it('is kept when the co-speaker is on another version only', async () => {
    seed(
      talk('talk-1', [ADA], { speakerSnapshot: snapshot() }),
      talk('drafts.talk-1', [ADA, BOB]),
    )

    const result = await erase()

    expect(result.err).toBeNull()
    expect(snapshotOf('talk-1')).toEqual(snapshot())
    expect(result.verification?.residual.talkSnapshotIds).toEqual(['talk-1'])
  })

  it('is kept when the releases, where a co-speaker may be, cannot be listed', async () => {
    seed(
      talk('talk-1', [ADA], { speakerSnapshot: snapshot() }),
      talk('versions.rel.talk-1', [ADA, BOB]),
    )
    h.releasesFail = true

    const result = await erase()

    expect(result.err).toBeNull()
    expect(snapshotOf('talk-1')).toEqual(snapshot())
    expect(result.verification?.clean).toBe(false)
  })

  it('is kept when no version lists a speaker', async () => {
    // Something other than `speakers` leads from the subject to this talk.
    seed(talk('talk-1', [], { speakerSnapshot: snapshot(), contact: ref(ADA) }))

    const result = await erase()

    expect(result.err).toBeNull()
    expect(snapshotOf('talk-1')).toEqual(snapshot())
    expect(result.verification?.residual.talkSnapshotIds).toEqual(['talk-1'])
  })
})

describe('verification', () => {
  it('is not CLEAN when a snapshot is written after the erasure, and a re-run clears it', async () => {
    seed(talk('talk-1', [ADA]))
    expect((await erase()).verification?.clean).toBe(true)

    store().put(talk('talk-1', [ADA], { speakerSnapshot: snapshot(ADA) }))

    expect(await verifySpeakerErasure(ADA)).toMatchObject({
      clean: false,
      residual: { talkSnapshots: 1, talkSnapshotIds: ['talk-1'] },
    })
    expect((await erase()).verification?.clean).toBe(true)
  })

  it('counts a locked release copy, which the run leaves and does not fail on; a re-run clears it once unlocked', async () => {
    h.releases = [{ name: 'rel', state: 'scheduled' }]
    seed(
      talk('talk-1', [ADA], { speakerSnapshot: snapshot(ADA) }),
      talk('versions.rel.talk-1', [ADA], { speakerSnapshot: snapshot(ADA) }),
    )

    const result = await erase()

    expect(result.err).toBeNull()
    expect(snapshotOf('talk-1')).toBeUndefined()
    expect(snapshotOf('versions.rel.talk-1')).toEqual(snapshot(ADA))
    // Never "archive it, then re-run": that is CLEAN over a kept copy.
    expect(result.plan?.snapshotsHeld).toEqual([
      {
        id: 'versions.rel.talk-1',
        reason: expect.stringContaining(
          'unschedule the release, run the erasure, and only then schedule or archive',
        ),
      },
    ])
    expect(result.verification).toMatchObject({
      clean: false,
      residual: { talkSnapshotIds: ['versions.rel.talk-1'] },
    })

    h.releases = [{ name: 'rel', state: 'active' }]
    expect((await erase()).verification?.clean).toBe(true)
    expect(snapshotOf('versions.rel.talk-1')).toBeUndefined()
  })

  it('reports a commit whose verification cannot be read as erased, not verified; a re-run verifies', async () => {
    seed(talk('talk-1', [ADA, BOB], { speakerSnapshot: snapshot(ADA) }))
    store().put(speaker(ADA, { mergedWith: BARE_TRAIL }))
    let failing = true
    store().afterNextCommit(() => store().failReadsThat(() => failing))

    const result = await erase()

    expect(store().doc(ADA)?.name).toBe('Deleted speaker')
    expect(result).toMatchObject({
      err: null,
      committed: true,
      verification: null,
    })
    // The merged ids stay: nobody has looked under them.
    expect(store().doc(ADA)?.mergedWith).toEqual(BARE_TRAIL)

    failing = false
    expect((await erase()).verification?.clean).toBe(true)
    expect(store().doc(ADA)).not.toHaveProperty('mergedWith')
  })

  it('is not CLEAN when the releases cannot be listed: unknown is not 0', async () => {
    // Bob speaks too, so the Session Feedback branch has nothing to hold.
    seed(talk('talk-1', [ADA, BOB]))
    h.releasesFail = true

    const result = await erase()

    expect(result.err).toBeNull()
    expect(result.verification).toMatchObject({
      clean: false,
      residual: {
        feedbackHeld: 0,
        talkSnapshots: 0,
        talkSnapshotsUnlisted: 1,
      },
    })
  })

  it('is not CLEAN when the version lookup answers no list, and still clears what it reads by id', async () => {
    h.releases = [{ name: 'rel', state: 'active' }]
    const held = { speakerSnapshot: snapshot(ADA), feedbackCode: 'CODE01' }
    seed(
      talk('talk-1', [ADA]),
      talk('versions.rel.talk-1', [ADA], held),
      // In a release the list does not name yet: only the lookup finds it.
      talk('versions.new.talk-1', [ADA], held),
    )
    h.nullFor = 'sanity::versionOf'

    const result = await erase()

    expect(result.err).toBeNull()
    const cleared = store().doc('versions.rel.talk-1')
    expect(cleared?.speakerSnapshot).toBeUndefined()
    expect(cleared?.feedbackCode).toBeUndefined()
    expect(snapshotOf('versions.new.talk-1')).toEqual(snapshot(ADA))
    expect(result.verification).toMatchObject({
      clean: false,
      residual: { talkSnapshotsUnlisted: 1, feedbackHeld: 1 },
    })
  })

  it.each([
    ['the talks', 'references($subjectIds)'],
    ['the owners of the snapshots', 'mergedWith[loserId in $ids]'],
  ])(
    'throws when reading %s answers no list, before anything is written',
    async (_, query) => {
      seed(talk('talk-1', [ADA], { speakerSnapshot: snapshot(GONE) }))
      h.nullFor = query

      await expect(verifySpeakerErasure(ADA)).rejects.toThrow(
        'returned no list',
      )
      expect((await erase()).err?.message).toContain('returned no list')
      expect(store().commits).toEqual([])
    },
  )
})
