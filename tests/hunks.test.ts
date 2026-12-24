import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from '../server/git.ts'
import { getFileDiff } from '../server/repo.ts'
import { runAction } from '../server/actions.ts'
import { decodeActionRequest } from '../shared/actions.ts'
import { findChangedHunkLine, resolveSelectedHunkLines, splitPatchHunks } from '../shared/patch.ts'

let repo: string
beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'embegrav-hunks-'))
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.name', 'Test'])
  await git(repo, ['config', 'user.email', 'test@example.com'])
  await git(repo, ['config', 'core.autocrlf', 'false'])
})
afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
})

const base = Array.from({ length: 32 }, (_, i) => `line ${i + 1}\n`).join('')
const changed = base
  .replace('line 2\n', 'inserted\nchanged 2\n')
  .replace('line 28\n', 'changed 28\n')
const write = (path: string, contents: string) => writeFile(join(repo, path), contents)
const read = (path: string) => readFile(join(repo, path), 'utf8')
const diff = (path: string, staged = false, untracked = false) =>
  getFileDiff({
    repo,
    path,
    from: staged ? 'HEAD' : 'INDEX',
    to: staged ? 'INDEX' : 'WORKING',
    untracked,
  })
async function seed(path = 'file.txt', contents = base) {
  await write(path, contents)
  await git(repo, ['add', '-A'])
  await git(repo, ['commit', '-m', 'base'])
}

it('stages and unstages individual hunks, recalculating offsets and preserving both other changes and the working file', async () => {
  await seed()
  await write('file.txt', changed)
  let { patch } = await diff('file.txt')
  expect(splitPatchHunks(patch)).toHaveLength(2)
  await runAction(repo, 'stageHunk', { path: 'file.txt', patch, hunk: 1 })
  expect(await git(repo, ['show', ':file.txt'])).toBe(base.replace('line 28\n', 'changed 28\n'))
  expect(await read('file.txt')).toBe(changed)
  ;({ patch } = await diff('file.txt'))
  expect(splitPatchHunks(patch)).toHaveLength(1)
  await runAction(repo, 'stageHunk', { path: 'file.txt', patch, hunk: 0 })
  expect(await git(repo, ['show', ':file.txt'])).toBe(changed)
  ;({ patch } = await diff('file.txt', true))
  await runAction(repo, 'unstageHunk', { path: 'file.txt', patch, hunk: 0 })
  expect(await git(repo, ['show', ':file.txt'])).toBe(base.replace('line 28\n', 'changed 28\n'))
  expect(await read('file.txt')).toBe(changed)
  ;({ patch } = await diff('file.txt', true))
  await runAction(repo, 'unstageHunk', { path: 'file.txt', patch, hunk: 0 })
  expect(await git(repo, ['show', ':file.txt'])).toBe(base)
  expect(await read('file.txt')).toBe(changed)
})

it('stages and unstages individual lines inside a multi-change hunk', async () => {
  await seed('file.txt', 'alpha\nbeta\ngamma\ndelta\n')
  const edited = 'alpha\nBETA\nEXTRA\ngamma\nDELTA\n'
  await write('file.txt', edited)

  // Stage only "+EXTRA" (leaving "-beta", "+BETA", "-delta", "+DELTA" unstaged).
  let { patch } = await diff('file.txt')
  let [hunk] = splitPatchHunks(patch)
  const extraIdx = hunk.lines.find((l) => l.raw === '+EXTRA\n')!.index
  await runAction(repo, 'stageHunk', { path: 'file.txt', patch, hunk: 0, lines: [extraIdx] })
  expect(await git(repo, ['show', ':file.txt'])).toBe('alpha\nbeta\nEXTRA\ngamma\ndelta\n')
  expect(await read('file.txt')).toBe(edited)

  // Stage "-beta" and "+BETA" together, leaving delta change unstaged.
  ;({ patch } = await diff('file.txt'))
  ;[hunk] = splitPatchHunks(patch)
  const delBeta = hunk.lines.find((l) => l.raw === '-beta\n')!.index
  const addBeta = hunk.lines.find((l) => l.raw === '+BETA\n')!.index
  await runAction(repo, 'stageHunk', {
    path: 'file.txt',
    patch,
    hunk: 0,
    lines: [delBeta, addBeta],
  })
  expect(await git(repo, ['show', ':file.txt'])).toBe('alpha\nBETA\nEXTRA\ngamma\ndelta\n')
  expect(await read('file.txt')).toBe(edited)

  // Unstage only "+BETA" and "-beta" (restoring "beta" while keeping "EXTRA" staged).
  ;({ patch } = await diff('file.txt', true))
  ;[hunk] = splitPatchHunks(patch)
  const stagedDelBeta = hunk.lines.find((l) => l.raw === '-beta\n')!.index
  const stagedAddBeta = hunk.lines.find((l) => l.raw === '+BETA\n')!.index
  await runAction(repo, 'unstageHunk', {
    path: 'file.txt',
    patch,
    hunk: 0,
    lines: [stagedDelBeta, stagedAddBeta],
  })
  expect(await git(repo, ['show', ':file.txt'])).toBe('alpha\nbeta\nEXTRA\ngamma\ndelta\n')
  expect(await read('file.txt')).toBe(edited)

  // Unstage "+EXTRA" to return the index cleanly to HEAD.
  ;({ patch } = await diff('file.txt', true))
  ;[hunk] = splitPatchHunks(patch)
  const stagedExtra = hunk.lines.find((l) => l.raw === '+EXTRA\n')!.index
  await runAction(repo, 'unstageHunk', {
    path: 'file.txt',
    patch,
    hunk: 0,
    lines: [stagedExtra],
  })
  expect(await git(repo, ['show', ':file.txt'])).toBe('alpha\nbeta\ngamma\ndelta\n')
  expect(await read('file.txt')).toBe(edited)
})

it('partially stages an untracked file and partially unstages a newly added file', async () => {
  await seed()
  await write('brand-new.txt', 'one\ntwo\nthree\nfour\n')
  let { patch } = await diff('brand-new.txt', false, true)
  let [hunk] = splitPatchHunks(patch)
  // Stage lines "one" and "three".
  await runAction(repo, 'stageHunk', {
    path: 'brand-new.txt',
    patch,
    hunk: 0,
    lines: [0, 2],
  })
  expect(await git(repo, ['show', ':brand-new.txt'])).toBe('one\nthree\n')
  expect(await read('brand-new.txt')).toBe('one\ntwo\nthree\nfour\n')

  // Partially unstage only "one" from the newly added file in the index (leaving "three" staged).
  ;({ patch } = await diff('brand-new.txt', true))
  ;[hunk] = splitPatchHunks(patch)
  const oneIdx = hunk.lines.find((l) => l.raw === '+one\n')!.index
  await runAction(repo, 'unstageHunk', {
    path: 'brand-new.txt',
    patch,
    hunk: 0,
    lines: [oneIdx],
  })
  expect(await git(repo, ['show', ':brand-new.txt'])).toBe('three\n')

  // Unstage the remaining line "three" — file should leave the index entirely.
  ;({ patch } = await diff('brand-new.txt', true))
  await runAction(repo, 'unstageHunk', { path: 'brand-new.txt', patch, hunk: 0, lines: [0] })
  expect(await git(repo, ['ls-files', '--', 'brand-new.txt'])).toBe('')
  expect(await read('brand-new.txt')).toBe('one\ntwo\nthree\nfour\n')
})

it('partially stages a deleted file and partially unstages a staged deletion', async () => {
  await seed('gone.txt', 'first\nsecond\nthird\n')
  await rm(join(repo, 'gone.txt'))
  let { patch } = await diff('gone.txt')
  // Stage only deletion of "second", leaving "first" and "third" in the index.
  await runAction(repo, 'stageHunk', { path: 'gone.txt', patch, hunk: 0, lines: [1] })
  expect(await git(repo, ['show', ':gone.txt'])).toBe('first\nthird\n')

  // Stage remaining deletions — file is removed from the index.
  ;({ patch } = await diff('gone.txt'))
  await runAction(repo, 'stageHunk', { path: 'gone.txt', patch, hunk: 0, lines: [0, 1] })
  expect(await git(repo, ['ls-files', '--', 'gone.txt'])).toBe('')

  // Partially unstage only "second" from the staged deletion (restores "second" into the index).
  ;({ patch } = await diff('gone.txt', true))
  await runAction(repo, 'unstageHunk', { path: 'gone.txt', patch, hunk: 0, lines: [1] })
  expect(await git(repo, ['show', ':gone.txt'])).toBe('second\n')
  await expect(read('gone.txt')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('handles partial line staging and unstaging on an initially empty tracked file', async () => {
  await seed('empty.txt', '')
  await write('empty.txt', 'a\nb\nc\n')
  let { patch } = await diff('empty.txt')
  await runAction(repo, 'stageHunk', { path: 'empty.txt', patch, hunk: 0, lines: [0, 2] })
  expect(await git(repo, ['show', ':empty.txt'])).toBe('a\nc\n')

  ;({ patch } = await diff('empty.txt', true))
  await runAction(repo, 'unstageHunk', { path: 'empty.txt', patch, hunk: 0, lines: [0] })
  expect(await git(repo, ['show', ':empty.txt'])).toBe('c\n')
})

it('handles no-newline-at-EOF edge cases during line-by-line staging and unstaging', async () => {
  await seed('eof.txt', 'keep\nold-last')
  await write('eof.txt', 'keep\nnew-last\nextra\n')

  // Forward: keep unselected "-old-last" (which has no EOF newline) while staging "+new-last".
  let { patch } = await diff('eof.txt')
  let [hunk] = splitPatchHunks(patch)
  const addNewLast = hunk.lines.find((l) => l.raw === '+new-last\n')!.index
  await runAction(repo, 'stageHunk', {
    path: 'eof.txt',
    patch,
    hunk: 0,
    lines: [addNewLast],
  })
  expect(await git(repo, ['show', ':eof.txt'])).toBe('keep\nold-last\nnew-last\n')

  // Reverse: stage full hunk first, then unstage only "-old-last" (with no-EOF-newline) before kept "+new-last".
  await git(repo, ['add', 'eof.txt'])
  ;({ patch } = await diff('eof.txt', true))
  ;[hunk] = splitPatchHunks(patch)
  const delOldLast = hunk.lines.find((l) => l.raw === '-old-last\n')!.index
  await runAction(repo, 'unstageHunk', {
    path: 'eof.txt',
    patch,
    hunk: 0,
    lines: [delOldLast],
  })
  expect(await git(repo, ['show', ':eof.txt'])).toBe('keep\nold-last\nnew-last\nextra\n')
})

it('preserves CRLF line endings during line-by-line staging and unstaging', async () => {
  await seed('crlf.txt', 'one\r\ntwo\r\nthree\r\n')
  await write('crlf.txt', 'one\r\nTWO\r\nADDED\r\nthree\r\n')
  let { patch } = await diff('crlf.txt')
  let [hunk] = splitPatchHunks(patch)
  const addedIdx = hunk.lines.find((l) => l.raw === '+ADDED\r\n')!.index
  await runAction(repo, 'stageHunk', { path: 'crlf.txt', patch, hunk: 0, lines: [addedIdx] })
  expect(await git(repo, ['show', ':crlf.txt'])).toBe('one\r\ntwo\r\nADDED\r\nthree\r\n')

  ;({ patch } = await diff('crlf.txt', true))
  ;[hunk] = splitPatchHunks(patch)
  const stagedAdded = hunk.lines.find((l) => l.raw === '+ADDED\r\n')!.index
  await runAction(repo, 'unstageHunk', { path: 'crlf.txt', patch, hunk: 0, lines: [stagedAdded] })
  expect(await git(repo, ['show', ':crlf.txt'])).toBe('one\r\ntwo\r\nthree\r\n')
})

it('rejects context-only line selections and out-of-range line indices', async () => {
  await seed('file.txt', 'ctx1\nold\nctx2\n')
  await write('file.txt', 'ctx1\nnew\nctx2\n')
  const { patch } = await diff('file.txt')
  const [hunk] = splitPatchHunks(patch)
  const ctxIdx = hunk.lines.find((l) => l.kind === ' ')!.index
  await expect(
    runAction(repo, 'stageHunk', { path: 'file.txt', patch, hunk: 0, lines: [ctxIdx] }),
  ).rejects.toThrow('No changed lines')
  await expect(
    runAction(repo, 'stageHunk', { path: 'file.txt', patch, hunk: 0, lines: [999] }),
  ).rejects.toThrow('No changed lines')
  expect(await git(repo, ['show', ':file.txt'])).toBe('ctx1\nold\nctx2\n')
})

it('maps unified and split line selections to the exact changed hunk lines', () => {
  const samplePatch =
    'diff --git a/f.txt b/f.txt\nindex 1111111..2222222 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1,4 +1,5 @@\n ctx1\n-del1\n-del2\n+add1\n+add2\n+add3\n ctx2\n'
  const [hunk] = splitPatchHunks(samplePatch)
  // Unified: selecting from -del2 (old line 3) to +add1 (new line 2) picks indices 2 and 3.
  expect(
    resolveSelectedHunkLines(
      hunk,
      { start: 3, side: 'deletions', end: 2, endSide: 'additions' },
      'unified',
    ),
  ).toEqual([2, 3])
  // Unified: selecting only context line yields empty.
  expect(
    resolveSelectedHunkLines(hunk, { start: 1, side: 'additions', end: 1 }, 'unified'),
  ).toEqual([])
  // Split: row 1 pairs -del1 (idx 1) with +add1 (idx 3), row 2 pairs -del2 (idx 2) with +add2 (idx 4).
  expect(
    resolveSelectedHunkLines(
      hunk,
      { start: 2, side: 'deletions', end: 3, endSide: 'deletions' },
      'split',
    ),
  ).toEqual([1, 2, 3, 4])
  // Split: single-line hover lookup targets the exact side.
  expect(findChangedHunkLine(hunk, 2, 'deletions')).toBe(1)
  expect(findChangedHunkLine(hunk, 2, 'additions')).toBe(3)
  expect(findChangedHunkLine(hunk, 1, 'additions')).toBeNull()
})

it('rejects stale or tampered patches without changing the index', async () => {
  await seed()
  await write('file.txt', changed)
  const { patch } = await diff('file.txt')
  await write('file.txt', changed + 'later edit\n')
  await expect(runAction(repo, 'stageHunk', { path: 'file.txt', patch, hunk: 0 })).rejects.toThrow(
    'diff has changed',
  )
  expect(await git(repo, ['show', ':file.txt'])).toBe(base)
  const current = await diff('file.txt')
  await expect(
    runAction(repo, 'stageHunk', {
      path: 'file.txt',
      patch: current.patch.replace('changed 2', 'injected'),
      hunk: 0,
    }),
  ).rejects.toThrow('diff has changed')
  await expect(
    runAction(repo, 'stageHunk', { path: 'file.txt', patch: current.patch, hunk: 100 }),
  ).rejects.toThrow('whole-file')
  expect(await git(repo, ['show', ':file.txt'])).toBe(base)
})

it('keeps a deletion at EOF without a final newline isolated from another hunk', async () => {
  await seed()
  const contents = changed.replace('line 32\n', 'last line without newline')
  await write('file.txt', contents)
  const { patch } = await diff('file.txt')
  expect(splitPatchHunks(patch)).toHaveLength(2)
  await runAction(repo, 'stageHunk', { path: 'file.txt', patch, hunk: 1 })
  expect(await git(repo, ['show', ':file.txt'])).toBe(
    base.replace('line 28\n', 'changed 28\n').replace('line 32\n', 'last line without newline'),
  )
  expect(await read('file.txt')).toBe(contents)
})

it.each(['[ab].txt', '-leading.txt', 'space name.txt', 'Юникод.txt'])(
  'uses literal paths for %s',
  async (path) => {
    await seed(path)
    await write('a.txt', 'other\n')
    await write(path, changed)
    const { patch } = await diff(path)
    const request = decodeActionRequest({
      repo,
      action: 'stageHunk',
      args: { path, patch, hunk: 0 },
    })
    await runAction(request.repo, request.action, request.args)
    expect(await git(repo, ['diff', '--cached', '--name-only', '-z'])).toBe(path + '\0')
    expect(await read(path)).toBe(changed)
  },
)

it.each(['no trailing newline', 'windows\r\nline endings\r\n'])(
  'handles new files before the first commit: %j',
  async (contents) => {
    await write('new.txt', contents)
    const originalRequest = { repo, path: 'new.txt', from: 'HEAD', to: 'WORKING', untracked: true }
    const { patch } = await getFileDiff(originalRequest)
    await runAction(repo, 'stageHunk', { path: 'new.txt', patch, hunk: 0 })
    expect(await git(repo, ['show', ':new.txt'])).toBe(contents)
    expect((await getFileDiff(originalRequest)).patch).toBe('')
    const staged = await diff('new.txt', true)
    await runAction(repo, 'unstageHunk', { path: 'new.txt', patch: staged.patch, hunk: 0 })
    expect(await git(repo, ['ls-files'])).toBe('')
    expect(await read('new.txt')).toBe(contents)
  },
)

it('handles deleted files while leaving their working-tree deletion untouched', async () => {
  await seed()
  await rm(join(repo, 'file.txt'))
  const { patch } = await diff('file.txt')
  await runAction(repo, 'stageHunk', { path: 'file.txt', patch, hunk: 0 })
  expect(await git(repo, ['ls-files'])).toBe('')
  const staged = await diff('file.txt', true)
  await runAction(repo, 'unstageHunk', { path: 'file.txt', patch: staged.patch, hunk: 0 })
  expect(await git(repo, ['show', ':file.txt'])).toBe(base)
  await expect(read('file.txt')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('ignores user diff presentation settings and leaves executable-bit changes unstaged', async () => {
  await seed()
  await git(repo, ['config', 'diff.noprefix', 'true'])
  await git(repo, ['config', 'diff.context', '50'])
  await git(repo, ['config', 'color.ui', 'always'])
  await git(repo, ['update-index', '--chmod=+x', 'file.txt'])
  await write('file.txt', changed)
  const { patch } = await diff('file.txt')
  expect(splitPatchHunks(patch)).toHaveLength(2)
  await runAction(repo, 'stageHunk', { path: 'file.txt', patch, hunk: 0 })
  expect(await git(repo, ['ls-files', '--stage'])).toMatch(/^100755 /)
})

it.each([-1, 0.5, '0', null])('rejects invalid hunk indices at the JSON boundary: %j', (hunk) => {
  expect(() =>
    decodeActionRequest({
      repo,
      action: 'stageHunk',
      args: { path: 'file.txt', patch: 'diff\n', hunk },
    }),
  ).toThrow('Invalid argument: hunk')
})

it.each([[], [-1], [0.5], ['0'], '0', null])(
  'rejects invalid line selections at the JSON boundary: %j',
  (lines) => {
    expect(() =>
      decodeActionRequest({
        repo,
        action: 'stageHunk',
        args: { path: 'file.txt', patch: 'diff\n', hunk: 0, lines },
      }),
    ).toThrow('Invalid argument: lines')
  },
)
