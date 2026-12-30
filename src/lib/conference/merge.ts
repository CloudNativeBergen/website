import 'server-only'
import { findOutboundOrigin } from '@/lib/conference/baseUrl'
import {
  mergeKonfApiConference,
  mergeTicketSetup,
  rolloutFlags,
} from '@/lib/conference/konf-api'
import type { Conference } from '@/lib/conference/types'

/** The fields a server-side Sanity conference row needs to be merged. */
export type ConferenceCandidate = {
  _id: string
  domains?: readonly string[] | null
  organization?: { _ref: string } | null
}

/**
 * Merge the D1-owned fields over a Sanity conference row when its tenant has
 * `apiRead`. The host comes from the row's own `domains[]`, never from a
 * request. Any error leaves the Sanity row untouched.
 *
 * `ticketSetup` also merges the members-only ticket setup from D1
 * (`mergeTicketSetup`, #2080). Server-side readers only: never for a row that
 * reaches a public page. It also merges the phase 2 members-only settings
 * (registration links, Slack channels and invites, #2038).
 *
 * `settings` merges only those phase 2 members-only settings, and only the
 * keys the row already has (the caller projected them): for server-side
 * readers of a narrow projection.
 *
 * `onFallback` is called when the row, or the members-only part of it, still
 * holds Sanity's values because D1 was not read. It is a callback so that
 * nothing about it can end up on a conference a page or a cache gets. A caller
 * that writes the values back asks {@link settingsFrozen} next.
 */
export type MergeOptions = {
  ticketSetup?: boolean
  settings?: boolean
  onFallback?: () => void
}

export async function mergeConference<T extends ConferenceCandidate>(
  conf: T,
  { ticketSetup = false, settings = false, onFallback }: MergeOptions = {},
): Promise<T> {
  try {
    const origin = findOutboundOrigin(conf)
    if (!origin) {
      onFallback?.()
      return conf
    }
    const host = new URL(origin).host
    const flags = await rolloutFlags(host, {
      _id: conf._id,
      organization: conf.organization ?? undefined,
    })
    if (!flags.apiRead) {
      onFallback?.()
      return conf
    }
    const merged = await mergeKonfApiConference(
      host,
      conf as unknown as Conference,
      onFallback,
    )
    if (ticketSetup)
      return (await mergeTicketSetup(host, merged, {
        onFallback,
      })) as unknown as T
    if (settings)
      return (await mergeTicketSetup(host, merged, {
        settingsOnly: true,
        onFallback,
      })) as unknown as T
    return merged as unknown as T
  } catch (err) {
    console.warn(
      `[conference/merge] falling back to Sanity for ${conf._id}:`,
      (err as Error).message,
    )
    onFallback?.()
    return conf
  }
}

/**
 * Whether Sanity's copy of the moved settings may be an old one (#1997): the
 * tenant saves them to D1 only, or that cannot be told now. The same answer a
 * save gets (`isD1WriteTenant`). Ask it only after `onFallback`: then those
 * values must not be offered for editing or copied. `requestHost` is asked
 * about when the row has no usable domain of its own.
 */
export async function settingsFrozen(
  conf: ConferenceCandidate,
  requestHost: string | null = null,
): Promise<boolean> {
  try {
    const origin = findOutboundOrigin(conf)
    const flags = await rolloutFlags(
      origin ? new URL(origin).host : requestHost,
      { _id: conf._id, organization: conf.organization ?? undefined },
      { verify: true },
    )
    return flags.d1Write || flags.unverified === true
  } catch {
    return true
  }
}

export function mergeConferences<T extends ConferenceCandidate>(
  conferences: readonly T[],
  options: MergeOptions = {},
): Promise<T[]> {
  return Promise.all(conferences.map((c) => mergeConference(c, options)))
}

const isDate = (d: unknown): d is string =>
  typeof d === 'string' &&
  /^\d{4}-\d{2}-\d{2}/.test(d) &&
  !Number.isNaN(Date.parse(d))

/**
 * The end date a DELETING job may use: the later of Sanity's and D1's. A
 * later end date means a later cutoff, so D1 can only ever delay a purge,
 * never widen it. A missing or unparsable D1 date falls back to Sanity.
 */
export function purgeEndDate(
  sanity: string | null | undefined,
  merged: unknown,
): string | null | undefined {
  if (!isDate(merged)) return sanity
  if (!isDate(sanity)) return sanity
  // Date part only: purge cutoffs compare `YYYY-MM-DD` strings.
  return merged.slice(0, 10) > sanity.slice(0, 10)
    ? merged.slice(0, 10)
    : sanity
}

/**
 * The end date a GATE (proposal editing open or closed) may use: the earlier
 * of Sanity's and D1's. D1 can only close editing sooner, never reopen it. A
 * missing or unparsable D1 date falls back to Sanity.
 */
export function gateEndDate(
  sanity: string | null | undefined,
  merged: unknown,
): string | null | undefined {
  if (!isDate(merged)) return sanity
  if (!isDate(sanity)) return merged
  return merged.slice(0, 10) < sanity.slice(0, 10) ? merged : sanity
}
