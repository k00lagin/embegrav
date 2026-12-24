export interface PatchHunkLine {
  /** Zero-based index among content lines (' ', '-', '+') in this hunk. */
  index: number
  kind: ' ' | '-' | '+'
  /** 1-based line number in the old file, or null for additions. */
  oldLine: number | null
  /** 1-based line number in the new file, or null for deletions. */
  newLine: number | null
  /** Exact raw line text including its leading diff marker and line ending. */
  raw: string
  /** Exact "\ No newline at end of file\n" marker immediately following this line, if any. */
  noNewline: string
}

export interface PatchHunk {
  heading: string
  patch: string
  additions: number
  deletions: number
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: PatchHunkLine[]
}

export interface ParsedPatch {
  contentHeader: string
  isNewFile: boolean
  isDeletedFile: boolean
  hunks: PatchHunk[]
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@([^\n]*)\n/gm

function splitLinesPreserveEol(text: string): string[] {
  const result: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      result.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < text.length) result.push(text.slice(start))
  return result
}

function lineEol(raw: string): string {
  if (raw.endsWith('\r\n')) return '\r\n'
  if (raw.endsWith('\n')) return '\n'
  return '\n'
}

function stripEol(text: string): string {
  if (text.endsWith('\r\n')) return text.slice(0, -2)
  if (text.endsWith('\n')) return text.slice(0, -1)
  return text
}

/** Parse a single regular-file Git patch into structured hunks without altering line endings or EOF markers. */
export function parsePatch(patch: string): ParsedPatch | null {
  const starts = [...patch.matchAll(HUNK_HEADER_RE)]
  // A decoded legacy-encoding patch cannot be applied losslessly through the text API.
  if (
    patch.includes('\uFFFD') ||
    starts.length === 0 ||
    (patch.match(/^diff --git /gm) ?? []).length !== 1
  )
    return null
  const header = patch.slice(0, starts[0].index)
  // Renames, copies, symlinks and submodules need whole-file operations.
  if (/^(?:rename |copy )/m.test(header) || /\b(?:120000|160000)\b/.test(header)) return null
  // Staging content must not also stage an unrelated executable-bit change.
  const contentHeader = header.replace(/^(?:old mode|new mode) \d+\n/gm, '')
  const isNewFile =
    /^new file mode /m.test(contentHeader) || /^--- \/dev\/null\r?\n/m.test(contentHeader)
  const isDeletedFile =
    /^deleted file mode /m.test(contentHeader) || /^\+\+\+ \/dev\/null\r?\n/m.test(contentHeader)

  const hunks: PatchHunk[] = starts.map((match, index) => {
    const body = patch.slice(match.index, starts[index + 1]?.index ?? patch.length)
    const oldStart = Number(match[1])
    const oldCount = match[2] === undefined ? 1 : Number(match[2])
    const newStart = Number(match[3])
    const newCount = match[4] === undefined ? 1 : Number(match[4])
    const bodyAfterHeader = body.slice(match[0].length)
    const rawLines = splitLinesPreserveEol(bodyAfterHeader)
    const lines: PatchHunkLine[] = []
    let oldLine = oldStart
    let newLine = newStart
    let additions = 0
    let deletions = 0

    for (const raw of rawLines) {
      if (raw.length === 0) continue
      const prefix = raw[0]
      if (prefix === '\\') {
        const prev = lines[lines.length - 1]
        if (prev) prev.noNewline += raw
        continue
      }
      if (prefix === ' ') {
        lines.push({
          index: lines.length,
          kind: ' ',
          oldLine,
          newLine,
          raw,
          noNewline: '',
        })
        oldLine++
        newLine++
      } else if (prefix === '-') {
        lines.push({
          index: lines.length,
          kind: '-',
          oldLine,
          newLine: null,
          raw,
          noNewline: '',
        })
        oldLine++
        deletions++
      } else if (prefix === '+') {
        lines.push({
          index: lines.length,
          kind: '+',
          oldLine: null,
          newLine,
          raw,
          noNewline: '',
        })
        newLine++
        additions++
      }
    }

    return {
      heading: match[0].trimEnd(),
      patch: contentHeader + body,
      additions,
      deletions,
      oldStart,
      oldCount,
      newStart,
      newCount,
      lines,
    }
  })

  return { contentHeader, isNewFile, isDeletedFile, hunks }
}

/** Split a single regular-file Git patch without changing its line endings or EOF markers. */
export function splitPatchHunks(patch: string): PatchHunk[] {
  return parsePatch(patch)?.hunks ?? []
}

function rewritePathHeader(header: string, target: 'old' | 'new'): string {
  const lines = splitLinesPreserveEol(header)
  const sourcePrefix = target === 'old' ? '+++ ' : '--- '
  const targetPrefix = target === 'old' ? '--- ' : '+++ '
  const sourceLine = lines.find((line) => line.startsWith(sourcePrefix))
  if (!sourceLine) return header
  const rawPath = sourceLine.slice(4)
  const rewrittenPath =
    target === 'old'
      ? rawPath.startsWith('"b/')
        ? `"a/${rawPath.slice(3)}`
        : rawPath.startsWith('b/')
          ? `a/${rawPath.slice(2)}`
          : rawPath
      : rawPath.startsWith('"a/')
        ? `"b/${rawPath.slice(3)}`
        : rawPath.startsWith('a/')
          ? `b/${rawPath.slice(2)}`
          : rawPath
  return lines
    .filter(
      (line) =>
        !line.startsWith('new file mode ') &&
        !line.startsWith('deleted file mode ') &&
        !line.startsWith('index '),
    )
    .map((line) =>
      line.startsWith(`${targetPrefix}/dev/null`) ? `${targetPrefix}${rewrittenPath}` : line,
    )
    .join('')
}

/**
 * Build a standalone Git patch for a single hunk or a subset of changed lines within it.
 * Returns null if the patch/hunk is invalid or no changed lines were selected.
 */
export function buildHunkPatch(
  patch: string,
  hunkIndex: number,
  selectedLines: readonly number[] | undefined,
  reverse: boolean,
): string | null {
  const parsed = parsePatch(patch)
  if (
    !parsed ||
    !Number.isSafeInteger(hunkIndex) ||
    hunkIndex < 0 ||
    hunkIndex >= parsed.hunks.length
  )
    return null
  const hunk = parsed.hunks[hunkIndex]
  if (selectedLines === undefined) return hunk.patch

  const selected = new Set<number>()
  for (const idx of selectedLines) {
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= hunk.lines.length) return null
    const line = hunk.lines[idx]
    if (line.kind === '+' || line.kind === '-') selected.add(idx)
  }
  if (selected.size === 0) return null
  if (selected.size === hunk.additions + hunk.deletions) return hunk.patch

  let oldCount = 0
  let newCount = 0
  const out: string[] = []

  if (!reverse) {
    // Forward (stage): keep selected '-' and '+'; unselected '-' becomes context ' '; unselected '+' is omitted.
    const nextSelectedAddEol: (string | null)[] = Array.from(
      { length: hunk.lines.length },
      () => null,
    )
    let seenAddEol: string | null = null
    for (let i = hunk.lines.length - 1; i >= 0; i--) {
      nextSelectedAddEol[i] = seenAddEol
      const line = hunk.lines[i]
      if (line.kind === '+' && selected.has(line.index)) seenAddEol = lineEol(line.raw)
    }

    for (let i = 0; i < hunk.lines.length; i++) {
      const line = hunk.lines[i]
      if (line.kind === ' ') {
        out.push(line.raw, line.noNewline)
        oldCount++
        newCount++
      } else if (line.kind === '-') {
        if (selected.has(line.index)) {
          out.push(line.raw, line.noNewline)
          oldCount++
        } else if (line.noNewline && nextSelectedAddEol[i] !== null) {
          // Keeping an old EOF line without a trailing newline while adding lines after it
          // requires adding a newline to that preserved line in the index.
          out.push(line.raw, line.noNewline)
          oldCount++
          out.push(`+${stripEol(line.raw.slice(1))}${nextSelectedAddEol[i]}`)
          newCount++
        } else {
          out.push(` ${line.raw.slice(1)}`, line.noNewline)
          oldCount++
          newCount++
        }
      } else if (selected.has(line.index)) {
        out.push(line.raw, line.noNewline)
        newCount++
      }
    }
  } else {
    // Reverse (unstage via git apply --reverse): keep selected '+' and '-';
    // unselected '+' becomes context ' '; unselected '-' is omitted.
    const nextOldLineEol: (string | null)[] = Array.from({ length: hunk.lines.length }, () => null)
    let seenOldEol: string | null = null
    for (let i = hunk.lines.length - 1; i >= 0; i--) {
      nextOldLineEol[i] = seenOldEol
      const line = hunk.lines[i]
      if (
        line.kind === ' ' ||
        (line.kind === '+' && !selected.has(line.index)) ||
        (line.kind === '-' && selected.has(line.index))
      ) {
        seenOldEol = lineEol(line.raw)
      }
    }

    for (let i = 0; i < hunk.lines.length; i++) {
      const line = hunk.lines[i]
      if (line.kind === ' ') {
        out.push(line.raw, line.noNewline)
        oldCount++
        newCount++
      } else if (line.kind === '+') {
        if (selected.has(line.index)) {
          out.push(line.raw, line.noNewline)
          newCount++
        } else {
          out.push(` ${line.raw.slice(1)}`, line.noNewline)
          oldCount++
          newCount++
        }
      } else if (selected.has(line.index)) {
        if (line.noNewline && nextOldLineEol[i] !== null) {
          // Restoring a deleted EOF no-newline line before a kept line requires terminating it.
          out.push(`-${stripEol(line.raw.slice(1))}${nextOldLineEol[i]}`)
        } else {
          out.push(line.raw, line.noNewline)
        }
        oldCount++
      }
    }
  }

  let header = parsed.contentHeader
  if (parsed.isNewFile && reverse && oldCount > 0) {
    header = rewritePathHeader(header, 'old')
  } else if (parsed.isDeletedFile && !reverse && newCount > 0) {
    header = rewritePathHeader(header, 'new')
  }

  const oldStart = oldCount === 0 ? 0 : hunk.oldStart > 0 ? hunk.oldStart : 1
  const newStart = newCount === 0 ? 0 : hunk.newStart > 0 ? hunk.newStart : 1
  return `${header}@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${out.join('')}`
}

export interface LineRangeSelection {
  start: number
  end: number
  side?: 'deletions' | 'additions'
  endSide?: 'deletions' | 'additions'
}

/** Find the single changed PatchHunkLine index for a hovered/clicked (side, lineNumber). */
export function findChangedHunkLine(
  hunk: PatchHunk,
  lineNumber: number,
  side: 'deletions' | 'additions',
): number | null {
  const kind = side === 'deletions' ? '-' : '+'
  const line = hunk.lines.find((entry) =>
    side === 'deletions'
      ? entry.kind === kind && entry.oldLine === lineNumber
      : entry.kind === kind && entry.newLine === lineNumber,
  )
  return line ? line.index : null
}

/** Map a selected line range (in unified or split view) to sorted changed PatchHunkLine indices. */
export function resolveSelectedHunkLines(
  hunk: PatchHunk,
  range: LineRangeSelection | null,
  diffStyle: 'unified' | 'split',
): number[] {
  if (!range) return []
  const startSide = range.side ?? 'additions'
  const endSide = range.endSide ?? startSide

  if (diffStyle === 'unified') {
    const findUnified = (lineNumber: number, side: 'deletions' | 'additions'): number => {
      const exact = hunk.lines.findIndex((l) =>
        side === 'deletions'
          ? l.kind === '-' && l.oldLine === lineNumber
          : l.kind === '+' && l.newLine === lineNumber,
      )
      if (exact >= 0) return exact
      return hunk.lines.findIndex((l) =>
        side === 'deletions' ? l.oldLine === lineNumber : l.newLine === lineNumber,
      )
    }
    const a = findUnified(range.start, startSide)
    const b = findUnified(range.end, endSide)
    if (a < 0 || b < 0) return []
    const lo = Math.min(a, b)
    const hi = Math.max(a, b)
    const indices: number[] = []
    for (let i = lo; i <= hi; i++) {
      if (hunk.lines[i].kind !== ' ') indices.push(hunk.lines[i].index)
    }
    return indices
  }

  // Split view pairs consecutive deletion and addition runs side-by-side, matching @pierre/diffs.
  const splitRows: { left: PatchHunkLine | null; right: PatchHunkLine | null }[] = []
  for (let i = 0; i < hunk.lines.length;) {
    const line = hunk.lines[i]
    if (line.kind === ' ') {
      splitRows.push({ left: line, right: line })
      i++
      continue
    }
    const deletions: PatchHunkLine[] = []
    const additions: PatchHunkLine[] = []
    while (i < hunk.lines.length && hunk.lines[i].kind === '-') deletions.push(hunk.lines[i++])
    while (i < hunk.lines.length && hunk.lines[i].kind === '+') additions.push(hunk.lines[i++])
    const rows = Math.max(deletions.length, additions.length)
    for (let k = 0; k < rows; k++) {
      splitRows.push({ left: deletions[k] ?? null, right: additions[k] ?? null })
    }
  }

  const findSplit = (lineNumber: number, side: 'deletions' | 'additions'): number =>
    splitRows.findIndex((row) =>
      side === 'deletions' ? row.left?.oldLine === lineNumber : row.right?.newLine === lineNumber,
    )

  const a = findSplit(range.start, startSide)
  const b = findSplit(range.end, endSide)
  if (a < 0 || b < 0) return []
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)
  const selected = new Set<number>()
  for (let i = lo; i <= hi; i++) {
    const row = splitRows[i]
    if (row.left && row.left.kind === '-') selected.add(row.left.index)
    if (row.right && row.right.kind === '+') selected.add(row.right.index)
  }
  return [...selected].sort((x, y) => x - y)
}
