import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve, relative, sep, dirname } from 'node:path'
import { temp, overlaps, ownsPath, inside, folderPath, type Run, type Task, type Plan, type Change } from './model.ts'

const cut = (s: string) => (s.length > 12000 ? s.slice(0, 12000) + '\n… truncated' : s)
function git(cwd: string, ...args: string[]) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args], {
      cwd,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd()
  } catch (err: any) {
    throw Error(cut([err.stdout, err.stderr].filter(Boolean).join('\n') || err.message))
  }
}
function repo(path: string) {
  try {
    return realpathSync(git(path, 'rev-parse', '--show-toplevel'))
  } catch {
    return ''
  }
}
export function summary(path: string) {
  const files = readdirSync(path)
    .filter((f) => !['node_modules', '.git', '.temp'].includes(f))
    .slice(0, 70)
  return { files, status: repo(path) ? git(path, 'status', '--short', '--', '.').slice(0, 1600) : 'non-git' }
}
export function conflicts(a: string[], b: string[]) {
  return a.some((x) => b.some((y) => overlaps(x, y)))
}
export function absolutePaths(t: Task) {
  return t.owned_paths.map((p) => resolve(t.cwd, p === '*' ? '.' : p).replaceAll('\\', '/'))
}
export function prepare(r: Run, plan: Plan, trees: boolean) {
  const folders = r.workspace_folders ?? [r.workspace_path]
  const writers = plan.tasks.filter((t) => t.owned_paths.length && r.permission !== 'readonly')
  const repositories = new Map<string, string>()
  const claimed: { id: string; paths: string[] }[] = []
  return plan.tasks.map((t, i): Task => {
    const cwd = folderPath(folders, t.folder)
    const task: Task = { ...t, status: 'pending', cwd, handoffs: 0 }
    if (!trees || writers.length < 2 || !writers.includes(t)) return task
    if (!repositories.has(cwd)) repositories.set(cwd, repo(cwd))
    const top = repositories.get(cwd)
    if (!top) return task
    const paths = absolutePaths(task)
    const other = claimed.find((item) => conflicts(item.paths, paths))
    if (other) throw Error('Overlapping ownership ' + other.id + ' / ' + t.id)
    claimed.push({ id: t.id, paths })
    task.repository = top
    task.branch = 'orca/' + r.id + '/' + i
    task.base = git(top, 'rev-parse', '--verify', 'HEAD')
    task.cwd = join(temp, 'worktrees', r.id, String(i), relative(top, cwd))
    return task
  })
}

// Build a candidate from immutable refs. No index/working copy changes during preflight.
function candidate(cwd: string, refs: string[]) {
  let head = git(cwd, 'rev-parse', 'HEAD')
  for (const ref of refs) {
    const tree = git(cwd, 'merge-tree', '--write-tree', head, ref).split('\n')[0]
    if (tree === git(cwd, 'rev-parse', head + '^{tree}')) continue
    head = git(cwd, 'commit-tree', tree, '-p', head, '-p', ref, '-m', 'Orca merge ' + ref)
  }
  return head
}
function treeRoot(r: Run, t: Task) {
  return resolve(temp, 'worktrees', r.id, String(r.tasks.indexOf(t)))
}
export function startTask(r: Run, t: Task) {
  if (t.cleaned) throw Error('Worktree already removed')
  if (t.branch) {
    const dir = treeRoot(r, t)
    if (!existsSync(join(dir, '.git'))) {
      mkdirSync(dirname(dir), { recursive: true })
      git(t.repository ?? r.workspace_path, 'worktree', 'add', '-b', t.branch, dir, t.base!)
    }
    if (git(dir, 'branch', '--show-current') !== t.branch) throw Error('Worktree branch changed')
    if (!t.head) {
      const refs = r.tasks
        .filter((x) => x.repository === t.repository && t.depends.includes(x.id) && x.head)
        .map((x) => x.head!)
      if (refs.length) {
        const head = candidate(dir, refs)
        git(dir, 'merge', '--ff-only', head)
        t.base = head
      }
    }
  } else if (!t.baseline && !repo(t.cwd)) t.baseline = snapshot(t)
}

function snapshot(t: Task) {
  const files: Record<string, string> = Object.create(null)
  function visit(path: string) {
    if (!existsSync(path) || !inside(t.cwd, realpathSync(path))) return
    const s = statSync(path)
    if (s.isFile()) files[relative(t.cwd, path)] = s.size + ':' + s.mtimeMs
    else if (s.isDirectory())
      for (const e of readdirSync(path, { withFileTypes: true })) {
        if (!e.isSymbolicLink() && !['.git', 'node_modules', '.temp'].includes(e.name)) visit(join(path, e.name))
      }
  }
  for (const p of t.owned_paths) visit(resolve(t.cwd, p === '*' ? '.' : p))
  return files
}
export function changes(t: Task): Change {
  if (t.cleaned || !existsSync(t.cwd)) return t.result ?? { status: '', diff: '' }
  if (!repo(t.cwd)) {
    const before = t.baseline ?? {},
      after = snapshot(t)
    const names = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    const status = names
      .filter((k) => before[k] !== after[k])
      .map((k) => (!Object.hasOwn(after, k) ? 'D' : Object.hasOwn(before, k) ? 'M' : 'A') + ' ' + k)
    return { status: cut(status.join('\n')), diff: '' }
  }
  const base = t.base ?? 'HEAD'
  let diff = ''
  try {
    diff = git(t.cwd, 'diff', '--no-ext-diff', base, '--', '.')
  } catch {
    diff = git(t.cwd, 'diff', '--no-ext-diff', '--', '.')
  }
  const status = git(t.cwd, 'status', '--short', '--', '.').trimEnd()
  const added = git(t.cwd, 'ls-files', '--others', '--exclude-standard', '-z', '--', '.')
  for (const p of added.split('\0').filter(Boolean).slice(0, 12)) {
    if (!ownsPath(t.owned_paths, p)) continue
    const f = resolve(t.cwd, p)
    if (inside(t.cwd, realpathSync(f)) && statSync(f).size < 12000 && statSync(f).isFile()) {
      const body = readFileSync(f, 'utf8')
      if (!body.includes('\0')) diff += '\n+++ ' + p + '\n' + body
    }
  }
  return { status: cut(status), diff: cut(diff) }
}
export function finishTask(r: Run, t: Task) {
  const change = changes(t)
  if (t.branch) {
    const dir = treeRoot(r, t)
    if (git(dir, 'branch', '--show-current') !== t.branch) throw Error('Unexpected branch')
    const paths = [
      git(dir, 'diff', '--no-renames', '--name-only', '-z', t.base!),
      git(dir, 'ls-files', '--others', '--exclude-standard', '-z'),
    ]
      .join('\0')
      .split('\0')
      .filter(Boolean)
    for (const p of paths) {
      const rel = relative(t.cwd, join(dir, p)).split(sep).join('/')
      if (!ownsPath(t.owned_paths, rel)) throw Error('Unowned change ' + p)
    }
    if (git(dir, 'status', '--porcelain')) {
      git(dir, 'add', '-A', '--', '.')
      git(dir, 'commit', '-m', 'Orca task ' + t.id)
    }
    t.head = git(dir, 'rev-parse', 'HEAD')
    change.diff = cut(git(dir, 'diff', '--no-ext-diff', t.base!, t.head))
  }
  return change
}
export function integrate(r: Run, apply = false) {
  const trees = r.tasks.filter((t) => t.branch)
  if (!trees.length || r.merged || trees.some((t) => t.cleaned || !t.head || t.status !== 'done'))
    throw Error('No complete worktrees to merge')
  const targets = new Map<string, string[]>()
  for (const t of trees) {
    const dir = treeRoot(r, t)
    if (git(dir, 'rev-parse', 'HEAD') !== t.head || git(dir, 'status', '--porcelain'))
      throw Error('Worktree changed since review ' + t.id)
    const top = t.repository ?? repo(r.workspace_path)
    if (!targets.has(top)) targets.set(top, [])
    targets.get(top)!.push(t.head!)
  }
  // Check every repository before advancing any of their branches.
  const candidates = [...targets].map(([top, refs]) => {
    if (git(top, 'status', '--porcelain')) throw Error('Clean the target working tree before merging ' + top)
    return { top, head: candidate(top, refs) }
  })
  const heads = candidates.length === 1
    ? candidates[0].head
    : Object.fromEntries(candidates.map(({ top, head }) => [top, head]))
  if (apply) {
    for (const { top, head } of candidates) git(top, 'merge', '--ff-only', head)
    r.merged = heads
  }
  return heads
}
export function cleanup(r: Run) {
  for (const t of r.tasks.filter((t) => t.branch && !t.cleaned)) {
    const dir = treeRoot(r, t)
    const top = t.repository ?? r.workspace_path
    if (existsSync(join(dir, '.git'))) git(top, 'worktree', 'remove', dir)
    // Git refuses to delete an unmerged branch. Preserve it for manual recovery.
    if (r.merged) git(top, 'branch', '-d', t.branch!)
    t.cleaned = true
  }
  const runTreeDir = resolve(temp, 'worktrees', r.id)
  if (existsSync(runTreeDir) && readdirSync(runTreeDir).length === 0) {
    rmSync(runTreeDir, { recursive: true, force: true })
  }
}
