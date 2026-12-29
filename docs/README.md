# Cloud Native Days Norway Docs

This is a documentation for how to use the Cloud Native Days Norway conference website. It provides information about the event, speakers, and sessions.

## Technical Overview

This project is built using a modern web stack:

- **Framework:** [Next.js](https://nextjs.org/) (utilizing the App Router, Server Components, and Server Actions)
- **Language:** [TypeScript](https://www.typescriptlang.org/)
- **Styling:** [Tailwind CSS](https://tailwindcss.com/)
- **Content Management:** [Sanity.io](https://www.sanity.io/)
- **Authentication:** [Auth.js](https://authjs.dev/) (with LinkedIn and GitHub providers)
- **Deployment:** [Vercel](https://vercel.com/)
- **Email Notifications:** [Resend](https://resend.com/)

It's designed as a **multi-tenant** application. This means the same codebase can serve different conferences or events, each potentially hosted on its own subdomain (e.g., `2025.cloudnativedays.no`, `2026.cloudnativedays.no`).

All conference-specific content (details, schedule, sponsors, etc.) is stored in Sanity.io. The website automatically fetches the correct content based on the domain name it's accessed from. This logic is encapsulated within the `getConferenceForCurrentDomain` function found in `@/lib/conference/sanity.ts`.

```typescript
import { getConferenceForCurrentDomain } from '@/lib/conference/sanity'

// Example usage in a Server Component or Route Handler
const { conference, error } = await getConferenceForCurrentDomain()
```

By default `getConferenceForCurrentDomain` will only return the conference details without any subdocuments (like speakers, schedules, etc.). This is configurable with configuration properties.

```typescript
const { conference, error } = await getConferenceForCurrentDomain({
  organizers: true, // Include organizers
  schedule: true, // Include schedule
  sponsors: true, // Include sponsors
  sponsorTiers: true, // Include sponsor tiers
})
```

This setup allows for easy management and deployment of new conference sites without requiring code changes for each event.

## Authentication

Authentication is handled using [Auth.js](https://authjs.dev/) (formerly NextAuth.js), providing a robust and secure way for users, particularly speakers submitting to the Call for Papers (CFP), to sign in.

**Configuration (`src/lib/auth.ts`):**

- **Providers:** GitHub and LinkedIn OAuth are configured as sign-in options.
- **Session Strategy:** JSON Web Tokens (JWT) are used to manage sessions.
- **Callbacks:**
  - `jwt` callback: This is triggered upon sign-in or session validation.
    - On successful sign-in (`trigger === 'signIn'`), it calls the `getOrCreateSpeaker` function (from `src/lib/speaker/sanity.ts`).
    - `getOrCreateSpeaker` checks if a `speaker` document exists in Sanity matching the authenticated user's email. If not, it creates a new `speaker` document using the user's name, email, and profile picture from the provider.
    - The Sanity `speaker._id` and their `is_organizer` status are added to the JWT token, linking the authenticated session to a specific speaker profile in the CMS.
    - Provider account details are also stored in the token.
  - `session` callback: This exposes necessary user details (sub, name, email, picture), the linked `speaker` information (`_id`, `is_organizer`), and provider `account` details to the client-side session object.
  - `redirect` callback: Ensures users are redirected back to the appropriate page after sign-in.

**Route Protection (`src/middleware.ts`):**

- Middleware is configured to protect specific routes, currently `/cfp/**`.
- If a user tries to access these routes without being authenticated, they are automatically redirected to the sign-in page (`/api/auth/signin`).
- The original intended URL is passed as a `callbackUrl` query parameter, so the user is redirected back after successful authentication.

### Test Authentication System

For development and testing purposes, the application includes a secure test authentication system that allows bypassing normal authentication flows.

**Security Model:**

The test authentication system is designed with multiple security layers to prevent misuse:

1. **Environment Restriction**: Test mode only activates in development environments (`NODE_ENV === 'development'`)
2. **Explicit Configuration**: Requires the `NEXT_PUBLIC_ENABLE_TEST_MODE=true` environment variable
3. **URL Parameter**: Uses `?test=true` query parameter for specific invitation/response flows
4. **Production Protection**: Automatically disabled in production builds

**Purpose and Usage:**

The `?test=true` query parameter serves several critical development purposes:

- **Co-speaker Invitation Testing**: Allows testing invitation flows without requiring multiple real accounts
- **Email Flow Validation**: Enables testing email templates and invitation responses without sending actual emails
- **Authentication Bypass**: Provides a controlled way to test protected routes during development
- **Integration Testing**: Facilitates automated testing of authentication-dependent features

**Mock Authentication Data:**

When test mode is active, the system uses consistent mock authentication data:

```typescript
{
  user: {
    id: 'test-user-id',
    email: 'test@cloudnativedays.no',
    name: 'Test Speaker',
    picture: '/images/default-avatar.png'
  },
  speaker: {
    _id: 'test-speaker-id',
    name: 'Test Speaker',
    email: 'test@cloudnativedays.no'
  }
}
```

**Security Guarantees:**

1. **Development Only**: The system checks `process.env.NODE_ENV === 'development'` before any test mode activation
2. **Double Verification**: Both environment variable AND URL parameter must be present
3. **Visual Indication**: A prominent yellow banner appears when test mode is active
4. **Audit Trail**: All test mode actions are logged with `[TEST MODE]` prefixes
5. **Production Compile-time Safety**: Test mode code is excluded from production builds

**Implementation Details:**

The centralized test authentication system is implemented in `src/lib/environment/config.ts` through the `AppEnvironment` class:

- `isTestModeFromUrl()`: Validates both environment and URL parameter
- `createMockAuthContext()`: Generates consistent mock authentication data
- `createMockAuthFromRequest()`: Applies mock authentication to API requests

**Safe Usage Guidelines:**

- **Development Only**: Never enable in production environments
- **Local Testing**: Use for testing invitation flows locally
- **CI/CD**: Can be used in development/staging environments for automated testing
- **Documentation**: Always document test scenarios that require test mode

This approach ensures that test authentication is both powerful for development and completely secure in production environments.

**Key Files:**

- `src/lib/auth.ts`: Core Auth.js configuration, providers, and callbacks.
- `src/lib/environment/config.ts`: Centralized test mode configuration and security controls
- `src/middleware.ts`: Route protection logic.
- `src/lib/speaker/sanity.ts`: Contains the `getOrCreateSpeaker` function for linking auth users to Sanity speaker profiles.
- `src/types/next-auth.d.ts`: Custom type definitions for the session object.

This setup ensures that users interacting with protected areas like the CFP are properly authenticated and linked to a corresponding speaker profile in the Sanity backend, while providing secure testing capabilities for development workflows.

## Sanity Schema Structure

The content for the website is managed in Sanity.io. The core schema types are defined in the `sanity/schemaTypes/` directory:

- **`conference.ts`**: Defines the main conference object, including details like title, dates, venue, organizers, associated domains, sponsors, schedules, and feature flags.
- **`speaker.ts`**: Represents a speaker or organizer, containing their name, bio, photo, social links, etc.
- **`schedule.ts`**: Defines the structure for a conference day's schedule, containing multiple tracks.
- **`talk.ts`**: Represents a talk or session within the schedule, linked to a speaker and containing details like title, abstract, and duration.
- **`sponsor.ts`**: Defines a sponsor entity with name, website, and logo.
- **`sponsorTier.ts`**: Represents different sponsorship levels (e.g., Gold, Silver) that can be associated with sponsors within a specific conference.

### Deploying Schema Changes

Any modifications made to the schema files within the `sanity/schemaTypes/` directory need to be deployed to Sanity.io to take effect. This updates both the Sanity Studio interface and the underlying content structure.

To deploy schema changes, run the following command from the project root:

```bash
pnpm sanity deploy
```

This command will build the Sanity Studio with the updated schema and deploy it to your configured Sanity project.

## Conference Structure

The `conference` document acts as the central hub for all information related to a specific event. It holds key configuration details like the event's title, dates, location (venue, city, country), contact information, and the domain names associated with it.

Crucially, it establishes relationships with other core data types:

- **Organizers:** Links to `speaker` documents to list the event organizers.
- **Sponsors:** Contains an array of objects, each linking a `sponsor` document to a specific `sponsorTier` for that conference, defining the sponsorship levels and participants.
- **Schedules:** References one or more `schedule` documents, which in turn contain the detailed program (tracks and talks) for the event.

This structure allows for a comprehensive representation of a conference and its related entities within Sanity.

### Sponsors Management

Sponsors are managed through two main schema types:

1. **`sponsor.ts`**: This defines a global sponsor entity, containing their name, website URL, and logo (as an inline SVG).
2. **`sponsorTier.ts`**: This defines the different sponsorship levels (e.g., Pod, Service, Ingress). Each tier has a title and is linked back to a specific `conference`.

To link sponsors to a specific event, the `conference` document has a `sponsors` field. This field is an array where each item is an object containing two references:

- A reference to a `sponsor` document.
- A reference to a `sponsorTier` document that belongs to the _same_ conference.

This structure allows:

- Reusing sponsor information across multiple conferences.
- Defining conference-specific sponsorship tiers.
- Clearly associating specific sponsors with their respective tiers for each conference.

### Schedule Management

Conference schedules are managed using the `schedule.ts` schema type. Each `schedule` document represents the schedule for a single day of the conference.

Key components:

1. **`schedule.ts`**:
   - Defines a specific `date` for the schedule.
   - Contains an array field named `tracks`. Each item in this array represents a parallel track running on that day.
2. **Track Object (within `schedule.ts`)**:
   - Each track has a `trackTitle` and an optional `trackDescription`.
   - Contains an array field named `talks`. Each item represents a time slot within that track.
3. **Scheduled Talk Object (within Track Object)**:
   - This object defines a specific time slot.
   - It includes `startTime` and `endTime` (in HH:mm format).
   - It can either reference a `talk` document (linking to a specific submitted and accepted talk) or have a `placeholder` string (e.g., "Lunch Break", "Keynote TBD").

To associate a schedule with an event, the `conference` document has a `schedules` field. This is an array that references one or more `schedule` documents. This allows for multi-day conferences by linking multiple `schedule` documents to a single `conference`.

The frontend component (`src/components/Schedule.tsx`) fetches the relevant schedule data for the current conference and renders it, adapting the layout for different screen sizes.

## Additional Documentation

- **[Messaging System Architecture](./MESSAGING_SYSTEM.md)** - Speaker↔organizer conversations: data model, deterministic ids, channel/link contracts, lifecycle, and security
- **[Messaging UX Flows & Decision Log](./MESSAGING_UX.md)** - Messaging surfaces, user flows, the archive/mute precedence table, and the maintainer decision log
- **[Speaker Reminders](./SPEAKER_REMINDERS.md)** - The scheduled speaker-prep reminder engine: registry, dedup markers, the daily cron, the day-of agenda, schedule-change alerts, and retention
- **[Conference Settings Editing](./CONFERENCE_SETTINGS_EDITING.md)** - Editing a conference in the app (Studio-elimination): field-scoped patches, the fieldset editor, editor islands, guards, and the create-next-edition wizard
- **[PWA System](./PWA_SYSTEM.md)** - The installable app: manifest, the role-aware `/launch`, the service worker + CACHE_VERSION stamping, the app badge, notification click-to-read, and the notifications page
- **[Organization Tier (Multi-Tenant Foundation)](./ORGANIZATION_TIER.md)** - The `organization` tenant model: global-person speaker membership, denormalized tenant keys for reference-blind document security, creation-path stamping, the additive backfill, and what waves 2/3 build on it (CaaS T1-1)
- **[Tenant-Scoped Query Invariant](./TENANT_SCOPING.md)** - The rule that every tenant read is scoped to one organization/conference: the `scopedFetch` builder + `CONFERENCE_FILTER`/`ORG_FILTER` predicates, the `tenancy/no-unscoped-groq` lint rule and its two-marker annotation vocabulary (`// groq-global:` for reviewed cross-tenant reads, `// groq-global-scoped:` for reads the rule cannot see the scope of), org-aware speaker identity resolution, and the incremental migration playbook (CaaS #615, #616)
- **[Integration Adapters](./INTEGRATION_ADAPTERS.md)** - The house pattern for third-party integrations behind a provider interface: the `TicketingProvider` and `ContractSigningProvider` contracts, the credential-injection rule (providers never read `process.env`), the request-boundary resolver, and the Checkin-shaped types a second ticketing provider must generalize
- **[The Control Model](./CONTROL_MODEL.md)** - How this app, `RunKonf/kontroll` (my.konf.app) and one shared Sanity dataset relate: the write partition and kontroll's `PortalWriter` choke point, the two bearer-authenticated machine endpoints and why their rate limits are asymmetric, cache coherence across two writers, tenant-scoping enforcement and its known limits, the append-only schema lock, and the failure modes — including the ones not yet designed for
- **[Machine Provisioning API](./PROVISIONING_API.md)** - `POST /api/provisioning/organizations`, the bearer-authenticated tenant-creation endpoint RunKonf/kontroll calls: the request/response contract, the fail-closed shared-secret auth model, the two durable rate limits, and the transaction-level idempotency receipt
- **[Edition Go-Live Runbook](./EDITION_GO_LIVE_RUNBOOK.md)** - Taking a draft edition live in Kontroll: checks before and after, what each message means, taking an edition down, the fallback for a CFP on a draft, and the rehearsal checklist (#2308)
- **[Customer Onboarding Checklist](./ONBOARDING_CHECKLIST.md)** - The operator runbook from invite to live conference: the platform prerequisites (`PROVISIONING_API_TOKEN`, `PLATFORM_DOMAIN_SUFFIX`, the mail identity), the kontroll invite → redemption → `/setup` path, what the provisioning transaction does automatically, the manual Vercel domain attach that has no code, per-step verification and remedies, and the steps whose outcome is not observable at all (RunKonf/platform#42)
- **[Per-Organization Secrets](./TENANT_SECRETS.md)** - The per-org secret resolution layer + storage interface: the typed credential families, the `TenantSecretsStore` interface with its env-default and `TENANT_SECRETS_JSON` per-org stores, the per-org→env→null fallback chain, the wired consumers (ticketing/email/slack), and what #617's later management-UI wave adds
- **[Web Analytics (PostHog)](./ANALYTICS.md)** - Per-organization PostHog: the token gate, the proxied client init and hybrid consent bar, the CTA event catalogue and the PostHog Actions to create, and what /privacy declares
- **[Marketing Plan — slice 1 specification](./MARKETING_PLAN_SPEC.md)** - The implementation-ready spec for the Marketing Plan admin feature (PostHog measurement edition): Campaigns and Tasks seeded from the Plan Template, Bluesky (integrated) and LinkedIn (manual) publishing, the non-publishing Task Kinds, Outcomes and daily Snapshots, the per-edition Marketing Report, and the dashboard widget. Vocabulary lives in the marketing section of the repository-root [`CONTEXT.md`](../CONTEXT.md)
