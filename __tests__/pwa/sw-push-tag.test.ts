/**
 * @vitest-environment node
 *
 * A push can be sent twice (#2220). Runs the REAL `public/sw.js` in a sandbox:
 * the payload's `tag` must reach `showNotification`, where the browser replaces
 * a notification that has the same one.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { expect, it, vi } from 'vitest'

const source = readFileSync(join(__dirname, '../../public/sw.js'), 'utf8')

it('shows a push under the tag in its payload', async () => {
  const handlers: Record<string, (event: unknown) => void> = {}
  const showNotification = vi.fn(async () => {})
  vm.runInNewContext(source, {
    self: {
      addEventListener: (type: string, handler: (event: unknown) => void) => {
        handlers[type] = handler
      },
      registration: { showNotification },
      location: { origin: 'https://site.test' },
    },
    URL,
    console,
  })
  let shown: Promise<unknown> | undefined
  const payload = { title: 'New proposal', tag: 'proposal-submitted-talk-1' }
  handlers.push({
    data: { text: () => JSON.stringify(payload) },
    waitUntil: (promise: Promise<unknown>) => (shown = promise),
  })
  await shown
  expect(showNotification).toHaveBeenCalledWith(
    'New proposal',
    expect.objectContaining({ tag: 'proposal-submitted-talk-1' }),
  )
})
