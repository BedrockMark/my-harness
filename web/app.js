import { folderIcon, folderName, workspaceControls } from './workspaces.js'
import { attachFileMentions, renderTextWithMentions } from './mentions.js'

const $ = (id) => document.getElementById(id)
const html = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )
const clock = (n) => new Date(n).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const duration = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const s = Math.floor(ms / 1000)
  if (s < 60) return s + 's'
  const m = Math.floor(s / 60)
  if (m < 60) return m + 'm ' + (s % 60) + 's'
  return Math.floor(m / 60) + 'h ' + (m % 60) + 'm'
}
const countdown = (until) => {
  const diff = until - Date.now()
  return diff <= 0 ? 'Ready' : duration(diff)
}
const dot = (s) => '<i class="' + html(s) + '"></i>'
const pill = (s, label = s) => '<span class="pill ' + html(s) + '">' + dot(s) + html(label) + '</span>'
const providerBadge = (p) =>
  '<span class="provider-badge ' + html(p || 'auto') + '">' + html(p || 'auto') + '</span>'
const defaultEfforts = ['low', 'medium', 'high', 'xhigh', 'max']
const restrictedEfforts = new Set(['ultra', 'persistent'])
const quotaFallbackTtlMs = 900_000
const routeGroupOrder = [
  { id: 'control', label: 'Control & Fast Path' },
  { id: 'architecture', label: 'Architecture & Deep Debugging' },
  { id: 'execution', label: 'Implementation & Verification' },
  { id: 'discovery', label: 'Discovery, Context & UI/Docs' },
]
const routeEntryRe = /^(agy|claude|codex)(?::([^@]+?))?(?:@([a-zA-Z0-9_-]+))?$/
function parseRouteEntry(entry) {
  const m = routeEntryRe.exec(String(entry ?? '').trim())
  if (!m) return { provider: String(entry ?? '').trim(), model: '', effort: '' }
  return { provider: m[1], model: (m[2] || '').trim(), effort: (m[3] || '').trim() }
}
function formatRouteEntry({ provider, model, effort }) {
  const m = String(model ?? '').trim()
  const e = String(effort ?? '').trim()
  return provider + (m ? ':' + m : '') + (e ? '@' + e : '')
}
function providerModels(p) {
  return Array.isArray(status?.health?.[p]?.models) ? status.health[p].models : []
}
function findModelOption(p, modelId) {
  const m = String(modelId ?? '').trim()
  if (!m) return null
  return (
    providerModels(p).find(
      (opt) => opt.id === m || (opt.effortModels && Object.values(opt.effortModels).includes(m)),
    ) ?? null
  )
}
function modelDisplayName(p, modelId) {
  const m = String(modelId ?? '').trim()
  if (!m) return ''
  const opt = findModelOption(p, m)
  return opt ? opt.label : m
}
function effortsForModel(p, modelId, allowRestricted = false) {
  const effective = String(modelId ?? '').trim()
  const filter = (list) => (allowRestricted ? list : list.filter((x) => !restrictedEfforts.has(x)))
  if (!effective) return defaultEfforts
  const opt = findModelOption(p, effective)
  if (opt) {
    if (Array.isArray(opt.efforts)) return filter(opt.efforts)
    return p === 'agy' ? [] : defaultEfforts
  }
  return defaultEfforts
}
function activeQuotaWindow(w, updated = 0, now = Date.now()) {
  if (!w || !Number.isFinite(w.remaining)) return null
  if (w.resetAt) return w.resetAt > now ? w : null
  return updated > 0 && now - updated < quotaFallbackTtlMs ? w : null
}
function effectiveCooldownUntil(h, now = Date.now()) {
  if (!h) return 0
  let until = h.cooldown_until || 0
  const updated = h.quota?.updated || 0
  for (const w of [activeQuotaWindow(h.quota?.fiveHour, updated, now), activeQuotaWindow(h.quota?.weekly, updated, now)]) {
    if (w && w.remaining <= 0) until = Math.max(until, w.resetAt || updated + quotaFallbackTtlMs)
  }
  return until
}
function isBurstLow(h, thresholdPct, now = Date.now()) {
  if (!thresholdPct || thresholdPct <= 0 || !h?.quota) return false
  const fh = activeQuotaWindow(h.quota.fiveHour, h.quota.updated, now)
  return !!fh && fh.remaining > 0 && fh.remaining <= thresholdPct
}
function resolveEffectiveModelEffort(cfgObj, p, explicitModel, explicitEffort) {
  const def = cfgObj?.providers?.[p] ?? { model: '', effort: '' }
  const m = String(explicitModel ?? '').trim()
  const e = String(explicitEffort ?? '').trim()
  const model = m || def.model || ''
  const opt = findModelOption(p, model)
  let effort = ''
  if (e) effort = e
  else if (!m || m === def.model) {
    if (def.effort && (!opt?.efforts?.length || opt.efforts.includes(def.effort))) effort = def.effort
    else effort = opt?.defaultEffort || ''
  } else {
    effort = opt?.defaultEffort || ''
  }
  return { model, effort }
}
function previewDraftRoute(cfgObj, routeKey, avoidProvider = '') {
  const entries = (cfgObj?.routes?.[routeKey] ?? []).map((s) => ({ ...parseRouteEntry(s), reason: 'route:' + routeKey }))
  if (!entries.length) return null
  const ordered = [...entries]
  if (avoidProvider && cfgObj?.crossReview) {
    ordered.sort((a, b) => Number(a.provider === avoidProvider) - Number(b.provider === avoidProvider))
    if (ordered[0]?.provider !== avoidProvider && ordered.some((c) => c.provider === avoidProvider)) {
      ordered[0] = { ...ordered[0], reason: 'cross_review' }
    }
  }
  const now = Date.now()
  const enabled = ordered.filter((c) => cfgObj?.providers?.[c.provider]?.enabled !== false)
  const available = enabled.filter((c) => status?.health?.[c.provider]?.available)
  const ready = available.filter((c) => effectiveCooldownUntil(status?.health?.[c.provider], now) <= now)
  let chosen = ready[0] ?? available[0] ?? enabled[0] ?? ordered[0]
  const threshold = Number(cfgObj?.burstGuardPct ?? 0)
  if (ready.length > 1 && threshold > 0 && isBurstLow(status?.health?.[ready[0].provider], threshold, now)) {
    const alt = ready.find((c) => !isBurstLow(status?.health?.[c.provider], threshold, now))
    if (alt) chosen = { ...alt, reason: 'burst_guard' }
  }
  const h = status?.health?.[chosen.provider]
  const cooldownUntil = effectiveCooldownUntil(h, now)
  const cooling = cooldownUntil > now
  const { model, effort } = resolveEffectiveModelEffort(cfgObj, chosen.provider, chosen.model, chosen.effort)
  return {
    provider: chosen.provider,
    model,
    effort,
    reason: chosen.reason,
    available: !!h?.available && cfgObj?.providers?.[chosen.provider]?.enabled !== false,
    cooling,
    cooldownUntil,
  }
}
function cloneRoutesObj(routesObj) {
  return Object.fromEntries(Object.entries(routesObj || {}).map(([k, arr]) => [k, [...arr]]))
}
function detectDraftPreset(cfgObj) {
  const presetsMap = configMeta.presets || status?.presets || {}
  for (const [name, p] of Object.entries(presetsMap)) {
    if (Number(cfgObj?.burstGuardPct) !== Number(p.burstGuardPct)) continue
    const pNames = Object.keys(p.providerDefaults || {})
    if (
      pNames.some(
        (v) =>
          cfgObj?.providers?.[v]?.model !== p.providerDefaults[v].model ||
          cfgObj?.providers?.[v]?.effort !== p.providerDefaults[v].effort,
      )
    )
      continue
    const aKeys = Object.keys(cfgObj?.routes || {})
    const bKeys = Object.keys(p.routes || {})
    if (aKeys.length !== bKeys.length) continue
    const match = bKeys.every((k) => {
      const a = cfgObj.routes[k]
      const b = p.routes[k]
      return Array.isArray(a) && a.length === b.length && a.every((item, i) => item === b[i])
    })
    if (match) return name
  }
  return 'custom'
}
function effectiveRunConfig(profileName) {
  if (!status?.routes) return null
  const base = {
    burstGuardPct: status.burstGuardPct ?? 10,
    crossReview: status.crossReview,
    providers: status.providers ?? {},
    routes: status.routes ?? {},
  }
  const p = profileName ? status?.presets?.[profileName] : null
  if (!p) return base
  return {
    ...base,
    burstGuardPct: p.burstGuardPct,
    routes: p.routes,
    providers: {
      agy: { ...(base.providers.agy ?? {}), ...p.providerDefaults.agy },
      claude: { ...(base.providers.claude ?? {}), ...p.providerDefaults.claude },
      codex: { ...(base.providers.codex ?? {}), ...p.providerDefaults.codex },
    },
  }
}
function modelOptionsHtml(p, currentModel, defaultLabel = 'CLI default') {
  const m = String(currentModel ?? '').trim()
  const catalog = providerModels(p)
  const opts = ['<option value="">' + html(defaultLabel) + '</option>']
  let matched = !m
  for (const item of catalog) {
    const selected = item.id === m
    if (selected) matched = true
    opts.push(
      '<option value="' +
        html(item.id) +
        '"' +
        (selected ? ' selected' : '') +
        '>' +
        html(item.label + (item.isDefault ? ' ★' : '')) +
        '</option>',
    )
  }
  if (m && !matched) {
    opts.push('<option value="' + html(m) + '" selected>' + html(m) + ' (custom)</option>')
  }
  opts.push('<option value="__custom__">Custom model ID…</option>')
  return opts.join('')
}
function effortOptionsHtml(p, modelId, currentEffort, defaultLabel = 'Default') {
  const e = String(currentEffort ?? '').trim()
  const list = effortsForModel(p, modelId)
  const opts = ['<option value="">' + html(defaultLabel) + '</option>']
  let matched = !e
  for (const lvl of list) {
    const selected = lvl === e
    if (selected) matched = true
    opts.push('<option value="' + html(lvl) + '"' + (selected ? ' selected' : '') + '>' + html(lvl) + '</option>')
  }
  if (e && !matched) {
    opts.push('<option value="' + html(e) + '" selected>' + html(e) + '</option>')
  }
  return { html: opts.join(''), disabled: !list.length && !e }
}
function modelBadges(provider, model, effort) {
  const label = modelDisplayName(provider, model)
  return (
    providerBadge(provider) +
    (label
      ? '<span class="model-pill" title="' + html(model) + '">' + html(label) + '</span>'
      : '') +
    (effort ? '<span class="effort-pill">' + html(effort) + '</span>' : '')
  )
}
function reasonLabel(reason) {
  if (!reason) return ''
  if (reason === 'user') return 'User override'
  if (reason === 'run') return 'Run preference'
  if (reason === 'planner') return 'Planner choice'
  if (reason === 'cross_review') return 'Cross-review'
  if (reason === 'burst_guard') return '5h burst guard'
  if (reason === 'resume') return 'Resumed'
  if (reason === 'handoff') return 'Handoff'
  if (reason.startsWith('route:')) return 'Route · ' + reason.slice(6)
  return reason
}
function formatResolvedSummary(provider, model, effort) {
  const m = modelDisplayName(provider, model)
  return [provider, m, effort ? '(' + effort + ')' : ''].filter(Boolean).join(' · ')
}
function resolveStageDefault(stage) {
  const entries = status?.routes?.[stage] ?? []
  const parsed = entries.length ? parseRouteEntry(entries[0]) : { provider: '', model: '', effort: '' }
  if (!parsed.provider) return null
  const def = status?.providers?.[parsed.provider] ?? { model: '', effort: '' }
  const model = parsed.model || def.model || ''
  const effort = parsed.effort || (parsed.model && parsed.model !== def.model ? '' : def.effort) || ''
  return { provider: parsed.provider, model, effort }
}
const button = (action, title, task = '', cls = '') =>
  '<button type="button" data-action="' +
  action +
  '" data-task="' +
  html(task) +
  '" class="' +
  cls +
  '">' +
  html(title) +
  '</button>'
const details = (title, body, cls = '') =>
  '<details' +
  (cls ? ' class="' + cls + '"' : '') +
  '><summary>' +
  html(title) +
  '</summary><pre>' +
  html(body) +
  '</pre></details>'

const gateTitles = {
  clarification: 'Clarification needed',
  approval: 'Approval required',
  escalation: 'Decision needed (Escalation)',
  merge_confirm: 'Merge confirmation',
}

let selected = '',
  view = 'create',
  run,
  tab = 'tasks',
  runs = [],
  status,
  initialized = false,
  refreshTimer,
  noticeTimer,
  stream,
  globalStream,
  latest = 0,
  logCount = 0,
  lastLogEntry = null,
  configSaved = null,
  configDraft = null,
  configMeta = {
    activePort: 0,
    restartRequired: false,
    canRestart: false,
    kinds: [],
    providers: ['agy', 'claude', 'codex'],
    presets: {},
    routeCatalog: [],
  },
  configDirty = false,
  lastPresetUsed = 'efficiency',
  gateMentions = null

const coreRoutes = ['intake', 'plan', 'implement', 'review']
const clone = (v) => JSON.parse(JSON.stringify(v))

const path = () => '/runs/' + selected

function notice(s, tone = '') {
  clearTimeout(noticeTimer)
  const el = $('notice')
  el.hidden = false
  el.className = tone
  el.textContent = s
  noticeTimer = setTimeout(() => (el.hidden = true), 5000)
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text)
    notice(label + ' copied', 'ok')
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.className = 'sr-copy'
    document.body.append(area)
    area.select()
    document.execCommand('copy')
    area.remove()
    notice(label + ' copied', 'ok')
  }
}

async function api(url, data) {
  const response = await fetch(
    '/api' + url,
    data === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'X-Dove': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        },
  )
  const result = await response.json()
  if (!response.ok) throw Error(result.error)
  return result
}

async function busy(el, fn) {
  if (el.disabled) return
  el.disabled = true
  try {
    await fn()
  } catch (e) {
    notice(e.message, 'err')
  } finally {
    el.disabled = false
  }
}

function updateStats() {
  const waiting = runs.filter((r) => r.status === 'waiting').length
  const running = runs.filter((r) => r.status === 'running').length
  const cooling = status
    ? Object.values(status.health).filter((h) => effectiveCooldownUntil(h) > Date.now()).length
    : 0
  const pills = []
  if (waiting)
    pills.push(
      '<button type="button" class="stat-pill warn" data-quick-filter="waiting">' +
        dot('waiting') +
        waiting +
        ' waiting</button>',
    )
  if (running)
    pills.push(
      '<button type="button" class="stat-pill run" data-quick-filter="running">' +
        dot('running') +
        running +
        ' running</button>',
    )
  if (cooling)
    pills.push(
      '<span class="stat-pill">' + dot('cooldown') + cooling + ' cooling</span>',
    )
  $('stats').innerHTML = pills.join('')
}

const collapsed = new Set()
try {
  for (const id of JSON.parse(localStorage.getItem('orca.collapsed') || '[]')) collapsed.add(id)
} catch {}
const filteredCollapsed = new Set()
const showAllRuns = new Set()
const recentLimit = 5
let lastQueueMarkup
function setCollapsed(id, hide, groups = collapsed) {
  if (hide === groups.has(id)) return
  if (hide) groups.add(id)
  else groups.delete(id)
  if (groups !== collapsed) return
  try {
    localStorage.setItem('orca.collapsed', JSON.stringify([...collapsed]))
  } catch {}
}
function renderPromptMentions(tokens) {
  const bar = $('prompt-mentions')
  if (!bar) return
  if (!tokens?.length) {
    bar.hidden = true
    bar.replaceChildren()
    return
  }
  bar.hidden = false
  bar.replaceChildren(
    ...tokens.map((token) => {
      const chip = document.createElement('span')
      chip.className = 'mention-chip'
      chip.title = token
      const text = document.createElement('span')
      text.textContent = token
      const rm = document.createElement('button')
      rm.type = 'button'
      rm.className = 'mention-chip-remove'
      rm.setAttribute('aria-label', 'Remove ' + token)
      rm.textContent = '×'
      rm.onclick = () => {
        promptMentions.removeMention(token)
        $('prompt').focus()
      }
      chip.append(text, rm)
      return chip
    }),
  )
}

const promptMentions = attachFileMentions($('prompt'), {
  api,
  getContext: () => ({
    workspace_id: $('workspace').value || undefined,
    workspace_path: $('primary-folder').value || undefined,
  }),
  onMentionsChange: renderPromptMentions,
})
$('prompt-at-btn').onclick = () => promptMentions.trigger()
$('primary-folder').addEventListener('change', () => promptMentions.refresh())

const workspace = workspaceControls({
  api,
  dialog,
  onChange(id) {
    setCollapsed(id, false)
    filteredCollapsed.delete(id)
    promptMentions.refresh()
    list()
  },
  onSave(w, items) {
    status.workspaces = items
    setCollapsed(w.id, false)
    $('filter').value = $('search').value = ''
    promptMentions.refresh()
    select()
    $('dialog').addEventListener('close', () => $('prompt').focus(), { once: true })
  },
})

function runRow(r) {
  const progress = r.taskCount ? ' · ' + r.doneCount + '/' + r.taskCount : ''
  const label = r.gate ? r.gate.replace('_', ' ') : r.status
  return `<button type="button" data-run="${html(r.id)}" class="${r.status === 'waiting' ? 'is-waiting' : ''}"
      aria-current="${r.id === selected}" title="${html(r.raw_prompt)}">
      <strong>${html(r.raw_prompt)}</strong>
      <span class="run-sub">${dot(r.status)}${html(label + ' · ' + r.stage + progress)}
        <time title="${html(new Date(r.updated).toLocaleString())}">${clock(r.updated)}</time>
      </span>
    </button>`
}

function list() {
  const filter = $('filter').value
  const q = $('search').value.trim().toLowerCase()
  const matches = (values) => values.some((s) => s?.toLowerCase().includes(q))
  const groups = new Map()
  for (const w of status?.workspaces ?? [])
    groups.set(w.id, { ...w, matches: matches([w.name, ...w.folders]), rows: [] })
  let count = 0
  for (const r of runs) {
    if (filter && r.status !== filter) continue
    const group = groups.get(r.workspace_id)
    if (!group || (!group.matches && !matches([r.raw_prompt, r.workspace_name, ...r.workspace_folders]))) continue
    group.rows.push(r)
    count++
  }
  $('count').textContent = count
  const active = selected ? runs.find((r) => r.id === selected)?.workspace_id : $('workspace').value
  const folded = q || filter ? filteredCollapsed : collapsed
  const markup = [...groups.values()]
    .filter((w) => w.rows.length || (!filter && w.matches))
    .sort((a, b) => (b.rows[0]?.created || 0) - (a.rows[0]?.created || 0))
    .map((w) => {
      const id = html(w.id)
      const expanded = !folded.has(w.id)
      const more = !q && !filter && w.rows.length > recentLimit
      const all = showAllRuns.has(w.id)
      const rows = more && !all ? w.rows.filter((r, i) => i < recentLimit || r.id === selected) : w.rows
      const older = more && (all || rows.length < w.rows.length)
        ? `<button type="button" class="link-btn older" data-older="${id}">${all ? 'Show less' : 'Show ' + (w.rows.length - rows.length) + ' more'}</button>`
        : ''
      return `<section class="workspace-group${w.id === active ? ' active' : ''}">
        <div class="workspace-header">
          <button type="button" data-toggle-workspace="${id}" aria-expanded="${expanded}"
            aria-controls="group-${id}" title="${html(w.folders.join('\n'))}">
            <svg class="icon chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>
            ${folderIcon}<span>${html(w.name)}</span><small>${w.rows.length}</small>
          </button>
          <button type="button" data-new-run="${id}" aria-label="New run in ${html(w.name)}" title="New run in ${html(w.name)}">＋</button>
        </div>
        <div id="group-${id}" class="group-runs"${expanded ? '' : ' hidden'}>
          ${rows.map(runRow).join('') || '<small>No runs yet</small>'}${older}
        </div>
      </section>`
    }).join('')
  updateStats()
  if (markup === lastQueueMarkup) return
  lastQueueMarkup = markup
  const queue = $('queue')
  const focus = queue.contains(document.activeElement) && document.activeElement.dataset
  queue.innerHTML = markup || '<p class="empty">No runs match this filter.</p>'
  if (focus) {
    const [key] = Object.keys(focus)
    const button = [...queue.querySelectorAll('button')].find((el) => el.dataset[key] === focus[key])
    button?.focus({ preventScroll: true })
  }
}

const resetIcon = `<svg class="icon quota-clock" viewBox="0 0 20 20" aria-hidden="true">
  <circle cx="10" cy="10" r="8"/><path d="M10 5.5V10l3 2"/>
</svg>`

function resetDuration(ms) {
  const hours = Math.floor(ms / 3600_000)
  return hours >= 24 ? Math.floor(hours / 24) + 'd ' + (hours % 24) + 'h' : duration(Math.max(1000, ms))
}

function cooldownText(until) {
  return `<span data-until="${until}">${resetDuration(until - Date.now())} left</span>`
}

function quotaBar(label, name, w, span, now, retry) {
  const pct = w ? Math.max(0, Math.min(100, Math.round(w.remaining))) : 0
  const tone = !w ? 'empty' : pct <= 15 ? 'low' : pct <= 40 ? 'mid' : 'ok'
  const value = w ? pct + '%' : '--'
  let tip = name + (w ? ' remaining: ' + value : ': unavailable')
  let timer = ''
  const until = w?.resetAt ?? (w?.remaining === 0 ? retry?.until : undefined)
  if (until > now) {
    const action = w.resetAt ? 'reset' : 'retry'
    const max = w.resetAt ? span : retry.span
    const time = resetDuration(until - now)
    tip += ' · ' + action + ' at ' + new Date(until).toLocaleString()
    timer = `${resetIcon}
      <progress class="quota-bar quota-reset" data-until="${until}" value="${Math.min(until - now, max)}" max="${max}"
        aria-label="Time until ${name} ${action}" aria-valuetext="${time}"></progress>
      <span class="quota-time">${time}</span>`
  }
  return `<div class="quota-item ${tone}" title="${html(tip)}">
    <span class="quota-label">${label}</span>
    <progress class="quota-bar ${tone}" value="${pct}" max="100" aria-label="${name} remaining"
      aria-valuetext="${w ? value : 'Unavailable'}"></progress>
    <span class="quota-val ${tone}">${value}</span>
    ${timer}
  </div>`
}

function quotaBars(h, now = Date.now()) {
  if (!h?.available) return ''
  const q = h.quota
  const fiveHour = activeQuotaWindow(q?.fiveHour, q?.updated, now)
  const weekly = activeQuotaWindow(q?.weekly, q?.updated, now)
  const limited = h.limited_since && h.cooldown_until > now
  if (!limited && !fiveHour && !weekly) return ''
  const retry = limited
    ? { until: h.cooldown_until, span: h.cooldown_until - h.limited_since }
    : { until: q.updated + quotaFallbackTtlMs, span: quotaFallbackTtlMs }
  if (limited && fiveHour?.remaining !== 0 && weekly?.remaining !== 0) {
    // An unspecified limit only tells us when we can retry, not which window ran out.
    return quotaBar('Quota', 'Quota', { remaining: 0 }, retry.span, now, retry)
  }
  return quotaBar('5h', '5h window', fiveHour, 5 * 3600_000, now, retry) +
    quotaBar('7d', 'Weekly window', weekly, 7 * 86400_000, now, retry)
}

function health() {
  if (!status) return
  const now = Date.now()
  $('online').textContent = status.ready ? 'Connected' : 'Starting'
  $('port-tag').textContent = status.port ? ':' + status.port : ''
  $('led').className = status.ready ? 'ready' : ''
  $('health').innerHTML = Object.entries(status.health)
    .map(([p, h]) => {
      const cfg = status.providers?.[p]
      const until = effectiveCooldownUntil(h, now)
      const cooling = until > now
      const bars = quotaBars(h, now)
      // Quota timers are shown below their bars. Keep other cooldowns in the header.
      const showCooldown = cooling && h.cooldown_until === until && !h.limited_since
      const detail = showCooldown ? cooldownText(until) : !bars ? html(h.available ? h.detail : 'Unavailable') : ''
      return (
        '<div class="provider">' +
        dot(!h.available ? 'offline' : cooling ? 'cooldown' : 'ready') +
        '<span class="provider-name">' +
        html(p) +
        '</span>' +
        (cfg?.model
          ? '<span class="provider-model" title="' +
            html(cfg.model) +
            '">' +
            html(modelDisplayName(p, cfg.model) + (cfg.effort ? ' · ' + cfg.effort : '')) +
            '</span>'
          : cfg?.effort
            ? '<span class="provider-model">' + html(cfg.effort) + '</span>'
            : '') +
        (cfg?.allowApiKey ? '<span class="provider-api" title="API key fallback enabled">API</span>' : '') +
        (detail ? '<small>' + detail + '</small>' : '') +
        (cooling ? button('clear', 'Clear', p) : '') +
        (bars ? '<div class="provider-quotas">' + bars + '</div>' : '') +
        (!h.available ? '<small class="reason">' + html(h.detail) + '</small>' : '') +
        '</div>'
      )
    })
    .join('')
  updateStats()
}

function taskWaves(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const memo = new Map()
  const layer = (id, seen = new Set()) => {
    if (memo.has(id)) return memo.get(id)
    if (seen.has(id)) return 0
    seen.add(id)
    const t = byId.get(id)
    const n = t?.depends?.length ? 1 + Math.max(...t.depends.map((d) => layer(d, new Set(seen)))) : 0
    memo.set(id, n)
    return n
  }
  const groups = []
  for (const t of tasks) {
    const idx = layer(t.id)
    ;(groups[idx] ??= []).push(t)
  }
  return groups.filter(Boolean)
}

function renderDiffText(raw) {
  if (!raw?.trim()) return '<div class="dl-empty">No recorded diff lines</div>'
  return raw
    .split('\n')
    .map((line) => {
      let cls = 'dl'
      if (/^(diff --git|index |--- |\+\+\+ )/.test(line)) cls += ' dl-head'
      else if (line.startsWith('@@')) cls += ' dl-hunk'
      else if (line.startsWith('+')) cls += ' dl-add'
      else if (line.startsWith('-')) cls += ' dl-del'
      return '<div class="' + cls + '">' + html(line || ' ') + '</div>'
    })
    .join('')
}

function renderCooldown(r) {
  const box = $('cooldown-banner')
  if (r.status !== 'cooldown') {
    box.hidden = true
    box.replaceChildren()
    return
  }
  const cooling = Object.entries(status?.health ?? {}).filter(([, h]) => effectiveCooldownUntil(h) > Date.now())
  box.hidden = false
  box.innerHTML =
    '<div><strong>All eligible providers are cooling down</strong><div>' +
    (r.wake ? 'Automatic resume in ' + html(countdown(r.wake)) + ' (at ' + clock(r.wake) + ')' : 'Waiting for reset') +
    '</div></div><div class="actions mt-0">' +
    cooling.map(([p]) => button('clear', 'Clear ' + p, p)).join('') +
    '</div>'
}

function renderHistory(r) {
  const parts = []
  if (r.spec || r.replies.length) {
    const s = r.spec
    const listItems = (arr) =>
      arr?.length
        ? '<ul class="spec-list">' +
          arr
            .map(
              (item) =>
                '<li>' +
                html(item.statement) +
                '<span class="source-tag">' +
                html(item.source) +
                '</span></li>',
            )
            .join('') +
          '</ul>'
        : ''
    parts.push(
      '<div class="history-card"><h3>Scope &amp; specification</h3>' +
        (s
          ? '<p><strong>Goal:</strong> ' +
            html(s.goal) +
            '</p>' +
            (s.acceptance?.length ? '<div class="mt-sm"><strong>Acceptance criteria</strong>' + listItems(s.acceptance) + '</div>' : '') +
            (s.nonGoals?.length ? '<div><strong>Non-goals</strong>' + listItems(s.nonGoals) + '</div>' : '') +
            (s.facts?.length ? '<div><strong>Verified facts</strong>' + listItems(s.facts) + '</div>' : '')
          : '') +
        (r.replies.length
          ? '<div><strong>User clarifications</strong><ul class="spec-list">' +
            r.replies.map((x) => '<li>' + html(x) + '</li>').join('') +
            '</ul></div>'
          : '') +
        details('Raw scope JSON', JSON.stringify({ spec: r.spec, answers: r.replies, decision: r.decision }, null, 2)) +
        '</div>',
    )
  }

  if (r.gates.length) {
    parts.push(
      '<div class="history-card"><h3>Gates (' +
        r.gates.length +
        ')</h3>' +
        r.gates
          .map(
            (g) =>
              '<div class="attempt-row"><div class="attempt-head">' +
              pill(g.resolved ? 'completed' : 'waiting', g.kind.replace('_', ' ')) +
              (g.task ? '<span class="task-id">' + html(g.task) + '</span>' : '') +
              '<small>' +
              clock(g.opened) +
              (g.resolved ? ' → ' + clock(g.resolved) : ' (pending)') +
              '</small></div><p class="gate-hist-msg">' +
              html(g.message) +
              '</p>' +
              (g.answer
                ? '<p class="gate-hist-ans"><strong>Answer:</strong> ' + html(g.answer) + '</p>'
                : '') +
              '</div>',
          )
          .join('') +
        '</div>',
    )
  }

  parts.push(
    '<div class="history-card"><h3>Attempts (' +
      r.attempts.length +
      ')</h3>' +
      (r.attempts
        .slice()
        .reverse()
        .map((a) => {
          const elapsed = a.end ? duration(a.end - a.start) : 'running…'
          return (
            '<div class="attempt-row"><div class="attempt-head">' +
            pill(a.status) +
            modelBadges(a.provider, a.model, a.effort) +
            '<span class="task-id">' +
            html(a.task ? a.stage + ' / ' + a.task : a.stage) +
            '</span>' +
            '<small>' +
            clock(a.start) +
            ' · ' +
            elapsed +
            '</small>' +
            (a.resume ? '<span class="pill mono" title="Resumed session">resume</span>' : '') +
            (a.session ? '<span class="pill mono" title="Session ID">' + html(a.session.slice(0, 12)) + '</span>' : '') +
            '</div>' +
            (a.error ? '<div class="attempt-err">' + html(a.error) + '</div>' : '') +
            (a.output ? details('Output', a.output) : '') +
            details('Raw attempt JSON', JSON.stringify(a, null, 2)) +
            '</div>'
          )
        })
        .join('') || '<p class="empty">No attempts recorded yet.</p>') +
      '</div>',
  )
  $('history').innerHTML = parts.join('')
}

function taskFolder(r, t) {
  return t.folder ? '@' + t.folder + ' ' + folderName(r.workspace_folders[t.folder - 1]) : ''
}
function shortHeads(heads) {
  if (typeof heads === 'string') return heads.slice(0, 7)
  return Object.entries(heads).map(([path, head]) => folderName(path) + ' ' + head.slice(0, 7)).join(', ')
}
function render(r) {
  const done = ['completed', 'aborted'].includes(r.status)
  const gate = r.status === 'waiting' && r.gates.at(-1)
  const hasTrees = r.tasks.some((t) => t.branch && !t.cleaned)
  const skippedPlan =
    !r.stages.some((x) => x.stage === 'plan') && r.stages.some((x) => x.stage === 'work' || x.stage === 'review')
  const stageOrder = ['intake', 'plan', 'work', 'review']
  const curIdx = stageOrder.indexOf(r.stage)
  const totalElapsed = duration((done ? r.updated : Date.now()) - r.created)

  $('heading').innerHTML =
    '<div class="detail-top"><div class="meta">' +
    pill(r.status) +
    '<span class="pill mono">' +
    html(r.permission) +
    '</span>' +
    (skippedPlan ? '<span class="pill">Fast path</span>' : '') +
    (r.merged ? '<span class="pill completed">Merged ' + html(shortHeads(r.merged)) + '</span>' : '') +
    '<small>' +
    clock(r.created) +
    ' · ' +
    totalElapsed +
    '</small></div><div class="detail-actions">' +
    button('clone', 'Reuse settings', '', 'ghost-btn') +
    (done ? '' : button('abort', 'Abort run', '', 'danger')) +
    '</div></div><h1>' +
    renderTextWithMentions(r.raw_prompt, html) +
    '</h1><div class="meta">' +
    '<strong>' + html(r.workspace_name) + '</strong>' +
    r.workspace_folders.map((dir, i) =>
      `<button type="button" class="copy-chip" data-copy="${html(dir)}" data-copy-label="Folder path"
        title="Copy ${i === 0 ? 'primary ' : ''}folder path">${r.workspace_folders.length > 1 ? '@' + (i + 1) + ' ' : ''}${html(dir)}</button>`
    ).join('') +
    '<button type="button" class="copy-chip" data-copy="' +
    html(r.id) +
    '" data-copy-label="Run ID" title="Copy run ID">' +
    html(r.id.slice(0, 8)) +
    '…</button></div><div class="stages">' +
    stageOrder
      .map((s, idx) => {
        const isCurrent = r.stage === s
        const isSkipped = s === 'plan' && skippedPlan
        const isPassed = !isCurrent && !isSkipped && (r.stages.some((x) => x.stage === s) || idx < curIdx)
        const cls = isCurrent
          ? 'stage-cell current is-' + r.status
          : isSkipped
            ? 'stage-cell skipped'
            : isPassed
              ? 'stage-cell passed'
              : 'stage-cell'
        const note = isSkipped ? 'Skipped' : isPassed || (isCurrent && r.status === 'completed') ? '✓' : isCurrent ? r.status : ''
        const lastStageAttempt = s !== 'work' ? r.attempts.findLast((a) => !a.task && a.stage === s) : null
        const stagePrev = s !== 'work' ? r.preview?.stages?.[s] : null
        const stageTitle = lastStageAttempt
          ? formatResolvedSummary(lastStageAttempt.provider, lastStageAttempt.model, lastStageAttempt.effort)
          : stagePrev
            ? formatResolvedSummary(stagePrev.provider, stagePrev.model, stagePrev.effort)
            : ''
        return (
          '<div class="' +
          cls +
          '"' +
          (stageTitle ? ' title="' + html(stageTitle) + '"' : '') +
          '><span>' +
          s[0].toUpperCase() +
          s.slice(1) +
          '</span>' +
          (note ? '<span class="stage-note">' + html(note) + '</span>' : '') +
          '</div>'
        )
      })
      .join('') +
    '</div>'

  renderCooldown(r)

  if ($('gate').dataset.id !== (gate?.id || '')) {
    gateMentions?.destroy()
    gateMentions = null
    $('gate').dataset.id = gate?.id || ''
    if (!gate) {
      $('gate').replaceChildren()
    } else {
      const isPlanGate = gate.kind === 'approval' && r.tasks.length > 0
      const isRoutinePlanConfirm =
        gate.kind === 'approval' && gate.message === 'Review planned tasks and model assignments before starting workers.'
      const title = isRoutinePlanConfirm
        ? 'Plan & model confirmation'
        : gateTitles[gate.kind] || gate.kind.replace('_', ' ')
      const isTextGate = gate.kind === 'clarification' || gate.kind === 'escalation'
      const providersList = Object.keys(status?.health ?? { agy: 1, claude: 1, codex: 1 })
      const renderAssignRow = ({ kind, id, badge, goal, taskKind, paths, resolved, currentProvider, currentModel, currentEffort }) => {
        const effProvider = currentProvider || resolved.provider
        const defCfg = status?.providers?.[effProvider] ?? { model: '', effort: '' }
        const defModelLabel =
          !currentProvider && resolved.model
            ? 'Auto (' + modelDisplayName(effProvider, resolved.model) + ')'
            : defCfg.model
              ? 'Default (' + modelDisplayName(effProvider, defCfg.model) + ')'
              : 'CLI default'
        const effModel = currentModel || (!currentProvider ? resolved.model : defCfg.model) || ''
        const defEffortLabel =
          !currentProvider && !currentModel && resolved.effort
            ? 'Auto (' + resolved.effort + ')'
            : !currentModel && defCfg.effort
              ? 'Default (' + defCfg.effort + ')'
              : 'Model default'
        const effOpts = effortOptionsHtml(effProvider, effModel, currentEffort, defEffortLabel)
        return (
          '<div class="plan-assign-row' +
          (kind === 'stage' ? ' is-review' : '') +
          '" data-assign-kind="' +
          html(kind) +
          '" data-assign-id="' +
          html(id) +
          '" data-resolved-provider="' +
          html(resolved.provider) +
          '" data-resolved-model="' +
          html(resolved.model) +
          '" data-resolved-effort="' +
          html(resolved.effort) +
          '"><div class="plan-assign-head"><span class="task-id">' +
          html(badge) +
          '</span><span class="plan-assign-goal">' +
          html(goal) +
          '</span>' +
          (taskKind ? '<span class="pill mono">' + html(taskKind) + '</span>' : '') +
          (resolved.reason ? '<span class="reason-pill">' + html(reasonLabel(resolved.reason)) + '</span>' : '') +
          '</div><div class="plan-assign-controls"><label>Provider<select data-assign-field="provider">' +
          '<option value="">Auto (' +
          html(resolved.provider) +
          ')</option>' +
          providersList
            .map(
              (p) =>
                '<option value="' +
                html(p) +
                '"' +
                (currentProvider === p ? ' selected' : '') +
                '>' +
                html(p) +
                '</option>',
            )
            .join('') +
          '</select></label><label>Model<select data-assign-field="model">' +
          modelOptionsHtml(effProvider, currentModel, defModelLabel) +
          '</select><input type="text" class="mono-input custom-model-input" data-assign-field="model-custom" spellcheck="false" placeholder="Custom model ID" hidden /></label>' +
          '<label>Effort<select data-assign-field="effort"' +
          (effOpts.disabled ? ' disabled' : '') +
          '>' +
          effOpts.html +
          '</select></label></div>' +
          (paths?.length
            ? '<div class="plan-assign-paths">' +
              paths.map((p) => '<span class="path-chip">' + html(p) + '</span>').join('') +
              '</div>'
            : '') +
          '</div>'
        )
      }

      let planEditorHtml = ''
      if (isPlanGate) {
        const taskRows = r.tasks
          .map((t) => {
            const resolved = r.preview?.tasks?.[t.id] ?? {
              provider: t.provider || 'codex',
              model: t.model || '',
              effort: t.effort || '',
              reason: '',
            }
            const userPinned = t.assignedBy === 'user'
            return renderAssignRow({
              kind: 'task',
              id: t.id,
              badge: t.id,
              goal: t.folder ? taskFolder(r, t) + ' · ' + t.goal : t.goal,
              taskKind: t.kind,
              paths: t.owned_paths,
              resolved,
              currentProvider: userPinned ? t.provider || '' : '',
              currentModel: userPinned ? t.model || '' : '',
              currentEffort: userPinned ? t.effort || '' : '',
            })
          })
          .join('')
        const revResolved = r.preview?.stages?.review ?? {
          provider: 'claude',
          model: '',
          effort: '',
          reason: 'cross_review',
        }
        const revOv = r.stageOverrides?.review
        const reviewRow = renderAssignRow({
          kind: 'stage',
          id: 'review',
          badge: 'Review',
          goal: 'Stage 4 verification & verdict',
          taskKind: '',
          paths: [],
          resolved: revResolved,
          currentProvider: revOv?.provider || '',
          currentModel: revOv?.model || '',
          currentEffort: revOv?.effort || '',
        })
        planEditorHtml = '<div id="plan-assignments" class="plan-assign-list">' + taskRows + reviewRow + '</div>'
      }

      $('gate').innerHTML =
        '<div class="gate-head"><span class="gate-title">' +
        html(title) +
        (gate.task ? ' · Task ' + html(gate.task) : '') +
        '</span><small>Opened ' +
        clock(gate.opened) +
        '</small></div><div class="gate-msg">' +
        html(gate.message) +
        '</div>' +
        planEditorHtml +
        (isTextGate
          ? '<form id="gate-form"><textarea id="gate-answer" name="note" rows="3" required placeholder="Type your response here… (Ctrl + Enter to submit)"></textarea><div class="actions">' +
            '<button type="submit" id="gate-send" class="primary">Submit response</button>' +
            button('reject', 'Reject & abort', '', 'danger') +
            '</div></form>'
          : '<div class="actions">' +
            (gate.kind === 'merge_confirm'
              ? button('preflight', 'Check conflicts') +
                button('merge', 'Merge into workspace', '', 'primary') +
                button('skip', 'Keep branches separate')
              : isPlanGate
                ? button('approve-plan', 'Approve & start workers', '', 'primary')
                : button('approve', 'Approve & continue', '', 'primary')) +
            button('reject', 'Reject & abort', '', 'danger') +
            '</div><div id="gate-preflight" class="gate-preflight"></div>')
      const gateAnswer = $('gate-answer')
      if (gateAnswer) {
        gateMentions = attachFileMentions(gateAnswer, {
          api,
          getContext: () => ({ run_id: selected }),
        })
      }
    }
  }

  const showReport = r.report && gate?.kind !== 'merge_confirm'
  $('report').hidden = !showReport
  if (showReport) {
    $('report').innerHTML =
      '<div class="report-head"><h3>Final review report' +
      (r.merged ? ' <span class="pill completed mono">' + html(shortHeads(r.merged)) + '</span>' : '') +
      '</h3><button type="button" class="ghost-btn" data-copy="' +
      html(r.report) +
      '" data-copy-label="Report">Copy</button></div><div class="report-body">' +
      html(r.report) +
      '</div>'
  }

  // Update stream status pill for finished runs
  const streamPill = $('stream-state')
  if (done) {
    streamPill.textContent = r.status === 'completed' ? 'Completed' : 'Aborted'
    streamPill.className = 'stream-pill idle'
  }

  // Update tab badges
  const doneTasks = r.tasks.filter((t) => t.status === 'done').length
  $('badge-tasks').textContent = r.tasks.length ? doneTasks + '/' + r.tasks.length : '0'
  $('badge-events').textContent = String(logCount)
  $('badge-changes').textContent = r.tasks.filter((t) => t.result?.status || t.result?.diff).length || ''
  $('badge-history').textContent = String(r.attempts.length)

  // Tasks tab with DAG waves
  const idle = !r.attempts.some((x) => x.status === 'running')
  const byId = new Map(r.tasks.map((t) => [t.id, t]))
  const waves = taskWaves(r.tasks)
  const renderTaskCard = (t) => {
    const taskAttempts = r.attempts.filter((a) => a.task === t.id)
    const a = taskAttempts.at(-1)
    const prev = r.preview?.tasks?.[t.id]
    const elapsed = a ? duration((a.end ?? Date.now()) - a.start) : ''
    const displayProvider = a?.provider || prev?.provider || t.provider || 'auto'
    const displayModel = a ? a.model || '' : prev?.model || t.model || ''
    const displayEffort = a ? a.effort || '' : prev?.effort || t.effort || ''
    const editable = !done && ['pending', 'cooldown'].includes(t.status)
    return (
      '<div class="task-card ' +
      html(t.status) +
      '"><div class="task-head"><div class="task-title"><span class="task-id">' +
      html(t.id) +
      '</span><h3>' +
      html(t.goal) +
      '</h3></div>' +
      pill(t.status) +
      '</div><div class="meta">' +
      modelBadges(displayProvider, displayModel, displayEffort) +
      '<span class="pill mono">' +
      html(t.kind) +
      '</span>' +
      (!a && prev?.reason ? '<span class="reason-pill">' + html(reasonLabel(prev.reason)) + '</span>' : '') +
      (taskAttempts.length ? '<small>' + taskAttempts.length + ' attempt' + (taskAttempts.length > 1 ? 's' : '') + (elapsed ? ' · ' + elapsed : '') + '</small>' : '') +
      (t.handoffs ? '<span class="pill cooldown">' + t.handoffs + ' handoff' + (t.handoffs > 1 ? 's' : '') + '</span>' : '') +
      (t.branch ? '<span class="pill mono" title="Worktree branch">' + html(t.branch) + '</span>' : '') +
      (t.cleaned ? '<span class="pill">cleaned</span>' : '') +
      '</div><div class="path-chips">' +
      (t.folder ? '<strong>' + html(taskFolder(r, t)) + '</strong>' : '') +
      (t.owned_paths.length
        ? t.owned_paths.map((p) => '<span class="path-chip">' + html(p) + '</span>').join('')
        : '<span class="path-chip">Read only</span>') +
      t.depends
        .map((d) => {
          const dep = byId.get(d)
          return '<span class="dep-chip">' + dot(dep?.status || 'pending') + 'after ' + html(d) + '</span>'
        })
        .join('') +
      '</div>' +
      (t.contract ? '<div class="contract-note">' + html(t.contract) + '</div>' : '') +
      (t.result ? details('Worker summary', t.result.summary) : '') +
      (editable || (a && !t.cleaned && !r.merged && idle)
        ? '<div class="actions">' +
          (editable ? button('assign-task', 'Change model', t.id) : '') +
          (a && !t.cleaned && !r.merged && idle && (a.session || a.resume)
            ? button('resume', 'Follow up (resume)', t.id)
            : '') +
          (a && !t.cleaned && !r.merged && idle ? button('handoff', 'Hand off to another provider', t.id) : '') +
          '</div>'
        : '') +
      '</div>'
    )
  }

  $('tasks').innerHTML = !r.tasks.length
    ? '<p class="empty">Tasks will appear here after intake and planning complete.</p>'
    : waves.length > 1
      ? waves
          .map(
            (group, i) =>
              '<div class="wave-group"><div class="wave-label">Wave ' +
              (i + 1) +
              (group.length > 1 ? ' · ' + group.length + ' parallel' : '') +
              '</div>' +
              group.map(renderTaskCard).join('') +
              '</div>',
          )
          .join('')
      : r.tasks.map(renderTaskCard).join('')

  renderHistory(r)

  $('changes').innerHTML =
    '<div class="changes-bar"><div class="actions mt-0">' +
    button('diff', 'Refresh diff') +
    (hasTrees && !r.merged
      ? button('preflight', 'Check conflicts') +
        (r.status === 'completed' ? button('merge', 'Merge branches', '', 'primary') : '')
      : '') +
    (done && hasTrees ? button('cleanup', 'Clean up worktrees') : '') +
    '</div>' +
    (r.merged ? '<span class="pill completed mono">Merged ' + html(shortHeads(r.merged)) + '</span>' : '') +
    '</div><div id="diff"></div>'
  showDiff(r.tasks.map((t) => ({ task: t.id, branch: t.branch, ...t.result })))
}

function showDiff(data) {
  const container = $('diff')
  if (!container) return
  container.innerHTML =
    data
      .map((x) => {
        const task = run?.tasks.find((t) => t.id === x.task)
        const files = String(x.status || '')
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
        return (
          '<section class="diff-card"><div class="diff-head"><div class="row"><span class="task-id">' +
          html(x.task) +
          '</span>' +
          (task?.folder ? '<strong>' + html(taskFolder(run, task)) + '</strong>' : '') +
          (x.branch ? '<span class="pill mono">' + html(x.branch) + '</span>' : '') +
          '</div><small>' +
          (files.length ? files.length + ' changed path' + (files.length > 1 ? 's' : '') : 'No file changes') +
          '</small></div>' +
          (files.length
            ? '<div class="diff-files">' +
              files.map((f) => '<span class="path-chip">' + html(f) + '</span>').join('') +
              '</div>'
            : '') +
          '<div class="diff-code">' +
          renderDiffText(x.diff) +
          '</div></section>'
        )
      })
      .join('') || '<p class="empty">No tasks to diff yet.</p>'
}

function appendEvent(event) {
  const d = event.data ?? {},
    log = $('log')
  const stick = $('autoscroll').checked && log.scrollHeight - log.scrollTop - log.clientHeight < 60
  logCount++
  $('badge-events').textContent = String(logCount)

  if (event.type === 'text') {
    const key = [d.attempt || '', d.task || d.stage || '', d.provider || ''].join(':')
    const chunk = String(d.value ?? '')
    if (lastLogEntry && lastLogEntry.key === key && lastLogEntry.len < 24000) {
      lastLogEntry.bodyEl.textContent += chunk
      lastLogEntry.len += chunk.length
    } else {
      const box = document.createElement('div')
      box.className = 'log-item log-text'
      const head = document.createElement('div')
      head.className = 'log-head'
      head.textContent = [
        clock(event.time),
        d.task || d.stage,
        d.provider,
        d.model ? modelDisplayName(d.provider, d.model) : '',
        d.effort || '',
      ]
        .filter(Boolean)
        .join(' · ')
      const body = document.createElement('div')
      body.className = 'log-body'
      body.textContent = chunk
      box.append(head, body)
      log.append(box)
      lastLogEntry = { key, el: box, bodyEl: body, len: chunk.length }
    }
  } else if (event.type === 'tool') {
    lastLogEntry = null
    let label = 'tool'
    let pretty = String(d.value ?? '')
    try {
      const parsed = JSON.parse(pretty)
      label = parsed.name || parsed.step_type || parsed.type || 'tool'
      if (parsed.command) label += ': ' + String(parsed.command).slice(0, 60)
      else if (parsed.input?.file_path) label += ': ' + parsed.input.file_path
      else if (parsed.input?.command) label += ': ' + String(parsed.input.command).slice(0, 60)
      pretty = JSON.stringify(parsed, null, 2)
    } catch {}
    const box = document.createElement('details')
    box.className = 'log-item log-tool'
    const sum = document.createElement('summary')
    sum.textContent = [clock(event.time), d.task || d.stage, d.provider, label].filter(Boolean).join(' · ')
    const pre = document.createElement('pre')
    pre.textContent = pretty
    box.append(sum, pre)
    log.append(box)
  } else {
    lastLogEntry = null
    const row = document.createElement('div')
    const isErr = ['failed', 'aborted', 'interrupted'].includes(event.type)
    const isWarn = ['gate', 'cooldown'].includes(event.type)
    row.className = 'log-item log-lifecycle' + (isErr ? ' is-err' : isWarn ? ' is-warn' : '')
    const tag = document.createElement('span')
    tag.className = 'log-tag'
    tag.textContent = event.type
    const meta = document.createElement('span')
    meta.className = 'log-meta'
    meta.textContent = [
      clock(event.time),
      d.task || d.stage,
      d.provider,
      d.model ? modelDisplayName(d.provider, d.model) : '',
      d.effort || '',
    ]
      .filter(Boolean)
      .join(' · ')
    const msg = document.createElement('span')
    msg.textContent = String(d.error || d.message || d.value || (d.wake ? 'wake at ' + clock(d.wake) : '') || '')
    row.append(tag, meta, msg)
    log.append(row)
  }

  while (log.childElementCount > 400) log.firstChild.remove()
  if (stick) log.scrollTop = log.scrollHeight
}

async function load() {
  const id = selected,
    version = ++latest
  const [s, queue, r] = await Promise.all([api('/status'), api('/runs'), id ? api('/runs/' + id) : null])
  if (id !== selected || version !== latest) return
  status = s
  health()
  syncCreateControls()
  workspace.sync(s.workspaces, s.workspace)
  runs = queue
  list()
  if (view === 'config' && configDraft) {
    configMeta.activePort = s.port ?? configMeta.activePort
    configMeta.restartRequired = !!s.restartRequired
    configMeta.canRestart = !!s.canRestart
    updateConfigProviderStatuses()
    renderConfigBanner()
  }
  if (r && (!run || run.updated !== r.updated || run.status !== r.status)) {
    const opened = [...document.querySelectorAll('details[open] summary')].map((el) => el.textContent)
    run = r
    render(r)
    for (const el of document.querySelectorAll('details summary')) {
      if (opened.includes(el.textContent)) el.parentElement.open = true
    }
  }
}

function refresh() {
  if (!refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      load().catch((e) => notice(e.message, 'err'))
    }, 180)
}

function showTab(name) {
  tab = name
  for (const el of document.querySelectorAll('[data-tab]')) {
    const active = el.dataset.tab === name
    el.setAttribute('aria-selected', active)
    $(el.dataset.tab).hidden = !active
  }
  if (name === 'events' && $('autoscroll').checked) $('log').scrollTop = $('log').scrollHeight
  if (name === 'changes' && run) act('diff').catch((e) => notice(e.message, 'err'))
}

function select(id = '') {
  promptMentions?.close()
  gateMentions?.close()
  const target = runs.find((r) => r.id === id)
  if (target) {
    workspace.select(target.workspace_id, target.workspace_path)
    setCollapsed(target.workspace_id, false)
  }
  view = id ? 'detail' : 'create'
  selected = id
  run = null
  logCount = 0
  lastLogEntry = null
  $('create').hidden = !!id
  $('detail').hidden = !id
  $('config-view').hidden = true
  $('config-btn').classList.remove('active')
  $('config-btn').removeAttribute('aria-current')
  document.body.classList.remove('queue')
  document.querySelector('main').scrollTop = 0
  list()
  stream?.close()
  stream = null
  $('log').replaceChildren()
  $('badge-events').textContent = '0'
  if (!id) return $('prompt').focus()
  for (const key of ['heading', 'gate', 'tasks', 'history', 'changes']) $(key).replaceChildren()
  $('report').hidden = true
  $('cooldown-banner').hidden = true
  $('gate').dataset.id = ''
  showTab('tasks')
  load().catch((e) => notice(e.message, 'err'))
  const pillEl = $('stream-state')
  pillEl.textContent = 'Live'
  pillEl.className = 'stream-pill'
  stream = new EventSource('/api/events?run=' + id)
  stream.onopen = () => {
    if (!run || !['completed', 'aborted'].includes(run.status)) {
      pillEl.textContent = 'Live'
      pillEl.className = 'stream-pill'
    }
  }
  stream.onerror = () => {
    pillEl.textContent = 'Reconnecting…'
    pillEl.className = 'stream-pill idle'
  }
  stream.onmessage = (e) => {
    const event = JSON.parse(e.data)
    if (selected !== id) return
    appendEvent(event)
    if (!['text', 'tool'].includes(event.type)) refresh()
  }
}

function dialog(title, fields, confirm, fn, hideConfirm = false) {
  $('title').textContent = title
  $('fields').innerHTML = fields
  $('problem').textContent = ''
  $('confirm').textContent = confirm
  $('confirm').hidden = hideConfirm
  $('cancel').textContent = hideConfirm ? 'Close' : 'Cancel'
  $('action').onsubmit = async (e) => {
    e.preventDefault()
    if (hideConfirm) return $('dialog').close()
    await busy($('confirm'), async () => {
      try {
        await fn(Object.fromEntries(new FormData($('action'))))
        $('dialog').close()
        refresh()
      } catch (e) {
        $('problem').textContent = e.message
      }
    })
  }
  $('dialog').showModal()
}

function wireModelEffortControls(container, getProvider, defaultLabels = {}) {
  const modelSel = container.querySelector('[data-me-model]')
  const customInp = container.querySelector('[data-me-custom]')
  const effortSel = container.querySelector('[data-me-effort]')
  if (!modelSel || !effortSel) return () => {}

  const syncEffort = (keepEffort = true) => {
    const p = getProvider()
    if (!p) {
      effortSel.innerHTML = '<option value="">' + html(defaultLabels.effort?.('') || 'Default') + '</option>'
      effortSel.disabled = true
      return
    }
    const rawModel = modelSel.value === '__custom__' ? customInp?.value.trim() || '' : modelSel.value
    const defCfg = status?.providers?.[p] ?? { model: '', effort: '' }
    const effModel = rawModel || defCfg.model || ''
    const curEffort = keepEffort ? effortSel.value : ''
    const label = defaultLabels.effort ? defaultLabels.effort(p, rawModel) : 'Default'
    const res = effortOptionsHtml(p, effModel, curEffort, label)
    effortSel.innerHTML = res.html
    effortSel.disabled = res.disabled
  }

  const syncProvider = (initModel = '', initEffort = '') => {
    const p = getProvider()
    if (!p) {
      modelSel.innerHTML = '<option value="">' + html(defaultLabels.model?.('') || 'Default') + '</option>'
      modelSel.disabled = true
      if (customInp) {
        customInp.hidden = true
        customInp.value = ''
      }
      syncEffort(false)
      return
    }
    modelSel.disabled = false
    const label = defaultLabels.model ? defaultLabels.model(p) : 'CLI default'
    modelSel.innerHTML = modelOptionsHtml(p, initModel, label)
    if (customInp) {
      customInp.hidden = true
      customInp.value = ''
    }
    const defCfg = status?.providers?.[p] ?? { model: '', effort: '' }
    const effModel = initModel || defCfg.model || ''
    const effLabel = defaultLabels.effort ? defaultLabels.effort(p, initModel) : 'Default'
    const res = effortOptionsHtml(p, effModel, initEffort, effLabel)
    effortSel.innerHTML = res.html
    effortSel.disabled = res.disabled
  }

  modelSel.addEventListener('change', () => {
    const isCustom = modelSel.value === '__custom__'
    if (customInp) {
      customInp.hidden = !isCustom
      if (isCustom) customInp.focus()
      else customInp.value = ''
    }
    syncEffort(true)
  })
  if (customInp) {
    customInp.addEventListener('input', () => syncEffort(true))
  }
  return { syncProvider, syncEffort }
}

function readModelValue(modelSel, customInp) {
  if (!modelSel) return ''
  return modelSel.value === '__custom__' ? customInp?.value.trim() || '' : modelSel.value.trim()
}

function syncRunModelControls(initModel, initEffort) {
  const p = $('provider-select').value
  const row = $('run-model-row')
  if (!p) {
    row.hidden = true
    $('run-model').innerHTML = ''
    $('run-model-custom').hidden = true
    $('run-model-custom').value = ''
    $('run-effort').innerHTML = ''
    updateFlowHints()
    return
  }
  row.hidden = false
  const defCfg = status?.providers?.[p] ?? { model: '', effort: '' }
  const wasCustom = initModel === undefined && $('run-model').value === '__custom__'
  const typedCustom = wasCustom ? $('run-model-custom').value : ''
  const curModel = initModel !== undefined ? initModel : readModelValue($('run-model'), $('run-model-custom'))
  const curEffort = initEffort !== undefined ? initEffort : $('run-effort').value
  const defModelLabel = defCfg.model ? 'Default (' + modelDisplayName(p, defCfg.model) + ')' : 'CLI default'
  $('run-model').innerHTML = modelOptionsHtml(p, wasCustom ? '' : curModel, defModelLabel)
  if (wasCustom) {
    $('run-model').value = '__custom__'
    $('run-model-custom').hidden = false
    $('run-model-custom').value = typedCustom
  } else {
    $('run-model-custom').hidden = true
    $('run-model-custom').value = ''
  }
  const effModel = curModel || defCfg.model || ''
  const defEffLabel = !curModel && defCfg.effort ? 'Default (' + defCfg.effort + ')' : 'Model default'
  const effRes = effortOptionsHtml(p, effModel, curEffort, defEffLabel)
  $('run-effort').innerHTML = effRes.html
  $('run-effort').disabled = effRes.disabled
  updateFlowHints()
}

function syncCreateControls() {
  if (!status) return
  const perm = $('permission')
  const fullOpt = [...perm.options].find((o) => o.value === 'full_auto')
  if (status.allowFullAuto && !fullOpt) perm.add(new Option('Full auto', 'full_auto'))
  if (!status.allowFullAuto && fullOpt) {
    if (perm.value === 'full_auto') perm.value = status.permission || 'workspace_write'
    fullOpt.remove()
  }
  if ($('provider-select').value) syncRunModelControls()
  else updateFlowHints()
}

function updateConfigDirtyState() {
  configDirty = !!(configSaved && configDraft && JSON.stringify(configDraft) !== JSON.stringify(configSaved))
  $('config-dirty-badge').hidden = !configDirty
  for (const id of ['cfg-reset', 'cfg-reset-bottom', 'cfg-save', 'cfg-save-bottom']) {
    $(id).disabled = !configDirty
  }
  $('cfg-footer-state').textContent = configDirty
    ? 'Unsaved changes · Ctrl + S to save'
    : 'All changes saved · Ctrl + S to save'
}

function syncConfigPermissionField() {
  if (!configDraft) return
  const sel = $('cfg-permission')
  const fullOpt = [...sel.options].find((o) => o.value === 'full_auto')
  if (fullOpt) fullOpt.disabled = !configDraft.allowFullAuto
  if (!configDraft.allowFullAuto && configDraft.permission === 'full_auto') {
    configDraft.permission = 'workspace_write'
  }
  sel.value = configDraft.permission
  $('cfg-permission-hint').textContent = configDraft.allowFullAuto
    ? 'Full auto is unlocked'
    : 'Enable "Allow full auto" below to select Full auto'
}

function updateConfigFieldHints() {
  if (!configDraft) return
  const active = configMeta.activePort
  $('cfg-port-hint').textContent =
    active && configDraft.port !== active
      ? 'Currently listening on :' + active + ' — daemon restart required to switch to :' + configDraft.port
      : active
        ? 'Currently listening on 127.0.0.1:' + active
        : 'Port change requires daemon restart'
  $('cfg-controlTimeoutMs-hint').textContent = Number.isFinite(configDraft.controlTimeoutMs)
    ? '≈ ' + (duration(configDraft.controlTimeoutMs) || configDraft.controlTimeoutMs + 'ms')
    : ''
  $('cfg-workerTimeoutMs-hint').textContent = Number.isFinite(configDraft.workerTimeoutMs)
    ? '≈ ' + (duration(configDraft.workerTimeoutMs) || configDraft.workerTimeoutMs + 'ms')
    : ''
}

function renderConfigBanner() {
  const box = $('config-banner')
  if (!configMeta.restartRequired || !configSaved) {
    box.hidden = true
    box.replaceChildren()
    return
  }
  box.hidden = false
  box.innerHTML =
    '<div><strong>Daemon restart required for new port</strong><div>Saved port <code>' +
    html(configSaved.port) +
    '</code> differs from the active listener on <code>127.0.0.1:' +
    html(configMeta.activePort) +
    '</code>.</div></div>' +
    (configMeta.canRestart
      ? '<button type="button" id="cfg-restart-btn" class="primary">Restart daemon</button>'
      : '')
}

function providerConfigStatusHtml(p, enabled) {
  const h = status?.health?.[p]
  if (!enabled) return dot('offline') + '<span>Disabled</span>'
  if (!h?.available) return dot('offline') + '<span>' + html(h ? h.detail || 'Unavailable' : 'Unknown') + '</span>'
  const until = effectiveCooldownUntil(h)
  if (until > Date.now()) return dot('cooldown') + '<span>Cooldown (' + cooldownText(until) + ')</span>'
  return dot('ready') + '<span>' + html(h.detail || 'Ready') + '</span>'
}

function updateConfigProviderStatuses() {
  if (!configDraft) return
  for (const card of $('cfg-providers').querySelectorAll('[data-cfg-provider]')) {
    const p = card.dataset.cfgProvider
    const enabled = !!configDraft.providers?.[p]?.enabled
    card.classList.toggle('is-disabled', !enabled)
    const statusEl = card.querySelector('[data-cfg-pstatus]')
    if (statusEl) statusEl.innerHTML = providerConfigStatusHtml(p, enabled)
    card.querySelector('.provider-cfg-quotas').innerHTML = quotaBars(status?.health?.[p])
  }
}

function renderConfigProviders() {
  if (!configDraft) return
  const list = configMeta.providers?.length ? configMeta.providers : Object.keys(configDraft.providers)
  $('cfg-providers').innerHTML = list
    .map((p) => {
      const cfg = configDraft.providers[p]
      const catalog = providerModels(p)
      const effOpts = effortOptionsHtml(p, cfg.model, cfg.effort, 'CLI default')
      return (
        '<div class="provider-cfg-card' +
        (cfg.enabled ? '' : ' is-disabled') +
        '" data-cfg-provider="' +
        html(p) +
        '"><div class="provider-cfg-top"><label class="inline-check"><input type="checkbox" data-cfg-pfield="enabled"' +
        (cfg.enabled ? ' checked' : '') +
        ' />' +
        providerBadge(p) +
        '<span class="provider-cfg-catalog">' +
        (catalog.length ? catalog.length + ' CLI models' : 'Click Refresh CLI models') +
        '</span></label><span class="provider-cfg-status" data-cfg-pstatus="' +
        html(p) +
        '">' +
        providerConfigStatusHtml(p, cfg.enabled) +
        '</span></div>' +
        '<div class="provider-cfg-quotas">' + quotaBars(status?.health?.[p]) + '</div>' +
        '<div class="provider-cfg-fields"><label>CLI command<input type="text" class="mono-input" spellcheck="false" required data-cfg-pfield="command" value="' +
        html(cfg.command) +
        '" /></label><label>Default model<select data-cfg-pmodel="1">' +
        modelOptionsHtml(p, cfg.model, 'CLI default') +
        '</select><input type="text" class="mono-input custom-model-input" spellcheck="false" placeholder="Custom model ID" data-cfg-pmodel-custom="1" hidden /></label><label>Reasoning effort<select data-cfg-peffort="1"' +
        (effOpts.disabled ? ' disabled' : '') +
        '>' +
        effOpts.html +
        '</select></label><label class="inline-check provider-api-check"><input type="checkbox" data-cfg-pfield="allowApiKey"' +
        (cfg.allowApiKey ? ' checked' : '') +
        ' /><span>Allow API key fallback</span></label></div></div>'
      )
    })
    .join('')
}

function renderConfigPresets() {
  const active = detectDraftPreset(configDraft)
  if (active !== 'custom') lastPresetUsed = active
  const badge = $('cfg-preset-badge')
  if (badge) {
    badge.textContent = active === 'custom' ? 'Custom' : configMeta.presets?.[active]?.label || active
    badge.className = 'pill ' + (active === 'custom' ? 'waiting' : 'ready')
  }
  const presetsObj = configMeta.presets || status?.presets || {}
  const order = ['efficiency', 'max_power', 'burst_saver'].filter((k) => presetsObj[k])
  $('cfg-presets').innerHTML = order
    .map((id) => {
      const p = presetsObj[id]
      const isActive = active === id
      return (
        '<button type="button" class="preset-card' +
        (isActive ? ' is-active' : '') +
        '" data-preset-apply="' +
        html(id) +
        '"><div class="preset-card-head"><strong>' +
        html(p.label) +
        '</strong><span class="preset-card-meta">' +
        (p.burstGuardPct > 0 ? 'Guard ≤' + p.burstGuardPct + '%' : 'Guard off') +
        '</span></div><small>' +
        html(p.summary) +
        '</small></button>'
      )
    })
    .join('')
}

function renderConfigRoutes() {
  if (!configDraft) return
  renderConfigPresets()
  const allProviders = configMeta.providers?.length ? configMeta.providers : ['agy', 'claude', 'codex']
  const catalog = configMeta.routeCatalog?.length ? configMeta.routeCatalog : status?.routeCatalog || []
  const metaByKey = new Map(catalog.map((m) => [m.key, m]))
  const presetsObj = configMeta.presets || status?.presets || {}
  const activePreset = detectDraftPreset(configDraft)
  const basePreset = presetsObj[activePreset !== 'custom' ? activePreset : lastPresetUsed] ?? presetsObj.efficiency
  const implLive = configDraft.routes.implement ? previewDraftRoute(configDraft, 'implement') : null

  const renderRow = (key) => {
    const list = configDraft.routes[key] || []
    const parsedList = list.map(parseRouteEntry)
    const isCore = coreRoutes.includes(key)
    const meta = metaByKey.get(key)
    const usedProviders = new Set(parsedList.map((x) => x.provider))
    const missing = allProviders.filter((p) => !usedProviders.has(p))
    const live = previewDraftRoute(configDraft, key, key === 'review' ? implLive?.provider || '' : '')
    const baseChain = basePreset?.routes?.[key]
    const differsFromPreset = Array.isArray(baseChain) && (baseChain.length !== list.length || baseChain.some((x, i) => x !== list[i]))
    const shifted = live && (live.reason === 'burst_guard' || live.reason === 'cross_review' || live.cooling || live.provider !== parsedList[0]?.provider)
    const liveLabel = live
      ? (!live.available ? 'Offline: ' : live.cooling ? 'Cooling: ' : live.reason === 'burst_guard' ? '5h guard → ' : live.reason === 'cross_review' ? 'Cross → ' : 'Active → ') +
        formatResolvedSummary(live.provider, live.model, live.effort)
      : 'No route'
    const rankLabels = ['1st', '2nd', '3rd']

    return (
      '<div class="route-matrix-row" data-route-key="' +
      html(key) +
      '"><div class="route-row-top"><div class="route-row-title"><code>' +
      html(key) +
      '</code>' +
      (meta?.hint ? '<span class="route-row-hint">' + html(meta.hint) + '</span>' : '') +
      '</div><div class="route-row-actions">' +
      '<span class="route-live-pill' +
      (!live?.available ? ' is-offline' : shifted ? ' is-shifted' : '') +
      '" title="' +
      html(live ? reasonLabel(live.reason) : '') +
      '">' +
      html(liveLabel) +
      '</span>' +
      (differsFromPreset ? '<button type="button" class="ghost-btn route-row-reset" data-route-reset="1" title="Reset this route to preset">↺ Reset</button>' : '') +
      (!isCore ? '<button type="button" class="ghost-btn route-del-btn route-row-reset" data-route-delete="1">Remove</button>' : '') +
      '</div></div><div class="route-slots">' +
      parsedList
        .map((item, idx) => {
          const p = item.provider
          const def = configDraft.providers[p] ?? { model: '', effort: '' }
          const effModel = item.model || def.model || ''
          const defModelLabel = def.model ? 'Default (' + modelDisplayName(p, def.model) + ')' : 'CLI default'
          const defEffLabel = (!item.model || item.model === def.model) && def.effort ? 'Default (' + def.effort + ')' : 'Model default'
          const effRes = effortOptionsHtml(p, effModel, item.effort, defEffLabel)
          const effTier = item.effort || ((!item.model || item.model === def.model) ? def.effort : '')
          const isActiveSlot = live && live.provider === p && live.available && !live.cooling
          return (
            '<div class="route-slot ' +
            html(p) +
            (isActiveSlot ? ' is-active-slot' : '') +
            '" data-slot-idx="' +
            idx +
            '"><div class="route-slot-head"><div class="route-slot-left"><span class="route-rank">' +
            (rankLabels[idx] || idx + 1) +
            '</span>' +
            providerBadge(p) +
            '</div><div class="route-slot-btns">' +
            '<button type="button" class="route-icon-btn" data-route-move="-1" data-route-idx="' +
            idx +
            '" title="Move earlier"' +
            (idx === 0 ? ' disabled' : '') +
            '>←</button>' +
            '<button type="button" class="route-icon-btn" data-route-move="1" data-route-idx="' +
            idx +
            '" title="Move later"' +
            (idx === parsedList.length - 1 ? ' disabled' : '') +
            '>→</button>' +
            '<button type="button" class="route-icon-btn route-rm-btn" data-route-remove="' +
            idx +
            '" title="Remove from route"' +
            (parsedList.length <= 1 ? ' disabled' : '') +
            '>×</button></div></div>' +
            '<div class="route-slot-controls">' +
            '<div><select aria-label="Model for ' +
            html(key + ' ' + p) +
            '" data-slot-model="' +
            idx +
            '">' +
            modelOptionsHtml(p, item.model, defModelLabel) +
            '</select><input type="text" class="mono-input custom-model-input" spellcheck="false" placeholder="Custom model ID" data-slot-model-custom="' +
            idx +
            '" hidden /></div>' +
            '<select aria-label="Effort for ' +
            html(key + ' ' + p) +
            '" data-slot-effort="' +
            idx +
            '" data-effort-tier="' +
            html(effTier) +
            '"' +
            (effRes.disabled ? ' disabled' : '') +
            '>' +
            effRes.html +
            '</select></div></div>'
          )
        })
        .join('') +
      '</div>' +
      (missing.length
        ? '<div class="route-slot-add-row">' +
          missing
            .map(
              (p) =>
                '<button type="button" class="route-add-chip" data-route-add="' +
                html(p) +
                '">+ ' +
                html(p) +
                '</button>',
            )
            .join('') +
          '</div>'
        : '') +
      '</div>'
    )
  }

  const placed = new Set()
  const sections = []
  for (const grp of routeGroupOrder) {
    const keys = catalog.filter((m) => m.group === grp.id && configDraft.routes[m.key]).map((m) => m.key)
    if (!keys.length) continue
    keys.forEach((k) => placed.add(k))
    sections.push(
      '<div class="route-group"><div class="route-group-head">' +
        html(grp.label) +
        '</div>' +
        keys.map(renderRow).join('') +
        '</div>',
    )
  }
  const extras = Object.keys(configDraft.routes)
    .filter((k) => !placed.has(k))
    .sort()
  if (extras.length) {
    sections.push(
      '<div class="route-group"><div class="route-group-head">Custom routes</div>' +
        extras.map(renderRow).join('') +
        '</div>',
    )
  }
  $('cfg-routes').innerHTML = sections.join('')

  const allPossibleKeys = ['fast', ...(configMeta.kinds || [])]
  const availableKinds = [...new Set(allPossibleKeys)].filter((k) => !configDraft.routes[k])
  const wrap = $('cfg-route-add-wrap')
  const selectEl = $('cfg-route-kind')
  if (wrap) wrap.hidden = !availableKinds.length
  selectEl.innerHTML = availableKinds.length
    ? availableKinds.map((k) => '<option value="' + html(k) + '">' + html(k) + '</option>').join('')
    : ''
  selectEl.disabled = !availableKinds.length
  $('cfg-route-add-btn').disabled = !availableKinds.length
}

function renderConfigView() {
  if (!configDraft) return
  for (const key of ['port', 'maxWorkers', 'maxFailures', 'maxHandoffs', 'maxRevisions', 'controlTimeoutMs', 'workerTimeoutMs', 'burstGuardPct']) {
    const el = $('cfg-' + key)
    if (el) el.value = String(configDraft[key] ?? (key === 'burstGuardPct' ? 10 : ''))
  }
  for (const key of ['fastPath', 'confirmPlan', 'approveRisks', 'worktrees', 'crossReview', 'autoMerge', 'allowFullAuto']) {
    $('cfg-' + key).checked = !!configDraft[key]
  }
  syncConfigPermissionField()
  updateConfigFieldHints()
  renderConfigProviders()
  renderConfigRoutes()
  renderConfigBanner()
  updateConfigDirtyState()
}

async function openConfig(forceReload = true) {
  view = 'config'
  selected = ''
  run = null
  stream?.close()
  stream = null
  $('create').hidden = true
  $('detail').hidden = true
  $('config-view').hidden = false
  $('config-btn').classList.add('active')
  $('config-btn').setAttribute('aria-current', 'page')
  $('config-error').hidden = true
  document.body.classList.remove('queue')
  document.querySelector('main').scrollTop = 0
  list()
  if (!forceReload && configDraft) return renderConfigView()
  try {
    const res = await api('/config')
    configSaved = clone(res.config)
    configDraft = clone(res.config)
    configMeta = {
      activePort: res.activePort ?? status?.port ?? res.config.port,
      restartRequired: !!res.restartRequired,
      canRestart: !!res.canRestart,
      kinds: res.kinds ?? [],
      providers: res.providers ?? ['agy', 'claude', 'codex'],
      presets: res.presets ?? status?.presets ?? {},
      routeCatalog: res.routeCatalog ?? status?.routeCatalog ?? [],
    }
    if (res.preset && res.preset !== 'custom') lastPresetUsed = res.preset
    renderConfigView()
  } catch (e) {
    $('config-error').textContent = e.message
    $('config-error').hidden = false
    notice(e.message, 'err')
  }
}

async function saveConfigForm() {
  if (!configDraft) return
  $('config-error').hidden = true
  const res = await api('/config', configDraft)
  const portChanged = !!res.restartRequired
  configSaved = clone(res.config)
  configDraft = clone(res.config)
  configMeta.activePort = res.activePort ?? configMeta.activePort
  configMeta.restartRequired = portChanged
  configMeta.canRestart = !!res.canRestart
  await load()
  renderConfigView()
  notice(
    portChanged
      ? 'Configuration saved. Restart daemon to listen on port ' + res.config.port + '.'
      : 'Configuration saved and applied',
    'ok',
  )
}

function collectPlanOverrides() {
  const container = $('plan-assignments')
  if (!container || !run) return {}
  const tasks = []
  const stageOverrides = {}
  for (const row of container.querySelectorAll('[data-assign-kind]')) {
    const kind = row.dataset.assignKind
    const id = row.dataset.assignId
    const resolvedProvider = row.dataset.resolvedProvider || ''
    const pSel = row.querySelector('[data-assign-field="provider"]')
    const mSel = row.querySelector('[data-assign-field="model"]')
    const cInp = row.querySelector('[data-assign-field="model-custom"]')
    const eSel = row.querySelector('[data-assign-field="effort"]')
    const provider = pSel?.value || ''
    const model = readModelValue(mSel, cInp)
    const effort = eSel?.value || ''
    if (kind === 'task') {
      const existing = run.tasks.find((t) => t.id === id)
      if (!provider && !model && !effort) {
        if (existing?.assignedBy === 'user') tasks.push({ id, provider: null })
      } else {
        tasks.push({
          id,
          provider: provider || resolvedProvider,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        })
      }
    } else if (kind === 'stage' && id === 'review') {
      if (!provider && !model && !effort) {
        if (run.stageOverrides?.review) stageOverrides.review = { provider: null }
      } else {
        stageOverrides.review = {
          provider: provider || resolvedProvider,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        }
      }
    }
  }
  return {
    ...(tasks.length ? { tasks } : {}),
    ...(Object.keys(stageOverrides).length ? { stageOverrides } : {}),
  }
}

async function act(action, task) {
  if (action === 'clear') {
    await api('/clear', { provider: task })
    notice('Cleared cooldown for ' + task, 'ok')
    return refresh()
  }
  if (!run) return
  if (action === 'clone') {
    const prev = run
    select()
    workspace.select(prev.workspace_id, prev.workspace_path)
    $('profile-select').value = prev.profile || ''
    $('provider-select').value = prev.provider || ''
    syncRunModelControls(prev.model || '', prev.effort || '')
    $('permission').value = prev.permission
    $('fast').checked = prev.fastPath ?? status?.fastPath ?? true
    $('confirm-plan').checked = prev.confirmPlan ?? status?.confirmPlan ?? true
    updateFlowHints()
    const w = status.workspaces.find((item) => item.id === prev.workspace_id)
    const changed = w.folders.length !== prev.workspace_folders.length || !w.folders.every((p) => prev.workspace_folders.includes(p))
    notice(changed ? 'Workspace folders changed. Check the current selection before starting.' : 'Pre-filled workspace & run settings', 'ok')
    return
  }
  const url = path(),
    gate = run.gates.at(-1)
  if (action === 'approve-plan') {
    const overrides = collectPlanOverrides()
    await api(url + '/gate', { id: gate.id, answer: 'approve', ...overrides })
    notice('Plan approved — starting workers', 'ok')
    return refresh()
  }
  if (action === 'assign-task') {
    const t = run.tasks.find((x) => x.id === task)
    if (!t) return
    const resolved = run.preview?.tasks?.[t.id] ?? { provider: t.provider || 'codex', model: '', effort: '' }
    const userPinned = t.assignedBy === 'user'
    const providersList = Object.keys(status?.health ?? { agy: 1, claude: 1, codex: 1 })
    dialog(
      'Model assignment · ' + t.id,
      '<p>' +
        html(t.goal) +
        '</p><label>Provider<select name="provider" data-me-provider="1"><option value="">Auto (' +
        html(resolved.provider) +
        ')</option>' +
        providersList
          .map(
            (p) =>
              '<option value="' +
              html(p) +
              '"' +
              (userPinned && t.provider === p ? ' selected' : '') +
              '>' +
              html(p) +
              '</option>',
          )
          .join('') +
        '</select></label><div class="dialog-grid"><label>Model<select name="model" data-me-model="1"></select>' +
        '<input type="text" name="model_custom" class="mono-input custom-model-input" data-me-custom="1" spellcheck="false" placeholder="Custom model ID" hidden /></label>' +
        '<label>Reasoning effort<select name="effort" data-me-effort="1"></select></label></div>',
      'Apply assignment',
      async (data) => {
        const chosenProvider = data.provider || ''
        const chosenModel = (data.model === '__custom__' ? data.model_custom : data.model || '').trim()
        const chosenEffort = (data.effort || '').trim()
        const item =
          !chosenProvider && !chosenModel && !chosenEffort
            ? { id: t.id, provider: null }
            : {
                id: t.id,
                provider: chosenProvider || resolved.provider,
                ...(chosenModel ? { model: chosenModel } : {}),
                ...(chosenEffort ? { effort: chosenEffort } : {}),
              }
        await api(url + '/assign', { tasks: [item] })
        notice('Updated model for ' + t.id, 'ok')
      },
    )
    const fields = $('fields')
    const pSel = fields.querySelector('[data-me-provider]')
    const ctrl = wireModelEffortControls(fields, () => pSel.value || resolved.provider, {
      model: (p) => {
        const def = status?.providers?.[p]
        return !pSel.value && resolved.model
          ? 'Auto (' + modelDisplayName(p, resolved.model) + ')'
          : def?.model
            ? 'Default (' + modelDisplayName(p, def.model) + ')'
            : 'CLI default'
      },
      effort: (p, m) => {
        const def = status?.providers?.[p]
        return !pSel.value && !m && resolved.effort
          ? 'Auto (' + resolved.effort + ')'
          : !m && def?.effort
            ? 'Default (' + def.effort + ')'
            : 'Model default'
      },
    })
    ctrl.syncProvider(userPinned ? t.model || '' : '', userPinned ? t.effort || '' : '')
    pSel.addEventListener('change', () => ctrl.syncProvider('', ''))
    return
  }
  if (action === 'preflight') {
    try {
      const res = await api(url + '/preflight')
      const el = $('gate-preflight')
      if (el) el.textContent = '✓ Preflight passed — no merge conflicts (' + shortHeads(res.head) + ')'
      return notice('Preflight passed. No merge conflicts.', 'ok')
    } catch (e) {
      const el = $('gate-preflight')
      if (el) el.textContent = '✕ Conflict check failed: ' + e.message
      throw e
    }
  }
  if (action === 'diff') {
    const data = await api(url + '/diff')
    if (url === path()) showDiff(data)
    return
  }
  if (['resume', 'handoff'].includes(action)) {
    const title = action === 'resume' ? 'Follow up in the same session' : 'Hand off to another provider'
    const lastAtt = run.attempts.findLast((a) => a.task === task)
    const prev = lastAtt?.provider
    dialog(
      title,
      (action === 'handoff'
        ? '<label>Target provider<select name="provider" data-me-provider="1"><option value="">Automatic (next healthy)</option>' +
          Object.keys(status.health)
            .filter((p) => p !== prev)
            .map((p) => '<option value="' + html(p) + '">' + html(p) + '</option>')
            .join('') +
          '</select></label>'
        : '') +
        '<div class="dialog-grid"><label>Model<select name="model" data-me-model="1"></select>' +
        '<input type="text" name="model_custom" class="mono-input custom-model-input" data-me-custom="1" spellcheck="false" placeholder="Custom model ID" hidden /></label>' +
        '<label>Reasoning effort<select name="effort" data-me-effort="1"></select></label></div>' +
        '<label>Instructions<textarea name="note" rows="5" required autofocus placeholder="Describe what to check or continue…"></textarea></label>',
      action === 'resume' ? 'Resume task' : 'Hand off task',
      (data) => {
        const model = (data.model === '__custom__' ? data.model_custom : data.model || '').trim()
        const effort = (data.effort || '').trim()
        return api(url + '/' + action, {
          note: data.note,
          provider: data.provider || undefined,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          task,
        })
      },
    )
    const fields = $('fields')
    const pSel = fields.querySelector('[data-me-provider]')
    const getP = () => (action === 'resume' ? prev : pSel?.value || '')
    const ctrl = wireModelEffortControls(fields, getP, {
      model: (p) => {
        if (!p) return 'Provider default'
        if (action === 'resume' && lastAtt?.model) return 'Keep (' + modelDisplayName(p, lastAtt.model) + ')'
        const def = status?.providers?.[p]
        return def?.model ? 'Default (' + modelDisplayName(p, def.model) + ')' : 'CLI default'
      },
      effort: (p, m) => {
        if (!p) return 'Provider default'
        if (action === 'resume' && !m && lastAtt?.effort) return 'Keep (' + lastAtt.effort + ')'
        const def = status?.providers?.[p]
        return !m && def?.effort ? 'Default (' + def.effort + ')' : 'Model default'
      },
    })
    ctrl.syncProvider('', '')
    if (pSel) pSel.addEventListener('change', () => ctrl.syncProvider('', ''))
    const noteArea = fields.querySelector('textarea[name="note"]')
    const dlgMentions = noteArea
      ? attachFileMentions(noteArea, {
          api,
          getContext: () => ({ run_id: selected }),
        })
      : null
    if (dlgMentions) {
      $('dialog').addEventListener('close', () => dlgMentions.destroy(), { once: true })
    }
    return
  }
  const title = {
    abort: 'Abort this run?',
    reject: 'Reject and abort this run?',
    merge: 'Merge reviewed branches into workspace?',
    cleanup: 'Remove clean worktrees?',
    approve: 'Approve this plan and start workers?',
    skip: 'Complete without merging branches?',
  }[action]
  dialog(
    title,
    action === 'cleanup'
      ? '<p>Unmerged branches remain in Git. Removed worktrees can no longer be resumed.</p>'
      : action === 'merge'
        ? '<p>Each repository will fast-forward to include its reviewed task branches.</p>'
        : '',
    'Confirm',
    async () => {
      await (['approve', 'reject', 'skip'].includes(action)
        ? api(url + '/gate', { id: gate.id, answer: action })
        : api(url + '/' + action, {}))
      notice('Action applied', 'ok')
    },
  )
}

function updateFlowHints() {
  if (!status?.routes) return
  const chosenProvider = $('provider-select')?.value || ''
  const profileName = $('profile-select')?.value || ''
  const useFast = !!$('fast')?.checked
  if (chosenProvider) {
    const def = status.providers?.[chosenProvider] ?? { model: '', effort: '' }
    const m = readModelValue($('run-model'), $('run-model-custom')) || def.model || ''
    const e = $('run-effort')?.value || (m && m !== def.model ? '' : def.effort) || ''
    const label = formatResolvedSummary(chosenProvider, m, e)
    $('flow-intake').textContent = label
    $('flow-plan').textContent = useFast ? 'Skipped on 1-file fast path · else ' + label : label
    $('capacity').textContent = label + ' · up to ' + status.maxWorkers
    $('flow-review').textContent = status.crossReview ? 'Cross-review (avoids ' + chosenProvider + ')' : label
    return
  }
  const effCfg = effectiveRunConfig(profileName)
  if (!effCfg) return
  const intake = previewDraftRoute(effCfg, 'intake')
  const plan = previewDraftRoute(effCfg, 'plan')
  const impl = previewDraftRoute(effCfg, 'implement')
  const fast = effCfg.routes.fast ? previewDraftRoute(effCfg, 'fast') : impl
  const rev = previewDraftRoute(effCfg, 'review', impl?.provider || '')
  const fmt = (res) => {
    if (!res) return ''
    const tag = res.reason === 'burst_guard' ? ' (5h guard)' : res.cooling ? ' (cooling)' : ''
    return formatResolvedSummary(res.provider, res.model, res.effort) + tag
  }
  if (intake) $('flow-intake').textContent = fmt(intake)
  if (plan) $('flow-plan').textContent = useFast && fast ? 'Fast: ' + fmt(fast) + ' · else ' + fmt(plan) : fmt(plan)
  $('capacity').textContent = (impl ? fmt(impl) + ' · ' : '') + 'up to ' + status.maxWorkers + ' workers'
  $('flow-review').textContent = (status.crossReview ? 'Cross-review · ' : '') + (rev ? fmt(rev) : '')
}

function ensureGlobalStream(afterSeq) {
  if (globalStream) return
  globalStream = new EventSource('/api/events?afterSeq=' + afterSeq)
  globalStream.onmessage = (e) => {
    const ev = JSON.parse(e.data)
    if (ev.type === 'config' && view === 'config' && !configDirty) openConfig(true)
    if (!['text', 'tool'].includes(ev.type)) refresh()
  }
}

$('cancel').onclick = () => $('dialog').close()
$('filter').onchange = $('search').oninput = () => {
  filteredCollapsed.clear()
  list()
}
$('new').onclick = () => select()
$('brand').onclick = (e) => {
  e.preventDefault()
  select()
}
$('config-btn').onclick = () => {
  if (view === 'config' && configDirty) return
  openConfig(true)
}
$('cfg-reset').onclick = $('cfg-reset-bottom').onclick = () => {
  if (!configSaved) return
  configDraft = clone(configSaved)
  $('config-error').hidden = true
  renderConfigView()
}
$('cfg-refresh-models').onclick = () =>
  busy($('cfg-refresh-models'), async () => {
    await api('/doctor', {})
    await load()
    renderConfigProviders()
    renderConfigRoutes()
    notice('CLI model catalogs refreshed', 'ok')
  })
$('cfg-reset-routes').onclick = () => {
  if (!configDraft) return
  const presetsObj = configMeta.presets || status?.presets || {}
  const active = detectDraftPreset(configDraft)
  const target = presetsObj[active !== 'custom' ? active : lastPresetUsed] ?? presetsObj.efficiency
  if (!target) return
  configDraft.routes = cloneRoutesObj(target.routes)
  configDraft.burstGuardPct = target.burstGuardPct
  $('cfg-burstGuardPct').value = String(target.burstGuardPct)
  renderConfigRoutes()
  updateConfigDirtyState()
}
$('cfg-route-add-btn').onclick = () => {
  if (!configDraft) return
  const kind = $('cfg-route-kind').value
  if (!kind || configDraft.routes[kind]) return
  const presetsObj = configMeta.presets || status?.presets || {}
  const active = detectDraftPreset(configDraft)
  const presetChain = (presetsObj[active !== 'custom' ? active : lastPresetUsed] ?? presetsObj.efficiency)?.routes?.[kind]
  if (Array.isArray(presetChain) && presetChain.length) {
    configDraft.routes[kind] = [...presetChain]
  } else {
    const fallbackGroup = ['large_context', 'research', 'frontend_ui', 'docs'].includes(kind)
      ? 'intake'
      : ['architecture', 'refactor', 'complex_debug'].includes(kind)
        ? 'plan'
        : 'implement'
    configDraft.routes[kind] = [...(configDraft.routes[fallbackGroup] || configMeta.providers)]
  }
  renderConfigRoutes()
  updateConfigDirtyState()
}
$('config-view').addEventListener('input', (e) => {
  if (!configDraft) return
  const el = e.target
  if (el.dataset.slotModelCustom !== undefined) {
    const row = el.closest('[data-route-key]')
    if (!row) return
    const key = row.dataset.routeKey
    const idx = Number(el.dataset.slotModelCustom)
    const list = configDraft.routes[key]
    if (!list?.[idx]) return
    const parsed = parseRouteEntry(list[idx])
    parsed.model = el.value.trim()
    list[idx] = formatRouteEntry(parsed)
    const effSel = row.querySelector('[data-slot-effort="' + idx + '"]')
    if (effSel) {
      const def = configDraft.providers[parsed.provider] ?? { model: '', effort: '' }
      const res = effortOptionsHtml(parsed.provider, parsed.model || def.model, parsed.effort, 'Model default')
      effSel.innerHTML = res.html
      effSel.disabled = res.disabled
    }
    updateConfigDirtyState()
    return
  }
  if (el.dataset.cfgPmodelCustom) {
    const card = el.closest('[data-cfg-provider]')
    if (!card) return
    const p = card.dataset.cfgProvider
    configDraft.providers[p].model = el.value.trim()
    const effSel = card.querySelector('[data-cfg-peffort]')
    if (effSel) {
      const res = effortOptionsHtml(p, configDraft.providers[p].model, configDraft.providers[p].effort, 'CLI default')
      effSel.innerHTML = res.html
      effSel.disabled = res.disabled
    }
    renderConfigRoutes()
    updateConfigDirtyState()
    return
  }
  if (el.dataset.cfgPfield && el.type !== 'checkbox') {
    const card = el.closest('[data-cfg-provider]')
    if (!card) return
    const p = card.dataset.cfgProvider
    configDraft.providers[p][el.dataset.cfgPfield] = el.value
    updateConfigDirtyState()
    return
  }
  const numKeys = ['port', 'maxWorkers', 'maxFailures', 'maxHandoffs', 'maxRevisions', 'controlTimeoutMs', 'workerTimeoutMs', 'burstGuardPct']
  for (const key of numKeys) {
    if (el.id === 'cfg-' + key) {
      configDraft[key] = el.value === '' ? NaN : Number(el.value)
      updateConfigFieldHints()
      if (key === 'burstGuardPct') renderConfigRoutes()
      updateConfigDirtyState()
      return
    }
  }
})
$('config-view').addEventListener('change', (e) => {
  if (!configDraft) return
  const el = e.target
  if (el.id === 'cfg-permission') {
    configDraft.permission = el.value
    updateConfigDirtyState()
    return
  }
  const boolKeys = ['fastPath', 'confirmPlan', 'approveRisks', 'worktrees', 'crossReview', 'autoMerge', 'allowFullAuto']
  for (const key of boolKeys) {
    if (el.id === 'cfg-' + key) {
      configDraft[key] = el.checked
      if (key === 'allowFullAuto') syncConfigPermissionField()
      if (key === 'crossReview') renderConfigRoutes()
      updateConfigDirtyState()
      return
    }
  }
  if (el.dataset.slotModel !== undefined) {
    const row = el.closest('[data-route-key]')
    if (!row) return
    const key = row.dataset.routeKey
    const idx = Number(el.dataset.slotModel)
    const list = configDraft.routes[key]
    if (!list?.[idx]) return
    const parsed = parseRouteEntry(list[idx])
    const customInp = row.querySelector('[data-slot-model-custom="' + idx + '"]')
    if (el.value === '__custom__') {
      if (customInp) {
        customInp.hidden = false
        customInp.value = parsed.model || ''
        customInp.focus()
      }
      return
    }
    if (customInp) {
      customInp.hidden = true
      customInp.value = ''
    }
    parsed.model = el.value
    const def = configDraft.providers[parsed.provider] ?? { model: '', effort: '' }
    const allowed = effortsForModel(parsed.provider, parsed.model || def.model, true)
    if (parsed.effort && !allowed.includes(parsed.effort)) parsed.effort = ''
    list[idx] = formatRouteEntry(parsed)
    renderConfigRoutes()
    updateConfigDirtyState()
    return
  }
  if (el.dataset.slotEffort !== undefined) {
    const row = el.closest('[data-route-key]')
    if (!row) return
    const key = row.dataset.routeKey
    const idx = Number(el.dataset.slotEffort)
    const list = configDraft.routes[key]
    if (!list?.[idx]) return
    const parsed = parseRouteEntry(list[idx])
    parsed.effort = el.value
    list[idx] = formatRouteEntry(parsed)
    renderConfigRoutes()
    updateConfigDirtyState()
    return
  }
  if (el.dataset.cfgPmodel) {
    const card = el.closest('[data-cfg-provider]')
    if (!card) return
    const p = card.dataset.cfgProvider
    const customInp = card.querySelector('[data-cfg-pmodel-custom]')
    const effSel = card.querySelector('[data-cfg-peffort]')
    const isCustom = el.value === '__custom__'
    if (customInp) {
      customInp.hidden = !isCustom
      if (isCustom) {
        customInp.value = configDraft.providers[p].model || ''
        customInp.focus()
      } else {
        customInp.value = ''
      }
    }
    if (!isCustom) {
      configDraft.providers[p].model = el.value
      const allowed = effortsForModel(p, el.value, true)
      if (configDraft.providers[p].effort && !allowed.includes(configDraft.providers[p].effort)) {
        configDraft.providers[p].effort = ''
      }
      if (effSel) {
        const res = effortOptionsHtml(p, el.value, configDraft.providers[p].effort, 'CLI default')
        effSel.innerHTML = res.html
        effSel.disabled = res.disabled
      }
      renderConfigRoutes()
    }
    updateConfigDirtyState()
    return
  }
  if (el.dataset.cfgPeffort) {
    const card = el.closest('[data-cfg-provider]')
    if (!card) return
    const p = card.dataset.cfgProvider
    configDraft.providers[p].effort = el.value
    renderConfigRoutes()
    updateConfigDirtyState()
    return
  }
  if (el.dataset.cfgPfield && el.type === 'checkbox') {
    const card = el.closest('[data-cfg-provider]')
    if (!card) return
    const p = card.dataset.cfgProvider
    configDraft.providers[p][el.dataset.cfgPfield] = el.checked
    if (el.dataset.cfgPfield === 'enabled') {
      updateConfigProviderStatuses()
      renderConfigRoutes()
    }
    updateConfigDirtyState()
  }
})
$('config-view').addEventListener('click', (e) => {
  const btn = e.target.closest('button')
  if (!btn || !configDraft) return
  if (btn.dataset.presetApply) {
    const id = btn.dataset.presetApply
    const p = (configMeta.presets || status?.presets || {})[id]
    if (!p) return
    lastPresetUsed = id
    configDraft.burstGuardPct = p.burstGuardPct
    configDraft.routes = cloneRoutesObj(p.routes)
    for (const v of Object.keys(p.providerDefaults || {})) {
      if (configDraft.providers[v]) {
        configDraft.providers[v].model = p.providerDefaults[v].model
        configDraft.providers[v].effort = p.providerDefaults[v].effort
      }
    }
    $('cfg-burstGuardPct').value = String(p.burstGuardPct)
    renderConfigProviders()
    renderConfigRoutes()
    updateConfigDirtyState()
    return
  }
  if (btn.id === 'cfg-restart-btn') {
    const targetPort = configSaved?.port
    busy(btn, async () => {
      await api('/restart', {})
      $('online').textContent = 'Starting'
      $('led').className = ''
      notice(
        targetPort && targetPort !== configMeta.activePort
          ? 'Daemon restarting on http://127.0.0.1:' + targetPort + '…'
          : 'Daemon restarting…',
      )
    })
    return
  }
  const row = btn.closest('[data-route-key]')
  if (!row) return
  const key = row.dataset.routeKey
  const list = configDraft.routes[key]
  if (!list) return
  if (btn.dataset.routeReset !== undefined) {
    const presetsObj = configMeta.presets || status?.presets || {}
    const active = detectDraftPreset(configDraft)
    const presetChain = (presetsObj[active !== 'custom' ? active : lastPresetUsed] ?? presetsObj.efficiency)?.routes?.[key]
    if (Array.isArray(presetChain) && presetChain.length) {
      configDraft.routes[key] = [...presetChain]
      renderConfigRoutes()
      updateConfigDirtyState()
    }
    return
  }
  if (btn.dataset.routeMove) {
    const idx = Number(btn.dataset.routeIdx)
    const dir = Number(btn.dataset.routeMove)
    const nextIdx = idx + dir
    if (nextIdx >= 0 && nextIdx < list.length) {
      ;[list[idx], list[nextIdx]] = [list[nextIdx], list[idx]]
      renderConfigRoutes()
      updateConfigDirtyState()
    }
    return
  }
  if (btn.dataset.routeRemove !== undefined) {
    const idx = Number(btn.dataset.routeRemove)
    if (list.length > 1) {
      list.splice(idx, 1)
      renderConfigRoutes()
      updateConfigDirtyState()
    }
    return
  }
  if (btn.dataset.routeAdd) {
    const p = btn.dataset.routeAdd
    if (!list.some((x) => parseRouteEntry(x).provider === p)) {
      const presetsObj = configMeta.presets || status?.presets || {}
      const active = detectDraftPreset(configDraft)
      const presetChain = (presetsObj[active !== 'custom' ? active : lastPresetUsed] ?? presetsObj.efficiency)?.routes?.[key] ?? []
      const match = presetChain.find((x) => parseRouteEntry(x).provider === p)
      list.push(match || p)
      renderConfigRoutes()
      updateConfigDirtyState()
    }
    return
  }
  if (btn.dataset.routeDelete) {
    delete configDraft.routes[key]
    renderConfigRoutes()
    updateConfigDirtyState()
  }
})
$('config-view').onsubmit = (e) => {
  e.preventDefault()
  busy($('cfg-save'), async () => {
    $('cfg-save-bottom').disabled = true
    try {
      await saveConfigForm()
    } catch (err) {
      $('config-error').textContent = err.message
      $('config-error').hidden = false
      throw err
    } finally {
      updateConfigDirtyState()
    }
  })
}
$('back').onclick = () => {
  document.body.classList.add('queue')
  $('new').focus()
}
$('doctor').onclick = () =>
  busy($('doctor'), async () => {
    await api('/doctor', {})
    await load()
    if (view === 'config' && configDraft) {
      renderConfigProviders()
      renderConfigRoutes()
    }
    notice('Provider check complete', 'ok')
  })
$('daemon').onclick = () =>
  dialog(
    'Local daemon',
    '<p><code>' +
      html(location.origin) +
      '</code> · PID ' +
      html(status?.pid) +
      '</p><p>Stopping interrupts active runs cleanly. Use <code>start-orca.cmd</code> or <code>pnpm orca start</code> to reconnect.</p>' +
      '<label>Action<select name="action"><option value="restart">Restart and reload configuration</option><option value="stop">Stop daemon</option></select></label>',
    'Confirm',
    async ({ action }) => {
      await api('/' + action, {})
      if (action === 'stop') {
        stream?.close()
        globalStream?.close()
        globalStream = null
      }
      $('online').textContent = action === 'stop' ? 'Offline' : 'Starting'
      $('led').className = ''
      notice(action === 'stop' ? 'Daemon stopped' : 'Daemon restarting…')
    },
  )

$('copy-log').onclick = () => {
  const text = $('log').innerText.trim()
  if (text) copyText(text, 'Activity log')
  else notice('Activity log is empty')
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('button')
  if (!el) return
  if (el.dataset.run) return select(el.dataset.run)
  if (el.dataset.tab) return showTab(el.dataset.tab)
  if (el.dataset.logFilter) {
    $('log').dataset.filter = el.dataset.logFilter
    for (const seg of document.querySelectorAll('[data-log-filter]'))
      seg.classList.toggle('active', seg === el)
    return
  }
  if (el.dataset.toggleWorkspace) {
    const id = el.dataset.toggleWorkspace
    const folded = $('search').value.trim() || $('filter').value ? filteredCollapsed : collapsed
    setCollapsed(id, !folded.has(id), folded)
    return list()
  }
  if (el.dataset.older) {
    const id = el.dataset.older
    if (showAllRuns.has(id)) showAllRuns.delete(id)
    else showAllRuns.add(id)
    return list()
  }
  if (el.dataset.newRun) {
    const id = el.dataset.newRun
    setCollapsed(id, false)
    filteredCollapsed.delete(id)
    workspace.select(id, $('workspace').value === id ? $('primary-folder').value : undefined)
    return select()
  }
  if (el.dataset.quickFilter) {
    $('filter').value = $('filter').value === el.dataset.quickFilter ? '' : el.dataset.quickFilter
    filteredCollapsed.clear()
    list()
    return
  }
  if (el.dataset.copy !== undefined) return copyText(el.dataset.copy, el.dataset.copyLabel || 'Text')
  if (el.dataset.action) busy(el, () => act(el.dataset.action, el.dataset.task))
})

document.addEventListener('submit', (e) => {
  if (e.target.id !== 'gate-form') return
  e.preventDefault()
  const gate = run?.gates?.at(-1)
  const note = $('gate-answer')?.value.trim()
  if (!gate || !note) return
  busy($('gate-send'), async () => {
    await api(path() + '/gate', { id: gate.id, answer: note })
    notice('Response submitted', 'ok')
    refresh()
  })
})

document.addEventListener('keydown', (e) => {
  if (view === 'config' && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault()
    if (configDirty) $('config-view').requestSubmit()
    return
  }
  if (e.target.id === 'gate-answer' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault()
    gateMentions?.close()
    $('gate-form')?.requestSubmit()
    return
  }
  if ($('dialog').open) return
  const tag = document.activeElement?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
  if (e.key === 'n' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault()
    select()
  } else if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault()
    $('search').focus()
  }
})

$('gate').addEventListener('change', (e) => {
  const el = e.target
  const row = el.closest('[data-assign-kind]')
  if (!row) return
  const pSel = row.querySelector('[data-assign-field="provider"]')
  const mSel = row.querySelector('[data-assign-field="model"]')
  const cInp = row.querySelector('[data-assign-field="model-custom"]')
  const eSel = row.querySelector('[data-assign-field="effort"]')
  const effProvider = pSel.value || row.dataset.resolvedProvider || ''
  const defCfg = status?.providers?.[effProvider] ?? { model: '', effort: '' }
  if (el === pSel) {
    const defModelLabel =
      !pSel.value && row.dataset.resolvedModel
        ? 'Auto (' + modelDisplayName(effProvider, row.dataset.resolvedModel) + ')'
        : defCfg.model
          ? 'Default (' + modelDisplayName(effProvider, defCfg.model) + ')'
          : 'CLI default'
    mSel.innerHTML = modelOptionsHtml(effProvider, '', defModelLabel)
    if (cInp) {
      cInp.hidden = true
      cInp.value = ''
    }
    const effModel = !pSel.value ? row.dataset.resolvedModel || defCfg.model : defCfg.model
    const defEffLabel =
      !pSel.value && row.dataset.resolvedEffort
        ? 'Auto (' + row.dataset.resolvedEffort + ')'
        : defCfg.effort
          ? 'Default (' + defCfg.effort + ')'
          : 'Model default'
    const res = effortOptionsHtml(effProvider, effModel, '', defEffLabel)
    eSel.innerHTML = res.html
    eSel.disabled = res.disabled
  } else if (el === mSel) {
    const isCustom = mSel.value === '__custom__'
    if (cInp) {
      cInp.hidden = !isCustom
      if (isCustom) cInp.focus()
      else cInp.value = ''
    }
    const rawModel = isCustom ? cInp?.value.trim() || '' : mSel.value
    const effModel = rawModel || (!pSel.value ? row.dataset.resolvedModel || defCfg.model : defCfg.model)
    const defEffLabel =
      !rawModel && !pSel.value && row.dataset.resolvedEffort
        ? 'Auto (' + row.dataset.resolvedEffort + ')'
        : !rawModel && defCfg.effort
          ? 'Default (' + defCfg.effort + ')'
          : 'Model default'
    const prevEff = eSel.value
    const allowed = effortsForModel(effProvider, effModel)
    const res = effortOptionsHtml(effProvider, effModel, allowed.includes(prevEff) ? prevEff : '', defEffLabel)
    eSel.innerHTML = res.html
    eSel.disabled = res.disabled
  }
})
$('gate').addEventListener('input', (e) => {
  const el = e.target
  if (el.dataset.assignField !== 'model-custom') return
  const row = el.closest('[data-assign-kind]')
  if (!row) return
  const pSel = row.querySelector('[data-assign-field="provider"]')
  const eSel = row.querySelector('[data-assign-field="effort"]')
  const effProvider = pSel.value || row.dataset.resolvedProvider || ''
  const res = effortOptionsHtml(effProvider, el.value.trim(), eSel.value, 'Model default')
  eSel.innerHTML = res.html
  eSel.disabled = res.disabled
})

$('profile-select').onchange = updateFlowHints
$('fast').onchange = updateFlowHints
$('provider-select').onchange = () => syncRunModelControls('', '')
$('run-model').onchange = () => {
  const p = $('provider-select').value
  const isCustom = $('run-model').value === '__custom__'
  $('run-model-custom').hidden = !isCustom
  if (isCustom) $('run-model-custom').focus()
  else $('run-model-custom').value = ''
  const m = readModelValue($('run-model'), $('run-model-custom'))
  const def = status?.providers?.[p] ?? { model: '', effort: '' }
  const effModel = m || def.model || ''
  const defEffLabel = !m && def.effort ? 'Default (' + def.effort + ')' : 'Model default'
  const prev = $('run-effort').value
  const allowed = effortsForModel(p, effModel)
  const res = effortOptionsHtml(p, effModel, allowed.includes(prev) ? prev : '', defEffLabel)
  $('run-effort').innerHTML = res.html
  $('run-effort').disabled = res.disabled
  updateFlowHints()
}
$('run-model-custom').oninput = () => {
  const p = $('provider-select').value
  const res = effortOptionsHtml(p, $('run-model-custom').value.trim(), $('run-effort').value, 'Model default')
  $('run-effort').innerHTML = res.html
  $('run-effort').disabled = res.disabled
  updateFlowHints()
}
$('run-effort').onchange = updateFlowHints

$('create').onsubmit = (e) => {
  e.preventDefault()
  busy($('launch'), async () => {
    const data = Object.fromEntries(new FormData($('create')))
    const profile = data.profile || undefined
    const provider = data.provider || undefined
    const model = provider ? readModelValue($('run-model'), $('run-model-custom')) || undefined : undefined
    const effort = provider ? ($('run-effort').value || undefined) : undefined
    const r = await api('/runs', {
      raw_prompt: data.raw_prompt,
      workspace_id: data.workspace_id,
      workspace_path: data.workspace_path,
      permission: data.permission,
      fastPath: $('fast').checked,
      confirmPlan: $('confirm-plan').checked,
      ...(profile ? { profile } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    })
    $('prompt').value = ''
    $('prompt-meta').textContent = '@ to link files · Ctrl + Enter to start'
    renderPromptMentions([])
    promptMentions.close()
    $('filter').value = ''
    $('search').value = ''
    setCollapsed(r.workspace_id, false)
    select(r.id)
  })
}

$('prompt').oninput = () => {
  const len = $('prompt').value.trim().length
  $('prompt-meta').textContent = len
    ? len + ' chars · @ to link files · Ctrl + Enter to start'
    : '@ to link files · Ctrl + Enter to start'
}

$('prompt').onkeydown = (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    promptMentions.close()
    $('create').requestSubmit()
  }
}

async function connect() {
  try {
    const s = await api('/status')
    status = s
    health()
    if (!s.ready) return
    if (!initialized) {
      initialized = true
      workspace.sync(s.workspaces, s.workspace)
      $('fast').checked = s.fastPath
      $('confirm-plan').checked = s.confirmPlan ?? true
      syncCreateControls()
      $('permission').value = s.permission
    } else {
      syncCreateControls()
    }
    ensureGlobalStream(s.latestSeq ?? 0)
    await load()
  } catch {
    $('online').textContent = 'Offline'
    $('led').className = ''
  }
}

// Keep reset timers moving even when providers are ready. Leave focused controls intact.
setInterval(() => {
  if (!status) return
  const now = Date.now()
  const timers = view === 'config' ? '[data-until]' : '#health [data-until]'
  for (const el of document.querySelectorAll(timers)) {
    const left = Number(el.dataset.until) - now
    if (left <= 0) {
      health()
      if (view === 'config') updateConfigProviderStatuses()
      break
    }
    if (el.matches('progress')) {
      el.value = Math.min(left, el.max)
      const time = resetDuration(left)
      if (el.nextElementSibling.textContent !== time) {
        el.nextElementSibling.textContent = time
        el.setAttribute('aria-valuetext', time)
      }
    } else {
      el.textContent = resetDuration(left) + ' left'
    }
  }
  if (run?.status === 'cooldown') renderCooldown(run)
}, 1000)

connect()
setInterval(connect, 10000)
