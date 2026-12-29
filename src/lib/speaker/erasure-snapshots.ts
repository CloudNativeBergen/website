/**
 * Erasure's talk profile snapshot branch (#2078, #2120).
 *
 * cfp copies the submitter's profile onto the talk at submission
 * (`talk.speakerSnapshot`: name, bio, links, photo key). Decision 8 in
 * docs/AUTHORIZATION.md keeps a name and photo only with consent, and no
 * archival consent is stored, so the subject's snapshot is cleared whole, on
 * the published talk, its draft and every Content Release copy.
 *
 * WHOSE IT IS. The snapshot's weak `speaker` reference says so. It points at
 * the subject, or at a duplicate that was merged into them. One that names
 * nobody (no reference, or a speaker that is gone and that no other speaker's
 * merge trail claims) is the subject's when they alone speak on every version.
 * With a co-speaker it could be either's: it is never cleared, because it may
 * belong to somebody who requested nothing, and never ignored, so the
 * verification is not CLEAN until an operator has looked.
 *
 * LOCKED VERSIONS. A copy in a release that is not `active` cannot be patched
 * (it would fail the whole transaction, see `./erasure-feedback.ts`). It is
 * reported as held and counted. The same when the versions cannot be listed.
 * Archiving a release deletes its documents from the dataset, and unarchiving
 * restores them (`@sanity/client`, `releases.archive`), so the advice is to
 * unschedule: a re-run after archiving would say CLEAN over a kept copy.
 *
 * Pure planner plus one read function, split from `./erasure.ts` like its
 * siblings. A failed read throws or is reported, never taken for "none".
 */
import { getPublishedId } from '@sanity/client/csm'
import { groq } from 'next-sanity'
import { versionsClient } from '@/lib/feedback/sanity'
import {
  readTalkVersions,
  requestCap,
  type TalkDoc,
} from '@/lib/feedback/talk-versions'
import type { ErasureDocumentPatch } from './erasure'

/** One stored snapshot that is, or may be, the subject's. */
export interface TalkSnapshotCopy {
  /** The document holding it: a published talk, a draft or a release copy. */
  id: string
  rev: string
  /** In a release that is not `active`: never patched. */
  locked: boolean
  /** False when it names nobody and the subject is not the talk's only speaker. */
  attributed: boolean
}

export interface SpeakerSnapshotInputs {
  copies: TalkSnapshotCopy[]
  /** The subject's talks whose release copies could not be listed. */
  unlistedTalkIds: string[]
}

/** Each request of the gather ends after this long. */
const REQUEST_TIMEOUT_MS = 10_000

/** A read that must answer with a list; anything else is a failed read. */
function requireList<T>(value: unknown, what: string): T[] {
  if (!Array.isArray(value)) {
    throw new Error(`Reading ${what} returned no list; refusing to assume none`)
  }
  return value
}

/**
 * The snapshots of `subjectIds` (the subject, then every duplicate known to
 * be merged into them) on any version of any talk that references one of
 * those ids.
 */
export async function fetchSpeakerSnapshotInputs(
  subjectIds: string[],
): Promise<SpeakerSnapshotInputs> {
  const client = versionsClient()
  const raw = {
    cache: 'no-store',
    perspective: 'raw',
    ...requestCap(REQUEST_TIMEOUT_MS),
  } as const
  const found = requireList<string>(
    await client.fetch<unknown>(
      // groq-global: erasure is a GLOBAL operation (see `./erasure.ts`).
      // `raw`, because a release copy can be the only version that still
      // references the subject.
      groq`*[_type == "talk" && references($subjectIds)]._id`,
      { subjectIds },
      raw,
    ),
    'the talks of the subject',
  )
  const talkIds = [...new Set(found.map((id) => getPublishedId(id)))].sort()
  const talks = await Promise.all(
    talkIds.map((id) =>
      readTalkVersions(client, id, { requestTimeoutMs: REQUEST_TIMEOUT_MS }),
    ),
  )

  const holders = talks.flatMap((talk) => {
    const { published, versions, locked } = talk
    const copies = [
      ...(published ? [{ doc: published, locked: false }] : []),
      ...versions.map((doc) => ({ doc, locked: false })),
      ...locked.map((doc) => ({ doc, locked: true })),
    ]
    // Of every version: a co-speaker may be on another one than the snapshot.
    const speakers = copies.flatMap((copy) => speakerRefs(copy.doc))
    // No speaker at all proves nothing (`every` of an empty list), nor does a
    // talk whose release copies could not be listed.
    const subjectAlone =
      talk.releasesListed &&
      speakers.length > 0 &&
      speakers.every((id) => subjectIds.includes(id))
    return copies.flatMap((copy) => {
      const { speakerSnapshot } = copy.doc as TalkDoc & {
        speakerSnapshot?: { speaker?: { _ref?: string } } | null
      }
      if (!speakerSnapshot) return []
      return [
        {
          ...copy,
          owner: speakerSnapshot.speaker?._ref,
          subjectAlone,
        },
      ]
    })
  })

  const strangers = [
    ...new Set(
      holders.flatMap((h) =>
        h.owner && !subjectIds.includes(h.owner) ? [h.owner] : [],
      ),
    ),
  ]
  const others = await belongingToOthers(client, subjectIds, strangers)

  return {
    copies: holders
      .filter((h) => !h.owner || !others.has(h.owner))
      .map((h) => ({
        id: h.doc._id,
        rev: h.doc._rev,
        locked: h.locked,
        attributed:
          (!!h.owner && subjectIds.includes(h.owner)) || h.subjectAlone,
      })),
    unlistedTalkIds: talkIds.filter((_, i) => !talks[i].releasesListed),
  }
}

/**
 * Those of `ids` that are a speaker, or were merged into one, other than the
 * subject. ONE query: a merge deletes the duplicate and writes the trail in one
 * transaction, so a single read, however stale, sees one or the other. Two
 * reads could see neither.
 */
async function belongingToOthers(
  client: ReturnType<typeof versionsClient>,
  subjectIds: string[],
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const speakers = await client.fetch<unknown>(
    // groq-global: a speaker and its merge trail have no tenant; matched on
    // the ids the snapshots name only.
    groq`*[_type == "speaker" && !(_id in $subjectIds) && !(_id in path("drafts.**")) && !(_id in path("versions.**")) && (_id in $ids || count(mergedWith[loserId in $ids]) > 0)]{ _id, "merged": mergedWith[].loserId }`,
    { subjectIds, ids },
    {
      cache: 'no-store',
      perspective: 'raw',
      ...requestCap(REQUEST_TIMEOUT_MS),
    },
  )
  const owned = requireList<{ _id: string; merged?: unknown[] | null }>(
    speakers,
    'the owners of the snapshots',
  ).flatMap((s) => [s._id, ...(s.merged ?? [])])
  return new Set(ids.filter((id) => owned.includes(id)))
}

const speakerRefs = (talk: TalkDoc): string[] =>
  (talk.speakers ?? []).flatMap((s) => (s?._ref ? [s._ref] : []))

/** Emits only what still changes something, so a second run plans nothing. */
export function planSpeakerSnapshotErasure(inputs: SpeakerSnapshotInputs): {
  patches: ErasureDocumentPatch[]
  /** What this run cannot clear, by document id, and why. */
  held: { id: string; reason: string }[]
} {
  return {
    patches: inputs.copies
      .filter((c) => c.attributed && !c.locked)
      .map((c) => ({
        id: c.id,
        type: 'talk',
        rev: c.rev,
        unset: ['speakerSnapshot'],
        reason: 'speaker profile snapshot',
      })),
    held: [
      ...inputs.copies
        .filter((c) => !c.attributed)
        .map((c) => ({
          id: c.id,
          reason:
            'the snapshot names no known speaker and nothing shows the person speaks alone on every version of the talk: re-run if releases could not be listed, else check by hand whose it is',
        })),
      ...inputs.copies
        .filter((c) => c.attributed && c.locked)
        .map((c) => ({
          id: c.id,
          reason:
            'the copy waits in a release that is not active (Sanity locks it): unschedule the release, re-run, then schedule or archive it again. Do not archive it first: that only hides the copy, and unarchiving brings it back',
        })),
      ...inputs.unlistedTalkIds.map((id) => ({
        id,
        reason:
          'the versions of the talk could not be listed: a release copy may still hold a snapshot; re-run',
      })),
    ],
  }
}
