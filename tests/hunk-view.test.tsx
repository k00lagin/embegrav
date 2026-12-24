// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '@/api'
import { DiffViewer, type DiffTarget } from '@/components/DiffViewer'
import { useRepoActions } from '@/hooks/useRepoActions'
import { DEFAULT_SETTINGS } from '@/lib/settings'
import { DialogProvider } from '@/components/Dialog'
import { ToastProvider } from '@/components/Toast'
import { ThemeProvider } from '@/theme/ThemeProvider'

vi.mock('@pierre/diffs/react', () => ({
  File: () => <pre />,
  PatchDiff: ({
    patch,
    options,
    renderGutterUtility,
  }: {
    patch: string
    options?: {
      onLineSelected?: (
        range: {
          start: number
          end: number
          side?: 'deletions' | 'additions'
          endSide?: 'deletions' | 'additions'
        } | null,
      ) => void
      onLineEnter?: (props: {
        lineNumber: number
        annotationSide: 'deletions' | 'additions'
        lineType: string
      }) => void
    }
    renderGutterUtility?: (
      getHoveredLine: () => { lineNumber: number; side: 'deletions' | 'additions' } | undefined,
    ) => React.ReactNode
  }) => (
    <div>
      <pre data-testid="patch">{patch}</pre>
      {options?.onLineSelected && (
        <div data-testid="mock-line-controls">
          <button
            type="button"
            data-testid="select-first-add"
            onClick={() => options.onLineSelected?.({ start: 1, end: 1, side: 'additions' })}
          >
            Select +1
          </button>
          <button
            type="button"
            data-testid="select-both"
            onClick={() =>
              options.onLineSelected?.({
                start: 1,
                side: 'deletions',
                end: 1,
                endSide: 'additions',
              })
            }
          >
            Select both
          </button>
          <button
            type="button"
            data-testid="hover-first-del"
            onClick={() =>
              options.onLineEnter?.({
                lineNumber: 1,
                annotationSide: 'deletions',
                lineType: 'change-deletion',
              })
            }
          >
            Hover -1
          </button>
          {renderGutterUtility?.(() => ({ lineNumber: 1, side: 'deletions' }))}
        </div>
      )}
    </div>
  ),
}))

const patch =
  'diff --git a/file.txt b/file.txt\nindex 1234567..abcdef0 100644\n--- a/file.txt\n+++ b/file.txt\n@@ -1,2 +1,2 @@\n-first\n+changed first\n context\n@@ -20,2 +20,2 @@\n-last\n+changed last\n context\n'
const target: DiffTarget = {
  file: { path: 'file.txt', status: 'M', additions: 2, deletions: 2, staged: false },
  from: 'INDEX',
  to: 'WORKING',
  label: 'Unstaged',
}
const refresh = vi.fn()
const onClose = vi.fn()
function Viewer({
  value = target,
  style = 'unified',
  version = 0,
}: {
  value?: DiffTarget
  style?: 'unified' | 'split'
  version?: number
}) {
  const actions = useRepoActions('R', null, refresh, DEFAULT_SETTINGS)
  return (
    <DiffViewer
      repo="R"
      target={value}
      actions={actions}
      version={version}
      diffStyle={style}
      onDiffStyleChange={() => {}}
      onClose={onClose}
    />
  )
}
function View(props: Parameters<typeof Viewer>[0]) {
  return (
    <ThemeProvider>
      <ToastProvider>
        <DialogProvider>
          <Viewer {...props} />
        </DialogProvider>
      </ToastProvider>
    </ThemeProvider>
  )
}
beforeEach(() => {
  vi.spyOn(api, 'fileDiff').mockResolvedValue({ patch, binary: false })
  vi.spyOn(api, 'action').mockResolvedValue({ ok: true, output: '' })
  refresh.mockClear()
  onClose.mockClear()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it.each(['unified', 'split'] as const)(
  'stages one hunk in %s view, blocks duplicate clicks and reloads the diff',
  async (style) => {
    let finish!: (value: { ok: true; output: string }) => void
    vi.mocked(api.action).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    render(<View style={style} />)
    const first = await screen.findByRole('button', { name: 'Stage hunk 1' })
    const second = screen.getByRole('button', { name: 'Stage hunk 2' })
    expect(screen.getAllByTestId('patch')).toHaveLength(2)
    fireEvent.click(second)
    expect(second).toHaveProperty('disabled', true)
    expect(second.getAttribute('aria-busy')).toBe('true')
    expect(first).toHaveProperty('disabled', true)
    fireEvent.click(first)
    fireEvent.click(second)
    expect(api.action).toHaveBeenCalledExactlyOnceWith('R', 'stageHunk', {
      path: 'file.txt',
      patch,
      hunk: 1,
    })
    vi.mocked(api.fileDiff).mockResolvedValue({ patch: '', binary: false })
    await act(async () => finish({ ok: true, output: '' }))
    await screen.findByText('No unstaged changes remain.')
    expect(screen.getByLabelText('Change summary').textContent).toBe('+0 −0')
    expect(api.fileDiff).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Stage hunk 1' })).toBeNull()
  },
)

it('stages selected lines and clears line selection on Esc before closing', async () => {
  render(<View />)
  await screen.findByRole('button', { name: 'Stage hunk 1' })
  fireEvent.click(screen.getAllByTestId('select-first-add')[0])
  const stageLineBtn = screen.getByRole('button', { name: 'Stage line in hunk 1' })
  expect(stageLineBtn.textContent).toContain('Stage line')

  // First Escape clears the selection instead of closing the viewer.
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Stage line in hunk 1' })).toBeNull()

  // Selecting both changed lines in hunk 1 stages lines [0, 1].
  fireEvent.click(screen.getAllByTestId('select-both')[0])
  fireEvent.click(screen.getByRole('button', { name: 'Stage 2 lines in hunk 1' }))
  await waitFor(() =>
    expect(api.action).toHaveBeenCalledWith('R', 'stageHunk', {
      path: 'file.txt',
      patch,
      hunk: 0,
      lines: [0, 1],
    }),
  )
  await waitFor(() => expect(api.fileDiff).toHaveBeenCalledTimes(2))
})

it('stages a single hovered changed line via the inline gutter action', async () => {
  render(<View />)
  await screen.findByRole('button', { name: 'Stage hunk 1' })
  fireEvent.click(screen.getAllByTestId('hover-first-del')[0])
  fireEvent.click(screen.getByRole('button', { name: 'Quick stage line in hunk 1' }))
  await waitFor(() =>
    expect(api.action).toHaveBeenCalledWith('R', 'stageHunk', {
      path: 'file.txt',
      patch,
      hunk: 0,
      lines: [0],
    }),
  )
})

it('switches between unstaged and staged views and stages the whole file from the header', async () => {
  render(<View />)
  await screen.findByRole('button', { name: 'Stage hunk 1' })
  fireEvent.click(screen.getByRole('button', { name: 'Staged' }))
  await waitFor(() =>
    expect(api.fileDiff).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'file.txt', from: 'HEAD', to: 'INDEX' }),
    ),
  )
  expect(await screen.findByRole('button', { name: 'Unstage hunk 1' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Unstage file' }))
  await waitFor(() =>
    expect(api.action).toHaveBeenCalledWith('R', 'unstage', { paths: ['file.txt'] }),
  )
})

it('unstages an index hunk', async () => {
  render(<View value={{ ...target, from: 'HEAD', to: 'INDEX' }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Unstage hunk 1' }))
  await waitFor(() =>
    expect(api.action).toHaveBeenCalledWith('R', 'unstageHunk', {
      path: 'file.txt',
      patch,
      hunk: 0,
    }),
  )
  await waitFor(() => expect(api.fileDiff).toHaveBeenCalledTimes(2))
})

it.each([
  { ...target, from: 'parent', to: 'commit' },
  { ...target, from: 'HEAD', to: 'WORKING', workingComparison: true },
  { ...target, file: { ...target.file, status: 'U' as const } },
])(
  'does not offer hunk actions for history, whole-working-tree comparisons or conflicts: %j',
  async (value) => {
    render(<View value={value} />)
    await screen.findByTestId('patch')
    expect(screen.queryByRole('button', { name: /stage hunk/i })).toBeNull()
  },
)

it('reports stale-diff errors and reloads before allowing another action', async () => {
  vi.mocked(api.action).mockRejectedValue(new Error('The diff has changed. Reload it.'))
  render(<View />)
  fireEvent.click(await screen.findByRole('button', { name: 'Stage hunk 1' }))
  expect((await screen.findByRole('alert')).textContent).toContain('The diff has changed')
  await waitFor(() => expect(api.fileDiff).toHaveBeenCalledTimes(2))
  expect(await screen.findByRole('button', { name: 'Stage hunk 1' })).toHaveProperty(
    'disabled',
    false,
  )
})

it('keeps the diff mounted with disabled actions during refresh and updates once reloaded', async () => {
  const { rerender } = render(<View />)
  await screen.findByRole('button', { name: 'Stage hunk 1' })
  let finish!: (value: { patch: string; binary: boolean }) => void
  vi.mocked(api.fileDiff).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  rerender(<View version={1} />)
  // Diff stays mounted (preserving scroll) while stale action buttons are disabled.
  expect(screen.getByRole('button', { name: 'Stage hunk 1' })).toHaveProperty('disabled', true)
  await act(async () => finish({ patch: '', binary: false }))
  await screen.findByText('No unstaged changes remain.')
  expect(screen.queryByRole('button', { name: 'Stage hunk 1' })).toBeNull()
})
