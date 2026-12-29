// Portable Text <-> plain text: the API's `abstract` speaks paragraphs, the
// document stores blocks. `mergeText` writes an edited abstract back into the
// stored blocks, so headings, lists, bold and links survive (#2120).
type Row = Record<string, unknown>
export type Blocks = Row[]

const isObj = (v: unknown): v is Row =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const list = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(isObj) : [])
const spanText = (c: Row) => (typeof c.text === 'string' ? c.text : '')
const blockText = (b: Row) =>
  b._type === 'block' ? list(b.children).map(spanText).join('') : ''

export const key = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12)
const plainSpan = (text: string): Row => ({
  _type: 'span',
  _key: key(),
  text,
  marks: [],
})
const plainBlock = (text: string): Row => ({
  _type: 'block',
  _key: key(),
  style: 'normal',
  markDefs: [],
  children: [plainSpan(text)],
})

export const toText = (v: unknown) =>
  list(v)
    .filter((b) => b._type === 'block')
    .map(blockText)
    .join('\n\n')
    .trim() || null

const BLANK_LINE = /\n\s*\n/
/** A text's paragraphs; line endings do not count as a difference. */
export const paragraphs = (text: string) =>
  text
    .replace(/\r\n?/g, '\n')
    .split(BLANK_LINE)
    .map((p) => p.trim())
    .filter(Boolean)
export const toBlocks = (text: string): Blocks =>
  paragraphs(text).map(plainBlock)

/**
 * The one href rule, for reading and writing. Refused: every scheme but the
 * four below (so `javascript:`, `data:`, `vbscript:` and any unknown one) and
 * `//host`, which poses as a site path. A link the site shows as dead, such as
 * `www.example.org`, passes: the site's form saves back what it read, so a
 * link dropped here is lost. A dot before the colon is a host with a port.
 * Whitespace and control characters go first and `\` counts as `/`, as in a
 * browser.
 */
function safeHref(v: unknown): boolean {
  if (typeof v !== 'string') return false
  const href = v.replace(/[\s\p{Cc}]/gu, '').replace(/\\/g, '/')
  const scheme = /^([^/?#:]*):/.exec(href)?.[1]
  return scheme === undefined
    ? !href.startsWith('//')
    : /^(https?|mailto|tel)$|\./i.test(scheme)
}

/**
 * Stored blocks as the API may show them. The site and Studio write without
 * the API's validation, so a link with an unsafe href is dropped here and its
 * text kept. Never throws: old content must stay readable.
 */
export function readBlocks(v: unknown): Blocks | null {
  if (!Array.isArray(v)) return null
  return list(v).map((b) => {
    const bad = new Set(
      list(b.markDefs)
        .filter((d) => (d._type === 'link' || 'href' in d) && !safeHref(d.href))
        .map((d) => d._key),
    )
    if (!bad.size) return b
    return {
      ...b,
      markDefs: list(b.markDefs).filter((d) => !bad.has(d._key)),
      children: list(b.children).map((c) =>
        Array.isArray(c.marks)
          ? { ...c, marks: c.marks.filter((m) => !bad.has(m)) }
          : c,
      ),
    }
  })
}

/** JSON with sorted keys: equal content compares equal in any key order. */
export const canonical = (v: unknown): string =>
  JSON.stringify(v, (_, x) =>
    isObj(x)
      ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : x,
  )

// shortcut: past this many cells the changed middle is not aligned (it is
// rewritten plain); use a linear-space diff if abstracts ever grow that long.
const MAX_CELLS = 250_000
// shortcut: a larger stored description (as JSON) is replaced by plain
// paragraphs, not merged; raise it if real abstracts ever come near.
const MAX_STORED = 50_000

/**
 * Index pairs, in order: as many equal ones (score 1) as possible, then the
 * highest total score. A score of 0 never pairs.
 */
function align(
  n: number,
  m: number,
  score: (i: number, j: number) => number,
): [number, number][] {
  let start = 0
  while (start < n && start < m && score(start, start) === 1) start++
  let end = 0
  while (
    end < n - start &&
    end < m - start &&
    score(n - 1 - end, m - 1 - end) === 1
  )
    end++
  const pairs = Array.from({ length: start }, (_, i): [number, number] => [
    i,
    i,
  ])
  const [rows, cols] = [n - start - end, m - start - end]
  if (rows * cols <= MAX_CELLS) {
    const w = cols + 1
    // One equal pair outweighs every partial one together.
    const equal = Math.min(rows, cols) + 1
    const best = new Float64Array((rows + 1) * w)
    for (let i = rows - 1; i >= 0; i--)
      for (let j = cols - 1; j >= 0; j--) {
        const s = score(start + i, start + j)
        const v = s === 1 ? equal : s
        best[i * w + j] = Math.max(
          best[(i + 1) * w + j],
          best[i * w + j + 1],
          v && v + best[(i + 1) * w + j + 1],
        )
      }
    for (let i = 0, j = 0; i < rows && j < cols;) {
      const here = best[i * w + j]
      if (here === best[(i + 1) * w + j]) i++
      else if (here === best[i * w + j + 1]) j++
      else pairs.push([start + i++, start + j++])
    }
  }
  for (let e = end; e > 0; e--) pairs.push([n - e, m - e])
  return pairs
}

/**
 * Replaces characters `from`..`to` of a block's text. The new text takes the
 * marks of the span it falls inside; at an edge it never extends a link, and
 * a change across several spans comes out unmarked.
 */
function splice(b: Row, from: number, to: number, insert: string): Row {
  const linkKeys = new Set(list(b.markDefs).map((d) => d._key))
  let at = 0
  const spans = list(b.children).map((c) => {
    const start = at
    at += spanText(c).length
    return { c, start, end: at }
  })
  const marks = (c: Row) => (Array.isArray(c.marks) ? c.marks : [])
  const around = spans.filter(
    (x) => x.c._type === 'span' && x.start <= from && to <= x.end,
  )
  const host =
    around.find((x) => from < to || (x.start < from && from < x.end)) ??
    around.find((x) => !marks(x.c).length) ??
    around.find((x) => !marks(x.c).some((m) => linkKeys.has(m)))
  const children: Row[] = []
  let placed = !insert || !!host
  for (const x of spans) {
    if (!placed && x.start >= from) {
      children.push(plainSpan(insert))
      placed = true
    }
    const old = spanText(x.c)
    const text =
      old.slice(0, Math.max(0, from - x.start)) +
      (x === host ? insert : '') +
      old.slice(Math.max(0, to - x.start))
    if (text === old) children.push(x.c)
    else if (text) children.push({ ...x.c, text })
  }
  if (!placed) children.push(plainSpan(insert))
  return { ...b, children }
}

// A word; in a script written without spaces, one character.
const WORD =
  /(?:(?![\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Laoo}\p{scx=Khmr}\p{scx=Mymr}])[\p{L}\p{N}])+|[\p{L}\p{N}]/u
const WORDS = new RegExp(WORD, 'gu')
// Words, whitespace runs and single code points (`u`: never half an emoji).
const TOKENS = new RegExp(`${WORD.source}|\\s+|.`, 'gu')
const tokens = (t: string) => t.match(TOKENS) ?? []

/** The block with its text changed word by word to `text`. */
function rewrite(b: Row, text: string): Row {
  const a = tokens(blockText(b))
  const z = tokens(text)
  const offset = [0]
  for (const t of a) offset.push(offset.at(-1)! + t.length)
  const edits: [number, number, string][] = []
  let i = 0
  let j = 0
  const same = align(a.length, z.length, (x, y) => (a[x] === z[y] ? 1 : 0))
  for (const [x, y] of [...same, [a.length, z.length]]) {
    if (x > i || y > j)
      edits.push([offset[i], offset[x], z.slice(j, y).join('')])
    i = x + 1
    j = y + 1
  }
  // From the end, so earlier offsets stay valid.
  return edits.reduceRight((acc, e) => splice(acc, ...e), b)
}

const words = (t: string) => new Set(t.toLowerCase().match(WORDS) ?? [])
/** 1 for equal text; else the share of words in common, 0 below a half. */
const similarity = (a: string, b: string, wa: Set<string>, wb: Set<string>) => {
  if (a === b) return 1
  // Through the smaller set: a huge stored paragraph is scored many times.
  const [few, many] = wa.size < wb.size ? [wa, wb] : [wb, wa]
  let common = 0
  for (const w of few) if (many.has(w)) common++
  const share = (2 * common) / (wa.size + wb.size || 1)
  // Equal words in another order or punctuation is still an edit.
  return share < 0.5 ? 0 : Math.min(share, 0.99)
}

/**
 * The stored blocks with their text changed to `text`. A paragraph that did
 * not change keeps its block as stored; an edited one keeps its style, list
 * and the marks outside the edit; a new one is a plain paragraph. Blocks the
 * plain text does not show (empty ones, images) stay where they are. The
 * caller caps `text`; `MAX_STORED` caps the other side of the work.
 */
export function mergeText(stored: Blocks, text: string): Blocks {
  if (JSON.stringify(stored).length > MAX_STORED) return toBlocks(text)
  const next = paragraphs(text)
  let before = 0
  // A stored block can hold blank lines, which the client sees as several
  // paragraphs: one unit while they stand unchanged, else split into blocks.
  const units = stored.flatMap((b): { b: Row; text: string }[] => {
    const parts = paragraphs(blockText(b))
    const whole = { b, text: parts.join('\n\n') }
    if (parts.length < 2) {
      before += parts.length
      return [whole]
    }
    // The same paragraphs can stand elsewhere too: prefer this block's place.
    const places = next.flatMap((_, i) =>
      parts.every((p, k) => next[i + k] === p) ? [i] : [],
    )
    const at = places.find((i) => i >= before) ?? places.at(-1)
    if (at !== undefined) {
      next.splice(at, parts.length, whole.text)
      before++
      return [whole]
    }
    before += parts.length
    const full = blockText(b)
    let from = 0
    const cuts = [...full.matchAll(/\r?\n\s*\n/g)].map((m) => {
      const cut = [from, m.index]
      from = m.index + m[0].length
      return cut
    })
    return [...cuts, [from, full.length]]
      .filter(([x, y]) => full.slice(x, y).trim())
      .map(([x, y], i) => ({
        b: {
          ...splice(splice(b, y, full.length, ''), 0, x, ''),
          ...(i && { _key: key() }),
        },
        text: paragraphs(full.slice(x, y)).join('\n\n'),
      }))
  })
  const shown = units.filter((u) => u.text)
  const was = shown.map((u) => words(u.text))
  const now = next.map(words)
  const score = (i: number, j: number) =>
    similarity(shown[i].text, next[j], was[i], now[j])
  // Equally many unmatched on both sides of a gap: rewritten one by one.
  const target = new Map<Row, number>()
  let i = 0
  let j = 0
  for (const [x, y] of [
    ...align(shown.length, next.length, score),
    [shown.length, next.length],
  ]) {
    if (x - i === y - j) while (i < x) target.set(shown[i++].b, j++)
    if (x < shown.length) target.set(shown[x].b, y)
    i = x + 1
    j = y + 1
  }
  const out: Blocks = []
  let done = 0
  for (const u of units) {
    if (!u.text) {
      out.push(u.b)
      continue
    }
    const to = target.get(u.b)
    if (to === undefined) continue
    while (done < to) out.push(plainBlock(next[done++]))
    done++
    if (next[to] === u.text) out.push(u.b)
    else if (similarity(u.text, next[to], words(u.text), now[to]))
      out.push(rewrite(u.b, next[to]))
    // Another text altogether: the paragraph's style and list, no old marks.
    else out.push({ ...u.b, markDefs: [], children: [plainSpan(next[to])] })
  }
  while (done < next.length) out.push(plainBlock(next[done++]))
  return out
}
