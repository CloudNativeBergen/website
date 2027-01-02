import { BackgroundImage } from '@/components/BackgroundImage'
import { Container } from '@/components/Container'
import { ContentCard } from '@/components/ContentCard'
import { getConferenceForDomain } from '@/lib/conference/sanity'
import { isConferenceUnavailable, isUnknownHost } from '@/lib/conference/guard'
import {
  discloses,
  internationalTransferProcessors,
  resolveLegalConfig,
  resolveSubprocessorDisclosure,
} from '@/lib/legal'
import {
  PhotoWallCookieNote,
  PhotoWallPrivacy,
  ContentJudgementPrivacy,
  SessionFeedbackCookieNote,
  SessionFeedbackPrivacy,
  SharedWorkshopLoginNotice,
  SubprocessorList,
  WorkshopEarlyAccessCookieNote,
  WorkshopEarlyAccessSponsorItem,
  WorkshopSessionCookieItem,
  WorkshopSignInCookieNote,
} from '@/components/legal'
import { AnalyticsChoice } from '@/components/analytics'
import { resolveMetadataBrand } from '@/lib/seo/brand'
import { ErrorDisplay } from '@/components/admin'
import {
  ShieldCheckIcon,
  DocumentTextIcon,
  UserGroupIcon,
  GlobeAltIcon,
  ScaleIcon,
  BanknotesIcon,
  ChatBubbleLeftRightIcon,
  CogIcon,
  EnvelopeIcon,
  ChartBarIcon,
  BuildingOfficeIcon,
  ClockIcon,
  LockClosedIcon,
  EyeIcon,
  TrashIcon,
  ArrowPathIcon,
  ExclamationTriangleIcon,
  PhoneIcon,
  PencilIcon,
  PauseIcon,
  ArrowUpTrayIcon,
  NoSymbolIcon,
  UserIcon,
  VideoCameraIcon,
  PhotoIcon,
  BookOpenIcon,
  CalendarIcon,
  CheckIcon,
  ChatBubbleOvalLeftIcon,
  FlagIcon,
  HandRaisedIcon,
  UserMinusIcon,
  TicketIcon,
  MegaphoneIcon,
} from '@heroicons/react/24/outline'
import { cacheLife, cacheTag } from 'next/cache'
import { conferenceTag, organizationTag } from '@/lib/cache/tags'
import { headers } from 'next/headers'
import type { Metadata } from 'next'
import { canonicalAlternates } from '@/lib/seo/canonical'
import { authOrigin } from '@/lib/workshop/central-sign-in/decision'

export async function generateMetadata(): Promise<Metadata> {
  const brand = await resolveMetadataBrand()
  return {
    title: { absolute: `Privacy Policy - ${brand}` },
    description: `Privacy policy and data protection information for ${brand}`,
    alternates: await canonicalAlternates('/privacy'),
  }
}

async function CachedPrivacyContent({ domain }: { domain: string }) {
  'use cache'
  cacheLife('hours')
  cacheTag('content:privacy')

  const {
    conference,
    error: conferenceError,
    status,
  } = await getConferenceForDomain(domain, { includeTicketSetup: true })

  if (conference?._id) {
    cacheTag(conferenceTag(conference._id))
  }

  // `resolveLegalConfig` below reads the ORGANIZATION document (controller
  // name, contact email, jurisdiction, supervisory authority) by a second fetch
  // on `organization._ref` — not a GROQ deref — so `conferenceTag` alone does
  // not cover it. Tag the organization too, or an organizer renaming their org
  // or changing its contact email keeps serving a stale data controller on the
  // page that names it.
  const orgRef = conference?.organization?._ref
  if (orgRef) {
    cacheTag(organizationTag(orgRef))
  }

  // A FAILED conference read is checked FIRST and gets its own state (#848/#855).
  // With no conference document there is no controller to name and no
  // integration configuration to read, so every claim on this page — who the
  // controller is, which processors are in the chain — would be invented. This
  // is the one case where the honest answer is an error rather than a
  // conservative over-disclosure: there is nothing left to over-disclose FROM.
  if (isConferenceUnavailable({ conference, error: conferenceError, status })) {
    return (
      <ErrorDisplay
        title="Privacy Policy Temporarily Unavailable"
        message="We could not load this event's configuration, and this page must not state who processes your data unless it can confirm it. Please try again shortly."
      />
    )
  }

  if (isUnknownHost({ conference, error: conferenceError, status })) {
    return (
      <ErrorDisplay
        title="Error Loading Conference"
        message={
          conferenceError?.message ??
          'No conference is configured for this domain.'
        }
      />
    )
  }

  const lastUpdated = 'January 2, 2027'
  const legal = await resolveLegalConfig(conference)
  const contactEmail = legal.contactEmail
  // EMPTY when no legal entity could be resolved. `legal.controllerResolved`
  // gates every place this is printed; the neutral phrase below is used in
  // running prose so a sentence still reads, without naming anyone.
  const organizationName = legal.controllerResolved
    ? legal.controllerName
    : 'The organizer of this event'

  // The tenant's REAL subprocessor chain (#690), derived from its ticketing
  // binding, organization analytics token, Slack token and workshop entitlement.
  // An unresolvable signal DISCLOSES rather than omits — see
  // `@/lib/legal/subprocessors` for the two rules.
  const subprocessors = await resolveSubprocessorDisclosure(conference)
  const usesWorkOS = discloses(subprocessors, 'workos')
  // Where the sign-in's own short-lived cookies are set besides this site:
  // the host `WORKSHOP_AUTH_ORIGIN` names. Unset, there is no other host.
  const configuredAuthOrigin = authOrigin()
  const signInHost =
    typeof configuredAuthOrigin === 'object' ? configuredAuthOrigin.host : null
  const overseasProcessors = internationalTransferProcessors(subprocessors)
  // PostHog is anonymous by default with ONE optional cookie. Without an
  // organization token, only the platform's cookie-less Vercel insights run.
  const usesPostHog = discloses(subprocessors, 'posthog')
  // Content judgement (spec §13.2): the section shows exactly when OpenRouter
  // is disclosed, while the organization has it on or still stores any
  // Judgement, and as possible when that could not be read.
  const usesContentJudgement = discloses(subprocessors, 'openrouter')

  return (
    <>
      <div className="relative py-20 sm:pt-36 sm:pb-24 print:py-8">
        <BackgroundImage className="-top-36 -bottom-14 print:hidden" />
        <Container className="relative print:max-w-none print:px-0">
          <div className="mx-auto max-w-4xl print:max-w-none">
            <h1 className="font-jetbrains text-4xl font-bold tracking-tighter text-brand-cloud-blue sm:text-6xl dark:text-blue-400 print:mb-4 print:text-3xl print:font-bold print:text-black">
              Privacy Policy
            </h1>
            <div className="font-inter mt-6 space-y-6 text-xl tracking-tight text-brand-slate-gray dark:text-gray-300 print:mt-4 print:space-y-4 print:text-base print:text-black">
              <p className="print:leading-relaxed">
                We collect your information to organize conferences and manage
                speaker applications, using privacy-friendly analytics to
                improve our website. We&apos;re committed to protecting your
                data and never sell your personal information to third parties.
              </p>
              <p className="print:leading-relaxed">
                This policy explains what data we collect, how we use it, and
                your rights under GDPR. We only gather information necessary for
                conference operations, speaker coordination, and providing you
                with the best possible event experience.
              </p>
              <p className="text-xl tracking-tight print:text-base print:font-semibold">
                <strong>Last updated:</strong> {lastUpdated}
              </p>
            </div>
          </div>

          <ContentCard>
            <div className="prose prose-lg dark:prose-invert print:prose-base max-w-none print:max-w-none">
              <div className="space-y-8 print:space-y-6">
                {/* Section 1: Who We Are */}
                <section
                  id="who-we-are"
                  className="space-y-6 print:break-before-page print:break-inside-avoid print:space-y-4"
                >
                  <div className="flex items-center space-x-3 print:space-x-0">
                    <BuildingOfficeIcon className="h-6 w-6 text-gray-600 dark:text-gray-400 print:hidden" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue dark:text-blue-400 print:mb-3 print:text-xl print:font-bold print:text-black">
                      1. Who We Are
                    </h2>
                  </div>{' '}
                  <div className="space-y-4 print:space-y-3">
                    {/*
                      Neither the seat nor the subject matter may be invented:
                      an unresolved location drops the clause entirely, and the
                      topic sentence names the tenant's own event instead of
                      asserting "cloud native technologies" for everybody.
                    */}
                    <p className="text-base leading-7 text-gray-700 dark:text-gray-300 print:leading-relaxed print:text-black">
                      {organizationName} is a conference organizer
                      {legal.location ? ` based in ${legal.location}` : ''}.
                      This notice covers the personal data we process in
                      connection with {conference?.title || 'our events'}.
                    </p>

                    <div className="rounded-lg bg-gray-50 p-4 dark:bg-gray-800/50 print:border print:border-gray-300 print:bg-white print:p-3">
                      <div className="space-y-2 text-sm print:space-y-1 print:text-base">
                        {/*
                          NEVER a substitute name (#848). The controller used to
                          fall back to `PLATFORM_NAME`, so a failed organization
                          read published the PLATFORM as the data controller of a
                          customer's event — misdirecting every Article 15-21
                          request. An unresolved controller now says so.
                        */}
                        <div>
                          <span className="font-medium text-gray-900 dark:text-white print:text-black">
                            Data Controller:
                          </span>{' '}
                          {legal.controllerResolved ? (
                            <span className="text-gray-700 dark:text-gray-300 print:text-black">
                              {legal.controllerName}
                            </span>
                          ) : (
                            <span className="font-medium text-amber-700 dark:text-amber-400 print:text-black">
                              {legal.identityReadFailed
                                ? 'Could not be confirmed right now — please use the contact address below.'
                                : 'Not configured. The event organizer has not registered a legal entity for this notice.'}
                            </span>
                          )}
                        </div>
                        <div>
                          <span className="font-medium text-gray-900 dark:text-white print:text-black">
                            Contact:
                          </span>{' '}
                          <span className="text-gray-700 dark:text-gray-300 print:text-black">
                            {contactEmail}
                          </span>
                        </div>
                        <div>
                          <span className="font-medium text-gray-900 dark:text-white">
                            Location:
                          </span>{' '}
                          <span className="text-gray-700 dark:text-gray-300">
                            {legal.location}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </section>

                {/* Section 2: What Personal Data We Collect */}
                <section
                  id="personal-data-collection"
                  className="space-y-6 print:break-before-page print:space-y-4"
                >
                  <div className="flex items-center space-x-3 print:space-x-0">
                    <DocumentTextIcon className="h-6 w-6 text-gray-600 dark:text-gray-400 print:hidden" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue print:mt-6 print:mb-3 print:text-xl print:font-bold print:text-black">
                      2. What Personal Data We Collect
                    </h2>
                  </div>{' '}
                  <div className="space-y-6">
                    {/* Speaker Information */}
                    <div className="rounded-lg border border-blue-200 bg-blue-50 p-6 dark:border-blue-800 dark:bg-blue-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-blue-800 dark:text-blue-200">
                        <UserGroupIcon className="mr-3 h-5 w-5" />
                        Speaker Information
                      </h3>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-blue-800 dark:text-blue-200">
                            Contact & Professional
                          </h4>
                          <ul className="space-y-1 text-sm text-blue-700 dark:text-blue-300">
                            <li>• Name, email address, professional title</li>
                            <li>• Biography and company affiliation</li>
                            <li>
                              • Social media links and professional profiles
                            </li>
                            <li>• Profile photos and presentation history</li>
                            <li>• Country of residence (optional)</li>
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-blue-800 dark:text-blue-200">
                            Authentication & Diversity
                          </h4>
                          <ul className="space-y-1 text-sm text-blue-700 dark:text-blue-300">
                            <li>
                              • GitHub/LinkedIn profile information (when
                              signing in)
                            </li>
                            <li>
                              • Optional diversity and inclusion details,
                              including self-reported gender (special category
                              data, collected only with your explicit consent
                              and used only for aggregate diversity reporting)
                            </li>
                            <li>• Local speaker status (optional)</li>
                            <li>
                              • Whether you have asked not to be tagged in
                              social posts, and when you asked (see Social Media
                              Promotion &amp; Tagging below)
                            </li>
                            <li>
                              • Web push notification subscriptions (browser
                              endpoint and device type), stored only if you opt
                              in to push notifications and removed when you turn
                              them off
                            </li>
                            <li>
                              • Per-category push notification preferences
                              (whether you receive proposal decisions, talk
                              confirmations, co-speaker invites, messages, and
                              other updates), stored on your speaker profile
                            </li>
                          </ul>
                        </div>
                      </div>
                      <div className="mt-4">
                        <h4 className="mb-2 font-medium text-blue-800 dark:text-blue-200">
                          How You Found the Call for Papers
                        </h4>
                        <ul className="space-y-1 text-sm text-blue-700 dark:text-blue-300">
                          <li>
                            • If you reached the call for papers through one of
                            our social media posts, the campaign tags on that
                            link (which campaign and which post — for example
                            &quot;call for papers&quot; and &quot;launch
                            announcement&quot;) are saved with the proposal you
                            submit. They contain no identifier and nothing about
                            you; they tell the organizers which of their posts
                            brought in proposals. They are stored in your
                            browser tab until you submit, recorded once on the
                            proposal, and never changed afterwards.
                          </li>
                        </ul>
                      </div>
                    </div>

                    {/* Global Speaker Profile */}
                    <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-6 dark:border-indigo-800 dark:bg-indigo-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-indigo-800 dark:text-indigo-200">
                        <GlobeAltIcon className="mr-3 h-5 w-5" />
                        Global Speaker Profile
                      </h3>
                      <p className="mb-3 text-sm text-indigo-700 dark:text-indigo-300">
                        The profile belongs to the speaker, not to a conference,
                        and is reused across conferences on the konf platform.
                        It is stored in Cloudflare D1, which also hosts our API.
                      </p>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-indigo-800 dark:text-indigo-200">
                            What We Store
                          </h4>
                          <ul className="space-y-1 text-sm text-indigo-700 dark:text-indigo-300">
                            <li>• Display name, bio, and a photo reference</li>
                            <li>• Up to 10 https links and up to 20 topics</li>
                            <li>
                              • A visibility choice, and created/updated
                              timestamps
                            </li>
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-indigo-800 dark:text-indigo-200">
                            Visibility &amp; Snapshots
                          </h4>
                          <ul className="space-y-1 text-sm text-indigo-700 dark:text-indigo-300">
                            <li>
                              • Visibility can be &apos;network&apos; (the
                              default for new profiles), meaning organizers
                              (owners and admins) of any organization on the
                              konf platform&apos;s Basic or Pro plan, and
                              platform operators, can see the profile in a
                              speaker directory, or &apos;private&apos; (which
                              opts out, so only conferences you submit to see
                              it). You can change it at any time
                            </li>
                            <li>
                              • Profiles imported from earlier speaker records
                              start private
                            </li>
                            <li>
                              • The directory never shares email or
                              account/identity data
                            </li>
                            <li>
                              • When you submit a proposal, that conference
                              keeps a snapshot of your profile as it was then;
                              conferences never edit your global profile
                            </li>
                            <li>
                              • Deleting your account deletes the global
                              profile. What a conference has already published
                              (for example a past program) is kept as an archive
                              record. Ask that conference to remove your name
                              and photo from it.
                            </li>
                          </ul>
                        </div>
                      </div>
                    </div>

                    {/* Travel Support */}
                    <div className="rounded-lg border border-green-200 bg-green-50 p-6 dark:border-green-800 dark:bg-green-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-green-800 dark:text-green-200">
                        <BanknotesIcon className="mr-3 h-5 w-5" />
                        Travel Support Information{' '}
                        <span className="ml-2 text-sm font-normal">
                          (When Applicable)
                        </span>
                      </h3>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-green-800 dark:text-green-200">
                            Financial Details
                          </h4>
                          <ul className="space-y-1 text-sm text-green-700 dark:text-green-300">
                            <li>• Beneficiary name and bank information</li>
                            <li>• IBAN/account number and SWIFT code</li>
                            <li>• Travel expense amounts and currencies</li>
                            <li>• Receipts and travel documentation</li>
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-green-800 dark:text-green-200">
                            Travel Information
                          </h4>
                          <ul className="space-y-1 text-sm text-green-700 dark:text-green-300">
                            <li>• Expense descriptions and categories</li>
                            <li>• Travel locations and dates</li>
                            <li>• Supporting documentation</li>
                          </ul>
                        </div>
                      </div>
                    </div>

                    {/* Workshop Registration */}
                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-6 dark:border-amber-800 dark:bg-amber-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-amber-800 dark:text-amber-200">
                        <BookOpenIcon className="mr-3 h-5 w-5" />
                        Workshop Registration{' '}
                        <span className="ml-2 text-sm font-normal">
                          (For Workshop Participants)
                        </span>
                      </h3>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-amber-800 dark:text-amber-200">
                            Registration Details
                          </h4>
                          <ul className="space-y-1 text-sm text-amber-700 dark:text-amber-300">
                            <li>• Full name and email address</li>
                            <li>• Workshop preferences and selections</li>
                            <li>
                              • Experience level (beginner, intermediate,
                              advanced)
                            </li>
                            <li>
                              • Operating system preference (Windows, macOS,
                              Linux)
                            </li>
                            <WorkshopEarlyAccessSponsorItem />
                            {/*
                              Named only when WorkOS is actually in this
                              tenant's chain (#690) — the identifier does not
                              exist for an event whose organizer has no workshop
                              entitlement.
                            */}
                            {usesWorkOS ? (
                              <li>
                                • WorkOS User ID (unique authentication
                                identifier)
                              </li>
                            ) : null}
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-amber-800 dark:text-amber-200">
                            Workshop Management
                          </h4>
                          <ul className="space-y-1 text-sm text-amber-700 dark:text-amber-300">
                            <li>
                              • Workshop signup status (confirmed, waitlist)
                            </li>
                            <li>• Signup date and confirmation details</li>
                            <li>• Workshop attendance tracking</li>
                            <li>• Capacity and waitlist management</li>
                            {/*
                              The portal's session is the platform's own cookie
                              (#1311). Gated like the identifier above: this
                              line names WorkOS.
                            */}
                            {usesWorkOS ? (
                              <WorkshopSessionCookieItem
                                signInHost={signInHost}
                              />
                            ) : null}
                          </ul>
                        </div>
                      </div>
                      {/*
                        The workshop login lives in ONE WorkOS environment for
                        every tenant (#1293), so it is not this event's alone.
                        Gated like the identifier above.
                      */}
                      {usesWorkOS ? <SharedWorkshopLoginNotice /> : null}
                    </div>

                    {/* Communication Data */}
                    <div className="rounded-lg border border-purple-200 bg-purple-50 p-6 dark:border-purple-800 dark:bg-purple-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-purple-800 dark:text-purple-200">
                        <ChatBubbleLeftRightIcon className="mr-3 h-5 w-5" />
                        Communication Data
                      </h3>
                      <ul className="space-y-2 text-sm text-purple-700 dark:text-purple-300">
                        <li>
                          • <strong>Email Communications:</strong> Messages
                          between organizers and speakers
                        </li>
                        <li>
                          • <strong>Conference Updates:</strong> Information
                          about conference logistics and updates
                        </li>
                        <li>
                          • <strong>Workshop Notifications:</strong> Signup
                          confirmations, waitlist updates, and workshop-related
                          announcements
                        </li>
                        <li>
                          • <strong>Workshop Announcements:</strong> Broadcast
                          messages from a workshop owner or organizer to
                          confirmed participants — we store the message text,
                          its author, and when it was sent, and display it on
                          the workshop page
                        </li>
                        <li>
                          • <strong>Workshop Sign-up Reminders:</strong> If your
                          ticket includes workshops and you have not signed up
                          for one, organizers may email you a reminder, using
                          the name and email address your ticket is registered
                          to. We compare that address with workshop sign-ups to
                          decide who gets it, and keep only when the last
                          reminder went out and how many people it reached — not
                          who they were
                        </li>
                      </ul>
                    </div>

                    {/* In-App Notifications */}
                    <div className="rounded-lg border border-cyan-200 bg-cyan-50 p-6 dark:border-cyan-800 dark:bg-cyan-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-cyan-800 dark:text-cyan-200">
                        <ChatBubbleOvalLeftIcon className="mr-3 h-5 w-5" />
                        In-App Notifications
                      </h3>
                      <ul className="space-y-2 text-sm text-cyan-700 dark:text-cyan-300">
                        <li>
                          • <strong>Notification content:</strong> The title and
                          message shown to you (e.g. a proposal status change or
                          a new comment)
                        </li>
                        <li>
                          • <strong>Recipient:</strong> The speaker or organizer
                          the notification is delivered to
                        </li>
                        <li>
                          • <strong>Acting user:</strong> The person whose
                          action triggered the notification, where applicable
                        </li>
                        <li>
                          • <strong>Related proposal reference:</strong> A link
                          to the proposal the notification relates to, where
                          applicable
                        </li>
                        <li>
                          • <strong>Read status:</strong> Whether and when you
                          have read the notification
                        </li>
                        <li>
                          • <strong>Reminder delivery log:</strong> For
                          scheduled speaker reminders, a small record of which
                          reminder was sent to you for an event and when, so the
                          same reminder is not sent twice
                        </li>
                      </ul>
                      <div className="mt-3 rounded-lg bg-cyan-100 p-2 dark:bg-cyan-800/30">
                        <p className="text-xs text-cyan-800 dark:text-cyan-200">
                          <strong>Purpose:</strong> Keeping speakers and
                          organizers informed of proposal and conference
                          activity. <strong>Legal Basis:</strong> Legitimate
                          interest in conference coordination. These
                          notifications are automatically deleted 90 days after
                          they are created, except an unread new-message
                          notification, which is kept until you read it.
                        </p>
                      </div>
                    </div>

                    {/* Organizer Push Notifications (konf.app) */}
                    <div className="rounded-lg border border-cyan-200 bg-cyan-50 p-6 dark:border-cyan-800 dark:bg-cyan-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-cyan-800 dark:text-cyan-200">
                        <ChatBubbleOvalLeftIcon className="mr-3 h-5 w-5" />
                        Organizer Push Notifications
                      </h3>
                      <ul className="space-y-2 text-sm text-cyan-700 dark:text-cyan-300">
                        <li>
                          • <strong>Push subscription:</strong> If you turn on
                          push notifications in the organizer control panel
                          (my.konf.app), we store your browser&apos;s push
                          endpoint, its encryption keys, your user ID and when
                          you subscribed
                        </li>
                        <li>
                          • <strong>Browser push services:</strong> Each
                          notification is encrypted and sent through the push
                          service your browser uses (Google, Mozilla, Apple or
                          Microsoft). The service sees the endpoint and when a
                          message is sent, but cannot read its content
                        </li>
                        <li>
                          • <strong>What we send:</strong> Short updates about
                          your organization, such as a new member, a changed
                          role or changed conference settings. You are never
                          notified about your own actions
                        </li>
                      </ul>
                      <div className="mt-3 rounded-lg bg-cyan-100 p-2 dark:bg-cyan-800/30">
                        <p className="text-xs text-cyan-800 dark:text-cyan-200">
                          <strong>Purpose:</strong> Telling organizers about
                          changes in their organization.{' '}
                          <strong>Legal Basis:</strong> Consent, given when you
                          turn on push notifications. Turning them off deletes
                          the subscription. A subscription the push service
                          reports as expired is deleted too, and all of them are
                          deleted with your account.
                        </p>
                      </div>
                    </div>

                    {/* Messages */}
                    <div className="rounded-lg border border-sky-200 bg-sky-50 p-6 dark:border-sky-800 dark:bg-sky-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-sky-800 dark:text-sky-200">
                        <ChatBubbleLeftRightIcon className="mr-3 h-5 w-5" />
                        Messages
                      </h3>
                      <ul className="space-y-2 text-sm text-sky-700 dark:text-sky-300">
                        <li>
                          • <strong>Message content:</strong> The text you write
                          in a conversation with organizers or co-speakers
                        </li>
                        <li>
                          • <strong>Author &amp; timestamps:</strong> Who sent
                          each message and when
                        </li>
                        <li>
                          • <strong>Conversation preferences:</strong> Your
                          per-conversation mute and email delivery settings
                        </li>
                        <li>
                          • <strong>Message email default:</strong> Your
                          account-level default for whether new message
                          conversations also email you
                        </li>
                        <li>
                          • <strong>Sponsor messages:</strong> If you are a
                          sponsor contact, the text you write in your sponsor
                          portal thread with the organizers, along with the
                          contact name you send it under and the timestamp
                        </li>
                        <li>
                          • <strong>Emails sent to sponsor contacts:</strong>{' '}
                          When organizers email you as a sponsor contact from
                          the sponsor CRM, we keep a record of that email: your
                          name, email address and role as they were at the time,
                          the subject and body exactly as sent, which template
                          it started from, when it was sent and by whom, and the
                          delivery provider&apos;s message id. A failed delivery
                          attempt is recorded the same way, together with the
                          provider&apos;s error message. This record is kept for
                          the life of the sponsor record so the organization can
                          show what it sent and to whom. If you ask us to erase
                          your data, your name and email address in these
                          records are replaced by a marker; the subject and body
                          as sent are kept as the organization&apos;s business
                          record, so a name written into the email text itself
                          stays.
                        </li>
                      </ul>
                      <div className="mt-3 rounded-lg bg-sky-100 p-2 dark:bg-sky-800/30">
                        <p className="text-xs text-sky-800 dark:text-sky-200">
                          <strong>Visibility:</strong> Messages in a proposal
                          thread are visible to that proposal&apos;s speakers
                          and all conference organizers; messages in a general
                          thread are visible to their author and all conference
                          organizers; messages in a sponsor portal thread are
                          visible to that sponsor&apos;s contacts (via the
                          portal link) and all conference organizers.{' '}
                          <strong>Purpose:</strong> Coordinating proposals,
                          sponsorships and conference logistics.{' '}
                          <strong>Legal Basis:</strong> Legitimate interest in
                          conference coordination. Messages and conversations
                          are retained for 24 months after the conference ends,
                          then permanently deleted.
                        </p>
                      </div>
                    </div>

                    {/* Photo Gallery Data */}
                    <div className="rounded-lg border border-pink-200 bg-pink-50 p-6 dark:border-pink-800 dark:bg-pink-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-pink-800 dark:text-pink-200">
                        <VideoCameraIcon className="mr-3 h-5 w-5" />
                        Photo Gallery & Event Documentation
                      </h3>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-pink-800 dark:text-pink-200">
                            Photo Tagging
                          </h4>
                          <ul className="space-y-1 text-sm text-pink-700 dark:text-pink-300">
                            <li>
                              • Speaker and attendee identification in event
                              photos
                            </li>
                            <li>
                              • Photo metadata (photographer, location, date)
                            </li>
                            <li>
                              • Untagging history (speakers who removed
                              themselves from photos)
                            </li>
                            <li>
                              • Some photos are shared only with speakers, or
                              only with the person shown, and never on the
                              public site
                            </li>
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-pink-800 dark:text-pink-200">
                            Your Control
                          </h4>
                          <ul className="space-y-1 text-sm text-pink-700 dark:text-pink-300">
                            <li>
                              • Remove yourself from any photo at any time
                            </li>
                            <li>
                              • Prevents automatic re-tagging in that photo
                            </li>
                            <li>
                              • Your removal choice is permanently respected
                            </li>
                          </ul>
                        </div>
                      </div>
                      <div className="mt-3 rounded-lg bg-pink-100 p-2 dark:bg-pink-800/30">
                        <p className="text-xs text-pink-800 dark:text-pink-200">
                          <strong>Legal Basis:</strong> Legitimate interest for
                          event documentation and community engagement. You can
                          untag yourself at any time through your speaker
                          profile or by contacting us.
                        </p>
                      </div>
                    </div>

                    {/* Marketing Images (organizer-only gallery) */}
                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-6 dark:border-amber-800 dark:bg-amber-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-amber-800 dark:text-amber-200">
                        <PhotoIcon className="mr-3 h-5 w-5" />
                        Marketing Images
                      </h3>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-amber-800 dark:text-amber-200">
                            What We Keep
                          </h4>
                          <ul className="space-y-1 text-sm text-amber-700 dark:text-amber-300">
                            <li>
                              • Images, GIFs and short videos our organizers
                              upload for promotional posts, such as logos,
                              graphics, speaker cards and clips from the event.
                              Some may show speakers or attendees
                            </li>
                            <li>
                              • Speaker photos are used in the promotional
                              graphics we generate, such as speaker cards. Those
                              graphics are kept with the posts and planning
                              tasks that use them
                            </li>
                            <li>
                              • A title and a short description of each image
                              (alt text), which goes into the posts that use it
                            </li>
                            <li>
                              • Optionally, who an image is about (a speaker, a
                              talk or a sponsor), free tags, and who made it (a
                              credit, which may be a person&apos;s name)
                            </li>
                            <li>
                              • This gallery is private to our organizers and is
                              never shown on the website. Images from it appear
                              in the social media posts we publish
                            </li>
                            <li>
                              • An upload passes through temporary storage and
                              is deleted from there once it is saved. An upload
                              that is never finished is deleted within about two
                              days
                            </li>
                            <li>
                              • The same gallery keeps music tracks for our
                              promotional videos. When an organizer adds one,
                              they confirm they have the right to use it in
                              social posts, and we store which organizer
                              confirmed it and when
                            </li>
                            <li>
                              • Organizers can save promotional videos as
                              projects to reopen later. A project holds the
                              video&apos;s text and settings and points at the
                              gallery images and track it uses; for a track it
                              keeps a copy of who confirmed the right to use it,
                              and when
                            </li>
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-amber-800 dark:text-amber-200">
                            Your Control
                          </h4>
                          <ul className="space-y-1 text-sm text-amber-700 dark:text-amber-300">
                            <li>
                              • Ask us to remove an image of you and we will
                              delete it from the gallery
                            </li>
                            <li>
                              • Removing yourself from the photo gallery does
                              not reach these images or the graphics made from
                              your photo. Asking us to erase your data does:
                              every image, GIF or video about you or a talk you
                              give is deleted, including from our copies of
                              posts (which keep their text), planning tasks and
                              saved video projects (where the scene keeps its
                              colour)
                            </li>
                            <li>
                              • An image not marked as being about anyone, such
                              as a group photo, a picture attached by hand to a
                              post, or a graphic still in a post after its
                              planning task was deleted, cannot be found that
                              way. Tell us about it and we will remove it
                            </li>
                            <li>
                              • Posts already published on social media are
                              outside our reach. Ask us and we will take one
                              down where we can
                            </li>
                          </ul>
                        </div>
                      </div>
                      <div className="mt-3 rounded-lg bg-amber-100 p-2 dark:bg-amber-800/30">
                        <p className="text-xs text-amber-800 dark:text-amber-200">
                          <strong>Legal Basis:</strong> Legitimate interest in
                          promoting the conference and its programme.
                        </p>
                      </div>
                    </div>

                    {/* Social Media Promotion & Tagging */}
                    <div className="rounded-lg border border-violet-200 bg-violet-50 p-6 dark:border-violet-800 dark:bg-violet-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-violet-800 dark:text-violet-200">
                        <MegaphoneIcon className="mr-3 h-5 w-5" />
                        Social Media Promotion &amp; Tagging
                      </h3>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-violet-800 dark:text-violet-200">
                            What We Do
                          </h4>
                          <ul className="space-y-1 text-sm text-violet-700 dark:text-violet-300">
                            <li>
                              • We promote the programme on our social media
                              channels, including posts about a speaker and
                              their talk
                            </li>
                            <li>
                              • Such a post <strong>may tag</strong> (@-mention)
                              the social accounts you listed on your speaker
                              profile, so it reaches your followers and you can
                              reshare it
                            </li>
                            <li>
                              • We only ever tag a speaker&apos;s accounts that
                              the speaker gave us themselves. We do not look up
                              accounts you have not listed
                            </li>
                            <li>
                              • Before a post tags a Bluesky account, we check
                              the handle with Bluesky&apos;s public directory to
                              confirm the account exists. Only the handle is
                              sent, and a handle that does not check out is
                              written as your plain name
                            </li>
                            <li>
                              • Posts about a sponsor may tag the company&apos;s
                              Bluesky account. Organizers enter the
                              company&apos;s handle and LinkedIn page in our
                              sponsor records. The handle is checked with
                              Bluesky&apos;s public directory when it is saved
                              and before a post tags it. Only the handle is sent
                            </li>
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-violet-800 dark:text-violet-200">
                            Your Control
                          </h4>
                          <ul className="space-y-1 text-sm text-violet-700 dark:text-violet-300">
                            <li>
                              • Tick{' '}
                              <strong>
                                &quot;Don&apos;t tag me in social posts&quot;
                              </strong>{' '}
                              on your speaker profile and we will write your
                              name out in plain text instead
                            </li>
                            <li>
                              • Your choice takes effect for posts not yet
                              published, including ones already written and
                              scheduled. A post we publish automatically is
                              checked at the moment it goes out, and a tag of
                              you is replaced by your plain name. A post an
                              organizer publishes by hand is checked when they
                              open it to post, so text they copied before you
                              ticked the box can still tag you &mdash; tell us
                              and we will correct or remove that post
                            </li>
                            <li>
                              • Posts already published are not changed. Ask us
                              and we will take one down where we can
                            </li>
                            <li>
                              • Organizers can set this for you if you ask them
                              to, but only you can undo it
                            </li>
                          </ul>
                        </div>
                      </div>
                      <div className="mt-3 rounded-lg bg-violet-100 p-2 dark:bg-violet-800/30">
                        <p className="text-xs text-violet-800 dark:text-violet-200">
                          <strong>Legal Basis:</strong> Legitimate interest in
                          promoting the conference and its programme. The
                          accounts we tag are the links you gave us for your
                          public speaker profile and for promotional material,
                          and tagging is a use of those same links. Because it
                          is a more visible use than displaying them, you can
                          object to it on its own with the checkbox above,
                          without changing anything else about your profile.
                        </p>
                      </div>
                    </div>

                    {/* Attendee & Participant Information */}
                    <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-6 dark:border-indigo-800 dark:bg-indigo-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-indigo-800 dark:text-indigo-200">
                        <UserGroupIcon className="mr-3 h-5 w-5" />
                        Attendee & Participant Information
                      </h3>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-indigo-800 dark:text-indigo-200">
                            Registration Details
                          </h4>
                          <ul className="space-y-1 text-sm text-indigo-700 dark:text-indigo-300">
                            <li>• Full name and email address</li>
                            <li>• Company/organization affiliation</li>
                            <li>• Professional title and experience level</li>
                            <li>
                              • Dietary requirements and accessibility needs
                              <span className="ml-1 text-indigo-600 dark:text-indigo-300">
                                (may include health data; collected with your
                                explicit consent and used only to accommodate
                                your needs)
                              </span>
                            </li>
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-indigo-800 dark:text-indigo-200">
                            Event Management
                          </h4>
                          <ul className="space-y-1 text-sm text-indigo-700 dark:text-indigo-300">
                            <li>• Check-in and attendance tracking</li>
                            <li>• Session preferences and interests</li>
                            <li>• Networking preferences (optional)</li>
                            <li>• Emergency contact information</li>
                          </ul>
                        </div>
                      </div>
                    </div>

                    {/* Visa Invitation Letters */}
                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-6 dark:border-amber-800 dark:bg-amber-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-amber-800 dark:text-amber-200">
                        <DocumentTextIcon className="mr-3 h-5 w-5" />
                        Visa Invitation Letters
                      </h3>
                      <p className="mb-3 text-sm text-amber-700 dark:text-amber-300">
                        If you ask us for a letter of invitation to support a
                        visa application, you send us your passport details and
                        an organizer enters them to produce the letter.
                      </p>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-amber-800 dark:text-amber-200">
                            Used to write the letter, then discarded
                          </h4>
                          <ul className="space-y-1 text-sm text-amber-700 dark:text-amber-300">
                            <li>• Passport number and validity date</li>
                            <li>• Date of birth and nationality</li>
                            <li>• Employer, travel dates, addressee</li>
                          </ul>
                          <p className="mt-2 text-sm text-amber-700 dark:text-amber-300">
                            These are never stored in our systems and never
                            written to our logs. They exist only for as long as
                            it takes to render your letter, and the letter
                            itself is not stored either.
                          </p>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-amber-800 dark:text-amber-200">
                            Kept as a record that we issued a letter
                          </h4>
                          <ul className="space-y-1 text-sm text-amber-700 dark:text-amber-300">
                            <li>• Your name and email address</li>
                            <li>• The letter reference and issue date</li>
                            <li>• Which organizer issued it</li>
                          </ul>
                          <p className="mt-2 text-sm text-amber-700 dark:text-amber-300">
                            We keep this so we can confirm to you — or to a
                            consulate that contacts us — that a specific letter
                            is genuine.
                          </p>
                        </div>
                      </div>
                    </div>

                    {/* Organizer Invitations */}
                    <div className="rounded-lg border border-sky-200 bg-sky-50 p-6 dark:border-sky-800 dark:bg-sky-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-sky-800 dark:text-sky-200">
                        <UserGroupIcon className="mr-3 h-5 w-5" />
                        Organizer Invitations
                      </h3>
                      <p className="mb-3 text-sm text-sky-700 dark:text-sky-300">
                        When an organizer invites someone to join the organizing
                        team, they enter that person&apos;s email address — so
                        we hold an address belonging to someone who may never
                        have used this site. We use it for one thing: to send
                        the invitation and to check who is accepting it.
                      </p>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-sky-800 dark:text-sky-200">
                            What we store
                          </h4>
                          <ul className="space-y-1 text-sm text-sky-700 dark:text-sky-300">
                            <li>
                              • The invited email address, and a name if one was
                              given
                            </li>
                            <li>• Which organizer sent it, and when</li>
                            <li>
                              • Whether it is pending, accepted, revoked or
                              expired
                            </li>
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-sky-800 dark:text-sky-200">
                            If you ignore it
                          </h4>
                          <p className="text-sm text-sky-700 dark:text-sky-300">
                            Nothing happens. An invitation you never accept
                            expires by itself, and once it has expired the whole
                            record — including your email address — is{' '}
                            <strong>deleted</strong> by a daily clean-up. No
                            account and no profile is ever created for you. An
                            organizer can also withdraw an invitation, which
                            stops it working immediately; the record is then
                            removed on the same clean-up once its original
                            expiry date passes. Accepted invitations are kept,
                            because they record who was given access to the
                            event and when.
                          </p>
                        </div>
                      </div>
                      <p className="mt-4 text-sm text-sky-700 dark:text-sky-300">
                        An invitation on its own grants nothing, and forwarding
                        one passes nothing on: accepting requires signing in
                        with a link we email to the invited address, which is
                        also the moment a speaker profile is created or matched.
                        Accepting never changes the name, email or login details
                        on an existing profile.
                      </p>
                    </div>

                    {/* Co-Speaker Invitations */}
                    <div className="rounded-lg border border-violet-200 bg-violet-50 p-6 dark:border-violet-800 dark:bg-violet-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-violet-800 dark:text-violet-200">
                        <UserGroupIcon className="mr-3 h-5 w-5" />
                        Co-Speaker Invitations
                      </h3>
                      <p className="mb-3 text-sm text-violet-700 dark:text-violet-300">
                        A speaker on a proposal, or an organizer, can invite
                        someone to present with them. They type that
                        person&apos;s email address and, if they choose, their
                        name — so we hold a record about someone who may never
                        have visited this site and has no account here. We use
                        it to send the invitation, to send a reminder if it goes
                        unanswered, and to record the answer.
                      </p>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-violet-800 dark:text-violet-200">
                            What we store
                          </h4>
                          <ul className="space-y-1 text-sm text-violet-700 dark:text-violet-300">
                            <li>
                              • The email address and name the inviter typed
                            </li>
                            <li>
                              • Which proposal and conference it is for, and who
                              sent it
                            </li>
                            <li>
                              • When it was sent, when the link expires (14 days
                              after sending), when a reminder was last sent, and
                              when you answered
                            </li>
                            <li>
                              • Whether it is pending, accepted, declined,
                              expired or cancelled
                            </li>
                            <li>
                              • If you decline and give a reason, the reason you
                              wrote. It is emailed to the person who invited you
                              and is visible to the organizers.
                            </li>
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-violet-800 dark:text-violet-200">
                            If you ignore or decline it
                          </h4>
                          <p className="text-sm text-violet-700 dark:text-violet-300">
                            No account and no profile is created for you. The
                            link stops working after 14 days. Ninety days after
                            you decline, or after the link lapses unanswered, a
                            daily clean-up <strong>deletes</strong> the whole
                            record — your email address, your name and any
                            reason you gave for declining. If an organizer later
                            adds you to the proposal directly (see below), the
                            invitation is marked cancelled and is removed on the
                            same clean-up, ninety days after its original expiry
                            date. An invitation you accepted is kept, because it
                            records who asked you to present and when — and it
                            stays kept even if you are later taken off the
                            proposal.
                          </p>
                        </div>
                      </div>
                      <p className="mt-4 text-sm text-violet-700 dark:text-violet-300">
                        Accepting requires signing in, and that is the moment a
                        speaker profile is created or matched; from then on the
                        Speaker Information section applies. You do not need an
                        account to ask about an invitation: email{' '}
                        <a
                          href={`mailto:${contactEmail}`}
                          className="underline"
                        >
                          {contactEmail}
                        </a>{' '}
                        from the invited address and we will tell you what we
                        hold and delete the record if you ask.
                      </p>
                    </div>

                    {/* Speaker Profiles Created by an Organizer */}
                    <div className="rounded-lg border border-rose-200 bg-rose-50 p-6 dark:border-rose-800 dark:bg-rose-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-rose-800 dark:text-rose-200">
                        <UserIcon className="mr-3 h-5 w-5" />
                        Speaker Profiles Created by an Organizer
                      </h3>
                      <p className="mb-3 text-sm text-rose-700 dark:text-rose-300">
                        An organizer can also put a co-speaker on a proposal
                        without an invitation, by creating a speaker profile for
                        that person directly. This is meant for someone who will
                        not act on an invitation. The organizer types the
                        person&apos;s name and email address, and may add a
                        professional title and a biography. An email address is
                        required, so we can always tell the person they were
                        added. The person named does not take part in this and
                        learns of it from that email.
                      </p>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-rose-800 dark:text-rose-200">
                            What we store
                          </h4>
                          <ul className="space-y-1 text-sm text-rose-700 dark:text-rose-300">
                            <li>
                              • Your name and email address, and the title and
                              biography if the organizer entered them
                            </li>
                            <li>
                              • The proposal you were added to and which
                              organization the profile belongs to. The record
                              does not say which organizer created it.
                            </li>
                            <li>
                              • No login details. Nobody can sign in to this
                              profile. It becomes yours only if you later sign
                              in with the same email address the organizer
                              entered.
                            </li>
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-rose-800 dark:text-rose-200">
                            What you are told
                          </h4>
                          <p className="text-sm text-rose-700 dark:text-rose-300">
                            We send the address the organizer entered one email
                            saying who added you and to which proposal, with the
                            conference contact address to reply to if it is
                            wrong. The profile cannot be created without an
                            address, so this email is always sent to it. If the
                            send fails, the organizer is told to reach you
                            another way.
                          </p>
                        </div>
                      </div>
                      <p className="mt-4 text-sm text-rose-700 dark:text-rose-300">
                        The profile is treated like any other speaker profile:
                        organizers and the proposal&apos;s other speakers can
                        see it, and if the talk is accepted and published, the
                        name, title and biography appear in the public
                        programme. It is kept as long as any other speaker
                        profile (see section 7) and is not removed on its own.
                        To see, correct or delete it, email{' '}
                        <a
                          href={`mailto:${contactEmail}`}
                          className="underline"
                        >
                          {contactEmail}
                        </a>
                        ; you do not need an account.
                      </p>
                    </div>

                    {/*
                      An address can now enter a speaker's sign-in identities
                      WITHOUT a login proving it: an organizer matches a ticket
                      and records the address it was bought under. That is a new
                      way for us to obtain an address AND a new way to get into
                      an account, so it is said in full here rather than as a
                      line in the list above.
                    */}
                    {/* An Email Address From Your Ticket */}
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-6 dark:border-emerald-800 dark:bg-emerald-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-emerald-800 dark:text-emerald-200">
                        <TicketIcon className="mr-3 h-5 w-5" />
                        An Email Address From Your Ticket
                      </h3>
                      <p className="mb-3 text-sm text-emerald-700 dark:text-emerald-300">
                        If you are a speaker and your conference ticket was
                        bought under an email address we do not already hold — a
                        work address, or one an employer used — your ticket
                        looks unclaimed to the organizers. An organizer can then
                        search this event&apos;s tickets and record the address
                        yours was bought under on your speaker profile. They do
                        this from their own pages, and you are not asked first.
                      </p>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div>
                          <h4 className="mb-2 font-medium text-emerald-800 dark:text-emerald-200">
                            What we store
                          </h4>
                          <ul className="space-y-1 text-sm text-emerald-700 dark:text-emerald-300">
                            <li>
                              • The email address the ticket was registered to,
                              added to the addresses that identify your profile
                            </li>
                            <li>
                              • Which ticket it came from, the name of the
                              organizer who recorded it, and when they did.
                              Organizers can see this record; it is there so a
                              wrong link can be traced and undone.
                            </li>
                          </ul>
                        </div>
                        <div>
                          <h4 className="mb-2 font-medium text-emerald-800 dark:text-emerald-200">
                            What it changes
                          </h4>
                          <p className="text-sm text-emerald-700 dark:text-emerald-300">
                            <strong>
                              Tickets registered to that address count as yours.
                            </strong>{' '}
                            The address is not a login: it cannot be used to
                            sign in to your profile. We only accept an address a
                            ticket for this event was actually registered to,
                            and we refuse it if it already belongs to another
                            account.
                          </p>
                        </div>
                      </div>
                      <p className="mt-4 text-sm text-emerald-700 dark:text-emerald-300">
                        An organizer can unlink it again: the address and the
                        record of who added it are removed. If the address is
                        wrong, ask the organizers to unlink it or email{' '}
                        <a
                          href={`mailto:${contactEmail}`}
                          className="underline"
                        >
                          {contactEmail}
                        </a>
                        . Until it is unlinked it is kept as part of your
                        speaker profile (see section 7), and it is deleted with
                        the profile if you ask us to erase it.
                      </p>
                    </div>

                    {/* Session Feedback (speaker feedback spec §8) */}
                    <SessionFeedbackPrivacy />

                    {/* Photo Wall (Photo Wall spec §12) */}
                    <PhotoWallPrivacy />

                    {/* Automatic checks (Content judgement spec §13.2) */}
                    {usesContentJudgement ? <ContentJudgementPrivacy /> : null}

                    {/* Website Usage (Analytics) */}
                    <div className="rounded-lg border border-teal-200 bg-teal-50 p-6 dark:border-teal-800 dark:bg-teal-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-teal-800 dark:text-teal-200">
                        <ChartBarIcon className="mr-3 h-5 w-5" />
                        Website Usage (Analytics)
                      </h3>
                      <ul className="space-y-2 text-sm text-teal-700 dark:text-teal-300">
                        {usesPostHog ? (
                          <>
                            <li>
                              • Page views, clicks on marked buttons, the
                              campaign parameters you arrived with, outbound
                              link URLs, and which site and conference you
                              visited
                            </li>
                            <li>
                              • Privacy-friendly analytics by PostHog (EU):
                              anonymous by default, one optional cookie if you
                              accept it.
                            </li>
                          </>
                        ) : (
                          <>
                            <li>
                              • Page views, referrers, device/browser
                              information, approximate region
                            </li>
                            <li>
                              • Cookie-less Vercel Analytics and Speed Insights;
                              aggregated, no advertising profiles
                            </li>
                          </>
                        )}
                      </ul>
                    </div>

                    {/* Organization Account & Plan Data */}
                    <div className="rounded-lg border border-cyan-200 bg-cyan-50 p-6 dark:border-cyan-800 dark:bg-cyan-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-cyan-800 dark:text-cyan-200">
                        <BuildingOfficeIcon className="mr-3 h-5 w-5" />
                        Organization Account & Plan Data
                      </h3>
                      <ul className="space-y-2 text-sm text-cyan-700 dark:text-cyan-300">
                        <li>
                          • Organization plan tier (community, pro, enterprise)
                        </li>
                        <li>
                          • Feature configuration (per-feature enablement
                          overrides with optional expiry dates)
                        </li>
                        <li>
                          • Administrative notes recorded by platform operators
                          about an organization&apos;s plan or feature access
                        </li>
                        <li>
                          • Marketing Plan Templates an organization saves. Each
                          saved version records the name of the organizer who
                          saved it, the event it was saved from, and when.
                        </li>
                      </ul>
                      <div className="mt-3 rounded-lg bg-cyan-100 p-2 dark:bg-cyan-800/30">
                        <p className="text-xs text-cyan-800 dark:text-cyan-200">
                          <strong>Purpose & Legal Basis:</strong> Platform
                          administration and service provisioning (contract
                          performance / legitimate interest). This data
                          describes the organization&apos;s account and is
                          retained for as long as the organization uses the
                          platform. The plan tier, feature configuration and
                          administrative notes are visible only to platform
                          operators.
                        </p>
                        <p className="mt-2 text-xs text-cyan-800 dark:text-cyan-200">
                          A Template&apos;s version history, including who saved
                          each version, is visible to the organizers of that
                          organization, so a version can be traced to the person
                          who made it. It is kept until an organizer deletes the
                          Template, which removes every version.
                        </p>
                      </div>
                    </div>
                  </div>
                  {/* Volunteer Information */}
                  <div className="space-y-6">
                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-6 dark:border-amber-800 dark:bg-amber-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-amber-800 dark:text-amber-200">
                        <HandRaisedIcon className="mr-3 h-5 w-5" />
                        Volunteer Information
                      </h3>
                      <div className="grid gap-4 md:grid-cols-2">
                        <div className="space-y-3">
                          <h4 className="font-medium text-amber-800 dark:text-amber-200">
                            Contact &amp; Logistics
                          </h4>
                          <ul className="space-y-2 text-sm text-amber-700 dark:text-amber-300">
                            <li>• Name, email address, and phone number</li>
                            <li>
                              • Occupation status (student, working, unemployed,
                              other)
                            </li>
                            <li>
                              • Availability and preferred volunteer tasks
                            </li>
                          </ul>
                        </div>
                        <div className="space-y-3">
                          <h4 className="font-medium text-amber-800 dark:text-amber-200">
                            Event Coordination
                          </h4>
                          <ul className="space-y-2 text-sm text-amber-700 dark:text-amber-300">
                            <li>• T-shirt size for volunteer shirts</li>
                            <li>
                              • Dietary restrictions (may include health data;
                              collected with explicit consent and used only for
                              event catering)
                            </li>
                            <li>• Other relevant information</li>
                            <li>• Conference assignment</li>
                          </ul>
                        </div>
                      </div>
                      <p className="mt-4 text-sm text-amber-700 dark:text-amber-300">
                        <strong>Purpose:</strong> Volunteer coordination and
                        event logistics. <strong>Legal basis:</strong>{' '}
                        Legitimate interests for coordination and operations;
                        explicit consent for special category data (dietary
                        restrictions).
                      </p>
                      <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
                        See your GDPR rights in section 8 (
                        <a href="#gdpr-rights" className="underline">
                          Your Rights Under GDPR
                        </a>
                        ).
                      </p>
                    </div>
                  </div>
                  {/* Invite requests (konf.app) */}
                  <div className="space-y-6">
                    <div className="rounded-lg border border-gray-200 bg-gray-50 p-6 dark:border-gray-700 dark:bg-gray-800/40">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-gray-900 dark:text-white">
                        <EnvelopeIcon className="mr-3 h-5 w-5" />
                        Invite Requests (konf.app)
                      </h3>
                      <ul className="space-y-2 text-sm text-gray-700 dark:text-gray-300">
                        <li>• Name and email address</li>
                        <li>
                          • Conference name, expected size, whether it sells
                          tickets, and an optional message
                        </li>
                        <li>
                          • Your IP address is used only to limit how often the
                          form can be sent; it is not stored
                        </li>
                      </ul>
                      <p className="mt-4 text-sm text-gray-700 dark:text-gray-300">
                        <strong>Purpose:</strong> Answering your request for an
                        invite to the konf.app platform.{' '}
                        <strong>Legal basis:</strong> Steps taken at your
                        request before a possible agreement (Art. 6(1)(b)).{' '}
                        <strong>Retention:</strong> Deleted automatically 12
                        months after we answer the request, or 12 months after
                        you sent it if it is never answered. Ask us and we
                        delete it sooner.
                      </p>
                    </div>
                  </div>
                </section>

                {/* Section 3: Legal Basis */}
                <section
                  id="legal-basis"
                  className="space-y-6 print:break-inside-avoid print:space-y-4"
                >
                  <div className="flex items-center space-x-3 print:space-x-0">
                    <ScaleIcon className="h-6 w-6 text-gray-600 dark:text-gray-400 print:hidden" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue print:mt-6 print:mb-3 print:text-xl print:font-bold print:text-black">
                      3. Why We Collect This Information (Legal Basis)
                    </h2>
                  </div>{' '}
                  <div className="font-inter text-brand-slate-gray dark:text-gray-300">
                    <p className="text-base leading-7">
                      We process your personal data based on the following legal
                      grounds under GDPR:
                    </p>
                  </div>
                  <div className="space-y-6">
                    <div className="rounded-lg border border-blue-200 bg-blue-50 p-6 dark:border-blue-800 dark:bg-blue-900/20">
                      <h3 className="mb-3 flex items-center text-lg font-semibold text-blue-800 dark:text-blue-200">
                        <ShieldCheckIcon className="mr-3 h-5 w-5" />
                        Legitimate Interest (Article 6(1)(f))
                      </h3>
                      <ul className="space-y-2 text-sm text-blue-700 dark:text-blue-300">
                        <li>• Organizing and managing the conference</li>
                        <li>• Speaker selection and coordination</li>
                        <li>• Volunteer coordination and event operations</li>
                        <li>• Conference logistics and communication</li>
                        <li>
                          • Attendee registration and venue access control
                        </li>
                        <li>
                          • Workshop registration, capacity management, and
                          waitlist coordination
                        </li>
                        <li>
                          • Sharing participant lists with venue partners for
                          security and access management
                        </li>
                        <li>• Improving future events</li>
                        <li>• Preserving conference history and archives</li>
                        <li>
                          • Global speaker profile visibility in the organizer
                          directory across the platform (network visibility by
                          default, with an easy opt-out to private at any time)
                        </li>
                        <li>
                          {usesPostHog
                            ? '• Privacy-friendly analytics by PostHog (EU): anonymous by default, one optional cookie if you accept it.'
                            : '• Cookie-less Vercel Analytics and Speed Insights (no advertising)'}
                        </li>
                      </ul>
                    </div>

                    <div className="rounded-lg border border-green-200 bg-green-50 p-6 dark:border-green-800 dark:bg-green-900/20">
                      <h3 className="mb-3 flex items-center text-lg font-semibold text-green-800 dark:text-green-200">
                        <LockClosedIcon className="mr-3 h-5 w-5" />
                        Consent (Article 6(1)(a))
                      </h3>
                      <ul className="space-y-2 text-sm text-green-700 dark:text-green-300">
                        <li>• Marketing communications and newsletters</li>
                        <li>• Diversity data collection</li>
                        <li>• Photography and recording during events</li>
                        <li>
                          • Public profile information for conference materials
                        </li>
                        <li>• Receipt processing for travel expenses</li>
                        <li>• Financial data processing for reimbursements</li>
                        <li>
                          • Special category data (e.g., health, diversity)
                          processing
                        </li>
                      </ul>
                    </div>

                    <div className="rounded-lg border border-orange-200 bg-orange-50 p-6 dark:border-orange-800 dark:bg-orange-900/20">
                      <h3 className="mb-3 flex items-center text-lg font-semibold text-orange-800 dark:text-orange-200">
                        <DocumentTextIcon className="mr-3 h-5 w-5" />
                        Contract Performance (Article 6(1)(b))
                      </h3>
                      <ul className="space-y-2 text-sm text-orange-700 dark:text-orange-300">
                        <li>• Processing travel reimbursements for speakers</li>
                        <li>• Managing speaker agreements and obligations</li>
                        <li>• Providing conference-related services</li>
                      </ul>
                    </div>

                    <div className="rounded-lg border border-red-200 bg-red-50 p-6 dark:border-red-800 dark:bg-red-900/20">
                      <h3 className="mb-3 flex items-center text-lg font-semibold text-red-800 dark:text-red-200">
                        <ExclamationTriangleIcon className="mr-3 h-5 w-5" />
                        Legal Obligation (Article 6(1)(c))
                      </h3>
                      <ul className="space-y-2 text-sm text-red-700 dark:text-red-300">
                        <li>• Financial record keeping and accounting</li>
                        <li>• Compliance with tax and audit requirements</li>
                        <li>• Data protection compliance and reporting</li>
                      </ul>
                    </div>
                  </div>
                </section>

                {/* Section 4: How We Use Your Information */}
                <section id="how-we-use-information" className="space-y-6">
                  <div className="flex items-center space-x-3">
                    <CogIcon className="h-6 w-6 text-gray-600 dark:text-gray-400" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue dark:text-blue-400">
                      4. How We Use Your Information
                    </h2>
                  </div>

                  <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                    <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 dark:border-blue-800 dark:bg-blue-900/20">
                      <h3 className="mb-2 flex items-center font-semibold text-blue-800 dark:text-blue-200">
                        <BuildingOfficeIcon className="mr-3 h-4 w-4" />
                        Conference Organization
                      </h3>
                      <p className="text-sm text-blue-700 dark:text-blue-300">
                        Managing speaker applications, scheduling, and logistics
                      </p>
                    </div>

                    <div className="rounded-lg border border-green-200 bg-green-50 p-4 dark:border-green-800 dark:bg-green-900/20">
                      <h3 className="mb-2 flex items-center font-semibold text-green-800 dark:text-green-200">
                        <EnvelopeIcon className="mr-3 h-4 w-4" />
                        Communication
                      </h3>
                      <p className="text-sm text-green-700 dark:text-green-300">
                        Sending updates about the conference, speaking
                        arrangements, and travel
                      </p>
                    </div>

                    <div className="rounded-lg border border-orange-200 bg-orange-50 p-4 dark:border-orange-800 dark:bg-orange-900/20">
                      <h3 className="mb-2 flex items-center font-semibold text-orange-800 dark:text-orange-200">
                        <BanknotesIcon className="mr-3 h-4 w-4" />
                        Financial Processing
                      </h3>
                      <p className="text-sm text-orange-700 dark:text-orange-300">
                        Handling travel reimbursements and expense management
                      </p>
                    </div>

                    <div className="rounded-lg border border-teal-200 bg-teal-50 p-4 dark:border-teal-800 dark:bg-teal-900/20">
                      <h3 className="mb-2 flex items-center font-semibold text-teal-800 dark:text-teal-200">
                        <BuildingOfficeIcon className="mr-3 h-4 w-4" />
                        Venue Coordination
                      </h3>
                      <p className="text-sm text-teal-700 dark:text-teal-300">
                        Registration management, access control, and sharing
                        participant lists with venue partners for security
                      </p>
                    </div>

                    <div className="rounded-lg border border-purple-200 bg-purple-50 p-4 dark:border-purple-800 dark:bg-purple-900/20">
                      <h3 className="mb-2 flex items-center font-semibold text-purple-800 dark:text-purple-200">
                        <GlobeAltIcon className="mr-3 h-4 w-4" />
                        Public Information
                      </h3>
                      <p className="text-sm text-purple-700 dark:text-purple-300">
                        Displaying speaker profiles and bios on the conference
                        website (with consent)
                      </p>
                    </div>

                    <div className="rounded-lg border border-pink-200 bg-pink-50 p-4 dark:border-pink-800 dark:bg-pink-900/20">
                      <h3 className="mb-2 flex items-center font-semibold text-pink-800 dark:text-pink-200">
                        <ChartBarIcon className="mr-3 h-4 w-4" />
                        Website Analytics
                      </h3>
                      <p className="text-sm text-pink-700 dark:text-pink-300">
                        {usesPostHog
                          ? 'Privacy-friendly analytics by PostHog (EU): anonymous by default, one optional cookie if you accept it.'
                          : 'Cookie-less Vercel Analytics and Speed Insights to understand site usage and performance (no advertising)'}
                      </p>
                    </div>

                    <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-4 dark:border-indigo-800 dark:bg-indigo-900/20">
                      <h3 className="mb-2 flex items-center font-semibold text-indigo-800 dark:text-indigo-200">
                        <ArrowPathIcon className="mr-3 h-4 w-4" />
                        Event Improvement
                      </h3>
                      <p className="text-sm text-indigo-700 dark:text-indigo-300">
                        Analyzing feedback to improve future conferences
                      </p>
                    </div>
                  </div>

                  {/* Recordings and Publication (concise clause) */}
                  <div className="rounded-lg border border-gray-200 bg-gray-50 p-6 dark:border-gray-700 dark:bg-gray-800">
                    <h3 className="mb-2 flex items-center text-lg font-semibold text-gray-900 dark:text-white">
                      <VideoCameraIcon className="mr-3 h-5 w-5" />
                      Recordings and Publication
                    </h3>
                    <p className="text-sm text-gray-700 dark:text-gray-300">
                      We record conference sessions and may publish talks on our
                      official online video channels/platforms. For speakers,
                      the legal basis is our speaking agreement and our
                      legitimate interest in documenting and sharing the event.
                      For attendees, our legitimate interests allow incidental
                      capture; we provide no‑filming areas and will honor
                      reasonable requests for removal or blurring where
                      feasible.
                    </p>
                  </div>
                </section>

                {/* Section 5: Who We Share Your Data With */}
                <section id="data-sharing" className="space-y-6">
                  <div className="flex items-center space-x-3">
                    <UserGroupIcon className="h-6 w-6 text-gray-600 dark:text-gray-400" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue dark:text-blue-400">
                      5. Who We Share Your Data With
                    </h2>
                  </div>

                  <div className="space-y-6">
                    {/*
                      THE subprocessor list, resolved from what THIS tenant
                      actually uses (#690). It was hardcoded JSX served
                      identically on every domain: a tenant on Tito was telling
                      its attendees Checkin.no processes their data, and a tenant
                      that runs no workshops was disclosing WorkOS as processing
                      attendee email, name and user ID.

                      An unresolvable signal DISCLOSES the processor, marked as
                      possibly-not-applicable, rather than dropping it —
                      under-disclosure is the failure with legal consequence,
                      over-disclosure is a copy problem. See
                      `@/lib/legal/subprocessors` for both rules and for the
                      failure behaviour that was chosen and why.
                    */}
                    <SubprocessorList disclosure={subprocessors} />

                    <div>
                      <h3 className="mb-4 text-lg font-semibold text-gray-900 dark:text-white">
                        Conference Partners & Venue
                      </h3>
                      <div className="space-y-4">
                        <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 dark:border-blue-800 dark:bg-blue-900/20">
                          <h4 className="mb-2 flex items-center font-semibold text-blue-800 dark:text-blue-200">
                            <BuildingOfficeIcon className="mr-2 h-4 w-4" />
                            Venue Partners (Legitimate Interest)
                          </h4>
                          <div className="space-y-2 text-sm text-blue-700 dark:text-blue-300">
                            <p>
                              • <strong>Participant registration lists</strong>{' '}
                              - Names and basic contact information shared for
                              venue access control and security
                            </p>
                            <p>
                              • <strong>Speaker information</strong> - Names and
                              session details for event coordination and
                              technical setup
                            </p>
                            <p>
                              • <strong>Logistics coordination</strong> -
                              Information necessary for event management and
                              facility access
                            </p>
                          </div>
                          <div className="mt-3 rounded-lg bg-blue-100 p-2 dark:bg-blue-800/30">
                            <p className="text-xs text-blue-800 dark:text-blue-200">
                              <strong>Legal Basis:</strong> Legitimate interest
                              for event security, access control, and venue
                              management. Data sharing limited to information
                              necessary for venue operations.
                            </p>
                          </div>
                        </div>

                        <div className="space-y-2">
                          <div className="rounded-lg bg-yellow-50 p-3 dark:bg-yellow-900/20">
                            <p className="text-sm text-yellow-800 dark:text-yellow-200">
                              •{' '}
                              <strong>
                                Platform organizers via the speaker directory
                              </strong>
                              : When your global speaker profile visibility is
                              set to &apos;network&apos; (the default for new
                              profiles), organizers (owners and admins) of any
                              organization on the konf platform&apos;s Basic or
                              Pro plan, and platform operators, can see your
                              profile in a speaker directory. The directory
                              never shares email or account/identity data. You
                              can opt out by changing visibility to
                              &apos;private&apos; at any time, so only
                              conferences you submit to see it.
                            </p>
                          </div>
                          <div className="rounded-lg bg-yellow-50 p-3 dark:bg-yellow-900/20">
                            <p className="text-sm text-yellow-800 dark:text-yellow-200">
                              •{' '}
                              <strong>
                                Sponsors for networking opportunities
                              </strong>{' '}
                              (only if you opt in during registration)
                            </p>
                          </div>
                          <div className="rounded-lg bg-yellow-50 p-3 dark:bg-yellow-900/20">
                            <p className="text-sm text-yellow-800 dark:text-yellow-200">
                              • <strong>Photography/videography vendors</strong>{' '}
                              for event documentation (with prior notice)
                            </p>
                          </div>
                          <div className="rounded-lg bg-yellow-50 p-3 dark:bg-yellow-900/20">
                            <p className="text-sm text-yellow-800 dark:text-yellow-200">
                              •{' '}
                              <strong>
                                Catering and hospitality providers
                              </strong>{' '}
                              for dietary requirements and service coordination
                            </p>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="rounded-lg border border-green-200 bg-green-50 p-4 dark:border-green-800 dark:bg-green-900/20">
                      <div className="flex items-center space-x-2">
                        <ShieldCheckIcon className="h-5 w-5 text-green-600 dark:text-green-400" />
                        <p className="font-semibold text-green-800 dark:text-green-200">
                          We never sell your personal data to third parties.
                        </p>
                      </div>
                    </div>
                  </div>
                </section>

                {/* Section 6: International Data Transfers */}
                <section id="international-transfers" className="space-y-6">
                  <div className="flex items-center space-x-3">
                    <GlobeAltIcon className="h-6 w-6 text-gray-600 dark:text-gray-400" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue dark:text-blue-400">
                      6. International Data Transfers
                    </h2>
                  </div>

                  <div className="space-y-4">
                    <p className="text-base leading-7 text-gray-700 dark:text-gray-300">
                      Some of our service providers may be located outside the
                      EU/EEA. When we transfer your data internationally, we
                      ensure appropriate safeguards are in place:
                    </p>

                    <div className="space-y-3">
                      <div className="rounded-lg bg-blue-50 p-4 dark:bg-blue-900/20">
                        <div className="flex items-start space-x-3">
                          <DocumentTextIcon className="mt-1 h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
                          <div>
                            <p className="text-sm text-blue-800 dark:text-blue-200">
                              Standard Contractual Clauses (SCCs) with service
                              providers
                            </p>
                            <ul className="mt-2 list-inside list-disc space-y-2 text-blue-800 dark:text-blue-200">
                              <li>
                                Adequacy decisions by the European Commission
                              </li>
                              <li>
                                Other appropriate safeguards as required by GDPR
                              </li>
                            </ul>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/*
                      Named from the SAME resolved disclosure as section 5, not
                      from a second hardcoded list (#690). The old sentence named
                      "Vercel, Slack, Resend, WorkOS" on every tenant — the exact
                      defect one section up, repeated. Deriving it here means a
                      processor cannot be listed as a transfer destination
                      without also appearing as a subprocessor, and vice versa.
                    */}
                    {overseasProcessors.length > 0 ? (
                      <p className="text-sm text-gray-700 dark:text-gray-300">
                        The following providers may process data outside the
                        EU/EEA:{' '}
                        {overseasProcessors
                          .map((p) => `${p.name} (${p.location})`)
                          .join(', ')}
                        . We rely on Standard Contractual Clauses and other
                        safeguards required by GDPR for such transfers.
                      </p>
                    ) : null}

                    {usesWorkOS ? (
                      <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-900/20">
                        <h3 className="mb-2 font-semibold text-amber-800 dark:text-amber-200">
                          WorkOS Authentication
                        </h3>
                        <p className="text-sm text-amber-700 dark:text-amber-300">
                          WorkOS processes workshop authentication data in the
                          United States. We rely on:
                        </p>
                        <ul className="mt-2 list-inside list-disc space-y-1 text-sm text-amber-700 dark:text-amber-300">
                          <li>
                            Standard Contractual Clauses (SCCs) approved by the
                            European Commission
                          </li>
                          <li>
                            WorkOS&apos;s compliance with applicable data
                            protection frameworks
                          </li>
                          <li>
                            Additional safeguards including encryption at rest
                            and in transit
                          </li>
                          <li>
                            Transfer Impact Assessment documenting residual
                            risks and mitigations
                          </li>
                        </ul>
                      </div>
                    ) : null}
                  </div>
                </section>

                {/* Section 7: Data Retention */}
                <section id="data-retention" className="space-y-6">
                  <div className="flex items-center space-x-3">
                    <ClockIcon className="h-6 w-6 text-gray-600 dark:text-gray-400" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue dark:text-blue-400">
                      7. How Long We Keep Your Data
                    </h2>
                  </div>

                  <div className="space-y-4">
                    <p className="text-base leading-7 text-gray-700 dark:text-gray-300">
                      We retain personal data for different periods depending on
                      its purpose and legal requirements. Where the table says{' '}
                      <strong>not deleted automatically</strong>, nothing in our
                      systems removes that data on a schedule: it stays until
                      you ask us to delete it, or until the conference deletes
                      its data.
                    </p>

                    <div className="my-6 overflow-x-auto rounded-lg border border-gray-200 shadow-sm dark:border-gray-700 print:overflow-visible print:rounded-none print:border-black print:shadow-none">
                      <table className="w-full border-collapse print:text-sm">
                        <thead>
                          <tr className="bg-gray-50 dark:bg-gray-800 print:bg-white">
                            <th className="border-b border-gray-200 px-6 py-3 text-left text-xs font-medium tracking-wider text-gray-500 uppercase dark:border-gray-700 dark:text-gray-400 print:border-black print:px-3 print:py-2 print:text-sm print:font-bold print:text-black print:normal-case">
                              Data Type
                            </th>
                            <th className="border-b border-gray-200 px-6 py-3 text-left text-xs font-medium tracking-wider text-gray-500 uppercase dark:border-gray-700 dark:text-gray-400 print:border-black print:px-3 print:py-2 print:text-sm print:font-bold print:text-black print:normal-case">
                              Retention Period
                            </th>
                            <th className="border-b border-gray-200 px-6 py-3 text-left text-xs font-medium tracking-wider text-gray-500 uppercase dark:border-gray-700 dark:text-gray-400 print:border-black print:px-3 print:py-2 print:text-sm print:font-bold print:text-black print:normal-case">
                              Legal Basis & Reason
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-900 print:divide-black print:bg-white">
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100 print:border-b print:border-black print:px-3 print:py-2 print:text-black">
                              Invite Requests (konf.app)
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300 print:border-b print:border-black print:px-3 print:py-2 print:text-black">
                              12 months
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                After we answer the request, or after it was
                                sent if never answered; deleted automatically
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300 print:border-b print:border-black print:px-3 print:py-2 print:text-black">
                              <span className="font-medium text-blue-600 dark:text-blue-400 print:font-semibold print:text-black">
                                Pre-contractual Steps:
                              </span>{' '}
                              Answering your invite request
                            </td>
                          </tr>
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100 print:border-b print:border-black print:px-3 print:py-2 print:text-black">
                              Active Speaker Profiles
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300 print:border-b print:border-black print:px-3 print:py-2 print:text-black">
                              Not deleted automatically
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                Kept until you ask us to delete it or the
                                conference deletes its data
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300 print:border-b print:border-black print:px-3 print:py-2 print:text-black">
                              <span className="font-medium text-blue-600 dark:text-blue-400 print:font-semibold print:text-black">
                                Legitimate Interest:
                              </span>{' '}
                              Future conference invitations and speaker outreach
                            </td>
                          </tr>
                          <tr className="bg-blue-50 dark:bg-blue-900/20">
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Archived Speaker Profiles
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                (Previously published conference programs)
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium">
                                Until you ask us to remove it
                              </span>
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                Talk titles and abstracts are kept indefinitely
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-green-600 dark:text-green-400">
                                Public Interest Archiving (Art. 89):
                              </span>{' '}
                              Historical documentation of technology community
                              events and speakers.
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                Legitimate Interest:
                              </span>{' '}
                              Maintaining public archives of past conferences
                              for community and historical value.
                            </td>
                          </tr>
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Global Speaker Profiles
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                (Display name, bio, photo, links, topics,
                                visibility)
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              Until account deletion
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                Deleting your account deletes the global
                                profile. When you submit a proposal, that
                                conference keeps a snapshot of your profile as
                                it was then. What a conference has already
                                published (for example a past program) is kept
                                as an archive record. Ask that conference to
                                remove your name and photo from it.
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                Legitimate Interest:
                              </span>{' '}
                              Maintaining your reusable speaker profile across
                              conferences on the konf platform
                            </td>
                          </tr>
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Banking & Financial Information
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              At least 5 years after payment; not deleted
                              automatically after that
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                Bank details on an unpaid request are deleted if
                                you ask for erasure
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-purple-600 dark:text-purple-400">
                                Legal Obligation:
                              </span>{' '}
                              {legal.isNorway
                                ? 'Norwegian accounting and tax law requirements for financial records'
                                : 'Applicable accounting and tax law requirements for financial records'}
                            </td>
                          </tr>
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Travel Receipts & Documentation
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              At least 5 years after reimbursement; not deleted
                              automatically after that
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-purple-600 dark:text-purple-400">
                                Legal Obligation:
                              </span>{' '}
                              Financial record keeping and audit requirements
                            </td>
                          </tr>
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Email Communications
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              Not stored by this site, except emails sent to
                              sponsor contacts from the sponsor CRM
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                Speaker and attendee emails: we keep no copy;
                                the email provider listed in section 5 holds
                                delivery records under its own terms. Sponsor
                                CRM emails (see Messages above): the record of
                                each send &mdash; recipient name, email and
                                role, subject and body as sent, template,
                                sender, time, provider message id and any failed
                                attempt &mdash; is kept for the life of the
                                sponsor record; on an erasure request the
                                recipient name and email are replaced by a
                                marker and the rest of the record stays
                              </div>
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                If you unsubscribe from a conference&apos;s
                                speaker emails, the email provider keeps your
                                address, marked as unsubscribed, so that we do
                                not email you again. It stays until you ask us
                                to erase it.
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                Legitimate Interest:
                              </span>{' '}
                              Conference documentation and operational
                              continuity
                            </td>
                          </tr>
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              In-App Notifications
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                (Content, recipient, acting user, related
                                proposal, read status)
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              At most 90 days after creation
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                System notices, task reminders, stale-thread
                                nudges and workshop capacity alerts go after 30
                                days. An unread new-message notification is kept
                                until you read it
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                Legitimate Interest:
                              </span>{' '}
                              Keeping speakers and organizers informed of
                              proposal and conference activity
                            </td>
                          </tr>
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Reminder Delivery Log
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                (Speaker reference, reminder type, send count
                                and timestamps)
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              60 days after the conference ends
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                Deleted earlier, with your profile, if you ask
                                for erasure
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                Legitimate Interest:
                              </span>{' '}
                              Operational bookkeeping so a scheduled speaker
                              reminder is not delivered twice
                            </td>
                          </tr>
                          {/*
                            Its own row, like the Reminder Delivery Log above:
                            it is a sub-record of the speaker profile with a
                            removal path of its own, and it names a THIRD party
                            — the organizer who linked the address.
                          */}
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Ticket Address Links
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                (An address linked from a ticket, the ticket it
                                came from, and the organizer who linked it)
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              Not deleted automatically
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                Removed as soon as an organizer unlinks the
                                address; deleted with your profile if you ask
                                for erasure
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                Legitimate Interest:
                              </span>{' '}
                              Matching a ticket to the right speaker, and
                              keeping a trail so a wrong link can be traced and
                              undone
                            </td>
                          </tr>
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Messages
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                (Content, author, timestamps, conversation
                                preferences)
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              24 months after conference ends
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                Legitimate Interest:
                              </span>{' '}
                              Speaker↔organizer coordination of proposals and
                              conference logistics
                            </td>
                          </tr>
                          <tr className="bg-violet-50 dark:bg-violet-900/20">
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Co-Speaker Invitations
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                (Invited email and name, status, decline reason,
                                timestamps)
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              90 days after the invitation is resolved
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                Declined invitations are deleted 90 days after
                                you declined; withdrawn and expired ones 90 days
                                after their original expiry date. An invitation
                                you accepted is kept. The link itself stops
                                working after 14 days
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                Legitimate Interest:
                              </span>{' '}
                              Recording who was asked to present a proposal and
                              what they answered
                            </td>
                          </tr>
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Attendee & Participant Data
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                (Registration, check-in, preferences)
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              Not deleted automatically
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                Legitimate Interest:
                              </span>{' '}
                              Event management, security, future event planning,
                              and attendee experience improvement
                            </td>
                          </tr>
                          <tr className="bg-amber-50 dark:bg-amber-900/20">
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Workshop Registration Data
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                (Signups, experience levels, system preferences)
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              Not deleted automatically
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                Cancelling deletes your signup. Earlier,
                                cancelling moved you to the waitlist instead; a
                                signup cancelled that way is still kept. Any
                                signup is deleted when a workshop organizer
                                removes it or you ask us to
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                Legitimate Interest:
                              </span>{' '}
                              Workshop planning and speaker preparation for
                              future events, capacity planning, and participant
                              experience improvement
                            </td>
                          </tr>
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Marketing Consent & Preferences
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              Until you withdraw it
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                The record of when you gave and withdrew consent
                                stays on your profile; not deleted automatically
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-orange-600 dark:text-orange-400">
                                Consent:
                              </span>{' '}
                              Active consent management and preference tracking
                            </td>
                          </tr>
                          <tr>
                            <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                              Volunteer Applications &amp; Information
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                (Contact details, availability, preferences,
                                assignments)
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              Not deleted automatically
                              <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                Deleted when an organizer removes your
                                application or you ask us to
                              </div>
                            </td>
                            <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                Legitimate Interest:
                              </span>{' '}
                              Volunteer coordination, event operations, and
                              safety management. Consent for special category
                              data (dietary restrictions)
                            </td>
                          </tr>
                          {/*
                            A retention promise about data that is never
                            collected is as inaccurate as an omitted one — gated
                            on the same disclosure as section 5 (#690).
                          */}
                          {usesWorkOS ? (
                            <tr className="bg-purple-50 dark:bg-purple-900/20">
                              <td className="px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                                WorkOS Authentication Data
                                <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                  (User ID, email, name, authentication
                                  sessions; one login for every conference on
                                  this platform)
                                </div>
                              </td>
                              <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                                Not deleted automatically
                                <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                  Removing your registrations at one conference
                                  does not delete this login or your
                                  registrations at other conferences. The
                                  sign-in cookie on this site expires 7 days
                                  after you sign in, or when you sign out.
                                </div>
                              </td>
                              <td className="px-6 py-4 text-sm text-gray-700 dark:text-gray-300">
                                <span className="font-medium text-blue-600 dark:text-blue-400">
                                  Legitimate Interest:
                                </span>{' '}
                                User account management, audit trail for
                                capacity management, and preventing duplicate
                                registrations.
                                <span className="font-medium text-orange-600 dark:text-orange-400">
                                  {' '}
                                  Contract Performance:
                                </span>{' '}
                                Authentication required to access registered
                                workshops
                              </td>
                            </tr>
                          ) : null}
                        </tbody>
                      </table>
                    </div>

                    <div className="my-6 rounded-lg border border-blue-200 bg-blue-50 p-4 dark:border-blue-800 dark:bg-blue-900/20">
                      <h3 className="mb-2 flex items-center font-semibold text-blue-800 dark:text-blue-200">
                        <BookOpenIcon className="mr-2 h-4 w-4" />
                        About Archived Speaker Profiles
                      </h3>
                      <p className="text-sm text-blue-700 dark:text-blue-300">
                        We keep past conference programs as a record of our
                        technology community&rsquo;s history. Talk titles and
                        abstracts are kept indefinitely. Your name, bio and
                        photo are kept until you ask us to erase them, and then
                        we remove them. You can ask at any time by contacting
                        us.
                      </p>
                    </div>
                  </div>
                </section>

                {/* Section 8: Your Rights Under GDPR */}
                <section id="gdpr-rights" className="space-y-6">
                  <div className="flex items-center space-x-3">
                    <ShieldCheckIcon className="h-6 w-6 text-gray-600 dark:text-gray-400" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue dark:text-blue-400">
                      8. Your Rights Under GDPR
                    </h2>
                  </div>

                  <p className="text-base leading-7 text-gray-700 dark:text-gray-300">
                    You have comprehensive rights regarding your personal data.
                    Here&rsquo;s what you can do:
                  </p>

                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800">
                      <h3 className="mb-2 flex items-center text-lg font-semibold">
                        <EyeIcon className="mr-2 h-5 w-5 text-gray-600 dark:text-gray-400" />
                        Right to Access{' '}
                        <span className="ml-2 text-sm font-normal text-gray-500">
                          (Article 15)
                        </span>
                      </h3>
                      <p className="text-sm">
                        Request a copy of all personal data we hold about you,
                        including how it&rsquo;s processed.
                      </p>
                    </div>

                    <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800">
                      <h3 className="mb-2 flex items-center text-lg font-semibold">
                        <PencilIcon className="mr-2 h-5 w-5 text-gray-600 dark:text-gray-400" />
                        Right to Rectification{' '}
                        <span className="ml-2 text-sm font-normal text-gray-500">
                          (Article 16)
                        </span>
                      </h3>
                      <p className="text-sm">
                        Correct any inaccurate or incomplete personal data we
                        have about you.
                      </p>
                    </div>

                    <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800">
                      <h3 className="mb-2 flex items-center text-lg font-semibold">
                        <TrashIcon className="mr-2 h-5 w-5 text-gray-600 dark:text-gray-400" />
                        Right to Erasure{' '}
                        <span className="ml-2 text-sm font-normal text-gray-500">
                          (Article 17)
                        </span>
                      </h3>
                      <p className="text-sm">
                        Request deletion of your personal data in certain
                        circumstances (right to be forgotten).
                      </p>
                    </div>

                    <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800">
                      <h3 className="mb-2 flex items-center text-lg font-semibold">
                        <PauseIcon className="mr-2 h-5 w-5 text-gray-600 dark:text-gray-400" />
                        Right to Restrict Processing{' '}
                        <span className="ml-2 text-sm font-normal text-gray-500">
                          (Article 18)
                        </span>
                      </h3>
                      <p className="text-sm">
                        Limit how we use your personal data in certain
                        situations while keeping it stored.
                      </p>
                    </div>

                    <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800">
                      <h3 className="mb-2 flex items-center text-lg font-semibold">
                        <ArrowUpTrayIcon className="mr-2 h-5 w-5 text-gray-600 dark:text-gray-400" />
                        Right to Data Portability{' '}
                        <span className="ml-2 text-sm font-normal text-gray-500">
                          (Article 20)
                        </span>
                      </h3>
                      <p className="text-sm">
                        Receive your personal data in a machine-readable format
                        to transfer to another service.
                      </p>
                    </div>

                    <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800">
                      <h3 className="mb-2 flex items-center text-lg font-semibold">
                        <NoSymbolIcon className="mr-2 h-5 w-5 text-gray-600 dark:text-gray-400" />
                        Right to Object{' '}
                        <span className="ml-2 text-sm font-normal text-gray-500">
                          (Article 21)
                        </span>
                      </h3>
                      <p className="text-sm">
                        Object to processing based on legitimate interests or
                        for marketing purposes. This includes the right to
                        object to analytics based on our legitimate interests.
                      </p>
                    </div>

                    <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800">
                      <h3 className="mb-2 flex items-center text-lg font-semibold">
                        <UserMinusIcon className="mr-2 h-5 w-5 text-gray-600 dark:text-gray-400" />
                        Right to Untag from Photos{' '}
                        <span className="ml-2 text-sm font-normal text-gray-500">
                          (Photo Gallery Control)
                        </span>
                      </h3>
                      <p className="text-sm">
                        Remove yourself from event photos at any time. Once you
                        untag yourself, the system prevents re-tagging you in
                        that photo, permanently respecting your choice.
                      </p>
                    </div>
                  </div>

                  <div className="mt-6 rounded-lg border border-orange-200 bg-orange-50 p-4 dark:border-orange-800 dark:bg-orange-900/20">
                    <h4 className="mb-2 flex items-center font-semibold text-orange-800 dark:text-orange-200">
                      <ArrowPathIcon className="mr-2 h-4 w-4" />
                      Right to Withdraw Consent
                    </h4>
                    <p className="text-sm text-orange-700 dark:text-orange-300">
                      Where we process your data based on consent, you can
                      withdraw that consent at any time. This won&rsquo;t affect
                      the lawfulness of processing before withdrawal.
                    </p>
                  </div>

                  <div className="my-6 rounded-lg border border-green-200 bg-green-50 p-4 dark:border-green-800 dark:bg-green-900/20">
                    <h4 className="mb-2 font-semibold text-green-800 dark:text-green-200">
                      How to Exercise Your Rights
                    </h4>
                    <p className="text-sm text-green-700 dark:text-green-300">
                      Contact us at{' '}
                      <a href={`mailto:${contactEmail}`} className="underline">
                        {contactEmail}
                      </a>{' '}
                      to exercise any of these rights. We will respond within 30
                      days and may request identity verification for security
                      purposes.
                    </p>
                  </div>

                  <div className="my-6 rounded-lg border border-green-200 bg-green-50 p-4 dark:border-green-800 dark:bg-green-900/20">
                    <h4 className="mb-2 font-semibold text-green-800 dark:text-green-200">
                      Deleting your Konf login
                    </h4>
                    <div className="space-y-2 text-sm text-green-700 dark:text-green-300">
                      <p>
                        Your Konf login (id.konf.app) is shared by all
                        conferences that use Konf. To delete it, email{' '}
                        <a href="mailto:hei@konf.app" className="underline">
                          hei@konf.app
                        </a>{' '}
                        from the address you sign in with, or tell us if you no
                        longer have it. We may ask you to confirm that the login
                        is yours, and we answer within 30 days.
                      </p>
                      <p>
                        We delete your login, linked sign-in accounts, sessions,
                        organization memberships, notification subscriptions and
                        global speaker profile. If you are the only owner of an
                        organization, another owner must take over first.
                      </p>
                      <p>
                        Talks, speaker records and organizer lists held by a
                        conference are not part of the login. Ask that
                        conference to change or delete them. Our security log
                        keeps internal ids, not your name or email address, for
                        up to two years after each event, including the
                        deletion. Copies in technical logs and database backups
                        disappear later, when they expire.
                      </p>
                    </div>
                  </div>
                </section>

                {/* Section 9: Data Security */}
                <section id="data-security" className="space-y-6">
                  <div className="flex items-center space-x-3">
                    <LockClosedIcon className="h-6 w-6 text-gray-600 dark:text-gray-400" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue dark:text-blue-400">
                      9. Data Security
                    </h2>
                  </div>

                  <p className="text-base leading-7 text-gray-700 dark:text-gray-300">
                    We implement comprehensive security measures to protect your
                    personal data from unauthorized access, alteration,
                    disclosure, or destruction:
                  </p>

                  <div className="mt-6 grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                    <div className="rounded-lg border border-green-200 bg-green-50 p-4 dark:border-green-800 dark:bg-green-900/20">
                      <div className="mb-2 flex items-center">
                        <LockClosedIcon className="mr-2 h-4 w-4 text-green-600 dark:text-green-400" />
                        <h3 className="font-semibold text-green-800 dark:text-green-200">
                          Encryption
                        </h3>
                      </div>
                      <p className="text-sm text-green-700 dark:text-green-300">
                        All data is encrypted in transit (HTTPS/TLS) and at rest
                        using industry-standard encryption protocols.
                      </p>
                    </div>

                    <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 dark:border-blue-800 dark:bg-blue-900/20">
                      <div className="mb-2 flex items-center">
                        <UserIcon className="mr-2 h-4 w-4 text-blue-600 dark:text-blue-400" />
                        <h3 className="font-semibold text-blue-800 dark:text-blue-200">
                          Access Controls
                        </h3>
                      </div>
                      <p className="text-sm text-blue-700 dark:text-blue-300">
                        Role-based access controls with organizer-only admin
                        functions and multi-factor authentication.
                      </p>
                    </div>

                    <div className="rounded-lg border border-purple-200 bg-purple-50 p-4 dark:border-purple-800 dark:bg-purple-900/20">
                      <div className="mb-2 flex items-center">
                        <ShieldCheckIcon className="mr-2 h-4 w-4 text-purple-600 dark:text-purple-400" />
                        <h3 className="font-semibold text-purple-800 dark:text-purple-200">
                          Authentication
                        </h3>
                      </div>
                      <p className="text-sm text-purple-700 dark:text-purple-300">
                        Secure OAuth-based authentication through trusted
                        providers (GitHub, LinkedIn).
                      </p>
                    </div>

                    <div className="rounded-lg border border-orange-200 bg-orange-50 p-4 dark:border-orange-800 dark:bg-orange-900/20">
                      <div className="mb-2 flex items-center">
                        <ArrowPathIcon className="mr-2 h-4 w-4 text-orange-600 dark:text-orange-400" />
                        <h3 className="font-semibold text-orange-800 dark:text-orange-200">
                          Regular Updates
                        </h3>
                      </div>
                      <p className="text-sm text-orange-700 dark:text-orange-300">
                        Continuous security patches, system updates, and
                        vulnerability monitoring.
                      </p>
                    </div>

                    <div className="rounded-lg border border-teal-200 bg-teal-50 p-4 dark:border-teal-800 dark:bg-teal-900/20">
                      <div className="mb-2 flex items-center">
                        <ChartBarIcon className="mr-2 h-4 w-4 text-teal-600 dark:text-teal-400" />
                        <h3 className="font-semibold text-teal-800 dark:text-teal-200">
                          Data Minimization
                        </h3>
                      </div>
                      <p className="text-sm text-teal-700 dark:text-teal-300">
                        We only collect and process data that is necessary for
                        our stated purposes.
                      </p>
                    </div>

                    <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-4 dark:border-indigo-800 dark:bg-indigo-900/20">
                      <div className="mb-2 flex items-center">
                        <UserGroupIcon className="mr-2 h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                        <h3 className="font-semibold text-indigo-800 dark:text-indigo-200">
                          Staff Training
                        </h3>
                      </div>
                      <p className="text-sm text-indigo-700 dark:text-indigo-300">
                        Regular privacy and security training for all organizers
                        and team members.
                      </p>
                    </div>
                  </div>
                </section>

                {/* Section 10: Cookies and Tracking */}
                <section id="cookies-tracking" className="space-y-6">
                  <div className="flex items-center space-x-3">
                    <CogIcon className="h-6 w-6 text-gray-600 dark:text-gray-400" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue dark:text-blue-400">
                      10. Cookies and Tracking
                    </h2>
                  </div>

                  <div className="rounded-lg border border-gray-200 bg-gray-50 p-6 dark:border-gray-700 dark:bg-gray-800">
                    <p className="mb-4 text-gray-700 dark:text-gray-300">
                      Our website uses essential cookies for:
                    </p>
                    <div className="grid gap-3 md:grid-cols-3">
                      <div className="flex items-center rounded-lg border border-green-200 bg-green-50 p-3 dark:border-green-800 dark:bg-green-900/20">
                        <LockClosedIcon className="mr-2 h-4 w-4 text-green-600 dark:text-green-400" />
                        <span className="text-sm font-medium text-green-800 dark:text-green-200">
                          Authentication & Sessions
                        </span>
                      </div>
                      <div className="flex items-center rounded-lg border border-blue-200 bg-blue-50 p-3 dark:border-blue-800 dark:bg-blue-900/20">
                        <CogIcon className="mr-2 h-4 w-4 text-blue-600 dark:text-blue-400" />
                        <span className="text-sm font-medium text-blue-800 dark:text-blue-200">
                          Application Functionality
                        </span>
                      </div>
                      <div className="flex items-center rounded-lg border border-purple-200 bg-purple-50 p-3 dark:border-purple-800 dark:bg-purple-900/20">
                        <ShieldCheckIcon className="mr-2 h-4 w-4 text-purple-600 dark:text-purple-400" />
                        <span className="text-sm font-medium text-purple-800 dark:text-purple-200">
                          Security & Fraud Prevention
                        </span>
                      </div>
                    </div>
                    {usesPostHog ? (
                      <div className="mt-4 rounded-lg border border-teal-200 bg-teal-50 p-4 dark:border-teal-800 dark:bg-teal-900/20">
                        <h3 className="mb-2 flex items-center font-semibold text-teal-800 dark:text-teal-200">
                          <ChartBarIcon className="mr-2 h-4 w-4" />
                          Analytics
                        </h3>
                        <p className="text-sm text-teal-700 dark:text-teal-300">
                          Website analytics is provided by PostHog (EU Cloud,
                          hosted in Frankfurt). It records page views, clicks on
                          marked buttons, the campaign parameters you arrived
                          with, outbound link URLs, and the site and conference
                          you visited. Without your consent you are counted with
                          a hash that changes daily and your IP address is not
                          stored. If you accept, PostHog sets one cookie for one
                          year, alongside its browser storage, so that your
                          visits can be recognised as the same browser.
                          Whichever you choose, the choice itself is kept in a
                          small cookie for one year.
                        </p>
                        <AnalyticsChoice />
                      </div>
                    ) : null}
                    <p className="mt-4 text-sm text-gray-600 dark:text-gray-400">
                      <strong>No advertising cookies:</strong> We do not use
                      cookies for advertising or cross-site tracking.
                      {usesPostHog
                        ? ' Our analytics are aggregated and, unless you accept the cookie above, anonymous.'
                        : ' Vercel Analytics and Speed Insights are cookie-less and aggregated.'}
                    </p>
                    {/*
                      NOT gated on `usesWorkOS`: the cookie can outlive a
                      switch-off of workshops by up to its 7 days.
                    */}
                    <WorkshopSignInCookieNote signInHost={signInHost} />
                    <WorkshopEarlyAccessCookieNote />
                    <SessionFeedbackCookieNote />
                    <PhotoWallCookieNote />
                    <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
                      <strong>localStorage:</strong> We use your browser’s
                      localStorage to save personal bookmarks on your device.
                      This isn’t sent to our servers.
                    </p>
                    <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
                      <strong>Opt-out:</strong>{' '}
                      {usesPostHog
                        ? 'Decline the cookie above (or in the bar shown on your first visit) to stay anonymous; you can also object to analytics by contacting us or using tools that block analytics requests. We will respect your choice.'
                        : 'You can object to analytics by contacting us or using tools that block analytics requests; we will respect your choice.'}
                    </p>
                  </div>
                </section>

                {/* Section 11: Children's Privacy */}
                <section id="childrens-privacy" className="space-y-6">
                  <div className="flex items-center space-x-3">
                    <UserIcon className="h-6 w-6 text-gray-600 dark:text-gray-400" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue dark:text-blue-400">
                      11. Children&rsquo;s Privacy
                    </h2>
                  </div>

                  <div className="rounded-lg border border-yellow-200 bg-yellow-50 p-4 dark:border-yellow-800 dark:bg-yellow-900/20">
                    <p className="text-yellow-800 dark:text-yellow-200">
                      <strong>Age Restriction:</strong> Our services are not
                      intended for individuals under 13 years of age. We do not
                      knowingly collect personal data from children under 13. If
                      you become aware that a child has provided us with
                      personal data, please contact us immediately and we will
                      delete it.
                    </p>
                  </div>
                </section>

                {/* Section 12: Changes to This Privacy Policy */}
                <section id="policy-changes" className="space-y-6">
                  <div className="flex items-center space-x-3">
                    <DocumentTextIcon className="h-6 w-6 text-gray-600 dark:text-gray-400" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue dark:text-blue-400">
                      12. Changes to This Privacy Policy
                    </h2>
                  </div>

                  <p className="text-base leading-7 text-gray-700 dark:text-gray-300">
                    We may update this privacy policy from time to time. When we
                    make changes, we will:
                  </p>

                  <div className="mt-4 space-y-3">
                    <div className="flex items-start rounded-lg border border-blue-200 bg-blue-50 p-3 dark:border-blue-800 dark:bg-blue-900/20">
                      <CalendarIcon className="mt-0.5 mr-3 h-4 w-4 text-blue-600 dark:text-blue-400" />
                      <div>
                        <p className="font-medium text-blue-800 dark:text-blue-200">
                          Update the date
                        </p>
                        <p className="text-sm text-blue-700 dark:text-blue-300">
                          Update the &ldquo;Last updated&rdquo; date at the top
                          of this policy
                        </p>
                      </div>
                    </div>
                    <div className="flex items-start rounded-lg border border-green-200 bg-green-50 p-3 dark:border-green-800 dark:bg-green-900/20">
                      <EnvelopeIcon className="mt-0.5 mr-3 h-4 w-4 text-green-600 dark:text-green-400" />
                      <div>
                        <p className="font-medium text-green-800 dark:text-green-200">
                          Notify active users
                        </p>
                        <p className="text-sm text-green-700 dark:text-green-300">
                          Send email notifications about significant changes
                        </p>
                      </div>
                    </div>
                    <div className="flex items-start rounded-lg border border-orange-200 bg-orange-50 p-3 dark:border-orange-800 dark:bg-orange-900/20">
                      <CheckIcon className="mt-0.5 mr-3 h-4 w-4 text-orange-600 dark:text-orange-400" />
                      <div>
                        <p className="font-medium text-orange-800 dark:text-orange-200">
                          Request renewed consent
                        </p>
                        <p className="text-sm text-orange-700 dark:text-orange-300">
                          For significant changes, we may request renewed
                          consent where required by law
                        </p>
                      </div>
                    </div>
                  </div>
                </section>

                {/* Section 13: Contact Information and Complaints */}
                <section id="contact-complaints" className="space-y-6">
                  <div className="flex items-center space-x-3">
                    <PhoneIcon className="h-6 w-6 text-gray-600 dark:text-gray-400" />
                    <h2 className="font-space-grotesk text-2xl font-semibold text-brand-cloud-blue dark:text-blue-400">
                      13. Contact Information and Complaints
                    </h2>
                  </div>

                  <div className="grid gap-6 md:grid-cols-2">
                    <div className="rounded-lg border border-blue-200 bg-blue-50 p-6 dark:border-blue-800 dark:bg-blue-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-blue-800 dark:text-blue-200">
                        <ChatBubbleOvalLeftIcon className="mr-2 h-5 w-5" />
                        Contact Us
                      </h3>
                      <div className="space-y-3">
                        <div>
                          <p className="font-medium text-blue-800 dark:text-blue-200">
                            For privacy-related questions:
                          </p>
                          <a
                            href={`mailto:${contactEmail}`}
                            className="inline-flex items-center text-blue-600 underline hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300"
                          >
                            <span className="mr-1">📧</span>
                            {contactEmail}
                          </a>
                        </div>
                        <div>
                          <p className="text-sm text-blue-700 dark:text-blue-300">
                            <strong>Subject line:</strong> Please include
                            &ldquo;Privacy Policy&rdquo; in your email subject
                          </p>
                        </div>
                        <div>
                          <p className="text-sm text-blue-700 dark:text-blue-300">
                            <strong>Response time:</strong> We will respond
                            within 30 days and may request identity verification
                            for security purposes
                          </p>
                        </div>
                      </div>
                    </div>

                    <div className="rounded-lg border border-red-200 bg-red-50 p-6 dark:border-red-800 dark:bg-red-900/20">
                      <h3 className="mb-4 flex items-center text-lg font-semibold text-red-800 dark:text-red-200">
                        <ScaleIcon className="mr-2 h-5 w-5" />
                        File a Complaint
                      </h3>
                      <p className="mb-3 text-sm text-red-700 dark:text-red-300">
                        If you believe we have not handled your personal data
                        properly, you have the right to lodge a complaint with
                        the data protection authority:
                      </p>
                      <div className="rounded-lg border border-red-300 bg-red-100 p-3 dark:border-red-700 dark:bg-red-800/30">
                        <p className="mb-2 flex items-center font-semibold text-red-800 dark:text-red-200">
                          <FlagIcon className="mr-2 h-4 w-4" />
                          {legal.supervisoryAuthority.name}
                        </p>
                        {(legal.supervisoryAuthority.url ||
                          legal.supervisoryAuthority.email) && (
                          <div className="space-y-1 text-sm text-red-700 dark:text-red-300">
                            {legal.supervisoryAuthority.url && (
                              <p>
                                <strong>Website:</strong>{' '}
                                <a
                                  href={legal.supervisoryAuthority.url}
                                  className="text-red-600 underline hover:text-red-800 dark:text-red-400 dark:hover:text-red-300"
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  {legal.supervisoryAuthority.url.replace(
                                    /^https?:\/\//,
                                    '',
                                  )}
                                </a>
                              </p>
                            )}
                            {legal.supervisoryAuthority.email && (
                              <p>
                                <strong>Email:</strong>{' '}
                                {legal.supervisoryAuthority.email}
                              </p>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </section>

                <hr className="my-8 print:my-4 print:border-black" />

                <p className="text-sm text-gray-600 dark:text-gray-400 print:mt-4 print:text-base print:leading-relaxed print:text-black">
                  This privacy policy complies with the EU General Data
                  Protection Regulation (GDPR)
                  {legal.isNorway
                    ? ' and Norwegian data protection laws.'
                    : ' and applicable local data protection laws.'}
                </p>
              </div>
            </div>
          </ContentCard>
        </Container>
      </div>
    </>
  )
}

export default async function PrivacyPage() {
  const headersList = await headers()
  const domain = headersList.get('host') || ''

  return <CachedPrivacyContent domain={domain} />
}
