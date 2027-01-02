#!/usr/bin/env tsx
/**
 * Organizer proposals, Sanity path vs konf API path, on one dataset (#2079).
 * READ-ONLY. The API side is the cfp data layer plus the site mapping, run here
 * without the gateway, so it needs no session and records no audit row.
 * Prints counts, document ids and field names. NEVER a value, so of an
 * error only its name: a message can quote a document.
 *
 *   NEXT_PUBLIC_SANITY_PROJECT_ID=… NEXT_PUBLIC_SANITY_DATASET=production \
 *     SANITY_API_TOKEN_READ=… \
 *     pnpm tsx --conditions=react-server scripts/parity-organizer-proposals.ts \
 *     [--id <conferenceId>] [--list-only]
 *
 * Exit 0: equal except for NOT_IN_API, API_ONLY, trimmed text and tie order. Exit 1: a
 * difference. Exit 2: a read failed.
 */
import { clientReadUncached } from '../src/lib/sanity/client'
import {
  getOrganizerProposal,
  listOrganizerProposals,
} from '../src/lib/proposal/server'
import {
  fromApiProposal,
  fromApiProposalDetail,
} from '../src/lib/proposal/organizer-api'
import { calculateAverageRating, reviewCountOf } from '../src/lib/proposal'
import { ReviewStatus } from '../src/lib/proposal/types'
import {
  filterProposals,
  type ProposalFilters,
} from '../src/lib/proposal/utils/filtering'
import type {
  OrganizerProposal,
  OrganizerProposalDetail,
} from '../src/lib/proposal/organizer'
import { getProposal, listProposals } from '../services/cfp/src/data/organizer'

/** Sanity-only fields. A count says how many proposals hold a value there. */
const NOT_IN_API = [
  'topics[].slug',
  'speakers[].slug',
  'speakers[].providers',
  'speakers[].submittedTalks[].topics[].description',
  'speakers[].previousAcceptedTalks[].topics[].description',
  'speakers[].previousAcceptedTalks[].conference.title',
  'speakers[].previousAcceptedTalks[].conference.startDate',
  'attachments[].file',
  'reviews[].reviewer.email',
]

/** API-only: a file's download URL, and which conference a talk is in. */
const API_ONLY = [
  'attachments[].url',
  'speakers[].submittedTalks[].conference._id',
]
const under = (path: string, fields: string[]) =>
  fields.find((f) => path === f || path.startsWith(`${f}.`))

type Json = unknown
const isObj = (v: Json): v is Record<string, Json> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
// Readers treat null, undefined and an empty list alike. '' is NOT absent.
const absent = (v: Json): boolean =>
  v == null ||
  (Array.isArray(v) && v.length === 0) ||
  (isObj(v) && Object.values(v).every(absent))

// The API trims text and answers null for blank text (cfp `s`).
const TRIMMED = ' (outer whitespace or blank only)'
const trimmed = (v: Json) => (typeof v === 'string' ? v.trim() : (v ?? ''))

/** Paths where the two differ; array indexes are written `[]`. */
function diff(a: Json, b: Json, path = ''): string[] {
  if (absent(a) && absent(b)) return []
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return [`${path}.length`]
    return a.flatMap((x, i) => diff(x, b[i], `${path}[]`))
  }
  if (isObj(a) && isObj(b))
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) =>
      diff(a[k], b[k], path ? `${path}.${k}` : k),
    )
  // A value on one side only: name the fields below it.
  if (isObj(a) && absent(b)) return diff(a, {}, path)
  if (isObj(b) && absent(a)) return diff({}, b, path)
  if (Object.is(a, b)) return []
  return [trimmed(a) === trimmed(b) ? path + TRIMMED : path]
}

const isCopy = (id: string) => /^(drafts|versions)\./.test(id)
const byId = <T extends { _id?: string }>(xs: T[] | undefined) =>
  [...(xs ?? [])].sort((a, b) => (a?._id ?? '').localeCompare(b?._id ?? ''))
const close = (a: number, b: number) => Math.abs(a - b) < 0.002

/** The list row as its readers see it: aggregates, not the reviews behind them. */
const listView = (p: OrganizerProposal) => ({
  ...p,
  conference: { _id: p.conference?._id },
  reviews: undefined,
  reviewSummary: undefined,
  reviewedByMe: undefined,
  reviewCount: reviewCountOf(p),
  speakers: p.speakers?.map(
    (s) =>
      s && {
        ...s,
        previousAcceptedTalks: Boolean(s.previousAcceptedTalks?.length),
      },
  ),
})

const scoreOf = (t: {
  reviewCount?: number
  reviewScores?: { total: number; weight?: number }[]
}) => {
  const n = (t.reviewScores ?? []).reduce((x, r) => x + (r.weight ?? 1), 0)
  return n
    ? (t.reviewScores ?? []).reduce(
        (x, r) => x + (r.total ?? 0) * (r.weight ?? 1),
        0,
      ) / n
    : 0
}
type Talks = NonNullable<
  NonNullable<OrganizerProposalDetail['speakers']>[number]['submittedTalks']
>
const detailView = (p: OrganizerProposalDetail) => {
  const talks = (ts: Talks | undefined) =>
    byId(ts?.filter((t) => !isCopy(t._id))).map((t) => ({
      ...t,
      reviewScores: undefined,
      rating: Math.round(scoreOf(t) * 100) / 100,
    }))
  return {
    ...p,
    conference: { _id: p.conference?._id },
    reviews: byId(p.reviews),
    reviewSummary: undefined,
    reviewedByMe: undefined,
    reviewCount: reviewCountOf(p),
    speakers: p.speakers?.map(
      (s) =>
        s && {
          ...s,
          submittedTalks: talks(s.submittedTalks),
          previousAcceptedTalks: talks(s.previousAcceptedTalks),
        },
    ),
  }
}

const only = process.argv.includes('--id')
  ? process.argv[process.argv.indexOf('--id') + 1]
  : undefined
const listOnly = process.argv.includes('--list-only')

let unexplained = 0
let failed = 0
const totals = new Map<string, number>()
const count = (k: string, n = 1) => totals.set(k, (totals.get(k) ?? 0) + n)

function report(kind: 'list' | 'detail', id: string, fields: string[]) {
  const rest: string[] = []
  const known = new Set<string>()
  for (const f of new Set(fields)) {
    const missing = under(f, NOT_IN_API)
    const extra = under(f, API_ONLY)
    if (missing) known.add(`not in API: ${missing}`)
    else if (extra) known.add(`only in API: ${extra}`)
    else if (f.endsWith(TRIMMED)) known.add(`trimmed: ${f}`)
    else rest.push(f)
  }
  for (const k of known) count(`${kind}: ${k}`)
  if (!rest.length) return
  unexplained++
  for (const f of rest) count(`${kind}: DIFFERS: ${f}`)
  console.log(`  DIFF ${kind} ${id}: ${rest.join(', ')}`)
}

const ids = (ps: { _id: string }[]) => ps.map((p) => p._id)
const same = (a: string[], b: string[]) => a.join() === b.join()

function compareFilters(
  site: OrganizerProposal[],
  apiFor: (reviewer: string) => OrganizerProposal[],
  reviewers: string[],
) {
  const sorts = ['title', 'status', 'created', 'speaker', 'rating', 'reviews']
  const filters: ProposalFilters[] = [
    { reviewStatus: ReviewStatus.reviewed },
    { reviewStatus: ReviewStatus.unreviewed },
    { hideMultipleTalks: true },
    ...sorts.flatMap((sortBy) =>
      (['asc', 'desc'] as const).map(
        (sortOrder) => ({ sortBy, sortOrder }) as ProposalFilters,
      ),
    ),
  ]
  for (const r of reviewers) {
    const api = apiFor(r)
    for (const f of filters) {
      const a = ids(filterProposals(site, f, r))
      const b = ids(filterProposals(api, f, r))
      const name = f.sortBy
        ? `sort ${f.sortBy}`
        : (f.reviewStatus ?? 'hideMultipleTalks')
      count('filter runs')
      if (same(a, b)) continue
      if (same([...a].sort(), [...b].sort())) count(`tie order: ${name}`)
      else {
        unexplained++
        count(`list: DIFFERS: filter ${name}`)
        console.log(`  DIFF filter ${name}: another set of proposals`)
      }
    }
  }
}

async function compareConference(conferenceId: string, orgId: string) {
  const { proposals: site, proposalsError } =
    await listOrganizerProposals(conferenceId)
  if (proposalsError) throw proposalsError

  // One read of the list, mapped once per reviewer.
  let answer: Promise<unknown> | undefined
  const once = {
    fetch: (q: string, p?: Record<string, unknown>) =>
      (answer ??= clientReadUncached.fetch(q, p ?? {}, { cache: 'no-store' })),
  } as Parameters<typeof listProposals>[0]
  const reviewers = [
    ...new Set(
      site.flatMap((p) => (p.reviews ?? []).map((r) => r?.reviewer?._id)),
    ),
  ].filter((x): x is string => Boolean(x))
  const conference = { _id: conferenceId, title: '' }
  const perReviewer = new Map<string, OrganizerProposal[]>()
  for (const r of [...reviewers, 'nobody'])
    perReviewer.set(
      r,
      (await listProposals(once, { orgId, conferenceId, speakerId: r })).map(
        (p) => fromApiProposal(p, conference),
      ),
    )
  const api = perReviewer.get('nobody')!

  const apiById = new Map(api.map((p) => [p._id, p]))
  const siteIds = new Set(ids(site))
  for (const p of site) {
    const q = apiById.get(p._id)
    if (!q) {
      unexplained++
      const twin = siteIds.has(p._id.replace(/^(drafts|versions\.[^.]+)\./, ''))
      count(
        `list: only in Sanity${isCopy(p._id) ? ` (draft or version copy, published one ${twin ? 'also listed' : 'NOT listed'})` : ''}`,
      )
      console.log(`  DIFF list ${p._id}: only in Sanity`)
      continue
    }
    const rating = close(calculateAverageRating(p), calculateAverageRating(q))
    report('list', p._id, [
      ...diff(listView(p), listView(q)),
      ...(rating ? [] : ['averageRating']),
    ])
  }
  for (const p of api.filter((x) => !siteIds.has(x._id))) {
    unexplained++
    count('list: only in API')
    console.log(`  DIFF list ${p._id}: only in API`)
  }
  if (!same(ids(site), ids(api))) count('unfiltered order differs')
  // Rows on one side are reported above; here only what filters do to the rest.
  const shared = site.filter((p) => apiById.has(p._id))
  compareFilters(shared, (r) => perReviewer.get(r)!, [...perReviewer.keys()])

  if (!listOnly)
    for (const { _id } of api) {
      const [{ proposal, proposalError }, raw] = await Promise.all([
        getOrganizerProposal(orgId, _id),
        getProposal(
          clientReadUncached as unknown as Parameters<typeof getProposal>[0],
          { orgId, conferenceId, speakerId: 'nobody' },
          _id,
        ),
      ])
      if (proposalError) throw proposalError
      count('detail compared')
      if (!proposal || !raw) {
        unexplained++
        console.log(`  DIFF detail ${_id}: on one side only`)
        continue
      }
      const mapped = fromApiProposalDetail(raw, {
        _id: raw.conferenceId,
        title: '',
      })
      // The site lists Studio copies of other talks too; the API does not.
      if (
        proposal.speakers?.some((x) =>
          [
            ...(x?.submittedTalks ?? []),
            ...(x?.previousAcceptedTalks ?? []),
          ].some((t) => isCopy(t._id)),
        )
      )
        count('detail: only in Sanity: draft or version copy of another talk')
      const rating = close(
        calculateAverageRating(proposal),
        calculateAverageRating(mapped),
      )
      report('detail', _id, [
        ...diff(detailView(proposal), detailView(mapped)),
        ...(rating ? [] : ['averageRating']),
      ])
    }
  count('list: proposals in Sanity', site.length)
  count('list: proposals in API', api.length)
  console.log(
    `${conferenceId}: ${site.length} in Sanity, ${api.length} in API, ${reviewers.length} reviewers`,
  )
}

async function main() {
  // The shared reads log whole errors, and a message can quote a document.
  console.warn = console.error = () => {}
  // groq-global: an operator's parity run covers every conference.
  const conferences = await clientReadUncached.fetch<
    { _id: string; orgId: string | null }[]
  >(
    `*[_type == "conference" && !(_id in path("drafts.**")) && !(_id in path("versions.**"))]{ _id, "orgId": organization._ref }`,
    {},
    { cache: 'no-store' },
  )
  const targets = conferences.filter((c) => !only || c._id === only)
  if (!targets.length) throw new Error('no conference to compare')
  for (const { _id, orgId } of targets) {
    count('conferences')
    try {
      if (!orgId) throw new Error('conference has no organization')
      await compareConference(_id, orgId)
    } catch (e) {
      failed++
      console.log(`${_id}: FAILED: ${(e as Error).name}`)
    }
  }
  console.log('\nTotals')
  for (const [k, n] of [...totals].sort()) console.log(`  ${k}: ${n}`)
  console.log(`  unexplained: ${unexplained}\n  failed: ${failed}`)
  process.exit(failed ? 2 : unexplained ? 1 : 0)
}

main().catch((e) => {
  console.log(`FAILED: ${(e as Error).name}`)
  process.exit(2)
})
