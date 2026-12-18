import type { BadgeType } from './types'
import BadgeGraphics from './graphics/2025'
import { PLATFORM_NAME } from '@/lib/branding/platform'

const COLORS = {
  aqua: '#06B6D4',
  cloudBlue: '#1D4ED8',
  skyMist: '#E0F2FE',
  darkBlue: '#032B45',
  white: '#FFFFFF',
} as const

export interface BadgeSVGOptions {
  conferenceTitle: string
  conferenceYear: string
  conferenceDate: string
  badgeType: BadgeType
  centerGraphicSvg?: string
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function generateBadgeSVG(options: BadgeSVGOptions): string {
  const { conferenceTitle, conferenceDate, badgeType, centerGraphicSvg } =
    options

  const badgeTypeText = badgeType === 'speaker' ? 'SPEAKER' : 'ORGANIZER'
  // The year is already shown on the bottom arc (e.g. "OKTOBER 2026"), so strip
  // any trailing 4-digit year from the title to prevent top-arc text overflow.
  const rawTitle = (conferenceTitle || PLATFORM_NAME)
    .replace(/\s+\d{4}\s*$/, '')
    .trim()
  const topText = escapeXml(rawTitle.toUpperCase())
  // Scale top-arc font size down for longer conference titles so first/last
  // characters never clip past the 180-degree topArc path (~1131px length).
  const topFontSize =
    rawTitle.length > 20
      ? Math.max(52, Math.floor((76 * 20) / rawTitle.length))
      : 76
  const bottomText = escapeXml(conferenceDate.toUpperCase())

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg viewBox="0 0 920 920" fill="none" xmlns="http://www.w3.org/2000/svg" style="width: 100%; height: auto;">
  <defs>
    <path id="topArc" d="M 100,470 A 360,360 0 0,1 820,470" />
    <path id="bottomArc" d="M 140,670 A 360,360 0 0,0 780,670" />
  </defs>

  <circle cx="460" cy="460" r="460" fill="${COLORS.aqua}"/>
  <circle cx="459.5" cy="460.5" r="378.5" stroke="${COLORS.darkBlue}" stroke-width="130"/>
  <circle cx="460" cy="460" r="297" fill="${COLORS.skyMist}"/>

  <g transform="translate(195, 180)">
    ${centerGraphicSvg || BadgeGraphics}
  </g>

  <path d="M913 540.375C901.705 604.473 877.138 663.994 842.238 716H77.7617C42.4314 663.352 17.6905 603.003 6.58789 538H913V540.375Z" fill="${COLORS.cloudBlue}"/>

  <text font-family="Arial, sans-serif" font-size="${topFontSize}" font-weight="bold" fill="${COLORS.white}" letter-spacing="1">
    <textPath href="#topArc" startOffset="50%" text-anchor="middle">
      ${topText}
    </textPath>
  </text>

  <text x="460" y="635" font-family="Arial, sans-serif" font-size="115" font-weight="bold" fill="${COLORS.white}" text-anchor="middle" dominant-baseline="middle">
    ${badgeTypeText}
  </text>

  <text font-family="Arial, sans-serif" font-size="70" font-weight="600" fill="${COLORS.aqua}" letter-spacing="0">
    <textPath href="#bottomArc" startOffset="50%" text-anchor="middle">
      ${bottomText}
    </textPath>
  </text>
</svg>`

  return svg
}
