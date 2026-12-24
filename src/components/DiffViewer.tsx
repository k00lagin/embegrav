import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  File,
  PatchDiff,
  type FileDiffOptions,
  type FileOptions,
  type SelectedLineRange,
} from '@pierre/diffs/react'
import type { ChangedFile } from '@shared/types'
import {
  findChangedHunkLine,
  resolveSelectedHunkLines,
  splitPatchHunks,
  type PatchHunk,
} from '@shared/patch'
import type { RepoActions } from '@/hooks/useRepoActions'
import { api } from '@/api'
import { useTheme } from '@/theme/ThemeProvider'
import { shikiThemeFor } from '@/theme/vscode'
import { ChangedFilesTree } from './ChangedFilesTree'
import { ContextMenu, type ContextMenuState } from './ContextMenu'
import { createFileMenu, withWorkingFile } from './fileMenu'
import IconChevronDown from '~icons/lucide/chevron-down'
import IconPanelRight from '~icons/lucide/panel-right'
import IconCheck from '~icons/lucide/check'
import IconX from '~icons/lucide/x'
import IconColumns2 from '~icons/lucide/columns-2'
import IconRows3 from '~icons/lucide/rows-3'
import IconWrapText from '~icons/lucide/wrap-text'
import IconLoader from '~icons/lucide/loader-circle'
import IconCircleAlert from '~icons/lucide/circle-alert'
import IconRotateCw from '~icons/lucide/rotate-cw'
import IconPlus from '~icons/lucide/plus'
import IconMinus from '~icons/lucide/minus'

export interface DiffTarget {
  file: ChangedFile
  /** Revision (hash) or pseudo revision: 'EMPTY' | 'HEAD' | 'INDEX' */
  from: string
  /** Revision (hash) or pseudo revision: 'WORKING' | 'INDEX' */
  to: string
  /** Human readable description of what is being compared */
  label: string
  /** Open a complete file instead of its patch. */
  view?: 'before' | 'after' | 'working'
  /** Other files in the same commit, comparison or staging section. */
  siblings?: DiffTarget[]
  workingComparison?: boolean
}

interface Props {
  repo: string
  target: DiffTarget
  diffStyle: 'unified' | 'split'
  onDiffStyleChange: (s: 'unified' | 'split') => void
  onClose: () => void
  actions?: Pick<RepoActions, 'run' | 'isRunning'> & Partial<Pick<RepoActions, 'copy'>>
  canReveal?: boolean
  onRevealPath?: (path: string) => void
  version?: number
}

const STATUS_LABEL: Record<string, string> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  T: 'Type changed',
  U: 'Conflict',
  '?': 'Untracked',
}

const HUNK_PATCH_UNSAFE_CSS = `[data-separator='simple'] { display: none; }`

function formatLineActionLabel(action: 'stageHunk' | 'unstageHunk', count: number): string {
  const verb = action === 'stageHunk' ? 'Stage' : 'Unstage'
  return count === 1 ? `${verb} line` : `${verb} ${count} lines`
}

interface HunkSectionProps {
  hunk: PatchHunk
  index: number
  hunkAction: 'stageHunk' | 'unstageHunk'
  diffStyle: 'unified' | 'split'
  baseOptions: FileDiffOptions<undefined, undefined>
  selectedRange: SelectedLineRange | null
  disabled: boolean
  busyHunk: boolean
  busyLines: boolean
  onSelectRange: (index: number, range: SelectedLineRange | null) => void
  onApplyHunk: (index: number) => void
  onApplyLines: (index: number, lines: number[]) => void
}

function HunkSection({
  hunk,
  index,
  hunkAction,
  diffStyle,
  baseOptions,
  selectedRange,
  disabled,
  busyHunk,
  busyLines,
  onSelectRange,
  onApplyHunk,
  onApplyLines,
}: HunkSectionProps) {
  const [hoveredLineIndex, setHoveredLineIndex] = useState<number | null>(null)
  const selectedLineIndices = useMemo(
    () => resolveSelectedHunkLines(hunk, selectedRange, diffStyle),
    [hunk, selectedRange, diffStyle],
  )
  const verb = hunkAction === 'stageHunk' ? 'Stage' : 'Unstage'
  const hunkOptions = useMemo<FileDiffOptions<undefined, undefined>>(
    () => ({
      ...baseOptions,
      hunkSeparators: 'simple',
      loadDiffFiles: undefined,
      unsafeCSS: HUNK_PATCH_UNSAFE_CSS,
      enableLineSelection: true,
      enableGutterUtility: true,
      lineHoverHighlight: 'both',
      onLineSelected: (range) => onSelectRange(index, range),
      onLineEnter: (props) => {
        if (props.lineType === 'change-addition' || props.lineType === 'change-deletion') {
          const lineIdx = findChangedHunkLine(hunk, props.lineNumber, props.annotationSide)
          setHoveredLineIndex(lineIdx)
        } else {
          setHoveredLineIndex(null)
        }
      },
      onLineLeave: () => setHoveredLineIndex(null),
    }),
    [baseOptions, hunk, index, onSelectRange],
  )

  const renderGutterUtility = useCallback(
    (getHoveredLine: () => { lineNumber: number; side: 'deletions' | 'additions' } | undefined) => {
      if (selectedLineIndices.length > 0) {
        const label = formatLineActionLabel(hunkAction, selectedLineIndices.length)
        return (
          <button
            type="button"
            className="diff-gutter-action"
            title={label}
            aria-label={`Quick ${label.toLowerCase()} in hunk ${index + 1}`}
            disabled={disabled}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              onApplyLines(index, selectedLineIndices)
            }}
          >
            {hunkAction === 'stageHunk' ? (
              <IconPlus className="w-3 h-3" />
            ) : (
              <IconMinus className="w-3 h-3" />
            )}
          </button>
        )
      }
      if (hoveredLineIndex === null) return null
      const label = `${verb} line`
      return (
        <button
          type="button"
          className="diff-gutter-action"
          title={label}
          aria-label={`Quick ${label.toLowerCase()} in hunk ${index + 1}`}
          disabled={disabled}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            const hovered = getHoveredLine()
            const targetIdx = hovered
              ? findChangedHunkLine(hunk, hovered.lineNumber, hovered.side)
              : hoveredLineIndex
            if (targetIdx !== null) onApplyLines(index, [targetIdx])
          }}
        >
          {hunkAction === 'stageHunk' ? (
            <IconPlus className="w-3 h-3" />
          ) : (
            <IconMinus className="w-3 h-3" />
          )}
        </button>
      )
    },
    [disabled, hoveredLineIndex, hunk, hunkAction, index, onApplyLines, selectedLineIndices, verb],
  )

  const lineActionText = formatLineActionLabel(hunkAction, selectedLineIndices.length)
  return (
    <section aria-label={`Hunk ${index + 1}`} className="border-b border-border last:border-b-0">
      <div className="sticky top-0 z-10 flex items-center gap-2 px-3 py-1 border-b border-border bg-bg-2">
        <span className="mono text-xs text-fg-muted truncate flex-1" title={hunk.heading}>
          {hunk.heading}
        </span>
        <span className="mono text-xs shrink-0 opacity-85" aria-label={`Hunk ${index + 1} summary`}>
          {hunk.additions > 0 && <span className="text-success">+{hunk.additions}</span>}
          {hunk.additions > 0 && hunk.deletions > 0 && ' '}
          {hunk.deletions > 0 && <span className="text-danger">−{hunk.deletions}</span>}
        </span>
        {selectedLineIndices.length > 0 && (
          <>
            <button
              type="button"
              className="btn shrink-0"
              aria-label={`${lineActionText} in hunk ${index + 1}`}
              disabled={disabled}
              aria-busy={busyLines}
              onClick={() => onApplyLines(index, selectedLineIndices)}
            >
              {busyLines ? (
                <IconLoader className="w-3.5 h-3.5 animate-spin" />
              ) : hunkAction === 'stageHunk' ? (
                <IconPlus className="w-3.5 h-3.5" />
              ) : (
                <IconMinus className="w-3.5 h-3.5" />
              )}
              {lineActionText}
            </button>
            <button
              type="button"
              className="icon-btn shrink-0 !w-6 !h-6"
              title="Clear line selection (Esc)"
              aria-label={`Clear selection in hunk ${index + 1}`}
              disabled={disabled}
              onClick={() => onSelectRange(index, null)}
            >
              <IconX className="w-3.5 h-3.5" />
            </button>
          </>
        )}
        <button
          type="button"
          className="btn btn-secondary shrink-0"
          aria-label={`${verb} hunk ${index + 1}`}
          disabled={disabled}
          aria-busy={busyHunk}
          onClick={() => onApplyHunk(index)}
        >
          {busyHunk ? (
            <IconLoader className="w-3.5 h-3.5 animate-spin" />
          ) : hunkAction === 'stageHunk' ? (
            <IconPlus className="w-3.5 h-3.5" />
          ) : (
            <IconMinus className="w-3.5 h-3.5" />
          )}
          {verb} hunk
        </button>
      </div>
      <PatchDiff
        patch={hunk.patch}
        options={hunkOptions}
        selectedLines={selectedRange}
        renderGutterUtility={renderGutterUtility}
      />
    </section>
  )
}

export function DiffViewer({
  repo,
  target: initialTarget,
  diffStyle,
  onDiffStyleChange,
  onClose,
  actions,
  canReveal = false,
  onRevealPath = () => {},
  version = 0,
}: Props) {
  const [selection, setSelection] = useState<{ source: DiffTarget; target: DiffTarget } | null>(
    null,
  )
  const target = selection?.source === initialTarget ? selection.target : initialTarget
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [menu, setMenu] = useState<ContextMenuState | null>(null)
  const siblings = useMemo(() => target.siblings ?? [target], [target])
  const files = useMemo(() => siblings.map((item) => item.file), [siblings])
  type View = 'diff' | NonNullable<DiffTarget['view']>
  const [viewState, setViewState] = useState<{ target: DiffTarget; view: View } | null>(null)
  const view = viewState?.target === target ? viewState.view : (target.view ?? 'diff')
  const selectFile = (file: ChangedFile) => {
    const sibling = siblings.find((item) => item.file.path === file.path)
    if (!sibling || file.path === target.file.path) return
    const next = { ...(target.workingComparison ? withWorkingFile(sibling) : sibling), siblings }
    let nextView = view
    if (nextView === 'after' && next.file.status === 'D') nextView = 'before'
    if (
      nextView === 'before' &&
      (next.from === 'EMPTY' || next.file.status === 'A' || next.file.status === '?')
    )
      nextView = 'after'
    setSelection({ source: initialTarget, target: next })
    setViewState({ target: next, view: nextView })
  }
  const filePath = view === 'before' ? (target.file.oldPath ?? target.file.path) : target.file.path
  const revision = view === 'before' ? target.from : view === 'working' ? 'WORKING' : target.to
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt((value) => value + 1), [])
  const [state, setState] = useState<{
    repo: string
    target: DiffTarget
    view: View
    attempt: number
    version: number
    patch: string | null
    contents: string | null
    binary: boolean
    error: string | null
  } | null>(null)
  const sameContext = state?.repo === repo && state.target === target && state.view === view
  const current = sameContext && state.attempt === attempt && state.version === version
  // Keep a loaded diff mounted during same-file refreshes so scroll position stays stable,
  // but clear errors immediately when retrying so the loading indicator appears.
  const displayed = sameContext && (current || state.error === null) ? state : null
  const patch = displayed ? displayed.patch : null
  const binary = displayed ? displayed.binary : false
  const error = displayed ? displayed.error : null
  const [wrap, setWrap] = useState(false)
  const hunkInFlight = useRef(false)
  const [pendingAction, setPendingAction] = useState<{
    target: DiffTarget
    kind: 'hunk' | 'lines' | 'file'
    index?: number
  } | null>(null)
  const [lineSelectionState, setLineSelectionState] = useState<{
    patch: string
    hunkIndex: number
    range: SelectedLineRange
  } | null>(null)
  const activeLineSelection =
    patch !== null && lineSelectionState?.patch === patch ? lineSelectionState : null

  const hunkAction =
    !target.workingComparison && target.file.status !== 'U'
      ? target.to === 'INDEX' && (target.from === 'HEAD' || target.from === 'EMPTY')
        ? 'unstageHunk'
        : target.to === 'WORKING' && (target.from === 'INDEX' || target.file.status === '?')
          ? 'stageHunk'
          : null
      : null
  const hunks = useMemo(() => (patch && !binary ? splitPatchHunks(patch) : []), [patch, binary])
  const canApplyHunks = !!actions && hunkAction !== null && hunks.length > 0
  const changingHunk =
    !!pendingAction ||
    !!actions?.isRunning('stageHunk') ||
    !!actions?.isRunning('unstageHunk') ||
    !!actions?.isRunning('stage') ||
    !!actions?.isRunning('unstage')

  const switchStageSide = useCallback(
    (side: 'unstaged' | 'staged') => {
      if (!hunkAction) return
      const alreadyOnSide =
        (side === 'unstaged' && hunkAction === 'stageHunk') ||
        (side === 'staged' && hunkAction === 'unstageHunk')
      if (alreadyOnSide) return
      const next: DiffTarget =
        side === 'staged'
          ? {
              file: { ...target.file, staged: true },
              from: target.from === 'EMPTY' ? 'EMPTY' : 'HEAD',
              to: 'INDEX',
              label: 'HEAD → Index (staged)',
              siblings: target.siblings,
            }
          : {
              file: { ...target.file, staged: false },
              from: 'INDEX',
              to: 'WORKING',
              label: 'Index → Working tree (unstaged)',
              siblings: target.siblings,
            }
      setLineSelectionState(null)
      setSelection({ source: initialTarget, target: next })
      setViewState({ target: next, view: 'diff' })
    },
    [hunkAction, initialTarget, target],
  )

  const handleSelectRange = useCallback(
    (hunkIndex: number, range: SelectedLineRange | null) => {
      if (!patch) return
      if (!range) {
        setLineSelectionState((prev) => (prev?.hunkIndex === hunkIndex ? null : prev))
        return
      }
      setLineSelectionState({ patch, hunkIndex, range })
    },
    [patch],
  )

  const applyHunk = useCallback(
    async (index: number, lines?: number[]) => {
      if (!actions || !hunkAction || !patch || !current || changingHunk || hunkInFlight.current)
        return
      hunkInFlight.current = true
      const kind = lines ? 'lines' : 'hunk'
      setPendingAction({ target, kind, index })
      const title = lines
        ? formatLineActionLabel(hunkAction, lines.length)
        : hunkAction === 'stageHunk'
          ? 'Stage hunk'
          : 'Unstage hunk'
      try {
        const ok = await actions.run(
          title,
          hunkAction,
          lines
            ? { path: target.file.path, patch, hunk: index, lines }
            : { path: target.file.path, patch, hunk: index },
          { silent: true },
        )
        if (ok) setLineSelectionState(null)
      } finally {
        // Reload after failures too: a stale patch must not remain actionable.
        setAttempt((value) => value + 1)
        hunkInFlight.current = false
        setPendingAction(null)
      }
    },
    [actions, changingHunk, current, hunkAction, patch, target],
  )

  const applyFile = useCallback(async () => {
    if (!actions || !hunkAction || !current || changingHunk || hunkInFlight.current) return
    hunkInFlight.current = true
    setPendingAction({ target, kind: 'file' })
    const action = hunkAction === 'stageHunk' ? 'stage' : 'unstage'
    const title = action === 'stage' ? `Stage ${target.file.path}` : `Unstage ${target.file.path}`
    try {
      const ok = await actions.run(title, action, { paths: [target.file.path] }, { silent: true })
      if (ok) setLineSelectionState(null)
    } finally {
      setAttempt((value) => value + 1)
      hunkInFlight.current = false
      setPendingAction(null)
    }
  }, [actions, changingHunk, current, hunkAction, target])

  const { resolved, isLight } = useTheme()

  useEffect(() => {
    let cancelled = false
    const request =
      view === 'diff'
        ? api
            .fileDiff({
              repo,
              path: target.file.path,
              oldPath: target.file.oldPath,
              from: target.from,
              to: target.to,
              untracked: target.file.status === '?',
            })
            .then((r) => ({ patch: r.patch, binary: r.binary, contents: null }))
        : api
            .fileContent(repo, revision, filePath)
            .then((r) => ({ patch: null, binary: false, contents: r.contents }))
    void request
      .then((r) => {
        if (cancelled) return
        setState({ repo, target, view, attempt, version, ...r, error: null })
      })
      .catch((e: Error) => {
        if (!cancelled)
          setState({
            repo,
            target,
            view,
            attempt,
            version,
            patch: null,
            contents: null,
            binary: false,
            error: e.message,
          })
      })
    return () => {
      cancelled = true
    }
  }, [repo, target, view, revision, filePath, attempt, version])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (activeLineSelection) {
        e.preventDefault()
        setLineSelectionState(null)
        return
      }
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activeLineSelection, onClose])

  const options = useMemo<FileDiffOptions<undefined, undefined>>(
    () => ({
      theme: shikiThemeFor(resolved),
      themeType: isLight ? 'light' : 'dark',
      diffStyle,
      overflow: wrap ? 'wrap' : 'scroll',
      disableFileHeader: true,
      lineDiffType: 'word',
      loadDiffFiles: async (fileDiff) => {
        const [oldRes, newRes] = await Promise.all([
          api.fileContent(repo, target.from, fileDiff.prevName ?? fileDiff.name),
          api.fileContent(repo, target.to, fileDiff.name),
        ])
        if (oldRes.contents === null || newRes.contents === null) {
          throw new Error('File contents are not available (binary or missing)')
        }
        return {
          oldFile: { name: fileDiff.prevName ?? fileDiff.name, contents: oldRes.contents },
          newFile: { name: fileDiff.name, contents: newRes.contents },
        }
      },
    }),
    [diffStyle, wrap, repo, target, resolved, isLight],
  )

  const fileOptions = useMemo<FileOptions<undefined, undefined>>(
    () => ({
      theme: shikiThemeFor(resolved),
      themeType: isLight ? 'light' : 'dark',
      overflow: wrap ? 'wrap' : 'scroll',
      disableFileHeader: true,
    }),
    [resolved, isLight, wrap],
  )

  const f = target.file
  const counts =
    hunkAction && patch !== null && (hunks.length > 0 || !patch.trim())
      ? hunks.reduce(
          (sum, hunk) => ({
            additions: sum.additions + hunk.additions,
            deletions: sum.deletions + hunk.deletions,
          }),
          { additions: 0, deletions: 0 },
        )
      : f
  const hasMutableChanges = patch !== null && (binary || patch.trim() !== '')
  return (
    <div
      className="absolute inset-0 z-40 flex flex-col bg-bg"
      onKeyDownCapture={(e) => {
        if (e.key === 'Escape' && menu) {
          e.preventDefault()
          e.stopPropagation()
          setMenu(null)
        }
      }}
    >
      <div className="flex items-center gap-2.5 px-3 h-9 border-b border-border bg-bg-2 shrink-0">
        <span className={`text-xs px-1.5 rounded ${statusClass(f.status)}`}>
          {STATUS_LABEL[f.status] ?? f.status}
        </span>
        <button
          type="button"
          className="min-w-0 flex items-center gap-1 rounded px-1 h-[26px] hover:bg-bg-4"
          title={filePath}
          aria-label={`Switch file (${filePath})`}
          aria-haspopup="menu"
          aria-expanded={!!menu}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect()
            setMenu(
              menu
                ? null
                : {
                    x: rect.left,
                    y: rect.bottom,
                    searchPlaceholder: 'Search files',
                    items: siblings.map((item) => ({
                      label: item.file.path,
                      hint: item.file.status,
                      icon: item.file.path === target.file.path ? <IconCheck /> : undefined,
                      onClick: () => selectFile(item.file),
                    })),
                  },
            )
          }}
        >
          <span className="mono truncate">
            {view === 'diff' && f.oldPath && f.oldPath !== f.path ? (
              <>
                <span className="text-fg-muted">{f.oldPath}</span> → {f.path}
              </>
            ) : (
              filePath
            )}
          </span>
          <IconChevronDown className="w-3.5 h-3.5 shrink-0 opacity-70" />
        </button>
        {view === 'diff' && hunkAction ? (
          <div className="diff-stage-toggle shrink-0" role="group" aria-label="Diff side">
            <button
              type="button"
              className={hunkAction === 'stageHunk' ? 'active' : ''}
              aria-pressed={hunkAction === 'stageHunk'}
              onClick={() => switchStageSide('unstaged')}
            >
              Unstaged
            </button>
            <button
              type="button"
              className={hunkAction === 'unstageHunk' ? 'active' : ''}
              aria-pressed={hunkAction === 'unstageHunk'}
              onClick={() => switchStageSide('staged')}
            >
              Staged
            </button>
          </div>
        ) : (
          <span
            className="text-fg-dim text-xs truncate"
            title={view === 'diff' ? target.label : revision}
          >
            {view === 'diff' ? target.label : revision}
          </span>
        )}
        <span className="flex-1" />
        {view === 'diff' && counts.additions !== null && (
          <span className="text-xs shrink-0" aria-label="Change summary">
            <span className="text-success">+{counts.additions}</span>{' '}
            <span className="text-danger">−{counts.deletions}</span>
          </span>
        )}
        {view === 'diff' && actions && hunkAction && hasMutableChanges && (
          <button
            type="button"
            className="btn btn-secondary shrink-0 !py-0.5 !px-2 text-xs"
            disabled={changingHunk || !current}
            aria-busy={pendingAction?.target === target && pendingAction.kind === 'file'}
            onClick={() => void applyFile()}
          >
            {pendingAction?.target === target && pendingAction.kind === 'file' ? (
              <IconLoader className="w-3.5 h-3.5 animate-spin" />
            ) : hunkAction === 'stageHunk' ? (
              <IconPlus className="w-3.5 h-3.5" />
            ) : (
              <IconMinus className="w-3.5 h-3.5" />
            )}
            {hunkAction === 'stageHunk' ? 'Stage file' : 'Unstage file'}
          </button>
        )}
        <select
          aria-label="File view"
          className="shrink-0"
          value={view}
          onChange={(e) => setViewState({ target, view: e.target.value as View })}
        >
          <option value="diff">Diff</option>
          <option
            value="before"
            disabled={target.from === 'EMPTY' || f.status === 'A' || f.status === '?'}
          >
            File before change
          </option>
          <option value="after" disabled={f.status === 'D'}>
            File at this revision
          </option>
          <option value="working">Working file</option>
        </select>
        <button
          type="button"
          className={`icon-btn ${wrap ? 'bg-bg-4' : ''}`}
          title="Toggle line wrapping"
          onClick={() => setWrap((w) => !w)}
        >
          <IconWrapText className="w-4 h-4" />
        </button>
        {view === 'diff' && (
          <>
            <button
              type="button"
              className={`icon-btn ${diffStyle === 'unified' ? 'bg-bg-4' : ''}`}
              title="Unified view"
              onClick={() => onDiffStyleChange('unified')}
            >
              <IconRows3 className="w-4 h-4" />
            </button>
            <button
              type="button"
              className={`icon-btn ${diffStyle === 'split' ? 'bg-bg-4' : ''}`}
              title="Split view"
              onClick={() => onDiffStyleChange('split')}
            >
              <IconColumns2 className="w-4 h-4" />
            </button>
          </>
        )}
        <button
          type="button"
          className={`icon-btn ${sidebarOpen ? 'bg-bg-4' : ''}`}
          title={sidebarOpen ? 'Hide files sidebar' : 'Show files sidebar'}
          aria-label="Toggle files sidebar"
          aria-expanded={sidebarOpen}
          onClick={() => setSidebarOpen((open) => !open)}
        >
          <IconPanelRight className="w-4 h-4" />
        </button>
        <button type="button" className="icon-btn" title="Close (Esc)" onClick={onClose}>
          <IconX className="w-4 h-4" />
        </button>
      </div>
      <div className="flex flex-1 min-h-0">
        <div
          key={`${target.from}:${target.to}:${filePath}:${view}`}
          className="flex-1 min-w-0 overflow-auto"
          aria-busy={!current}
        >
          {!displayed && (
            <div className="p-4 text-fg-muted flex items-center gap-2">
              <IconLoader className="animate-spin" />{' '}
              {view === 'diff' ? 'Loading diff…' : 'Loading file…'}
            </div>
          )}
          {error !== null && (
            <div role="alert" className="w-full max-w-[540px] mx-auto my-12 px-6">
              <h2 className="flex items-center gap-2 text-base font-semibold">
                <IconCircleAlert className="w-5 h-5 shrink-0 text-danger" aria-hidden="true" />
                Could not load {view === 'diff' ? 'diff' : 'file'}
              </h2>
              <p className="ml-7 mt-3 mb-4 text-fg-muted leading-relaxed">
                The {view === 'diff' ? 'diff' : 'file'} could not be retrieved. Try loading it
                again.
              </p>
              <div className="ml-7">
                <button type="button" className="btn" onClick={retry}>
                  <IconRotateCw className="w-4 h-4" aria-hidden="true" />
                  Retry
                </button>
                <details className="mt-5 pt-3 border-t border-border">
                  <summary className="w-fit cursor-pointer text-fg-muted hover:text-fg">
                    Technical details
                  </summary>
                  <pre className="mono mt-3 p-3 text-xs leading-relaxed whitespace-pre-wrap break-words bg-bg-2 border border-border rounded-sm">
                    {error}
                    {'\n\n'}File: {filePath}
                    {'\n'}
                    {view === 'diff'
                      ? `Comparison: ${target.from} → ${target.to}`
                      : `Revision: ${revision}`}
                  </pre>
                </details>
              </div>
            </div>
          )}
          {view !== 'diff' &&
            displayed &&
            error === null &&
            (displayed.contents === null ? (
              <div className="p-4 text-fg-muted">
                File contents are not available (binary or missing).
              </div>
            ) : displayed.contents === '' ? (
              <div className="p-4 text-fg-muted">Empty file.</div>
            ) : (
              <File
                key={`${revision}:${filePath}`}
                file={{ name: filePath, contents: displayed.contents }}
                options={fileOptions}
              />
            ))}
          {patch !== null && binary && (
            <div className="p-4 text-fg-muted">Binary file — no textual diff available.</div>
          )}
          {patch !== null && !binary && patch.trim() === '' && (
            <div className="p-4 text-fg-muted flex items-center gap-3 flex-wrap">
              <span>
                {hunkAction === 'stageHunk'
                  ? 'No unstaged changes remain.'
                  : hunkAction === 'unstageHunk'
                    ? 'No staged changes remain.'
                    : 'No textual changes (mode change or identical content).'}
              </span>
              {hunkAction && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() =>
                    switchStageSide(hunkAction === 'stageHunk' ? 'staged' : 'unstaged')
                  }
                >
                  {hunkAction === 'stageHunk' ? 'View staged changes' : 'View unstaged changes'}
                </button>
              )}
            </div>
          )}
          {patch !== null &&
            !binary &&
            patch.trim() !== '' &&
            (canApplyHunks ? (
              <div>
                <div className="px-3 py-1 text-xs text-fg-dim border-b border-border bg-bg flex items-center gap-2">
                  <span>
                    {hunks.length === 1 ? '1 hunk' : `${hunks.length} hunks`} — click or drag line
                    numbers to {hunkAction === 'stageHunk' ? 'stage' : 'unstage'} specific lines.
                  </span>
                </div>
                {hunks.map((hunk, index) => (
                  <HunkSection
                    key={`${patch}:${index}`}
                    hunk={hunk}
                    index={index}
                    hunkAction={hunkAction}
                    diffStyle={diffStyle}
                    baseOptions={options}
                    selectedRange={
                      activeLineSelection?.hunkIndex === index ? activeLineSelection.range : null
                    }
                    disabled={changingHunk || !current}
                    busyHunk={
                      pendingAction?.target === target &&
                      pendingAction.kind === 'hunk' &&
                      pendingAction.index === index
                    }
                    busyLines={
                      pendingAction?.target === target &&
                      pendingAction.kind === 'lines' &&
                      pendingAction.index === index
                    }
                    onSelectRange={handleSelectRange}
                    onApplyHunk={(idx) => void applyHunk(idx)}
                    onApplyLines={(idx, lines) => void applyHunk(idx, lines)}
                  />
                ))}
              </div>
            ) : (
              <PatchDiff
                key={`${target.from}:${target.to}:${f.path}:${diffStyle}`}
                patch={patch}
                options={options}
              />
            ))}
        </div>
        {sidebarOpen && (
          <aside
            aria-label="Files in current change"
            className="w-[320px] max-w-[45%] shrink-0 flex flex-col border-l border-border bg-bg-2"
          >
            <div className="section-header !border-t-0">
              <span>Changed files</span>
              <span className="badge">{files.length}</span>
            </div>
            <div className="flex-1 min-h-0 p-1">
              <ChangedFilesTree
                files={files}
                onOpenFile={selectFile}
                selectedPath={target.file.path}
                fillHeight
                menuFor={createFileMenu(
                  repo,
                  (file) => ({
                    ...(siblings.find((item) => item.file.path === file.path) ?? target),
                    siblings,
                  }),
                  (next) => {
                    setSelection({ source: initialTarget, target: next })
                    setViewState({ target: next, view: next.view ?? 'diff' })
                  },
                  actions?.copy ?? ((text) => navigator.clipboard.writeText(text)),
                  undefined,
                  { enabled: canReveal, onReveal: onRevealPath },
                )}
              />
            </div>
          </aside>
        )}
      </div>
      <ContextMenu menu={menu} onClose={() => setMenu(null)} />
    </div>
  )
}

export function statusClass(status: string): string {
  switch (status) {
    case 'A':
    case '?':
      return 'bg-success/20 text-success'
    case 'D':
      return 'bg-danger/20 text-danger'
    case 'R':
    case 'C':
      return 'bg-link/20 text-link'
    case 'U':
      return 'bg-warning/20 text-warning'
    default:
      return 'bg-warning/15 text-warning'
  }
}
