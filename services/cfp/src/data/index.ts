// Public data layer. createData is the ONLY export resolvers see: it returns
// a Scoped repository, never the Sanity client.
//
// The store sits behind CfpSource (DATA_OWNERSHIP rule 3, step 1: proxy
// Sanity, the data does not move).
import { createClient } from '@sanity/client'
import { createGraphQLError } from 'graphql-yoga'
import {
  OPERATOR_SCOPE,
  SITE_SCOPE,
  ScopedRepository,
  can,
  platformBatch,
  principalOf,
  principalOfRole,
  type Action,
  type Envelope,
  type NotificationEvent,
  type NotificationsBinding,
} from '@runkonf/tenancy'
import { siteEffects } from './site-effects'
import { SanityCfpSource, type CfpSource, type DataEnv } from './source'
import {
  MyProposals,
  NOT_FOUND,
  ProposalError,
  SPEAKERS_BY_KEYS,
  pickSpeaker,
  type CfpWindow,
  type ProposalFields,
  type SpeakerLink,
  type Writer,
} from './mine'
import { getProposal, listProposals, type OrganizerWho } from './organizer'

export * from './source'
export type * from './organizer'
export type {
  MyProposal,
  MySpeaker,
  Consent,
  Attachment,
  Invitation,
  ScheduleInfo,
  ProposalFields,
} from './mine'

/** The envelope's tenant, never one the caller names. */
class Cfps extends ScopedRepository {
  constructor(
    private readonly source: CfpSource,
    envelope: Envelope,
  ) {
    super(envelope)
  }

  async cfp() {
    const { org_id, conference_id } = this.columns
    return conference_id
      ? this.source.cfp({ orgId: org_id, conferenceId: conference_id })
      : null
  }
}

/** The login's one Sanity speaker; `speakerId` is null for none or several. */
async function speakerOf(
  sanity: Pick<Writer, 'fetch'>,
  identity: DataEnv['IDENTITY'],
  userId: string,
) {
  const link = await identity.link(userId)
  const rows =
    link.providers.length || link.emails.length
      ? await sanity.fetch<Record<string, unknown>[]>(SPEAKERS_BY_KEYS, {
          providers: link.providers,
          emails: link.emails,
        })
      : []
  const speakerId = pickSpeaker(rows ?? [], link)
  return {
    link,
    speakerId,
    email: rows?.find((r) => r._id === speakerId)?.email,
  }
}

/**
 * The session user's own proposals (#2078). The TENANT lane with a userId
 * only: a proposal belongs to one conference, and the user lane carries no
 * tenant, so it could only mean "every conference", which no Scoped
 * repository serves. The user comes from the envelope, never an argument.
 */
class Mine extends ScopedRepository {
  constructor(
    private readonly proposals: MyProposals,
    private readonly sanity: Writer,
    private readonly identity: DataEnv['IDENTITY'],
    envelope: Envelope,
  ) {
    super(envelope)
  }

  private who?: Promise<{
    who: Who | null
    link: SpeakerLink
    /** Addresses a late link may name: the speaker's own and the login's. */
    emails: string[]
  }>

  /** The tenant plus the user's Sanity speaker id; null when there is none. */
  private resolve() {
    return (this.who ??= (async () => {
      const { org_id, conference_id } = this.columns
      const userId = this.tenant.userId
      // Anonymous, or no conference: nobody's speaker, so an empty list and
      // NOT_FOUND, like any other caller with no proposals.
      if (!userId || !conference_id)
        return {
          who: null,
          link: { providers: [], emails: [], profile: null },
          emails: [],
        }
      const { link, speakerId, email } = await speakerOf(
        this.sanity,
        this.identity,
        userId,
      )
      return {
        who: speakerId
          ? { orgId: org_id, conferenceId: conference_id, speakerId }
          : null,
        link,
        emails: [...link.emails, ...(typeof email === 'string' ? [email] : [])],
      }
    })())
  }

  private async run<T>(
    f: (w: Who, link: SpeakerLink, emails: string[]) => Promise<T>,
    none: () => T,
  ) {
    const { who, link, emails } = await this.resolve()
    if (!who) return none()
    try {
      return await f(who, link, emails)
    } catch (e) {
      if (e instanceof ProposalError)
        throw createGraphQLError(e.message, {
          extensions: { code: e.code, ...(e.reason && { reason: e.reason }) },
        })
      throw e
    }
  }
  private notFound = (): never => {
    throw createGraphQLError('Proposal not found', {
      extensions: { code: 'NOT_FOUND' },
    })
  }
  private notLinked = (): never => {
    throw createGraphQLError(
      'No speaker profile is linked to this account; sign in on the conference site once',
      { extensions: { code: 'FORBIDDEN' } },
    )
  }

  list() {
    return this.run(
      (w) => this.proposals.list(w),
      () => [],
    )
  }
  get(id: string) {
    return this.run((w) => this.proposals.get(w, id), this.notFound)
  }
  submit(input: ProposalFields) {
    return this.run(
      (w, link) => this.proposals.submit(w, input, link),
      this.notLinked,
    )
  }
  createDraft(input: ProposalFields) {
    return this.run((w) => this.proposals.createDraft(w, input), this.notLinked)
  }
  submitDraft(id: string, input: ProposalFields, token?: string | null) {
    return this.run(
      (w, link, emails) =>
        this.proposals.submitDraft(w, id, input, link, { token, emails }),
      this.notFound,
    )
  }
  update(id: string, input: ProposalFields) {
    return this.run((w) => this.proposals.update(w, id, input), this.notFound)
  }
  withdraw(id: string, reason: string) {
    return this.run(
      (w) => this.proposals.withdraw(w, id, reason),
      this.notFound,
    )
  }
}
type Who = { orgId: string; conferenceId: string; speakerId: string }

const forbidden = (message: string) =>
  createGraphQLError(message, { extensions: { code: 'FORBIDDEN' } })

/**
 * Organizer reads of proposals (#2079), for the site acting for a signed-in
 * owner or admin, and for platform operators, whose reads are audited
 * (docs/AUTHORIZATION.md §4). Every check runs before the first fetch, and a
 * refusal is always an error, never an empty answer.
 */
class Organizer extends ScopedRepository {
  constructor(
    private readonly sanity: Pick<Writer, 'fetch'>,
    private readonly identity: DataEnv['IDENTITY'],
    envelope: Envelope,
  ) {
    super(envelope)
  }

  /** proposalId is the one asked for, null for the list. */
  private async as(
    proposalId: string | null,
    ...actions: Action[]
  ): Promise<OrganizerWho> {
    const { userId, orgRole, scopes } = this.tenant
    const { org_id, conference_id } = this.columns
    if (scopes.includes(OPERATOR_SCOPE)) {
      // The operator column alone: a role in the organization adds nothing.
      const operator = principalOf({ ...this.tenant, orgRole: null })
      if (!userId || !actions.every((a) => can(operator, a)))
        throw forbidden('Sign in as a platform operator')
      if (!conference_id) throw forbidden('No conference on this request')
      // Before any fetch. No audit row, no data: a failure here is the answer.
      await this.identity.audit({
        type: 'operator.read',
        actorId: userId,
        organizationId: org_id,
        conferenceId: conference_id,
        operation: proposalId === null ? 'proposals' : 'proposal',
        proposalId,
      })
      return { orgId: org_id, conferenceId: conference_id, speakerId: null }
    }
    if (!scopes.includes(SITE_SCOPE)) throw forbidden('Site requests only')
    if (!userId) throw forbidden('Sign in as an organizer')
    // The role alone, not principalOf: here a scope narrows and never grants.
    const role = principalOfRole(orgRole)
    if (!actions.every((a) => can(role, a)))
      throw forbidden('Organizer role required')
    if (!conference_id) throw forbidden('No conference on this request')
    const { speakerId } = await speakerOf(this.sanity, this.identity, userId)
    // reviewedByMe would be a guess.
    if (!speakerId)
      throw forbidden('No single speaker profile is linked to this account')
    return { orgId: org_id, conferenceId: conference_id, speakerId }
  }

  private proposals?: ReturnType<typeof listProposals>

  /** Aliases share one read; each is still checked and audited. */
  async list() {
    const who = await this.as(null, 'proposal.read')
    return (this.proposals ??= listProposals(this.sanity, who))
  }

  async get(id: string) {
    const who = await this.as(id, 'proposal.read', 'proposal.read_reviews')
    const found = await getProposal(this.sanity, who, id)
    if (!found)
      throw createGraphQLError(NOT_FOUND, { extensions: { code: 'NOT_FOUND' } })
    return found
  }
}

// Operator lane only: platformBatch refuses anything but a PlatformContext.
// One read per page, bounded to the page's conference ids.
export const PROPOSAL_STATUSES = `*[_type == "talk" && conference._ref in $conferenceIds]{ "c": conference._ref, status }`

/**
 * Hand a committed proposal event to konf-notifications (epic #2215). Runs
 * after the response via waitUntil; a failure is logged and never reaches
 * the mutation. `cloudflare:workers` is imported lazily: api/scripts/compose.ts
 * loads the subgraph schema under Node, where the module does not exist.
 */
export function notify(event: NotificationEvent) {
  const failed = (e: unknown) =>
    console.error(
      JSON.stringify({
        event: 'notify.emit_failed',
        type: event.type,
        error: e instanceof Error ? e.message : 'unknown',
      }),
    )
  import('cloudflare:workers')
    .then(({ env, waitUntil }) => {
      const n = (env as { NOTIFICATIONS?: NotificationsBinding }).NOTIFICATIONS
      if (!n) return failed(new Error('no NOTIFICATIONS binding'))
      waitUntil(
        Promise.resolve()
          .then(() => n.send(event))
          .catch(failed),
      )
    })
    .catch(failed)
}

/** Proposal counts per conference, every status included (#2142). */
export type ProposalCounts = { total: number; byStatus: Map<string, number> }

export function createData(env: DataEnv, envelope: Envelope) {
  const client = createClient({
    projectId: env.SANITY_PROJECT_ID,
    dataset: env.SANITY_DATASET,
    apiVersion: '2023-05-03',
    useCdn: true,
    // The dataset is private: no token reads nothing.
    token: env.SANITY_API_TOKEN_READ,
    requestTagPrefix: 'cfp.read',
  })
  const source = new SanityCfpSource(client)
  // Built on first use: the constructor refuses a PlatformContext, and that
  // should fail the resolver, not the whole request.
  let cfps: Cfps | undefined
  let mine: Mine | undefined
  let organizer: Organizer | undefined
  const proposalCounts = platformBatch<ProposalCounts>(
    envelope,
    'operator conference stats: proposals (#2142)',
    async (ids) => {
      const rows = await client.fetch<{ c: string; status: unknown }[]>(
        PROPOSAL_STATUSES,
        { conferenceIds: ids },
      )
      const by = new Map<string, ProposalCounts>()
      for (const r of rows ?? []) {
        const c = by.get(r.c) ?? { total: 0, byStatus: new Map() }
        const k = typeof r.status === 'string' ? r.status : 'unknown'
        c.total++
        c.byStatus.set(k, (c.byStatus.get(k) ?? 0) + 1)
        by.set(r.c, c)
      }
      return by
    },
  )
  return {
    proposalCounts,
    cfp: () => (cfps ??= new Cfps(source, envelope)),
    mine: () =>
      (mine ??= (() => {
        // A speaker's own reads must be fresh and their writes need the write
        // token: no CDN.
        const sanity = createClient({
          projectId: env.SANITY_PROJECT_ID,
          dataset: env.SANITY_DATASET,
          apiVersion: '2023-05-03',
          useCdn: false,
          // Reads fall back to the read token until the write token is set.
          token: env.SANITY_API_TOKEN_WRITE || env.SANITY_API_TOKEN_READ,
          requestTagPrefix: 'cfp.mine',
        })
        const t = envelope.typ === 'tenant' ? envelope : null
        let win: Promise<CfpWindow | null> | undefined
        const window = () =>
          (win ??= t?.conferenceId
            ? env.CONFERENCE.cfpWindow(t.orgId, t.conferenceId)
            : Promise.resolve(null))
        return new Mine(
          new MyProposals(
            sanity,
            window,
            undefined,
            !!env.SANITY_API_TOKEN_WRITE,
            notify,
            env.LATE_SUBMISSION_KEY?.trim(),
            siteEffects(env),
          ),
          sanity,
          env.IDENTITY,
          envelope,
        )
      })()),
    organizer: () =>
      (organizer ??= new Organizer(
        createClient({
          projectId: env.SANITY_PROJECT_ID,
          dataset: env.SANITY_DATASET,
          apiVersion: '2023-05-03',
          // Reviews and contact details: read fresh, and only ever read.
          useCdn: false,
          token: env.SANITY_API_TOKEN_READ,
          requestTagPrefix: 'cfp.organizer',
        }),
        env.IDENTITY,
        envelope,
      )),
  }
}
