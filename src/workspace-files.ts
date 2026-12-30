import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { inside } from './model.ts'

export type WorkspaceFileEntry = {
  token: string
  display: string
  path: string
  name: string
  dir: string
  kind: 'file' | 'dir'
  folder: number
  folderName: string
  size?: number
}

export type WorkspaceSearchResult = {
  folders: { index: number; name: string; path: string }[]
  items: WorkspaceFileEntry[]
  truncated: boolean
}

export type ResolvedWorkspaceReference = {
  mention: string
  folder: number
  path: string
  kind: 'file' | 'dir'
  size?: number
  binary?: boolean
  truncated?: boolean
  content?: string
  entries?: string[]
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.temp',
  '.pnpm-store',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  'target',
])

const CACHE_TTL_MS = 5_000
const MAX_CACHE_ENTRIES = 24
const MAX_INDEX_FILES = 6_000
const MAX_WALK_DEPTH = 12
const MAX_REFERENCES = 12
const MAX_FILE_BYTES = 16_384
const MAX_FILE_LINES = 350
const MAX_TOTAL_BYTES = 48_000
const MAX_DIR_ENTRIES = 60

type IndexedItem = {
  path: string
  name: string
  dir: string
  kind: 'file' | 'dir'
  size?: number
}

type CacheEntry = {
  at: number
  items: IndexedItem[]
  truncated: boolean
}

const folderCache = new Map<string, CacheEntry>()

export function clearWorkspaceFileCache() {
  folderCache.clear()
}

function folderLabel(dir: string) {
  return basename(dir.replace(/[\\/]+$/, '')) || dir
}

function normalizeRel(input: string) {
  return input.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
}

function hasIgnoredSegment(relPath: string) {
  return relPath.split('/').some((seg) => IGNORED_DIRS.has(seg))
}

function isInvalidRelPath(clean: string) {
  if (/[:*?"<>|\x00-\x1f]/.test(clean)) return true
  const parts = clean.split('/')
  return parts.some((seg) => !seg || seg === '.' || seg === '..' || /[. ]$/.test(seg) || /^\.git$/i.test(seg))
}

function safeResolveInFolder(realBase: string, relInput: string, allowRoot = false): { rel: string; abs: string } | null {
  const clean = normalizeRel(relInput)
  if (!clean) {
    if (!allowRoot) return null
    return { rel: '', abs: realBase }
  }
  if (isInvalidRelPath(clean)) return null
  const candidate = resolve(realBase, clean)
  if (!existsSync(candidate)) return null
  let realTarget: string
  try {
    realTarget = realpathSync(candidate)
  } catch {
    return null
  }
  if (!inside(realBase, realTarget)) return null
  return { rel: clean, abs: realTarget }
}

function addParentDirs(dirs: Set<string>, relFile: string) {
  let idx = relFile.lastIndexOf('/')
  while (idx > 0) {
    const parent = relFile.slice(0, idx)
    if (dirs.has(parent)) break
    dirs.add(parent)
    idx = parent.lastIndexOf('/')
  }
}

function listWithGit(realBase: string): { items: IndexedItem[]; truncated: boolean } | null {
  let stdout: string
  try {
    stdout = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'],
      {
        cwd: realBase,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 3000,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
  } catch {
    return null
  }

  const rawFiles = stdout.split('\0').filter(Boolean)
  const items: IndexedItem[] = []
  const dirs = new Set<string>()
  const seenFiles = new Set<string>()
  let truncated = false

  for (const raw of rawFiles) {
    const rel = normalizeRel(raw)
    if (!rel || seenFiles.has(rel) || isInvalidRelPath(rel) || hasIgnoredSegment(rel)) continue
    if (seenFiles.size >= MAX_INDEX_FILES) {
      truncated = true
      break
    }
    const target = safeResolveInFolder(realBase, rel)
    if (!target) continue
    let st
    try {
      st = statSync(target.abs)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    seenFiles.add(rel)
    addParentDirs(dirs, rel)
    const slash = rel.lastIndexOf('/')
    items.push({
      path: rel,
      name: slash < 0 ? rel : rel.slice(slash + 1),
      dir: slash < 0 ? '' : rel.slice(0, slash),
      kind: 'file',
      size: st.size,
    })
  }

  // Include direct non-ignored, non-symlink subdirectories so empty top-level folders also appear.
  try {
    for (const entry of readdirSync(realBase, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue
      const rel = normalizeRel(entry.name)
      if (!rel || isInvalidRelPath(rel)) continue
      dirs.add(rel)
    }
  } catch {
    // Ignore top-level directory read errors after git listing succeeded.
  }

  for (const dirRel of dirs) {
    const target = safeResolveInFolder(realBase, dirRel)
    if (!target) continue
    const slash = dirRel.lastIndexOf('/')
    items.push({
      path: dirRel,
      name: slash < 0 ? dirRel : dirRel.slice(slash + 1),
      dir: slash < 0 ? '' : dirRel.slice(0, slash),
      kind: 'dir',
    })
  }

  return { items, truncated }
}

function walkFolder(realBase: string): { items: IndexedItem[]; truncated: boolean } {
  const items: IndexedItem[] = []
  const stack: { abs: string; rel: string; depth: number }[] = [{ abs: realBase, rel: '', depth: 0 }]
  let truncated = false

  while (stack.length) {
    const cur = stack.pop()!
    let entries
    try {
      entries = readdirSync(cur.abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (items.length >= MAX_INDEX_FILES) {
        truncated = true
        return { items, truncated }
      }
      if (IGNORED_DIRS.has(entry.name)) continue
      const rel = cur.rel ? cur.rel + '/' + entry.name : entry.name
      if (isInvalidRelPath(rel)) continue
      const abs = join(cur.abs, entry.name)

      if (entry.isSymbolicLink()) {
        // Never traverse symlinked directories; allow symlinked files only if realpath stays inside root.
        let realTarget: string
        let st
        try {
          realTarget = realpathSync(abs)
          if (!inside(realBase, realTarget)) continue
          st = statSync(realTarget)
        } catch {
          continue
        }
        if (st.isFile()) {
          items.push({ path: rel, name: entry.name, dir: cur.rel, kind: 'file', size: st.size })
        }
        continue
      }

      if (entry.isDirectory()) {
        items.push({ path: rel, name: entry.name, dir: cur.rel, kind: 'dir' })
        if (cur.depth + 1 < MAX_WALK_DEPTH) {
          stack.push({ abs, rel, depth: cur.depth + 1 })
        }
      } else if (entry.isFile()) {
        let size: number | undefined
        try {
          size = statSync(abs).size
        } catch {
          continue
        }
        items.push({ path: rel, name: entry.name, dir: cur.rel, kind: 'file', size })
      }
    }
  }

  return { items, truncated }
}

function indexFolder(rawDir: string): { realBase: string; items: IndexedItem[]; truncated: boolean } {
  let realBase: string
  try {
    realBase = realpathSync(rawDir)
    if (!statSync(realBase).isDirectory()) return { realBase: '', items: [], truncated: false }
  } catch {
    return { realBase: '', items: [], truncated: false }
  }

  const now = Date.now()
  const cached = folderCache.get(realBase)
  if (cached && now - cached.at < CACHE_TTL_MS) {
    return { realBase, items: cached.items, truncated: cached.truncated }
  }

  const result = listWithGit(realBase) ?? walkFolder(realBase)
  if (folderCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = folderCache.keys().next().value
    if (oldest !== undefined) folderCache.delete(oldest)
  }
  folderCache.set(realBase, { at: now, items: result.items, truncated: result.truncated })
  return { realBase, ...result }
}

export function formatMentionToken(relPath: string, kind: 'file' | 'dir', folderIndex: number, multiFolder: boolean) {
  const clean = normalizeRel(relPath)
  const withSlash = clean ? (kind === 'dir' ? clean + '/' : clean) : ''
  const needsQuotes = /\s/.test(withSlash)
  if (multiFolder) {
    if (!withSlash) return '@' + folderIndex + '/'
    return needsQuotes ? '@' + folderIndex + '/"' + withSlash + '"' : '@' + folderIndex + '/' + withSlash
  }
  return needsQuotes ? '@"' + withSlash + '"' : '@' + withSlash
}

function pathDepth(p: string) {
  if (!p) return 0
  return p.split('/').length
}

function fuzzyScore(needle: string, haystack: string): number {
  let ni = 0
  let score = 0
  let prevMatch = -2
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] !== needle[ni]) continue
    const chPrev = hi > 0 ? haystack[hi - 1] : '/'
    if (hi === prevMatch + 1) score += 8
    else if (chPrev === '/' || chPrev === '-' || chPrev === '_' || chPrev === '.' || chPrev === ' ') score += 5
    else score += 1
    prevMatch = hi
    ni++
  }
  if (ni !== needle.length) return 0
  return Math.min(90, score)
}

function scoreEntry(item: WorkspaceFileEntry, rawQuery: string, isDirBrowse: boolean): number {
  const q = rawQuery.toLowerCase()
  const pathL = item.path.toLowerCase()
  const nameL = item.name.toLowerCase()
  const folderTie = item.folder === 1 ? 10 : 0
  const kindTie = item.kind === 'file' ? 15 : 0

  if (isDirBrowse) {
    const prefix = q.replace(/\/+$/, '')
    if (!prefix) {
      return (item.path === '' ? 500 : Math.max(100, 400 - pathDepth(item.path) * 40)) + folderTie
    }
    if (!pathL.startsWith(prefix + '/')) return 0
    const prefixDepth = pathDepth(prefix)
    const entryDepth = pathDepth(item.path)
    const directBoost = entryDepth === prefixDepth + 1 ? 400 : Math.max(50, 250 - (entryDepth - prefixDepth) * 35)
    return directBoost + kindTie + folderTie
  }

  if (!q) {
    if (!item.path) return 900 - item.folder
    return Math.max(100, 600 - pathDepth(item.path) * 50) + folderTie
  }

  let base = 0
  if (pathL === q) base = 1000
  else if (nameL === q) base = 950
  else if (nameL.startsWith(q)) base = 800
  else if (pathL.startsWith(q)) base = 750
  else {
    const nameIdx = nameL.indexOf(q)
    if (nameIdx >= 0) {
      const prev = nameIdx > 0 ? nameL[nameIdx - 1] : '/'
      const boundary = prev === '-' || prev === '_' || prev === '.' || prev === ' ' || prev === '/' ? 40 : 0
      base = 600 + boundary
    } else {
      const pathIdx = pathL.indexOf(q)
      if (pathIdx >= 0) {
        const prev = pathIdx > 0 ? pathL[pathIdx - 1] : '/'
        const boundary = prev === '-' || prev === '_' || prev === '.' || prev === ' ' || prev === '/' ? 35 : 0
        base = 500 + boundary
      } else {
        const fName = fuzzyScore(q, nameL)
        if (fName > 0) base = 350 + fName
        else {
          const fPath = fuzzyScore(q, pathL)
          if (fPath > 0) base = 200 + fPath
        }
      }
    }
  }
  if (!base) return 0
  return base + kindTie + folderTie - Math.min(30, Math.floor(item.path.length / 6))
}

export function searchWorkspaceFiles(folders: string[], query = '', limit = 30): WorkspaceSearchResult {
  const cappedLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 30))
  const multi = folders.length > 1
  const folderMeta = folders.map((p, i) => ({ index: i + 1, name: folderLabel(p), path: p }))

  let q = String(query ?? '')
    .trim()
    .replace(/^@/, '')
    .replace(/^"|"$/g, '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')

  let restrictFolder: number | null = null
  if (multi) {
    const prefix = /^(\d+)(?:\/(.*))?$/.exec(q)
    if (prefix) {
      const num = Number(prefix[1])
      if (num >= 1 && num <= folders.length) {
        restrictFolder = num
        q = prefix[2] ?? ''
      }
    }
  }

  const isDirBrowse = q.endsWith('/') || (restrictFolder !== null && q === '')
  let truncated = false
  const scored: { entry: WorkspaceFileEntry; score: number }[] = []

  for (const meta of folderMeta) {
    if (restrictFolder !== null && meta.index !== restrictFolder) continue
    const indexed = indexFolder(meta.path)
    if (indexed.truncated) truncated = true

    if (multi && !isDirBrowse) {
      const rootEntry: WorkspaceFileEntry = {
        token: formatMentionToken('', 'dir', meta.index, true),
        display: '@' + meta.index + '/',
        path: '',
        name: meta.name,
        dir: '',
        kind: 'dir',
        folder: meta.index,
        folderName: meta.name,
      }
      const s = !q ? 850 - meta.index : meta.name.toLowerCase().includes(q.toLowerCase()) ? 640 - meta.index : 0
      if (s > 0) scored.push({ entry: rootEntry, score: s })
    }

    for (const item of indexed.items) {
      const display = (multi ? '@' + meta.index + '/' : '') + item.path + (item.kind === 'dir' ? '/' : '')
      const entry: WorkspaceFileEntry = {
        token: formatMentionToken(item.path, item.kind, meta.index, multi),
        display,
        path: item.path,
        name: item.name,
        dir: item.dir,
        kind: item.kind,
        folder: meta.index,
        folderName: meta.name,
        ...(item.size !== undefined ? { size: item.size } : {}),
      }
      const score = scoreEntry(entry, q, isDirBrowse)
      if (score > 0) scored.push({ entry, score })
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const depthDiff = pathDepth(a.entry.path) - pathDepth(b.entry.path)
    if (!q && depthDiff !== 0) return depthDiff
    if (a.entry.folder !== b.entry.folder) return a.entry.folder - b.entry.folder
    if (a.entry.kind !== b.entry.kind) return a.entry.kind === 'dir' ? -1 : 1
    return a.entry.path.localeCompare(b.entry.path)
  })

  if (scored.length > cappedLimit) truncated = true
  return {
    folders: folderMeta,
    items: scored.slice(0, cappedLimit).map((x) => x.entry),
    truncated,
  }
}

export type MentionCandidate = {
  raw: string
  folder?: number
  path: string
  quoted: boolean
}

const UNQUOTED_STOP_RE = /[^\s"'`<>|()[\]{},;，。！？、；：（）【】《》“”‘’]+/y
const QUOTED_RE = /"([^"\r\n]+)"/y
const MULTI_PREFIX_RE = /(\d+)\//y

export function extractMentionCandidates(text: string): MentionCandidate[] {
  const out: MentionCandidate[] = []
  const src = String(text ?? '')
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== '@') continue
    if (i > 0 && /[a-zA-Z0-9._%+-]/.test(src[i - 1])) continue

    const afterAt = i + 1
    if (afterAt >= src.length) break

    // Match @N/"quoted path"
    MULTI_PREFIX_RE.lastIndex = afterAt
    const mPrefix = MULTI_PREFIX_RE.exec(src)
    if (mPrefix) {
      const afterPrefix = mPrefix.index + mPrefix[0].length
      QUOTED_RE.lastIndex = afterPrefix
      const mQuoted = QUOTED_RE.exec(src)
      if (mQuoted) {
        out.push({
          raw: src.slice(i, mQuoted.index + mQuoted[0].length),
          folder: Number(mPrefix[1]),
          path: mQuoted[1],
          quoted: true,
        })
        i = mQuoted.index + mQuoted[0].length - 1
        continue
      }
    }

    // Match @"quoted path"
    QUOTED_RE.lastIndex = afterAt
    const mQuoted = QUOTED_RE.exec(src)
    if (mQuoted) {
      out.push({
        raw: src.slice(i, mQuoted.index + mQuoted[0].length),
        path: mQuoted[1],
        quoted: true,
      })
      i = mQuoted.index + mQuoted[0].length - 1
      continue
    }

    // Match unquoted @path or @N/path
    UNQUOTED_STOP_RE.lastIndex = afterAt
    const mUnquoted = UNQUOTED_STOP_RE.exec(src)
    if (!mUnquoted) continue
    const tokenBody = mUnquoted[0]
    const raw = src.slice(i, mUnquoted.index + tokenBody.length)
    const multiMatch = /^(\d+)\/(.*)$/.exec(tokenBody)
    if (multiMatch) {
      out.push({
        raw,
        folder: Number(multiMatch[1]),
        path: multiMatch[2],
        quoted: false,
      })
    } else {
      out.push({
        raw,
        path: tokenBody,
        quoted: false,
      })
    }
    i = mUnquoted.index + tokenBody.length - 1
  }
  return out
}

function readCappedFile(absPath: string, byteBudget: number): { content?: string; binary?: boolean; truncated: boolean } {
  const cap = Math.max(0, Math.min(MAX_FILE_BYTES, byteBudget))
  if (cap === 0) return { truncated: true }
  let fd: number
  try {
    fd = openSync(absPath, 'r')
  } catch {
    return { truncated: false }
  }
  try {
    const buf = Buffer.allocUnsafe(cap + 1)
    const bytesRead = readSync(fd, buf, 0, cap + 1, 0)
    const truncatedByBytes = bytesRead > cap
    const slice = buf.subarray(0, Math.min(bytesRead, cap))
    if (slice.includes(0)) {
      return { binary: true, truncated: truncatedByBytes }
    }
    let text = slice.toString('utf8')
    let truncated = truncatedByBytes
    const lines = text.split(/\r?\n/)
    if (lines.length > MAX_FILE_LINES) {
      text = lines.slice(0, MAX_FILE_LINES).join('\n')
      truncated = true
    }
    return { content: text, truncated }
  } finally {
    closeSync(fd)
  }
}

function listDirChildren(absDir: string): { entries: string[]; truncated: boolean } {
  try {
    const raw = readdirSync(absDir, { withFileTypes: true })
      .filter((e) => !IGNORED_DIRS.has(e.name))
      .map((e) => e.name + (e.isDirectory() ? '/' : ''))
      .sort((a, b) => a.localeCompare(b))
    return {
      entries: raw.slice(0, MAX_DIR_ENTRIES),
      truncated: raw.length > MAX_DIR_ENTRIES,
    }
  } catch {
    return { entries: [], truncated: false }
  }
}

export function resolveWorkspaceMentions(
  texts: string[],
  folders: string[],
  options?: { taskFolder?: number; taskCwd?: string },
): ResolvedWorkspaceReference[] {
  const multi = folders.length > 1
  const realFolders = folders.map((dir) => {
    try {
      const rp = realpathSync(dir)
      return statSync(rp).isDirectory() ? rp : ''
    } catch {
      return ''
    }
  })

  let realTaskCwd = ''
  if (options?.taskCwd) {
    try {
      const rp = realpathSync(options.taskCwd)
      if (statSync(rp).isDirectory()) realTaskCwd = rp
    } catch {
      realTaskCwd = ''
    }
  }

  const resolved: ResolvedWorkspaceReference[] = []
  const seen = new Set<string>()
  let remainingBytes = MAX_TOTAL_BYTES

  for (const text of texts) {
    if (resolved.length >= MAX_REFERENCES) break
    if (!text || !text.includes('@')) continue
    for (const candidate of extractMentionCandidates(text)) {
      if (resolved.length >= MAX_REFERENCES) break

      let folderIdx = 1
      let relPath = candidate.path
      if (multi && candidate.folder !== undefined) {
        if (candidate.folder < 1 || candidate.folder > realFolders.length) continue
        folderIdx = candidate.folder
      } else if (!multi && candidate.folder !== undefined) {
        // In single-folder workspaces, treat e.g. @1/foo as a literal relative path inside folder 1.
        relPath = candidate.folder + '/' + candidate.path
      }

      const canonicalBase =
        realTaskCwd && (options?.taskFolder ?? 1) === folderIdx ? realTaskCwd : realFolders[folderIdx - 1]
      if (!canonicalBase) continue

      const allowRoot = multi && candidate.folder !== undefined && !normalizeRel(relPath)
      let hit = safeResolveInFolder(canonicalBase, relPath, allowRoot)
      if (!hit && !candidate.quoted) {
        // Strip trailing prose punctuation (e.g. "Check @src/server.ts.") while keeping dotfiles intact.
        let trimmed = relPath
        while (!hit && /[.,:;!?]$/.test(trimmed)) {
          trimmed = trimmed.slice(0, -1)
          if (!trimmed) break
          hit = safeResolveInFolder(canonicalBase, trimmed, allowRoot)
        }
      }
      if (!hit) continue

      const dedupKey = folderIdx + ':' + hit.rel.toLowerCase()
      if (seen.has(dedupKey)) continue

      let st
      try {
        st = statSync(hit.abs)
      } catch {
        continue
      }

      if (st.isFile()) {
        seen.add(dedupKey)
        const fileRes = readCappedFile(hit.abs, remainingBytes)
        if (fileRes.content) {
          remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(fileRes.content, 'utf8'))
        }
        resolved.push({
          mention: formatMentionToken(hit.rel, 'file', folderIdx, multi),
          folder: folderIdx,
          path: hit.rel,
          kind: 'file',
          size: st.size,
          ...(fileRes.binary ? { binary: true } : {}),
          ...(fileRes.truncated ? { truncated: true } : {}),
          ...(fileRes.content !== undefined ? { content: fileRes.content } : {}),
        })
      } else if (st.isDirectory()) {
        seen.add(dedupKey)
        const dirRes = listDirChildren(hit.abs)
        resolved.push({
          mention: formatMentionToken(hit.rel, 'dir', folderIdx, multi),
          folder: folderIdx,
          path: hit.rel,
          kind: 'dir',
          entries: dirRes.entries,
          ...(dirRes.truncated ? { truncated: true } : {}),
        })
      }
    }
  }

  return resolved
}
