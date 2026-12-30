import { spawn } from 'node:child_process'
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { resolve, join } from 'node:path'
import { openSync, closeSync, mkdirSync, readFileSync } from 'node:fs'
import { config, root, temp, type Run } from './model.ts'
import type { Event } from './store.ts'

const base = 'http://127.0.0.1:' + config().port
const help = [
  'pnpm orca start | status | restart | stop | doctor | clear PROVIDER',
  'pnpm orca run [PROMPT] [--workspace DIR] [--provider NAME] [--permission MODE] [--fast | --no-fast] [--watch]',
  'pnpm orca list | show RUN [--watch] | watch RUN [--afterSeq N] | abort RUN',
  'pnpm orca gate RUN ANSWER | resume RUN TASK NOTE | handoff RUN TASK NOTE [--provider NAME]',
  'pnpm orca diff RUN | preflight RUN | merge RUN | cleanup RUN',
  'Pipe UTF-8 text into run for long prompts. Browser at ' + base,
].join('\n')

async function api(path: string, data?: unknown) {
  const response = await fetch(
    base + '/api/' + path,
    data === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Orca': '1' },
          body: JSON.stringify(data),
        },
  )
  const result = (await response.json()) as any
  if (!response.ok) throw Error(result.error)
  return result
}
async function ensure(launch: boolean) {
  let child
  for (let i = 0; i < 150; i++) {
    try {
      const status = await api('status')
      if (status.app !== 'orca') throw Error('Another application occupies ' + base)
      if (status.ready || !launch) return status
    } catch (e) {
      if (!(e instanceof TypeError)) throw e
      if (!launch) return null
      if (!child) {
        mkdirSync(temp, { recursive: true })
        const log = openSync(join(temp, 'daemon.log'), 'a')
        child = spawn(process.execPath, [join(root, 'src', 'daemon.ts')], {
          cwd: root,
          windowsHide: true,
          detached: true,
          stdio: ['ignore', log, log],
        })
        closeSync(log)
        child.unref()
      }
    }
    await sleep(200)
  }
  throw Error('Daemon did not become ready. See .temp/daemon.log')
}
const print = (data: unknown) => console.log(JSON.stringify(data, null, 2))
async function watch(id: string, after: number) {
  const path = 'runs/' + id
  async function inspect(gateId?: string) {
    const run: Run = await api(path)
    if (['completed', 'aborted'].includes(run.status)) {
      console.log(run.report ?? run.status)
      return true
    }
    if (run.status === 'waiting') {
      const g = run.gates.at(-1)!
      if (gateId && g.id !== gateId) return false
      console.log(g.kind, g.message)
      if (!process.stdin.isTTY) return true
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        const prompt =
          g.kind === 'approval'
            ? 'approve / reject'
            : g.kind === 'merge_confirm'
              ? 'merge / skip / reject'
              : 'answer / reject'
        const answer = await rl.question(prompt + '> ')
        await api(path + '/gate', { id: g.id, answer })
      } finally {
        rl.close()
      }
    }
    return false
  }
  if (after && (await inspect())) return
  for (;;) {
    const abort = new AbortController()
    try {
      const res = await fetch(base + '/api/events?run=' + encodeURIComponent(id) + '&afterSeq=' + after, {
        signal: abort.signal,
      })
      if (!res.ok || !res.body) throw Error('Stream unavailable')
      const lines = createInterface({ input: Readable.fromWeb(res.body as any) })
      for await (const line of lines) {
        if (!line.startsWith('data: ')) continue
        const e: Event = JSON.parse(line.slice(6))
        after = e.seq
        const data = e.data as any
        const label = [e.seq, data.task || data.stage, data.provider, e.type].filter(Boolean).join(' ')
        console.log('[' + label + ']', data.value ?? data.error ?? data.message ?? '')
        if (e.type === 'gate' && (await inspect(data.id))) return
        if (['completed', 'aborted'].includes(e.type) && (await inspect())) return
      }
    } catch (e) {
      if (!(e instanceof TypeError)) throw e
      await sleep(1000)
      await ensure(true)
    } finally {
      abort.abort()
    }
  }
}
async function main() {
  const {
    values: v,
    positionals: [cmd, id, task, ...words],
  } = parseArgs({
    allowPositionals: true,
    options: {
      watch: { type: 'boolean' },
      fast: { type: 'boolean' },
      'no-fast': { type: 'boolean' },
      help: { type: 'boolean' },
      provider: { type: 'string' },
      permission: { type: 'string' },
      workspace: { type: 'string' },
      afterSeq: { type: 'string' },
    },
  })
  if (!cmd || v.help || cmd === 'help') return console.log(help)
  const status = await ensure(!['status', 'stop'].includes(cmd))
  if (!status) return console.log('Daemon stopped')
  if (cmd === 'status' || cmd === 'start') {
    console.log(base)
    return print(status)
  }
  if (cmd === 'stop' || cmd === 'restart' || cmd === 'doctor') return print(await api(cmd, {}))
  if (cmd === 'clear') return print(await api('clear', { provider: id }))
  if (cmd === 'list') return print(await api('runs'))
  if (cmd === 'run') {
    const raw_prompt = id
      ? [id, task, ...words].filter(Boolean).join(' ')
      : process.stdin.isTTY
        ? ''
        : readFileSync(0, 'utf8')
    const r = await api('runs', {
      raw_prompt,
      workspace_path: resolve(v.workspace ?? '.'),
      provider: v.provider,
      permission: v.permission,
      fastPath: v['no-fast'] ? false : v.fast,
    })
    console.log(r.id)
    if (v.watch) await watch(r.id, 0)
    return
  }
  if (!id) throw Error(help)
  const path = 'runs/' + id
  if (cmd === 'watch' || (cmd === 'show' && v.watch)) return watch(id, Number(v.afterSeq ?? 0))
  if (cmd === 'show') return print(await api(path))
  if (cmd === 'diff' || cmd === 'preflight') return print(await api(path + '/' + cmd))
  if (['abort', 'merge', 'cleanup'].includes(cmd)) return print(await api(path + '/' + cmd, {}))
  if (cmd === 'gate') {
    const gate = (await api(path)).gates.at(-1)
    return print(await api(path + '/gate', { id: gate?.id, answer: [task, ...words].join(' ') }))
  }
  if (cmd === 'resume' || cmd === 'handoff')
    return print(await api(path + '/' + cmd, { task, note: words.join(' '), provider: v.provider }))
  throw Error(help)
}
main().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
