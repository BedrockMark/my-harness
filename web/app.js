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
const folderName = (p) => {
  const parts = String(p ?? '')
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
  return parts.at(-1) || p
}
const dot = (s) => '<i class="' + html(s) + '"></i>'
const pill = (s, label = s) => '<span class="pill ' + html(s) + '">' + dot(s) + html(label) + '</span>'
const providerBadge = (p) =>
  '<span class="provider-badge ' + html(p || 'auto') + '">' + html(p || 'auto') + '</span>'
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
  lastLogEntry = null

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
          headers: { 'X-Orca': '1', 'Content-Type': 'application/json' },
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
    ? Object.values(status.health).filter((h) => h.cooldown_until > Date.now()).length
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

function renderRecentWorkspaces() {
  const seen = new Set()
  const items = []
  const add = (raw) => {
    const clean = String(raw ?? '').replace(/[\\/]+$/, '')
    const key = clean.toLowerCase()
    if (!clean || seen.has(key)) return
    seen.add(key)
    items.push(clean)
  }
  if (status?.workspace) add(status.workspace)
  for (const r of runs) {
    add(r.workspace_path)
    if (items.length >= 4) break
  }
  $('recent-workspaces').innerHTML =
    items.length > 1
      ? items
          .map(
            (w) =>
              '<button type="button" class="chip-btn" data-workspace="' +
              html(w) +
              '" title="' +
              html(w) +
              '">' +
              html(folderName(w)) +
              '</button>',
          )
          .join('')
      : ''
}

function list() {
  const filter = $('filter').value
  const q = $('search').value.trim().toLowerCase()
  const visible = runs.filter((r) => {
    if (filter && r.status !== filter) return false
    if (q && !r.raw_prompt.toLowerCase().includes(q) && !r.workspace_path.toLowerCase().includes(q)) return false
    return true
  })
  $('count').textContent = visible.length
  const focus = document.activeElement?.dataset?.run
  $('queue').innerHTML =
    visible
      .map((r) => {
        const progress = r.taskCount ? ' · ' + r.doneCount + '/' + r.taskCount : ''
        const statusLabel = r.gate ? r.gate.replace('_', ' ') : r.status
        return (
          '<button type="button" data-run="' +
          r.id +
          '" class="' +
          (r.status === 'waiting' ? 'is-waiting' : '') +
          '" aria-current="' +
          (r.id === selected) +
          '"><strong>' +
          html(r.raw_prompt) +
          '</strong><div class="run-sub">' +
          dot(r.status) +
          '<span>' +
          html(statusLabel) +
          ' · ' +
          html(r.stage + progress) +
          '</span><span class="run-folder" title="' +
          html(r.workspace_path) +
          '">' +
          html(folderName(r.workspace_path)) +
          '</span><time>' +
          clock(r.updated) +
          '</time></div></button>'
        )
      })
      .join('') ||
    '<p class="empty">' +
      (runs.length ? 'No runs match this filter.' : 'No runs yet. Start a run to track its progress here.') +
      '</p>'
  if (focus) document.querySelector('[data-run="' + focus + '"]')?.focus({ preventScroll: true })
  updateStats()
  renderRecentWorkspaces()
}

function health() {
  if (!status) return
  $('online').textContent = status.ready ? 'Connected' : 'Starting'
  $('port-tag').textContent = status.port ? ':' + status.port : ''
  $('led').className = status.ready ? 'ready' : ''
  $('health').innerHTML = Object.entries(status.health)
    .map(([p, h]) => {
      const cfg = status.providers?.[p]
      const cooling = h.cooldown_until > Date.now()
      return (
        '<div class="provider">' +
        dot(!h.available ? 'offline' : cooling ? 'cooldown' : 'ready') +
        '<span class="provider-name">' +
        html(p) +
        '</span>' +
        (cfg?.model ? '<span class="provider-model">' + html(cfg.model) + '</span>' : '') +
        (cfg?.allowApiKey ? '<span class="provider-api" title="API key fallback enabled">API</span>' : '') +
        '<small>' +
        (!h.available
          ? 'Unavailable'
          : cooling
            ? countdown(h.cooldown_until) + ' left'
            : html(h.detail)) +
        '</small>' +
        (cooling ? button('clear', 'Clear', p) : '') +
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
  const cooling = Object.entries(status?.health ?? {}).filter(([, h]) => h.cooldown_until > Date.now())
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
            providerBadge(a.provider) +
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
    (r.merged ? '<span class="pill completed">Merged ' + html(r.merged.slice(0, 7)) + '</span>' : '') +
    '<small>' +
    clock(r.created) +
    ' · ' +
    totalElapsed +
    '</small></div><div class="detail-actions">' +
    button('clone', 'Reuse settings', '', 'ghost-btn') +
    (done ? '' : button('abort', 'Abort run', '', 'danger')) +
    '</div></div><h1>' +
    html(r.raw_prompt) +
    '</h1><div class="meta">' +
    '<button type="button" class="copy-chip" data-copy="' +
    html(r.workspace_path) +
    '" data-copy-label="Workspace path" title="Copy workspace path">' +
    html(r.workspace_path) +
    '</button>' +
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
        return (
          '<div class="' +
          cls +
          '"><span>' +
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
    $('gate').dataset.id = gate?.id || ''
    if (!gate) {
      $('gate').replaceChildren()
    } else {
      const title = gateTitles[gate.kind] || gate.kind.replace('_', ' ')
      const isTextGate = gate.kind === 'clarification' || gate.kind === 'escalation'
      $('gate').innerHTML =
        '<div class="gate-head"><span class="gate-title">' +
        html(title) +
        (gate.task ? ' · Task ' + html(gate.task) : '') +
        '</span><small>Opened ' +
        clock(gate.opened) +
        '</small></div><div class="gate-msg">' +
        html(gate.message) +
        '</div>' +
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
              : button('approve', 'Approve & continue', '', 'primary')) +
            button('reject', 'Reject & abort', '', 'danger') +
            '</div><div id="gate-preflight" class="gate-preflight"></div>')
    }
  }

  const showReport = r.report && gate?.kind !== 'merge_confirm'
  $('report').hidden = !showReport
  if (showReport) {
    $('report').innerHTML =
      '<div class="report-head"><h3>Final review report' +
      (r.merged ? ' <span class="pill completed mono">' + html(r.merged.slice(0, 7)) + '</span>' : '') +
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
    const elapsed = a ? duration((a.end ?? Date.now()) - a.start) : ''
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
      providerBadge(a?.provider || t.provider || 'auto') +
      '<span class="pill mono">' +
      html(t.kind) +
      '</span>' +
      (taskAttempts.length ? '<small>' + taskAttempts.length + ' attempt' + (taskAttempts.length > 1 ? 's' : '') + (elapsed ? ' · ' + elapsed : '') + '</small>' : '') +
      (t.handoffs ? '<span class="pill cooldown">' + t.handoffs + ' handoff' + (t.handoffs > 1 ? 's' : '') + '</span>' : '') +
      (t.branch ? '<span class="pill mono" title="Worktree branch">' + html(t.branch) + '</span>' : '') +
      (t.cleaned ? '<span class="pill">cleaned</span>' : '') +
      '</div><div class="path-chips">' +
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
      (a && !t.cleaned && !r.merged && idle
        ? '<div class="actions">' +
          (a.session || a.resume ? button('resume', 'Follow up (resume)', t.id) : '') +
          button('handoff', 'Hand off to another provider', t.id) +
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
    (r.merged ? '<span class="pill completed mono">Merged ' + html(r.merged.slice(0, 10)) + '</span>' : '') +
    '</div><div id="diff"></div>'
  showDiff(r.tasks.map((t) => ({ task: t.id, branch: t.branch, ...t.result })))
}

function showDiff(data) {
  const container = $('diff')
  if (!container) return
  container.innerHTML =
    data
      .map((x) => {
        const files = String(x.status || '')
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
        return (
          '<section class="diff-card"><div class="diff-head"><div class="row"><span class="task-id">' +
          html(x.task) +
          '</span>' +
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
      head.textContent = [clock(event.time), d.task || d.stage, d.provider].filter(Boolean).join(' · ')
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
    meta.textContent = [clock(event.time), d.task || d.stage, d.provider].filter(Boolean).join(' · ')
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
  runs = queue
  list()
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
  selected = id
  run = null
  logCount = 0
  lastLogEntry = null
  $('create').hidden = !!id
  $('detail').hidden = !id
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

function openConfigModal() {
  if (!status) return
  const routes = Object.entries(status.routes ?? {})
    .map(
      ([k, list]) =>
        '<div class="route-row"><code>' +
        html(k) +
        '</code><div>' +
        list.map((p) => providerBadge(p)).join(' → ') +
        '</div></div>',
    )
    .join('')
  dialog(
    'Configuration & Routing',
    '<p>Loaded from <code>orchestrator.config.json</code>. Restart daemon after editing the file.</p>' +
      '<div class="config-grid">' +
      '<div class="config-item"><small>Listen address</small><strong>127.0.0.1:' +
      html(status.port) +
      '</strong></div>' +
      '<div class="config-item"><small>Max parallel workers</small><strong>' +
      html(status.maxWorkers) +
      '</strong></div>' +
      '<div class="config-item"><small>Git worktrees</small><strong>' +
      (status.worktrees ? 'Enabled' : 'Disabled') +
      '</strong></div>' +
      '<div class="config-item"><small>Cross-provider review</small><strong>' +
      (status.crossReview ? 'Enabled' : 'Disabled') +
      '</strong></div>' +
      '<div class="config-item"><small>Fast path</small><strong>' +
      (status.fastPath ? 'Enabled' : 'Disabled') +
      '</strong></div>' +
      '<div class="config-item"><small>Auto-merge worktrees</small><strong>' +
      (status.autoMerge ? 'Enabled' : 'Disabled') +
      '</strong></div>' +
      '</div><h3 class="mb-sm">Default routes</h3><div class="route-table">' +
      routes +
      '</div>',
    'OK',
    async () => {},
    true,
  )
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
    $('workspace').value = prev.workspace_path
    $('provider-select').value = prev.provider || ''
    $('permission').value = prev.permission
    $('fast').checked = prev.fastPath ?? status?.fastPath ?? true
    notice('Pre-filled workspace & run settings', 'ok')
    return
  }
  const url = path(),
    gate = run.gates.at(-1)
  if (action === 'preflight') {
    try {
      const res = await api(url + '/preflight')
      const el = $('gate-preflight')
      if (el) el.textContent = '✓ Preflight passed — no merge conflicts (' + res.head.slice(0, 7) + ')'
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
    const prev = run.attempts.findLast((a) => a.task === task)?.provider
    return dialog(
      title,
      (action === 'handoff'
        ? '<label>Target provider<select name="provider"><option value="">Automatic (next healthy)</option>' +
          Object.keys(status.health)
            .filter((p) => p !== prev)
            .map((p) => '<option value="' + html(p) + '">' + html(p) + '</option>')
            .join('') +
          '</select></label>'
        : '') +
        '<label>Instructions<textarea name="note" rows="5" required autofocus placeholder="Describe what to check or continue…"></textarea></label>',
      action === 'resume' ? 'Resume task' : 'Hand off task',
      (data) => api(url + '/' + action, { ...data, provider: data.provider || undefined, task }),
    )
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
        ? '<p>All reviewed task branches will be fast-forward merged into the current workspace branch.</p>'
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
  if (status.routes.intake) $('flow-intake').textContent = status.routes.intake.join(' → ')
  if (status.routes.plan) $('flow-plan').textContent = status.routes.plan.join(' → ')
  $('capacity').textContent = 'Up to ' + status.maxWorkers + ' parallel workers'
  $('flow-review').textContent = status.crossReview ? 'Heterogeneous cross-review' : status.routes.review.join(' → ')
}

function ensureGlobalStream(afterSeq) {
  if (globalStream) return
  globalStream = new EventSource('/api/events?afterSeq=' + afterSeq)
  globalStream.onmessage = (e) => {
    const ev = JSON.parse(e.data)
    if (!['text', 'tool'].includes(ev.type)) refresh()
  }
}

$('cancel').onclick = () => $('dialog').close()
$('filter').onchange = list
$('search').oninput = list
$('new').onclick = () => select()
$('brand').onclick = (e) => {
  e.preventDefault()
  select()
}
$('config-btn').onclick = openConfigModal
$('back').onclick = () => {
  document.body.classList.add('queue')
  $('new').focus()
}
$('doctor').onclick = () =>
  busy($('doctor'), async () => {
    await api('/doctor', {})
    await load()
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
  if (el.dataset.workspace) {
    $('workspace').value = el.dataset.workspace
    return
  }
  if (el.dataset.quickFilter) {
    $('filter').value = $('filter').value === el.dataset.quickFilter ? '' : el.dataset.quickFilter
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
  if (e.target.id === 'gate-answer' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault()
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

$('create').onsubmit = (e) => {
  e.preventDefault()
  busy($('launch'), async () => {
    const data = Object.fromEntries(new FormData($('create')))
    const r = await api('/runs', { ...data, fastPath: $('fast').checked, provider: data.provider || undefined })
    $('prompt').value = ''
    $('prompt-meta').textContent = 'Ctrl + Enter to start'
    $('filter').value = ''
    $('search').value = ''
    select(r.id)
  })
}

$('prompt').oninput = () => {
  const len = $('prompt').value.trim().length
  $('prompt-meta').textContent = len ? len + ' chars · Ctrl + Enter to start' : 'Ctrl + Enter to start'
}

$('prompt').onkeydown = (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('create').requestSubmit()
}

async function connect() {
  try {
    const s = await api('/status')
    status = s
    health()
    if (!s.ready) return
    if (!initialized) {
      initialized = true
      $('workspace').value = String(s.workspace ?? '').replace(/[\\/]+$/, '')
      $('fast').checked = s.fastPath
      if (s.allowFullAuto) $('permission').add(new Option('Full auto', 'full_auto'))
      $('permission').value = s.permission
      updateFlowHints()
    }
    ensureGlobalStream(s.latestSeq ?? 0)
    await load()
  } catch {
    $('online').textContent = 'Offline'
    $('led').className = ''
  }
}

// Tick cooldown countdowns locally every second only when something is cooling down.
setInterval(() => {
  if (!status) return
  const hasCooldown =
    Object.values(status.health).some((h) => h.cooldown_until > Date.now()) || run?.status === 'cooldown'
  if (hasCooldown) {
    health()
    if (run?.status === 'cooldown') renderCooldown(run)
  }
}, 1000)

connect()
setInterval(connect, 10000)
