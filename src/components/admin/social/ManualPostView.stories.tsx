import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { ThemeProvider } from 'next-themes'
import type { TagByHandEntry } from '@/lib/marketing/tag-by-hand'
import type {
  SocialPostAttachment,
  SocialPostVariant,
} from '@/lib/social/types'
import { ManualPostView } from './ManualPostView'

function svgImage(width: number, height: number, from: string, to: string) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="g" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs><rect width="${width}" height="${height}" fill="url(#g)"/><circle cx="${width * 0.7}" cy="${height * 0.4}" r="${Math.min(width, height) * 0.18}" fill="#fff" fill-opacity="0.85"/></svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

const IMAGES: SocialPostAttachment[] = [
  {
    _key: 'att-wide',
    assetId: 'image-0000000000000000000000000000000000000001-2000x1000-jpg',
    width: 2000,
    height: 1000,
    hotspot: { x: 0.7, y: 0.4 },
    crop: null,
    alt: 'The keynote hall at Cloud Native Bergen, seen from the back row',
  },
  {
    _key: 'att-tall',
    assetId: 'image-0000000000000000000000000000000000000002-1000x1500-png',
    width: 1000,
    height: 1500,
    hotspot: null,
    crop: null,
    alt: '',
  },
]

const imageSrc = (asset: SocialPostAttachment) =>
  asset._key === 'att-wide'
    ? svgImage(2000, 1000, '#1d4ed8', '#7c3aed')
    : svgImage(1000, 1500, '#0f766e', '#f59e0b')

const variant: SocialPostVariant = {
  _id: 'v-1',
  _rev: 'rev-1',
  postId: 'post-1',
  conferenceId: 'conf-1',
  orgId: 'org-1',
  platform: 'linkedin',
  body: 'Early-bird tickets for Cloud Native Bergen 2027 are live.\n\nTwo days of platform engineering, Kubernetes and cloud-native practice by the fjord. Grab yours before the price goes up on 1 December.\n\n#CloudNativeBergen #Kubernetes',
  status: 'awaiting-manual',
  scheduledAt: '2026-09-13T09:00:00.000Z',
  usesCustomTime: false,
  claimedAt: null,
  submission: null,
  shortCode: 'k7m2qp',
  link: 'https://cloudnativebergen.dev/tickets?utm_source=linkedin&utm_medium=social&utm_campaign=tickets&utm_content=early-bird',
  attachments: [{ source: 'att-wide', crop: null, altOverride: null }],
  publishResult: null,
  attempts: [
    { _key: 'a1', at: '2026-09-13T09:00:07.000Z', outcome: 'awaiting-manual' },
  ],
  attemptCount: 1,
}

/** The link a reader sees: the Task's short link (short-links spec §2.3). */
const SHORT = 'https://cloudnativebergen.dev/go/k7m2qp'

const meta = {
  title: 'Systems/Marketing/Admin/ManualPostView',
  component: ManualPostView,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'The copy-ready view for a manual Channel (#1006): text, downloadable rendition with alt text, and the tagged link, each with a copy button, then "mark as posted" with the required post URL validated against the platform domain.',
      },
    },
  },
  args: {
    variant,
    postedLink: SHORT,
    postAttachments: IMAGES,
    imageSrc,
    mediaCheck: null,
    onMarkPosted: fn(),
  },
  decorators: [
    (Story, ctx) => {
      const dark = ctx.parameters.theme === 'dark'
      return (
        <ThemeProvider
          attribute="class"
          forcedTheme={dark ? 'dark' : 'light'}
          enableSystem={false}
        >
          <div className={dark ? 'dark' : ''}>
            <div className="min-h-screen bg-white p-4 dark:bg-gray-950">
              <div className="mx-auto max-w-3xl">
                <Story />
              </div>
            </div>
          </div>
        </ThemeProvider>
      )
    },
  ],
  tags: ['autodocs'],
} satisfies Meta<typeof ManualPostView>

export default meta
type Story = StoryObj<typeof meta>

/**
 * LinkedIn posts the link as the FIRST COMMENT (spec §3.1, #1134): the copied
 * text does NOT carry it, the Link section is a copy-ready step of its own,
 * and the numbered steps say when to post it.
 */
export const AwaitingManual: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    // No subject to tag (no `tagByHand`): no list, and no tagging step.
    await expect(canvas.queryByText(/^tag by hand$/i)).toBeNull()
    await expect(canvas.getByText(/post it on linkedin/i)).toBeVisible()
    await expect(canvas.queryByText(/tag the people below/i)).toBeNull()
    const text = canvas
      .getByRole('button', { name: /copy text/i })
      .closest('section')
    await expect(text).not.toHaveTextContent('utm_content=early-bird')
    await expect(text).not.toHaveTextContent('The link is added at the end.')

    const linkSection = canvas
      .getByRole('button', { name: /copy link/i })
      .closest('section')
    // The short link is what is copied; the tagged link it expands to is
    // shown under it, as context only.
    await expect(
      within(linkSection as HTMLElement).getByRole('link'),
    ).toHaveTextContent(SHORT)
    await expect(linkSection).toHaveTextContent(
      /goes to .*utm_content=early-bird/i,
    )
    await expect(linkSection).toHaveTextContent(/first comment/i)
    await expect(
      canvas.getByText(/add the link as the first comment/i),
    ).toBeVisible()
  },
}

/**
 * Bluesky is `linkPlacement: 'card'` and is UNCHANGED by #1134: posting by
 * hand, the URL in the text is what makes the card, so it is still appended
 * to the copied text unless the body already carries it.
 */
export const BlueskyLinkAppended: Story = {
  args: {
    variant: {
      ...variant,
      platform: 'bluesky',
      body: 'Early-bird tickets for #CloudNativeBergen 2027 are live 🎟️',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const text = canvas
      .getByRole('button', { name: /copy text/i })
      .closest('section')
    await expect(text).toHaveTextContent(SHORT)
    await expect(text).not.toHaveTextContent('utm_content=early-bird')
    await expect(text).toHaveTextContent('The link is added at the end.')
  },
}

/**
 * A Bluesky body that already carries the short link — `{url}` resolved to it
 * — is copied as written: no second link, and the count is the body's.
 */
export const LinkAlreadyInBody: Story = {
  args: {
    variant: {
      ...variant,
      platform: 'bluesky',
      body: `Tickets: ${SHORT}`,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const text = canvas
      .getByRole('button', { name: /copy text/i })
      .closest('section')
    await expect(text).toHaveTextContent(SHORT)
    await expect(text).toHaveTextContent('48 / 300')
    await expect(text).not.toHaveTextContent('The link is added at the end.')
  },
}

/** Copy from before short links carries the long link: nothing is appended. */
export const LongLinkAlreadyInBody: Story = {
  args: {
    variant: {
      ...variant,
      platform: 'bluesky',
      body: `Tickets: ${variant.link}`,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const text = canvas
      .getByRole('button', { name: /copy text/i })
      .closest('section')
    await expect(text).not.toHaveTextContent('The link is added at the end.')
    await expect(text).not.toHaveTextContent(SHORT)
  },
}

/** A Bluesky body near the 300-grapheme cap plus the appended link overshoots. */
export const OverLimitWithLink: Story = {
  args: {
    variant: { ...variant, platform: 'bluesky', body: 'x'.repeat(290) },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getAllByRole('alert')[0]).toHaveTextContent(
      /shorten the text/i,
    )
  },
}

/**
 * A platform no adapter describes yet: unchanged from before #1134 — the link
 * is neither appended to the text nor called a first comment, it is its own
 * "Copy the link" step.
 */
export const NoPlatformRules: Story = {
  args: { variant: { ...variant, platform: 'mastodon' } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const text = canvas
      .getByRole('button', { name: /copy text/i })
      .closest('section')
    await expect(text).not.toHaveTextContent(SHORT)
    const linkSection = canvas
      .getByRole('button', { name: /copy link/i })
      .closest('section')
    await expect(linkSection).toHaveTextContent(
      'Add it where Mastodon takes a link.',
    )
    await expect(canvas.getByText(/^copy the link$/i)).toBeVisible()
  },
}

/**
 * A LinkedIn variant materialized from the 2026.1 built-in, handed over before
 * the first-comment rule existed (#1134). It cannot be refused here — it is
 * already `awaiting-manual`, which is no longer editable — and there is no
 * migration, so the view says what to do instead of presenting the text as
 * ready to copy.
 */
export const LegacyLinkInBody: Story = {
  args: {
    variant: {
      ...variant,
      body: `Early-bird tickets for Cloud Native Bergen 2027 are live.\n\nTickets → ${variant.link}\n\n#CloudNativeBergen`,
    },
    conferenceDomains: ['cloudnativebergen.dev'],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const warning = canvas
      .getAllByRole('alert')
      .find((el) => /first comment/i.test(el.textContent ?? ''))
    await expect(warning).toBeDefined()
    await expect(warning).toHaveTextContent('utm_content=early-bird')
    await expect(warning).toHaveTextContent(/delete it from the text/i)
  },
}

export const LegacyLinkInBodyDark: Story = {
  args: LegacyLinkInBody.args,
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

/** The same body WITHOUT the conference domains: nothing to compare, no warning. */
export const LegacyLinkInBodyNoDomains: Story = {
  args: { variant: LegacyLinkInBody.args!.variant },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas
        .queryAllByRole('alert')
        .filter((el) => /first comment/i.test(el.textContent ?? '')),
    ).toHaveLength(0)
  },
}

export const AwaitingManualDark: Story = {
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

export const TwoImagesNoLink: Story = {
  args: {
    postedLink: null,
    variant: {
      ...variant,
      link: null,
      attachments: [
        { source: 'att-wide', crop: null, altOverride: null },
        { source: 'att-tall', crop: null, altOverride: null },
      ],
    },
  },
}

/** The post lost an image the variant was approved with. */
export const MissingImage: Story = {
  args: {
    variant: {
      ...variant,
      attachments: [
        { source: 'att-wide', crop: null, altOverride: null },
        { source: 'att-deleted', crop: null, altOverride: null },
      ],
    },
  },
}

export const TextOnly: Story = {
  args: {
    postedLink: null,
    variant: { ...variant, link: null, attachments: [] },
  },
}

export const AlreadyPosted: Story = {
  args: {
    variant: {
      ...variant,
      status: 'published',
      publishResult: {
        url: 'https://www.linkedin.com/posts/cloudnativebergen_activity-7238',
      },
    },
  },
}

/**
 * #1128, spec §5: the manual FALLBACK. With an asynchronous publisher a
 * variant never reaches `awaiting-manual`, so a post that DID go out is
 * recorded from `failed` — the same form, the same URL check.
 */
export const FailedFallback: Story = {
  args: {
    variant: {
      ...variant,
      status: 'failed',
      attempts: [
        { _key: 'a1', at: '2026-09-13T09:00:07.000Z', outcome: 'submitted' },
        {
          _key: 'a2',
          at: '2026-09-13T09:15:07.000Z',
          outcome: 'ambiguous',
          error:
            'The publisher did not confirm the post within 15 minutes. Check the platform before posting again.',
        },
      ],
    },
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)

    // The last attempt is `ambiguous`: the post MAY be live. Telling this
    // organizer to copy the text and post it is how a duplicate gets made by
    // someone following the instructions correctly.
    await expect(
      canvas.getByText(/this post may already be live/i),
    ).toBeInTheDocument()
    await expect(
      canvas.getByText(/check linkedin for this post/i),
    ).toBeInTheDocument()
    // The ordinary first instruction must NOT be offered here.
    await expect(canvas.queryByText(/^post it on linkedin$/i)).toBeNull()

    // Recording the existing post is still the point of the view.
    const field = canvas.getByLabelText(/address of the published post/i)
    await userEvent.type(
      field,
      'https://www.linkedin.com/posts/cloudnativebergen_activity-7238',
    )
    await userEvent.click(
      canvas.getByRole('button', { name: /mark as posted/i }),
    )
    await expect(args.onMarkPosted).toHaveBeenCalledWith(
      'https://www.linkedin.com/posts/cloudnativebergen_activity-7238',
    )
  },
}

/**
 * THE CONTROL for {@link FailedFallback}. A failure the publisher reported —
 * nothing was created — must still get the ordinary "post it by hand" steps,
 * or the warning above would just be "every failure is scary" rather than a
 * statement about this one.
 */
export const FailedDefinitely: Story = {
  args: {
    variant: {
      ...variant,
      status: 'failed',
      attempts: [
        {
          _key: 'a1',
          at: '2026-09-13T09:00:07.000Z',
          outcome: 'rejected',
          error: 'The channel is not a LinkedIn company page.',
        },
      ],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(/^post it on linkedin$/i)).toBeInTheDocument()
    await expect(canvas.queryByText(/may already be live/i)).toBeNull()
  },
}

/**
 * The same state WITHOUT a play function, so the screenshot shows the top of
 * the view. {@link FailedFallback} types into the address field, which scrolls
 * the warning out of frame — a capture of it looks fine and proves nothing.
 */
export const FailedMayBeLive: Story = {
  args: {
    variant: {
      ...variant,
      status: 'failed',
      attempts: [
        { _key: 'a1', at: '2026-09-13T09:00:07.000Z', outcome: 'submitted' },
        {
          _key: 'a2',
          at: '2026-09-13T09:15:07.000Z',
          outcome: 'ambiguous',
          error: 'The publisher did not confirm the post within 15 minutes.',
        },
      ],
    },
  },
}

/**
 * The OTHER may-be-live failure. A cron that claimed the variant and died may
 * have died AFTER the platform accepted the post — the sweep's own error text
 * already says "Check the platform before retrying", so the view must not
 * then say "post it on LinkedIn".
 */
export const FailedStaleClaim: Story = {
  args: {
    variant: {
      ...variant,
      status: 'failed',
      attempts: [
        {
          _key: 'a1',
          at: '2026-09-13T09:00:07.000Z',
          outcome: 'stale-claim',
          error:
            'Publishing claim from 2026-09-13T08:45:00.000Z never completed. Check the platform before retrying.',
        },
      ],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByText(/this post may already be live/i),
    ).toBeInTheDocument()
    await expect(canvas.queryByText(/^post it on linkedin$/i)).toBeNull()
  },
}

export const FailedFallbackDark: Story = {
  args: {
    variant: {
      ...variant,
      status: 'failed',
      attempts: [
        { _key: 'a1', at: '2026-09-13T09:00:07.000Z', outcome: 'submitted' },
        {
          _key: 'a2',
          at: '2026-09-13T09:15:07.000Z',
          outcome: 'ambiguous',
          error: 'The publisher did not confirm the post within 15 minutes.',
        },
      ],
    },
  },
  // This file resolves dark through its OWN decorator reading
  // `parameters.theme` (line 83), not through globals — setting the wrong one
  // renders light and the screenshot looks fine anyway.
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

export const ServerRefusal: Story = {
  args: {
    error: 'The variant changed while you were editing. Reload and retry.',
  },
}

/** The URL check runs in the view before the server is asked. */
export const RefusesForeignUrl: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const field = canvas.getByLabelText(/address of the published post/i)
    await userEvent.type(field, 'https://bsky.app/profile/cndn/post/3k')
    await userEvent.click(
      canvas.getByRole('button', { name: /mark as posted/i }),
    )
    await expect(canvas.getByRole('alert')).toHaveTextContent(/linkedin\.com/)
    await expect(args.onMarkPosted).not.toHaveBeenCalled()

    await userEvent.clear(field)
    await userEvent.type(
      field,
      'https://www.linkedin.com/posts/cloudnativebergen_activity-7238',
    )
    await userEvent.click(
      canvas.getByRole('button', { name: /mark as posted/i }),
    )
    await expect(args.onMarkPosted).toHaveBeenCalledWith(
      'https://www.linkedin.com/posts/cloudnativebergen_activity-7238',
    )
  },
}

const ADA: TagByHandEntry = {
  name: 'Ada Lovelace',
  url: 'https://www.linkedin.com/in/ada-lovelace',
  kind: 'person',
}

const SEVERAL: TagByHandEntry[] = [
  ADA,
  {
    name: 'Bartholomew Okonkwo-Fitzgerald',
    url: 'https://www.linkedin.com/in/bartholomew-okonkwo-fitzgerald-a1b2c3d4',
    kind: 'person',
  },
  {
    name: 'Acme Cloud',
    url: 'https://www.linkedin.com/company/acme-cloud',
    kind: 'company',
  },
]

/** The "Tag by hand" section, found by its heading. */
function tagByHandSection(canvasElement: HTMLElement) {
  const heading = within(canvasElement).getByRole('heading', {
    name: /tag by hand/i,
  })
  return within(heading.closest('section')!)
}

/**
 * A LinkedIn post about one speaker (tagging spec §5.1, #1155): LinkedIn
 * cannot be tagged through text, so the view lists who to tag by hand,
 * beside their profile, and says how — `@` and the name in the composer.
 */
export const TagByHandOne: Story = {
  args: { tagByHand: [ADA] },
  play: async ({ canvasElement }) => {
    const section = tagByHandSection(canvasElement)
    const link = section.getByRole('link', { name: /ada lovelace/i })
    await expect(link).toHaveAttribute(
      'href',
      'https://www.linkedin.com/in/ada-lovelace',
    )
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(
      section.getByText(/type @ and the name in linkedin.s composer/i),
    ).toBeVisible()
    // Tagging happens in the composer, so it is a step BEFORE posting.
    const steps = within(canvasElement)
      .getAllByRole('listitem')
      .map((li) => li.textContent ?? '')
    const tag = steps.findIndex((s) => /tag the people below/i.test(s))
    const post = steps.findIndex((s) => /post it on linkedin/i.test(s))
    await expect(tag).toBeGreaterThan(-1)
    await expect(tag).toBe(post - 1)
  },
}

/** A talk with two speakers and a sponsor's company page. */
export const TagByHandSeveral: Story = {
  args: { tagByHand: SEVERAL },
  play: async ({ canvasElement }) => {
    const section = tagByHandSection(canvasElement)
    const links = section.getAllByRole('link')
    await expect(links.map((l) => l.getAttribute('href'))).toEqual(
      SEVERAL.map((e) => e.url),
    )
    await expect(section.getByText('Company page')).toBeVisible()
    await expect(section.getAllByText('Profile')).toHaveLength(2)
  },
}

export const TagByHandSeveralDark: Story = {
  args: { tagByHand: SEVERAL },
  // This file resolves dark through its OWN decorator's `parameters.theme`.
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

export const TagByHandSeveralMobile: Story = {
  args: { tagByHand: SEVERAL },
  parameters: { layout: 'fullscreen', viewport: { defaultViewport: 'phone' } },
}

/** An empty list (every subject opted out, or none has a link): no section. */
export const TagByHandEmpty: Story = {
  args: { tagByHand: [] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByRole('button', { name: /copy text/i }),
    ).toBeVisible()
    await expect(canvas.queryByText(/^tag by hand$/i)).toBeNull()
  },
}

/**
 * The list is LinkedIn's: handed entries for a Bluesky post, the view shows
 * none (the Bluesky rule is a real tag in the copy, spec §4). The control
 * is `TagByHandSeveral`, the same entries on LinkedIn.
 */
export const TagByHandIgnoredOffLinkedIn: Story = {
  args: {
    tagByHand: SEVERAL,
    variant: { ...variant, platform: 'bluesky', link: null },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByRole('button', { name: /copy text/i }),
    ).toBeVisible()
    await expect(canvas.queryByText(/^tag by hand$/i)).toBeNull()
  },
}

/**
 * A Bluesky post handed over to be posted by hand, whose speaker opted out
 * of tags AFTER it was approved (tagging spec §4.4). The server ran the
 * approval check as the view opened; the text to copy names her plainly,
 * and the view says why it differs from what was approved.
 */
const LATE_OPT_OUT_BODY =
  '🎙️ @alice.dev and @bob.dev are speaking at Cloud Native Bergen 2027.'
export const BlueskyLateOptOut: Story = {
  args: {
    variant: {
      ...variant,
      platform: 'bluesky',
      body: LATE_OPT_OUT_BODY,
      attachments: [],
    },
    manualBody: {
      body: '🎙️ Alice Smith and @bob.dev are speaking at Cloud Native Bergen 2027.',
      untagged: ['Alice Smith'],
      removed: 0,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const text = canvas
      .getByRole('button', { name: /copy text/i })
      .closest('section')
    await expect(text).toHaveTextContent('🎙️ Alice Smith and @bob.dev')
    await expect(text).not.toHaveTextContent('@alice.dev')
    await expect(
      canvas.getByText(/Alice Smith is named in plain text/),
    ).toBeInTheDocument()
  },
}

export const BlueskyLateOptOutDark: Story = {
  ...BlueskyLateOptOut,
  // This file resolves dark through its OWN decorator's `parameters.theme`.
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

export const BlueskyLateOptOutMobile: Story = {
  ...BlueskyLateOptOut,
  parameters: { layout: 'fullscreen', viewport: { defaultViewport: 'phone' } },
}

/**
 * A speaker erased since approval: neither the tag nor the recorded name
 * (the erased person's real name) is shown — a neutral word stands in.
 */
export const BlueskyErasedSpeaker: Story = {
  args: {
    ...BlueskyLateOptOut.args,
    manualBody: {
      body: '🎙️ a speaker and @bob.dev are speaking at Cloud Native Bergen 2027.',
      untagged: [],
      removed: 1,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const text = canvas
      .getByRole('button', { name: /copy text/i })
      .closest('section')
    await expect(text).toHaveTextContent('🎙️ a speaker and @bob.dev')
    await expect(canvasElement).not.toHaveTextContent('Alice')
    await expect(
      canvas.getByText(/no longer a speaker here/),
    ).toBeInTheDocument()
  },
}

export const BlueskyErasedSpeakerDark: Story = {
  ...BlueskyErasedSpeaker,
  // This file resolves dark through its OWN decorator's `parameters.theme`
  // (not `globals`), so that is the one to set.
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

/**
 * The check could not run as the view opened (review T1): FAIL CLOSED. The
 * stored body may tag a speaker who opted out since approval, so there is
 * no text to copy — only the way to try again.
 */
export const BlueskyCheckUnavailable: Story = {
  args: {
    ...BlueskyLateOptOut.args,
    manualBody: { unavailable: true },
    onRetryCheck: fn(),
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.queryByRole('button', { name: /copy text/i }),
    ).not.toBeInTheDocument()
    await expect(canvasElement).not.toHaveTextContent('@alice.dev')
    await expect(canvas.getByRole('alert')).toHaveTextContent(
      /could not check/i,
    )
    // Round 4, T2: retried in place — the Task page has no dialog to close.
    await userEvent.click(canvas.getByRole('button', { name: /check again/i }))
    await expect(args.onRetryCheck).toHaveBeenCalledTimes(1)
  },
}

export const BlueskyCheckUnavailableDark: Story = {
  ...BlueskyCheckUnavailable,
  // This file resolves dark through its OWN decorator's `parameters.theme`.
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

/**
 * This opening's tag check is still running (review T4): the cached answer
 * may predate an opt-out, so there is nothing to copy yet.
 */
export const BlueskyCheckPending: Story = {
  args: { ...BlueskyLateOptOut.args, manualBody: { checking: true } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('status')).toHaveTextContent(/checking/i)
    await expect(
      canvas.queryByRole('button', { name: /copy text/i }),
    ).not.toBeInTheDocument()
    await expect(canvasElement).not.toHaveTextContent('@alice.dev')
  },
}

/**
 * The checked body can come back longer than what was approved (a speaker's
 * current name, round 2 T5). Under 300 characters but over Bluesky's
 * 3,000-byte cap, it must still say "shorten" — Bluesky would refuse it.
 */
const FAMILY = '👨‍👩‍👧‍👦' // one grapheme, 25 bytes
export const BlueskyOverByteCap: Story = {
  args: {
    ...BlueskyLateOptOut.args,
    manualBody: {
      body: `${FAMILY.repeat(121)} Alice Smith`,
      untagged: ['Alice Smith'],
      removed: 0,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const text = canvas
      .getByRole('button', { name: /copy text/i })
      .closest('section')
    await expect(text).toHaveTextContent('Shorten the text before posting.')
    await expect(text).toHaveTextContent(/bytes/)
  },
}

/** Once posted, the record is shown as it is: no check, no notice. */
export const BlueskyLateOptOutPosted: Story = {
  args: {
    ...BlueskyLateOptOut.args,
    variant: {
      ...variant,
      platform: 'bluesky',
      body: LATE_OPT_OUT_BODY,
      attachments: [],
      status: 'published',
      publishResult: { url: 'https://bsky.app/profile/x/post/1' },
    },
  },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).queryByText(/named in plain text/),
    ).not.toBeInTheDocument()
  },
}

/** A flat thumbnail drawn in the browser, so the CDN is never needed. */
const thumb = (label: string, fill: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="100%" height="100%" fill="${fill}"/><text x="50%" y="50%" fill="white" font-family="sans-serif" font-size="28" text-anchor="middle" dominant-baseline="middle">${label}</text></svg>`,
  )}`

/**
 * The gallery's GIFs and videos (#1167): they cannot be attached to a post
 * yet, so the manual view offers each ORIGINAL file to download and post by
 * hand, with its alt text.
 */
export const WithGalleryMedia: Story = {
  args: {
    galleryMedia: [
      {
        id: 'asset-opening',
        title: 'Opening night, 20-second cut',
        kind: 'video',
        alt: 'The main hall filling up before the opening keynote',
        context: 'About Ada Lovelace · CND 2026',
        thumbnailSrc: thumb('OPENING', '#1d4ed8'),
        downloadUrl:
          'https://cdn.sanity.io/files/p/d/clip.mp4?dl=opening-night-20-second-cut.mp4',
      },
      {
        id: 'asset-wave',
        title:
          'Waving mascot with a very long title that has to wrap somewhere',
        kind: 'gif',
        alt: 'The conference mascot waving hello',
        context: 'Whole organization',
        thumbnailSrc: thumb('WAVE', '#be185d'),
        downloadUrl: '/api/admin/marketing-assets/original?asset=asset-wave',
      },
      {
        id: 'asset-crowd',
        title: 'Crowd cheering',
        kind: 'video',
        alt: 'Attendees cheering at the closing',
        context: 'CND 2026',
        thumbnailSrc: thumb('CROWD', '#0f766e'),
        downloadUrl: 'https://cdn.sanity.io/files/p/d/crowd.mp4?dl=crowd.mp4',
      },
      {
        id: 'asset-extra',
        title: 'Hidden until asked',
        kind: 'gif',
        alt: 'Extra',
        context: 'Whole organization',
        thumbnailSrc: null,
        downloadUrl: '/api/admin/marketing-assets/original?asset=asset-extra',
      },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByRole('link', {
        name: 'Download original video: Opening night, 20-second cut',
      }),
    ).toHaveAttribute(
      'href',
      'https://cdn.sanity.io/files/p/d/clip.mp4?dl=opening-night-20-second-cut.mp4',
    )
    await expect(
      canvas.getAllByRole('link', { name: /Download original/ }),
    ).toHaveLength(3)
    await expect(
      canvas.getByRole('button', { name: 'Show all 4' }),
    ).toBeInTheDocument()
  },
}
export const WithGalleryMediaMobile: Story = {
  ...WithGalleryMedia,
  parameters: { viewport: { defaultViewport: 'mobile1' } },
}
export const WithGalleryMediaDark: Story = {
  ...WithGalleryMedia,
  parameters: { theme: 'dark', backgrounds: { default: 'dark' } },
}

/** A photo whose album turned private after the hand-over (#2273). */
export const PhotoNowPrivate: Story = {
  args: { mediaCheck: { held: true } },
}

export const PhotoNowPrivateDarkMobile: Story = {
  args: { mediaCheck: { held: true } },
  // This file resolves dark through its OWN decorator's `parameters.theme`.
  parameters: {
    theme: 'dark',
    backgrounds: { default: 'dark' },
    layout: 'fullscreen',
    viewport: { defaultViewport: 'phone' },
  },
}

/** The album check could not run: no photo is handed over (#2273). */
export const PhotoCheckUnavailable: Story = {
  args: { mediaCheck: { unavailable: true }, onRetryCheck: () => {} },
}
