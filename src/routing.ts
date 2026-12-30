import {
  names,
  parseRouteTarget,
  type Config,
  type Control,
  type Run,
  type Task,
  type Provider,
  type Health,
  type ResolvedAssignment,
} from './model.ts'
import { lastAttempt } from './prompts.ts'

export const limited = (s: string) =>
  /\b429\b|rate[ _-]?limit|usage[ _-]?limit|\bquota\b|RESOURCE_EXHAUSTED|too many requests|out of credits|额度耗尽|限流/i.test(
    s,
  )
export function resetTime(reason: string, strikes: number, now = Date.now()) {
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
  return until > now ? Math.min(now + 86400000, until) : now + 900000 * 2 ** Math.min(2, strikes)
}
export function primary(r: Run) {
  const counts = new Map<Provider, number>()
  for (const t of r.tasks) {
    const a = lastAttempt(r, t)
    if (a) counts.set(a.provider, (counts.get(a.provider) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
}
export function routeGroup(kind: string): 'intake' | 'plan' | 'implement' {
  if (['large_context', 'research', 'frontend_ui', 'docs'].includes(kind)) return 'intake'
  if (['architecture', 'refactor', 'complex_debug'].includes(kind)) return 'plan'
  return 'implement'
}
type Candidate = { provider: Provider; model?: string; effort?: string; reason: string }

function resolveModelEffort(cfg: Config, provider: Provider, explicitModel?: string, explicitEffort?: string) {
  const def = cfg.providers[provider]
  const m = explicitModel?.trim() || ''
  const e = explicitEffort?.trim() || ''
  const model = m || def.model || ''
  // Avoid inheriting the default model's effort when explicitly switching to a different model.
  const effort = e || (m && m !== def.model ? '' : def.effort) || ''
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
  const routeKey = cfg.routes[kind] ? kind : group
  const routeEntries: Candidate[] = (cfg.routes[routeKey] ?? []).map((entry) => ({
    ...parseRouteTarget(entry),
    reason: 'route:' + routeKey,
  }))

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
      preferred.push({ provider: t.provider, model: t.model, effort: t.effort, reason: 'planner' })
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
    all[0] = {
      ...all[0],
      ...(so.model ? { model: so.model } : {}),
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

export function route(cfg: Config, health: Record<Provider, Health>, r: Run, t?: Task) {
  const choices = candidates(cfg, r, t)
  const usable = choices.filter((c) => cfg.providers[c.provider].enabled && health[c.provider].available)
  if (!usable.length) throw Error('No eligible provider. Check doctor, sign in or select another provider.')
  const now = Date.now()
  const hit = usable.find((c) => health[c.provider].cooldown_until <= now)
  const wake = Math.min(...usable.map((c) => health[c.provider].cooldown_until))
  if (!hit) return { ready: undefined, model: '', effort: '', reason: '', wake }
  const { model, effort } = resolveModelEffort(cfg, hit.provider, hit.model, hit.effort)
  return { ready: hit.provider, model, effort, reason: hit.reason, wake }
}

export function previewRoute(
  cfg: Config,
  health: Record<Provider, Health>,
  r: Run,
  t?: Task,
  stageOverride?: Control,
  projectedPrimary?: Provider,
): ResolvedAssignment {
  const choices = candidates(cfg, r, t, stageOverride, projectedPrimary)
  const now = Date.now()
  const enabled = choices.filter((c) => cfg.providers[c.provider].enabled)
  const available = enabled.filter((c) => health[c.provider]?.available)
  const chosen =
    available.find((c) => (health[c.provider]?.cooldown_until ?? 0) <= now) ??
    available[0] ??
    enabled[0] ??
    choices[0] ?? { provider: names[0], reason: 'default' }
  const h = health[chosen.provider]
  const cooling = !!h && h.cooldown_until > now
  const { model, effort } = resolveModelEffort(cfg, chosen.provider, chosen.model, chosen.effort)
  return {
    provider: chosen.provider,
    model,
    effort,
    reason: chosen.reason,
    available: !!h?.available && cfg.providers[chosen.provider].enabled,
    cooling,
    ...(cooling ? { cooldown_until: h.cooldown_until } : {}),
  }
}
