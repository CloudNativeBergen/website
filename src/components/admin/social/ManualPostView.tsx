'use client'

import { useEffect, useState } from 'react'
import clsx from 'clsx'
import { failureNotice, mayAlreadyBeLive } from '@/lib/social/state-machine'
import {
  ArrowDownTrayIcon,
  ArrowTopRightOnSquareIcon,
  CheckIcon,
  ClipboardDocumentIcon,
} from '@heroicons/react/24/outline'
import { AdminButton } from '@/components/admin/AdminButton'
import type { TagByHandEntry } from '@/lib/marketing/tag-by-hand'
import type {
  ManualBody,
  ManualCheckPending,
  ManualCheckUnavailable,
} from '@/lib/social/types'
import { joinNames } from '@/lib/marketing/tagging/body'
import { richTextImageUrl } from '@/lib/homepage/richTextImage'
import {
  countLength,
  getPlatformConstraints,
  ownDomainUrlsIn,
} from '@/lib/social/provider/constraints'
import { postUrlExample, postUrlIssue } from '@/lib/social/provider/manual'
import { shortLinkPattern } from '@/lib/social/publish-link'
import { renditionDownloadUrl, renditionRect } from '@/lib/social/rendition'
import {
  PRIVATE_ALBUM_HANDOVER,
  SOCIAL_PLATFORM_LABELS,
  type SocialPostAttachment,
  type SocialPostVariant,
} from '@/lib/social/types'
import { CroppedImage } from './CroppedImage'
import { PublishFailureNotice } from './PublishFailureNotice'

export interface ManualPostViewProps {
  variant: SocialPostVariant
  /**
   * The link a reader sees (`SocialVariantEditorData.postedLink`): a Task's
   * `/go/<code>` short link, or a standalone post's own link. What is shown,
   * copied, appended and counted — never `variant.link`, the long tagged URL
   * a short link expands to (short-links spec §2.3).
   */
  postedLink: string | null
  postAttachments: SocialPostAttachment[]
  /** Called with the pasted post URL once it passes the platform check. */
  onMarkPosted: (url: string) => void
  saving?: boolean
  /** A server-side refusal (URL, conflict) to show above the action. */
  error?: string | null
  /** Source image URL; defaults to the CDN. Stories inject data URIs. */
  imageSrc?: (asset: SocialPostAttachment) => string
  /**
   * The conference's own domains. Used only to WARN: a body that reached this
   * view already cannot be refused here (see {@link ManualPostView}).
   */
  conferenceDomains?: readonly string[]
  /** The platform zone as the server resolved it; see `PublishContext`. */
  platformZone?: string | null
  /**
   * Who the post is about, to tag by hand in the platform's composer
   * (tagging spec §5.1). The server builds it for a LinkedIn Task only and
   * has already left opted-out speakers out; empty or absent shows nothing.
   */
  tagByHand?: readonly TagByHandEntry[]
  /**
   * A Bluesky body that passes the approval check as the view opened
   * (tagging spec §4.4): a tag of a speaker who opted out since approval is
   * their plain name. Shown and copied in place of `variant.body` until the
   * post is recorded; absent or null: the stored body.
   */
  manualBody?: ManualBody | ManualCheckUnavailable | ManualCheckPending | null
  /**
   * This opening's private-album check of the photos (#2273). Anything but
   * null hands over no photo: `held` shows the refusal, `unavailable` an
   * error, `checking` nothing yet. Only null lets the photos go; a caller
   * that passes nothing (an untyped one) gets them held.
   */
  mediaCheck:
    { held: true } | ManualCheckUnavailable | ManualCheckPending | null
  /** Runs the tag check again after it could not run (round 4, T2). */
  onRetryCheck?: () => void
  /**
   * The gallery's GIFs and videos for this post (assets spec §5): they cannot
   * be attached yet, so they are offered here to download and post by hand.
   * `error` when the gallery could not be read; absent or empty shows nothing.
   */
  galleryMedia?: readonly GalleryMediaItem[] | 'error' | 'loading'
}

/** A gallery GIF or video as the manual view offers it. */
export interface GalleryMediaItem {
  id: string
  title: string
  kind: 'gif' | 'video'
  alt: string
  /** Where it sits: "About Ada Lovelace", "CND 2026", "Whole organization". */
  context: string
  thumbnailSrc: string | null
  /** The ORIGINAL file, never a rendition, which would re-encode it. */
  downloadUrl: string
}

/** How many gallery GIFs and videos show before "Show all". */
const GALLERY_MEDIA_SHOWN = 3

const defaultImageSrc = (asset: SocialPostAttachment) =>
  richTextImageUrl(asset.assetId, 1200)

/**
 * The copy-ready view (spec §3.2, #1006): everything an organizer needs to
 * post a manual-Channel variant by hand — the text, each image as the
 * platform's rendition with its alt text, and the tagged link — each with a
 * copy button, then the "mark as posted" step that requires the post URL.
 * Pure: the dialog wires it to `social.*`.
 */
export function ManualPostView({
  variant,
  postedLink,
  postAttachments,
  onMarkPosted,
  saving = false,
  error = null,
  imageSrc = defaultImageSrc,
  conferenceDomains = [],
  platformZone = null,
  tagByHand: tagByHandProp = [],
  manualBody = null,
  mediaCheck: mediaCheckProp,
  onRetryCheck,
  galleryMedia,
}: ManualPostViewProps) {
  // A LinkedIn list, whoever passes it: on any other platform the hint
  // (type @ in the composer) would be wrong, so it is never shown there.
  const tagByHand = variant.platform === 'linkedin' ? tagByHandProp : []
  const platform = SOCIAL_PLATFORM_LABELS[variant.platform]
  const constraints = getPlatformConstraints(variant.platform)
  const aspect = constraints?.imageAspectRatio ?? null
  const byKey = new Map(postAttachments.map((a) => [a._key, a]))
  const done = variant.status === 'published'
  const mediaCheck =
    mediaCheckProp === undefined ? { held: true as const } : mediaCheckProp
  // FAIL CLOSED (#2273): a photo goes out only on this opening's clean check.
  const photosHeld = !done && mediaCheck !== null
  const allImages = variant.attachments.flatMap((a, index) => {
    const source = byKey.get(a.source)
    if (!source) return []
    const rect = renditionRect(source, aspect, a.crop)
    // The asset id ends in its source format (`…-2000x1000-jpg`), which is
    // what the download keeps (no `auto=format`).
    const extension = source.assetId.slice(source.assetId.lastIndexOf('-') + 1)
    const filename = `${variant.platform}-${index + 1}.${extension || 'jpg'}`
    return [
      {
        key: a.source,
        src: imageSrc(source),
        downloadHref: renditionDownloadUrl(source, rect, filename),
        filename,
        alt: a.altOverride ?? source.alt,
        rect,
        sourceAspect: source.width / source.height,
      },
    ]
  })
  const images = photosHeld ? [] : allImages
  // An attachment the post no longer carries: the organizer approved the
  // post WITH that image, so say so instead of quietly showing text only.
  const missingImages = variant.attachments.filter(
    (a) => !byKey.has(a.source),
  ).length
  // What to post by hand: once the post is recorded, the record as it is.
  const pending = variant.status !== 'published' ? manualBody : null
  // FAIL CLOSED (review T1): the check could not run, so the stored body may
  // still tag a speaker who opted out. Nothing is offered to copy.
  const unchecked = pending !== null && 'unavailable' in pending
  // This opening's check is still running (review T4): nothing to copy yet.
  const checking = pending !== null && 'checking' in pending
  const checked = pending !== null && 'body' in pending ? pending : null
  const link = postedLink?.trim() || null
  // The short URL is matched by its code on any host: a body resolved on a
  // primary domain the conference has since changed holds it there, and the
  // text is copied with the CURRENT link in its place (never saved).
  const shortInBody = shortLinkPattern(variant.shortCode)
  const stored = checked?.body ?? variant.body
  const body =
    link && shortInBody ? stored.replace(shortInBody, () => link) : stored
  // Where the link goes by hand (spec §3.1, #1134).
  //
  //   `comment` (LinkedIn) — the one placement that keeps the link OUT of the
  //     copied text. It is a step of its own, posted right after the post.
  //     Nothing here can verify the organizer actually posted that comment:
  //     "mark as posted" checks the POST's address and no more.
  //   `card` (Bluesky) / `body` — the URL goes in the text; a card is what the
  //     platform makes OF a URL in the text when a human posts it. The tagged
  //     link is appended unless the body already carries it, so for these two
  //     following the steps cannot publish without the approved link.
  //   no constraints (a platform no adapter describes) — unchanged from before
  //     #1134: the link is neither appended nor a comment, it is its own
  //     "Copy the link" step with no claim about where it goes.
  const placement = constraints?.linkPlacement ?? null
  const linkAsComment = link !== null && placement === 'comment'
  const linkInBody =
    link !== null && placement !== null && placement !== 'comment'
  // Copy resolved `{url}` to the short link; copy from before short links
  // carries the long one. Either is the link already in the text.
  const longLink = variant.link?.trim() || null
  const linkAppended =
    linkInBody &&
    !body.includes(link) &&
    !(longLink !== null && body.includes(longLink))
  /**
   * A body that reached this view carrying a link to our own site, on a
   * platform where the link is the first comment (spec §3.1, #1134). Save,
   * schedule and approve all refuse it, so this is a variant that got past
   * them BEFORE the rule existed — a draft materialized from the 2026.1
   * built-in — or one whose conference gained the domain afterwards. There
   * is no migration (rewriting edited copy is not ours to do) and an
   * `awaiting-manual` variant can no longer be edited, so the only honest
   * thing is to say so here rather than present the text as ready to copy.
   */
  const strayInBody =
    placement === 'comment' && variant.status !== 'published'
      ? ownDomainUrlsIn(body, conferenceDomains, platformZone)
      : []
  const copyText = linkAppended ? `${body}\n\n${link}` : body
  const copyLength = constraints
    ? countLength(copyText, constraints.counting)
    : null
  // The body validated on its own; the appended link can push the copied
  // text over the platform's cap, which the organizer must hear here.
  // Bluesky also caps BYTES (3,000): a body of complex emoji fits 300
  // characters and is still refused. The checked body can come back longer
  // than the approved one (a speaker's current name, review round 2 T5).
  const copyBytes = new TextEncoder().encode(copyText).length
  const overBytes =
    constraints?.maxBytes != null && copyBytes > constraints.maxBytes
  const overLimit =
    (constraints !== null &&
      copyLength !== null &&
      copyLength > constraints.maxLength) ||
    overBytes
  // `failed` joins `awaiting-manual` (#1128, spec §5): with an asynchronous
  // publisher a variant never reaches `awaiting-manual`, so recording a post
  // that DID go out — after a publisher error, or an `ambiguous`
  // confirmation — is done from `failed`. `social.markPosted` accepts both.
  const awaiting =
    variant.status === 'awaiting-manual' || variant.status === 'failed'
  // MAY ALREADY BE LIVE (spec §3.3, §5) — `ambiguous` OR `stale-claim`. The
  // rule lives in `state-machine.ts` so this view and the Task editor's retry
  // cannot drift apart about which failures are safe to act on.
  const postMayBeLive = mayAlreadyBeLive(variant)
  // WHY it failed (#1130): the rule the Task editor shares.
  const failure = failureNotice(variant)

  const [url, setUrl] = useState('')
  const [urlIssue, setUrlIssue] = useState<string | null>(null)

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = url.trim()
    const issue = postUrlIssue(variant.platform, trimmed)
    setUrlIssue(issue)
    if (!issue) onMarkPosted(trimmed)
  }

  return (
    <div className="space-y-6">
      {/*
       * ONE live region for the tag check, mounted for the life of the view
       * (round 4, T4): it says the check started and that it finished. A
       * region inserted with its text, or removed on success, announces
       * unreliably or not at all — and on the Task page no dialog opening
       * tells a screen-reader user that anything changed.
       */}
      <p role="status" className="sr-only">
        {checking
          ? 'Checking this post’s tags…'
          : checked
            ? 'Tags checked. The text is ready to copy.'
            : ''}
      </p>
      <ol className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
        {(postMayBeLive
          ? [
              `Check ${platform} for this post`,
              'If it is there, paste its address below',
              'Only post it by hand if it is NOT there',
            ]
          : [
              // Buffer may still post it on its own (#1130): look first.
              failure?.afterAccept
                ? `Check ${platform} and Buffer’s queue first`
                : null,
              'Copy the text',
              link && !linkInBody && !linkAsComment ? 'Copy the link' : null,
              images.length > 0 ? 'Save the image' : null,
              tagByHand.length > 0 ? 'Tag the people below' : null,
              `Post it on ${platform}`,
              linkAsComment ? 'Add the link as the first comment' : null,
              'Paste the post address below',
            ]
        )
          .filter((step): step is string => step !== null)
          .map((step, index) => (
            <li key={step} className="flex items-center gap-1.5">
              <span className="flex size-5 items-center justify-center rounded-full bg-gray-100 font-medium text-gray-700 dark:bg-gray-800 dark:text-gray-200">
                {index + 1}
              </span>
              {step}
            </li>
          ))}
      </ol>

      {postMayBeLive && (
        <p
          role="alert"
          className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-900/20 dark:text-amber-200"
        >
          <strong className="font-semibold">
            This post may already be live.
          </strong>{' '}
          We could not confirm whether it went out, so check {platform} before
          doing anything else. If the post is there, paste its address below to
          record it — do not post it again.
        </p>
      )}

      {failure && (
        <PublishFailureNotice
          notice={failure}
          platform={platform}
          retry="close this and retry"
          manual="post it by hand and record it below"
        />
      )}

      {strayInBody.length > 0 && (
        <p
          role="alert"
          className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200"
        >
          The text below still contains {strayInBody.join(', ')}. On {platform}{' '}
          the link belongs in the first comment, not the post — this text was
          written before that rule.{' '}
          {postMayBeLive
            ? 'If you do post it by hand, delete it from the text first and post the link as the first comment.'
            : 'Delete it from the text after pasting, and post the link as the first comment instead.'}
        </p>
      )}

      {checked && (checked.untagged.length > 0 || checked.removed > 0) && (
        <p className="rounded-lg border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-900/20 dark:text-sky-200">
          {checked.untagged.length > 0 && (
            <>
              {joinNames(checked.untagged)}{' '}
              {checked.untagged.length > 1 ? 'are' : 'is'} named in plain text
              below, not tagged. The tag no longer passes the check this post
              was approved with &mdash; most often because the speaker has asked
              not to be tagged since.{' '}
            </>
          )}
          {checked.removed > 0 &&
            (checked.removed === 1
              ? 'A tag of someone who is no longer a speaker here is replaced with “a speaker”.'
              : `${checked.removed} tags of people who are no longer speakers here are replaced with “a speaker”.`)}
        </p>
      )}

      {missingImages > 0 && (
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-900/20 dark:text-red-300"
        >
          {missingImages === 1
            ? 'An image this post was approved with is no longer on the post.'
            : `${missingImages} images this post was approved with are no longer on the post.`}{' '}
          Check the post before publishing by hand.
        </p>
      )}

      {photosHeld &&
        mediaCheck &&
        allImages.length > 0 &&
        'held' in mediaCheck && (
          <p
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-900/20 dark:text-red-300"
          >
            {PRIVATE_ALBUM_HANDOVER}
          </p>
        )}

      {photosHeld &&
        mediaCheck &&
        allImages.length > 0 &&
        'unavailable' in mediaCheck && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-900/20 dark:text-red-300"
          >
            <p className="min-w-0 flex-1">
              Could not re-check gallery albums.{' '}
              {onRetryCheck
                ? 'Check again before posting.'
                : 'Close this and open it again before posting.'}
            </p>
            {onRetryCheck && (
              <AdminButton variant="secondary" size="sm" onClick={onRetryCheck}>
                Check again
              </AdminButton>
            )}
          </div>
        )}

      {unchecked && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-900/20 dark:text-red-300"
        >
          <p className="min-w-0 flex-1">
            We could not check this post&apos;s tags just now, so its text is
            not shown: a speaker may have asked not to be tagged since it was
            approved.{' '}
            {onRetryCheck
              ? 'Check again before posting.'
              : 'Close this and open it again before posting.'}
          </p>
          {onRetryCheck && (
            <AdminButton variant="secondary" size="sm" onClick={onRetryCheck}>
              Check again
            </AdminButton>
          )}
        </div>
      )}

      {checking && (
        <p
          aria-hidden="true"
          className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-700 dark:border-gray-700 dark:bg-gray-800/50 dark:text-gray-300"
        >
          Checking this post&apos;s tags&hellip;
        </p>
      )}

      {!unchecked && !checking && (
        <Section
          title="Text"
          hint={[
            constraints ? `${copyLength} / ${constraints.maxLength}` : null,
            overBytes ? `${copyBytes} / ${constraints!.maxBytes} bytes` : null,
            linkAppended ? 'The link is added at the end.' : null,
            overLimit ? 'Shorten the text before posting.' : null,
          ]
            .filter(Boolean)
            .join(' · ')}
          hintTone={overLimit ? 'error' : 'muted'}
          action={<CopyButton value={copyText} label="Copy text" />}
        >
          <p className="text-sm break-words whitespace-pre-wrap text-gray-900 dark:text-gray-100">
            {body}
            {linkAppended && (
              <>
                {'\n\n'}
                <span className="text-brand-cloud-blue">{link}</span>
              </>
            )}
          </p>
        </Section>
      )}

      {tagByHand.length > 0 && (
        <Section title="Tag by hand">
          <p className="mb-2 text-sm text-gray-700 dark:text-gray-300">
            Type @ and the name in {platform}&apos;s composer, then pick them
            from the list. Pasting @Name does not tag.
          </p>
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {tagByHand.map((entry) => (
              <li
                key={entry.url}
                className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-2 first:pt-0 last:pb-0"
              >
                <a
                  href={entry.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-w-0 items-center gap-1 text-sm font-medium break-words text-gray-900 hover:text-brand-cloud-blue hover:underline dark:text-gray-100"
                >
                  {entry.name}
                  <ArrowTopRightOnSquareIcon className="size-3.5 shrink-0 text-gray-400" />
                </a>
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  {entry.kind === 'company' ? 'Company page' : 'Profile'}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {link && (
        <Section
          title="Link"
          hint={
            linkAsComment
              ? `Post it as the FIRST COMMENT on your ${platform} post — the link alone, nothing else. It is deliberately not in the text above.`
              : linkInBody
                ? `Part of the text above; ${platform} shows a preview from it.`
                : `Add it where ${platform} takes a link.`
          }
          hintTone={linkAsComment ? 'strong' : 'muted'}
          action={<CopyButton value={link} label="Copy link" />}
        >
          <a
            href={link}
            target="_blank"
            rel="noreferrer"
            className="inline-flex max-w-full items-center gap-1 text-sm break-all text-brand-cloud-blue hover:underline"
          >
            {link}
            <ArrowTopRightOnSquareIcon className="size-3.5 shrink-0" />
          </a>
          {longLink && longLink !== link && (
            <p className="mt-1 text-xs break-all text-gray-600 dark:text-gray-300">
              <span className="font-medium">Goes to </span>
              <span data-testid="manual-link-destination" className="font-mono">
                {longLink}
              </span>
            </p>
          )}
        </Section>
      )}

      {images.map((image, index) => (
        <Section
          key={`${image.key}-${index}`}
          title={images.length > 1 ? `Image ${index + 1}` : 'Image'}
          hint={
            aspect
              ? `Cropped to ${platform}'s ${aspect}:1 card.`
              : 'Shown as uploaded.'
          }
          action={
            image.downloadHref ? (
              <a
                href={image.downloadHref}
                download={image.filename}
                className={actionClass}
              >
                <ArrowDownTrayIcon className="size-4" />
                Save image
              </a>
            ) : null
          }
        >
          <div className="grid gap-4 sm:grid-cols-[minmax(0,14rem)_1fr]">
            <CroppedImage
              src={image.src}
              alt={image.alt}
              rect={image.rect}
              sourceAspect={image.sourceAspect}
              className="w-full max-w-56 rounded-lg bg-gray-100 dark:bg-gray-800"
            />
            <div className="min-w-0">
              <div className="mb-1 flex items-center justify-between gap-2">
                <p className="text-xs font-medium tracking-wide text-gray-500 uppercase">
                  Alt text
                </p>
                {image.alt.trim() && (
                  <CopyButton value={image.alt} label="Copy alt text" />
                )}
              </div>
              {image.alt.trim() ? (
                <p className="text-sm break-words text-gray-900 dark:text-gray-100">
                  {image.alt}
                </p>
              ) : (
                <p className="text-sm text-gray-400 italic">
                  No alt text on this image.
                </p>
              )}
            </div>
          </div>
        </Section>
      ))}

      {!done && galleryMedia && (
        <GalleryMediaSection media={galleryMedia} platform={platform} />
      )}

      {done ? (
        <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800 dark:border-green-900 dark:bg-green-900/20 dark:text-green-300">
          Posted
          {variant.publishResult?.url && (
            <>
              {': '}
              <a
                href={variant.publishResult.url}
                target="_blank"
                rel="noreferrer"
                className="break-all underline"
              >
                {variant.publishResult.url}
              </a>
            </>
          )}
        </div>
      ) : awaiting ? (
        <form
          noValidate
          onSubmit={submit}
          className="space-y-3 rounded-lg border border-amber-200 bg-amber-50/60 p-4 dark:border-amber-900 dark:bg-amber-900/10"
        >
          <label
            htmlFor="manual-post-url"
            className="block text-sm font-medium text-gray-800 dark:text-gray-100"
          >
            Address of the published post
            <span className="ml-0.5 text-red-500">*</span>
          </label>
          <input
            id="manual-post-url"
            type="url"
            inputMode="url"
            autoComplete="off"
            placeholder={postUrlExample(variant.platform)}
            value={url}
            onChange={(e) => {
              setUrl(e.target.value)
              if (urlIssue) setUrlIssue(null)
            }}
            aria-invalid={urlIssue ? true : undefined}
            aria-describedby={
              urlIssue || error ? 'manual-post-url-error' : undefined
            }
            className={inputClass}
          />
          {(urlIssue || error) && (
            <p
              id="manual-post-url-error"
              role="alert"
              className="text-sm text-red-600 dark:text-red-400"
            >
              {urlIssue ?? error}
            </p>
          )}
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs text-gray-500 dark:text-gray-400">
              Required: it is stored on the variant and completes it.
            </p>
            <AdminButton type="submit" color="brand" disabled={saving}>
              {saving ? 'Saving…' : 'Mark as posted'}
            </AdminButton>
          </div>
        </form>
      ) : (
        <p className="text-sm text-gray-500 dark:text-gray-400">
          This variant is {variant.status}. Marking it posted becomes possible
          once the cron has handed it over, or once it has failed.
        </p>
      )}
    </div>
  )
}

/**
 * The gallery's GIFs and videos, each with its ORIGINAL file to download and
 * its alt text to copy (assets spec §5). Nothing here goes into the post: the
 * organizer adds the file in the platform's composer.
 */
function GalleryMediaSection({
  media,
  platform,
}: {
  media: readonly GalleryMediaItem[] | 'error' | 'loading'
  platform: string
}) {
  const [all, setAll] = useState(false)
  // Said, so nobody posts before the GIFs and videos have had a chance to show.
  if (media === 'loading')
    return (
      <p className="text-sm text-gray-500 dark:text-gray-400">
        Looking for GIFs and videos in the gallery&hellip;
      </p>
    )
  if (media === 'error')
    return (
      <p className="text-sm text-gray-500 dark:text-gray-400">
        The gallery&apos;s GIFs and videos could not be loaded.
      </p>
    )
  if (media.length === 0) return null
  const shown = all ? media : media.slice(0, GALLERY_MEDIA_SHOWN)
  return (
    <Section
      title="GIFs and videos from the gallery"
      hint={`They can't be attached to a post yet. To use one, download the original and add it in ${platform}'s composer, with its alt text.`}
    >
      <ul className="divide-y divide-gray-100 dark:divide-gray-800">
        {shown.map((item) => (
          <li
            key={item.id}
            className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3 py-3 first:pt-1 last:pb-0 sm:grid-cols-[5.5rem_minmax(0,1fr)_auto]"
          >
            <span className="relative block aspect-square overflow-hidden rounded-md bg-gray-100 dark:bg-gray-800">
              {item.thumbnailSrc && (
                <img
                  src={item.thumbnailSrc}
                  alt=""
                  loading="lazy"
                  className="size-full object-cover"
                />
              )}
              <span className="absolute bottom-1 left-1 rounded bg-gray-900/80 px-1 text-[10px] font-semibold tracking-wide text-white uppercase">
                {item.kind === 'gif' ? 'GIF' : 'Video'}
              </span>
            </span>
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">
                {item.title}
              </p>
              <p className="truncate text-xs text-gray-500 dark:text-gray-400">
                {item.context}
              </p>
              <p className="mt-1 line-clamp-2 text-xs break-words text-gray-700 dark:text-gray-300">
                <span className="font-medium">Alt text: </span>
                {item.alt}
              </p>
            </div>
            <div className="col-span-2 flex flex-wrap items-start gap-2 sm:col-span-1 sm:flex-col sm:items-end">
              <a
                href={item.downloadUrl}
                download
                aria-label={`Download original ${item.kind === 'gif' ? 'GIF' : 'video'}: ${item.title}`}
                className={actionClass}
              >
                <ArrowDownTrayIcon className="size-4" />
                Download original
              </a>
              {item.alt.trim() && (
                <CopyButton
                  value={item.alt}
                  label={`Copy alt text of ${item.title}`}
                  text="Copy alt text"
                />
              )}
            </div>
          </li>
        ))}
      </ul>
      {media.length > shown.length && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="mt-2 text-xs font-medium text-brand-cloud-blue hover:underline focus-visible:outline-2 focus-visible:outline-brand-cloud-blue dark:text-blue-300"
        >
          Show all {media.length}
        </button>
      )}
    </Section>
  )
}

function Section({
  title,
  hint,
  hintTone = 'muted',
  action,
  children,
}: {
  title: string
  hint?: string
  hintTone?: 'muted' | 'strong' | 'error'
  action?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4 shadow-xs dark:border-gray-700 dark:bg-gray-900">
      <div className="mb-2 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-xs font-medium tracking-wide text-gray-500 uppercase">
            {title}
          </h3>
          {hint && (
            <p
              role={hintTone === 'error' ? 'alert' : undefined}
              className={clsx(
                'mt-0.5 text-xs',
                hintTone === 'error'
                  ? 'font-medium text-red-600 dark:text-red-400'
                  : hintTone === 'strong'
                    ? 'font-medium text-amber-700 dark:text-amber-400'
                    : 'text-gray-400 dark:text-gray-500',
              )}
            >
              {hint}
            </p>
          )}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

const actionClass =
  'inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-lg border border-gray-200 px-2.5 text-xs font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-cloud-blue dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800'

const inputClass =
  'block min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm shadow-xs focus:border-brand-cloud-blue focus:ring-1 focus:ring-brand-cloud-blue focus:outline-none aria-[invalid]:border-red-400 dark:border-gray-600 dark:bg-gray-700 dark:text-white'

/**
 * Writes `value` to the clipboard and confirms inline for a moment. When
 * the clipboard is unavailable (an insecure context, a denied permission)
 * the button says so instead of pretending.
 */
function CopyButton({
  value,
  label,
  text = label,
}: {
  value: string
  /** The accessible name. */
  label: string
  /** What the button says, when shorter than its name. */
  text?: string
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => setState('idle'), 1800)
    return () => clearTimeout(timer)
  }, [state])
  const copy = () => {
    const clipboard =
      typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (!clipboard) {
      setState('failed')
      return
    }
    clipboard.writeText(value).then(
      () => setState('copied'),
      () => setState('failed'),
    )
  }
  return (
    <button
      type="button"
      onClick={copy}
      aria-label={label}
      aria-live="polite"
      className={clsx(
        actionClass,
        state === 'copied' &&
          'border-green-300 text-green-700 dark:border-green-800 dark:text-green-300',
        state === 'failed' &&
          'border-red-300 text-red-700 dark:border-red-800 dark:text-red-300',
      )}
    >
      {state === 'copied' ? (
        <CheckIcon className="size-4" />
      ) : (
        <ClipboardDocumentIcon className="size-4" />
      )}
      {state === 'copied'
        ? 'Copied'
        : state === 'failed'
          ? 'Copy by hand'
          : text}
    </button>
  )
}
