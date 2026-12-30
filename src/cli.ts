import { spawn } from 'node:child_process'
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { resolve, join } from 'node:path'
import { openSync, closeSync, mkdirSync, readFileSync } from 'node:fs'
import {
  applyPreset,
  config,
  defaultConfig,
  detectPreset,
  presetSchema,
  presets,
  root,
  saveConfig,
  temp,
  type Run,
} from './model.ts'
import { auditModelCatalog, previewConfiguredRoutes } from './routing.ts'
import { Store, type Event } from './store.ts'

function readPort() {
  try {
    return config().port
  } catch {
    return defaultConfig().port
  }
}
const base = 'http://127.0.0.1:' + readPort()
const help = [
  'pnpm orca start | status | restart | stop | doctor | models | clear PROVIDER',
  'pnpm orca config | preset [efficiency|max_power|burst_saver] | routes [--profile NAME] | audit [--refresh]',
  'pnpm orca route KEY TARGET1 [TARGET2] [TARGET3]',
  'pnpm orca workspaces',
  'pnpm orca run [PROMPT] [--workspace-id ID] [--workspace DIR] [--profile NAME] [--provider NAME] [--model ID] [--effort LEVEL] [--permission MODE] [--fast | --no-fast] [--confirm-plan | --no-confirm-plan] [--watch]',
  'pnpm orca list | show RUN [--watch] | watch RUN [--afterSeq N] | abort RUN',
  'pnpm orca assign RUN TASK [--provider NAME|auto] [--model ID] [--effort LEVEL]',
  'pnpm orca assign RUN --stage intake|plan|review [--provider NAME|auto] [--model ID] [--effort LEVEL]',
  'pnpm orca gate RUN ANSWER | resume RUN TASK NOTE [--model ID] [--effort LEVEL] | handoff RUN TASK NOTE [--provider NAME] [--model ID] [--effort LEVEL]',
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
      if (g.kind === 'approval' && run.tasks.length) {
        const preview = (run as any).preview
        for (const t of run.tasks) {
          const a = preview?.tasks?.[t.id]
          const assign = a ? [a.provider, a.model, a.effort && '(' + a.effort + ')', a.reason].filter(Boolean).join(' ') : t.provider ?? 'auto'
          console.log('  task', t.id, '[' + t.kind + ']', '->', assign, '-', t.goal)
        }
        const rev = preview?.stages?.review
        if (rev) console.log('  review ->', [rev.provider, rev.model, rev.effort && '(' + rev.effort + ')', rev.reason].filter(Boolean).join(' '))
      }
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
        const label = [e.seq, data.task || data.stage, data.provider, data.model, data.effort, e.type]
          .filter(Boolean)
          .join(' ')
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
      refresh: { type: 'boolean' },
      fast: { type: 'boolean' },
      'no-fast': { type: 'boolean' },
      'confirm-plan': { type: 'boolean' },
      'no-confirm-plan': { type: 'boolean' },
      help: { type: 'boolean' },
      provider: { type: 'string' },
      profile: { type: 'string' },
      stage: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      permission: { type: 'string' },
      workspace: { type: 'string' },
      'workspace-id': { type: 'string' },
      afterSeq: { type: 'string' },
    },
  })
  if (!cmd || v.help || cmd === 'help') return console.log(help)
  if (cmd === 'audit') {
    const running = await ensure(Boolean(v.refresh))
    if (running) {
      if (v.refresh) await api('doctor', {})
      return print(await api('audit'))
    }
    const cfg = config()
    const store = new Store()
    try {
      return print(auditModelCatalog(cfg, store.health))
    } finally {
      store.db.close()
    }
  }
  if (cmd === 'config') {
    const running = await ensure(false)
    if (running) {
      const res = await api('config')
      return print({ preset: res.preset, config: res.config })
    }
    const cfg = config()
    return print({ preset: detectPreset(cfg), config: cfg })
  }
  if (cmd === 'preset') {
    if (!id) {
      const running = await ensure(false)
      const activePreset = running ? running.preset : detectPreset(config())
      return print({
        activePreset,
        presets: Object.values(presets).map(({ id: pid, label, summary, burstGuardPct }) => ({
          id: pid,
          label,
          summary,
          burstGuardPct,
        })),
      })
    }
    const chosen = presetSchema.parse(id)
    const running = await ensure(false)
    if (running) {
      const res = await api('config', { preset: chosen })
      return print({
        preset: res.preset,
        burstGuardPct: res.config.burstGuardPct,
        providers: res.config.providers,
        routes: res.config.routes,
      })
    }
    let current
    try {
      current = config()
    } catch {
      current = defaultConfig('efficiency')
    }
    const saved = saveConfig(applyPreset(current, chosen))
    return print({
      preset: detectPreset(saved),
      burstGuardPct: saved.burstGuardPct,
      providers: saved.providers,
      routes: saved.routes,
    })
  }
  if (cmd === 'route') {
    if (!id || !task) throw Error('Usage: pnpm orca route KEY TARGET1 [TARGET2] [TARGET3]')
    const targets = [task, ...words].filter(Boolean)
    const running = await ensure(false)
    if (running) {
      const cur = (await api('config')).config
      const res = await api('config', { ...cur, routes: { ...cur.routes, [id]: targets } })
      return print({ key: id, chain: res.config.routes[id], preset: res.preset, active: res.routePreview?.[id] })
    }
    const cur = config()
    const saved = saveConfig({ ...cur, routes: { ...cur.routes, [id]: targets } })
    return print({ key: id, chain: saved.routes[id], preset: detectPreset(saved) })
  }
  const status = await ensure(!['status', 'stop'].includes(cmd))
  if (!status) return console.log('Daemon stopped')
  if (cmd === 'status' || cmd === 'start') {
    console.log(base)
    return print(status)
  }
  if (cmd === 'stop' || cmd === 'restart' || cmd === 'doctor') return print(await api(cmd, {}))
  if (cmd === 'routes') {
    const cfgData = (await api('config')).config
    const effective = v.profile ? applyPreset(cfgData, presetSchema.parse(v.profile)) : cfgData
    const activeMap = previewConfiguredRoutes(effective, status.health)
    const routesOut: Record<string, unknown> = {}
    for (const [k, chain] of Object.entries(effective.routes)) {
      routesOut[k] = { chain, active: activeMap[k] }
    }
    return print({
      preset: v.profile ? v.profile : detectPreset(cfgData),
      burstGuardPct: effective.burstGuardPct,
      providers: effective.providers,
      routes: routesOut,
    })
  }
  if (cmd === 'models') {
    const out: Record<string, unknown> = {}
    for (const [p, h] of Object.entries<any>(status.health ?? {})) {
      out[p] = {
        defaultModel: status.providers?.[p]?.model ?? '',
        defaultEffort: status.providers?.[p]?.effort ?? '',
        models: h.models ?? [],
      }
    }
    return print(out)
  }
  if (cmd === 'clear') return print(await api('clear', { provider: id }))
  if (cmd === 'list') return print(await api('runs'))
  if (cmd === 'workspaces') return print(await api('workspaces'))
  if (cmd === 'run') {
    const raw_prompt = id
      ? [id, task, ...words].filter(Boolean).join(' ')
      : process.stdin.isTTY
        ? ''
        : readFileSync(0, 'utf8')
    const r = await api('runs', {
      raw_prompt,
      workspace_id: v['workspace-id'],
      workspace_path: v['workspace-id'] && !v.workspace ? undefined : resolve(v.workspace ?? '.'),
      profile: v.profile,
      provider: v.provider,
      model: v.model,
      effort: v.effort,
      permission: v.permission,
      fastPath: v['no-fast'] ? false : v.fast,
      confirmPlan: v['no-confirm-plan'] ? false : v['confirm-plan'],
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
  if (cmd === 'assign') {
    const p = v.provider === 'auto' ? null : v.provider
    if (v.stage) {
      return print(
        await api(path + '/assign', {
          stageOverrides: {
            [v.stage]: {
              ...(p !== undefined ? { provider: p } : {}),
              ...(v.model !== undefined ? { model: v.model } : {}),
              ...(v.effort !== undefined ? { effort: v.effort } : {}),
            },
          },
        }),
      )
    }
    return print(
      await api(path + '/assign', {
        tasks: [
          {
            id: task,
            ...(p !== undefined ? { provider: p } : {}),
            ...(v.model !== undefined ? { model: v.model } : {}),
            ...(v.effort !== undefined ? { effort: v.effort } : {}),
          },
        ],
      }),
    )
  }
  if (cmd === 'gate') {
    const gate = (await api(path)).gates.at(-1)
    return print(await api(path + '/gate', { id: gate?.id, answer: [task, ...words].join(' ') }))
  }
  if (cmd === 'resume' || cmd === 'handoff')
    return print(
      await api(path + '/' + cmd, {
        task,
        note: words.join(' '),
        provider: v.provider,
        ...(v.model ? { model: v.model } : {}),
        ...(v.effort ? { effort: v.effort } : {}),
      }),
    )
  throw Error(help)
}
main().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
