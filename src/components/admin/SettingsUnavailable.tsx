import type { ReactNode } from 'react'

/**
 * Shown in place of an editor when the current values could not be read
 * (#1997). The values at hand may be old, and saving them would replace the
 * current ones.
 */
export function SettingsUnavailable({
  children = 'The current settings could not be loaded. Reload the page to edit them.',
}: {
  children?: ReactNode
}) {
  return (
    <p
      role="status"
      className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200"
    >
      {children}
    </p>
  )
}
