import { NextRequest, NextResponse } from 'next/server'
import { unstable_noStore as noStore } from 'next/cache'
import { z } from 'zod'
import {
  SERVICE_ASSERTION_HEADER,
  TENANT_DIRECTORY_CALLER,
  verifyServiceAssertion,
} from '@/lib/provisioning'
import {
  refreshEditionHosts,
  takeAliasHost,
} from '@/lib/conference/platformEditionHosts'

/**
 * `POST /api/provisioning/service/alias`: tenant-directory's go-live step
 * (#2119). An edition is being published, so the org's short address moves to
 * it in Sanity; tenant-directory moves its own row after a 200. Same
 * body-bound assertion as `../conferences`; who may publish was decided there.
 *
 *   body: { orgId, conferenceId, host, incumbentId }
 *   200 { moved }   false: an edition that starts later keeps the address
 *
 * Without an address to move, the edition's caches are refreshed on all its
 * own hosts and nothing is written:
 *
 *   body: { orgId, conferenceId }
 *   200 { moved: false }
 *
 *   400 { error: "invalid_request", code }
 *   401 { error: "unauthorized" }
 *   409 { error: "conflict", code }  not_an_edition | domain_claimed |
 *                                    platform_host_unavailable | last_address
 *   500 { error: "internal_error" }  nothing moved, or safe to repeat
 */

const id = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)
const Move = z.object({
  orgId: id,
  conferenceId: id,
  // Interpolated into an unset path, so only hostname characters.
  host: z
    .string()
    .max(253)
    .regex(/^[a-z0-9.-]+$/),
  incumbentId: id,
})
// Strict: half a move is a mistake, never a refresh.
const Refresh = z.strictObject({ orgId: id, conferenceId: id })
const Body = z.union([Move, Refresh])

const reply = (status: number, error: string, code?: string) =>
  NextResponse.json({ error, ...(code ? { code } : {}) }, { status })

export async function POST(request: NextRequest): Promise<NextResponse> {
  noStore()
  try {
    const raw = await request.text()
    const userId = await verifyServiceAssertion(
      request.headers.get(SERVICE_ASSERTION_HEADER),
      process.env.TENANT_DIRECTORY_PUBLIC_KEYS,
      raw,
      TENANT_DIRECTORY_CALLER,
    )
    if (!userId) return reply(401, 'unauthorized')

    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      return reply(400, 'invalid_request', 'invalid_json')
    }
    const body = Body.safeParse(json)
    if (!body.success)
      return reply(400, 'invalid_request', 'schema_validation_failed')
    const { orgId, ...rest } = body.data

    if (!('host' in rest)) {
      const found = await refreshEditionHosts({
        organizationId: orgId,
        conferenceId: rest.conferenceId,
      })
      if (!found) return reply(409, 'conflict', 'not_an_edition')
      return NextResponse.json({ moved: false })
    }

    const out = await takeAliasHost({ organizationId: orgId, ...rest })
    if (!out.ok) return reply(409, 'conflict', out.code)
    console.info(
      `[provisioning/service] ${rest.host} ${out.moved ? 'moved to' : 'not moved to'} ${rest.conferenceId} of ${orgId} by ${userId}`,
    )
    return NextResponse.json({ moved: out.moved })
  } catch (error) {
    console.error('[provisioning/service] alias move failed', error)
    return reply(500, 'internal_error')
  }
}
