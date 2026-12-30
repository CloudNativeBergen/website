# Email System Technical Documentation

## Overview

The Cloud Native Days Norway website features a comprehensive email system built on Resend that handles various types of email communications including proposal notifications, speaker emails, and audience management. The system is designed for production use with rate limiting, retry logic, comprehensive error handling, and a modern Gmail-style composition interface.

## Architecture

```text
┌─────────────────────────────────────────────────────────────────┐
│                      Email System Architecture                  │
├─────────────────────────────────────────────────────────────────┤
│  CLI (cnctl)                                                     │
│  └── cnctl admin sponsors email (Markdown → API → Resend)       │
├─────────────────────────────────────────────────────────────────┤
│  Frontend Components                                             │
│  ├── EmailModal (shared Gmail-style composition modal)           │
│  ├── SpeakerEmailModal (speaker-specific email wrapper)          │
│  └── AdminActionBar (email integration)                          │
├─────────────────────────────────────────────────────────────────┤
│  API Routes / tRPC                                               │
│  ├── sponsor.crm.sendCommunication (the ONE sponsor send, #1261) │
│  ├── sponsor.crm.sendEmailBySfc (DEPRECATED cnctl shim → above)  │
│  ├── sponsor.emailTemplates.listForSponsor (CLI: template list) │
│  ├── /admin/api/speakers/email/multi (multi-speaker emails)      │
│  ├── /admin/api/speakers/email/broadcast (audience emails)       │
│  └── /admin/api/speakers/email/audience/sync (audience sync)     │
├─────────────────────────────────────────────────────────────────┤
│  Core Libraries                                                   │
│  ├── /lib/email/config.ts (shared configuration & utilities)     │
│  ├── /lib/email/markdown.ts (PortableText ↔ Markdown conversion)│
│  ├── /lib/email/audience.ts (audience management)                │
│  └── /lib/proposal/notification.ts (proposal notifications)      │
├─────────────────────────────────────────────────────────────────┤
│  Email Templates                                                  │
│  ├── BaseEmailTemplate (shared foundation)                       │
│  ├── SpeakerEmailTemplate (speaker communications)               │
│  ├── BroadcastTemplate (audience communications)                 │
│  └── EmailComponents (reusable UI elements)                      │
├─────────────────────────────────────────────────────────────────┤
│  External Services                                                │
│  └── Resend API (email delivery service)                         │
└─────────────────────────────────────────────────────────────────┘
```

## Core Features

### Gmail-Style Email Composition

The email system features a modern, intuitive composition interface that mirrors familiar email clients:

- **Professional Layout**: Gmail-style header fields (To/From/Subject) with clean visual separation
- **Responsive Design**: Optimized for desktop and mobile with adaptive button text and layouts
- **Live Preview**: Toggle between composition and preview modes to see exactly how emails will appear
- **Customizable Content**: Full control over greetings, subject lines, and message content
- **Rich Context**: Automatic inclusion of proposal and conference information

### Multi-Speaker Support

The system handles both individual and group communications:

- **Single Recipients**: Direct emails to individual speakers with personalized greetings
- **Multiple Recipients**: Send to multiple speakers simultaneously with proper recipient display
- **Smart Grouping**: Intelligent greeting generation for multiple recipients ("Dear Alex and Sarah" vs "Dear Alex, Sarah, and Mike")
- **Context Preservation**: Maintains proposal and conference context across all communication types

### Template System

Flexible template architecture supporting various email types:

- **Base Template**: Shared foundation ensuring consistent branding and layout
- **Specialized Templates**: Purpose-built templates for different communication scenarios
- **Email Client Compatibility**: Table-based layouts with inline styles for maximum compatibility
- **Responsive Design**: Templates adapt to different screen sizes and email clients
- **Accessibility**: Proper semantic markup and alt text for screen readers

## Core Components

### Configuration Management (`/lib/email/config.ts`)

Centralized configuration system with production-ready features:

```typescript
// Shared Resend instance
export const resend = new Resend(EMAIL_CONFIG.RESEND_API_KEY)

// Configuration constants
export const EMAIL_CONFIG = {
  RESEND_API_KEY: process.env.RESEND_API_KEY || 'test_key',
  RATE_LIMIT_DELAY: 500, // 500ms delay = 2 requests per second max
  MAX_RETRIES: 3,
}

// Utility functions
export function retryWithBackoff<T>(apiCall: () => Promise<T>): Promise<T>
export function isRateLimitError(error: unknown): boolean
export function delay(ms: number): Promise<void>
```

### Email Templates

All email templates extend the `BaseEmailTemplate` for consistency:

```tsx
// Example template structure
export function CustomEmailTemplate({
  speakerName,
  eventName,
  customContent,
  ...props
}: CustomEmailTemplateProps) {
  return (
    <BaseEmailTemplate
      speakerName={speakerName}
      eventName={eventName}
      {...props}
    >
      {customContent}
    </BaseEmailTemplate>
  )
}
```

## Email Types and Use Cases

### 1. Speaker Communications

**Purpose**: Direct communications from organizers to speakers about proposals, logistics, and conference details

**Key Features**:

- Gmail-style composition interface with live preview
- Customizable greetings that adapt to single or multiple recipients
- Automatic proposal and conference context inclusion
- Responsive email templates optimized for all devices
- Real-time validation and error handling

**Implementation**: Multi-speaker email API with comprehensive validation

```typescript
// Send email to one or more speakers
const response = await fetch('/admin/api/speakers/email/multi', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    proposalId: 'proposal_id',
    speakerIds: ['speaker1_id', 'speaker2_id'],
    subject: 'Conference Update',
    message: 'Dear speakers,\n\nWe have important updates...',
  }),
})
```

**Supported Scenarios**:

- Individual speaker communications
- Co-speaker group messages
- Proposal-specific discussions
- Conference logistics and updates
- Travel and accommodation information

### 2. Proposal Notifications

**Purpose**: Automated notifications for proposal lifecycle events

**Supported Actions**:

- Proposal acceptance notifications
- Proposal rejection communications
- Deadline reminders and follow-ups
- Status update notifications

**Templates**: Specialized templates for each notification type with consistent branding

### 3. Audience Management

**Purpose**: Maintain organized communication lists for conference-wide announcements

**Implementation**: `/lib/email/audience.ts`

```typescript
import {
  getOrCreateConferenceAudience,
  addSpeakerToAudience,
  syncConferenceAudience,
} from '@/lib/email/audience'

// Create/get conference audience
const { audienceId } = await getOrCreateConferenceAudience(conference)

// Add individual speaker
await addSpeakerToAudience(audienceId, speaker)

// Sync all eligible speakers
await syncConferenceAudience(conference, eligibleSpeakers)
```

**Features**:

- Automatic audience creation per conference
- Speaker synchronization based on proposal status
- When a talk stops being confirmed or is deleted its speakers are removed, and
  so is a speaker taken off a confirmed talk, except those with another
  confirmed talk at the conference. If that lookup fails nobody is
  removed, and the sync before the next speaker broadcast corrects the list
- A speaker who has unsubscribed stays in that conference's audience, marked as
  unsubscribed, also when they have no talk left there. Only an
  erasure, or deleting the speaker, takes the contact out
  ([runbook](./SPEAKER_ERASURE_RUNBOOK.md)). Every other removal of a speaker
  reads the contact again first and stops if they have unsubscribed or if the
  read fails. Adding or syncing an address that is already there never changes
  its status
- An opt-out follows a speaker to a new address. When an address is added that is
  not in the audience yet, and that audience has an unsubscribed contact at
  another address on the speaker's profile, the new address is added as
  unsubscribed. The addresses that count are the display address and the
  sign-in addresses (`knownEmails`), also when another speaker profile has the
  same address. An address an organizer linked from a ticket does not count.
  Somebody who subscribes again at the new address stays subscribed for as long
  as that contact is in the audience
  - Resend keeps the unsubscribed status for the whole account. A carried opt-out
    therefore also applies to other conferences on that Resend account, just as
    an unsubscribe click does today
  - If the list or the profile cannot be read, the speaker is not added. The
    failure is logged, the rest of the sync goes on, and the sync reports an
    error, which stops the broadcast
  - An old display address that was never used to sign in is not kept on the
    profile, so an opt-out there cannot be followed
- Rate-limited operations for large audiences
- Duplicate handling and cleanup

## Production Features

### Rate Limiting and Retry Logic

All email operations include production-ready safeguards:

```typescript
// Automatic retry with exponential backoff
const emailResult = await retryWithBackoff(async () => {
  return await resend.emails.send({
    from: `${conference.organizer} <${conference.cfpEmail}>`,
    to: [recipient],
    subject: subject,
    react: template,
  })
})
```

**Benefits**:

- Handles temporary service outages
- Respects API rate limits (2 requests/second)
- Exponential backoff prevents overwhelming the service
- Graceful failure handling

### Error Handling

Standardized error handling across all email functions:

```typescript
// Consistent error response structure
export interface EmailError {
  error: string
  status: number
}

export type EmailResult<T = EmailResponse> = {
  data?: T
  error?: EmailError
}

// Usage
const result = await sendMultiSpeakerEmail(params)
if (result.error) {
  // Handle error based on status code
  switch (result.error.status) {
    case 404: // Not found
    case 400: // Validation error
    case 500: // Server error
  }
}
```

### Environment Configuration

```bash
# The platform Resend account.
RESEND_API_KEY=re_your_api_key_here          # test_key in development

# The PLATFORM SENDER. Its address MUST be on a domain verified in the Resend
# account above — it is what every tenant whose own domain is unverified sends
# from. Unset ⇒ such a tenant's mail is REJECTED by Resend (see below).
EMAIL_FALLBACK_FROM="Konf <noreply@example.com>"

# Every domain verified on the platform Resend account, comma-separated. A
# conference whose From lands on one of these sends as ITSELF. The
# EMAIL_FALLBACK_FROM domain is always included implicitly.
EMAIL_SENDING_DOMAINS=example.com,another-verified.dev
```

### The sender policy (`/lib/email/sender-policy.ts`)

Two different questions, deliberately answered in two different places:

| Question                          | Answered by                                        |
| --------------------------------- | -------------------------------------------------- |
| Who should this mail be FROM?     | `resolveConferenceFrom` — the tenant's identity    |
| What may Resend actually send as? | `applySenderPolicy` — the platform's verified list |

A conference's own `contactEmail` / `<localPart>@<its domain>` is an **identity**,
not an envelope. On the shared email tier every send goes through the platform's
Resend account, and Resend rejects a `From:` on a domain that is not verified for
**that** account — so a newly provisioned tenant's mail is refused outright
(RunKonf/platform#20).

The policy therefore splits the two apart:

```
From:     KCD Bergen <noreply@[platform sending domain]>
Reply-To: hello@kcd.dev
```

The recipient still sees the conference; replies still reach the organizers; the
message is one the platform account is allowed to send. A tenant whose domain is
listed in `EMAIL_SENDING_DOMAINS` is left completely alone and sends as itself.

**When `EMAIL_FALLBACK_FROM` is unset** there is nothing deliverable to rewrite
to, so the message is passed through unchanged and the misconfiguration is
logged (`console.error`, once per From-domain) and raised as an **error** on
`/admin/settings` → Email → _Effective senders_.

#### A conference has THREE senders, not one

`contactEmail`, `cfpEmail` and `sponsorEmail` can sit on different domains, and
each carries its own flows (`CONFERENCE_SENDER_FIELDS` in `lib/email/from.ts`,
derived from the send sites — several build the header inline rather than
calling `resolveConferenceFrom`):

| Field          | Sends                                                                                                |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| `contactEmail` | sign-in links, badges, invitation letters, workshops, volunteers, broadcasts, proposal notifications |
| `cfpEmail`     | speaker mail, speaker/sponsor messaging, gallery, co-speaker invites                                 |
| `sponsorEmail` | sponsor CRM + registration, contract signing and reminders                                           |

Anything judging deliverability must judge **all three** — the _Effective
senders_ check and the _Send test email_ probe both do, and both name which
sender they are talking about. A diagnostic that looked at one of them could
report health while CFP mail was being rejected, which is worse than no
diagnostic: it is read precisely when something is already wrong.

#### Letting a tenant send as itself

1. **On the platform account** — verify the tenant's sending domain in Resend
   (DKIM + SPF), then add it to `EMAIL_SENDING_DOMAINS`. `platformSendingDomains()`
   is the single seam: swapping its body for a cached `resend.domains.list()`
   lookup makes this self-service without moving a call site. That step also
   needs per-tenant DNS instructions in the admin UI, a verification poller, and
   cache invalidation — a live API call must never sit in a send path.
2. **On the tenant's own Resend account** — per-org credentials in
   `TENANT_SECRETS_JSON` (`resolveEmailSender`). The policy does not apply to
   that client at all. Gating it on the `dedicated-email` **Pro** entitlement
   rather than on the presence of a secret is RunKonf/platform#26.

#### Header injection

`From:` headers are built from **tenant-editable** conference fields, and about
half the send sites interpolate them raw
(`` `${conference.organizer} <${conference.cfpEmail}>` ``). An organizer storing
`hello@kcd.dev\r\nBcc: attacker@evil.example` would otherwise turn one header
into two — the attacker is an authenticated organizer on a multi-tenant
platform, so "organizers are trusted" is not the defence it sounds like.

`sanitizeHeaderText` is the ONE rule, applied to the name **and the address** in
`parseAddress`, so every consumer of `.address` is safe by construction rather
than each one having to remember. It **truncates at the first CR/LF** rather
than deleting them: deletion splices the payload onto the value, and for an
address that hands the attacker the resulting domain
(`a@evil.example\r\nb@verified.test` would collapse to one address whose domain
reads as verified).

`applySenderPolicy` returns a header **rebuilt from the parsed parts** in every
branch — including the two where the sender is otherwise unchanged — so a raw
header from a call site is never echoed onto the wire.

But the policy is not the boundary. A **dedicated** client (a tenant's own
Resend account) skips the policy by design, so sanitisation that lived only
inside it did not run for exactly the tenants who pay for their own account —
same fields, same raw-interpolating send sites. The guarantee therefore sits at
the **client**: `instrumentResendClient` sanitises `from`/`replyTo` on every
send, on every client, whichever policy branch ran. Every `from`-bearing Resend
method is wrapped — `emails.send`/`create`, `batch.send`/`create`,
`broadcasts.create`/`update` — including the ones this codebase does not call
yet, so adopting one later cannot reopen the hole.

### The send choke point (`/lib/email/instrument.ts`)

Every client from `getResendClient` is instrumented, so the policy and the
failure logging sit on the **client**, not on the ~20 individual
`resend.emails.send(...)` call sites — several of which build their `From:`
inline and handle errors in their own way. A call site may still ignore a failed
send; it can no longer make it invisible.

## API Endpoints

### Sponsor Email (`sponsor.crm.sendCommunication`)

**Endpoint**: `POST /api/trpc/sponsor.crm.sendCommunication` (tRPC mutation)

**Purpose**: The one way an email reaches a sponsor from the CRM (#1261, spec #1260). Recipients are **contact keys** on the sponsor — the server resolves them to addresses from `sponsorForConference.contactPersons` and refuses a key that is not on the sponsor or has no email, before anything is rendered or sent. The client never supplies an address or a conference id.

**Authentication**: Requires organizer (admin) access; the sponsor must belong to the current conference (guarded before it is read).

**Input**:

```json
{
  "sponsorForConferenceId": "string",
  "kind": "information",
  "recipientKeys": ["contact _key", "..."],
  "subject": "string",
  "message": "string (PortableText JSON)",
  "template": { "id": "sponsorEmailTemplate _id" }
}
```

`template.id` must resolve through the org-scoped template reader (a foreign, deleted or wrong-kind template is refused before anything is sent). Whether the template was **edited** is computed on the server by re-merging the template with the same variables and comparing to what is sent; a client-supplied `edited` flag is accepted for wire compatibility and ignored.

**Deprecated shim for `cnctl`:** `POST /api/trpc/sponsor.crm.sendEmailBySfc` with `{ sponsorForConferenceId, subject, body (Markdown) }` converts the Markdown to PortableText and calls the same primitive for every contact with an email (kind `information`). It exists only until `cnctl admin sponsors email` calls `sendCommunication` itself.

`kind` is one of `information`, `contract`, `registration`, `discount` and `workshop-early-access`. Each kind but `information` carries a block the server builds and appends after the organizer's message, so an edited message cannot lose what the email is for: the signing link, the sponsor's portal link, the discount codes, or the workshop early-access link.

**`workshop-early-access`** (#1347, `docs/WORKSHOP_SPONSOR_EARLY_ACCESS_SPEC.md` §8) sends the sponsor's early-access link, creating it when the sponsor has none and otherwise reusing the stored one. The block names the sponsor start time and the official opening in the conference's time zone. The send is refused, before anything is created or sent, when the conference has no early-access window, when the official opening has passed, when the workshop portal has no working host, from localhost, and for a sponsor without a won deal. `sponsor.crm.earlyAccess.getSendReadiness` answers the same decision without writing anything; the Send modal asks it and shows the answer. Both read the conference's registration times without a cache (the read `/admin/workshops` makes), so an email never names times an organizer has just replaced: one live conference read per send and per opening of the modal. A message with no blocks (`"[]"`) is accepted for this kind only.

The server renders the branded email ONCE to an HTML string, sends that string via the tenant's Resend sender, and writes a `sponsorActivity` audit record carrying the recipients as sent, the subject and body as sent, template provenance, the provider message id and `deliveryStatus`. A provider failure is recorded too (`deliveryStatus: "failed"`, `error`) and surfaces as `INTERNAL_SERVER_ERROR`; the record write itself can never fail or roll back the send. An `information` send also stamps first outreach and moves a `prospect` to `contacted`.

**Response**:

```json
{
  "success": true,
  "activityId": "string | undefined",
  "providerMessageId": "string | undefined",
  "recipientCount": 2
}
```

A kind may add fields. `workshop-early-access` adds `earlyAccessCopiesBehind` (a number) when the link was stored and an unpublished copy of the sponsor in Sanity Studio did not get it: publishing that copy would remove the link.

Read the records back with `sponsor.crm.activities.get` (one record in full, conference-scoped) and `sponsor.crm.activities.listCommunications` (sends only, by kind, paged).

### Sponsor Email Templates for CLI

**Endpoint**: `GET /api/trpc/sponsor.emailTemplates.listForSponsor` (tRPC query)

**Purpose**: Return email templates pre-sorted by relevance for a specific sponsor, with template bodies converted to Markdown and a pre-built variable map. Used by the CLI to populate the template picker.

**Input**:

```json
{
  "sponsorForConferenceId": "string"
}
```

**Response**:

```json
{
  "templates": [
    {
      "_id": "string",
      "title": "Cold Outreach (English)",
      "slug": { "current": "cold-outreach-en" },
      "category": "cold-outreach",
      "language": "en",
      "subject": "Partnership with {{{CONFERENCE_TITLE}}}",
      "bodyMarkdown": "Dear {{{CONTACT_NAMES}}}, ...",
      "isDefault": true
    }
  ],
  "variables": {
    "SPONSOR_NAME": "Acme Corp",
    "CONTACT_NAMES": "Jane Doe",
    "CONFERENCE_TITLE": "Cloud Native Days 2026",
    "SENDER_NAME": "Hans"
  },
  "recipients": [{ "name": "Jane Doe", "email": "jane@acme.com" }],
  "sponsorName": "Acme Corp",
  "suggestedCategory": "cold-outreach",
  "suggestedLanguage": "en"
}
```

Templates are scored and sorted by: category match (+4), language match (+2), default flag (+1). The variable map is built from the sponsor, conference, and current user context using `buildTemplateVariables()`.

### Markdown ↔ PortableText Conversion

The email system includes a bidirectional conversion layer (`/lib/email/markdown.ts`) between PortableText (used internally and by the web UI) and Markdown (used by the CLI):

- `portableTextBodyToMarkdown()` — converts PT blocks to Markdown for CLI display
- `markdownToPortableTextBody()` — converts Markdown back to PT for the email rendering pipeline

This supports the email-safe subset: paragraphs, headings, bold, italic, links, ordered/unordered lists, and blockquotes.

### Multi-Speaker Email

**Endpoint**: `POST /admin/api/speakers/email/multi`

**Authentication**: Requires organizer access

**Request Body**:

```json
{
  "proposalId": "string",
  "speakerIds": ["string"],
  "subject": "string",
  "message": "string"
}
```

**Response**:

```json
{
  "message": "Email sent successfully",
  "emailId": "resend_email_id",
  "recipients": ["speaker1@example.com", "speaker2@example.com"],
  "proposalTitle": "Speaker's Proposal Title"
}
```

**Error Responses**:

- `400`: Invalid request (missing fields, empty content, invalid speaker IDs)
- `404`: Conference, proposal, or speakers not found
- `500`: Email sending failure or server error

### Audience Management

**Endpoint**: `POST /admin/api/speakers/email/audience/sync`

**Purpose**: Synchronize conference audience lists with current speaker roster

**Authentication**: Requires organizer access

## Frontend Integration

### Email Composition Interface

Modern Gmail-style email composition with production-ready features:

```tsx
import { EmailModal } from '@/components/admin/EmailModal'
import { SpeakerEmailModal } from '@/components/admin/SpeakerEmailModal'

// Usage in admin components
;<SpeakerEmailModal
  isOpen={showEmailModal}
  onClose={() => setShowEmailModal(false)}
  proposal={proposal}
  speakers={selectedSpeakers}
  domain={domain}
  fromEmail={emailConfig.fromAddress}
/>
```

**Key Features**:

- **Server-Side Configuration**: Email addresses and configuration loaded server-side for security
- **Responsive Design**: Adaptive layouts for desktop and mobile devices
- **Live Preview**: Toggle between composition and preview modes
- **Real-Time Validation**: Immediate feedback on required fields and content
- **Loading States**: Clear indication of email sending progress
- **Error Handling**: User-friendly error messages and retry capabilities

### Admin Integration

Seamlessly integrated into the admin workflow:

- **Proposal Context**: Email functionality embedded directly in proposal management
- **Speaker Selection**: Support for single and multiple speaker selection
- **Conference Awareness**: Automatic inclusion of conference details and branding
- **Notification System**: Success and error notifications integrated with admin UI

## Testing

### Unit Tests

Basic validation and error handling tests:

```bash
# Run email system tests
pnpm test __tests__/lib/email/speaker.test.ts

# Run markdown conversion tests (26 tests)
pnpm test __tests__/lib/email/markdown.test.ts

# Run all tests
pnpm test
```

### Manual Testing Checklist

1. **Email Composition Interface**:
   - [ ] Gmail-style interface renders correctly on desktop and mobile
   - [ ] Preview mode toggles and displays formatted email correctly
   - [ ] Required field validation works (subject, message)
   - [ ] Loading states display during email sending
   - [ ] Error handling shows appropriate user messages

2. **Multi-Speaker Communications**:
   - [ ] Single speaker emails send successfully with proper greeting
   - [ ] Multiple speaker emails generate correct group greetings
   - [ ] Recipient display shows proper formatting for all scenarios
   - [ ] Conference and proposal context included automatically

3. **Template Rendering**:
   - [ ] Email templates render correctly across major email clients
   - [ ] Responsive design works on mobile email apps
   - [ ] Social links and branding display properly
   - [ ] All dynamic content populates correctly

4. **Error Scenarios**:
   - [ ] Invalid recipient handling
   - [ ] Missing proposal or conference data
   - [ ] Network failures and retry logic
   - [ ] Rate limiting behavior

## Security and Production Readiness

### Authentication and Authorization

- **Organizer-Only Access**: All email endpoints require authenticated organizer privileges
- **Server-Side Validation**: Comprehensive request validation on all API endpoints
- **Session Management**: Secure session handling via NextAuth.js integration
- **Input Sanitization**: Proper escaping and validation of all user-provided content

### Configuration Security

- **Environment Variables**: Email configuration stored securely in environment variables
- **Server-Side Only**: Email API keys and sensitive configuration never exposed to client
- **Fallback Handling**: Graceful degradation when configuration is missing or invalid
- **Development Warnings**: Clear notifications when running in development environments

### Data Protection

- **Email Validation**: Comprehensive validation of recipient email addresses
- **Content Safety**: HTML content properly escaped and sanitized
- **Error Message Safety**: No sensitive information exposed in error responses
- **Rate Limiting**: Built-in protection against email abuse and spam

## Monitoring and Observability

### Every failed send is logged, at the client

`instrumentResendClient` logs **every** rejected or thrown send exactly once,
whatever the caller then does with the result:

```typescript
console.error('[email] send failed', {
  orgId: 'org-kcd',
  from: 'KCD Bergen <noreply@platform.example>',
  replyTo: 'hello@kcd.dev',
  recipientDomains: ['example.com'],
  senderPolicy: 'platform-rewritten',
  error: { name: 'validation_error', message: '…' },
})
```

This matters most where the caller is **required** to stay silent: a magic-link
request returns the same opaque outcome whether or not the mail went out (see
`AUTH.md`), so this log is the only trace that sign-in is broken for a tenant.
The `From`/`Reply-To` name the tenant; recipients appear as **domains only** and
the subject is never logged — a sign-in mail's recipient is precisely what the
anti-enumeration design refuses to disclose.

An operator also sees the standing state on `/admin/settings` → Email:
**Effective senders** reports what this conference's mail actually goes out as
(`ok` all senders verified / `warn` rewritten to the platform sender / `error`
nothing deliverable configured), naming the offending address in every case. The
**Send test email** self-check sends from the conference's **worst** sender and
reports which one it used, so a green result cannot come from a healthy address
while another is being rejected.

### Logging

All email operations include comprehensive logging:

```typescript
// Success logging
console.log(`Email sent successfully to ${recipient} (ID: ${emailId})`)

// Error logging
console.error('Email sending failed:', {
  error: error.message,
  recipient,
  proposalId,
  timestamp: new Date().toISOString(),
})

// Rate limiting warnings
console.warn('Rate limit encountered, implementing backoff strategy')
```

### Metrics to Monitor

- **Email Delivery Success Rate**: Track successful sends vs failures across all email types
- **User Interface Performance**: Monitor composition interface load times and responsiveness
- **Template Rendering**: Track successful template generation and any rendering failures
- **API Response Times**: Monitor email sending API performance and latency
- **Rate Limiting Events**: Watch for API limit encounters and backoff strategy effectiveness
- **Error Patterns**: Identify recurring issues for proactive fixes
- **User Engagement**: Track email composition completion rates and preview usage

### Resend Dashboard

Monitor email delivery through the Resend dashboard:

- Delivery status and bounce rates
- API usage and rate limit status
- Email performance analytics
- Webhook event logs

## Troubleshooting

### Common Issues

1. **"fromEmail prop is required"**
   - Verify server component is passing the conference CFP email
   - Check conference configuration includes required email fields
   - Ensure client components receive fromEmail as prop

2. **Gmail Interface Not Responding**
   - Check for JavaScript errors in browser console
   - Verify all required props are provided to EmailModal
   - Test preview toggle functionality

3. **Template Rendering Issues**
   - Verify all template props are provided and typed correctly
   - Check for React component errors in logs
   - Test templates in isolation with mock data

4. **Multi-Speaker Greeting Problems**
   - Verify speaker data includes proper name fields
   - Check greeting generation logic for edge cases
   - Test with various speaker count scenarios

### Debug Mode

Enable detailed logging in development:

```bash
NODE_ENV=development pnpm run dev
```

### Error Recovery

The system includes automatic recovery mechanisms:

- **Retry Logic**: Automatic retry for transient failures
- **Fallback Handling**: Graceful degradation when services are down
- **Error Isolation**: Email failures don't break other functionality

## Future Enhancements

### Planned Features

- [x] **Email Templates Library**: Pre-defined templates for common communication scenarios (sponsor templates via web UI + CLI)
- [x] **CLI Email Integration**: Send sponsor emails from the terminal with template picker and variable substitution
- [ ] **Scheduled Email Delivery**: Queue emails for future sending with timezone support
- [ ] **Email Analytics**: Track delivery rates, open rates, and engagement metrics
- [ ] **Advanced Composition**: Rich text editing, attachments, and formatting options
- [ ] **Email Workflows**: Automated email sequences and drip campaigns
- [ ] **Delivery Tracking**: Real-time delivery status updates and notifications

### Integration Opportunities

- [ ] **Calendar Integration**: Automatic event reminders and schedule synchronization
- [ ] **CRM Platform**: Enhanced speaker relationship management and communication history
- [ ] **Analytics Dashboard**: Comprehensive email performance and engagement tracking
- [ ] **Mobile App**: Native mobile interface for email composition and management
- [ ] **AI Assistance**: Smart content suggestions and automated response generation

## Development Guidelines

### Adding New Email Types

1. **Create Template Component**: Design email template in `/components/email/`
2. **Implement Business Logic**: Add email handling logic in `/lib/email/`
3. **Add API Endpoint**: Create secure API route with proper validation
4. **Update Frontend**: Integrate with Gmail-style composition interface
5. **Security Review**: Ensure proper authentication and input validation
6. **Testing**: Write comprehensive tests and manual testing scenarios
7. **Documentation**: Update this documentation with new capabilities

### Code Standards

- **Configuration**: Always use shared configuration from `/lib/email/config.ts`
- **Error Handling**: Include comprehensive error handling with user-friendly messages
- **Rate Limiting**: Implement rate limiting for any bulk operations
- **TypeScript**: Follow existing TypeScript patterns and interfaces
- **Security**: Server-side validation for all email operations
- **Logging**: Include proper logging and monitoring for debugging

### Architecture Principles

- **Server-Client Separation**: Keep email configuration and sensitive operations server-side
- **Component Reusability**: Use shared EmailModal for consistent UI across email types
- **Template Consistency**: Extend BaseEmailTemplate for visual consistency
- **Progressive Enhancement**: Ensure email functionality works without JavaScript
- **Accessibility**: Follow accessibility best practices in email composition interfaces

## References

- [Resend API Documentation](https://resend.com/docs)
- [NextAuth.js Documentation](https://next-auth.js.org)
- [React Email Documentation](https://react.email)
- [Conference Management Architecture](./EVENT_ARCHITECTURE.md)
