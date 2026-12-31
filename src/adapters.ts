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
  type ModelOption,
  type Provider,
  type Quota,
  type QuotaWindow,
  type Request,
} from './model.ts'
import { environment, executable, invoke, terminate } from './process.ts'
import { limited } from './routing.ts'

const clampPct = (n: number) => Math.max(0, Math.min(100, Math.round(n)))
const effortRank: Record<string, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  ultra: 6,
  persistent: 7,
}

function sortEfforts(list: string[]) {
  return [...new Set(list.filter(Boolean))].sort((a, b) => (effortRank[a] ?? 99) - (effortRank[b] ?? 99))
}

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

export function parseAgyModels(raw: string): ModelOption[] {
  const byBase = new Map<string, ModelOption>()
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.includes('\t')) continue
    const [rawId, ...rest] = line.split('\t')
    const slug = rawId.trim()
    const display = rest.join('\t').trim() || slug
    if (!slug || /\s/.test(slug)) continue
    const suffix = /^(.+)-(none|low|medium|high|xhigh|max)$/i.exec(slug)
    const labelSuffix = /\s*\((none|low|medium|high|xhigh|max)\)\s*$/i.exec(display)
    if (suffix && (!labelSuffix || labelSuffix[1].toLowerCase() === suffix[2].toLowerCase())) {
      const baseId = suffix[1]
      const eff = suffix[2].toLowerCase()
      const baseLabel = labelSuffix ? display.slice(0, labelSuffix.index).trim() : display
      const existing = byBase.get(baseId)
      if (existing) {
        existing.efforts = sortEfforts([...(existing.efforts ?? []), eff])
        existing.effortModels = { ...(existing.effortModels ?? {}), [eff]: slug }
      } else {
        byBase.set(baseId, {
          id: baseId,
          label: baseLabel || baseId,
          efforts: [eff],
          defaultEffort: eff,
          effortModels: { [eff]: slug },
        })
      }
    } else if (!byBase.has(slug)) {
      byBase.set(slug, { id: slug, label: display })
    }
  }
  return [...byBase.values()]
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

export function parseCodexModels(payload: unknown): ModelOption[] {
  const root = (payload as any)?.result ?? payload
  const list: any[] = Array.isArray(root?.data) ? root.data : Array.isArray(root?.models) ? root.models : []
  const out: ModelOption[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || item.hidden) continue
    const id = String(item.model ?? item.id ?? item.slug ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const rawEfforts: any[] = item.supportedReasoningEfforts ?? item.supported_reasoning_levels ?? []
    const efforts = sortEfforts(
      rawEfforts
        .map((x) => (typeof x === 'string' ? x : String(x?.reasoningEffort ?? x?.effort ?? '')))
        .filter(Boolean),
    )
    const defaultEffort = String(item.defaultReasoningEffort ?? item.default_reasoning_level ?? '').trim() || undefined
    out.push({
      id,
      label: String(item.displayName ?? item.display_name ?? id),
      ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      ...(efforts.length ? { efforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(item.isDefault ? { isDefault: true } : {}),
    })
  }
  return out
}

export function parseClaudeRateLimit(info: any): Partial<Pick<Quota, 'fiveHour' | 'weekly'>> | undefined {
  if (!info || typeof info !== 'object') return undefined
  const toWindow = (window: any, fallbackReset?: number): QuotaWindow | undefined => {
    // A rejection is authoritative even when the last utilization is stale or omitted.
    const u = window?.status === 'rejected' ? 1 : window?.utilization
    if (typeof u !== 'number' || !Number.isFinite(u)) return undefined
    const pct = u <= 1 ? (1 - u) * 100 : 100 - u
    const resetAt = parseResetMs(window.resetsAt ?? window.resets_at) ?? fallbackReset
    return { remaining: clampPct(pct), ...(resetAt ? { resetAt } : {}) }
  }
  const out: Partial<Pick<Quota, 'fiveHour' | 'weekly'>> = {}
  const unified = info.unifiedWindows ?? info.unified_windows
  const kind = String(info.rateLimitType ?? info.rate_limit_type ?? '').toLowerCase()
  const key = /five|5h/.test(kind) ? 'fiveHour' : /seven|week|7d/.test(kind) ? 'weekly' : undefined
  for (const [name, window] of [['fiveHour', unified?.five_hour], ['weekly', unified?.seven_day]] as const) {
    const reset = parseResetMs(window?.resetsAt ?? window?.resets_at)
    const value = (key === name && toWindow(info, reset)) || toWindow(window)
    if (value) out[name] = value
  }
  return out.fiveHour || out.weekly ? out : undefined
}

export function parseClaudeModels(payload: unknown): ModelOption[] {
  const root = (payload as any)?.response?.response ?? (payload as any)?.response ?? payload
  const list: any[] = Array.isArray(root?.models) ? root.models : []
  const defaultResolved = list.find((m) => m?.value === 'default')?.resolvedModel
  const out: ModelOption[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const id = String(item?.value ?? '').trim()
    if (!id || id === 'default' || seen.has(id)) continue
    seen.add(id)
    const display = String(item.displayName ?? id)
    const resolved = typeof item.resolvedModel === 'string' && item.resolvedModel ? item.resolvedModel : ''
    const efforts =
      item.supportsEffort === false
        ? []
        : sortEfforts(Array.isArray(item.supportedEffortLevels) ? item.supportedEffortLevels.map(String) : [])
    out.push({
      id,
      label: resolved && !display.toLowerCase().includes(resolved.toLowerCase()) ? `${display} (${resolved})` : display,
      ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      ...(efforts.length ? { efforts } : {}),
      ...(defaultResolved && resolved === defaultResolved ? { isDefault: true } : {}),
    })
  }
  return out
}

export function queryCodexMeta(
  command: string[],
  env: NodeJS.ProcessEnv,
  timeout = 12000,
): Promise<{ quota?: Quota; models?: ModelOption[] }> {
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
    let gotQuota = false
    let gotModels = false
    let quota: Quota | undefined
    let models: ModelOption[] | undefined
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.stdin.end()
      } catch {}
      const cleanup = child.pid && child.exitCode === null ? terminate(child.pid).catch(() => {}) : Promise.resolve()
      void cleanup.finally(() => ok({ quota, models }))
    }
    const timer = setTimeout(finish, timeout)
    child.on('error', finish)
    child.on('close', finish)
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
        child.stdin.write(JSON.stringify({ method: 'model/list', id: 3, params: { limit: 100 } }) + '\n')
      } else if (msg.id === 2) {
        gotQuota = true
        quota = parseCodexQuota(msg)
      } else if (msg.id === 3) {
        gotModels = true
        const parsed = parseCodexModels(msg)
        if (parsed.length) models = parsed
      }
      if (gotQuota && gotModels) finish()
    })
    child.stdin.write(
      JSON.stringify({
        method: 'initialize',
        id: 1,
        params: { clientInfo: { name: 'dove', title: 'Dove', version: '0.1.0' } },
      }) + '\n',
    )
  })
}

export async function queryCodexQuota(command: string[], env: NodeJS.ProcessEnv, timeout = 12000) {
  return (await queryCodexMeta(command, env, timeout)).quota
}

export async function queryAgyModels(
  command: string[],
  env: NodeJS.ProcessEnv,
  timeout = 15000,
): Promise<ModelOption[] | undefined> {
  try {
    const out = await invoke(command, ['models'], '', { env, cwd: temp, timeout })
    const parsed = parseAgyModels(out)
    return parsed.length ? parsed : undefined
  } catch {
    return undefined
  }
}

export function queryClaudeModels(
  command: string[],
  env: NodeJS.ProcessEnv,
  timeout = 12000,
): Promise<ModelOption[] | undefined> {
  return new Promise((ok) => {
    const child = spawn(
      command[0],
      [...command.slice(1), '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      {
        env,
        cwd: temp,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: 'pipe',
      },
    )
    let settled = false
    const finish = (models?: ModelOption[]) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.stdin.end()
      } catch {}
      const cleanup = child.pid && child.exitCode === null ? terminate(child.pid).catch(() => {}) : Promise.resolve()
      void cleanup.finally(() => ok(models))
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
      if (msg.type === 'control_response' && msg.response?.request_id === 'init1') {
        const parsed = parseClaudeModels(msg)
        finish(parsed.length ? parsed : undefined)
      }
    })
    child.stdin.write(
      JSON.stringify({ type: 'control_request', request_id: 'init1', request: { subtype: 'initialize' } }) + '\n',
    )
  })
}

export function resolveCliModel(
  provider: Provider,
  model: string,
  effort = '',
  catalog?: ModelOption[],
): { model: string; effort: string } {
  const m = model.trim()
  const e = effort.trim().toLowerCase()
  if (provider === 'agy' && m && catalog?.length) {
    for (const opt of catalog) {
      if (!opt.effortModels) continue
      if (opt.id === m) {
        const target = e || opt.defaultEffort || opt.efforts?.[0] || ''
        if (target && opt.effortModels[target]) return { model: opt.effortModels[target], effort: '' }
        const fallback = (opt.defaultEffort && opt.effortModels[opt.defaultEffort]) || Object.values(opt.effortModels)[0]
        return { model: fallback || m, effort: e }
      }
      if (Object.values(opt.effortModels).includes(m)) {
        if (e && opt.effortModels[e]) return { model: opt.effortModels[e], effort: '' }
        return { model: m, effort: '' }
      }
    }
  }
  return { model: m, effort: e }
}

export function flags(q: Request, model: string, schema?: string, effort = '', catalog?: ModelOption[]) {
  const read = q.permission === 'readonly',
    auto = q.permission === 'full_auto'
  const resolved = resolveCliModel(q.provider, model, effort, catalog)
  const args: string[] = []
  if (q.provider === 'codex') {
    args.push('exec', '--sandbox', read ? 'read-only' : auto ? 'danger-full-access' : 'workspace-write')
    if (q.resume) args.push('resume', q.resume)
    if (resolved.model) args.push('--model', resolved.model)
    if (resolved.effort) args.push('--effort', resolved.effort)
    args.push('--json', '--skip-git-repo-check')
    if (schema) args.push('--output-schema', schema)
    args.push('-')
  } else if (q.provider === 'claude') {
    if (resolved.model) args.push('--model', resolved.model)
    if (resolved.effort) args.push('--effort', resolved.effort)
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
    if (resolved.model) args.push('--model', resolved.model)
    if (resolved.effort) args.push('--effort', resolved.effort)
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
    if (e.type === 'rate_limit_event') {
      const info = e.rate_limit_info
      const patch = parseClaudeRateLimit(info)
      if (patch) q.quota?.(patch)
      if (info?.status === 'rejected') {
        const resetAt = parseResetMs(info.resetsAt ?? info.resets_at)
        throw Error(resetAt ? 'Rate limit resetsAt ' + resetAt : 'Rate limit')
      }
    }
    if (e.type === 'error' || e.type === 'turn.failed' || e.is_error || e.result?.status === 'ERROR') {
      error = String(e.error?.message ?? e.message ?? e.result?.error ?? e.result ?? e.error ?? s)
      if (limited(error) || e.type !== 'error') throw Error(error)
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
  catalogs: Partial<Record<Provider, ModelOption[]>> = {}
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
    let models: ModelOption[] | undefined
    if (p === 'agy') {
      quota = parseAgyQuota(out, settings.model)
      models = await queryAgyModels(command, env)
    } else if (p === 'codex') {
      const meta = await queryCodexMeta(command, env)
      quota = meta.quota
      models = meta.models
    } else if (p === 'claude') {
      models = await queryClaudeModels(command, env)
    }
    if (models?.length) this.catalogs[p] = models
    return quota || models?.length ? { detail, ...(quota ? { quota } : {}), ...(models?.length ? { models } : {}) } : detail
  }
  async execute(q: Request) {
    const settings = this.cfg.providers[q.provider]
    const command = executable(settings.command)
    const model = q.model ?? settings.model
    const effort = q.effort !== undefined ? q.effort : q.model && q.model !== settings.model ? '' : settings.effort
    const input =
      q.provider === 'agy' ? JSON.stringify({ event: 'user', message: { content: q.prompt } }) + '\n' : q.prompt
    const path = join(temp, 'schemas', randomUUID() + '.json')
    if (q.schema) {
      mkdirSync(join(temp, 'schemas'), { recursive: true })
      writeFileSync(path, q.schema, 'utf8')
    }
    const run = async (schema?: string) => {
      const stream = decoder(q)
      await invoke(command, flags(q, model, schema, effort, this.catalogs[q.provider]), input, {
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
