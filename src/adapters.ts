import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  temp,
  type Adapter,
  type Config,
  type DoctorResult,
  type Provider,
  type Quota,
  type QuotaWindow,
  type Request,
} from './model.ts'
import { environment, executable, invoke, terminate } from './process.ts'
import { limited } from './routing.ts'

const clampPct = (n: number) => Math.max(0, Math.min(100, Math.round(n)))

function parseResetMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0)
    return value > 1e12 ? value : value * 1000
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000
    const ms = Date.parse(value)
    if (Number.isFinite(ms) && ms > 0) return ms
  }
  return undefined
}

export function parseAgyQuota(raw: string, model = '', now = Date.now()): Quota | undefined {
  let parsed: any
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  const groups: any[] = parsed?.command?.data?.groups
  if (!Array.isArray(groups) || !groups.length) return undefined
  const thirdParty = /claude|gpt|opus|sonnet|haiku|\bo[134]\b/i.test(model)
  const group =
    groups.find((g) =>
      thirdParty
        ? /claude|gpt/i.test(String(g?.name ?? '')) ||
          (Array.isArray(g?.buckets) && g.buckets.some((b: any) => String(b?.id ?? '').startsWith('3p-')))
        : /gemini/i.test(String(g?.name ?? '')) ||
          (Array.isArray(g?.buckets) && g.buckets.some((b: any) => String(b?.id ?? '').startsWith('gemini-'))),
    ) ?? groups[0]
  const buckets: any[] = Array.isArray(group?.buckets) ? group.buckets : []
  let fiveHour: QuotaWindow | undefined
  let weekly: QuotaWindow | undefined
  for (const b of buckets) {
    if (typeof b?.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue
    const resetAt = parseResetMs(b.reset_time)
    const entry: QuotaWindow = {
      remaining: clampPct(b.remaining_fraction * 100),
      ...(resetAt ? { resetAt } : {}),
    }
    const win = String(b.window ?? '').toLowerCase()
    const key = String(b.id ?? '') + ' ' + String(b.name ?? '')
    if (win === '5h' || /5h|five.?hour/i.test(key)) fiveHour = entry
    else if (win === 'weekly' || /week|7d/i.test(key)) weekly = entry
  }
  return fiveHour || weekly ? { fiveHour, weekly, updated: now } : undefined
}

export function parseCodexQuota(payload: unknown, now = Date.now()): Quota | undefined {
  const root = (payload as any)?.result ?? payload
  const rl = root?.rateLimits ?? root?.rateLimitsByLimitId?.codex
  if (!rl || typeof rl !== 'object') return undefined
  const toWindow = (w: any): QuotaWindow | undefined => {
    if (!w || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) return undefined
    const resetAt = parseResetMs(w.resetsAt)
    return { remaining: clampPct(100 - w.usedPercent), ...(resetAt ? { resetAt } : {}) }
  }
  let fiveHour: QuotaWindow | undefined
  let weekly: QuotaWindow | undefined
  const windows = [
    { w: rl.primary, fallback: 'fiveHour' as const },
    { w: rl.secondary, fallback: 'weekly' as const },
  ]
  for (const { w, fallback } of windows) {
    const parsed = toWindow(w)
    if (!parsed) continue
    const mins = typeof w.windowDurationMins === 'number' ? w.windowDurationMins : undefined
    if (mins !== undefined && mins <= 360) fiveHour = parsed
    else if (mins !== undefined && mins >= 1440) weekly = parsed
    else if (fallback === 'fiveHour' && !fiveHour) fiveHour = parsed
    else if (fallback === 'weekly' && !weekly) weekly = parsed
  }
  return fiveHour || weekly ? { fiveHour, weekly, updated: now } : undefined
}

export function parseClaudeRateLimit(info: any): Partial<Pick<Quota, 'fiveHour' | 'weekly'>> | undefined {
  if (!info || typeof info !== 'object') return undefined
  const toWindow = (u: unknown, reset: unknown): QuotaWindow | undefined => {
    if (typeof u !== 'number' || !Number.isFinite(u)) return undefined
    const pct = u <= 1 ? (1 - u) * 100 : 100 - u
    const resetAt = parseResetMs(reset)
    return { remaining: clampPct(pct), ...(resetAt ? { resetAt } : {}) }
  }
  const out: Partial<Pick<Quota, 'fiveHour' | 'weekly'>> = {}
  const unified = info.unifiedWindows
  if (unified && typeof unified === 'object') {
    const fh = toWindow(unified.five_hour?.utilization, unified.five_hour?.resets_at ?? unified.five_hour?.resetsAt)
    const wk = toWindow(unified.seven_day?.utilization, unified.seven_day?.resets_at ?? unified.seven_day?.resetsAt)
    if (fh) out.fiveHour = fh
    if (wk) out.weekly = wk
  }
  if (typeof info.utilization === 'number') {
    const w = toWindow(info.utilization, info.resetsAt ?? info.resets_at)
    const kind = String(info.rateLimitType ?? info.rate_limit_type ?? '').toLowerCase()
    if (w && /five|5h/.test(kind)) out.fiveHour = w
    else if (w && /seven|week|7d/.test(kind)) out.weekly = w
  }
  return out.fiveHour || out.weekly ? out : undefined
}

export function queryCodexQuota(command: string[], env: NodeJS.ProcessEnv, timeout = 12000): Promise<Quota | undefined> {
  return new Promise((ok) => {
    const child = spawn(command[0], [...command.slice(1), 'app-server', '--listen', 'stdio://'], {
      env,
      cwd: temp,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: 'pipe',
    })
    let settled = false
    let sentRead = false
    const finish = (quota?: Quota) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.stdin.end()
      } catch {}
      const cleanup = child.pid && child.exitCode === null ? terminate(child.pid).catch(() => {}) : Promise.resolve()
      void cleanup.finally(() => ok(quota))
    }
    const timer = setTimeout(() => finish(), timeout)
    child.on('error', () => finish())
    child.on('close', () => finish())
    child.stderr.resume()
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => {
      if (settled) return
      let msg: any
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg.id === 1 && !sentRead) {
        sentRead = true
        child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n')
        child.stdin.write(JSON.stringify({ method: 'account/rateLimits/read', id: 2, params: {} }) + '\n')
      } else if (msg.id === 2) {
        finish(parseCodexQuota(msg))
      }
    })
    child.stdin.write(
      JSON.stringify({
        method: 'initialize',
        id: 1,
        params: { clientInfo: { name: 'orca', title: 'Orca', version: '0.1.0' } },
      }) + '\n',
    )
  })
}

export function flags(q: Request, model: string, schema?: string) {
  const read = q.permission === 'readonly',
    auto = q.permission === 'full_auto'
  const args = model ? ['--model', model] : []
  if (q.provider === 'codex') {
    args.push('exec', '--sandbox', read ? 'read-only' : auto ? 'danger-full-access' : 'workspace-write')
    if (q.resume) args.push('resume', q.resume)
    args.push('--json', '--skip-git-repo-check')
    if (schema) args.push('--output-schema', schema)
    args.push('-')
  } else if (q.provider === 'claude') {
    args.push(
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--permission-mode',
      read ? 'plan' : auto ? 'bypassPermissions' : 'acceptEdits',
    )
    if (read) {
      args.push('--strict-mcp-config', '--tools', q.stage === 'review' ? 'Read,Glob,Grep,Bash' : 'Read,Glob,Grep')
      if (q.stage === 'review')
        args.push(
          '--allowedTools',
          'Bash(pnpm test),Bash(pnpm check),Bash(npm test),Bash(node --test *),Bash(pytest *),Bash(cargo test *),Bash(dotnet test *),Bash(git diff *),Bash(git status *),Bash(git log *),Bash(git show *)',
        )
    }
    if (q.resume) args.push('--resume', q.resume)
    if (schema && q.schema) args.push('--json-schema', q.schema)
  } else {
    args.push(
      '-p=',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--mode',
      read ? 'plan' : auto ? 'auto' : 'accept-edits',
    )
    if (auto) args.push('--dangerously-skip-permissions')
    else args.push('--sandbox')
    if (q.resume) args.push('--resume', q.resume)
    if (schema) args.push('--json-schema', schema)
  }
  return args
}
export function decoder(q: Request) {
  let session = '',
    output = '',
    streamed = false,
    error = ''
  const text = (value: string) => {
    if (value) q.emit({ type: 'text', value })
  }
  const tool = (value: unknown) => q.emit({ type: 'tool', value: JSON.stringify(value).slice(0, 2000) })
  function line(s: string) {
    let e
    try {
      e = JSON.parse(s)
    } catch {
      if (limited(s)) throw Error(s)
      return
    }
    const id =
      e.thread_id ??
      e.session_id ??
      e.conversation_id ??
      e.result?.conversation_id ??
      e.step_update?.conversation_id
    if (id && id !== session) {
      session = id
      q.emit({ type: 'session', value: id })
    }
    if (e.type === 'error' || e.type === 'turn.failed' || e.is_error || e.result?.status === 'ERROR') {
      error = String(e.error?.message ?? e.message ?? e.result?.error ?? e.result ?? e.error ?? s)
      if (limited(error) || e.type !== 'error') throw Error(error)
    }
    if (e.type === 'rate_limit_event') {
      const patch = parseClaudeRateLimit(e.rate_limit_info)
      if (patch) q.quota?.(patch)
      if (e.rate_limit_info?.status === 'rejected')
        throw Error('Rate limit resetsAt ' + e.rate_limit_info.resetsAt)
    }
    if (q.provider === 'codex') {
      if (e.type === 'turn.completed') error = ''
      if (e.item?.type === 'agent_message' && e.type === 'item.completed') {
        output = e.item.text
        text(output)
      } else if (e.item && e.item.type !== 'reasoning' && e.item.type !== 'agent_message') tool(e.item)
    } else if (q.provider === 'claude') {
      if (e.type === 'stream_event' && e.event?.delta?.type === 'text_delta') {
        streamed = true
        text(e.event.delta.text)
      }
      if (e.type === 'assistant')
        for (const part of e.message.content ?? []) {
          if (part.type === 'tool_use') tool(part)
          if (part.type === 'text' && !streamed) text(part.text)
        }
      if (e.type === 'result') output = e.structured_output ? JSON.stringify(e.structured_output) : e.result
    } else {
      const step = e.step_update
      if (step?.step_type === 'agent_response') text(step.text_delta)
      else if (step && !['user_input', 'thinking', 'finish'].includes(step.step_type)) tool(step)
      if (e.event === 'result')
        output =
          q.schema && e.result.structured_output ? JSON.stringify(e.result.structured_output) : e.result.response
    }
  }
  return {
    line,
    result() {
      if (error || !output?.trim()) throw Error(error || 'Missing final response')
      return output
    },
  }
}

export class CliAdapter implements Adapter {
  cfg: Config
  constructor(cfg: Config) {
    this.cfg = cfg
  }
  async doctor(p: Provider): Promise<DoctorResult> {
    const settings = this.cfg.providers[p]
    const command = executable(settings.command)
    const env = environment(p, settings.allowApiKey)
    const args = { codex: ['login', 'status'], claude: ['auth', 'status', '--text'], agy: ['usage', '--json'] }
    const out = await invoke(command, args[p], '', {
      env,
      cwd: temp,
      timeout: 20000,
    })
    if (!out || /not logged in|not authenticated|sign in required|please log in/i.test(out))
      throw Error('Sign in required')
    if (
      !settings.allowApiKey &&
      ((p === 'codex' && !/logged in using chatgpt/i.test(out)) ||
        (p === 'claude' && !/Login method: (?:Claude|.*subscription)/i.test(out)))
    )
      throw Error('Subscription login required')
    const detail = settings.allowApiKey ? 'Ready (API fallback enabled)' : 'Ready'
    let quota: Quota | undefined
    if (p === 'agy') quota = parseAgyQuota(out, settings.model)
    else if (p === 'codex') quota = await queryCodexQuota(command, env)
    return quota ? { detail, quota } : detail
  }
  async execute(q: Request) {
    const settings = this.cfg.providers[q.provider]
    const command = executable(settings.command)
    const input =
      q.provider === 'agy' ? JSON.stringify({ event: 'user', message: { content: q.prompt } }) + '\n' : q.prompt
    const path = join(temp, 'schemas', randomUUID() + '.json')
    if (q.schema) {
      mkdirSync(join(temp, 'schemas'), { recursive: true })
      writeFileSync(path, q.schema, 'utf8')
    }
    const run = async (schema?: string) => {
      const stream = decoder(q)
      await invoke(command, flags(q, settings.model, schema), input, {
        cwd: q.cwd,
        env: environment(q.provider, settings.allowApiKey),
        timeout: q.timeout,
        signal: q.signal,
        line: stream.line,
      })
      return stream.result()
    }
    try {
      return await run(q.schema ? path : undefined)
    } catch (e) {
      if (
        q.schema &&
        /(?:unknown|unrecognized|unexpected|unsupported|invalid).{0,60}(?:json-schema|output-schema|schema)/i.test(
          String(e),
        )
      )
        return await run()
      throw e
    } finally {
      if (q.schema) rmSync(path, { force: true })
    }
  }
}
