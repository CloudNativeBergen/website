import { variantShortLinkOrigin } from '../publish-link'
import type {
  PublishableVariant,
  SocialVariantStore,
  TickWorkBounds,
  VariantTransition,
} from '../store'
import type {
  RecordedTag,
  SocialPostAttachment,
  SocialPostVariant,
} from '../types'

/**
 * In-memory `SocialVariantStore` with real compare-and-set semantics: every
 * write bumps `_rev`, and a CAS write against a stale `_rev` is refused. This
 * is what lets the engine test race two ticks without Sanity.
 */
export class MemoryVariantStore implements SocialVariantStore {
  readonly docs = new Map<string, SocialPostVariant>()
  private revCounter = 0
  /** Hook to inject a competing write between read and claim. */
  beforeClaim: ((variant: SocialPostVariant) => void) | null = null

  /** The posts' attachments by post id, as the Sanity read joins them. */
  readonly posts: Record<string, SocialPostAttachment[]>
  /** Conference domains by conference id, as the Sanity read joins them. */
  readonly domains: Record<string, string[]>
  /** The posts' creators by post id, as the Sanity read joins them. */
  readonly creators: Record<string, string>
  /**
   * Recorded tags with their speakers' opt-out, by variant id, as the Sanity
   * due read joins them through the weak speaker reference (tagging §4.4).
   */
  readonly tags: Record<string, RecordedTag[]> = {}
  /**
   * The speakers as they are NOW (tagging §4.4, review T6): what the
   * pre-publish re-read sees. A speaker not listed reads as their latest
   * recorded tag says.
   */
  readonly speakers: Record<string, { optedOut?: boolean; gone?: boolean }> = {}
  /** Each re-read's conference and speaker ids, in order. */
  readonly recheckCalls: [string, string[]][] = []
  /** Makes the re-read throw. */
  recheckError: Error | null = null
  /** Handles opted-out speakers of the conference list, NOW (#1154). */
  optedOutHandles: string[] = []
  /** Makes that read throw. */
  optedOutHandlesError: Error | null = null
  /** Every write's patch, in order: claims and transitions alike. */
  readonly writes: Partial<SocialPostVariant>[] = []

  constructor(
    variants: SocialPostVariant[] = [],
    posts: Record<string, SocialPostAttachment[]> = {},
    domains: Record<string, string[]> = {},
    creators: Record<string, string> = {},
  ) {
    for (const v of variants) this.docs.set(v._id, { ...v })
    this.posts = posts
    this.domains = domains
    this.creators = creators
  }

  get(id: string): SocialPostVariant {
    const doc = this.docs.get(id)
    if (!doc) throw new Error(`no variant ${id}`)
    return doc
  }

  private write(id: string, patch: Partial<SocialPostVariant>) {
    const current = this.get(id)
    this.writes.push(patch)
    this.docs.set(id, {
      ...current,
      ...patch,
      _rev: `rev-${++this.revCounter}`,
    })
    return this.get(id)
  }

  async findWork(now: Date, staleBefore: Date, bounds: TickWorkBounds) {
    const all = [...this.docs.values()]
    const dueAll = all
      .filter(
        (v) =>
          v.status === 'scheduled' &&
          v.scheduledAt !== null &&
          new Date(v.scheduledAt) <= now,
      )
      .sort((a, b) => (a.scheduledAt! < b.scheduledAt! ? -1 : 1))
    // Same shape as the Sanity read: per conference, oldest first, capped.
    const byConference = new Map<string, PublishableVariant[]>()
    for (const v of dueAll) {
      const bucket = byConference.get(v.conferenceId) ?? []
      if (bucket.length < bounds.perConference) {
        bucket.push({
          ...v,
          postAttachments: this.posts[v.postId] ?? [],
          conferenceDomains: this.domains[v.conferenceId] ?? [],
          // As the Sanity read derives it: from the RAW domains, only for a
          // variant that carries a code.
          shortLinkOrigin: variantShortLinkOrigin(v.shortCode, {
            domains: this.domains[v.conferenceId],
          }),
          postCreatedBy: this.creators[v.postId] ?? null,
          marketingTaskId: null,
          ...(this.tags[v._id] ? { recordedTags: this.tags[v._id] } : {}),
        })
      }
      byConference.set(v.conferenceId, bucket)
    }
    // Sanity keeps conferences in document order, not by oldest due post —
    // the fake must not be fairer than the real store.
    const due = [...byConference.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .slice(0, bounds.maxConferences)
      .map(([, bucket]) => bucket)
      .flat()
    const stale = all
      .filter(
        (v) =>
          v.status === 'publishing' &&
          (v.claimedAt === null || new Date(v.claimedAt) < staleBefore),
      )
      .slice(0, bounds.staleLimit)
      .map((v) => ({ ...v }))
    // Same shape as the Sanity read (#1128): LEAST RECENTLY CHECKED first,
    // falling back to the submit time, bounded. The fake must not be fairer
    // than the real store — nor less fair.
    const nextCheckKey = (v: SocialPostVariant) =>
      v.submission?.lastCheckedAt ?? v.submission?.submittedAt ?? ''
    const submitted = all
      .filter((v) => v.status === 'submitted')
      .sort((a, b) =>
        nextCheckKey(a) === nextCheckKey(b)
          ? a._id < b._id
            ? -1
            : 1
          : nextCheckKey(a) < nextCheckKey(b)
            ? -1
            : 1,
      )
      .slice(0, bounds.submittedLimit)
      .map((v) => ({ ...v }))
    return { due, stale, submitted }
  }

  /** Asset ids a non-public gallery album holds, NOW (#2268). */
  privateAssets: string[] = []
  /** Makes that read throw. */
  privateAssetsError: Error | null = null

  async privateAlbumAssets(
    _orgId: string | null,
    _conferenceId: string,
    assetIds: readonly string[],
  ) {
    if (this.privateAssetsError) throw this.privateAssetsError
    return new Set(assetIds.filter((id) => this.privateAssets.includes(id)))
  }

  async optedOutBlueskyHandles() {
    if (this.optedOutHandlesError) throw this.optedOutHandlesError
    return new Set(this.optedOutHandles)
  }

  async tagStates(conferenceId: string, speakerIds: readonly string[]) {
    this.recheckCalls.push([conferenceId, [...speakerIds]])
    if (this.recheckError) throw this.recheckError
    const latest = (id: string) =>
      Object.values(this.tags)
        .flat()
        .find((t) => t.speakerId === id)
    return new Map(
      speakerIds.map((id) => {
        const now = this.speakers[id] ?? latest(id) ?? {}
        return [
          id,
          { optedOut: now.optedOut === true, gone: now.gone === true },
        ] as const
      }),
    )
  }

  async claim<V extends SocialPostVariant>(variant: V, now: Date) {
    this.beforeClaim?.(variant)
    const current = this.get(variant._id)
    // STRICTER THAN SANITY, deliberately. `sanitySocialVariantStore.claim`
    // can only compare-and-set on the REVISION — a Sanity patch cannot carry
    // a status precondition — so in production the status guard lives in the
    // due read (`status == "scheduled"`), not in the write. The extra check
    // here is a tripwire for the fake's own callers, NOT evidence about the
    // real store; the read-side guard is proved in `sanity.groq.test.ts`.
    if (current._rev !== variant._rev || current.status !== 'scheduled') {
      return null
    }
    const written = this.write(variant._id, {
      status: 'publishing',
      claimedAt: now.toISOString(),
    })
    // Like the Sanity store: the caller's slice, with the fresh claim on it.
    return { ...variant, ...written }
  }

  async transition(
    id: string,
    transition: VariantTransition,
    options?: { ifRevision?: string },
  ) {
    const current = this.get(id)
    if (options?.ifRevision && options.ifRevision !== current._rev) return false
    const { attempt, ...rest } = transition
    this.write(id, {
      ...rest,
      attempts: attempt
        ? [
            ...current.attempts,
            { ...attempt, _key: attempt._key ?? `k${this.revCounter}` },
          ]
        : current.attempts,
    })
    return true
  }
}

export function makeVariant(
  overrides: Partial<SocialPostVariant> = {},
): SocialPostVariant {
  return {
    _id: 'variant-1',
    _rev: 'rev-0',
    postId: 'post-1',
    conferenceId: 'conf-1',
    orgId: 'org-1',
    platform: 'bluesky',
    body: 'Hello from the conference',
    status: 'scheduled',
    scheduledAt: '2026-09-13T09:59:00.000Z',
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
