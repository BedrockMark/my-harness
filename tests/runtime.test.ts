import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  config,
  detectPreset,
  formatRouteTarget,
  names,
  parseRouteTarget,
  temp,
  type Request,
  type Stream,
} from '../src/model.ts'
import {
  decoder,
  flags,
  parseAgyModels,
  parseAgyQuota,
  parseClaudeModels,
  parseClaudeRateLimit,
  parseCodexModels,
  parseCodexQuota,
  resolveCliModel,
} from '../src/adapters.ts'
import { environment, invoke } from '../src/process.ts'
import { controlServer } from '../src/server.ts'
import { Engine } from '../src/engine.ts'
import { Store } from '../src/store.ts'

test('credentials are opt-in per provider, including case variants', () => {
  const e = { Path: 'a', OPENAI_API_KEY: 'a', anthropic_api_key: 'b', GEMINI_API_KEY: 'c', GOOGLE_API_KEY: 'd' }
  const env = environment('agy', false, e)
  assert.deepEqual(Object.keys(env).sort(), ['FORCE_COLOR', 'NO_COLOR', 'PYTHONIOENCODING', 'Path'].sort())
  assert.equal(environment('codex', true, e).OPENAI_API_KEY, 'a')
  assert.equal(environment('claude', true, e).GOOGLE_API_KEY, undefined)
})
test('native event formats, long UTF-8 input, rate limit warning vs rejection', () => {
  for (const provider of names) {
    const events: Stream[] = []
    const req: Request = {
      provider,
      cwd: temp,
      prompt: '🐋'.repeat(20000),
      stage: 'work',
      permission: 'workspace_write',
      timeout: 20000,
      signal: new AbortController().signal,
      emit: (e) => events.push(e),
    }
    const args = flags(req, '')
    assert(!args.join(' ').includes('🐋'))
    assert(!args.join(' ').includes('dangerous'))
    const { line, result } = decoder(req)
    const send = (e: unknown) => line(JSON.stringify(e))
    if (provider === 'agy') {
      send({ event: 'init', conversation_id: 's' })
      send({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '你好' } })
      send({ event: 'result', result: { response: '你好', status: 'SUCCESS' } })
    } else if (provider === 'codex') {
      send({ type: 'thread.started', thread_id: 's' })
      send({ type: 'item.completed', item: { type: 'agent_message', text: '你好' } })
    } else {
      send({ type: 'system', session_id: 's' })
      send({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning' } })
      send({ type: 'assistant', message: { content: [{ type: 'text', text: '你好' }] } })
      send({ type: 'result', result: '你好' })
      assert.throws(
        () => send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 2000000000 } }),
        /Rate limit/,
      )
    }
    assert.equal(result(), '你好')
    assert.deepEqual(events, [
      { type: 'session', value: 's' },
      { type: 'text', value: '你好' },
    ])
  }
})
test('UTF-8 stdin survives pipe boundaries and abort kills a process and its grandchild', async () => {
  mkdirSync(temp, { recursive: true })
  const cwd = mkdtempSync(join(temp, 'kill-'))
  const data = '🐋 中文'.repeat(4000)
  const signal = new AbortController()
  const fixture = join(cwd, 'fixture.cjs')
  writeFileSync(
    fixture,
    [
      "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'})",
      "require('fs').writeFileSync('child.pid',String(c.pid))",
      'process.stdin.pipe(process.stdout)',
      'setInterval(()=>{},1000)',
    ].join('\n'),
  )
  let actual = ''
  const started = invoke([process.execPath], [fixture], data + '\n', {
    env: environment('codex', false),
    cwd,
    signal: signal.signal,
    timeout: 10000,
    line: (s) => {
      actual = s
      signal.abort()
    },
  })
  await assert.rejects(started, /Aborted/)
  assert.equal(actual, data)
  const pid = Number(readFileSync(join(cwd, 'child.pid'), 'utf8'))
  await delay(200)
  assert.throws(() => process.kill(pid, 0), /ESRCH/)
})
test('HTTP submission, replay by cursor, authentication of local requests, gating and abort', async (ctx) => {
  const cfg = config()
  cfg.port = 0
  const store = new Store(':memory:')
  let aborted = false
  const engine = new Engine(store, cfg, {
    async doctor() {
      return 'Ready'
    },
    async execute(q) {
      q.emit({ type: 'session', value: 'native' })
      if (q.stage === 'intake')
        return JSON.stringify({
          goal: 'task',
          nonGoals: [],
          facts: [],
          acceptance: [{ statement: 'ok', source: 'user' }],
          simple: true,
          singleFile: 'a.txt',
          questions: [],
          risks: ['Verify intent'],
        })
      return new Promise<string>((_, fail) =>
        q.signal.addEventListener('abort', () => {
          aborted = true
          fail(Error('aborted'))
        }),
      )
    },
  })
  const app = controlServer(engine)
  await app.listen()
  ctx.after(() => app.shutdown())
  const address = app.server.address()
  assert(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port
  const post = (path: string, data: unknown) =>
    fetch(url + '/api/' + path, { method: 'POST', headers: { 'x-dove': '1' }, body: JSON.stringify(data) })
  assert.equal((await fetch(url + '/api/stop', { method: 'POST' })).status, 403)
  assert.equal((await fetch(url + '/', { headers: { origin: 'http://example.invalid' } })).status, 403)
  assert.match(await (await fetch(url)).text(), /New run/)
  const submission = { workspace_path: temp, raw_prompt: 'test' }
  assert.equal((await post('runs', { ...submission, permission: 'full_auto' })).status, 400)
  const res = await post('runs', submission)
  const { id } = (await res.json()) as { id: string }
  const r = engine.get(id)
  assert.equal(r.status, 'waiting')
  const path = 'runs/' + id
  const seq = store.replay(0, id)[0].seq
  const ctrl = new AbortController()
  const events = await fetch(url + '/api/events?run=' + id + '&afterSeq=' + seq, { signal: ctrl.signal })
  const line = new TextDecoder().decode((await events.body!.getReader().read()).value)
  ctrl.abort()
  assert(!line.includes('id: ' + seq + '\n'))
  assert.match(line, /event|gate|attempt/)
  const gate = { id: r.gates[0].id, answer: 'approve' }
  assert.equal((await post(path + '/gate', gate)).status, 200)
  assert.equal((await post(path + '/gate', gate)).status, 400)
  assert.equal(store.all()[0].attempts.at(-1)?.session, 'native')
  await post(path + '/abort', {})
  assert(aborted)
  assert.equal(engine.get(id).status, 'aborted')
  assert(!existsSync(join(temp, 'a.txt')))
})
test('CLI quota parsers for agy, codex, and claude rate_limit_event', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29) })
  const agyOut = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.759, reset_time: '2026-12-30T17:51:58Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.604, reset_time: '2026-12-30T04:38:41Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.9 },
              { id: '3p-5h', window: '5h', remaining_fraction: 0.42 },
            ],
          },
        ],
      },
    },
  })
  const agyGemini = parseAgyQuota(agyOut, '', 1000)
  assert.deepEqual(agyGemini, {
    fiveHour: { remaining: 60, resetAt: Date.parse('2026-12-30T04:38:41Z') },
    weekly: { remaining: 76, resetAt: Date.parse('2026-12-30T17:51:58Z') },
    updated: 1000,
  })
  const agy3p = parseAgyQuota(agyOut, 'claude-sonnet', 2000)
  assert.deepEqual(agy3p, {
    fiveHour: { remaining: 42 },
    weekly: { remaining: 90 },
    updated: 2000,
  })
  assert.equal(parseAgyQuota('not json'), undefined)

  const codexQuota = parseCodexQuota(
    {
      id: 2,
      result: {
        rateLimits: {
          primary: { usedPercent: 62, windowDurationMins: 300, resetsAt: 1798613472 },
          secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1799200272 },
        },
      },
    },
    3000,
  )
  assert.deepEqual(codexQuota, {
    fiveHour: { remaining: 38, resetAt: 1798613472000 },
    weekly: { remaining: 90, resetAt: 1799200272000 },
    updated: 3000,
  })

  const patches: unknown[] = []
  const stream = decoder({
    provider: 'claude',
    cwd: temp,
    prompt: 'hi',
    stage: 'work',
    permission: 'readonly',
    timeout: 5000,
    signal: new AbortController().signal,
    emit: () => {},
    quota: (patch) => patches.push(patch),
  })
  stream.line(
    JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.25, resetsAt: 1800000000 },
    }),
  )
  assert.deepEqual(patches, [{ fiveHour: { remaining: 75, resetAt: 1800000000000 } }])
  assert.throws(
    () =>
      stream.line(
        JSON.stringify({
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resets_at: 1800000000 },
        }),
      ),
    /Rate limit resetsAt 1800000000000/,
  )
  assert.deepEqual(patches.at(-1), { fiveHour: { remaining: 0, resetAt: 1800000000000 } })
  assert.deepEqual(
    parseClaudeRateLimit({
      status: 'rejected',
      rate_limit_type: 'seven_day',
      utilization: 0.98,
      unifiedWindows: {
        five_hour: { utilization: 0.4, resets_at: 1800000000 },
        seven_day: { utilization: 0.97, resets_at: 1800500000 },
      },
    }),
    {
      fiveHour: { remaining: 60, resetAt: 1800000000000 },
      weekly: { remaining: 0, resetAt: 1800500000000 },
    },
  )
  assert.equal(parseClaudeRateLimit({ status: 'allowed_warning', rateLimitType: 'five_hour' }), undefined)
  assert.deepEqual(parseClaudeRateLimit({ status: 'rejected', rateLimitType: 'five_hour' }), {
    fiveHour: { remaining: 0 },
  })
  assert.throws(() => stream.line("You've hit your limit"), /hit your limit/)
  assert.deepEqual(
    parseClaudeRateLimit({
      unifiedWindows: {
        five_hour: { utilization: 0.4, resets_at: 1800000000 },
        seven_day: { utilization: 0.15, resets_at: 1800500000 },
      },
    }),
    {
      fiveHour: { remaining: 60, resetAt: 1800000000000 },
      weekly: { remaining: 85, resetAt: 1800500000000 },
    },
  )

  const cfg = config()
  const store = new Store(':memory:')
  let failAgy = false
  const engine = new Engine(store, cfg, {
    async doctor(p) {
      if (p === 'agy') {
        if (failAgy) throw Error('offline')
        return { detail: 'Ready', quota: agyGemini }
      }
      if (p === 'codex') return { detail: 'Ready', quota: codexQuota }
      return 'Ready'
    },
    async execute() {
      return ''
    },
  })
  await engine.doctor()
  assert.deepEqual(store.health.agy.quota, agyGemini)
  assert.deepEqual(store.health.codex.quota, codexQuota)
  assert.equal(store.health.claude.quota, undefined)
  failAgy = true
  await engine.doctor()
  assert.equal(store.health.agy.available, false)
  assert.equal(store.health.agy.quota, undefined)
})

test('HTTP config endpoint validates, persists to disk, and live-reloads engine', async (ctx) => {
  mkdirSync(temp, { recursive: true })
  const dir = mkdtempSync(join(temp, 'cfg-'))
  const cfgFile = join(dir, 'orchestrator.config.json')
  const cfg = config()
  cfg.port = 0
  const store = new Store(':memory:')
  let doctorCalls = 0
  const engine = new Engine(store, cfg, {
    async doctor() {
      doctorCalls++
      return 'Ready'
    },
    async execute() {
      return JSON.stringify({
        goal: 'task',
        nonGoals: [],
        facts: [],
        acceptance: [{ statement: 'ok', source: 'user' }],
        simple: true,
        singleFile: 'a.txt',
        questions: [],
        risks: ['Confirm'],
      })
    },
  })
  const app = controlServer(engine, undefined, cfgFile)
  await app.listen()
  ctx.after(() => app.shutdown())
  const address = app.server.address()
  assert(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port
  const post = (path: string, data: unknown) =>
    fetch(url + '/api/' + path, {
      method: 'POST',
      headers: { 'x-dove': '1', 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })

  const initial = (await (await fetch(url + '/api/config')).json()) as any
  assert.equal(initial.activePort, address.port)
  assert.equal(initial.config.maxWorkers, cfg.maxWorkers)
  assert(initial.kinds.includes('research'))
  assert(initial.presets?.efficiency && initial.presets?.max_power && initial.presets?.burst_saver)
  assert(Array.isArray(initial.routeCatalog) && initial.routeCatalog.length === 15)
  assert(initial.routePreview?.intake && initial.routePreview?.fast)

  // Reject unauthenticated POST and invalid config combinations.
  assert.equal((await fetch(url + '/api/config', { method: 'POST', body: '{}' })).status, 403)
  const badFullAuto = { ...initial.config, port: address.port, allowFullAuto: false, permission: 'full_auto' }
  assert.equal((await post('config', badFullAuto)).status, 400)
  const dupRoute = {
    ...initial.config,
    port: address.port,
    routes: { ...initial.config.routes, intake: ['agy', 'agy'] },
  }
  assert.equal((await post('config', dupRoute)).status, 400)
  assert(!existsSync(cfgFile))

  // Apply valid update including provider toggle, model, custom route, allowFullAuto and new port.
  const callsBefore = doctorCalls
  const updated = {
    ...initial.config,
    port: address.port === 4789 ? 4790 : 4789,
    maxWorkers: 5,
    allowFullAuto: true,
    permission: 'full_auto',
    routes: {
      ...initial.config.routes,
      intake: ['claude', 'agy'],
      research: ['agy', 'claude'],
    },
    providers: {
      ...initial.config.providers,
      codex: { ...initial.config.providers.codex, enabled: false, model: 'o3-mini' },
    },
  }
  const res = await post('config', updated)
  assert.equal(res.status, 200)
  const saved = (await res.json()) as any
  assert.equal(saved.restartRequired, true)
  assert.equal(saved.config.maxWorkers, 5)
  assert.equal(engine.cfg.maxWorkers, 5)
  assert.equal(engine.cfg.providers.codex.enabled, false)
  assert.equal(engine.cfg.providers.codex.model, 'o3-mini')
  assert.equal(store.health.codex.available, false)
  assert.equal(store.health.codex.detail, 'Disabled')
  assert(doctorCalls > callsBefore)

  // Verify persisted file matches schema and uses CRLF line endings.
  const rawDisk = readFileSync(cfgFile, 'utf8')
  assert(rawDisk.includes('\r\n'))
  const reloaded = config(cfgFile)
  assert.equal(reloaded.maxWorkers, 5)
  assert.deepEqual(reloaded.routes.research, ['agy', 'claude'])
  assert.equal(reloaded.providers.codex.enabled, false)

  // Verify live reload unlocked full_auto for new runs immediately.
  const runRes = await post('runs', { workspace_path: temp, raw_prompt: 'check full auto', permission: 'full_auto' })
  assert.equal(runRes.status, 201)
  const { id } = (await runRes.json()) as { id: string }
  await post('runs/' + id + '/abort', {})

  // Apply a built-in preset directly via { preset } payload and verify CRLF persistence.
  const presetRes = await post('config', { preset: 'burst_saver' })
  assert.equal(presetRes.status, 200)
  const presetBody = (await presetRes.json()) as any
  assert.equal(presetBody.preset, 'burst_saver')
  assert.equal(detectPreset(engine.cfg), 'burst_saver')
  assert.equal(engine.cfg.burstGuardPct, 20)
  assert(readFileSync(cfgFile, 'utf8').includes('\r\n'))

  // GET /api/audit reports the active preset, route balance, and catalog drift summary.
  const auditRes = (await (await fetch(url + '/api/audit')).json()) as any
  assert.equal(auditRes.activePreset, 'burst_saver')
  assert.equal(auditRes.summary.routeCount, 15)
  assert(auditRes.unroutedModels && Array.isArray(auditRes.issues))
})

test('CLI model catalog parsers, effort flag resolution, route target parsing, and HTTP /assign', async (ctx) => {
  const agyModels = parseAgyModels(
    [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini Neon (High)',
      'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
      'gemini-4-neon-low\tGemini Neon (Low)',
      'gemini-4-carbon-high\tGemini Carbon (High)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    ].join('\n'),
  )
  assert.equal(agyModels.length, 3)
  assert.deepEqual(agyModels[0].efforts, ['low', 'high', 'xhigh'])
  assert.equal(agyModels[0].effortModels?.xhigh, 'gemini-4-neon-xhigh')
  assert.equal(agyModels[2].id, 'gemini-pro-orchestrator-neon')
  assert.equal(agyModels[2].efforts, undefined)

  const codexModels = parseCodexModels({
    result: {
      data: [
        {
          id: 'gpt-6.3-astra',
          displayName: 'GPT-6.3-Astra',
          defaultReasoningEffort: 'low',
          isDefault: true,
          hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }, { reasoningEffort: 'low' }],
        },
        { id: 'hidden-model', hidden: true },
      ],
    },
  })
  assert.equal(codexModels.length, 1)
  assert.deepEqual(codexModels[0].efforts, ['low', 'xhigh'])
  assert.equal(codexModels[0].isDefault, true)

  const claudeModels = parseClaudeModels({
    response: {
      response: {
        models: [
          { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default' },
          {
            value: 'opus',
            resolvedModel: 'claude-opus-5-6',
            displayName: 'Opus',
            supportsEffort: true,
            supportedEffortLevels: ['high', 'low', 'xhigh'],
          },
        ],
      },
    },
  })
  assert.equal(claudeModels.length, 1)
  assert.equal(claudeModels[0].id, 'opus')
  assert.equal(claudeModels[0].label, 'Opus (claude-opus-5-6)')
  assert.deepEqual(claudeModels[0].efforts, ['low', 'high', 'xhigh'])
  assert.equal(claudeModels[0].isDefault, true)

  // Verify agy grouped variant resolution & provider flags.
  assert.deepEqual(resolveCliModel('agy', 'gemini-4-neon', 'xhigh', agyModels), {
    model: 'gemini-4-neon-xhigh',
    effort: '',
  })
  const baseReq = (provider: 'agy' | 'claude' | 'codex', resume?: string): Request => ({
    provider,
    cwd: temp,
    prompt: 'hi',
    stage: 'work',
    permission: 'workspace_write',
    resume,
    timeout: 5000,
    signal: new AbortController().signal,
    emit: () => {},
  })
  const agyArgs = flags(baseReq('agy'), 'gemini-4-neon', undefined, 'xhigh', agyModels)
  assert(agyArgs.includes('--model') && agyArgs.includes('gemini-4-neon-xhigh'))
  assert(!agyArgs.includes('--effort'))
  const claudeArgs = flags(baseReq('claude'), 'opus', undefined, 'xhigh', claudeModels)
  assert.deepEqual(claudeArgs.slice(0, 4), ['--model', 'opus', '--effort', 'xhigh'])
  const codexArgs = flags(baseReq('codex', 'thr-1'), 'gpt-6.3-astra', undefined, 'xhigh', codexModels)
  assert.equal(codexArgs[0], 'exec')
  assert(codexArgs.includes('resume') && codexArgs.includes('thr-1'))
  assert(codexArgs.includes('--model') && codexArgs.includes('gpt-6.3-astra'))
  assert(codexArgs.includes('--effort') && codexArgs.includes('xhigh'))

  // Route target parsing and formatting.
  assert.deepEqual(parseRouteTarget('agy:gemini-4-carbon@high'), {
    provider: 'agy',
    model: 'gemini-4-carbon',
    effort: 'high',
  })
  assert.equal(formatRouteTarget({ provider: 'codex' }), 'codex')
  assert.equal(formatRouteTarget({ provider: 'agy', model: 'gemini-helium', effort: 'high' }), 'agy:gemini-helium@high')

  // HTTP /assign and /gate with overrides + preview.
  const cfg = config()
  cfg.port = 0
  cfg.confirmPlan = true
  cfg.worktrees = false
  const store = new Store(':memory:')
  const seen: Request[] = []
  const engine = new Engine(store, cfg, {
    async doctor(p) {
      return {
        detail: 'Ready',
        models: p === 'agy' ? agyModels : p === 'codex' ? codexModels : claudeModels,
      }
    },
    async execute(q) {
      seen.push(q)
      q.emit({ type: 'session', value: 's-' + seen.length })
      if (q.stage === 'intake')
        return JSON.stringify({
          goal: 'build',
          nonGoals: [],
          facts: [],
          acceptance: [{ statement: 'ok', source: 'user' }],
          simple: false,
          singleFile: '',
          questions: [],
          risks: [],
        })
      if (q.stage === 'plan')
        return JSON.stringify({
          tasks: [{ id: 't1', goal: 'do ui', kind: 'frontend_ui', provider: null, depends: [], owned_paths: ['ui.txt'], contract: '' }],
          blockers: [],
          risks: [],
        })
      if (q.stage === 'review') return JSON.stringify({ verdict: 'approve', task: '', report: 'ok', instructions: '' })
      return 'done'
    },
  })
  const app = controlServer(engine)
  await app.listen()
  ctx.after(() => app.shutdown())
  const address = app.server.address()
  assert(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port
  const post = (path: string, data: unknown) =>
    fetch(url + '/api/' + path, {
      method: 'POST',
      headers: { 'x-dove': '1', 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })

  const statusData = (await (await fetch(url + '/api/status')).json()) as any
  assert.equal(statusData.health.agy.models.length, 3)
  assert.equal(statusData.health.codex.models[0].id, 'gpt-6.3-astra')

  const { id } = (await (await post('runs', { workspace_path: temp, raw_prompt: 'Build UI' })).json()) as any
  let detail: any
  for (let i = 0; i < 200; i++) {
    detail = await (await fetch(url + '/api/runs/' + id)).json()
    if (detail.status === 'waiting') break
    await delay(10)
  }
  assert.equal(detail.status, 'waiting')
  assert.equal(detail.preview.tasks.t1.provider, 'agy')
  assert.equal(detail.preview.tasks.t1.model, 'gemini-4-neon')

  const assignRes = await post('runs/' + id + '/assign', {
    tasks: [{ id: 't1', provider: 'codex', model: 'gpt-6.3-astra', effort: 'high' }],
  })
  assert.equal(assignRes.status, 200)
  const assigned = (await assignRes.json()) as any
  assert.equal(assigned.preview.tasks.t1.provider, 'codex')
  assert.equal(assigned.preview.tasks.t1.effort, 'high')

  const gateId = assigned.gates.at(-1).id
  const gateRes = await post('runs/' + id + '/gate', {
    id: gateId,
    answer: 'approve',
    stageOverrides: { review: { provider: 'claude', model: 'opus', effort: 'max' } },
  })
  assert.equal(gateRes.status, 200)
  for (let i = 0; i < 200; i++) {
    detail = await (await fetch(url + '/api/runs/' + id)).json()
    if (detail.status === 'completed') break
    await delay(10)
  }
  assert.equal(detail.status, 'completed')
  assert.equal(seen.find((q) => q.task === 't1')?.effort, 'high')
  assert.equal(seen.find((q) => q.stage === 'review')?.effort, 'max')
})
