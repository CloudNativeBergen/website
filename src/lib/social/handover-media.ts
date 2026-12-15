import { TAG_RECHECK_TIMEOUT_MS } from './publish-engine'
import type { SocialVariantStore } from './store'
import { withTimeout } from './with-timeout'
import type { SocialVariantEditorData } from './types'

/**
 * The copy-ready view's photo check (#2273): the same private-album read the
 * publish tick runs before a hand-over (#2268), run again as the organizer
 * opens the view, since the album may have turned private in the hours
 * since. FAIL CLOSED: a failed read hands over no photo.
 */
export async function withMediaCheck<T extends SocialVariantEditorData>(
  data: T,
  orgId: string | null,
  conferenceId: string,
  store: Pick<SocialVariantStore, 'privateAlbumAssets'>,
): Promise<T> {
  const v = data.variant
  if (v.status !== 'awaiting-manual' && v.status !== 'failed') return data
  const assetIds = [
    ...new Set(
      v.attachments.flatMap((a) => {
        const p = data.post.attachments.find((x) => x._key === a.source)
        return p ? [p.assetId] : []
      }),
    ),
  ]
  if (assetIds.length === 0) return { ...data, mediaCheck: null }
  try {
    // The tick's bound: a hung read must not hold the view open (or let it go).
    const held = await withTimeout(
      store.privateAlbumAssets(orgId, conferenceId, assetIds),
      TAG_RECHECK_TIMEOUT_MS,
      `Album re-check took longer than ${TAG_RECHECK_TIMEOUT_MS} ms`,
    )
    return { ...data, mediaCheck: held.size > 0 ? { held: true } : null }
  } catch (error) {
    console.error(`[social] hand-over album check failed for ${v._id}:`, error)
    return { ...data, mediaCheck: { unavailable: true } }
  }
}
