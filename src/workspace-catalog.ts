import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { root, workspaceInput, type Submission, type Workspace } from './model.ts'
import type { Store } from './store.ts'

function directory(input: string) {
  if (!isAbsolute(input)) throw Error('Absolute workspace path required')
  const path = realpathSync(input)
  if (!statSync(path).isDirectory()) throw Error('Expected a folder at ' + input)
  return path
}

export async function browseFolders(input?: string) {
  const path = directory(input || homedir())
  const entries = await readdir(path, { withFileTypes: true })
  return {
    path,
    parent: dirname(path) === path ? null : dirname(path),
    folders: entries
      .filter((e) => e.isDirectory())
      .map((e) => join(path, e.name))
      .sort((a, b) => a.localeCompare(b)),
  }
}

export class WorkspaceCatalog {
  store: Store
  items: Workspace[]
  constructor(store: Store) {
    this.store = store
    this.items = store.workspaces()
    if (!this.items.length) this.single(directory(root))
  }
  get(id: string) {
    const workspace = this.items.find((w) => w.id === id)
    if (!workspace) throw Error('Workspace not found')
    return workspace
  }
  save(input: unknown, id?: string) {
    if (id) this.get(id)
    const { name, folders } = workspaceInput.parse(input)
    if (this.items.some((w) => w.id !== id && w.name.toLowerCase() === name.toLowerCase()))
      throw Error('That workspace name is already in use')
    const paths = folders.map(directory)
    if (paths.some((path, i) => paths.slice(0, i).some((p) => !relative(p, path))))
      throw Error('Each folder can only be added once')
    const workspace = this.put({ id: id ?? randomUUID(), name, folders: paths })
    this.store.record(undefined, 'workspace', { id: workspace.id }, false)
    return workspace
  }
  private put(workspace: Workspace) {
    this.store.saveWorkspace(workspace)
    const index = this.items.findIndex((w) => w.id === workspace.id)
    if (index < 0) this.items.push(workspace)
    else this.items[index] = workspace
    return workspace
  }
  // Path-only CLI submissions and older runs must never inherit extra roots.
  single(path: string) {
    const existing = this.items.find((w) => w.folders.length === 1 && !relative(w.folders[0], path))
    if (existing) return existing
    const label = basename(path) || path
    let name = label
    for (let i = 2; this.items.some((w) => w.name.toLowerCase() === name.toLowerCase()); i++)
      name = label + ' (' + i + ')'
    return this.put({ id: randomUUID(), name, folders: [path] })
  }
  snapshot({ workspace_id, workspace_path }: Pick<Submission, 'workspace_id' | 'workspace_path'>) {
    const path = workspace_path && directory(workspace_path)
    const w = workspace_id ? this.get(workspace_id) : this.single(path!)
    const primary = path || w.folders[0]
    if (!w.folders.some((p) => !relative(p, primary))) throw Error('Choose a folder in this workspace')
    // A saved folder may have moved or been replaced by a link since it was selected.
    for (const folder of w.folders) {
      if (relative(directory(folder), folder)) throw Error('Folder changed. Edit the workspace before starting a run.')
    }
    return {
      workspace_id: w.id,
      workspace_name: w.name,
      workspace_path: primary,
      workspace_folders: [primary, ...w.folders.filter((p) => relative(p, primary))],
    }
  }
}
