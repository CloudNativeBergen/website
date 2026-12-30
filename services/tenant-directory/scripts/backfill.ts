// Sanity -> tenant-directory D1 backfill (#1825). Pure: documents in, rows
// and SQL out. The Sanity read lives in scripts/backfill-tenant-directory.ts
// at the repo root, because services may not import Sanity (eslint, #1800).
// Ids are the Sanity `_id`s, so a rerun upserts the same rows.
import {
  PLATFORM_DOMAIN,
  RESERVED_SLUGS,
  SLUG,
  aliasHost,
  editionHost,
  normalizeHost,
} from '../src/data/naming'

// Migration 0008's plan vocabulary. Not from @runkonf/tenancy: the repo-root
// script that imports this file has no Workers types.
const PLANS = new Set(['free', 'basic', 'pro'])

export interface SanityOrg {
  _id: string
  name?: string | null
  slug?: string | null
  plan?: string | null
}
export interface SanityConference {
  _id: string
  title?: string | null
  orgId?: string | null
  startDate?: string | null
  lifecycleStatus?: string | null
  domains?: string[] | null
}
export interface SanityVerification {
  hostname: string
  conferenceId?: string | null
  status?: string | null
}

type Ed = { id: string; date: string }
type Verification = 'pending' | 'verified' | 'failed'
/**
 * Sanity `lifecycleStatus` to D1 `lifecycle`, losslessly (#1997). Sanity has
 * no draft: an absent or unknown value is no override, so `live`. `toSql`
 * applies that only to an edition D1 already has as something else than a draft.
 */
export function lifecycleOf(
  status: string | null | undefined,
): 'live' | 'cancelled' | 'archived' {
  return status === 'cancelled' || status === 'archived' ? status : 'live'
}

export interface Backfill {
  orgs: { id: string; slug: string; name: string; plan: string }[]
  conferences: {
    id: string
    orgId: string
    slug: string
    name: string
    lifecycle: 'live' | 'cancelled' | 'archived'
  }[]
  domains: {
    hostname: string
    orgId: string
    conferenceId: string
    kind: 'platform-edition' | 'platform-alias' | 'custom'
    verification: Verification
  }[]
  anomalies: string[]
}

const VERIFICATION: Record<string, Verification> = {
  verified: 'verified',
  failing: 'failed',
  revoked: 'failed',
}

export function mapBackfill(
  sanityOrgs: SanityOrg[],
  sanityConfs: SanityConference[],
  verifications: SanityVerification[],
): Backfill {
  const out: Backfill = {
    orgs: [],
    conferences: [],
    domains: [],
    anomalies: [],
  }
  const flag = (s: string) => out.anomalies.push(s)
  const byId = (a: { _id: string }, b: { _id: string }) =>
    a._id.localeCompare(b._id)

  const orgs = new Map<string, Backfill['orgs'][number]>()
  const platformOk = new Set<string>()
  const slugs = new Set<string>()
  for (const o of [...sanityOrgs].sort(byId)) {
    const slug = o.slug?.trim() ?? ''
    if (!SLUG.test(slug) || slugs.has(slug)) {
      flag(
        `org ${o._id}: slug "${slug}" is missing, malformed or taken; skipped`,
      )
      continue
    }
    slugs.add(slug)
    const row = {
      id: o._id,
      slug,
      name: o.name || slug,
      // The plan vocabulary of migration 0008; anything else is free.
      plan: o.plan && PLANS.has(o.plan) ? o.plan : 'free',
    }
    orgs.set(o._id, row)
    out.orgs.push(row)
    if (RESERVED_SLUGS.has(slug)) {
      flag(`org ${o._id}: slug "${slug}" is reserved; platform hosts skipped`)
    } else platformOk.add(o._id)
  }

  // Custom hostnames, by claimant. A hostname with two claimants is skipped.
  const claims = new Map<string, Set<string>>()
  // Per org, the edition the site serves the short address from, the newest
  // live edition and the newest archived one.
  const latest = new Map<string, { holder?: Ed; live?: Ed; archived?: Ed }>()
  const platform: Backfill['domains'] = []
  const confSlugs = new Set<string>()
  for (const c of [...sanityConfs].sort(byId)) {
    const org = c.orgId ? orgs.get(c.orgId) : undefined
    if (!org) {
      flag(
        `conference ${c._id}: organization ${c.orgId ?? '(none)'} not migrated; skipped`,
      )
      continue
    }
    const date = c.startDate?.trim() ?? ''
    const slug = /^(\d{4})-\d{2}-\d{2}$/.exec(date)?.[1]
    if (!slug || confSlugs.has(`${org.id}/${slug}`)) {
      flag(
        `conference ${c._id}: no start date, or a second ${org.slug} edition in ${slug}; skipped`,
      )
      continue
    }
    confSlugs.add(`${org.id}/${slug}`)
    const archived = ['cancelled', 'archived'].includes(c.lifecycleStatus ?? '')
    out.conferences.push({
      id: c._id,
      orgId: org.id,
      slug,
      name: c.title || `${org.name} ${slug}`,
      lifecycle: lifecycleOf(c.lifecycleStatus),
    })
    if (platformOk.has(org.id)) {
      platform.push({
        hostname: editionHost(org.slug, slug),
        orgId: org.id,
        conferenceId: c._id,
        kind: 'platform-edition',
        verification: 'verified',
      })
      const eds = latest.get(org.id) ?? {}
      const key = archived ? 'archived' : 'live'
      if (!eds[key] || date > eds[key].date) eds[key] = { id: c._id, date }
      if (
        (c.domains ?? []).some((d) => normalizeHost(d) === aliasHost(org.slug))
      )
        eds.holder ??= { id: c._id, date }
      latest.set(org.id, eds)
    }
    for (const entry of c.domains ?? []) {
      const host = normalizeHost(entry)
      if (!host || entry.includes('*') || /:\d+$/.test(entry.trim())) {
        flag(
          `conference ${c._id}: "${entry}" is a wildcard, port or invalid host; skipped`,
        )
        continue
      }
      if (host === PLATFORM_DOMAIN || host.endsWith(`.${PLATFORM_DOMAIN}`)) {
        const expected = [editionHost(org.slug, slug), aliasHost(org.slug)]
        if (!expected.includes(host))
          flag(
            `conference ${c._id}: platform host ${host} does not follow <org>-<year>; skipped`,
          )
        continue
      }
      claims.set(host, (claims.get(host) ?? new Set()).add(c._id))
    }
  }
  for (const [orgId, eds] of latest) {
    platform.push({
      hostname: aliasHost(orgs.get(orgId)!.slug),
      orgId,
      conferenceId: (eds.holder ?? eds.live ?? eds.archived)!.id,
      kind: 'platform-alias',
      verification: 'verified',
    })
  }

  const status = new Map(
    verifications.map((v) => [normalizeHost(v.hostname), v]),
  )
  const confOrg = new Map(out.conferences.map((c) => [c.id, c.orgId]))
  const custom: Backfill['domains'] = []
  for (const [hostname, ids] of [...claims].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    for (const conferenceId of ids) {
      const v = status.get(hostname)
      const verification =
        v && v.conferenceId === conferenceId
          ? (VERIFICATION[v.status ?? ''] ?? 'pending')
          : 'pending'
      custom.push({
        hostname,
        orgId: confOrg.get(conferenceId)!,
        conferenceId,
        kind: 'custom',
        verification,
      })
    }
  }

  // Every emitted hostname, platform or custom, is one routing claim:
  // `foo-2025` the org and `foo`'s 2025 edition collide. Skip all claimants.
  const all = [...platform, ...custom]
  const count = new Map<string, number>()
  for (const d of all) count.set(d.hostname, (count.get(d.hostname) ?? 0) + 1)
  const flagged = new Set<string>()
  for (const d of all) {
    if (count.get(d.hostname)! === 1) {
      out.domains.push(d)
      if (d.kind === 'custom' && d.verification !== 'verified')
        flag(`domain ${d.hostname}: ${d.verification}`)
    } else if (!flagged.has(d.hostname)) {
      flagged.add(d.hostname)
      const by = all.filter((x) => x.hostname === d.hostname)
      flag(
        `domain ${d.hostname}: claimed by ${by.map((x) => x.conferenceId).join(', ')}; skipped`,
      )
    }
  }

  const used = new Set(out.conferences.map((c) => c.orgId))
  for (const o of out.orgs)
    if (!used.has(o.id)) flag(`org ${o.id} (${o.slug}): no conferences`)
  return out
}

const q = (s: string) => `'${s.replace(/'/g, "''")}'`

/**
 * Upserts for the tenant-directory D1 and the identity D1, in FK order. A
 * rerun never moves ownership or slugs, never publishes a draft (Sanity has
 * no draft to say so, #2119) or gives one the short address, and leaves a
 * domain alone once it has a Cloudflare id or belongs to another org.
 *
 * An edition D1 does not know is registered as a draft unless Sanity says it is
 * cancelled or archived: Sanity cannot tell a live edition from a new one
 * (#2312). Until it is live nobody gets a short address that would have pointed
 * at it; a rerun adds it afterwards. What going live needs is in
 * docs/EDITION_LIFECYCLE.md, "An edition D1 does not know".
 */
export function toSql(b: Backfill) {
  const directory = [
    ...b.orgs.map(
      (o) =>
        `INSERT INTO organizations (id, slug, name, plan) VALUES (${q(o.id)}, ${q(o.slug)}, ${q(o.name)}, ${q(o.plan)}) ON CONFLICT (id) DO UPDATE SET name = excluded.name;`,
    ),
    ...b.conferences.map(
      (c) =>
        `INSERT INTO conferences (id, org_id, slug, name, lifecycle) VALUES (${q(c.id)}, ${q(c.orgId)}, ${q(c.slug)}, ${q(c.name)}, ${q(c.lifecycle === 'live' ? 'draft' : c.lifecycle)}) ON CONFLICT (id) DO UPDATE SET name = excluded.name, lifecycle = CASE WHEN conferences.lifecycle = 'draft' THEN 'draft' ELSE ${q(c.lifecycle)} END;`,
    ),
    ...b.domains.map(
      (d) =>
        `INSERT INTO domains (hostname, org_id, conference_id, kind, verification) SELECT ${q(d.hostname)}, ${q(d.orgId)}, ${q(d.conferenceId)}, ${q(d.kind)}, ${q(d.verification)} WHERE ${d.kind === 'platform-alias' ? `NOT EXISTS (SELECT 1 FROM conferences c WHERE c.id = ${q(d.conferenceId)} AND c.lifecycle = 'draft')` : 'true'} ON CONFLICT (hostname) DO UPDATE SET conference_id = excluded.conference_id, verification = excluded.verification WHERE domains.org_id = excluded.org_id AND domains.cf_custom_hostname_id IS NULL;`,
    ),
  ]
  const identity = b.orgs.map(
    (o) =>
      `INSERT INTO organization (id, name, slug) VALUES (${q(o.id)}, ${q(o.name)}, ${q(o.slug)}) ON CONFLICT (id) DO UPDATE SET name = excluded.name;`,
  )
  return {
    directory: directory.join('\n') + '\n',
    identity: identity.join('\n') + '\n',
  }
}
