import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Engine } from '../src/engine.ts'
import { defaultConfig, temp, type Adapter, type Run, type Workspace } from '../src/model.ts'
import { controlServer } from '../src/server.ts'
import { Store } from '../src/store.ts'
import { integrate } from '../src/workspace.ts'

process.env.GIT_CEILING_DIRECTORIES = temp

function fixture() {
  mkdirSync(temp, { recursive: true })
  const base = mkdtempSync(join(temp, 'workspace-'))
  const folders = ['client app', '服务'].map((name) => {
    const dir = join(base, name)
    mkdirSync(dir)
    return realpathSync(dir)
  })
  return { base, folders, file: join(base, 'store.sqlite') }
}

const spec = {
  goal: 'Change both projects',
  nonGoals: [],
  facts: [],
  acceptance: [{ statement: 'checked', source: 'user' }],
  simple: false,
  singleFile: '',
  questions: [],
  risks: [],
}
const review = { verdict: 'approve', task: '', report: 'Verified', instructions: '' }
const task = (folder: number, depends: string[] = []) => ({
  id: 'job' + folder,
  goal: 'Update',
  kind: 'implement',
  contract: '',
  provider: null,
  owned_paths: ['shared.txt'],
  depends,
  folder,
})

function makeEngine(file: string, execute: Adapter['execute']) {
  const cfg = defaultConfig()
  cfg.port = 0
  cfg.confirmPlan = false
  return new Engine(new Store(file), cfg, {
    async doctor() {
      return 'Ready'
    },
    execute,
  })
}
async function start(ctx: TestContext, engine: Engine) {
  ctx.after(async () => {
    await engine.stop()
    engine.store.db.close()
  })
  await engine.start()
}
async function settle(run: Run) {
  for (let i = 0; i < 500 && run.status === 'running'; i++) await delay(10)
  assert.notEqual(run.status, 'running')
}

test('folder picker, saved workspace selection and history survive edits and restart', async (ctx) => {
  const { base, folders, file } = fixture()
  const pause = async () => JSON.stringify({ ...spec, questions: ['Which file?'] })
  const engine = makeEngine(file, pause)
  const app = controlServer(engine)
  await app.listen()
  ctx.after(() => app.shutdown())
  const addr = app.server.address()
  assert(addr && typeof addr !== 'string')
  const url = 'http://127.0.0.1:' + addr.port + '/api/'
  const post = (path: string, body: unknown) =>
    fetch(url + path, {
      method: 'POST',
      headers: { 'x-orca': '1' },
      body: JSON.stringify(body),
    })
  assert.equal((await fetch(url + 'folders', { method: 'POST' })).status, 403)
  const listing = (await (await post('folders', { path: base })).json()) as { folders: string[] }
  assert.deepEqual(listing.folders.sort(), [...folders].sort())
  for (const paths of [[], ['relative'], [file], [join(base, 'missing')], [folders[0], folders[0] + '/.']])
    assert.equal((await post('workspaces', { name: 'Project', folders: paths })).status, 400)
  const created = await post('workspaces', { name: ' Project ', folders })
  assert.equal(created.status, 201)
  const w = (await created.json()) as Workspace
  assert.equal(w.name, 'Project')
  assert.equal((await post('workspaces', { name: 'project', folders })).status, 400)
  const input = { workspace_id: w.id, raw_prompt: 'test' }
  assert.equal((await post('runs', { ...input, workspace_path: base })).status, 400)
  assert.equal((await post('runs', { ...input, workspace_id: 'missing' })).status, 400)
  const run = (await (await post('runs', { ...input, workspace_path: folders[1] })).json()) as Run
  assert.equal(run.workspace_path, folders[1])
  assert.deepEqual(run.workspace_folders, [folders[1], folders[0]])
  assert.equal((await post('workspaces/' + w.id, { name: 'Renamed', folders: [folders[0]] })).status, 200)
  const list = (await (await fetch(url + 'runs')).json()) as Run[]
  assert.equal(list[0].workspace_id, w.id)
  assert.deepEqual(list[0].workspace_folders, run.workspace_folders)
  await app.shutdown()
  const next = makeEngine(file, pause)
  await start(ctx, next)
  assert.equal(next.workspaces.get(w.id).name, 'Renamed')
  assert.equal(next.get(run.id).workspace_name, 'Project')
  assert.deepEqual(next.submit(input).workspace_folders, [folders[0]])
})

test('path-only runs keep one root and older snapshots migrate even with missing directories', async (ctx) => {
  const { base, folders, file } = fixture()
  const engine = makeEngine(file, async () => '')
  engine.workspaces.save({ name: 'Pair', folders })
  const run = engine.submit({ workspace_path: folders[0], raw_prompt: 'legacy' })
  engine.abort(run)
  assert.deepEqual(run.workspace_folders, [folders[0]])
  delete run.workspace_id
  delete run.workspace_folders
  delete run.workspace_name
  run.workspace_path = join(base, 'offline')
  engine.store.saveRun(run)
  await engine.stop()
  engine.store.db.close()
  const next = makeEngine(file, async () => '')
  await start(ctx, next)
  const old = next.store.all()[0]
  assert.equal(old.updated, run.updated)
  assert.equal(next.workspaces.get(old.workspace_id!).name, 'offline')
  assert.deepEqual(old.workspace_folders, [run.workspace_path])
})

test('fast path can target a secondary folder and rejects out-of-scope citations or tasks', async (ctx) => {
  const { folders, file } = fixture()
  writeFileSync(join(folders[1], 'feature.txt'), 'demo')
  let target = '@2/feature.txt'
  const engine = makeEngine(file, async (q) => {
    if (q.stage === 'intake')
      return JSON.stringify({
        ...spec,
        simple: true,
        singleFile: target,
        facts: [{ statement: 'feature', source: 'file:' + target }],
      })
    if (q.stage === 'plan') return JSON.stringify({ tasks: [task(3)], blockers: [], risks: [] })
    if (q.stage === 'review') return JSON.stringify(review)
    return 'ok'
  })
  await start(ctx, engine)
  const w = engine.workspaces.save({ name: 'Pair', folders })
  const submit = (fastPath = true) => engine.submit({ workspace_id: w.id, raw_prompt: 'quick', fastPath })
  const run = submit()
  await settle(run)
  assert.equal(run.status, 'completed')
  assert.equal(run.tasks[0].cwd, folders[1])
  assert.deepEqual(run.tasks[0].owned_paths, ['feature.txt'])
  const wrongFolder = submit(false)
  await settle(wrongFolder)
  assert.match(wrongFolder.gates[0].message, /Unknown workspace folder/)
  target = '@2/../feature.txt'
  const traversal = submit()
  await settle(traversal)
  assert.match(traversal.gates[0].message, /Invalid owned path/)
})

test('two Git roots isolate the same relative path, preflight both before merging and clean up', async (ctx) => {
  const { folders, file } = fixture()
  for (const cwd of folders) {
    const git = (...args: string[]) => execFileSync('git', args, { cwd })
    git('init', '-b', 'main')
    git('config', 'user.email', 'test@example.test')
    git('config', 'user.name', 'Orca Test')
    git('commit', '--allow-empty', '-m', 'base')
  }
  const prompts: string[] = []
  const engine = makeEngine(file, async (q) => {
    prompts.push(q.prompt)
    if (q.stage === 'intake') return JSON.stringify(spec)
    if (q.stage === 'plan') return JSON.stringify({ tasks: [task(1), task(2, ['job1'])], blockers: [], risks: [] })
    if (q.stage === 'review') return JSON.stringify(review)
    writeFileSync(join(q.cwd, 'shared.txt'), q.task!)
    return 'ok'
  })
  await start(ctx, engine)
  const w = engine.workspaces.save({ name: 'Pair', folders })
  const run = engine.submit({ workspace_id: w.id, raw_prompt: 'both' })
  await settle(run)
  assert.equal(run.gates.at(-1)?.kind, 'merge_confirm', run.gates.at(-1)?.message)
  assert(prompts.every((s) => folders.every((dir) => s.includes(JSON.stringify(dir)))))
  assert.deepEqual(
    run.tasks.map((t) => t.repository),
    folders,
  )
  assert.deepEqual(Object.keys(integrate(run)), folders)
  writeFileSync(join(folders[1], 'pending'), 'pending')
  assert.throws(() => integrate(run, true), /Clean the target/)
  assert(!existsSync(join(folders[0], 'shared.txt')))
  execFileSync('git', ['add', 'pending'], { cwd: folders[1] })
  execFileSync('git', ['commit', '-m', 'pending'], { cwd: folders[1] })
  engine.merge(run)
  for (const [index, dir] of folders.entries())
    assert.equal(readFileSync(join(dir, 'shared.txt'), 'utf8'), 'job' + (index + 1))
  engine.clean(run)
  assert(run.tasks.every((t) => t.cleaned && !existsSync(t.cwd)))
})
