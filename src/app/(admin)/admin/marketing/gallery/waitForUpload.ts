/**
 * Polls until the gallery's TOTAL count has grown by `uploaded`, or gives up
 * after `maxAttempts`. Compares the total, never the page length: a full page
 * (50) can never grow, so the old check always ran out its attempts.
 */
export async function waitForUpload({
  startTotal,
  uploaded,
  fetchTotal,
  maxAttempts = 10,
  delayMs = 500,
}: {
  startTotal: number
  uploaded: number
  fetchTotal: () => Promise<number>
  maxAttempts?: number
  delayMs?: number
}): Promise<boolean> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    if ((await fetchTotal()) >= startTotal + uploaded) return true
  }
  return false
}
