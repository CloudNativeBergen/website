'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  PencilSquareIcon,
  PlusIcon,
  TrashIcon,
  ChevronUpIcon,
  ChevronDownIcon,
  LockClosedIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/24/outline'
import { ModalShell } from '@/components/ModalShell'
import { AdminButton } from '@/components/admin/AdminButton'
import { PortableTextEditor } from '@/components/PortableTextEditor'
import type { PortableTextBlock } from '@portabletext/editor'
import { api } from '@/lib/trpc/client'
import { HEROICON_OPTIONS } from '../../../sanity/schemaTypes/constants'
import {
  DOMAIN_ALREADY_CLAIMED,
  domainServesHost,
  normalizeDomain,
} from '@/lib/conference/domains'
import {
  type ListRow,
  TEMP_KEY_PREFIX,
  buildStringListPayload,
  buildObjectListPayload,
  validateStringList,
  validateObjectList,
  moveRow,
} from './editConferenceLists'
import { useNotification } from './NotificationProvider'

/**
 * SE-1a/SE-1b — the settings tier's shared, fieldset-parameterized editor. An
 * Edit button on a read-only settings InfoCard opens a ModalShell form scoped to
 * a single fieldset, patches ONLY that fieldset via the matching `conference.*`
 * mutation, then `router.refresh()`es the server-rendered card. It is
 * deliberately generic — every fieldset drives the same code path from the
 * `FIELDSET_DEFS` table rather than a bespoke component per card.
 *
 * SE-1a covered SCALAR fieldsets. SE-1b adds three renderers:
 *   - `string-list`  — an add/remove/reorder list of strings (social links,
 *     domains), with per-row URL/hostname validation and an optional
 *     known-value checkbox set.
 *   - `object-list`  — the same row machinery over multi-column objects (vanity
 *     metrics, sponsor benefits) with text / textarea / select columns.
 *   - a `dangerous` fieldset option — a type-to-confirm gate + red Save,
 *     currently driving the safeguarded Domains editor (also locks the row that
 *     serves the current host).
 *
 * SE-2 adds a `rich-text` renderer (the portable-text Announcement) wrapping the
 * shared {@link PortableTextEditor}. Organizers, topics and teams are richer,
 * data-fetching editors that live in their own components (OrganizersEditor,
 * TopicsEditor, TeamsEditor) rather than this fieldset table. Still read-only:
 * logos.
 */

export type ConferenceFieldsetKey =
  | 'basicInfo'
  | 'visibility'
  | 'lifecycle'
  | 'venue'
  | 'branding'
  | 'dates'
  | 'registration'
  | 'communication'
  | 'ticketingIds'
  | 'localInfo'
  | 'cfpGoals'
  | 'socialLinks'
  | 'vanityMetrics'
  | 'sponsorBenefits'
  | 'sponsorshipCustomization'
  | 'domains'
  | 'announcement'

export type EditFieldType =
  | 'text'
  | 'textarea'
  | 'date'
  | 'email'
  | 'url'
  | 'number'
  | 'boolean'
  | 'select'
  | 'string-list'
  | 'object-list'
  | 'rich-text'

/** A column within an `object-list` row. */
export interface ObjectListColumn {
  name: string
  label: string
  type: 'text' | 'textarea' | 'select'
  required?: boolean
  /** Options for a `select` column (value stored, title shown). */
  options?: readonly { value: string; title: string }[]
}

export interface EditFieldDef {
  name: string
  label: string
  type: EditFieldType
  /** Empty value blocks submit with a "<label> is required" error. */
  required?: boolean
  /** When empty, send `null` to UNSET the field rather than an empty string. */
  nullableWhenEmpty?: boolean
  /** Numeric floor (inclusive) for `number` fields. */
  min?: number
  /** Numeric ceiling (inclusive) for `number` fields. */
  max?: number
  /** `number` field must be a whole number. */
  integer?: boolean
  /** `number` field must be strictly greater than zero. */
  positive?: boolean
  /** Optional helper text rendered under the control. */
  description?: string
  /** Text/number field shown but not editable; its value is still submitted. */
  readOnly?: boolean
  /** Options for a scalar `select` field (value stored, title shown). */
  options?: readonly { value: string; title: string }[]
  // --- list options (`string-list` / `object-list`) ---
  /** Per-row validation for a `string-list`. */
  itemType?: 'text' | 'url' | 'hostname'
  /** Singular noun for the "Add <itemLabel>" button and row aria-labels. */
  itemLabel?: string
  /** Known togg[e]able values rendered as checkboxes above a `string-list`. */
  knownValues?: readonly { value: string; title: string }[]
  /** `false` requires at least one row (default: empty list allowed). */
  allowEmptyList?: boolean
  /**
   * `string-list` only: lock (make non-removable) the row that serves the
   * current request host. Drives the Domains safeguard.
   */
  lockCurrent?: boolean
  /** Columns for an `object-list`. */
  columns?: ObjectListColumn[]
}

interface FieldsetDef {
  title: string
  /** Short line under the modal title. */
  subtitle: string
  fields: EditFieldDef[]
  /**
   * Marks a destructive fieldset. When set, the modal shows a warning banner and
   * a type-to-confirm input gating a RED Save button — reusable for any future
   * dangerous fieldset. The Domains fieldset uses it with the current host as the
   * confirm token (supplied at runtime via the `currentDomain` prop).
   */
  dangerous?: { warning: string }
  /**
   * Save stays enabled on an unchanged form, unless some fields are read-only:
   * saving again repairs a copy in D1 that differs (#2332).
   */
  resavable?: boolean
}

/**
 * The single source of truth for what each scalar fieldset contains. Field
 * `name`s are verified against `sanity/schemaTypes/conference.ts`; the server
 * Zod schemas in `src/server/schemas/conference.ts` are the authoritative
 * validators (this table only drives the form + light client-side hints).
 */
export const FIELDSET_DEFS: Record<ConferenceFieldsetKey, FieldsetDef> = {
  visibility: {
    title: 'Visibility',
    subtitle: 'Publicly listed, or unlisted (reachable by direct link only)',
    fields: [
      {
        name: 'visibility',
        label: 'Visibility',
        type: 'select',
        required: true,
        options: [
          {
            value: 'unlisted',
            title:
              'Unlisted — reachable by direct link, hidden from search engines',
          },
          { value: 'live', title: 'Live — publicly listed and indexed' },
        ],
        description:
          'Unlisted conferences still render for direct visitors so you can preview and share them, but they are excluded from sitemaps, robots and search indexing.',
      },
    ],
  },
  // The two homepage states no date can imply. Everything else — save-the-date,
  // CFP open, programme published, post-event — is derived, so this card is
  // deliberately the ONLY lifecycle switch an organizer ever sees.
  lifecycle: {
    title: 'Event Status',
    subtitle: 'Call off this edition, or retire the event',
    fields: [
      {
        name: 'lifecycleStatus',
        label: 'Status',
        type: 'select',
        nullableWhenEmpty: true,
        options: [
          {
            value: 'cancelled',
            title: 'Cancelled — this edition is not happening',
          },
          {
            value: 'archived',
            title: 'Archived — the event has ended for good',
          },
        ],
        description:
          'Leave as None for a normal event. Either value REPLACES the homepage with a notice — the programme, speakers and every ticket link stop being shown.',
      },
      {
        name: 'lifecycleHeadline',
        label: 'Headline',
        type: 'text',
        nullableWhenEmpty: true,
        description:
          'Optional. Blank falls back to a headline built from the conference title.',
      },
      {
        name: 'lifecycleMessage',
        label: 'Message',
        type: 'textarea',
        nullableWhenEmpty: true,
        description:
          'What happened and what a visitor should do next (refunds, the next edition, where to ask). Blank falls back to house copy.',
      },
      {
        name: 'lifecycleLinkLabel',
        label: 'Link label',
        type: 'text',
        nullableWhenEmpty: true,
        description: 'e.g. "Read the full statement" or "Browse the archive".',
      },
      {
        name: 'lifecycleLinkHref',
        label: 'Link URL',
        type: 'text',
        nullableWhenEmpty: true,
        description: 'A site path (e.g. /info) or a full http(s) URL.',
      },
    ],
  },
  basicInfo: {
    title: 'Basic Information',
    subtitle: 'Conference name, host and location',
    fields: [
      { name: 'title', label: 'Title', type: 'text', required: true },
      { name: 'organizer', label: 'Organizer', type: 'text', required: true },
      { name: 'city', label: 'City', type: 'text', nullableWhenEmpty: true },
      {
        name: 'country',
        label: 'Country',
        type: 'text',
        nullableWhenEmpty: true,
      },
      {
        name: 'tagline',
        label: 'Tagline',
        type: 'text',
        nullableWhenEmpty: true,
      },
      {
        name: 'description',
        label: 'Description',
        type: 'textarea',
        nullableWhenEmpty: true,
      },
    ],
  },
  venue: {
    title: 'Venue Information',
    subtitle: 'Where the conference is held',
    fields: [
      {
        name: 'venueName',
        label: 'Venue Name',
        type: 'text',
        nullableWhenEmpty: true,
      },
      {
        name: 'venueAddress',
        label: 'Venue Address',
        type: 'text',
        nullableWhenEmpty: true,
      },
    ],
  },
  branding: {
    title: 'Background Pattern',
    subtitle: 'The decorative page background',
    fields: [
      {
        name: 'backgroundPattern',
        label: 'Background Pattern',
        type: 'select',
        required: true,
        options: [
          {
            value: 'cloud-native',
            title: 'Cloud Native — animated CNCF logos',
          },
          { value: 'subtle', title: 'Subtle — sparse, faint logos' },
          { value: 'none', title: 'None — plain gradient, no logos' },
        ],
        description:
          'Cloud Native shows the animated CNCF project logos. Subtle shows the same logos far sparser and fainter. None shows a plain gradient with no logos.',
      },
    ],
  },
  dates: {
    title: 'Dates & Timeline',
    subtitle: 'Key conference and CFP dates',
    fields: [
      { name: 'startDate', label: 'Start Date', type: 'date', required: true },
      { name: 'endDate', label: 'End Date', type: 'date', required: true },
      {
        name: 'cfpStartDate',
        label: 'CFP Start Date',
        type: 'date',
        required: true,
      },
      {
        name: 'cfpEndDate',
        label: 'CFP End Date',
        type: 'date',
        required: true,
      },
      {
        name: 'cfpNotifyDate',
        label: 'CFP Notify Date',
        type: 'date',
        required: true,
      },
      {
        name: 'programDate',
        label: 'Program Release Date',
        type: 'date',
        required: true,
      },
      {
        name: 'travelSupportPaymentDate',
        label: 'Travel Support Payment Date',
        type: 'date',
        nullableWhenEmpty: true,
      },
      {
        name: 'travelSupportBudget',
        label: 'Travel Support Budget',
        type: 'number',
        min: 0,
        nullableWhenEmpty: true,
      },
      // Marketing Milestones (docs/MARKETING_PLAN_SPEC.md §2.6). Optional:
      // the Milestone resolver derives a provisional date when unset.
      {
        name: 'earlyBirdEndDate',
        label: 'Early-Bird End Date',
        type: 'date',
        nullableWhenEmpty: true,
        description: 'Unset falls back to the program release date.',
      },
      {
        name: 'registrationCloseDate',
        label: 'Registration Close Date',
        type: 'date',
        nullableWhenEmpty: true,
        description: 'Unset falls back to one week before the conference.',
      },
      {
        name: 'speakersAnnouncedDate',
        label: 'Speakers Announced Date',
        type: 'date',
        nullableWhenEmpty: true,
        description: 'Unset falls back to one week after the CFP notify date.',
      },
      {
        name: 'sponsorDeadlineDate',
        label: 'Sponsor Deadline',
        type: 'date',
        nullableWhenEmpty: true,
        description: 'Unset falls back to six weeks before the conference.',
      },
      {
        name: 'recordingsLiveDate',
        label: 'Recordings Live Date',
        type: 'date',
        nullableWhenEmpty: true,
        description: 'Unset falls back to two weeks after the conference.',
      },
    ],
  },
  registration: {
    title: 'Registration',
    subtitle: 'Ticket registration links and toggle',
    fields: [
      {
        name: 'registrationEnabled',
        label: 'Registration Enabled',
        type: 'boolean',
      },
      {
        name: 'registrationLink',
        label: 'Registration Link',
        type: 'url',
        nullableWhenEmpty: true,
      },
      {
        name: 'sponsorRegistrationLink',
        label: 'Sponsor Registration Link',
        type: 'url',
        nullableWhenEmpty: true,
        description:
          'Checkin "Send invitations" link for the sponsor ticket category (contains action=invite, category= and pass=). It reveals the hidden sponsor ticket types, so it goes in sponsor email only — never on the public site.',
      },
      {
        name: 'speakerRegistrationLink',
        label: 'Speaker Registration Link',
        type: 'url',
        nullableWhenEmpty: true,
        description:
          'Checkin "Send invitations" link for the speaker ticket category (contains action=invite, category= and pass=). This is ONE SHARED URL, not per-person: anyone holding it can claim a free speaker ticket, so it goes in speaker email only — never on the public site. Leave blank and confirmed speakers get only Checkin\'s own per-person invitation email.',
      },
      {
        name: 'volunteerRegistrationLink',
        label: 'Volunteer Registration Link',
        type: 'url',
        nullableWhenEmpty: true,
        description:
          'Checkin "Send invitations" link or ticket signup URL for the volunteer ticket category. Included in volunteer approval emails, never on the public site.',
      },
    ],
  },
  communication: {
    title: 'Communication',
    subtitle: 'From-addresses and Slack channels',
    fields: [
      {
        name: 'contactEmail',
        label: 'Contact Email',
        type: 'email',
        required: true,
      },
      { name: 'cfpEmail', label: 'CFP Email', type: 'email', required: true },
      {
        name: 'sponsorEmail',
        label: 'Sponsor Email',
        type: 'email',
        required: true,
      },
      {
        name: 'salesNotificationChannel',
        label: 'Sales / Weekly Update Channel',
        type: 'text',
        nullableWhenEmpty: true,
        description: 'Slack channel, e.g. #conference-updates',
      },
      {
        name: 'cfpNotificationChannel',
        label: 'CFP Notification Channel',
        type: 'text',
        nullableWhenEmpty: true,
        description: 'Slack channel, e.g. #conference-cfp',
      },
      {
        name: 'speakerSlackChannel',
        label: 'Speakers Slack Channel',
        type: 'text',
        nullableWhenEmpty: true,
        description:
          'Slack channel for the speaker info, e.g. #conference-speakers',
      },
      {
        name: 'volunteerSlackInviteUrl',
        label: 'Volunteer Slack Invite Link',
        type: 'url',
        nullableWhenEmpty: true,
        description:
          'Private invitation link for volunteers to join the conference Slack workspace/channel.',
      },
      {
        name: 'speakerSlackInviteUrl',
        label: 'Speaker Slack Invite Link',
        type: 'url',
        nullableWhenEmpty: true,
        description:
          'Private invitation link for speakers to join the conference Slack workspace/channel. Sent in the speaker briefing email.',
      },
    ],
  },
  ticketingIds: {
    title: 'External Integrations',
    subtitle: 'Ticketing provider & identifiers',
    resavable: true,
    fields: [
      {
        name: 'ticketingProvider',
        label: 'Ticketing Provider',
        type: 'select',
        nullableWhenEmpty: true,
        description:
          'Which ticketing vendor backs this conference. Leave blank for Checkin.no (the default).',
        options: [
          { value: 'checkin', title: 'Checkin.no (default)' },
          { value: 'tito', title: 'Tito (ti.to)' },
          { value: 'konf', title: 'Konf (native)' },
        ],
      },
      {
        name: 'checkinCustomerId',
        label: 'Checkin Customer ID',
        type: 'number',
        integer: true,
        positive: true,
        nullableWhenEmpty: true,
      },
      {
        name: 'checkinEventId',
        label: 'Checkin Event ID',
        type: 'number',
        integer: true,
        positive: true,
        nullableWhenEmpty: true,
      },
      {
        name: 'titoAccountSlug',
        label: 'Tito Account Slug',
        type: 'text',
        nullableWhenEmpty: true,
        description: 'e.g. "ultimateconf" in ti.to/ultimateconf/2026',
      },
      {
        name: 'titoEventSlug',
        label: 'Tito Event Slug',
        type: 'text',
        nullableWhenEmpty: true,
        description: 'e.g. "2026" in ti.to/ultimateconf/2026',
      },
    ],
  },
  localInfo: {
    title: 'Local Information',
    subtitle: 'Place-specific answers shown on /info, and the event hashtag',
    fields: [
      {
        name: 'venueTravelInfo',
        label: 'Getting to the venue',
        type: 'textarea',
        nullableWhenEmpty: true,
        description:
          'Public transport, airport, parking. Shown on /info as “How do I get to the venue?”. Leave blank to omit that question entirely — a missing answer beats a wrong one.',
      },
      {
        name: 'speakerDinnerInfo',
        label: 'Speaker dinner',
        type: 'textarea',
        nullableWhenEmpty: true,
        description:
          'Where and when the speaker dinner is held. Leave blank to omit that question.',
      },
      {
        name: 'localRecommendations',
        label: 'Local recommendations',
        type: 'textarea',
        nullableWhenEmpty: true,
        description:
          'What to see and do in the host city, shown to speakers. Leave blank to omit that question.',
      },
      {
        name: 'cateringInfo',
        label: 'Food and drinks',
        type: 'textarea',
        nullableWhenEmpty: true,
        description:
          'What food and drinks you serve. Shown on /info as “Will food and drinks be served?”. Leave blank to omit that question.',
      },
      {
        name: 'afterpartyInfo',
        label: 'After the conference',
        type: 'textarea',
        nullableWhenEmpty: true,
        description:
          'The afterparty or other plans after the last talk. Shown on /info as “What happens after the conference?”. Leave blank to omit that question.',
      },
      {
        name: 'socialHashtag',
        label: 'Event hashtag',
        type: 'text',
        nullableWhenEmpty: true,
        description:
          'The hashtag the live social wall pulls posts for, e.g. #myconf2026. Leave blank and the wall shows only your own posts and mentions.',
      },
    ],
  },
  cfpGoals: {
    title: 'CFP & Revenue Goals',
    subtitle: 'Dashboard tracking targets',
    fields: [
      {
        name: 'cfpSubmissionGoal',
        label: 'CFP Submission Goal',
        type: 'number',
        min: 0,
        nullableWhenEmpty: true,
      },
      {
        name: 'cfpLightningGoal',
        label: 'Lightning Talk Goal',
        type: 'number',
        min: 0,
        nullableWhenEmpty: true,
      },
      {
        name: 'cfpPresentationGoal',
        label: 'Presentation Goal',
        type: 'number',
        min: 0,
        nullableWhenEmpty: true,
      },
      {
        name: 'cfpWorkshopGoal',
        label: 'Workshop Goal',
        type: 'number',
        min: 0,
        nullableWhenEmpty: true,
      },
      {
        name: 'sponsorRevenueGoal',
        label: 'Sponsor Revenue Goal',
        type: 'number',
        min: 0,
        nullableWhenEmpty: true,
      },
      {
        name: 'sponsorRenewalLeadMonths',
        label: 'Sponsor Renewal Lead Time (months)',
        type: 'number',
        min: 1,
        max: 12,
        integer: true,
        nullableWhenEmpty: true,
        description:
          "How many months before the conference starts to remind you to renew last year's sponsors. Leave empty for 6.",
      },
    ],
  },
  socialLinks: {
    title: 'Social Links',
    subtitle: 'Public social profile URLs',
    fields: [
      {
        name: 'socialLinks',
        label: 'Social Links',
        type: 'string-list',
        itemType: 'url',
        itemLabel: 'link',
        description: 'Full URLs, e.g. https://bsky.app/profile/…',
      },
    ],
  },
  vanityMetrics: {
    title: 'Key Numbers',
    subtitle: 'Landing-page highlight numbers',
    fields: [
      {
        name: 'vanityMetrics',
        label: 'Metrics',
        type: 'object-list',
        itemLabel: 'metric',
        columns: [
          { name: 'label', label: 'Label', type: 'text', required: true },
          { name: 'value', label: 'Value', type: 'text', required: true },
        ],
      },
    ],
  },
  sponsorBenefits: {
    title: 'Sponsor Benefits',
    subtitle: '“Why sponsor” selling points',
    fields: [
      {
        name: 'sponsorBenefits',
        label: 'Benefits',
        type: 'object-list',
        itemLabel: 'benefit',
        columns: [
          { name: 'title', label: 'Title', type: 'text', required: true },
          {
            name: 'description',
            label: 'Description',
            type: 'textarea',
            required: true,
          },
          {
            name: 'icon',
            label: 'Icon',
            type: 'select',
            options: HEROICON_OPTIONS,
          },
        ],
      },
    ],
  },
  sponsorshipCustomization: {
    title: 'Sponsorship Page',
    subtitle: 'Hero, philosophy & prospectus copy',
    fields: [
      {
        name: 'heroHeadline',
        label: 'Hero Headline',
        type: 'text',
        nullableWhenEmpty: true,
      },
      {
        name: 'heroSubheadline',
        label: 'Hero Subheadline',
        type: 'textarea',
        nullableWhenEmpty: true,
      },
      {
        name: 'packageSectionTitle',
        label: 'Package Section Title',
        type: 'text',
        nullableWhenEmpty: true,
      },
      {
        name: 'addonSectionTitle',
        label: 'Addon Section Title',
        type: 'text',
        nullableWhenEmpty: true,
      },
      {
        name: 'philosophyTitle',
        label: 'Philosophy Title',
        type: 'text',
        nullableWhenEmpty: true,
      },
      {
        name: 'philosophyDescription',
        label: 'Philosophy Description',
        type: 'textarea',
        nullableWhenEmpty: true,
      },
      {
        name: 'closingQuote',
        label: 'Closing Quote',
        type: 'text',
        nullableWhenEmpty: true,
      },
      {
        name: 'closingCtaText',
        label: 'Closing CTA Text',
        type: 'text',
        nullableWhenEmpty: true,
      },
      {
        name: 'prospectusUrl',
        label: 'Prospectus PDF/Link',
        type: 'url',
        nullableWhenEmpty: true,
        description: 'Optional link to the full sponsorship prospectus',
      },
    ],
  },
  domains: {
    title: 'Domains',
    subtitle: 'Hostnames that route to this conference',
    dangerous: {
      warning:
        'Domains control which conference this site serves. Removing a wrong entry can take the site down.',
    },
    fields: [
      {
        name: 'domains',
        label: 'Domains',
        type: 'string-list',
        itemType: 'hostname',
        itemLabel: 'domain',
        allowEmptyList: false,
        lockCurrent: true,
        description: 'Bare hostnames, e.g. cloudnativebergen.no (no https://).',
      },
    ],
  },
  announcement: {
    title: 'Announcement',
    subtitle: 'Rich-text banner shown on the landing page',
    fields: [
      {
        name: 'announcement',
        label: 'Announcement',
        type: 'rich-text',
        description:
          'Leave empty to hide the banner. Supports headings, bold/italic, lists and links.',
      },
    ],
  },
}

const MUTATION_BY_FIELDSET: Record<
  ConferenceFieldsetKey,
  keyof typeof api.conference
> = {
  basicInfo: 'updateBasicInfo',
  visibility: 'updateVisibility',
  lifecycle: 'updateLifecycleStatus',
  venue: 'updateVenue',
  branding: 'updateBranding',
  dates: 'updateDates',
  registration: 'updateRegistration',
  communication: 'updateCommunication',
  ticketingIds: 'updateTicketingIds',
  localInfo: 'updateLocalInfo',
  cfpGoals: 'updateCfpGoals',
  socialLinks: 'updateSocialLinks',
  vanityMetrics: 'updateVanityMetrics',
  sponsorBenefits: 'updateSponsorBenefits',
  sponsorshipCustomization: 'updateSponsorshipCustomization',
  domains: 'updateDomains',
  announcement: 'updateAnnouncement',
}

type FormValue = string | boolean | string[] | ListRow[] | PortableTextBlock[]
type FormValues = Record<string, FormValue>

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function isValidUrl(value: string): boolean {
  try {
    return Boolean(new URL(value))
  } catch {
    return false
  }
}

/** A row's `_key` we minted client-side for a brand-new row (server re-keys). */
let tempKeyCounter = 0
const nextTempKey = () => `${TEMP_KEY_PREFIX}${++tempKeyCounter}`

/** Project the stored conference values into editable form values. */
function toFormValues(
  fields: EditFieldDef[],
  initial: Record<string, unknown>,
): FormValues {
  const out: FormValues = {}
  for (const f of fields) {
    const v = initial[f.name]
    if (f.type === 'boolean') {
      out[f.name] = Boolean(v)
    } else if (f.type === 'rich-text') {
      out[f.name] = Array.isArray(v) ? (v as PortableTextBlock[]) : []
    } else if (f.type === 'string-list') {
      out[f.name] = Array.isArray(v) ? v.map((x) => String(x ?? '')) : []
    } else if (f.type === 'object-list') {
      const cols = f.columns ?? []
      out[f.name] = Array.isArray(v)
        ? (v as Record<string, unknown>[]).map((row) => {
            const r: ListRow = {}
            for (const c of cols) {
              const cell = row?.[c.name]
              r[c.name] =
                cell === null || cell === undefined ? '' : String(cell)
            }
            // Preserve the real Sanity `_key` so unchanged rows keep it.
            const key = row?._key
            r._key = typeof key === 'string' ? key : nextTempKey()
            return r
          })
        : []
    } else {
      out[f.name] = v === null || v === undefined ? '' : String(v)
    }
  }
  return out
}

/** Strip client-only `_key`s so dirty-comparison tracks content, not identity. */
function comparable(values: FormValues): FormValues {
  const out: FormValues = {}
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'object') {
      out[k] = (v as ListRow[]).map((row) => {
        const rest: ListRow = {}
        for (const [ck, cv] of Object.entries(row)) {
          if (ck !== '_key') rest[ck] = cv
        }
        return rest
      })
    } else {
      out[k] = v
    }
  }
  return out
}

/** Cross-field rules that can't be expressed per-input. Mirrors the server. */
function crossFieldErrors(
  fieldset: ConferenceFieldsetKey,
  values: FormValues,
): Record<string, string> {
  const errs: Record<string, string> = {}
  if (fieldset === 'dates') {
    const start = values.startDate as string
    const end = values.endDate as string
    const cfpStart = values.cfpStartDate as string
    const cfpEnd = values.cfpEndDate as string
    if (start && end && end < start) {
      errs.endDate = 'End date must be on or after the start date'
    }
    if (cfpStart && cfpEnd && cfpEnd < cfpStart) {
      errs.cfpEndDate = 'CFP end date must be on or after the CFP start date'
    }
  }
  return errs
}

export interface EditConferenceCardProps {
  fieldset: ConferenceFieldsetKey
  /** Current stored values (a superset is fine — only fieldset fields are read). */
  initialValues: Record<string, unknown>
  /** Render the modal open on mount — for stories/tests only. */
  defaultOpen?: boolean
  /**
   * The host the request is currently served on. For the safeguarded Domains
   * fieldset this both LOCKS the row that serves it (can't be removed) and is the
   * literal string the user must type to confirm a destructive save. Supplied by
   * the server settings page from the resolved request domain.
   */
  currentDomain?: string
  /** Fields of the fieldset to leave out of the form; they are not saved. */
  hiddenFields?: string[]
  /**
   * Fields shown read-only, with `readOnlyNote` as their helper text. Their
   * stored value is submitted unchanged, so cross-field validation still holds.
   */
  readOnlyFields?: string[]
  readOnlyNote?: string
}

/**
 * The Edit affordance for one settings InfoCard. Renders a 44px pencil trigger
 * and, when opened, a ModalShell form for the fieldset. Placed in a card's
 * header on the (server) settings page — the card body keeps rendering the
 * read-only values and re-renders fresh after a successful save.
 */
export function EditConferenceCard({
  fieldset,
  initialValues,
  defaultOpen = false,
  currentDomain,
  hiddenFields,
  readOnlyFields,
  readOnlyNote,
}: EditConferenceCardProps) {
  const def = FIELDSET_DEFS[fieldset]
  const fields = def.fields
    .filter((f) => !hiddenFields?.includes(f.name))
    .map((f) =>
      readOnlyFields?.includes(f.name)
        ? { ...f, readOnly: true, description: readOnlyNote ?? f.description }
        : f,
    )
  const router = useRouter()
  const utils = api.useUtils()
  const { showNotification } = useNotification()

  const [isOpen, setIsOpen] = useState(defaultOpen)
  const [values, setValues] = useState<FormValues>(() =>
    toFormValues(fields, initialValues),
  )
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [submitError, setSubmitError] = useState<string | null>(null)
  // Type-to-confirm input for a `dangerous` fieldset (empty otherwise).
  const [confirmInput, setConfirmInput] = useState('')

  const baseline = toFormValues(fields, initialValues)
  const isDirty =
    JSON.stringify(comparable(values)) !== JSON.stringify(comparable(baseline))

  // A dangerous fieldset gates Save behind typing the confirm token (the current
  // host). Without a token to type against, the gate can't be satisfied.
  const dangerous = def.dangerous
  const confirmToken = currentDomain ?? ''
  const confirmSatisfied =
    !dangerous || (confirmToken !== '' && confirmInput.trim() === confirmToken)

  // --- Domains: global-uniqueness availability probe (#680) ----------------
  // Mirrors `updateDomains`' cross-tenant guard so a domain another conference
  // already routes is flagged inline instead of blowing up on save. The server
  // stays the authority (and self-excludes THIS conference, so the rows already
  // stored here never report as taken). Hooks run for every fieldset — the
  // query is simply disabled outside `domains` — so hook order stays stable.
  const isDomains = fieldset === 'domains'
  const probeDomains = useMemo(() => {
    if (!isDomains) return [] as string[]
    const list = Array.isArray(values.domains)
      ? (values.domains as string[])
      : []
    return Array.from(
      new Set(list.map((d) => normalizeDomain(String(d))).filter((d) => d)),
    )
  }, [isDomains, values.domains])
  // Debounced so keystrokes don't spam the server (same 400ms as the wizard).
  const [domainCheckList, setDomainCheckList] = useState<string[]>([])
  const probeKey = probeDomains.join('\n')
  useEffect(() => {
    const t = setTimeout(
      () => setDomainCheckList(probeKey === '' ? [] : probeKey.split('\n')),
      400,
    )
    return () => clearTimeout(t)
  }, [probeKey])
  const domainAvailability = api.conference.validateUpdatedDomains.useQuery(
    { domains: domainCheckList },
    { enabled: isDomains && isOpen && domainCheckList.length > 0 },
  )
  const takenDomains = useMemo(
    () => (isDomains ? (domainAvailability.data?.taken ?? []) : []),
    [isDomains, domainAvailability.data],
  )
  // Only block on entries still present in the CURRENT list — a stale probe
  // result must never wedge the Save button after the row was edited away.
  const liveTakenDomains = takenDomains.filter((d) => probeDomains.includes(d))

  // `api.conference[procName]` narrows to a union of procedures; select the
  // proc first (plain property access, not a hook) then call `.useMutation`
  // exactly once so the hook order is stable regardless of `fieldset`.
  const proc = api.conference[MUTATION_BY_FIELDSET[fieldset]] as unknown as {
    useMutation: (opts: {
      onSuccess?: (data?: {
        marketingWarnings?: string[]
        warning?: string
      }) => void
      onError?: (error: { message: string }) => void
    }) => {
      mutate: (input: Record<string, unknown>) => void
      isPending: boolean
    }
  }

  // The fields a partial save changed: D1 has them, Sanity and the page do not.
  // After an error D1 may have them too. Null until a save ends in either.
  const [partlySaved, setPartlySaved] = useState<string[] | null>(null)
  // Taken at Save: the inputs can still be edited while the answer is pending.
  const sentChanges = useRef<string[]>([])

  const mutation = proc.useMutation({
    onSuccess: (data) => {
      if (data?.warning) {
        // D1 has the change, Sanity does not. Stay open and do not refresh, so
        // the form keeps the new values and Save sends them again. Reopened, it
        // could show the old ones, and an unchanged save writes those to D1.
        setSubmitError(data.warning)
        setPartlySaved((before) => [...(before ?? []), ...sentChanges.current])
        // Closed while saving: nothing else will refresh the page.
        if (!isOpen) router.refresh()
      } else {
        void utils.invalidate()
        router.refresh()
        showNotification({
          type: 'success',
          title: 'Settings updated',
          message: `${def.title} saved.`,
        })
      }
      // Setting a Milestone re-dates the plan's unapproved Tasks (#1078), which
      // can push a Channel over its per-day ceiling. A ceiling never blocks, but
      // moving a batch of posts silently onto one day is exactly the spam day
      // the warning exists to prevent.
      const warnings = data?.marketingWarnings ?? []
      if (warnings.length > 0) {
        showNotification({
          type: 'warning',
          title: 'Marketing plan re-dated',
          message: warnings.join(' '),
        })
      }
      if (!data?.warning) setIsOpen(false)
    },
    onError: (error) => {
      // D1 can have stored a write that timed out. Not for a refused unchanged
      // save: the next click would write an old event ID to both databases.
      if (sentChanges.current.length > 0)
        setPartlySaved((before) => [...(before ?? []), ...sentChanges.current])
      setSubmitError(error.message || 'Failed to save. Please try again.')
      showNotification({
        type: 'error',
        title: 'Could not save',
        message: error.message || 'Failed to save conference settings.',
      })
    },
  })

  const resetForm = () => {
    setValues(toFormValues(fields, initialValues))
    setErrors({})
    setSubmitError(null)
    setConfirmInput('')
    setPartlySaved(null)
  }

  const openModal = () => {
    resetForm()
    setIsOpen(true)
  }

  const closeModal = () => {
    if (partlySaved) {
      void utils.invalidate()
      router.refresh()
    }
    setIsOpen(false)
    resetForm()
  }

  const setValue = (name: string, value: FormValue) => {
    setValues((prev) => ({ ...prev, [name]: value }))
    // Clear the field's own error and any per-row errors keyed under it
    // (`<name>.<row>` / `<name>.<row>.<col>`) so edits dismiss stale messages.
    setErrors((prev) => {
      const keys = Object.keys(prev).filter(
        (k) => k === name || k.startsWith(`${name}.`),
      )
      if (keys.length === 0) return prev
      const next = { ...prev }
      for (const k of keys) delete next[k]
      return next
    })
  }

  const validate = (): Record<string, string> => {
    const errs: Record<string, string> = {}
    for (const f of fields) {
      if (f.type === 'boolean') continue
      if (f.type === 'rich-text') continue
      if (f.type === 'string-list') {
        Object.assign(errs, validateStringList(f, values[f.name] as string[]))
        continue
      }
      if (f.type === 'object-list') {
        Object.assign(errs, validateObjectList(f, values[f.name] as ListRow[]))
        continue
      }
      const raw = values[f.name]
      const s = typeof raw === 'string' ? raw.trim() : ''
      if (f.required && s === '') {
        errs[f.name] = `${f.label} is required`
        continue
      }
      if (s === '') continue
      if (f.type === 'email' && !EMAIL_RE.test(s)) {
        errs[f.name] = 'Enter a valid email address'
      } else if (f.type === 'url' && !isValidUrl(s)) {
        errs[f.name] = 'Enter a valid URL'
      } else if (f.type === 'number') {
        const n = Number(s)
        if (!Number.isFinite(n)) errs[f.name] = 'Enter a number'
        else if (f.integer && !Number.isInteger(n))
          errs[f.name] = 'Must be a whole number'
        else if (f.positive && n <= 0)
          errs[f.name] = 'Must be a positive number'
        else if (f.min !== undefined && n < f.min)
          errs[f.name] = `Must be at least ${f.min}`
        else if (f.max !== undefined && n > f.max)
          errs[f.name] = `Must be at most ${f.max}`
      }
    }
    Object.assign(errs, crossFieldErrors(fieldset, values))
    return errs
  }

  const buildPayload = (): Record<string, unknown> => {
    const payload: Record<string, unknown> = {}
    for (const f of fields) {
      const raw = values[f.name]
      if (f.type === 'boolean') {
        payload[f.name] = Boolean(raw)
        continue
      }
      if (f.type === 'rich-text') {
        const blocks = (raw as PortableTextBlock[]) ?? []
        // Empty → null so the mutation UNSETS the field (banner stops showing).
        payload[f.name] = blocks.length > 0 ? blocks : null
        continue
      }
      if (f.type === 'string-list') {
        payload[f.name] = buildStringListPayload(raw as string[])
        continue
      }
      if (f.type === 'object-list') {
        payload[f.name] = buildObjectListPayload(
          f.columns ?? [],
          raw as ListRow[],
        )
        continue
      }
      const s = typeof raw === 'string' ? raw.trim() : ''
      if (f.type === 'number') {
        if (s === '') {
          if (f.nullableWhenEmpty) payload[f.name] = null
        } else {
          payload[f.name] = Number(s)
        }
        continue
      }
      if (s === '') {
        payload[f.name] = f.nullableWhenEmpty ? null : ''
      } else {
        payload[f.name] = s
      }
    }
    return payload
  }

  const handleSave = () => {
    setSubmitError(null)
    if (!confirmSatisfied) return
    if (liveTakenDomains.length > 0) return
    const errs = validate()
    setErrors(errs)
    if (Object.keys(errs).length > 0) return
    // After a partial save an ordinary save finishes it, also when the old
    // values are typed back. `resave` would copy the event IDs alone.
    const again =
      def.resavable && partlySaved
        ? { partlySaved }
        : !isDirty && { resave: true }
    sentChanges.current = fields
      .map((f) => f.name)
      .filter((name) => values[name] !== baseline[name])
    mutation.mutate({ ...buildPayload(), ...again })
  }

  return (
    <>
      <button
        type="button"
        onClick={openModal}
        aria-label={`Edit ${def.title}`}
        className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-cloud-blue dark:text-gray-400 dark:hover:bg-gray-800"
      >
        <PencilSquareIcon className="h-5 w-5" />
      </button>

      <ModalShell
        isOpen={isOpen}
        onClose={closeModal}
        size="lg"
        title={`Edit ${def.title}`}
        subtitle={def.subtitle}
        icon={<PencilSquareIcon className="h-5 w-5" />}
        confirmOnDirtyClose
        isDirty={isDirty && !mutation.isPending}
      >
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault()
            handleSave()
          }}
          className="space-y-4"
        >
          {dangerous ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-900/20 dark:text-red-300"
            >
              <ExclamationTriangleIcon
                className="mt-0.5 h-5 w-5 shrink-0"
                aria-hidden="true"
              />
              <span>{dangerous.warning}</span>
            </div>
          ) : null}

          {fields.map((f) => (
            <EditField
              key={f.name}
              field={f}
              value={values[f.name]}
              error={errors[f.name]}
              rowErrors={errors}
              currentDomain={currentDomain}
              unavailableValues={liveTakenDomains}
              onChange={(v) => setValue(f.name, v)}
            />
          ))}

          {isDomains && domainAvailability.isFetching ? (
            <p className="text-xs text-gray-500 dark:text-gray-400">
              Checking availability…
            </p>
          ) : null}

          {dangerous ? (
            <DangerousConfirm
              token={confirmToken}
              value={confirmInput}
              onChange={setConfirmInput}
            />
          ) : null}

          {submitError ? (
            <p
              role="alert"
              className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-300"
            >
              {submitError}
            </p>
          ) : null}

          <div className="flex flex-col-reverse gap-3 pt-1 sm:flex-row sm:justify-end">
            <AdminButton
              type="button"
              variant="secondary"
              size="md"
              onClick={closeModal}
              disabled={mutation.isPending}
              className="min-h-[44px]"
            >
              Cancel
            </AdminButton>
            <AdminButton
              type="submit"
              color={dangerous ? 'red' : 'blue'}
              size="md"
              disabled={
                mutation.isPending ||
                (!isDirty &&
                  !(
                    def.resavable &&
                    (partlySaved || !readOnlyFields?.length)
                  )) ||
                !confirmSatisfied ||
                liveTakenDomains.length > 0
              }
              className="min-h-[44px]"
            >
              {mutation.isPending
                ? 'Saving…'
                : dangerous
                  ? 'Save domains'
                  : 'Save'}
            </AdminButton>
          </div>
        </form>
      </ModalShell>
    </>
  )
}

const inputClass =
  'block w-full min-h-[44px] rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm shadow-sm transition-colors focus:border-brand-cloud-blue focus:ring-1 focus:ring-brand-cloud-blue focus:outline-none dark:border-gray-600 dark:bg-gray-700 dark:text-white'

function EditField({
  field,
  value,
  error,
  rowErrors,
  currentDomain,
  unavailableValues,
  onChange,
}: {
  field: EditFieldDef
  value: FormValue
  error?: string
  /** The full error map, so list editors can pull their `<name>.<row>` keys. */
  rowErrors?: Record<string, string>
  currentDomain?: string
  /** Normalized `string-list` values a server probe reported as unavailable. */
  unavailableValues?: readonly string[]
  onChange: (value: FormValue) => void
}) {
  const id = `conf-field-${field.name}`
  const describedBy = error
    ? `${id}-error`
    : field.description
      ? `${id}-desc`
      : undefined

  if (field.type === 'string-list') {
    return (
      <StringListEditor
        field={field}
        rows={(value as string[]) ?? []}
        errors={rowErrors ?? {}}
        currentDomain={currentDomain}
        unavailableValues={unavailableValues}
        onChange={(rows) => onChange(rows)}
      />
    )
  }

  if (field.type === 'object-list') {
    return (
      <ObjectListEditor
        field={field}
        rows={(value as ListRow[]) ?? []}
        errors={rowErrors ?? {}}
        onChange={(rows) => onChange(rows)}
      />
    )
  }

  if (field.type === 'rich-text') {
    return (
      <div>
        <PortableTextEditor
          label={
            <>
              {field.label}
              {field.required ? (
                <span className="text-red-500" aria-hidden="true">
                  {' '}
                  *
                </span>
              ) : null}
            </>
          }
          value={(value as PortableTextBlock[]) ?? []}
          onChange={(blocks) => onChange(blocks)}
          helpText={field.description}
          compact
        />
      </div>
    )
  }

  if (field.type === 'select') {
    const selectValue = typeof value === 'string' ? value : ''
    return (
      <div>
        <label
          htmlFor={id}
          className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300"
        >
          {field.label}
          {field.required ? (
            <span className="text-red-500" aria-hidden="true">
              {' '}
              *
            </span>
          ) : null}
        </label>
        <select
          id={id}
          value={selectValue}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={inputClass}
        >
          {!field.required ? <option value="">— None —</option> : null}
          {(field.options ?? []).map((o) => (
            <option key={o.value} value={o.value}>
              {o.title}
            </option>
          ))}
        </select>
        {error ? (
          <p
            id={`${id}-error`}
            role="alert"
            className="mt-1 text-sm text-red-600 dark:text-red-400"
          >
            {error}
          </p>
        ) : field.description ? (
          <p
            id={`${id}-desc`}
            className="mt-1 text-xs text-gray-500 dark:text-gray-400"
          >
            {field.description}
          </p>
        ) : null}
      </div>
    )
  }

  if (field.type === 'boolean') {
    return (
      <div className="flex min-h-[44px] items-center gap-3">
        <input
          id={id}
          type="checkbox"
          checked={Boolean(value)}
          onChange={(e) => onChange(e.target.checked)}
          className="h-5 w-5 rounded border-gray-300 text-brand-cloud-blue focus:ring-brand-cloud-blue"
        />
        <label
          htmlFor={id}
          className="text-sm font-medium text-gray-700 dark:text-gray-300"
        >
          {field.label}
        </label>
      </div>
    )
  }

  const stringValue = typeof value === 'string' ? value : ''

  return (
    <div>
      <label
        htmlFor={id}
        className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300"
      >
        {field.label}
        {field.required ? (
          <span className="text-red-500" aria-hidden="true">
            {' '}
            *
          </span>
        ) : null}
      </label>
      {field.type === 'textarea' ? (
        <textarea
          id={id}
          value={stringValue}
          onChange={(e) => onChange(e.target.value)}
          rows={4}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={inputClass}
        />
      ) : (
        <input
          id={id}
          type={
            field.type === 'number'
              ? 'number'
              : field.type === 'date'
                ? 'date'
                : field.type === 'email'
                  ? 'email'
                  : field.type === 'url'
                    ? 'url'
                    : 'text'
          }
          value={stringValue}
          onChange={(e) => onChange(e.target.value)}
          readOnly={field.readOnly}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={`${inputClass} read-only:cursor-not-allowed read-only:bg-gray-100 dark:read-only:bg-gray-800`}
        />
      )}
      {error ? (
        <p
          id={`${id}-error`}
          role="alert"
          className="mt-1 text-sm text-red-600 dark:text-red-400"
        >
          {error}
        </p>
      ) : field.description ? (
        <p
          id={`${id}-desc`}
          className="mt-1 text-xs text-gray-500 dark:text-gray-400"
        >
          {field.description}
        </p>
      ) : null}
    </div>
  )
}

// Shared 44×44 row-control button (reorder / delete / lock).
const rowBtnClass =
  'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-cloud-blue disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-400 dark:hover:bg-gray-800'

/** Reorder up/down controls shared by both list editors. */
function ReorderControls({
  index,
  count,
  label,
  onMove,
}: {
  index: number
  count: number
  label: string
  onMove: (from: number, to: number) => void
}) {
  return (
    <>
      <button
        type="button"
        className={rowBtnClass}
        onClick={() => onMove(index, index - 1)}
        disabled={index === 0}
        aria-label={`Move ${label} up`}
      >
        <ChevronUpIcon className="h-5 w-5" />
      </button>
      <button
        type="button"
        className={rowBtnClass}
        onClick={() => onMove(index, index + 1)}
        disabled={index === count - 1}
        aria-label={`Move ${label} down`}
      >
        <ChevronDownIcon className="h-5 w-5" />
      </button>
    </>
  )
}

/**
 * Type-to-confirm gate for a `dangerous` fieldset. Save stays disabled until the
 * user types `token` (the current host) verbatim. When no token is available it
 * says so, keeping Save disabled.
 */
function DangerousConfirm({
  token,
  value,
  onChange,
}: {
  token: string
  value: string
  onChange: (v: string) => void
}) {
  const id = 'conf-danger-confirm'
  if (token === '') {
    return (
      <p className="text-sm text-red-600 dark:text-red-400">
        The current domain could not be determined, so saving is disabled.
      </p>
    )
  }
  return (
    <div>
      <label
        htmlFor={id}
        className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300"
      >
        Type{' '}
        <code className="font-mono text-red-600 dark:text-red-400">
          {token}
        </code>{' '}
        to confirm
      </label>
      <input
        id={id}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        aria-label={`Type ${token} to confirm`}
        className={inputClass}
      />
    </div>
  )
}

/** Add/remove/reorder editor for an array of strings (URLs, hostnames, flags). */
function StringListEditor({
  field,
  rows,
  errors,
  currentDomain,
  unavailableValues,
  onChange,
}: {
  field: EditFieldDef
  rows: string[]
  errors: Record<string, string>
  currentDomain?: string
  /** Normalized values a server probe reported as claimed elsewhere (#680). */
  unavailableValues?: readonly string[]
  onChange: (rows: string[]) => void
}) {
  const noun = field.itemLabel ?? 'entry'
  const listErr = errors[field.name]
  const unavailable = new Set(unavailableValues ?? [])
  const knownValues = field.knownValues ?? []
  const knownSet = new Set(knownValues.map((k) => k.value))
  // Rows shown as editable text inputs — known values are represented by the
  // checkbox strip instead, so they're excluded here.
  const visible = rows
    .map((value, index) => ({ value, index }))
    .filter(({ value }) => !knownSet.has(value))

  const inputType =
    field.itemType === 'url'
      ? 'url'
      : field.itemType === 'hostname'
        ? 'url'
        : 'text'

  const setRow = (index: number, v: string) =>
    onChange(rows.map((r, i) => (i === index ? v : r)))
  const removeRow = (index: number) =>
    onChange(rows.filter((_, i) => i !== index))
  const addRow = () => onChange([...rows, ''])
  // Reorder within the visible sublist maps to swapping the two real indices.
  const moveVisible = (fromPos: number, toPos: number) => {
    if (toPos < 0 || toPos >= visible.length) return
    onChange(moveRow(rows, visible[fromPos].index, visible[toPos].index))
  }
  const toggleKnown = (val: string) => {
    onChange(
      rows.includes(val) ? rows.filter((r) => r !== val) : [...rows, val],
    )
  }

  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium text-gray-700 dark:text-gray-300">
        {field.label}
      </legend>

      {knownValues.length > 0 ? (
        <div className="flex flex-wrap gap-3">
          {knownValues.map((k) => {
            const cid = `conf-known-${field.name}-${k.value}`
            return (
              <label
                key={k.value}
                htmlFor={cid}
                className="flex min-h-[44px] items-center gap-2 text-sm text-gray-700 dark:text-gray-300"
              >
                <input
                  id={cid}
                  type="checkbox"
                  checked={rows.includes(k.value)}
                  onChange={() => toggleKnown(k.value)}
                  className="h-5 w-5 rounded border-gray-300 text-brand-cloud-blue focus:ring-brand-cloud-blue"
                />
                {k.title}
              </label>
            )
          })}
        </div>
      ) : null}

      <ul className="space-y-2">
        {visible.map(({ value, index }, pos) => {
          // A probe hit renders as a row error too. The local shape error wins
          // when both apply — it explains the value itself, and a malformed
          // hostname could never have been claimed by anyone.
          const rowErr =
            errors[`${field.name}.${index}`] ??
            (unavailable.has(normalizeDomain(value))
              ? DOMAIN_ALREADY_CLAIMED
              : undefined)
          const locked = Boolean(
            field.lockCurrent &&
            currentDomain &&
            domainServesHost(value, currentDomain),
          )
          const rowId = `conf-${field.name}-${index}`
          return (
            <li key={index}>
              <div className="flex items-start gap-1">
                <input
                  id={rowId}
                  type={inputType}
                  value={value}
                  onChange={(e) => setRow(index, e.target.value)}
                  aria-label={`${noun} ${pos + 1}`}
                  aria-invalid={rowErr ? true : undefined}
                  className={inputClass}
                />
                <ReorderControls
                  index={pos}
                  count={visible.length}
                  label={`${noun} ${pos + 1}`}
                  onMove={moveVisible}
                />
                {locked ? (
                  <span
                    className={`${rowBtnClass} cursor-not-allowed opacity-70`}
                    title="You cannot remove the domain you are currently using"
                    aria-label={`${noun} ${pos + 1} is the current domain and cannot be removed`}
                  >
                    <LockClosedIcon className="h-5 w-5" />
                  </span>
                ) : (
                  <button
                    type="button"
                    className={`${rowBtnClass} hover:text-red-600`}
                    onClick={() => removeRow(index)}
                    aria-label={`Remove ${noun} ${pos + 1}`}
                  >
                    <TrashIcon className="h-5 w-5" />
                  </button>
                )}
              </div>
              {rowErr ? (
                <p
                  role="alert"
                  className="mt-1 text-sm text-red-600 dark:text-red-400"
                >
                  {rowErr}
                </p>
              ) : null}
            </li>
          )
        })}
      </ul>

      <button
        type="button"
        onClick={addRow}
        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-dashed border-gray-300 px-3 py-2 text-sm font-medium text-gray-600 hover:border-brand-cloud-blue hover:text-brand-cloud-blue dark:border-gray-600 dark:text-gray-300"
      >
        <PlusIcon className="h-5 w-5" />
        Add {noun}
      </button>

      {listErr ? (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {listErr}
        </p>
      ) : field.description ? (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {field.description}
        </p>
      ) : null}
    </fieldset>
  )
}

/** Add/remove/reorder editor for an array of multi-column objects. */
function ObjectListEditor({
  field,
  rows,
  errors,
  onChange,
}: {
  field: EditFieldDef
  rows: ListRow[]
  errors: Record<string, string>
  onChange: (rows: ListRow[]) => void
}) {
  const noun = field.itemLabel ?? 'row'
  const cols = field.columns ?? []

  const setCell = (index: number, col: string, v: string) =>
    onChange(rows.map((r, i) => (i === index ? { ...r, [col]: v } : r)))
  const removeRow = (index: number) =>
    onChange(rows.filter((_, i) => i !== index))
  const addRow = () => {
    const blank: ListRow = { _key: nextTempKey() }
    for (const c of cols) blank[c.name] = ''
    onChange([...rows, blank])
  }
  const move = (from: number, to: number) => onChange(moveRow(rows, from, to))

  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium text-gray-700 dark:text-gray-300">
        {field.label}
      </legend>

      <ul className="space-y-3">
        {rows.map((row, index) => (
          <li
            key={row._key ?? index}
            className="rounded-lg border border-gray-200 p-3 dark:border-gray-700"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium tracking-wide text-gray-500 uppercase dark:text-gray-400">
                {noun} {index + 1}
              </span>
              <div className="flex items-center gap-1">
                <ReorderControls
                  index={index}
                  count={rows.length}
                  label={`${noun} ${index + 1}`}
                  onMove={move}
                />
                <button
                  type="button"
                  className={`${rowBtnClass} hover:text-red-600`}
                  onClick={() => removeRow(index)}
                  aria-label={`Remove ${noun} ${index + 1}`}
                >
                  <TrashIcon className="h-5 w-5" />
                </button>
              </div>
            </div>
            <div className="space-y-2">
              {cols.map((c) => {
                const cellId = `conf-${field.name}-${index}-${c.name}`
                const cellErr = errors[`${field.name}.${index}.${c.name}`]
                return (
                  <div key={c.name}>
                    <label
                      htmlFor={cellId}
                      className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400"
                    >
                      {c.label}
                      {c.required ? (
                        <span className="text-red-500" aria-hidden="true">
                          {' '}
                          *
                        </span>
                      ) : null}
                    </label>
                    {c.type === 'textarea' ? (
                      <textarea
                        id={cellId}
                        value={row[c.name] ?? ''}
                        onChange={(e) => setCell(index, c.name, e.target.value)}
                        rows={3}
                        aria-invalid={cellErr ? true : undefined}
                        className={inputClass}
                      />
                    ) : c.type === 'select' ? (
                      <select
                        id={cellId}
                        value={row[c.name] ?? ''}
                        onChange={(e) => setCell(index, c.name, e.target.value)}
                        aria-invalid={cellErr ? true : undefined}
                        className={inputClass}
                      >
                        <option value="">— None —</option>
                        {(c.options ?? []).map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.title}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id={cellId}
                        type="text"
                        value={row[c.name] ?? ''}
                        onChange={(e) => setCell(index, c.name, e.target.value)}
                        aria-invalid={cellErr ? true : undefined}
                        className={inputClass}
                      />
                    )}
                    {cellErr ? (
                      <p
                        role="alert"
                        className="mt-1 text-sm text-red-600 dark:text-red-400"
                      >
                        {cellErr}
                      </p>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </li>
        ))}
      </ul>

      <button
        type="button"
        onClick={addRow}
        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-dashed border-gray-300 px-3 py-2 text-sm font-medium text-gray-600 hover:border-brand-cloud-blue hover:text-brand-cloud-blue dark:border-gray-600 dark:text-gray-300"
      >
        <PlusIcon className="h-5 w-5" />
        Add {noun}
      </button>

      {field.description ? (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {field.description}
        </p>
      ) : null}
    </fieldset>
  )
}
