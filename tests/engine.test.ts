import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  temp,
  defaultConfig,
  plan,
  validatePlan,
  validateSpec,
  ownsPath,
  type Adapter,
  type Request,
  type Run,
} from '../src/model.ts'
import { Store } from '../src/store.ts'
import { Engine } from '../src/engine.ts'
import { decoder } from '../src/adapters.ts'
import { integrate } from '../src/workspace.ts'
import { auditModelCatalog, effectiveCooldownUntil, resetTime } from '../src/routing.ts'

// Non-Git fixtures live under the project's ignored temp directory.
process.env.GIT_CEILING_DIRECTORIES = temp

const spec = {
  goal: 'Change module',
  nonGoals: [],
  facts: [],
  acceptance: [{ statement: 'works', source: 'user' }],
  simple: false,
  singleFile: 'a.txt',
  questions: [],
  risks: [],
}
const task = (id: string, path: string, depends: string[] = []) => ({
  id,
  goal: id,
  owned_paths: [path],
  depends,
  kind: 'implement',
  provider: null,
  contract: '',
})
const approve = { verdict: 'approve', task: '', report: 'Verified', instructions: '' }
class MockAdapter implements Adapter {
  requests: Request[] = []
  respond: (q: Request) => any
  constructor(fn: (q: Request) => any) {
    this.respond = fn
  }
  async doctor() {
    return 'OK'
  }
  async execute(q: Request) {
    this.requests.push(q)
    q.emit({ type: 'session', value: q.resume ?? 's' + this.requests.length })
    const result = await this.respond(q)
    return typeof result === 'string' ? result : JSON.stringify(result)
  }
}
async function setup(ctx: TestContext, fn: (q: Request) => any) {
  mkdirSync(temp, { recursive: true })
  const path = mkdtempSync(join(temp, 'test-'))
  const workspace = join(path, 'repo')
  mkdirSync(workspace)
  const mock = new MockAdapter(fn)
  const cfg = defaultConfig()
  cfg.worktrees = false
  const store = new Store(join(path, 'db.sqlite'))
  const engine = new Engine(store, cfg, mock)
  await engine.start()
  ctx.after(async () => {
    await engine.stop()
    store.db.close()
  })
  const start = () => engine.submit({ workspace_path: workspace, raw_prompt: 'Change module' })
  return { engine, store, cfg, mock, start, workspace }
}
async function until(r: Run, status: Run['status']) {
  for (let i = 0; i < 500 && r.status !== status; i++) await sleep(10)
  assert.equal(r.status, status, JSON.stringify(r.gates.at(-1)))
}
function answer(engine: Engine, r: Run, kind: string, value: string) {
  const gate = r.gates.at(-1)!
  assert.equal(gate.kind, kind)
  engine.answer(r, gate.id, value)
}
test('clarify → approval → parallel writers + path lock → 429 → handoff → revise → review', async (ctx) => {
  let intake = 0,
    review = 0,
    concurrent = 0,
    peak = 0
  const active = new Set<string>()
  const { engine, store, mock, start, cfg } = await setup(ctx, async (q) => {
    if (q.stage === 'intake') return { ...spec, questions: intake++ ? [] : ['Which target?'] }
    assert.match(q.prompt, /My answer/)
    if (q.stage === 'plan')
      return {
        tasks: [task('a', 'lib'), task('b', 'LIB/b'), task('c', 'other'), task('d', 'd', ['a', 'c'])],
        blockers: ['Risk'],
        risks: [],
      }
    if (q.stage === 'review')
      return review++ ? approve : { ...approve, verdict: 'revise', task: 'a', instructions: 'check a' }
    if (q.task === 'a' && q.provider === 'codex') throw Error('429 retry after 15m')
    if (q.task === 'a' && !q.resume) assert.match(q.prompt, /HandoffBrief/)
    if (q.task === 'b') assert(!active.has('a'))
    if (q.task === 'd') assert(!active.has('c') && !active.has('a'))
    active.add(q.task!)
    peak = Math.max(peak, ++concurrent)
    await sleep(30)
    concurrent--
    active.delete(q.task!)
    return 'finished'
  })
  cfg.maxWorkers = 2
  const r = start()
  await until(r, 'waiting')
  answer(engine, r, 'clarification', 'My answer')
  await until(r, 'waiting')
  answer(engine, r, 'approval', 'approve')
  await until(r, 'completed')
  assert.equal(peak, 2)
  assert.equal(r.tasks.length, 4)
  assert.equal(r.revisions, 1)
  const a = r.attempts.filter((x) => x.task === 'a')
  assert.equal(a.length, 3)
  assert.equal(a[2].resume, a[1].session)
  assert.equal(a[1].provider, 'claude')
  assert(store.health.codex.cooldown_until > Date.now())
  assert(store.health.codex.limited_since)
  assert.equal(mock.requests.at(-1)?.provider, 'agy')
  const events = store.replay(0, r.id)
  assert.deepEqual(store.replay(events[2].seq, r.id), events.slice(3))
  assert.deepEqual(store.all()[0].report, r.report)
})
test('schema repair resumes once, fast path, reviewer handoff and manual session reuse', async (ctx) => {
  let first = true,
    reviews = 0
  const { engine, start, mock } = await setup(ctx, (q) => {
    if (q.stage === 'intake') {
      if (first) {
        first = false
        return 'broken'
      }
      return { ...spec, simple: true }
    }
    if (q.stage === 'review') return reviews++ ? approve : { ...approve, verdict: 'handoff', task: 'main' }
    return 'worker'
  })
  const r = start()
  await until(r, 'completed')
  assert.equal(mock.requests[1].resume, 's1')
  assert.equal(
    r.stages.some((s) => s.stage === 'plan'),
    false,
  )
  assert.equal(r.tasks[0].handoffs, 1)
  const previous = r.attempts.findLast((a) => a.task)!
  engine.manual(r, 'main', 'resume', 'Check again')
  await until(r, 'completed')
  assert.equal(r.attempts.findLast((a) => a.task)?.resume, previous.session)
  engine.manual(r, 'main', 'handoff', 'Finish it', 'agy')
  await until(r, 'completed')
  assert.equal(r.attempts.findLast((a) => a.task)?.provider, 'agy')
})
test('cooldown persists and wakes after restart or manual clear', async (ctx) => {
  const { engine, store, cfg, mock, start } = await setup(ctx, (q) =>
    q.stage === 'intake' ? { ...spec, simple: true } : q.stage === 'review' ? approve : 'ok',
  )
  for (const h of Object.values(store.health)) h.cooldown_until = Date.now() + 60000
  const r = start()
  await until(r, 'cooldown')
  await engine.stop()
  const second = new Engine(store, cfg, mock)
  await second.start()
  const restored = second.get(r.id)
  assert.equal(restored.status, 'cooldown')
  second.clear('codex')
  await until(restored, 'completed')
  for (const h of Object.values(store.health)) h.cooldown_until = Date.now() + 100
  const auto = second.submit({ workspace_path: r.workspace_path, raw_prompt: 'auto' })
  await until(auto, 'completed')
  await second.stop()
  assert.equal(resetTime('429 retry after 300h', 0, 0), 86400000)
  assert.deepEqual(
    [0, 1, 2, 3].map((n) => resetTime('quota', n, 0)),
    [900000, 1800000, 3600000, 3600000],
  )
})
test('an old approval cannot restore full automation after it is disabled', async (ctx) => {
  const { engine, workspace, cfg, mock } = await setup(ctx, () => ({
    ...spec, simple: true, risks: ['Confirm scope'],
  }))
  cfg.allowFullAuto = true
  const r = engine.submit({ workspace_path: workspace, raw_prompt: 'Change module', permission: 'full_auto' })
  await until(r, 'waiting')
  cfg.allowFullAuto = false
  answer(engine, r, 'approval', 'approve')
  await until(r, 'waiting')
  assert.match(r.gates.at(-1)!.message, /disabled/)
  assert.equal(mock.requests.length, 1)
})

test('invalid dependencies, ownership traversal and oversized plans fail validation', () => {
  for (const tasks of [
    [task('a', 'x', ['a'])],
    [task('a', 'x', ['b'])],
    [task('a', '../x')],
    [task('a', 'C:\\bad')],
    Array(9).fill(task('a', 'x')),
  ]) {
    assert.throws(() => validatePlan(plan.parse({ tasks, risks: [], blockers: [] }), temp))
  }
})

test('stopping during a worker resumes the recorded session and preserves a pending escalation', async (ctx) => {
  let reviews = 0
  const { engine, store, cfg, mock, start } = await setup(ctx, (q) => {
    if (q.stage === 'intake') return { ...spec, simple: true }
    if (q.stage === 'review')
      return reviews++ ? approve : { ...approve, verdict: 'escalate', instructions: 'Confirm target' }
    if (q.resume) return 'continued'
    return new Promise((_, fail) => q.signal.addEventListener('abort', () => fail(Error('stop'))))
  })
  const r = start()
  while (!r.attempts.some((a) => a.task)) await sleep(10)
  const session = store.all()[0].attempts.at(-1)?.session
  assert(session)
  await engine.stop()
  const recovering = new Engine(store, cfg, mock)
  await recovering.start()
  const resumed = recovering.get(r.id)
  await until(resumed, 'waiting')
  assert.equal(resumed.attempts.findLast((x) => x.task)?.resume, session)
  assert.equal(resumed.attempts.filter((x) => x.task).length, 2)
  await recovering.stop()
  const restored = new Engine(store, cfg, mock)
  await restored.start()
  const waiting = restored.get(r.id)
  answer(restored, waiting, 'escalation', 'Target confirmed')
  await until(waiting, 'completed')
  assert.match(mock.requests.at(-1)!.prompt, /Target confirmed/)
  await restored.stop()
})

test('second malformed response pauses, unavailable CLIs are skipped, approval cannot be bypassed', async (ctx) => {
  const { engine, store, start } = await setup(ctx, () => 'invalid output')
  store.health.agy.available = false
  const r = start()
  await until(r, 'waiting')
  assert.equal(r.gates[0].kind, 'escalation')
  assert.equal(r.attempts.length, 2)
  assert(r.attempts.every((a) => a.provider === 'claude'))
  assert.equal(r.attempts[1].resume, r.attempts[0].session)
  assert.throws(() => engine.merge(r), /approval/)
})

test('two consecutive failures open the circuit and transfer only compact evidence', async (ctx) => {
  const { engine, store, start, mock } = await setup(ctx, (q) => {
    if (q.stage === 'intake') return { ...spec, simple: true }
    if (q.stage === 'review') return approve
    if (q.provider === 'codex') {
      writeFileSync(join(q.cwd, 'a.txt'), 'partial')
      q.emit({ type: 'text', value: 'long private history' })
      throw Error('transient failure')
    }
    return 'continued'
  })
  const r = start()
  await until(r, 'completed')
  assert.equal(r.tasks[0].handoffs, 1)
  assert(store.health.codex.cooldown_until > Date.now())
  assert.equal(store.health.codex.limited_since, undefined)
  const handoff = mock.requests.find((q) => q.stage === 'work' && q.provider === 'claude')!
  assert.match(handoff.prompt, /transient failure/)
  assert.match(handoff.prompt, /A a.txt/)
  assert.doesNotMatch(handoff.prompt, /long private history/)
  assert.equal(handoff.resume, undefined)
  assert.equal(handoff.cwd, r.workspace_path)
  engine.clear('codex')
  assert.equal(store.health.codex.cooldown_until, 0)
})
test('parallel Git branches, dry run, conflict, merge confirmation and cleanup', async (ctx) => {
  const { engine, start, cfg, workspace } = await setup(ctx, (q) => {
    if (q.stage === 'intake') return spec
    if (q.stage === 'plan') return { tasks: [task('a', 'a'), task('b', 'b')], blockers: [], risks: [] }
    if (q.stage === 'review') return approve
    writeFileSync(join(q.cwd, q.task!), q.task!)
    return 'ok'
  })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace })
  git('init', '-b', 'main')
  git('config', 'user.email', 'test@example.test')
  git('config', 'user.name', 'Dove Test')
  git('commit', '--allow-empty', '-m', 'base')
  cfg.worktrees = true
  cfg.confirmPlan = false
  const r = start()
  await until(r, 'waiting')
  assert.equal(r.gates.at(-1)?.kind, 'merge_confirm', r.gates.at(-1)?.message)
  const head = git('rev-parse', 'HEAD').toString()
  assert(integrate(r))
  assert(!existsSync(join(workspace, 'a')))
  assert.equal(git('rev-parse', 'HEAD').toString(), head)
  writeFileSync(join(workspace, 'a'), 'different')
  git('add', 'a')
  git('commit', '-m', 'conflict')
  assert.throws(() => integrate(r), /CONFLICT/)
  git('revert', '--no-edit', 'HEAD')
  answer(engine, r, 'merge_confirm', 'merge')
  assert.equal(readFileSync(join(workspace, 'b'), 'utf8'), 'b')
  engine.clean(r)
  assert(!existsSync(r.tasks[0].cwd))
})

test('validateSpec allows empty singleFile on clarification or disabled fastPath, and ownsPath respects Windows case', () => {
  const s = { ...spec, simple: true, singleFile: '', questions: ['Which file?'] }
  assert.equal(validateSpec({ ...s }, temp, true).questions.length, 1)
  assert.equal(validateSpec({ ...spec, simple: true, singleFile: '' }, temp, false).simple, true)
  assert.throws(() => validateSpec({ ...spec, simple: true, singleFile: '' }, temp, true))
  assert.equal(ownsPath(['Src/App.ts'], 'src/app.ts', true), true)
  assert.equal(ownsPath(['Src'], 'src/sub/file.ts', true), true)
  assert.equal(ownsPath(['Src'], 'src2/file.ts', true), false)
})

test('repaired control stage clears repair before gate, review escalation preserves clean tasks, revise accepts resumed session', async (ctx) => {
  let intakeCalls = 0,
    reviewCalls = 0,
    workerCalls = 0
  const { engine, start, mock } = await setup(ctx, (q) => {
    if (q.stage === 'intake') {
      intakeCalls++
      if (intakeCalls === 1) return 'not json'
      return { ...spec, simple: true, singleFile: 'a.txt' }
    }
    if (q.stage === 'work') {
      workerCalls++
      if (workerCalls === 1) throw Error('first transient error')
      return 'worker ok ' + workerCalls
    }
    reviewCalls++
    if (reviewCalls === 1) return { verdict: 'revise', task: 'main', report: 'Needs tweak', instructions: 'Polish a.txt' }
    if (reviewCalls === 2) return { verdict: 'escalate', task: 'main', report: 'Need choice', instructions: 'Keep legacy?' }
    return approve
  })
  // Simulate a resumed attempt that does not emit a fresh session event.
  const origExecute = mock.execute.bind(mock)
  mock.execute = async (q: Request) => {
    mock.requests.push(q)
    if (!q.resume) q.emit({ type: 'session', value: 's' + mock.requests.length })
    const result = await mock.respond(q)
    return typeof result === 'string' ? result : JSON.stringify(result)
  }
  void origExecute
  const r = start()
  await until(r, 'waiting')
  assert.equal(r.repair, undefined)
  assert.equal(r.gates.at(-1)?.kind, 'escalation')
  answer(engine, r, 'escalation', 'Yes keep legacy')
  await until(r, 'completed')
  assert.equal(r.tasks[0].next, undefined)
  assert.equal(r.revisions, 1)
})

test('confirmPlan pauses multi-task plans with specialty routing and applies model/effort overrides while fast-path runs straight through', async (ctx) => {
  const { engine, cfg, mock, start } = await setup(ctx, (q) => {
    if (q.stage === 'intake') return spec
    if (q.stage === 'plan')
      return {
        tasks: [
          { ...task('ui', 'web'), kind: 'frontend_ui' },
          { ...task('arch', 'src/core'), kind: 'architecture' },
          { ...task('code', 'src/app'), kind: 'implement' },
          { ...task('doc', 'docs'), kind: 'docs' },
        ],
        blockers: [],
        risks: [],
      }
    if (q.stage === 'review') return approve
    return 'ok'
  })
  cfg.confirmPlan = true
  const r = start()
  await until(r, 'waiting')
  const gate = r.gates.at(-1)!
  assert.equal(gate.kind, 'approval')

  // Verify scientifically calibrated efficiency defaults before any user override.
  const intakeReq = mock.requests.find((q) => q.stage === 'intake')!
  assert.equal(intakeReq.provider, 'agy')
  assert.equal(intakeReq.model, 'gemini-helium')
  assert.equal(intakeReq.effort, 'high')
  const planReq = mock.requests.find((q) => q.stage === 'plan')!
  assert.equal(planReq.provider, 'claude')
  assert.equal(planReq.model, 'opus')
  assert.equal(planReq.effort, 'high')

  const preview = engine.preview(r)
  assert.equal(preview.tasks.ui.provider, 'agy')
  assert.equal(preview.tasks.ui.model, 'gemini-4-neon')
  assert.equal(preview.tasks.ui.effort, 'high')
  assert.equal(preview.tasks.doc.provider, 'agy')
  assert.equal(preview.tasks.doc.model, 'gemini-helium')
  assert.equal(preview.tasks.doc.effort, 'medium')
  assert.equal(preview.tasks.arch.provider, 'claude')
  assert.equal(preview.tasks.arch.model, 'opus')
  assert.equal(preview.tasks.arch.effort, 'xhigh')
  assert.equal(preview.tasks.code.provider, 'codex')
  assert.equal(preview.tasks.code.model, 'gpt-6.3-astra')
  assert.equal(preview.tasks.code.effort, 'high')

  // Override one task and the review stage when approving the plan.
  engine.answer(r, gate.id, 'approve', {
    tasks: [{ id: 'ui', provider: 'agy', model: 'gemini-4-carbon', effort: 'high' }],
    stageOverrides: { review: { provider: 'claude', model: 'fable', effort: 'max' } },
  })
  await until(r, 'completed')

  const uiReq = mock.requests.find((q) => q.task === 'ui')!
  assert.equal(uiReq.provider, 'agy')
  assert.equal(uiReq.model, 'gemini-4-carbon')
  assert.equal(uiReq.effort, 'high')
  const uiAttempt = r.attempts.find((a) => a.task === 'ui')!
  assert.equal(uiAttempt.model, 'gemini-4-carbon')
  assert.equal(uiAttempt.effort, 'high')

  const reviewReq = mock.requests.find((q) => q.stage === 'review')!
  assert.equal(reviewReq.provider, 'claude')
  assert.equal(reviewReq.model, 'fable')
  assert.equal(reviewReq.effort, 'max')

  // Fast-path skips confirmPlan and uses the dedicated fast route.
  const fastRun = engine.submit({ workspace_path: r.workspace_path, raw_prompt: 'Quick fix', fastPath: true })
  // Make intake return simple:true for this run.
  const origRespond = mock.respond
  mock.respond = (q) => (q.stage === 'intake' ? { ...spec, simple: true } : origRespond(q))
  await until(fastRun, 'completed')
  assert.equal(fastRun.gates.length, 0)
  const fastWorker = mock.requests.find((q) => q.stage === 'work' && q.task === 'main')!
  assert.equal(fastWorker.provider, 'codex')
  assert.equal(fastWorker.model, 'gpt-6.3-astra')
  assert.equal(fastWorker.effort, 'medium')
})

test('cooldown fallback does not leak previous provider model/effort and mid-run assign updates pending tasks', async (ctx) => {
  const { engine, cfg, mock, start } = await setup(ctx, (q) => {
    if (q.stage === 'intake') return spec
    if (q.stage === 'plan')
      return { tasks: [task('a', 'a'), task('b', 'b', ['a'])], blockers: [], risks: [] }
    if (q.stage === 'review') return approve
    if (q.task === 'a' && q.provider === 'codex') throw Error('429 retry after 15m')
    return 'ok'
  })
  cfg.confirmPlan = true
  const r = start()
  await until(r, 'waiting')
  const gate = r.gates.at(-1)!
  engine.assign(r, { tasks: [{ id: 'a', provider: 'codex', model: 'gpt-6.3-astra', effort: 'max' }] })
  assert.equal(engine.preview(r).tasks.a.effort, 'max')
  // Resetting provider to null restores automatic routing.
  engine.assign(r, { tasks: [{ id: 'b', provider: 'agy', model: 'gemini-helium', effort: 'high' }] })
  assert.equal(engine.preview(r).tasks.b.model, 'gemini-helium')
  engine.assign(r, { tasks: [{ id: 'b', provider: null }] })
  assert.equal(engine.preview(r).tasks.b.provider, 'codex')

  engine.answer(r, gate.id, 'approve')
  await until(r, 'completed')
  const fallbackReq = mock.requests.find((q) => q.task === 'a' && q.provider === 'claude')!
  assert.equal(fallbackReq.model, 'opus')
  assert.equal(fallbackReq.effort, 'high')
})

test('Claude rejection keeps the known reset, survives Check and can be cleared for a retry', async (ctx) => {
  const { engine, store, cfg, start } = await setup(ctx, (q) => {
    if (q.provider === 'claude') {
      decoder(q).line(JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day' },
      }))
    }
    return { ...spec, questions: ['Confirm?'] }
  })
  cfg.routes.intake = ['claude', 'agy']
  const h = store.health.claude
  const now = Date.now()
  const resetAt = now + 120_000
  const fiveHour = { remaining: 63, resetAt: now + 3600_000 }
  h.quota = { fiveHour, weekly: { remaining: 2, resetAt }, updated: now }
  await until(start(), 'waiting')
  await engine.doctor()
  assert.deepEqual(h.quota.weekly, { remaining: 0, resetAt })
  assert.deepEqual(h.quota.fiveHour, fiveHour)
  assert.equal(effectiveCooldownUntil(h), resetAt)
  engine.clear('claude')
  assert.equal(effectiveCooldownUntil(h), 0)
  assert.deepEqual(h.quota.fiveHour, fiveHour)
})

test('quota-aware routing skips 0% exhausted window, applies burstGuardPct, and prunes expired quota', async (ctx) => {
  const { engine, store, cfg, mock, workspace } = await setup(ctx, (q) => {
    if (q.stage === 'intake') return spec
    if (q.stage === 'plan') return { tasks: [task('code', 'src/app')], blockers: [], risks: [] }
    if (q.stage === 'review') return approve
    return 'ok'
  })
  cfg.confirmPlan = true
  cfg.burstGuardPct = 10
  const future = Date.now() + 3600_000
  store.health.codex.quota = { fiveHour: { remaining: 0, resetAt: future }, updated: Date.now() }
  const r = engine.submit({ workspace_path: workspace, raw_prompt: 'Implement feature' })
  await until(r, 'waiting')
  const prev = engine.preview(r)
  assert.equal(prev.tasks.code.provider, 'claude')
  assert.equal(prev.tasks.code.model, 'opus')
  assert.equal(prev.tasks.code.effort, 'high')
  engine.answer(r, r.gates.at(-1)!.id, 'approve')
  await until(r, 'completed')
  assert.equal(r.tasks[0].handoffs, 0)
  assert.equal(r.attempts.filter((a) => a.task === 'code' && a.status === 'failed').length, 0)
  assert.equal(mock.requests.find((q) => q.task === 'code')?.provider, 'claude')

  // Soft burst guard shifts auto-routed task away from low 5h quota, but respects explicit user pin.
  store.health.codex.quota = { fiveHour: { remaining: 8, resetAt: future }, updated: Date.now() }
  const r2 = engine.submit({ workspace_path: workspace, raw_prompt: 'Burst guard check' })
  await until(r2, 'waiting')
  const prev2 = engine.preview(r2)
  assert.equal(prev2.tasks.code.provider, 'claude')
  assert.equal(prev2.tasks.code.reason, 'burst_guard')
  engine.assign(r2, { tasks: [{ id: 'code', provider: 'codex' }] })
  assert.equal(engine.preview(r2).tasks.code.provider, 'codex')
  assert.equal(engine.preview(r2).tasks.code.reason, 'user')
  engine.answer(r2, r2.gates.at(-1)!.id, 'approve')
  await until(r2, 'completed')
  assert.equal(mock.requests.filter((q) => q.task === 'code').at(-1)?.provider, 'codex')

  // Expired quota windows are ignored by routing and pruned by doctor().
  store.health.codex.quota = { fiveHour: { remaining: 0, resetAt: Date.now() - 1000 }, updated: Date.now() - 5000 }
  await engine.doctor()
  assert.equal(store.health.codex.quota, undefined)
})

test('per-run profile override, writer-only crossReview primary, and planner pin inheritance', async (ctx) => {
  const { engine, cfg, mock, workspace } = await setup(ctx, (q) => {
    if (q.stage === 'intake') return spec
    if (q.stage === 'plan')
      return {
        tasks: [
          { ...task('recon', 'docs', []), owned_paths: [], kind: 'research' },
          { ...task('impl', 'src'), kind: 'implement', provider: 'claude' },
          { ...task('doc', 'README.md'), kind: 'docs', provider: 'agy' },
          { ...task('dbg', 'src/core'), kind: 'complex_debug' },
        ],
        blockers: [],
        risks: [],
      }
    if (q.stage === 'review') return approve
    return 'ok'
  })
  cfg.confirmPlan = true
  const r = engine.submit({ workspace_path: workspace, raw_prompt: 'Deep debug', profile: 'max_power' })
  await until(r, 'waiting')
  assert.equal(cfg.burstGuardPct, 10) // global config untouched
  const prev = engine.preview(r)
  assert.equal(prev.tasks.dbg.provider, 'claude')
  assert.equal(prev.tasks.dbg.model, 'fable')
  assert.equal(prev.tasks.dbg.effort, 'xhigh')
  // Planner provider pin on docs must keep route model/effort from max_power docs route.
  assert.equal(prev.tasks.doc.provider, 'agy')
  assert.equal(prev.tasks.doc.model, 'gemini-4-neon')
  assert.equal(prev.tasks.doc.effort, 'medium')
  engine.answer(r, r.gates.at(-1)!.id, 'approve')
  await until(r, 'completed')

  // Writer-only crossReview: even with an earlier read-only agy research task, review avoids claude/writers.
  const reviewReq = mock.requests.find((q) => q.stage === 'review')!
  assert.equal(reviewReq.provider, 'codex')
  assert.equal(reviewReq.model, 'gpt-6.3-astra')
  assert.equal(reviewReq.effort, 'high')
})

test('auditModelCatalog validates presets, detects new unrouted models, and flags invalid targets', () => {
  const mkHealth = (models: Record<'agy' | 'claude' | 'codex', any[]>) => ({
    agy: { available: true, detail: 'Ready', failures: 0, strikes: 0, cooldown_until: 0, models: models.agy },
    claude: { available: true, detail: 'Ready', failures: 0, strikes: 0, cooldown_until: 0, models: models.claude },
    codex: { available: true, detail: 'Ready', failures: 0, strikes: 0, cooldown_until: 0, models: models.codex },
  })
  const cleanHealth = mkHealth({
    agy: [
      { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      { id: 'gemini-helium', label: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      { id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    ],
    claude: [
      { id: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'fable', label: 'Fable', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    ],
    codex: [
      { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], defaultEffort: 'low' },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low' },
      { id: 'gpt-6.4-nova', label: 'GPT-6.4-Nova', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
    ],
  })
  const cfg = defaultConfig('efficiency')
  const report = auditModelCatalog(cfg, cleanHealth)
  assert.equal(report.activePreset, 'efficiency')
  assert.equal(report.summary.bareFallbackSlots, 0)
  assert.deepEqual(report.summary.primaryByProvider, { agy: 5, claude: 5, codex: 5 })
  assert.equal(report.issues.length, 0)
  assert(report.unroutedModels.codex.some((m) => m.id === 'gpt-6.4-nova'))
  assert(report.unroutedModels.agy.some((m) => m.id === 'gemini-pro-orchestrator-neon' && m.flaggedAutonomous))

  // Inject bad targets and verify each issue category is flagged.
  const broken = structuredClone(cfg)
  broken.routes.review = ['codex:gpt-6.3-astra@xhigh', 'agy:gemini-4-carbon@xhigh', 'claude:retired-model@high']
  broken.routes.implement = ['codex:gpt-6.3-astra@ultra', 'agy:gemini-pro-orchestrator-neon', 'claude:opus@high']
  const badReport = auditModelCatalog(broken, cleanHealth)
  const kinds = new Set(badReport.issues.filter((i) => i.scope === 'active').map((i) => i.kind))
  assert(kinds.has('control_timeout_risk'))
  assert(kinds.has('unsupported_effort'))
  assert(kinds.has('unknown_model'))
  assert(kinds.has('forbidden_autonomous_mode'))
})
