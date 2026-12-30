import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Engine } from '../src/engine.ts'
import { defaultConfig, temp, type Adapter, type Run, type Workspace } from '../src/model.ts'
import { controlServer } from '../src/server.ts'
import { Store } from '../src/store.ts'
import {
  clearWorkspaceFileCache,
  resolveWorkspaceMentions,
  searchWorkspaceFiles,
} from '../src/workspace-files.ts'

process.env.GIT_CEILING_DIRECTORIES = temp

function fixture() {
  mkdirSync(temp, { recursive: true })
  const base = mkdtempSync(join(temp, 'mentions-'))
  const f1 = join(base, 'client app')
  const f2 = join(base, '服务')
  mkdirSync(join(f1, 'src', 'nested'), { recursive: true })
  mkdirSync(join(f1, '.git'), { recursive: true })
  mkdirSync(join(f1, 'node_modules', 'pkg'), { recursive: true })
  mkdirSync(join(f1, '.temp'), { recursive: true })
  mkdirSync(join(f1, '.agents'), { recursive: true })
  mkdirSync(join(f2, 'docs'), { recursive: true })

  writeFileSync(join(base, 'outside.txt'), 'SECRET_OUTSIDE_WORKSPACE')
  writeFileSync(join(f1, 'src', 'app.ts'), 'export const app = 1\n')
  writeFileSync(join(f1, 'src', 'server.ts'), 'export const server = 2\n')
  writeFileSync(join(f1, 'src', 'nested', 'deep.ts'), 'export const deep = 3\n')
  writeFileSync(join(f1, 'notes file.txt'), 'notes with spaces\n')
  writeFileSync(join(f1, 'extra.txt'), 'clarified context\n')
  writeFileSync(join(f1, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(f1, '.agents', 'guide.md'), 'agent guide\n')
  writeFileSync(join(f1, '.git', 'config'), '[core]\n')
  writeFileSync(join(f1, 'node_modules', 'pkg', 'index.js'), 'module.exports = {}\n')
  writeFileSync(join(f1, '.temp', 'scratch.log'), 'temp log\n')
  writeFileSync(join(f1, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]))
  writeFileSync(join(f1, 'big.txt'), Array.from({ length: 450 }, (_, i) => 'line ' + (i + 1)).join('\n'))

  writeFileSync(join(f2, 'notes.md'), '# service notes\n')
  writeFileSync(join(f2, '功能.txt'), '中文内容\n')
  writeFileSync(join(f2, 'my file.txt'), 'secondary spaces\n')
  writeFileSync(join(f2, 'docs', 'api.md'), 'api doc\n')

  clearWorkspaceFileCache()
  return {
    base: realpathSync(base),
    folders: [realpathSync(f1), realpathSync(f2)],
    file: join(base, 'store.sqlite'),
  }
}

function makeEngine(file: string, execute: Adapter['execute']) {
  const cfg = defaultConfig()
  cfg.port = 0
  cfg.confirmPlan = false
  cfg.fastPath = false
  return new Engine(new Store(file), cfg, {
    async doctor() {
      return 'Ready'
    },
    execute,
  })
}

async function settle(run: Run) {
  for (let i = 0; i < 500 && run.status === 'running'; i++) await delay(10)
  assert.notEqual(run.status, 'running')
}

function extractPromptJson(prompt: string) {
  const lines = prompt.split('\n')
  const jsonLine = lines.findLast((l) => l.trim().startsWith('{'))
  assert(jsonLine, 'Expected JSON payload in prompt')
  return JSON.parse(jsonLine)
}

test('searchWorkspaceFiles scopes to workspace, ignores noise dirs, ranks dir drill-down and handles multi-folder', () => {
  const { base, folders } = fixture()
  const outsideLink = join(folders[0], 'escape.txt')
  let symlinkCreated = false
  try {
    symlinkSync(join(base, 'outside.txt'), outsideLink, 'file')
    symlinkCreated = true
  } catch {
    // Windows without symlink privilege/Developer Mode skips symlink escape creation.
  }
  clearWorkspaceFileCache()

  const singleAll = searchWorkspaceFiles([folders[0]], '', 100)
  const paths = singleAll.items.map((x) => x.path)
  assert(paths.includes('src/app.ts'))
  assert(paths.includes('.agents/guide.md'))
  assert(paths.includes('.gitignore'))
  assert(!paths.some((p) => p.startsWith('.git/') || p === '.git'))
  assert(!paths.some((p) => p.startsWith('node_modules/') || p === 'node_modules'))
  assert(!paths.some((p) => p.startsWith('.temp/') || p === '.temp'))
  assert(!paths.some((p) => p.includes('outside.txt')))
  if (symlinkCreated) {
    assert(!paths.includes('escape.txt'), 'Symlink escaping workspace must be excluded')
    const escaped = resolveWorkspaceMentions(['@escape.txt'], [folders[0]])
    assert.equal(escaped.length, 0)
  }

  // Space quoting in single-folder mode.
  const spaceHit = searchWorkspaceFiles([folders[0]], 'notes file', 10)
  assert.equal(spaceHit.items[0].token, '@"notes file.txt"')

  // Directory drill-down ranks direct children before deep descendants.
  const srcChildren = searchWorkspaceFiles([folders[0]], 'src/', 20)
  const srcPaths = srcChildren.items.map((x) => x.path)
  assert(srcPaths.indexOf('src/app.ts') < srcPaths.indexOf('src/nested/deep.ts'))
  assert(srcPaths.indexOf('src/server.ts') < srcPaths.indexOf('src/nested/deep.ts'))

  // Fuzzy match finds app.ts.
  const fuzzy = searchWorkspaceFiles([folders[0]], 'srapp', 10)
  assert(fuzzy.items.some((x) => x.path === 'src/app.ts'))

  // Multi-folder prefixes and filtering.
  const multi = searchWorkspaceFiles(folders, '', 100)
  assert(multi.items.some((x) => x.token === '@1/'))
  assert(multi.items.some((x) => x.token === '@2/'))
  const onlySecond = searchWorkspaceFiles(folders, '@2/', 50)
  assert(onlySecond.items.length > 0)
  assert(onlySecond.items.every((x) => x.folder === 2))
  assert(onlySecond.items.some((x) => x.token === '@2/功能.txt'))
  assert(onlySecond.items.some((x) => x.token === '@2/"my file.txt"'))
})

test('resolveWorkspaceMentions resolves valid links and rejects traversal, emails and noise', () => {
  const { folders } = fixture()
  const refs = resolveWorkspaceMentions(
    [
      'Check @src/app.ts. Also @"notes file.txt" and 请修改@src/，谢谢。',
      'Email dev@example.com or missing @types/node must be ignored.',
      'Reject @../outside.txt @../../etc/passwd @.git/config @C:/Windows/win.ini',
      'Read @blob.bin and @big.txt',
    ],
    [folders[0]],
  )

  const byPath = new Map(refs.map((r) => [r.path, r]))
  assert.equal(byPath.get('src/app.ts')?.content, 'export const app = 1\n')
  assert.equal(byPath.get('notes file.txt')?.content, 'notes with spaces\n')
  assert.equal(byPath.get('src')?.kind, 'dir')
  assert(byPath.get('src')?.entries?.includes('app.ts'))
  assert(byPath.get('src')?.entries?.includes('nested/'))
  assert.equal(byPath.get('blob.bin')?.binary, true)
  assert.equal(byPath.get('blob.bin')?.content, undefined)
  assert.equal(byPath.get('big.txt')?.truncated, true)
  assert(!refs.some((r) => r.path.includes('outside') || r.path.includes('win.ini') || r.path.includes('.git')))

  // Multi-folder resolution including Chinese and quoted space filenames.
  const multiRefs = resolveWorkspaceMentions(
    ['@2/功能.txt @2/"my file.txt" @1/src/app.ts @2/../outside.txt @9/src/app.ts'],
    folders,
  )
  assert.deepEqual(
    multiRefs.map((r) => r.mention),
    ['@2/功能.txt', '@2/"my file.txt"', '@1/src/app.ts'],
  )
  assert.equal(multiRefs[0].content, '中文内容\n')
  assert.equal(multiRefs[1].content, 'secondary spaces\n')
})

test('HTTP POST /api/workspace-files enforces local auth, workspace containment, and serves mentions.js', async (ctx: TestContext) => {
  const { base, folders, file } = fixture()
  const engine = makeEngine(file, async () =>
    JSON.stringify({
      goal: 'check',
      nonGoals: [],
      facts: [],
      acceptance: [{ statement: 'ok', source: 'user' }],
      questions: ['Which one?'],
      simple: false,
      singleFile: '',
      risks: [],
    }),
  )
  const app = controlServer(engine)
  await app.listen()
  ctx.after(() => app.shutdown())
  const addr = app.server.address()
  assert(addr && typeof addr !== 'string')
  const origin = 'http://127.0.0.1:' + addr.port
  const post = (route: string, body: unknown) =>
    fetch(origin + '/api/' + route, {
      method: 'POST',
      headers: { 'x-dove': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  // Static mentions.js asset is served.
  const jsRes = await fetch(origin + '/mentions.js')
  assert.equal(jsRes.status, 200)
  assert.match(jsRes.headers.get('content-type') || '', /text\/javascript/)

  // Missing X-Dove header is rejected.
  assert.equal(
    (await fetch(origin + '/api/workspace-files', { method: 'POST', body: JSON.stringify({}) })).status,
    403,
  )

  const created = await post('workspaces', { name: 'Pair', folders })
  assert.equal(created.status, 201)
  const w = (await created.json()) as Workspace

  // Reject unknown workspace and mismatched workspace_path outside the saved workspace.
  assert.equal((await post('workspace-files', { workspace_id: 'missing', query: '' })).status, 400)
  assert.equal((await post('workspace-files', { workspace_id: w.id, workspace_path: base, query: '' })).status, 400)

  // Respects swapped primary folder order.
  const swapped = (await (
    await post('workspace-files', { workspace_id: w.id, workspace_path: folders[1], query: '功能' })
  ).json()) as { folders: { index: number; path: string }[]; items: { token: string; folder: number }[] }
  assert.equal(swapped.folders[0].path, folders[1])
  assert.equal(swapped.items[0].folder, 1)
  assert.equal(swapped.items[0].token, '@1/功能.txt')

  // Scopes strictly to run_id snapshot.
  const run = (await (
    await post('runs', { workspace_id: w.id, raw_prompt: 'Inspect @1/src/app.ts' })
  ).json()) as Run
  const byRun = (await (await post('workspace-files', { run_id: run.id, query: 'server.ts' })).json()) as {
    items: { token: string }[]
  }
  assert.equal(byRun.items[0].token, '@1/src/server.ts')
})

test('engine injects only in-workspace referenced_files across stages, clarifications, and worktrees', async (ctx: TestContext) => {
  const { folders, file } = fixture()
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd })
  git(folders[0], 'init', '-b', 'main')
  git(folders[0], 'config', 'user.email', 'test@example.test')
  git(folders[0], 'config', 'user.name', 'Dove Test')
  git(folders[0], 'add', '.')
  git(folders[0], 'commit', '-m', 'init')

  const seenByStage: { stage: string; task?: string; payload: any; prompt: string }[] = []
  let intakeCount = 0
  const engine = makeEngine(file, async (q) => {
    seenByStage.push({ stage: q.stage, task: q.task, payload: extractPromptJson(q.prompt), prompt: q.prompt })
    if (q.stage === 'intake') {
      intakeCount++
      return JSON.stringify({
        goal: 'Update linked files',
        nonGoals: [],
        facts: [],
        acceptance: [{ statement: 'checked', source: 'user' }],
        questions: intakeCount === 1 ? ['Anything else?'] : [],
        simple: false,
        singleFile: '',
        risks: [],
      })
    }
    if (q.stage === 'plan') {
      return JSON.stringify({
        tasks: [
          {
            id: 't1',
            goal: 'Update app',
            kind: 'implement',
            provider: null,
            depends: [],
            owned_paths: ['src/app.ts'],
            contract: '',
            folder: 1,
          },
          {
            id: 't2',
            goal: 'Update notes',
            kind: 'docs',
            provider: null,
            depends: ['t1'],
            owned_paths: ['notes.md'],
            contract: '',
            folder: 2,
          },
        ],
        blockers: [],
        risks: [],
      })
    }
    if (q.stage === 'review') {
      return JSON.stringify({ verdict: 'approve', task: '', report: 'Verified', instructions: '' })
    }
    return 'done'
  })
  ctx.after(async () => {
    await engine.stop()
    engine.store.db.close()
  })
  await engine.start()

  const w = engine.workspaces.save({ name: 'Pair', folders })
  const run = engine.submit({
    workspace_id: w.id,
    raw_prompt: 'Inspect @1/src/app.ts and @2/notes.md but never @../outside.txt',
  })
  await settle(run)
  assert.equal(run.status, 'waiting')
  engine.answer(run, run.gates.at(-1)!.id, 'Also check @1/extra.txt')
  await settle(run)
  assert.equal(run.gates.at(-1)?.kind, 'merge_confirm', run.gates.at(-1)?.message)
  engine.answer(run, run.gates.at(-1)!.id, 'skip')
  await settle(run)
  assert.equal(run.status, 'completed', run.gates.at(-1)?.message)
  engine.clean(run)

  // Every prompt must exclude outside.txt and include the valid linked files.
  for (const call of seenByStage) {
    assert(!call.prompt.includes('SECRET_OUTSIDE_WORKSPACE'), 'Outside file leaked into ' + call.stage)
    const mentions = (call.payload.referenced_files ?? []).map((r: any) => r.mention)
    assert(mentions.includes('@1/src/app.ts'))
    assert(mentions.includes('@2/notes.md'))
  }
  const secondIntake = seenByStage.filter((c) => c.stage === 'intake')[1]
  assert(secondIntake.payload.referenced_files.some((r: any) => r.mention === '@1/extra.txt'))

  // Run without @ mentions omits referenced_files completely.
  seenByStage.length = 0
  const plain = engine.submit({ workspace_id: w.id, raw_prompt: 'Plain prompt with no links' })
  await settle(plain)
  assert.equal(plain.status, 'waiting')
  assert.equal(Object.hasOwn(seenByStage[0].payload, 'referenced_files'), false)

  // Git worktree task reads its own folder's referenced file from t.cwd rather than the main working tree.
  const wtRoot = mkdtempSync(join(temp, 'wt-'))
  writeFileSync(join(wtRoot, 'wt-only.txt'), 'FROM_WORKTREE_COPY')
  const wtRefs = resolveWorkspaceMentions(['@wt-only.txt'], [folders[0]], {
    taskFolder: 1,
    taskCwd: wtRoot,
  })
  assert.equal(wtRefs.length, 1)
  assert.equal(wtRefs[0].content, 'FROM_WORKTREE_COPY')
})
