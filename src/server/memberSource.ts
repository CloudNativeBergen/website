import { TRPCError } from '@trpc/server'
import { requestMemberSource } from '@/lib/authz/live-organizer'

/**
 * Refuse a write to `organizers[]` unless Sanity owns the request org's roles
 * (#2101). For an identity-source org the write would grant nothing, only add
 * drift and take effect on a rollback; an unreadable source refuses too.
 */
export async function requireSanityMemberSource(): Promise<void> {
  const source = await requestMemberSource()
  if (source === 'sanity') return
  throw new TRPCError(
    source === 'identity'
      ? {
          code: 'PRECONDITION_FAILED',
          message:
            'This organization manages its organizers in Kontroll (my.konf.app). Invitations and role changes are made there.',
        }
      : {
          code: 'SERVICE_UNAVAILABLE',
          message:
            'Organizers cannot be changed right now. Wait a minute and try again.',
        },
  )
}
