// Identity entry: Better Auth under /api/auth, the login handoff under
// /handoff, its error page at /error, the linked-accounts page at /account, the invitation page at /invite/<id>, the RPC entrypoints, and 404 for everything else.
import { WorkerEntrypoint } from 'cloudflare:workers'
import type {
  ConferencePushEvent,
  OperatorAuditEvent,
  OperatorReadEvent,
} from '@runkonf/tenancy'
import { createAuth, createData } from './data'
import {
  notify,
  recordOperatorRead,
  recordOperatorWrite,
  type PushEnv,
} from './data/push'
import { accountPage } from './account-page'
import { errorPage } from './error-page'
import { handoff, type HandoffEnv } from './handoff'
import { invitePage } from './invite-page'
import { mintOperatorCliToken } from './cli-token'
import { loginTestPage } from './login-test'
import { orgWriteGate } from './org-write-gate'
import graph, { type WorkerEnv } from './worker'

/** LOGIN_TEST_PAGE: "1" on preview only (service.cue) serves GET /test. */
type Env = WorkerEnv & HandoffEnv & PushEnv & { LOGIN_TEST_PAGE?: string }

/**
 * RPC for the gateway, reachable only over a service binding with
 * `"entrypoint": "Membership"`; it has no HTTP route.
 */
export class Membership extends WorkerEntrypoint<Env> {
  principal(userId: string, orgId: string) {
    return createData(this.env).principal(userId, orgId)
  }

  /** Whether identity owns the org's roles (#2101), for `memberAuthority`. */
  isIdentitySource(orgId: string) {
    return createData(this.env).isIdentitySource(orgId)
  }

  /** The public `identityRoleSource` field: yes, no, or null for an unknown org. */
  identityRoleSource(orgId: string) {
    return createData(this.env).identityRoleSource(orgId)
  }
}

/**
 * The identity subgraph (membership mutations, #1923) for the gateway, over a
 * service binding with `"entrypoint": "Graph"`. Not on the public host: the
 * default fetch below 404s /graphql.
 */
export class Graph extends WorkerEntrypoint<Env> {
  fetch(request: Request) {
    return graph.fetch(request, this.env)
  }
}

/**
 * RPC for tenant-directory (`"entrypoint": "Organizations"`), which owns org
 * ids. No HTTP route.
 */
export class Organizations extends WorkerEntrypoint<Env> {
  ensure(id: string, slug: string, name?: string) {
    return createData(this.env).ensureOrganization(id, slug, name)
  }

  /**
   * The orgs a user is a member of (#2036), for `myOrganizations`. The
   * userId comes from tenant-directory's verified envelope, never a caller.
   */
  memberships(userId: string) {
    return createData(this.env).memberships(userId)
  }

  /**
   * Organizer membership sync (#1907), run hourly by tenant-directory's cron.
   * No arguments: the caller cannot widen what it grants. The gateway binds
   * `Membership`, not this class, so it cannot trigger a sync.
   */
  syncMembers() {
    return createData(this.env).syncMembers()
  }

  /**
   * The speaker copy (#2022), run hourly by tenant-directory's cron. No
   * arguments: the caller cannot choose the mode or the people.
   */
  syncSpeakers() {
    return createData(this.env).syncSpeakers()
  }

  /**
   * Self-serve sign-up (#2163): the caller's owner membership, written
   * before tenant-directory answers. userId comes from its verified envelope.
   */
  signupOwner(
    orgId: string,
    slug: string,
    name: string,
    userId: string,
    codeId: string,
  ) {
    return createData(this.env).signupOwner(orgId, slug, name, userId, codeId)
  }

  /** Sign-up's lost-reply check: does `userId` own `orgId`? */
  isOwner(orgId: string, userId: string) {
    return createData(this.env).isOwner(orgId, userId)
  }

  /** tenant-directory's operator writes (complimentary plans, #2129). */
  audit(event: OperatorAuditEvent) {
    return recordOperatorWrite(this.env.DB, event)
  }
}

/**
 * Web push for konf-conference (`"entrypoint": "Push"`, kontroll#61): identity
 * resolves recipients and sends. Only the conference event types pass, so the
 * binding cannot raise member events. Never rejects.
 */
export class Push extends WorkerEntrypoint<Env> {
  send(event: ConferencePushEvent) {
    if (
      event?.type !== 'conference.settings_changed' &&
      event?.type !== 'parity.drift'
    )
      return Promise.resolve()
    return notify(this.env, event)
  }

  /**
   * Operator writes in konf-conference (docs/AUTHORIZATION.md §3.6), recorded
   * in audit_event. Only this shape passes; ids and field names only.
   */
  audit(event: OperatorAuditEvent) {
    return recordOperatorWrite(this.env.DB, event)
  }
}

/**
 * RPC for konf-cfp (`"entrypoint": "SpeakerLink"`, #2078): the user's safe
 * speaker match keys and profile. The userId comes from cfp's verified
 * envelope, never a caller argument. No HTTP route.
 */
export class SpeakerLink extends WorkerEntrypoint<Env> {
  link(userId: string) {
    return createData(this.env).speakerProfiles().speakerLink(userId)
  }

  /** An operator's read of proposals (#2079). Throws unless the row is stored. */
  audit(event: OperatorReadEvent) {
    return recordOperatorRead(this.env.DB, event)
  }
}

export default {
  fetch(request: Request, env: Env) {
    const { pathname } = new URL(request.url)
    if (pathname.startsWith('/api/auth/')) {
      return orgWriteGate(request) ?? createAuth(env.DB, env).handler(request)
    }
    if (pathname === '/handoff' || pathname.startsWith('/handoff/')) {
      return handoff(request, env)
    }
    if (pathname === '/error') return errorPage(request, env)
    if (pathname.startsWith('/invite/')) return invitePage(request, env)
    if (pathname === '/operator/cli-token')
      return mintOperatorCliToken(request, env)
    if (pathname === '/account' && request.method === 'GET') {
      return accountPage(request, env)
    }
    if (
      pathname === '/test' &&
      request.method === 'GET' &&
      env.LOGIN_TEST_PAGE === '1'
    ) {
      return loginTestPage()
    }
    // Only Better Auth, the login handoff, its error page and the preview test page are public. The gateway and tenant-directory use the
    // RPC entrypoints above.
    return new Response('Not found', { status: 404 })
  },
} satisfies ExportedHandler<Env>
