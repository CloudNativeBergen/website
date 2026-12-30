import { siteAssertion, siteUrl } from '@runkonf/tenancy/site'
import type { SiteEffect } from './mine'
import type { DataEnv } from './source'

type SiteEffectsEnv = Pick<DataEnv, 'SITE_URL' | 'SITE_EFFECTS_SIGNING_KEY'>

// CFP_CALLER in src/lib/provisioning/service.ts.
const CALLER = { issuer: 'konf-cfp', audience: 'konf-site-effects' }
// Two attempts fit in the 30 s a Worker has for waitUntil after its response.
const ATTEMPTS = 2
const TIMEOUT_MS = 10_000

/**
 * Ask the site to do what follows from a committed submission, withdrawal or
 * edit (#2302): `POST /api/cfp/service/proposal-effects`. Runs after the response via
 * waitUntil, like `notify`; a failure is logged and never reaches the mutation.
 */
export const siteEffects = (env: SiteEffectsEnv) => (effect: SiteEffect) => {
  // Ids and status only: an error can quote the key, and a body can hold names.
  const failed = (
    reason: 'not_configured' | 'no_answer' | 'refused' | 'no_wait_until',
    status?: number,
  ) =>
    console.error(
      JSON.stringify({
        event: 'site_effects.failed',
        effect: effect.event,
        proposalId: effect.proposalId,
        reason,
        status,
      }),
    )
  import('cloudflare:workers')
    .then(({ waitUntil }) => waitUntil(callSite(env, effect, failed)))
    .catch(() => failed('no_wait_until'))
}

/** Never rejects. */
async function callSite(
  env: SiteEffectsEnv,
  { event, proposalId, actorSpeakerId }: SiteEffect,
  failed: (
    reason: 'not_configured' | 'no_answer' | 'refused',
    status?: number,
  ) => void,
) {
  const site = siteUrl(env.SITE_URL)
  const key = env.SITE_EFFECTS_SIGNING_KEY
  if (!site || !key) return failed('not_configured')
  const body = JSON.stringify({ proposalId, event })
  for (let attempt = 1; ; attempt++) {
    let token: string
    try {
      // Signed per attempt: an assertion lives 60 seconds.
      token = await siteAssertion(key, CALLER, actorSpeakerId, body)
    } catch {
      return failed('not_configured')
    }
    const status = await fetch(
      new URL('/api/cfp/service/proposal-effects', site),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-konf-service': token,
        },
        body,
        // Workers support no 'error': a redirect comes back as its 3xx.
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    ).then(
      (res) => res.status,
      () => undefined,
    )
    if (status !== undefined && status >= 200 && status < 300) return
    const retry = status === undefined || status >= 500
    if (!retry || attempt === ATTEMPTS)
      return failed(status === undefined ? 'no_answer' : 'refused', status)
  }
}
