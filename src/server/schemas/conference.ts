import { z } from 'zod'
import { HEX_COLOR_RE } from '@/lib/branding/theme'
import { isAbsoluteHttpsUrl } from '@/lib/conference/validation'
import { Format } from '@/lib/proposal/types'
import { HEROICON_OPTIONS } from '../../../sanity/schemaTypes/constants'
import { isValidDomainEntry, normalizeDomain } from '@/lib/conference/domains'
import { isValidTeamKey } from '@/lib/teams/validation'
import { isCalendarDate } from '@/lib/time'
import { CLONE_FAMILIES } from '@/lib/conference/edition'
import {
  LIFECYCLE_STATUS_VALUES,
  type LifecycleStatus,
} from '@/lib/homepage/lifecycle'
import {
  CONFERENCE_VISIBILITY_VALUES,
  type ConferenceVisibility,
} from '@/lib/conference/visibility'
import {
  BACKGROUND_PATTERN_VALUES,
  type BackgroundPattern,
} from '@/lib/conference/backgroundPattern'
import {
  isSafeLinkHref,
  isSafeRichTextHref,
  UNSAFE_LINK_MESSAGE,
  UNSAFE_RICH_TEXT_LINK_MESSAGE,
} from '@/lib/portabletext/safeHref'
import {
  RICH_TEXT_LIMITS,
  SANITY_IMAGE_REF_PATTERN,
  sanitizeRichTextContent,
} from '@/lib/homepage/richText'
import { SECTION_VARIANTS } from '@/lib/homepage/variants'

/**
 * Field-scoped conference settings schemas (SE-1a + SE-1b). Each schema mirrors
 * ONE fieldset group from `sanity/schemaTypes/conference.ts` and is consumed by
 * exactly one mutation in `src/server/routers/conference.ts`.
 *
 * SE-1a covered SCALAR field groups. SE-1b adds the array/object groups:
 * `socialLinks`, `features`, `vanityMetrics`, `sponsorBenefits`,
 * `sponsorshipCustomization` and the safeguarded `domains`. Still excluded:
 * teams, organizers, topics, announcement, logos (later phases).
 *
 * UNSET SEMANTICS (shared across scalar schemas): a field left `undefined` is
 * untouched; an explicit `null` unsets the (optional) field. Array schemas set
 * the WHOLE array (a full replace); the object schema patches field-scoped dot
 * paths under its parent. The router's patch builder translates these to Sanity
 * `.set()` / `.unset()` — see `applyConferencePatch`.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const dateString = z
  .string()
  .regex(DATE_RE, 'Date must be in YYYY-MM-DD format')
  // Shape is not enough: Sanity's own date rule runs in Studio only, never on
  // a server patch, so an impossible day (2026-02-31) would persist and then
  // break every reader that parses it (the marketing Milestone resolver
  // throws on a required field it cannot read).
  .refine(isCalendarDate, 'Date must be a real calendar date')

// === Basic Information ===
export const UpdateBasicInfoSchema = z.object({
  title: z.string().trim().min(1, 'Title is required'),
  organizer: z.string().trim().min(1, 'Organizer is required').max(200),
  city: z.string().trim().nullable().optional(),
  country: z.string().trim().nullable().optional(),
  tagline: z.string().trim().nullable().optional(),
  description: z.string().trim().nullable().optional(),
})

// === Visibility (M0 trial state) ===
// A single required enum — the ONLY value that opts a conference out of
// discovery is the explicit `'unlisted'`; server code treats absent as `'live'`
// (see `@/lib/conference/visibility`). The mutation always sets an explicit
// value, so the field is never left absent once an organizer has touched it.
export const UpdateVisibilitySchema = z.object({
  // Cast the shared readonly values to zod's mutable-tuple shape WHILE preserving
  // the literal union (`'unlisted' | 'live'`), so the inferred input type is the
  // narrow union rather than `string`.
  visibility: z.enum(
    CONFERENCE_VISIBILITY_VALUES as unknown as [
      ConferenceVisibility,
      ...ConferenceVisibility[],
    ],
  ),
})

// === Venue ===
export const UpdateVenueSchema = z.object({
  venueName: z.string().trim().nullable().optional(),
  venueAddress: z.string().trim().nullable().optional(),
})

// === Branding (background pattern + brand theme) ===
// The logo slots are edited through the dedicated BrandingEditor/updateBrandingLogo
// path. This fieldset carries the decorative background switch (go-live gate G2,
// #643) AND the optional per-tenant brand theme (THEMING L1).
//
// `backgroundPattern` is now OPTIONAL so the two editors that share this mutation
// can each patch just their own field: the generic branding fieldset sends
// `backgroundPattern` alone, the ThemeEditor sends `theme` alone. `undefined`
// leaves a field untouched (see UNSET SEMANTICS); the renderer still treats an
// absent stored pattern as `'cloud-native'`.
//
// `theme` is a whole-object override: present → set `{ primaryColor, accentColor }`,
// explicit `null` → unset (revert to the house palette). Both colours must be
// 6-digit hex — non-hex is REJECTED (validated here, the write-path authority).
// The regex is shared with the runtime guard via the theming core's
// HEX_COLOR_RE; the Sanity rule inlines an intentionally identical pattern
// (schema files stay import-light) — keep them in sync if it ever changes.
const hexColor = z
  .string()
  .trim()
  .regex(HEX_COLOR_RE, 'Enter a 6-digit hex color, e.g. #1D4ED8')

export const ConferenceThemeSchema = z.object({
  primaryColor: hexColor,
  accentColor: hexColor,
})

export const UpdateBrandingSchema = z.object({
  backgroundPattern: z
    .enum(
      BACKGROUND_PATTERN_VALUES as unknown as [
        BackgroundPattern,
        ...BackgroundPattern[],
      ],
    )
    .optional(),
  theme: ConferenceThemeSchema.nullable().optional(),
})

// === Dates ===
export const UpdateDatesSchema = z
  .object({
    startDate: dateString,
    endDate: dateString,
    cfpStartDate: dateString,
    cfpEndDate: dateString,
    cfpNotifyDate: dateString,
    programDate: dateString,
    travelSupportPaymentDate: dateString.nullable().optional(),
    travelSupportBudget: z
      .number()
      .min(0, 'Budget must be zero or more')
      .nullable()
      .optional(),
    // Marketing Milestones (docs/MARKETING_PLAN_SPEC.md §2.6); null unsets.
    earlyBirdEndDate: dateString.nullable().optional(),
    registrationCloseDate: dateString.nullable().optional(),
    speakersAnnouncedDate: dateString.nullable().optional(),
    sponsorDeadlineDate: dateString.nullable().optional(),
    recordingsLiveDate: dateString.nullable().optional(),
  })
  // YYYY-MM-DD compares correctly with lexical `<`, so ordering needs no Date
  // parsing. Guarded on presence so the rule only fires "when both provided".
  .refine((d) => !d.startDate || !d.endDate || d.endDate >= d.startDate, {
    message: 'End date must be on or after the start date',
    path: ['endDate'],
  })
  .refine(
    (d) => !d.cfpStartDate || !d.cfpEndDate || d.cfpEndDate >= d.cfpStartDate,
    {
      message: 'CFP end date must be on or after the CFP start date',
      path: ['cfpEndDate'],
    },
  )

// === Registration ===
export const UpdateRegistrationSchema = z.object({
  registrationLink: z
    .string()
    .trim()
    .url('Enter a valid URL')
    .nullable()
    .optional(),
  // Checkin's "Send invitations" link for the sponsor ticket category. Same
  // validation as the public link above — it is a URL an organizer pastes.
  sponsorRegistrationLink: z
    .string()
    .trim()
    .url('Enter a valid URL')
    .nullable()
    .optional(),
  // Checkin's "Send invitations" link for the speaker ticket category. It goes
  // out in email we send, so it must be an absolute https URL — a relative or
  // http one would either break in a mail client or downgrade the claim.
  // `isAbsoluteHttpsUrl` is the SAME predicate the speaker-ticket handler
  // applies at the point of use (tRPC is not the only writer of this field);
  // shared so the two can never drift apart.
  speakerRegistrationLink: z
    .string()
    .trim()
    .refine(isAbsoluteHttpsUrl, 'Enter an absolute https:// URL')
    .nullable()
    .optional(),
  volunteerRegistrationLink: z
    .string()
    .trim()
    .refine(isAbsoluteHttpsUrl, 'Enter an absolute https:// URL')
    .nullable()
    .optional(),
  registrationEnabled: z.boolean(),
})

// === Communication ===
// The three emails drive outbound from-addresses, so they are required and must
// be valid. The two Slack channels are optional free-form strings; a leading `#`
// is tolerated (stored verbatim — callers already normalize on read).
export const UpdateCommunicationSchema = z.object({
  contactEmail: z
    .string()
    .trim()
    .min(1, 'Contact email is required')
    .email('Enter a valid email address'),
  cfpEmail: z
    .string()
    .trim()
    .min(1, 'CFP email is required')
    .email('Enter a valid email address'),
  sponsorEmail: z
    .string()
    .trim()
    .min(1, 'Sponsor email is required')
    .email('Enter a valid email address'),
  salesNotificationChannel: z.string().trim().nullable().optional(),
  cfpNotificationChannel: z.string().trim().nullable().optional(),
  speakerSlackChannel: z.string().trim().nullable().optional(),
  volunteerSlackInviteUrl: z
    .string()
    .trim()
    .refine(isAbsoluteHttpsUrl, 'Enter an absolute https:// URL')
    .nullable()
    .optional(),
  speakerSlackInviteUrl: z
    .string()
    .trim()
    .refine(isAbsoluteHttpsUrl, 'Enter an absolute https:// URL')
    .nullable()
    .optional(),
})

const optionalClearableHttpsUrl = z
  .string()
  .trim()
  .transform((val) => (val === '' ? null : val))
  .pipe(
    z
      .string()
      .refine(isAbsoluteHttpsUrl, 'Enter an absolute https:// URL')
      .nullable(),
  )
  .nullable()
  .optional()

export const UpdateVolunteerLinksSchema = z.object({
  volunteerRegistrationLink: optionalClearableHttpsUrl,
  volunteerSlackInviteUrl: optionalClearableHttpsUrl,
})

// === Ticketing IDs ===
// Positive integers; clearing is allowed by sending `null` (unset).
// Provider-discriminated: `ticketingProvider` selects the vendor (absent/null ⇒
// Checkin). Checkin uses the numeric ids; Tito uses the two account/event slugs.
export const UpdateTicketingIdsSchema = z
  .object({
    ticketingProvider: z
      .enum(['checkin', 'tito', 'konf'])
      .nullable()
      .optional(),
    checkinCustomerId: z
      .number()
      .int('Must be a whole number')
      .positive('Must be a positive number')
      .nullable()
      .optional(),
    checkinEventId: z
      .number()
      .int('Must be a whole number')
      .positive('Must be a positive number')
      .nullable()
      .optional(),
    titoAccountSlug: z.string().trim().nullable().optional(),
    titoEventSlug: z.string().trim().nullable().optional(),
    // The form was saved unchanged. Only the form knows: it can show D1's
    // provider and customer id next to Sanity's event.
    resave: z.literal(true).optional(),
    // The fields an earlier save from this form changed in D1 only.
    partlySaved: z.array(z.string()).optional(),
  })
  .superRefine((value, ctx) => {
    // A Tito binding is both-or-neither: the resolver requires account AND event
    // slug, so persisting one alone would strand the conference in a
    // half-configured state that silently resolves as "unconfigured".
    const hasAnySlug =
      Boolean(value.titoAccountSlug) || Boolean(value.titoEventSlug)
    if (value.ticketingProvider !== 'tito' && !hasAnySlug) return
    if (Boolean(value.titoAccountSlug) !== Boolean(value.titoEventSlug)) {
      const missing = value.titoAccountSlug
        ? 'titoEventSlug'
        : 'titoAccountSlug'
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [missing],
        message:
          'Tito needs both the account slug and the event slug — set both or clear both',
      })
    }
    // Slugs saved while the provider is (or defaults to) Checkin would be
    // silently ignored by the resolver (absence ⇒ 'checkin') — a stored-but-dead
    // binding. The fieldset is full-replace, so requiring the provider here is
    // safe for every caller.
    if (hasAnySlug && value.ticketingProvider !== 'tito') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ticketingProvider'],
        message:
          'Select Tito as the ticketing provider to use these slugs — or clear them',
      })
    }
  })

// === Public free-ticket opt-in (#860) ===
// One row per call, by design: the server patches the stored
// `publicFreeTicketIds` array with per-id operations (never a whole-array
// replace), so concurrent toggles on different rows cannot clobber each other.
export const UpdatePublicFreeTicketsSchema = z.object({
  ticketId: z
    .number()
    .int('Must be a whole number')
    .positive('Must be a positive number'),
  visible: z.boolean(),
})

// === Local Information ===
// The place-specific /info answers plus the social-wall hashtag. Every field is
// optional and `null` unsets it, which is the documented "do not render this
// question / do not search a hashtag" state — these replaced hardcoded Bergen
// prose and a hardcoded event hashtag, so absent must mean absent.
export const UpdateLocalInfoSchema = z.object({
  venueTravelInfo: z.string().trim().nullable().optional(),
  speakerDinnerInfo: z.string().trim().nullable().optional(),
  localRecommendations: z.string().trim().nullable().optional(),
  cateringInfo: z.string().trim().nullable().optional(),
  afterpartyInfo: z.string().trim().nullable().optional(),
  socialHashtag: z.string().trim().max(100).nullable().optional(),
})

// === CFP & Revenue Goals ===
// Non-negative numbers; every field is optional and unsettable via `null`.
const nonNegativeGoal = z
  .number()
  .min(0, 'Must be zero or more')
  .nullable()
  .optional()

export const UpdateCfpGoalsSchema = z.object({
  cfpSubmissionGoal: nonNegativeGoal,
  cfpLightningGoal: nonNegativeGoal,
  cfpPresentationGoal: nonNegativeGoal,
  cfpWorkshopGoal: nonNegativeGoal,
  sponsorRevenueGoal: nonNegativeGoal,
  sponsorRenewalLeadMonths: z
    .number()
    .int('Must be a whole number')
    .min(1, 'Must be at least 1')
    .max(12, 'Must be at most 12')
    .nullable()
    .optional(),
})

// === Social Links (array of URL strings) ===
// A full-array replace. Empty list allowed (the field is optional). Every row
// must be a valid URL — blank rows are a client concern (stripped before send).
export const UpdateSocialLinksSchema = z.object({
  socialLinks: z.array(z.string().trim().url('Enter a valid URL')),
})

// === Vanity Metrics (array of {label, value}) ===
// Both fields required per row; empty list allowed.
export const UpdateVanityMetricsSchema = z.object({
  vanityMetrics: z.array(
    z.object({
      label: z.string().trim().min(1, 'Label is required'),
      value: z.string().trim().min(1, 'Value is required'),
      _key: z.string().optional(),
    }),
  ),
})

// === Sponsor Benefits (array of {title, description, icon?}) ===
// `icon` is an optional Heroicon key constrained to the shared `HEROICON_OPTIONS`
// list the public "Why Sponsor" section renders (a `<select>` on the client).
const HEROICON_VALUES = HEROICON_OPTIONS.map((o) => o.value) as [
  string,
  ...string[],
]
export const UpdateSponsorBenefitsSchema = z.object({
  sponsorBenefits: z.array(
    z.object({
      title: z.string().trim().min(1, 'Title is required'),
      description: z.string().trim().min(1, 'Description is required'),
      icon: z
        .enum(HEROICON_VALUES)
        .nullable()
        .optional()
        // Treat an empty select as "no icon".
        .or(z.literal('').transform(() => undefined)),
      _key: z.string().optional(),
    }),
  ),
})

// === Sponsorship Page Customization (object of string fields) ===
// Flattened: the mutation patches field-scoped dot paths
// (`sponsorshipCustomization.<field>`) under a `setIfMissing` parent, so it never
// clobbers sibling subfields it doesn't know about. Every field optional;
// `null`/empty unsets that subfield.
const optionalText = z.string().trim().nullable().optional()
export const UpdateSponsorshipCustomizationSchema = z.object({
  heroHeadline: optionalText,
  heroSubheadline: optionalText,
  packageSectionTitle: optionalText,
  addonSectionTitle: optionalText,
  philosophyTitle: optionalText,
  philosophyDescription: optionalText,
  closingQuote: optionalText,
  closingCtaText: optionalText,
  prospectusUrl: z
    .string()
    .trim()
    .url('Enter a valid URL')
    .nullable()
    .optional(),
})

// === Domains (SAFEGUARDED array of hostname strings) ===
// Drives domain→conference routing. Non-empty ALWAYS; each entry a bare,
// lowercase hostname (scheme/path rejected; dev `:port` allowed); no duplicates.
// The current-request-host guard lives in the router (it needs the request
// headers) — see `updateDomains`.
export const UpdateDomainsSchema = z.object({
  domains: z
    .array(z.string())
    .min(1, 'At least one domain is required')
    .max(20, 'Too many domains')
    .transform((list) => list.map(normalizeDomain))
    .superRefine((list, ctx) => {
      const seen = new Set<string>()
      list.forEach((entry, i) => {
        if (entry === '') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Domain cannot be empty',
            path: [i],
          })
          return
        }
        if (!isValidDomainEntry(entry)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              'Enter a bare hostname (no https://, no path), e.g. example.com',
            path: [i],
          })
        }
        if (seen.has(entry)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate domain "${entry}"`,
            path: [i],
          })
        }
        seen.add(entry)
      })
    }),
})

// === SE-2: reference arrays, teams & rich text ===========================

/**
 * A speaker `_id`. References are stored by the router as
 * `{ _type: 'reference', _ref: <id>, _key }` — the client only ever sends the
 * id string, never a whole reference object.
 */
const documentId = z.string().trim().min(1, 'An id is required')

/**
 * Organizers — the CANONICAL organizer set (auth + notification fan-out). A full
 * replace of the reference array. Non-empty ALWAYS and de-duplicated. The
 * self-lockout guard (the acting organizer may not remove themselves) needs the
 * caller identity, so it lives in the router — see `updateOrganizers`.
 */
export const UpdateOrganizersSchema = z.object({
  organizers: z
    .array(documentId)
    .min(1, 'At least one organizer is required')
    .max(100, 'Too many organizers')
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'Organizers must be unique',
    }),
})

/**
 * Topics — the conference's `topics[]` reference array. Mirrors the Sanity
 * schema's `required().min(1).unique()`: at least one, no duplicates.
 */
export const UpdateTopicsSchema = z.object({
  topics: z
    .array(documentId)
    .min(1, 'At least one topic is required')
    .max(100, 'Too many topics')
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'Topics must be unique',
    }),
})

/**
 * Formats — the conference's `formats[]` array of canonical format KEYS (plain
 * strings, not references). Mirrors the Sanity schema's `required().min(1)
 * .unique()` and its enum-constrained `of`: at least one, no duplicates, and
 * every entry a known {@link Format}. A full-array replace.
 */
export const UpdateFormatsSchema = z.object({
  formats: z
    .array(z.nativeEnum(Format))
    .min(1, 'At least one format is required')
    .refine((keys) => new Set(keys).size === keys.length, {
      message: 'Formats must be unique',
    }),
})

/** The conference email identities a team's outbound mail may be sent as. */
const TEAM_EMAIL_IDENTITIES = [
  'contactEmail',
  'cfpEmail',
  'sponsorEmail',
] as const

/**
 * Organizer teams — the `teams[]` object array (a SOFT LENS for routing, never
 * an access boundary — see `src/lib/teams`). Full-array replace. Per team:
 *   - `key`      lowercase kebab-case, UNIQUE within the list (checked below).
 *   - `title`    required.
 *   - `members`  ≥1 speaker ids; the SUBSET-of-organizers rule needs the current
 *                organizer set, so it is enforced in the router.
 *   - `slackChannel`  optional free text.
 *   - `emailIdentity` 0..n of the three conference identities (the UI offers a
 *                single select, but the field is an array per the Sanity schema).
 */
export const UpdateTeamsSchema = z.object({
  teams: z
    .array(
      z.object({
        key: z
          .string()
          .trim()
          .min(1, 'Key is required')
          .refine(isValidTeamKey, {
            message:
              'Key must be lowercase kebab-case (letters, numbers and single hyphens)',
          }),
        title: z.string().trim().min(1, 'Title is required'),
        members: z
          .array(documentId)
          .min(1, 'A team needs at least one member')
          .refine((ids) => new Set(ids).size === ids.length, {
            message: 'Team members must be unique',
          }),
        slackChannel: z.string().trim().nullable().optional(),
        emailIdentity: z.array(z.enum(TEAM_EMAIL_IDENTITIES)).optional(),
        _key: z.string().optional(),
      }),
    )
    .superRefine((teams, ctx) => {
      const seen = new Set<string>()
      teams.forEach((team, i) => {
        if (seen.has(team.key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate team key "${team.key}" — keys must be unique`,
            path: [i, 'key'],
          })
        }
        seen.add(team.key)
      })
    }),
})

/**
 * Announcement — the portable-text `announcement` field shown on the landing
 * page (see `Hero.tsx`). A full replace; an empty/omitted array UNSETS the field
 * (`null`) so the announcement banner stops rendering. Blocks are validated
 * loosely (each carries a `_type`) — the shape is owned by the shared
 * `PortableTextEditor`, whose schema (h1-h3, strong/em/underline, bullet/number
 * lists, link) is the source of truth.
 */
const PortableTextBlockSchema = z
  .object({ _type: z.string().min(1) })
  .catchall(z.unknown())

/**
 * Speaker briefing (#1592) — a full replace of `speakerInfo`. The form omits
 * blank fields so an absent section stays absent; `updatedAt` is set
 * server-side and never accepted from the client.
 */
// `optionalText` is the sponsorship one above: trimmed, `null`-able.
// Not `safeLinkHref`: that also admits site paths (`/tickets`), and a map link
// opened from an email or another site must be an absolute http(s) URL.
const optionalHttpUrl = z
  .string()
  .trim()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), 'Must be an http(s) URL')
  .optional()
const optionalBlocks = z.array(PortableTextBlockSchema).optional()

export const UpdateSpeakerInfoSchema = z.object({
  dinner: z
    .object({
      startsAt: z.string().datetime({ offset: true }).optional(),
      venueName: optionalText,
      address: optionalText,
      mapUrl: optionalHttpUrl,
      rsvpNote: optionalText,
      description: optionalBlocks,
      routes: z
        .array(
          z.object({
            _key: z.string().optional(),
            label: optionalText,
            meetingPoint: optionalText,
            meetingPointMapUrl: optionalHttpUrl,
            departsNote: optionalText,
            departsAt: z.string().datetime({ offset: true }).optional(),
            details: optionalBlocks,
          }),
        )
        .optional(),
    })
    .optional(),
  checkIn: optionalBlocks,
  equipment: optionalBlocks,
  onsiteContact: z
    .object({
      name: optionalText,
      phone: optionalText,
      email: z.string().trim().email().optional(),
    })
    .optional(),
  accommodation: optionalBlocks,
  extra: optionalBlocks,
})

export const UpdateAnnouncementSchema = z.object({
  announcement: z.array(PortableTextBlockSchema).nullable(),
})

/**
 * Branding logos (SE-3) — the four `inlineSvg` slots on the conference document
 * (`logoBright`, `logoDark`, `logomarkBright`, `logomarkDark`). Each stores raw
 * SVG markup as a string (the render path, {@link InlineSvg}, expects a string),
 * so the mutation patches ONE slot at a time. `svg: null` UNSETS the slot; a
 * string is sanitized SERVER-SIDE (`sanitizeSvgFieldOrThrow`) before it is
 * stored — the Zod schema only checks the shape, never trusts the markup.
 */
export const BRANDING_SLOTS = [
  'logoBright',
  'logoDark',
  'logomarkBright',
  'logomarkDark',
] as const

export type BrandingSlot = (typeof BRANDING_SLOTS)[number]

export const UpdateBrandingLogoSchema = z.object({
  slot: z.enum(BRANDING_SLOTS),
  svg: z.string().nullable(),
})

/** Dry-run preview: sanitize markup without persisting anything. */
export const SanitizeSvgPreviewSchema = z.object({
  svg: z.string(),
})

// === SE-5: create-next-edition wizard ====================================

/**
 * A `domains[]` list for a NEW edition. Non-empty; each a bare, lowercase,
 * unique hostname (scheme/path rejected). GLOBAL uniqueness — that no OTHER
 * conference already claims a domain — needs the datastore and is enforced in
 * the router (`createEdition` / `validateNewDomains`), never here.
 */
const NewEditionDomains = z
  .array(z.string())
  .min(1, 'At least one domain is required')
  .max(20, 'Too many domains')
  .transform((list) => list.map(normalizeDomain))
  .superRefine((list, ctx) => {
    const seen = new Set<string>()
    list.forEach((entry, i) => {
      if (entry === '') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Domain cannot be empty',
          path: [i],
        })
        return
      }
      if (!isValidDomainEntry(entry)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Enter a bare hostname (no https://, no path), e.g. example.com',
          path: [i],
        })
      }
      if (seen.has(entry)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate domain "${entry}"`,
          path: [i],
        })
      }
      seen.add(entry)
    })
  })

/** Availability probe for the wizard's Domains step (no writes). */
export const ValidateNewDomainsSchema = z.object({
  domains: z.array(z.string()),
})

const optionalDateString = dateString.nullable().optional()

/** The clone-flag object: one boolean per structural family. */
const CloneFlagsSchema = z.object(
  Object.fromEntries(CLONE_FAMILIES.map((f) => [f, z.boolean()])) as Record<
    (typeof CLONE_FAMILIES)[number],
    z.ZodBoolean
  >,
)

/**
 * `conference.createEdition` input. `title`, both event dates and a non-empty
 * `domains` list are required; the organizer name and the CFP/program dates are
 * optional (blank → the field is simply left unset on the new document). Only
 * STRUCTURE is cloned, gated by `clone`; content is always empty on a new
 * edition (see `buildEditionDocuments`).
 */
export const CreateEditionSchema = z
  .object({
    title: z.string().trim().min(1, 'Title is required'),
    organizer: z.string().trim().min(1).max(200).nullable().optional(),
    startDate: dateString,
    endDate: dateString,
    cfpStartDate: optionalDateString,
    cfpEndDate: optionalDateString,
    cfpNotifyDate: optionalDateString,
    programDate: optionalDateString,
    domains: NewEditionDomains,
    clone: CloneFlagsSchema,
  })
  .refine((d) => d.endDate >= d.startDate, {
    message: 'End date must be on or after the start date',
    path: ['endDate'],
  })
  .refine(
    (d) => !d.cfpStartDate || !d.cfpEndDate || d.cfpEndDate >= d.cfpStartDate,
    {
      message: 'CFP end date must be on or after the CFP start date',
      path: ['cfpEndDate'],
    },
  )

// === Homepage Composition (front-page builder F1/F2) =====================

/**
 * The homepage section list — a full-array replace mirroring the CLOSED registry
 * in `src/lib/homepage/sections.ts`. A STRICT discriminated union on `_type`:
 * unknown block types are rejected at the boundary (the renderer additionally
 * skips unknown types it reads back, for forward compat). Every block carries an
 * optional `_key` (the router re-keys) and a `hidden` visibility flag (F1).
 *
 * An empty array UNSETS the field — the page falls back to the phase-aware
 * default layout. Content still comes from the existing conference sources;
 * blocks carry only their own presentation config.
 */
const sectionKey = z.string().optional()
const sectionHidden = z.boolean().optional()

/**
 * Optional per-section COPY (heading/sub-heading/CTA text). Blank is rejected
 * rather than stored: an absent field is what makes a section fall back to the
 * house default, so an empty string would be a third, meaningless state. The
 * editor omits blanks before it builds the payload (`toPayload` only assigns a
 * trimmed non-empty value), and the router only persists truthy values.
 *
 * Deliberately NOT `.nullable()`: the section types model these as
 * `heading?: string`, so `null` would be a third state nothing downstream
 * handles. Absent is the only way to mean "use the house default" — the same
 * two-state shape as `sectionHidden`.
 */
const sectionCopy = z.string().trim().min(1).optional()

/**
 * A link an ORGANIZER can point a public-page button at: a site-internal path
 * (`/tickets`) or an absolute http(s) URL. Anything else — `javascript:`,
 * `data:`, scheme-relative `//host` — is rejected: these are tenant-entered
 * values rendered into every visitor's page, so the scheme surface must be
 * closed at the write path (same standard as the legal-page authority URL).
 *
 * The predicate itself lives in `@/lib/portabletext/safeHref` so the write path,
 * the render path and the Studio rule cannot drift apart.
 */
const safeLinkHref = z
  .string()
  .trim()
  .min(1, 'Link is required')
  .refine(isSafeLinkHref, { message: UNSAFE_LINK_MESSAGE })

const HeroCtaOverrideSchema = z.object({
  _key: sectionKey,
  label: z.string().trim().min(1, 'Label is required'),
  href: safeLinkHref,
})

/**
 * A tenant-entered date for the countdown target. Accepts a bare `YYYY-MM-DD`
 * (anchored at 12:00 UTC (the house date-anchoring convention) downstream) or any timestamp `Date.parse` understands
 * (e.g. the datetime-local editor value); anything unparseable is rejected so
 * the stored value always resolves.
 */
const countdownTargetString = z
  .string()
  .trim()
  .min(1)
  .refine((v) => !Number.isNaN(Date.parse(v)), {
    message: 'Enter a valid date',
  })
  .nullable()
  .optional()

const HomepageFaqItemSchema = z.object({
  _key: sectionKey,
  question: z.string().trim().min(1, 'Question is required'),
  answer: z.string().trim().min(1, 'Answer is required'),
})

// === homepage Rich Text: the sanitised escape hatch ======================
//
// The WRITE half of the two-sided contract documented in
// `src/lib/homepage/richText.ts`. It rejects loudly on anything an organizer
// could reasonably be told about — an unsafe link scheme, an image that is not
// one of our own assets, an unknown block type, an oversized blob — so a bad
// paste surfaces as an error rather than as content that silently vanishes.
// Editorial noise (an unrecognised style, a stray mark, a missing `_key`) is
// NOT worth an error, so the terminal `.transform` hands the parsed value to
// the same sanitizer the renderer uses and stores only its normalised output.
// Every `z.object` below strips unknown keys, so nothing unmodelled is stored.

const richTextSpanSchema = z.object({
  _type: z.literal('span'),
  _key: z.string().optional(),
  text: z
    .string()
    .max(RICH_TEXT_LIMITS.spanText, 'A single run of text is too long'),
  marks: z.array(z.string()).max(RICH_TEXT_LIMITS.markDefsPerBlock).optional(),
})

/**
 * The ONLY annotation. `href` is gated by the shared safe-scheme predicate —
 * the rich-text one, which also admits `mailto:`, so the message must be the
 * rich-text message and not the stricter CTA wording.
 */
const richTextMarkDefSchema = z.object({
  _type: z.literal('link'),
  _key: z.string().min(1, 'Link annotations need a key'),
  href: z
    .string()
    .trim()
    .min(1, 'Link is required')
    .refine(isSafeRichTextHref, { message: UNSAFE_RICH_TEXT_LINK_MESSAGE }),
})

const richTextProseBlockSchema = z.object({
  _type: z.literal('block'),
  _key: z.string().optional(),
  // Presentation enums are NORMALISED by the sanitizer rather than rejected —
  // an unexpected style renders as a paragraph, which is not a security event.
  style: z.string().optional(),
  listItem: z.string().optional(),
  level: z.number().optional(),
  children: z.array(richTextSpanSchema).max(RICH_TEXT_LIMITS.spansPerBlock),
  markDefs: z
    .array(richTextMarkDefSchema)
    .max(RICH_TEXT_LIMITS.markDefsPerBlock)
    .optional(),
})

const richTextCodeBlockSchema = z.object({
  _type: z.literal('richTextCode'),
  _key: z.string().optional(),
  language: z.string().optional(),
  filename: z.string().max(RICH_TEXT_LIMITS.filename).nullable().optional(),
  code: z
    .string()
    .min(1, 'Code blocks need content')
    .max(RICH_TEXT_LIMITS.code, 'Code block is too long'),
})

const richTextImageBlockSchema = z.object({
  _type: z.literal('richTextImage'),
  _key: z.string().optional(),
  asset: z.object({
    _type: z.literal('reference').optional(),
    // The gate that keeps an arbitrary remote `<img src>` — a tracking and
    // exfiltration beacon pointed at every reader — out of the page.
    _ref: z
      .string()
      .regex(
        SANITY_IMAGE_REF_PATTERN,
        'Images must be uploaded here (SVG and external image URLs are not allowed)',
      ),
  }),
  alt: z.string().max(RICH_TEXT_LIMITS.alt).nullable().optional(),
  caption: z.string().max(RICH_TEXT_LIMITS.caption).nullable().optional(),
})

const richTextTableBlockSchema = z.object({
  _type: z.literal('richTextTable'),
  _key: z.string().optional(),
  caption: z.string().max(RICH_TEXT_LIMITS.caption).nullable().optional(),
  headerRow: z.boolean().optional(),
  rows: z
    .array(
      z.object({
        _key: z.string().optional(),
        cells: z
          .array(z.string().max(RICH_TEXT_LIMITS.tableCell))
          .max(RICH_TEXT_LIMITS.tableColumns, 'Too many columns'),
      }),
    )
    .min(1, 'Tables need at least one row')
    .max(RICH_TEXT_LIMITS.tableRows, 'Too many rows'),
})

const richTextCalloutBlockSchema = z.object({
  _type: z.literal('richTextCallout'),
  _key: z.string().optional(),
  tone: z.string().optional(),
  title: z.string().max(RICH_TEXT_LIMITS.calloutTitle).nullable().optional(),
  body: z
    .string()
    .trim()
    .min(1, 'Callouts need body text')
    .max(RICH_TEXT_LIMITS.calloutBody),
})

/**
 * The closed content vocabulary. `discriminatedUnion` means an unmodelled
 * `_type` — `html`, `embed`, `script`, anything — fails at the boundary instead
 * of being carried through to the document.
 */
export const HomepageRichTextContentSchema = z
  .array(
    z.discriminatedUnion('_type', [
      richTextProseBlockSchema,
      richTextCodeBlockSchema,
      richTextImageBlockSchema,
      richTextTableBlockSchema,
      richTextCalloutBlockSchema,
    ]),
  )
  .min(1, 'Rich text needs at least one block')
  .max(RICH_TEXT_LIMITS.blocks, 'Rich text block has too many items')
  .transform(sanitizeRichTextContent)
  .refine((blocks) => blocks.length > 0, {
    message: 'Rich text needs at least one block with content',
  })

/**
 * The presentation VARIANT, validated per section type against the closed
 * registry in `src/lib/homepage/variants.ts` — a `z.enum` built from that
 * table, never an open `z.string()`, so a variant this deploy has no markup for
 * is refused at the boundary exactly like an unknown `_type`.
 *
 * The write path and the RENDER path deliberately disagree about an unknown
 * variant, and the asymmetry is the point:
 *
 *  - WRITE (here): REJECT. The only writer is our own editor, driven by the
 *    same registry, so an out-of-list value is either a stale/forged client or
 *    a bug; storing it would put a name into a tenant document that nothing can
 *    render and that no later deploy is obliged to honour.
 *  - RENDER (`resolveVariant`): TOLERATE — fall back to the default with a
 *    warn-once. There the value is already in the document (written by a NEWER
 *    deploy mid-rollout), and refusing it would blank a section whose content
 *    is perfectly valid.
 *
 * Absent is the only way to say "the default look": the router never persists a
 * variant equal to the type's default, so untouched compositions serialize to
 * the bytes they serialize today.
 *
 * Written out per union member rather than through a generic helper so each
 * member's inferred type carries ONLY its own variant names — the registry
 * stays closed at the type level too, and a mis-copied list is a typecheck
 * error at every call site that builds a section.
 */
const HomepageSectionSchema = z.discriminatedUnion('_type', [
  z.object({
    _type: z.literal('homepageHero'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageHero).optional(),
    heroHeadline: z.string().trim().min(1).nullable().optional(),
    heroSubheadline: z.string().trim().min(1).nullable().optional(),
    ctaOverrides: z.array(HeroCtaOverrideSchema).optional(),
  }),
  z.object({
    _type: z.literal('homepageSaveTheDate'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageSaveTheDate).optional(),
    heading: z.string().trim().min(1).nullable().optional(),
    description: z.string().trim().min(1).nullable().optional(),
  }),
  z.object({
    _type: z.literal('homepageFeaturedSpeakers'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageFeaturedSpeakers).optional(),
    heading: sectionCopy,
    description: sectionCopy,
  }),
  z.object({
    _type: z.literal('homepageProgramHighlights'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageProgramHighlights).optional(),
  }),
  z.object({
    _type: z.literal('homepageOrganizers'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageOrganizers).optional(),
    heading: sectionCopy,
    description: sectionCopy,
  }),
  z.object({
    _type: z.literal('homepageSponsors'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageSponsors).optional(),
    heading: sectionCopy,
    description: sectionCopy,
    // Absent = the CTA card shows (today's behaviour); only `false` hides it.
    showCta: z.boolean().optional(),
    ctaHeading: sectionCopy,
    ctaDescription: sectionCopy,
  }),
  z.object({
    _type: z.literal('homepageGallery'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageGallery).optional(),
    heading: sectionCopy,
    description: sectionCopy,
  }),
  z.object({
    _type: z.literal('homepageMetrics'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageMetrics).optional(),
    heading: z.string().trim().min(1).nullable().optional(),
  }),
  z.object({
    _type: z.literal('homepageCtaBanner'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageCtaBanner).optional(),
    heading: z.string().trim().min(1, 'Heading is required'),
    body: z.string().trim().min(1).nullable().optional(),
    buttonLabel: z.string().trim().min(1, 'Button label is required'),
    buttonHref: safeLinkHref,
  }),
  z.object({
    _type: z.literal('homepageRichText'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageRichText).optional(),
    heading: z.string().trim().min(1).nullable().optional(),
    content: HomepageRichTextContentSchema,
  }),
  z.object({
    _type: z.literal('homepageFaq'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageFaq).optional(),
    heading: z.string().trim().min(1).nullable().optional(),
    // 'own' (default) renders `items`; 'ticketFaqs' renders conference.ticketFaqs.
    source: z.enum(['own', 'ticketFaqs']).optional(),
    items: z.array(HomepageFaqItemSchema).optional(),
  }),
  z.object({
    _type: z.literal('homepageCountdown'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageCountdown).optional(),
    heading: z.string().trim().min(1).nullable().optional(),
    targetOverride: countdownTargetString,
    liveMessage: z.string().trim().min(1).nullable().optional(),
  }),
  z.object({
    _type: z.literal('homepageVenue'),
    _key: sectionKey,
    hidden: sectionHidden,
    variant: z.enum(SECTION_VARIANTS.homepageVenue).optional(),
    heading: z.string().trim().min(1).nullable().optional(),
    description: z.string().trim().min(1).nullable().optional(),
  }),
])

// === Event status (homepage lifecycle override) ===
// The ONLY non-derivable homepage states. `lifecycleStatus: null` clears the
// override and returns the page to date-derived behaviour. The copy fields are
// nullable-when-blank so an organizer can wipe a stale statement without
// leaving an empty string behind (see the null-means-unset rule above).
export const UpdateLifecycleStatusSchema = z.object({
  lifecycleStatus: z
    .enum(
      LIFECYCLE_STATUS_VALUES as unknown as [
        LifecycleStatus,
        ...LifecycleStatus[],
      ],
    )
    .nullable(),
  lifecycleHeadline: z.string().trim().nullable().optional(),
  lifecycleMessage: z.string().trim().nullable().optional(),
  lifecycleLinkLabel: z.string().trim().nullable().optional(),
  lifecycleLinkHref: safeLinkHref.nullable().optional(),
})

export const UpdateHomepageSectionsSchema = z.object({
  homepageSections: z.array(HomepageSectionSchema),
})
