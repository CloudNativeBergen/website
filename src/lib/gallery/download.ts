import { galleryImageSrc } from '@/lib/sanity/client'
import type { GalleryImageWithSpeakers } from '@/lib/gallery/types'

/**
 * The stored photo in full resolution (no crop or resize), served as an
 * attachment with the asset's own extension. `q=100` because the CDN
 * re-encodes at quality 75 by default; the untouched file (`dlRaw`) needs a
 * token.
 */
export function downloadHref(img: GalleryImageWithSpeakers): string {
  if (img.imageUrl?.startsWith('https://')) {
    const ext = new URL(img.imageUrl).pathname.match(/\.(\w+)$/)?.[1] ?? 'jpg'
    return `${img.imageUrl}?dl=${encodeURIComponent(`photo-${img._id}.${ext}`)}&q=100`
  }
  // Same data-URI guard as the rendered image.
  return galleryImageSrc(img, { width: 1920 })
}
