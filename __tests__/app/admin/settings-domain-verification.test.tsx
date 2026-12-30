/**
 * @vitest-environment node
 *
 * The /admin/settings page's domain card (#683, #1298): it server-renders what
 * `listConferenceDomainViews` answers for THIS conference — the same call the
 * router and system status make — so a regression to a call that drops the
 * workshop sign-in standing shows here. The card does not refetch for the
 * provider's `staleTime`, so what the page renders is what the organizer sees.
 *
 * Data modules are the boundary; the page's composition is real. The page is
 * not rendered to HTML: the element tree it returns is inspected.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const CONFERENCE = {
  _id: 'conference-1',
  title: 'CNDN 2026',
  domains: ['2026.cloudnativedays.no'],
  organization: { _ref: 'org-1', _type: 'reference' },
  ticketingProvider: 'checkin',
  organizers: [],
}

const settings = vi.hoisted(() => ({
  unavailable: false,
  options: undefined as undefined | { checkSettings?: boolean },
}))

vi.mock('@/lib/authz/page-guard', () => ({
  denyNonOrganizer: async () => null,
}))
vi.mock('@/lib/auth', () => ({ getAuthSession: async () => null }))
vi.mock('@/lib/conference/sanity', () => {
  const m = {
    getConferenceForCurrentDomain: async (options?: object) => {
      settings.options = options
      return {
        conference: CONFERENCE,
        domain: '2026.cloudnativedays.no',
        error: null,
        settingsUnavailable: settings.unavailable,
      }
    },
  }
  // The explicit schedule seams (#1772) read through the same mock.
  const withSchedule = (o: object = {}) =>
    (m.getConferenceForCurrentDomain as (o: object) => unknown)({
      ...o,
      schedule: true,
    })
  return {
    ...m,
    getEditableScheduleForCurrentDomain: withSchedule,
    getPublicScheduleForCurrentDomain: withSchedule,
  }
})
vi.mock('@/lib/system-status/checks', () => ({
  buildSystemChecks: async () => [],
}))
vi.mock('@/lib/settings/activation-server', () => ({
  resolveActivationChecklist: async () => ({ items: [], done: true }),
}))
vi.mock('@/lib/organization/sanity', () => ({
  getOrganizationById: async () => ({
    _id: 'org-1',
    name: 'CNDN',
    plan: 'pro',
  }),
  getAllOrganizations: async () => [],
}))
vi.mock('@/lib/features/platform', () => ({
  isPlatformOrgRequest: async () => false,
}))
vi.mock('@/lib/features/entitlements', () => ({
  listEntitledFeatures: () => [],
}))
vi.mock('@/lib/features/workshops', () => ({
  isWorkshopsEnabledForConference: async () => true,
}))

const VIEWS = [
  { hostname: '2026.cloudnativedays.no', workshopSignIn: { state: 'pending' } },
]
const listConferenceDomainViews = vi.fn<
  (conference: unknown) => Promise<typeof VIEWS>
>(async () => VIEWS)
vi.mock('@/lib/domain-verification', () => ({
  listConferenceDomainViews: (conference: unknown) =>
    listConferenceDomainViews(conference),
}))

const { default: AdminSettings } =
  await import('@/app/(admin)/admin/settings/page')
const { InfoCard } = await import('@/app/(admin)/admin/settings/settingsLayout')
const { DomainVerificationCard } =
  await import('@/components/admin/DomainVerificationCard')

/** Every element in the returned tree, without rendering components. */
function elementsOf(
  node: ReactNode,
): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elementsOf)
  if (!isValidElement<Record<string, unknown>>(node)) return []
  const own = Object.values(node.props).flatMap((value) =>
    isValidElement(value) || Array.isArray(value)
      ? elementsOf(value as ReactNode)
      : [],
  )
  return [node, ...own]
}

beforeEach(() => {
  vi.clearAllMocks()
  settings.unavailable = false
  settings.options = undefined
})

describe('/admin/settings — domain card', () => {
  it('renders exactly what listConferenceDomainViews answers for this conference', async () => {
    const page = await AdminSettings()

    expect(listConferenceDomainViews).toHaveBeenCalledTimes(1)
    expect(listConferenceDomainViews).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: 'conference-1',
        domains: ['2026.cloudnativedays.no'],
        organization: CONFERENCE.organization,
        ticketingProvider: 'checkin',
      }),
    )
    const cards = elementsOf(page).filter(
      (element) => element.type === DomainVerificationCard,
    )
    expect(cards).toHaveLength(1)
    expect(cards[0].props.initialDomains).toBe(VIEWS)
  })
})

describe('/admin/settings — settings that could not be loaded (#1997)', () => {
  const cards = async () =>
    elementsOf(await AdminSettings()).filter((e) => e.type === InfoCard)

  it('blocks the cards with settings that are saved to D1 only, no other', async () => {
    settings.unavailable = true
    const blocked = (await cards()).filter((c) => c.props.unavailable)
    expect(settings.options?.checkSettings).toBe(true)
    expect(blocked.map((c) => c.props.id).sort()).toEqual([
      'communication',
      'registration',
    ])
  })

  it('blocks nothing otherwise', async () => {
    expect((await cards()).filter((c) => c.props.unavailable)).toEqual([])
  })

  it('a blocked card renders the notice, without values or a way to edit', () => {
    const card = (unavailable: boolean) =>
      renderToStaticMarkup(
        <InfoCard
          title="Communication"
          icon={() => null}
          editUrl="https://studio.example.com/edit"
          action={<button>Edit</button>}
          unavailable={unavailable}
        >
          old@example.com
        </InfoCard>,
      )
    expect(card(false)).toMatch(/studio\.example\.com.*Edit.*old@example\.com/)
    expect(card(true)).toContain('could not be loaded. Reload the page')
    expect(card(true)).not.toMatch(/studio\.example|<button|old@example/)
  })
})
