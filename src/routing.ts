import {
  applyPreset,
  detectPreset,
  names,
  parseRouteTarget,
  presetNames,
  presets,
  type Config,
  type Control,
  type ModelOption,
  type QuotaWindow,
  type Run,
  type Task,
  type Provider,
  type Health,
  type ResolvedAssignment,
} from './model.ts'
import { lastAttempt } from './prompts.ts'

const quotaFallbackTtlMs = 900_000

export function effectiveCfg(cfg: Config, r?: Pick<Run, 'profile'>): Config {
  return r?.profile ? applyPreset(cfg, r.profile) : cfg
}
export function activeQuotaWindow(w: QuotaWindow | undefined, updated = 0, now = Date.now()): QuotaWindow | undefined {
  if (!w || !Number.isFinite(w.remaining)) return undefined
  if (w.resetAt) return w.resetAt > now ? w : undefined
  return updated > 0 && now - updated < quotaFallbackTtlMs ? w : undefined
}
export function effectiveCooldownUntil(h: Health | undefined, now = Date.now()): number {
  if (!h) return 0
  let until = h.cooldown_until ?? 0
  const updated = h.quota?.updated ?? 0
  for (const w of [
    activeQuotaWindow(h.quota?.fiveHour, updated, now),
    activeQuotaWindow(h.quota?.weekly, updated, now),
  ]) {
    if (w && w.remaining <= 0) {
      until = Math.max(until, w.resetAt ?? updated + quotaFallbackTtlMs)
    }
  }
  return until
}
export function isBurstLow(h: Health | undefined, thresholdPct: number, now = Date.now()): boolean {
  if (thresholdPct <= 0 || !h?.quota) return false
  const fh = activeQuotaWindow(h.quota.fiveHour, h.quota.updated, now)
  return !!fh && fh.remaining > 0 && fh.remaining <= thresholdPct
}
function isAutoReason(reason: string) {
  return reason.startsWith('route:') || reason === 'cross_review' || reason === 'planner'
}

export const limited = (s: string) =>
  /\b429\b|rate[ _-]?limit|usage[ _-]?limit|\bquota\b|RESOURCE_EXHAUSTED|too many requests|out of credits|(?:hit|reached) your (?:session |weekly )?limit\b|额度耗尽|限流/i.test(
    s,
  )
export function resetTime(reason: string, strikes: number, now = Date.now(), quotaResetAt = 0) {
  const match =
    /(?:reset(?:s|sat|sat_ms)?|retry[- ]?after|try again|available)(?:\s+(?:at|in|on))?["\s:=]+([^",\n]+)/i
      .exec(reason)?.[1]
      ?.trim()
  let until = 0
  if (match) {
    if (/^\d+(\.\d+)?$/.test(match)) {
      const n = Number(match)
      until = n > 1e12 ? n : n > 1e9 ? n * 1000 : now + n * 1000
    } else if (/^\d+(\.\d+)?\s*(?:h|m|s|d)/i.test(match)) {
      const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 }
      for (const m of match.toLowerCase().matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/g))
        until += Number(m[1]) * units[m[2]] * 1000
      until += now
    } else if (/^\d{1,2}(?::\d\d)?\s*[ap]m/i.test(match)) {
      const [, h, m, ap] = /^(\d+)(?::(\d\d))?\s*([ap])/i.exec(match)!
      const date = new Date(now)
      date.setHours((+h % 12) + (ap.toLowerCase() === 'p' ? 12 : 0), Number(m || 0), 0, 0)
      until = date.getTime() + (date.getTime() <= now ? 86400000 : 0)
    } else until = Date.parse(match)
  }
  if (!(until > now)) until = quotaResetAt
  return until > now ? Math.min(now + 86400000, until) : now + 900000 * 2 ** Math.min(2, strikes)
}
export function writerPrimary<T extends { owned_paths: string[] }>(
  tasks: T[],
  getProvider: (t: T) => Provider | undefined,
  readonlyRun: boolean,
): Provider | undefined {
  const count = (list: T[]) => {
    const counts = new Map<Provider, number>()
    for (const t of list) {
      const p = getProvider(t)
      if (p) counts.set(p, (counts.get(p) ?? 0) + 1)
    }
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
  }
  if (!readonlyRun) {
    const writers = tasks.filter((t) => t.owned_paths.length > 0)
    const wp = count(writers)
    if (wp) return wp
  }
  return count(tasks)
}
export function primary(r: Run) {
  return writerPrimary(r.tasks, (t) => lastAttempt(r, t)?.provider, r.permission === 'readonly')
}
export function routeGroup(kind: string): 'intake' | 'plan' | 'implement' {
  if (['large_context', 'research', 'frontend_ui', 'docs'].includes(kind)) return 'intake'
  if (['architecture', 'refactor', 'complex_debug'].includes(kind)) return 'plan'
  return 'implement'
}
type Candidate = { provider: Provider; model?: string; effort?: string; reason: string }

function findCatalogModel(catalog: ModelOption[] | undefined, modelId: string): ModelOption | undefined {
  if (!modelId || !catalog?.length) return undefined
  return catalog.find(
    (opt) => opt.id === modelId || (opt.effortModels && Object.values(opt.effortModels).includes(modelId)),
  )
}
function resolveModelEffort(
  cfg: Config,
  provider: Provider,
  explicitModel?: string,
  explicitEffort?: string,
  catalog?: ModelOption[],
) {
  const def = cfg.providers[provider]
  const m = explicitModel?.trim() || ''
  const e = explicitEffort?.trim() || ''
  const model = m || def.model || ''
  const opt = findCatalogModel(catalog, model)
  let effort = ''
  if (e) {
    effort = e
  } else if (!m || m === def.model) {
    if (def.effort && (!opt?.efforts?.length || opt.efforts.includes(def.effort))) effort = def.effort
    else effort = opt?.defaultEffort || ''
  } else {
    effort = opt?.defaultEffort || ''
  }
  return { model, effort }
}

function dedupe(items: Candidate[]): Candidate[] {
  const seen = new Set<Provider>()
  const out: Candidate[] = []
  for (const item of items) {
    if (seen.has(item.provider)) continue
    seen.add(item.provider)
    out.push(item)
  }
  return out
}

function candidates(
  cfg: Config,
  r: Run,
  t?: Task,
  stageOverride?: Control,
  projectedPrimary?: Provider,
): Candidate[] {
  const stage = stageOverride ?? r.stage
  const previous = t ? lastAttempt(r, t) : r.attempts.findLast((a) => !a.task && a.stage === stage)
  const kind = t?.kind ?? stage
  const group = t ? routeGroup(kind) : stage
  const routeKey = t?.fast && cfg.routes.fast ? 'fast' : cfg.routes[kind] ? kind : group
  const routeEntries: Candidate[] = (cfg.routes[routeKey] ?? []).map((entry) => ({
    ...parseRouteTarget(entry),
    reason: 'route:' + routeKey,
  }))
  const routeByProvider = new Map(routeEntries.map((c) => [c.provider, c]))

  const preferred: Candidate[] = []
  const so = !t ? r.stageOverrides?.[stage as Control] : undefined
  if (t) {
    if (t.assignedBy === 'user' && t.provider) {
      preferred.push({ provider: t.provider, model: t.model, effort: t.effort, reason: 'user' })
    }
    if (r.provider) {
      preferred.push({ provider: r.provider, model: r.model, effort: r.effort, reason: 'run' })
    }
    if (t.provider && t.assignedBy !== 'user') {
      const rp = routeByProvider.get(t.provider)
      preferred.push({
        provider: t.provider,
        model: t.model ?? rp?.model,
        effort: t.effort ?? rp?.effort,
        reason: 'planner',
      })
    }
    preferred.push(...routeEntries)
  } else {
    if (so?.provider) {
      preferred.push({ provider: so.provider, model: so.model, effort: so.effort, reason: 'user' })
    }
    if (r.provider) {
      preferred.push({ provider: r.provider, model: r.model, effort: r.effort, reason: 'run' })
    }
    preferred.push(...routeEntries)
  }

  const all = dedupe(preferred)
  if (!t && stage === 'review' && cfg.crossReview && !so?.provider) {
    const main = primary(r) ?? projectedPrimary
    if (main) {
      all.sort((a, b) => Number(a.provider === main) - Number(b.provider === main))
      if (all[0] && all[0].provider !== main && all.some((c) => c.provider === main) && all[0].reason !== 'run') {
        all[0] = { ...all[0], reason: 'cross_review' }
      }
    }
  }
  if (!t && so && !so.provider && (so.model || so.effort) && all[0]) {
    const allowModel = !so.model || all[0].provider === routeEntries[0]?.provider
    all[0] = {
      ...all[0],
      ...(allowModel && so.model ? { model: so.model } : {}),
      ...(so.effort ? { effort: so.effort } : {}),
      reason: 'user',
    }
  }

  const forced: Candidate | undefined =
    t?.next?.mode === 'resume'
      ? previous
        ? {
            provider: previous.provider,
            model: t.next.model ?? previous.model,
            effort: t.next.effort ?? previous.effort,
            reason: 'resume',
          }
        : undefined
      : t?.next?.provider
        ? { provider: t.next.provider, model: t.next.model, effort: t.next.effort, reason: t.next.mode }
        : !t && !stageOverride && r.repair?.provider
          ? {
              provider: r.repair.provider,
              model: previous?.model,
              effort: previous?.effort,
              reason: 'repair',
            }
          : undefined

  let choices: Candidate[] = forced
    ? [forced]
    : t?.next?.mode === 'handoff'
      ? dedupe([...all, ...names.map((provider): Candidate => ({ provider, reason: 'handoff' }))]).filter(
          (c) => c.provider !== previous?.provider,
        )
      : all

  if (
    !forced &&
    !stageOverride &&
    previous &&
    ['failed', 'interrupted'].includes(previous.status) &&
    choices.some((c) => c.provider === previous.provider) &&
    t?.next?.mode !== 'handoff'
  ) {
    choices = [...choices].sort((a, b) => Number(b.provider === previous.provider) - Number(a.provider === previous.provider))
  }
  return choices
}

function pickBurstGuarded(cfg: Config, health: Record<Provider, Health>, ready: Candidate[], now: number): Candidate {
  const first = ready[0]
  if (
    ready.length > 1 &&
    cfg.burstGuardPct > 0 &&
    isAutoReason(first.reason) &&
    isBurstLow(health[first.provider], cfg.burstGuardPct, now)
  ) {
    const alt = ready.find((c) => !isBurstLow(health[c.provider], cfg.burstGuardPct, now))
    if (alt) return { ...alt, reason: 'burst_guard' }
  }
  return first
}

export function route(baseCfg: Config, health: Record<Provider, Health>, r: Run, t?: Task) {
  const cfg = effectiveCfg(baseCfg, r)
  const choices = candidates(cfg, r, t)
  const usable = choices.filter((c) => cfg.providers[c.provider].enabled && health[c.provider].available)
  if (!usable.length) throw Error('No eligible provider. Check doctor, sign in or select another provider.')
  const now = Date.now()
  const ready = usable.filter((c) => effectiveCooldownUntil(health[c.provider], now) <= now)
  const wake = Math.min(...usable.map((c) => effectiveCooldownUntil(health[c.provider], now)))
  if (!ready.length) return { ready: undefined, model: '', effort: '', reason: '', wake }
  const hit = pickBurstGuarded(cfg, health, ready, now)
  const { model, effort } = resolveModelEffort(cfg, hit.provider, hit.model, hit.effort, health[hit.provider]?.models)
  return { ready: hit.provider, model, effort, reason: hit.reason, wake }
}

export function previewRoute(
  baseCfg: Config,
  health: Record<Provider, Health>,
  r: Run,
  t?: Task,
  stageOverride?: Control,
  projectedPrimary?: Provider,
): ResolvedAssignment {
  const cfg = effectiveCfg(baseCfg, r)
  const choices = candidates(cfg, r, t, stageOverride, projectedPrimary)
  const now = Date.now()
  const enabled = choices.filter((c) => cfg.providers[c.provider].enabled)
  const available = enabled.filter((c) => health[c.provider]?.available)
  const ready = available.filter((c) => effectiveCooldownUntil(health[c.provider], now) <= now)
  const chosen: Candidate = ready.length
    ? pickBurstGuarded(cfg, health, ready, now)
    : (available[0] ?? enabled[0] ?? choices[0] ?? { provider: names[0], reason: 'default' })
  const h = health[chosen.provider]
  const cooldownUntil = effectiveCooldownUntil(h, now)
  const cooling = cooldownUntil > now
  const { model, effort } = resolveModelEffort(cfg, chosen.provider, chosen.model, chosen.effort, h?.models)
  return {
    provider: chosen.provider,
    model,
    effort,
    reason: chosen.reason,
    available: !!h?.available && cfg.providers[chosen.provider].enabled,
    cooling,
    ...(cooling ? { cooldown_until: cooldownUntil } : {}),
  }
}

export function previewConfiguredRoutes(cfg: Config, health: Record<Provider, Health>): Record<string, ResolvedAssignment> {
  const baseRun: Run = {
    id: 'preview',
    raw_prompt: '',
    workspace_path: '.',
    created: 0,
    updated: 0,
    stage: 'intake',
    stages: [],
    status: 'running',
    permission: cfg.permission,
    replies: [],
    tasks: [],
    gates: [],
    attempts: [],
    revisions: 0,
  }
  const makeTask = (key: string): Task => ({
    id: key,
    goal: key,
    kind: (key === 'fast' ? 'implement' : key) as Task['kind'],
    fast: key === 'fast',
    provider: null,
    depends: [],
    owned_paths: key === 'research' ? [] : ['src'],
    contract: '',
    status: 'pending',
    handoffs: 0,
    cwd: '.',
  })
  const out: Record<string, ResolvedAssignment> = {}
  const implPreview = cfg.routes.implement ? previewRoute(cfg, health, baseRun, makeTask('implement')) : undefined
  for (const key of Object.keys(cfg.routes)) {
    if (key === 'intake' || key === 'plan') out[key] = previewRoute(cfg, health, baseRun, undefined, key)
    else if (key === 'review') out[key] = previewRoute(cfg, health, baseRun, undefined, 'review', implPreview?.provider)
    else out[key] = previewRoute(cfg, health, baseRun, makeTask(key))
  }
  return out
}

export type AuditIssue = {
  scope: string
  location: string
  kind: 'unknown_model' | 'unsupported_effort' | 'forbidden_autonomous_mode' | 'control_timeout_risk'
  target: string
  detail: string
}

function matchesCatalogOption(opt: ModelOption, modelId: string): boolean {
  return opt.id === modelId || Boolean(opt.effortModels && Object.values(opt.effortModels).includes(modelId))
}

function collectUsedModels(cfg: Config): Set<string> {
  const used = new Set<string>()
  for (const p of names) {
    if (cfg.providers[p].model) used.add(p + ':' + cfg.providers[p].model)
  }
  for (const entries of Object.values(cfg.routes)) {
    for (const entry of entries) {
      const parsed = parseRouteTarget(entry)
      const model = parsed.model || cfg.providers[parsed.provider].model
      if (model) used.add(parsed.provider + ':' + model)
    }
  }
  return used
}

export function auditModelCatalog(cfg: Config, health: Record<Provider, Health>) {
  const activePreset = detectPreset(cfg)
  const catalogs = Object.fromEntries(
    names.map((p) => {
      const models = health[p]?.models ?? []
      return [
        p,
        {
          available: !!health[p]?.available,
          catalogLoaded: models.length > 0,
          modelCount: models.length,
          quota: health[p]?.quota ?? null,
          models: models.map((m) => ({
            id: m.id,
            label: m.label,
            ...(m.description ? { description: m.description } : {}),
            ...(m.efforts ? { efforts: m.efforts } : {}),
            ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
            ...(m.isDefault ? { isDefault: m.isDefault } : {}),
          })),
        },
      ]
    }),
  )

  const activeUsed = collectUsedModels(cfg)
  const efficiencyUsed = collectUsedModels(applyPreset(cfg, 'efficiency'))
  const isMatched = (p: Provider, opt: ModelOption, used: Set<string>) => {
    for (const item of used) {
      if (!item.startsWith(p + ':')) continue
      if (matchesCatalogOption(opt, item.slice(p.length + 1))) return true
    }
    return false
  }
  const unroutedModels = Object.fromEntries(
    names.map((p) => {
      const models = health[p]?.models ?? []
      const unrouted = models
        .map((opt) => ({
          id: opt.id,
          label: opt.label,
          ...(opt.description ? { description: opt.description } : {}),
          ...(opt.efforts ? { efforts: opt.efforts } : {}),
          ...(opt.defaultEffort ? { defaultEffort: opt.defaultEffort } : {}),
          ...(opt.isDefault ? { isDefault: opt.isDefault } : {}),
          inActiveConfig: isMatched(p, opt, activeUsed),
          inEfficiencyPreset: isMatched(p, opt, efficiencyUsed),
          flaggedAutonomous: /orchestrator/i.test(opt.id),
        }))
        .filter((m) => !m.inActiveConfig || !m.inEfficiencyPreset)
      return [p, unrouted]
    }),
  )

  const issues: AuditIssue[] = []
  const inspectEntry = (scope: string, location: string, p: Provider, rawModel: string | undefined, rawEffort: string | undefined, c: Config, routeKey?: string) => {
    const models = health[p]?.models ?? []
    const { model, effort } = resolveModelEffort(c, p, rawModel, rawEffort, models)
    const target = p + (model ? ':' + model : '') + (effort ? '@' + effort : '')
    if (/orchestrator/i.test(model) || ['ultra', 'persistent'].includes(effort.toLowerCase())) {
      issues.push({
        scope,
        location,
        kind: 'forbidden_autonomous_mode',
        target,
        detail: 'Nested orchestrators, ultra subagent spawning, and persistent 24h loops conflict with Dove control/timeouts',
      })
    }
    if (models.length && model) {
      const opt = models.find((m) => matchesCatalogOption(m, model))
      if (!opt) {
        issues.push({
          scope,
          location,
          kind: 'unknown_model',
          target,
          detail: 'Model is not present in the cached/live CLI catalog for ' + p,
        })
      } else if (effort && opt.efforts?.length && !opt.efforts.includes(effort)) {
        issues.push({
          scope,
          location,
          kind: 'unsupported_effort',
          target,
          detail: 'Effort "' + effort + '" is not in supported efforts: ' + opt.efforts.join(', '),
        })
      }
    }
    if ((routeKey === 'intake' || routeKey === 'review') && ['xhigh', 'max'].includes(effort.toLowerCase())) {
      issues.push({
        scope,
        location,
        kind: 'control_timeout_risk',
        target,
        detail:
          routeKey === 'review'
            ? 'Review runs test suites inside 180s controlTimeoutMs; keep effort <= high'
            : 'Intake is a light read-only spec step inside 180s controlTimeoutMs; keep effort <= high',
      })
    }
  }

  const scopes: { scope: string; cfg: Config }[] = [
    { scope: 'active', cfg },
    ...presetNames.map((n) => ({ scope: 'preset:' + n, cfg: applyPreset(cfg, n) })),
  ]
  for (const { scope, cfg: c } of scopes) {
    for (const p of names) {
      inspectEntry(scope, 'providers.' + p, p, c.providers[p].model, c.providers[p].effort, c)
    }
    for (const [key, entries] of Object.entries(c.routes)) {
      entries.forEach((entry, i) => {
        const parsed = parseRouteTarget(entry)
        inspectEntry(scope, 'routes.' + key + '[' + i + ']', parsed.provider, parsed.model, parsed.effort, c, key)
      })
    }
  }

  const primaryByProvider: Record<Provider, number> = { agy: 0, claude: 0, codex: 0 }
  const primaryByEffort: Record<string, number> = {}
  let bareFallbackSlots = 0
  for (const entries of Object.values(cfg.routes)) {
    const first = parseRouteTarget(entries[0])
    primaryByProvider[first.provider]++
    const resolvedFirst = resolveModelEffort(cfg, first.provider, first.model, first.effort, health[first.provider]?.models)
    const effKey = resolvedFirst.effort || 'default'
    primaryByEffort[effKey] = (primaryByEffort[effKey] ?? 0) + 1
    for (const entry of entries) {
      const parsed = parseRouteTarget(entry)
      if (!parsed.model || !parsed.effort) bareFallbackSlots++
    }
  }

  return {
    activePreset,
    summary: {
      activePreset,
      routeCount: Object.keys(cfg.routes).length,
      primaryByProvider,
      primaryByEffort,
      bareFallbackSlots,
      presetNames: [...presetNames],
      presetCount: Object.keys(presets).length,
    },
    catalogs,
    unroutedModels,
    issues,
  }
}
