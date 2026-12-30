import { names, type Config, type Run, type Task, type Provider, type Health } from './model.ts'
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
export function route(cfg: Config, health: Record<Provider, Health>, r: Run, t?: Task) {
  const previous = lastAttempt(r, t)
  const kind = t?.kind ?? r.stage
  const group = ['large_context', 'research'].includes(kind)
    ? 'intake'
    : ['architecture', 'refactor', 'complex_debug'].includes(kind)
      ? 'plan'
      : 'implement'
  const preferred = [r.provider, t?.provider, ...(cfg.routes[kind] ?? cfg.routes[group])]
  const all = [...new Set(preferred.filter((p): p is Provider => !!p))]
  if (r.stage === 'review' && cfg.crossReview) {
    const main = primary(r)
    all.sort((a, b) => Number(a === main) - Number(b === main))
  }
  const forced = t?.next?.mode === 'resume' ? previous?.provider : (t?.next?.provider ?? r.repair?.provider)
  const choices = forced
    ? [forced]
    : t?.next?.mode === 'handoff'
      ? [...new Set([...all, ...names])].filter((p) => p !== previous?.provider)
      : all
  if (
    !forced &&
    previous &&
    ['failed', 'interrupted'].includes(previous.status) &&
    choices.includes(previous.provider) &&
    t?.next?.mode !== 'handoff'
  ) {
    choices.sort((a, b) => Number(b === previous.provider) - Number(a === previous.provider))
  }
  const usable = choices.filter((p) => cfg.providers[p].enabled && health[p].available)
  if (!usable.length) throw Error('No eligible provider. Check doctor, sign in or select another provider.')
  const ready = usable.find((p) => health[p].cooldown_until <= Date.now())
  return { ready, wake: Math.min(...usable.map((p) => health[p].cooldown_until)) }
}
