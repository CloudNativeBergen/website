import Link from 'next/link'
import { conferenceBaseUrl } from '@/lib/conference/baseUrl'
import { getSpeakerBriefing } from '@/lib/speaker/briefing'
import { denyNonOrganizer } from '@/lib/authz/page-guard'
import { getEditableScheduleForCurrentDomain } from '@/lib/conference/sanity'
import { resolveConferenceVisibility } from '@/lib/conference/visibility'
import { buildSystemChecks } from '@/lib/system-status/checks'
import { formatTeamSummary } from '@/lib/teams'
import { stripHtml } from '@/lib/html/text'
import { ErrorDisplay, AdminPageHeader } from '@/components/admin'
import {
  SystemStatusSection,
  SelfCheckPanel,
} from '@/components/admin/system-status'
import { StatusBadge } from '@/components/StatusBadge'
import { getAuthSession } from '@/lib/auth'
import { EditConferenceCard } from '@/components/admin/EditConferenceCard'
import { EditOrganizationAnalyticsCard } from '@/components/admin/EditOrganizationAnalyticsCard'
import { ContentJudgementSettings } from '@/components/admin/content-judgement'
import { ThemeSwatchRow } from '@/components/admin/ThemeEditor'
import { DomainVerificationCard } from '@/components/admin/DomainVerificationCard'
import { listConferenceDomainViews } from '@/lib/domain-verification'
import {
  OrganizerActions,
  OrganizerList,
} from '@/components/admin/OrganizersSection'
import { requestMemberSource } from '@/lib/authz/live-organizer'
import { orgMembers } from '@/lib/authz/identity-members'
import { requestDomain } from '@/lib/conference/request-domain'
import { TopicsEditor } from '@/components/admin/TopicsEditor'
import { FormatsEditor } from '@/components/admin/FormatsEditor'
import { TeamsEditor } from '@/components/admin/TeamsEditor'
import { CollapsibleSection } from '@/components/admin/CollapsibleSection'
import { ActivationChecklist } from '@/components/admin/ActivationChecklist'
import { SETTINGS_GROUPS, type SettingsGroup } from '@/lib/settings/groups'
import { APPEARANCE_ROOT } from '@/lib/settings/appearance'
import { resolveActivationChecklist } from '@/lib/settings/activation-server'
import {
  getAllOrganizations,
  getOrganizationById,
} from '@/lib/organization/sanity'
import { effectivePlan } from '@/lib/features/registry'
import { listEntitledFeatures } from '@/lib/features/entitlements'
import { isPlatformOrgRequest } from '@/lib/features/platform'
import { isPlatformOperator } from '@/lib/authz/platform'

// #745: the event binding is platform-set only.
const TICKETING_BINDING_FIELDS = [
  'checkinEventId',
  'titoAccountSlug',
  'titoEventSlug',
]
const TICKETING_BINDING_NOTE =
  'The platform team sets the ticketing event. Contact them to connect or change it.'
import { isWorkshopsEnabledForConference } from '@/lib/features/workshops'
import { PlanFeaturesCard } from './PlanFeaturesCard'
import { applyWorkshopGate } from './planFeatureRows'
import { PlatformOrgManager } from './PlatformOrgManager'
import {
  InfoCard,
  FieldRow,
  StudioEditLink,
  SectionNav,
  SectionHeading,
  SettingsGroupSection,
} from './settingsLayout'
import { SettingsFilter, FilterableCard } from './SettingsFilter'
import { renewalLeadMonths } from '@/lib/sponsor-crm/renewal'
import {
  CalendarIcon,
  GlobeAltIcon,
  MapPinIcon,
  UserGroupIcon,
  DocumentTextIcon,
  TagIcon,
  CurrencyDollarIcon,
  InformationCircleIcon,
  LinkIcon,
  EnvelopeIcon,
  Cog6ToothIcon,
  CpuChipIcon,
  ServerStackIcon,
  BeakerIcon,
  SwatchIcon,
  SparklesIcon,
  EyeIcon,
  EyeSlashIcon,
  ChartBarIcon,
  ShieldCheckIcon,
  ScaleIcon,
} from '@heroicons/react/24/outline'

/** Group id → group metadata, so tier-1 subsections stay single-sourced. */
const GROUP: Record<string, SettingsGroup> = Object.fromEntries(
  SETTINGS_GROUPS.map((g) => [g.id, g]),
)

/**
 * Sanity Studio deep-link (v3 intent URL) for the conference document. Returns
 * null when NEXT_PUBLIC_STUDIO_URL is unset so the "Edit in Studio" affordance
 * simply isn't rendered.
 */
function studioEditUrl(conferenceId: string | undefined): string | null {
  const base = process.env.NEXT_PUBLIC_STUDIO_URL
  if (!base || !conferenceId) return null
  return `${base.replace(/\/$/, '')}/intent/edit/id=${conferenceId};type=conference`
}

/** How many of the four brand logo slots are filled — the summary card's value. */
function filledLogoSlots(conference: {
  logoBright?: string
  logoDark?: string
  logomarkBright?: string
  logomarkDark?: string
}): number {
  return [
    conference.logoBright,
    conference.logoDark,
    conference.logomarkBright,
    conference.logomarkDark,
  ].filter((slot) => typeof slot === 'string' && slot.trim().length > 0).length
}

export default async function AdminSettings() {
  // Guarded before the read: this page reads the sponsor invite link. See
  // denyNonOrganizer for why the admin layout's check is not enough.
  const denied = await denyNonOrganizer()
  if (denied) return denied

  const session = await getAuthSession()
  // #745: only a platform operator may change the ticketing event binding.
  const canEditTicketingBinding = await isPlatformOperator(session?.speaker)

  // READ LIVE (#1345, as on the workshops page): this page reloads straight
  // after a save, and the cached read serves the old values once
  // (`revalidateTag(tag, 'default')` is stale-while-revalidate).
  const { conference, domain, error, settingsUnavailable } =
    await getEditableScheduleForCurrentDomain({
      uncached: true,
      organizers: true,
      topics: true,
      featuredSpeakers: true,
      // This page EDITS the links, so it has to read the stored values back.
      includeSponsorRegistrationLink: true,
      includeSpeakerRegistrationLink: true,
      includeVolunteerRegistrationLink: true,
      includeTicketSetup: true,
      checkSettings: true,
    })

  if (error) {
    return (
      <ErrorDisplay title="Error Loading Conference" message={error.message} />
    )
  }

  if (!conference) {
    return (
      <ErrorDisplay
        title="No Conference Found"
        message="No conference configuration found for the current domain."
      />
    )
  }

  const editUrl = studioEditUrl(conference._id)
  // Once the structured dinner has content, the old text is only a fallback.
  const structuredDinner = !!getSpeakerBriefing({
    speakerInfo: conference.speakerInfo,
  }).dinner
  const visibility = resolveConferenceVisibility(conference)
  // Ownership-verification state per claimed domain (#683). Read here so the
  // card server-renders its real state; the client island refetches once its
  // query goes stale (the provider's staleTime), not on mount.
  // With workshops, each host also shows whether the portal can sign in on
  // it, and if not why (#1298).
  const domainVerifications = conference._id
    ? await listConferenceDomainViews({
        ...conference,
        _id: conference._id,
      })
    : []
  const systemChecks = await buildSystemChecks(conference)
  // "Get started" activation checklist — derived from the conference and the
  // checks we already built above (no extra probing; the resolver reuses them
  // rather than collecting a second set). Rendered at the top of the
  // Configuration tier; auto-collapses once everything required is done. The
  // SAME resolver backs the /admin hero and the unlisted banner, so all three
  // surfaces agree on what is outstanding and on which rows are not this
  // tenant's to complete (#839).
  const activation = await resolveActivationChecklist(
    conference,
    systemChecks,
    {
      eventFacts: true,
    },
  )
  const currentUserId = session?.speaker?._id ?? ''
  const organizerRows = (conference.organizers ?? []).map((org) => ({
    _id: org._id,
    name: org.name,
    image: org.image,
    title: org.title,
  }))

  // #2101: who owns this org's roles decides whether organizers are edited here.
  const memberSource = await requestMemberSource()
  const members =
    memberSource === 'identity' ? await orgMembers(await requestDomain()) : null

  // Plan & feature entitlements for the CURRENT org (read-only card). Skipped
  // entirely when the conference has no organization ref (pre-backfill data).
  const orgId = conference.organization?._ref ?? null
  const organization = orgId ? await getOrganizationById(orgId) : null
  const listedFeatureRows = organization
    ? listEntitledFeatures(
        organization.plan,
        organization.featureOverrides,
        new Date(),
      ).map(({ feature, viaOverride }) => ({
        id: feature.id,
        title: feature.title,
        description: feature.description,
        readiness: feature.readiness,
        viaOverride,
      }))
    : []

  // The workshop gate (#1295) adds a condition the generic list cannot see: a
  // plan-granted `workshops` is OFF until the org's ticketing is enabled and
  // connected. Ask the resolver that owns the decision and show the row as
  // inactive, with the reason — or the card would tell a pro org with no
  // ticketing account that its portal is on while the portal, the admin page
  // and the ticket-sold email all treat it as off.
  const entitledFeatureRows = applyWorkshopGate(
    listedFeatureRows,
    await isWorkshopsEnabledForConference(conference),
  )

  // Cross-tenant list, fetched ONLY when this request's org is the platform
  // org (PLATFORM_ORG_ID contract, src/lib/features/platform.ts).
  const platformOrganizations = (await isPlatformOrgRequest())
    ? await getAllOrganizations()
    : null

  // Homepage composition now lives in the Appearance section; the settings page
  // only reports whether a custom composition exists.
  const usingDefaultHomepage =
    !conference.homepageSections || conference.homepageSections.length === 0

  return (
    <div className="space-y-6">
      <AdminPageHeader
        icon={<Cog6ToothIcon />}
        title="Conference Settings"
        description={
          <>
            Configuration settings for{' '}
            <span className="font-semibold">{conference.title}</span>
          </>
        }
        actionItems={[
          {
            label: 'Appearance',
            href: APPEARANCE_ROOT,
            icon: <SwatchIcon />,
            variant: 'secondary',
          },
          {
            label: 'New edition',
            href: '/admin/settings/new-edition',
            icon: <SparklesIcon />,
            variant: 'secondary',
          },
          {
            label: 'Privacy',
            href: '/admin/settings/privacy',
            icon: <ShieldCheckIcon />,
            variant: 'secondary',
          },
        ]}
      />

      <SectionNav />

      {/* ---- TIER 1: Conference configuration ---- */}
      <section className="space-y-4">
        <SectionHeading
          id="configuration"
          icon={DocumentTextIcon}
          title="Conference configuration"
          description="Content managed in Sanity for this conference."
        />

        {/* "Get started" — the onboarding checklist. Sits above the grouped
            configuration cards and deep-links into them. */}
        <ActivationChecklist
          checklist={activation}
          baseUrl={conferenceBaseUrl(conference)}
        />

        <SettingsFilter>
          {/* ---- Identity & Brand ---- */}
          <SettingsGroupSection
            group={GROUP['identity-brand']}
            icon={InformationCircleIcon}
          >
            <InfoCard
              id="basic-information"
              title="Basic Information"
              icon={InformationCircleIcon}
              editUrl={editUrl}
              action={
                <EditConferenceCard
                  fieldset="basicInfo"
                  initialValues={{
                    title: conference.title,
                    organizer: conference.organizer,
                    city: conference.city,
                    country: conference.country,
                    tagline: conference.tagline,
                    description: conference.description,
                  }}
                />
              }
            >
              <FieldRow label="Title" value={conference.title} />
              <FieldRow label="Organizer" value={conference.organizer} />
              <FieldRow label="City" value={conference.city} />
              <FieldRow label="Country" value={conference.country} />
              <FieldRow label="Tagline" value={conference.tagline} />
              {/* Some datasets store HTML in this plain-text field. Strip the
                  tags (the same helper the ticket pages use) and render the
                  rest as escaped text, clamped to three lines. */}
              <FieldRow
                label="Description"
                value={
                  conference.description
                    ? stripHtml(conference.description)
                    : null
                }
                type="longtext"
              />
            </InfoCard>

            {/* Brand and theming have their own section — this card is a
                read-only summary and the way in, not a second editor. The
                `#identity-brand` anchor is unchanged so existing deep links
                (the ⌘K palette, the activation checklist) still land here. */}
            <InfoCard
              title="Appearance"
              icon={SwatchIcon}
              manageLink={{
                href: APPEARANCE_ROOT,
                label: 'Open Appearance',
              }}
            >
              <div>
                <p className="mb-2 text-xs font-medium text-gray-500 dark:text-gray-400">
                  Brand Colors
                </p>
                <ThemeSwatchRow theme={conference.theme} />
              </div>
              <FieldRow
                label="Logos &amp; marks"
                value={`${filledLogoSlots(conference)} of 4 set`}
              />
              <FieldRow
                label="Homepage"
                value={
                  usingDefaultHomepage
                    ? 'Default (automatic)'
                    : 'Custom composition'
                }
              />
            </InfoCard>

            <InfoCard
              title="Visibility"
              icon={visibility === 'unlisted' ? EyeSlashIcon : EyeIcon}
              action={
                <EditConferenceCard
                  fieldset="visibility"
                  initialValues={{ visibility }}
                />
              }
            >
              <div
                id="visibility"
                className="flex scroll-mt-44 flex-wrap items-center justify-between gap-3 border-b border-gray-200 py-2 last:border-b-0 dark:border-gray-700"
              >
                <dt className="shrink-0 text-sm font-medium text-gray-500 dark:text-gray-400">
                  Status
                </dt>
                <dd className="min-w-0 text-sm sm:text-right">
                  {visibility === 'unlisted' ? (
                    <StatusBadge label="Unlisted" color="yellow" />
                  ) : (
                    <StatusBadge label="Live" color="green" />
                  )}
                </dd>
              </div>
              <p className="pt-1 text-sm text-gray-500 dark:text-gray-400">
                {visibility === 'unlisted'
                  ? 'Reachable by direct link but excluded from sitemaps, robots and search indexing.'
                  : 'Publicly listed and indexed by search engines.'}
              </p>
            </InfoCard>

            {organization ? (
              <PlanFeaturesCard
                plan={effectivePlan(organization.plan)}
                features={entitledFeatureRows}
              />
            ) : null}

            {/* Cross-tenant management — rendered ONLY for the platform org
                (PLATFORM_ORG_ID contract); the platform router re-enforces
                the same gate server-side. */}
            {platformOrganizations ? (
              <PlatformOrgManager organizations={platformOrganizations} />
            ) : null}

            {/* Set-once — collapsed by default. */}
            {/* Labels listed: the collapsed body is not rendered, so the
                card cannot read them from the DOM. */}
            <FilterableCard
              title="Venue Information"
              labels={['Venue Name', 'Venue Address']}
            >
              <CollapsibleSection
                headingLevel={4}
                title="Venue Information"
                icon={<MapPinIcon />}
                action={
                  <>
                    <StudioEditLink editUrl={editUrl} />
                    <EditConferenceCard
                      fieldset="venue"
                      initialValues={{
                        venueName: conference.venueName,
                        venueAddress: conference.venueAddress,
                      }}
                    />
                  </>
                }
              >
                <div className="space-y-3 px-6 py-4">
                  <FieldRow label="Venue Name" value={conference.venueName} />
                  <FieldRow
                    label="Venue Address"
                    value={conference.venueAddress}
                  />
                </div>
              </CollapsibleSection>
            </FilterableCard>
          </SettingsGroupSection>

          {/* ---- Schedule ---- */}
          <SettingsGroupSection group={GROUP['schedule']} icon={CalendarIcon}>
            <InfoCard
              id="dates-timeline"
              title="Dates & Timeline"
              icon={CalendarIcon}
              editUrl={editUrl}
              action={
                <EditConferenceCard
                  fieldset="dates"
                  initialValues={{
                    startDate: conference.startDate,
                    endDate: conference.endDate,
                    cfpStartDate: conference.cfpStartDate,
                    cfpEndDate: conference.cfpEndDate,
                    cfpNotifyDate: conference.cfpNotifyDate,
                    programDate: conference.programDate,
                    travelSupportPaymentDate:
                      conference.travelSupportPaymentDate,
                    travelSupportBudget: conference.travelSupportBudget,
                    earlyBirdEndDate: conference.earlyBirdEndDate,
                    registrationCloseDate: conference.registrationCloseDate,
                    speakersAnnouncedDate: conference.speakersAnnouncedDate,
                    sponsorDeadlineDate: conference.sponsorDeadlineDate,
                    recordingsLiveDate: conference.recordingsLiveDate,
                  }}
                />
              }
            >
              <FieldRow
                label="Start Date"
                value={conference.startDate}
                type="date"
              />
              <FieldRow
                label="End Date"
                value={conference.endDate}
                type="date"
              />
              <FieldRow
                label="CFP Start Date"
                value={conference.cfpStartDate}
                type="date"
              />
              <FieldRow
                label="CFP End Date"
                value={conference.cfpEndDate}
                type="date"
              />
              <FieldRow
                label="CFP Notify Date"
                value={conference.cfpNotifyDate}
                type="date"
              />
              <FieldRow
                label="Program Release Date"
                value={conference.programDate}
                type="date"
              />
              <FieldRow
                label="Travel Support Payment Date"
                value={conference.travelSupportPaymentDate}
                type="date"
              />
              <FieldRow
                label="Travel Support Budget"
                value={conference.travelSupportBudget}
              />
              <FieldRow
                label="Early-Bird End Date"
                value={conference.earlyBirdEndDate}
                type="date"
              />
              <FieldRow
                label="Registration Close Date"
                value={conference.registrationCloseDate}
                type="date"
              />
              <FieldRow
                label="Speakers Announced Date"
                value={conference.speakersAnnouncedDate}
                type="date"
              />
              <FieldRow
                label="Sponsor Deadline"
                value={conference.sponsorDeadlineDate}
                type="date"
              />
              <FieldRow
                label="Recordings Live Date"
                value={conference.recordingsLiveDate}
                type="date"
              />
            </InfoCard>

            <InfoCard
              id="announcement"
              title="Announcement"
              icon={DocumentTextIcon}
              editUrl={editUrl}
              action={
                <EditConferenceCard
                  fieldset="announcement"
                  initialValues={{ announcement: conference.announcement }}
                />
              }
            >
              <FieldRow
                label="Landing-page banner"
                value={
                  Array.isArray(conference.announcement) &&
                  conference.announcement.length > 0
                    ? 'Configured'
                    : null
                }
              />
            </InfoCard>
          </SettingsGroupSection>

          {/* ---- Call for Papers ---- */}
          <SettingsGroupSection
            group={GROUP['call-for-papers']}
            icon={DocumentTextIcon}
          >
            <InfoCard
              id="cfp-goals"
              title="CFP & Revenue Goals"
              icon={CurrencyDollarIcon}
              editUrl={editUrl}
              action={
                <EditConferenceCard
                  fieldset="cfpGoals"
                  initialValues={{
                    cfpSubmissionGoal: conference.cfpSubmissionGoal,
                    cfpLightningGoal: conference.cfpLightningGoal,
                    cfpPresentationGoal: conference.cfpPresentationGoal,
                    cfpWorkshopGoal: conference.cfpWorkshopGoal,
                    sponsorRevenueGoal: conference.sponsorRevenueGoal,
                    sponsorRenewalLeadMonths:
                      conference.sponsorRenewalLeadMonths,
                  }}
                />
              }
            >
              <FieldRow
                label="CFP Submission Goal"
                value={conference.cfpSubmissionGoal}
              />
              <FieldRow
                label="Lightning Talk Goal"
                value={conference.cfpLightningGoal}
              />
              <FieldRow
                label="Presentation Goal"
                value={conference.cfpPresentationGoal}
              />
              <FieldRow
                label="Workshop Goal"
                value={conference.cfpWorkshopGoal}
              />
              <FieldRow
                label="Sponsor Revenue Goal"
                value={conference.sponsorRevenueGoal}
              />
              <FieldRow
                label="Sponsor Renewal Lead Time"
                value={`${renewalLeadMonths(conference)} months`}
              />
            </InfoCard>
          </SettingsGroupSection>

          {/* ---- Tickets & Registration ---- */}
          <SettingsGroupSection
            group={GROUP['tickets-registration']}
            icon={TagIcon}
          >
            <InfoCard
              id="registration"
              unavailable={settingsUnavailable}
              title="Registration"
              icon={DocumentTextIcon}
              editUrl={editUrl}
              action={
                <EditConferenceCard
                  fieldset="registration"
                  initialValues={{
                    registrationEnabled: conference.registrationEnabled,
                    registrationLink: conference.registrationLink,
                    volunteerRegistrationLink:
                      conference.volunteerRegistrationLink,
                    sponsorRegistrationLink: conference.sponsorRegistrationLink,
                    speakerRegistrationLink: conference.speakerRegistrationLink,
                  }}
                />
              }
            >
              <FieldRow
                label="Registration Enabled"
                value={conference.registrationEnabled}
                type="boolean"
              />
              <FieldRow
                label="Registration Link"
                value={conference.registrationLink}
                type="url"
              />
              <FieldRow
                label="Volunteer Registration Link"
                value={conference.volunteerRegistrationLink}
                type="url"
              />
              <FieldRow
                label="Sponsor Registration Link"
                value={conference.sponsorRegistrationLink}
                type="url"
              />
              <FieldRow
                label="Speaker Registration Link"
                value={conference.speakerRegistrationLink}
                type="url"
              />
            </InfoCard>

            <InfoCard
              id="ticketing"
              title="Ticketing"
              icon={LinkIcon}
              editUrl={editUrl}
              action={
                <EditConferenceCard
                  fieldset="ticketingIds"
                  readOnlyFields={
                    canEditTicketingBinding
                      ? undefined
                      : TICKETING_BINDING_FIELDS
                  }
                  readOnlyNote={TICKETING_BINDING_NOTE}
                  initialValues={{
                    ticketingProvider: conference.ticketingProvider,
                    checkinCustomerId: conference.checkinCustomerId,
                    checkinEventId: conference.checkinEventId,
                    titoAccountSlug: conference.titoAccountSlug,
                    titoEventSlug: conference.titoEventSlug,
                  }}
                />
              }
            >
              <FieldRow
                label="Ticketing Provider"
                value={conference.ticketingProvider ?? 'checkin'}
              />
              {!canEditTicketingBinding && (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  {TICKETING_BINDING_NOTE}
                </p>
              )}
              {conference.ticketingProvider === 'tito' ? (
                <>
                  <FieldRow
                    label="Tito Account Slug"
                    value={conference.titoAccountSlug}
                  />
                  <FieldRow
                    label="Tito Event Slug"
                    value={conference.titoEventSlug}
                  />
                </>
              ) : (
                <>
                  <FieldRow
                    label="Checkin Customer ID"
                    value={conference.checkinCustomerId}
                  />
                  <FieldRow
                    label="Checkin Event ID"
                    value={conference.checkinEventId}
                  />
                </>
              )}
            </InfoCard>

            <InfoCard
              id="local-information"
              title="Local Information"
              icon={MapPinIcon}
              editUrl={editUrl}
              action={
                <EditConferenceCard
                  fieldset="localInfo"
                  hiddenFields={
                    structuredDinner ? ['speakerDinnerInfo'] : undefined
                  }
                  initialValues={{
                    venueTravelInfo: conference.venueTravelInfo,
                    speakerDinnerInfo: conference.speakerDinnerInfo,
                    localRecommendations: conference.localRecommendations,
                    cateringInfo: conference.cateringInfo,
                    afterpartyInfo: conference.afterpartyInfo,
                    socialHashtag: conference.socialHashtag,
                  }}
                />
              }
            >
              <FieldRow
                label="Getting to the venue"
                value={conference.venueTravelInfo}
              />
              {structuredDinner ? (
                <Link
                  href="/admin/speakers/info"
                  className="inline-flex items-center text-sm font-medium text-blue-600 hover:underline dark:text-blue-400"
                >
                  Edit the speaker dinner under Speakers → Speaker Info
                </Link>
              ) : (
                <FieldRow
                  label="Speaker dinner"
                  value={conference.speakerDinnerInfo}
                />
              )}
              <FieldRow
                label="Local recommendations"
                value={conference.localRecommendations}
              />
              <FieldRow
                label="Food and drinks"
                value={conference.cateringInfo}
              />
              <FieldRow
                label="After the conference"
                value={conference.afterpartyInfo}
              />
              <FieldRow
                label="Event hashtag"
                value={conference.socialHashtag}
              />
            </InfoCard>

            <InfoCard
              id="analytics"
              title="Analytics"
              icon={ChartBarIcon}
              editUrl={editUrl}
              action={
                <EditOrganizationAnalyticsCard
                  initialToken={organization?.analyticsPosthogToken}
                />
              }
            >
              <FieldRow
                label="PostHog project token (organization)"
                value={organization?.analyticsPosthogToken}
              />
              {organization?.analyticsPosthogToken ? (
                <p className="pt-2 text-sm text-gray-500 dark:text-gray-400">
                  PostHog (EU) serves analytics on every edition run by this
                  organization. Visitors are counted anonymously until they
                  accept the analytics cookie.
                </p>
              ) : (
                <p className="pt-2 text-sm text-gray-500 dark:text-gray-400">
                  No analytics of your own is served on this site; only the
                  platform&apos;s cookie-less Vercel Analytics runs. Add your
                  organization&apos;s PostHog project token to start collecting
                  visitor statistics into your own project.
                </p>
              )}
            </InfoCard>
          </SettingsGroupSection>

          {/* ---- Team & Content ---- */}
          <SettingsGroupSection
            group={GROUP['team-content']}
            icon={UserGroupIcon}
          >
            <InfoCard
              id="organizers-teams"
              title="Organizers & Teams"
              icon={UserGroupIcon}
              editUrl={editUrl}
              action={
                <>
                  <OrganizerActions
                    source={memberSource}
                    organizers={organizerRows}
                    currentUserId={currentUserId}
                  />
                  <TeamsEditor
                    teams={(conference.teams ?? []).map((team) => ({
                      _key: team._key,
                      key: team.key,
                      title: team.title,
                      members: Array.isArray(team.members)
                        ? (team.members as unknown as string[])
                        : [],
                      slackChannel: team.slackChannel,
                      emailIdentity: team.emailIdentity,
                    }))}
                    organizers={organizerRows.map((o) => ({
                      _id: o._id,
                      name: o.name,
                    }))}
                  />
                </>
              }
            >
              <OrganizerList
                source={memberSource}
                organizers={conference.organizers}
                members={members}
                orgId={orgId}
              />
              {conference.teams && conference.teams.length > 0 && (
                <div className="border-b border-gray-200 py-2 last:border-b-0 dark:border-gray-700">
                  <dt className="mb-2 text-sm font-medium text-gray-500 dark:text-gray-400">
                    Teams
                  </dt>
                  <dd className="space-y-1">
                    {conference.teams.map((team) => (
                      <div
                        key={team._key ?? team.key}
                        className="min-w-0 text-sm break-words text-gray-900 dark:text-white"
                      >
                        {formatTeamSummary(team)}
                      </div>
                    ))}
                  </dd>
                </div>
              )}
            </InfoCard>

            <InfoCard
              id="communication"
              unavailable={settingsUnavailable}
              title="Communication"
              icon={EnvelopeIcon}
              editUrl={editUrl}
              action={
                <EditConferenceCard
                  fieldset="communication"
                  initialValues={{
                    contactEmail: conference.contactEmail,
                    cfpEmail: conference.cfpEmail,
                    sponsorEmail: conference.sponsorEmail,
                    salesNotificationChannel:
                      conference.salesNotificationChannel,
                    cfpNotificationChannel: conference.cfpNotificationChannel,
                    speakerSlackChannel: conference.speakerSlackChannel,
                    volunteerSlackInviteUrl: conference.volunteerSlackInviteUrl,
                    speakerSlackInviteUrl: conference.speakerSlackInviteUrl,
                  }}
                />
              }
            >
              <FieldRow
                label="Contact Email"
                value={conference.contactEmail}
                type="email"
              />
              <FieldRow
                label="CFP Email"
                value={conference.cfpEmail}
                type="email"
              />
              <FieldRow
                label="Sponsor Email"
                value={conference.sponsorEmail}
                type="email"
              />
              <FieldRow
                label="Volunteer Slack Invite Link"
                value={conference.volunteerSlackInviteUrl}
                type="url"
              />
              <FieldRow
                label="Speaker Slack Invite Link"
                value={conference.speakerSlackInviteUrl}
                type="url"
              />
              <FieldRow
                label="Sales / Weekly Update Channel"
                value={conference.salesNotificationChannel}
              />
              <FieldRow
                label="CFP Notification Channel"
                value={conference.cfpNotificationChannel}
              />
              <FieldRow
                label="Speakers Slack Channel"
                value={conference.speakerSlackChannel}
              />
            </InfoCard>

            <InfoCard
              id="domains-social-links"
              title="Domains & Social Links"
              icon={GlobeAltIcon}
              editUrl={editUrl}
              action={
                <>
                  <EditConferenceCard
                    fieldset="socialLinks"
                    initialValues={{ socialLinks: conference.socialLinks }}
                  />
                  <EditConferenceCard
                    fieldset="domains"
                    initialValues={{ domains: conference.domains }}
                    currentDomain={domain}
                  />
                </>
              }
            >
              <FieldRow
                label="Domains"
                value={conference.domains}
                type="array"
              />
              <FieldRow
                label="Social Links"
                value={conference.socialLinks}
                type="links"
              />
            </InfoCard>

            <InfoCard title="Domain Verification" icon={ShieldCheckIcon}>
              <div id="domain-verification" className="scroll-mt-44">
                <p className="mb-3 text-sm text-gray-500 dark:text-gray-400">
                  Claiming a domain is not the same as owning it. Publish the
                  DNS TXT record below to prove control. We re-check it every
                  day and drop a domain from the sign-in redirect allowlist the
                  moment the record stops resolving.
                </p>
                <DomainVerificationCard initialDomains={domainVerifications} />
              </div>
            </InfoCard>

            <InfoCard
              id="topics-formats"
              title="Topics & Formats"
              icon={TagIcon}
              action={
                <>
                  <FormatsEditor selectedFormats={conference.formats ?? []} />
                  <TopicsEditor
                    selectedTopics={(conference.topics ?? []).map((t) => ({
                      _id: t._id,
                      title: t.title,
                      color: t.color,
                    }))}
                  />
                </>
              }
            >
              <FieldRow
                label="Available Formats"
                value={conference.formats}
                type="formats"
              />
              <FieldRow
                label="Available Topics"
                value={conference.topics}
                type="array"
              />
            </InfoCard>

            {/* Organization-wide, like Analytics: one switch for every
                edition (Content judgement spec §5). */}
            {organization ? (
              <InfoCard title="Content judgement" icon={ScaleIcon}>
                <ContentJudgementSettings
                  enabled={organization.contentJudgement?.enabled === true}
                  changedAt={organization.contentJudgement?.changedAt}
                  changedByName={organization.contentJudgement?.changedByName}
                />
              </InfoCard>
            ) : null}
          </SettingsGroupSection>
        </SettingsFilter>
      </section>

      {/* ---- Tools ---- */}
      <section className="space-y-4">
        <SectionHeading
          id="tools"
          icon={CpuChipIcon}
          title="Tools"
          description="Standalone admin tools that live on their own pages, kept off the sidebar to keep navigation short."
        />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <InfoCard
            title="Agents"
            icon={CpuChipIcon}
            manageLink={{ href: '/admin/agents', label: 'Open Agents' }}
          >
            <p className="text-sm text-gray-500 dark:text-gray-400">
              AI agents and automations for this conference — moved here from
              the sidebar to keep the navigation compact.
            </p>
          </InfoCard>
        </div>
      </section>

      {/* ---- TIER 2: System status ---- */}
      <section className="space-y-4">
        <SectionHeading
          id="system-status"
          icon={ServerStackIcon}
          title="System status"
          description="Environment configuration and live integration health. Secrets are shown only as a sha256 fingerprint and length — never their value."
        />
        <SystemStatusSection checks={systemChecks} />
      </section>

      {/* ---- Self-check probes ---- */}
      <section className="space-y-4">
        <SectionHeading
          id="self-check"
          icon={BeakerIcon}
          title="Self-check"
          description="Actively exercise an integration end to end. These deliver real messages, so they are rate-limited."
        />
        <SelfCheckPanel />
      </section>
    </div>
  )
}
