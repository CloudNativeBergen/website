import { ArrowTopRightOnSquareIcon } from '@heroicons/react/24/outline'
import { FieldRow } from '@/components/admin/FieldRow'
import {
  OrganizersEditor,
  type OrganizersEditorProps,
} from '@/components/admin/OrganizersEditor'
import { OrganizerInvitesEditor } from '@/components/organizer-invite'
import type { requestMemberSource } from '@/lib/authz/live-organizer'
import type { OrgMember } from '@/lib/authz/identity-members'

type MemberSource = Awaited<ReturnType<typeof requestMemberSource>>

/** The organizer editors, only where Sanity owns the org's roles (#2101). */
export function OrganizerActions({
  source,
  organizers,
  currentUserId,
}: { source: MemberSource } & Pick<
  OrganizersEditorProps,
  'organizers' | 'currentUserId'
>) {
  if (source !== 'sanity') return null
  return (
    <>
      <OrganizersEditor organizers={organizers} currentUserId={currentUserId} />
      <OrganizerInvitesEditor />
    </>
  )
}

const ROLE_ORDER = ['owner', 'admin']
const rank = (role: string) => {
  const i = ROLE_ORDER.indexOf(role)
  return i < 0 ? ROLE_ORDER.length : i
}

/**
 * The organizers of the org. Where identity owns the roles it is a read-only
 * list of the org's members with a link to Kontroll, the only place that
 * changes them (docs/AUTHORIZATION.md §8).
 */
export function OrganizerList({
  source,
  organizers,
  members,
  orgId,
}: {
  source: MemberSource
  organizers: { name?: string }[] | undefined
  /** Identity's members; null when they could not be read. */
  members: OrgMember[] | null
  orgId: string | null
}) {
  if (source === 'sanity')
    return (
      <FieldRow
        label="Organizers"
        value={organizers?.map((org) => org.name ?? '')}
        type="team"
      />
    )
  return (
    <div className="border-b border-gray-200 py-2 last:border-b-0 dark:border-gray-700">
      <p
        data-field-label=""
        className="mb-2 text-sm font-medium text-gray-500 dark:text-gray-400"
      >
        Members
      </p>
      {source === 'unknown' || !members ? (
        <p role="status" className="text-sm text-gray-700 dark:text-gray-300">
          The members cannot be shown right now. Reload the page, or see them in
          Kontroll.
        </p>
      ) : (
        <ul className="space-y-1">
          {[...members]
            .sort((a, b) => rank(a.role) - rank(b.role))
            .map((m) => (
              <li
                key={m.userId}
                className="flex items-baseline justify-between gap-3 text-sm text-gray-900 dark:text-white"
              >
                <span className="min-w-0 break-words">
                  {m.name || 'No name'}
                </span>
                <span className="shrink-0 text-gray-500 dark:text-gray-400">
                  {m.role}
                </span>
              </li>
            ))}
        </ul>
      )}
      <p className="mt-3 text-sm text-gray-600 dark:text-gray-400">
        Owners and admins are the organizers. Invite people and change roles in
        Kontroll.
      </p>
      <a
        href={
          orgId
            ? `https://my.konf.app/orgs/${encodeURIComponent(orgId)}/members`
            : 'https://my.konf.app'
        }
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-[44px] items-center gap-1.5 text-sm font-semibold text-brand-cloud-blue hover:underline dark:text-blue-400"
      >
        Manage members in Kontroll
        <ArrowTopRightOnSquareIcon className="h-4 w-4" aria-hidden="true" />
      </a>
    </div>
  )
}
