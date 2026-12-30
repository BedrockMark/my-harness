import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { config, names, temp, type Request, type Stream } from '../src/model.ts'
import { decoder, flags } from '../src/adapters.ts'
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
    fetch(url + '/api/' + path, { method: 'POST', headers: { 'x-orca': '1' }, body: JSON.stringify(data) })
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
