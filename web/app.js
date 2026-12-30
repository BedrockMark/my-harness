const $ = (id) => document.getElementById(id)
const html = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )
const date = (n) => new Date(n).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const dot = (s) => '<i class="' + html(s) + '"></i>'
const button = (action, title, task = '', primary = false) =>
  '<button data-action="' +
  action +
  '" data-task="' +
  html(task) +
  '" class="' +
  (primary ? 'primary' : '') +
  '">' +
  html(title) +
  '</button>'
const details = (title, body) =>
  '<details><summary>' + html(title) + '</summary><pre>' + html(body) + '</pre></details>'
let selected = '',
  run,
  tab = 'tasks',
  runs = [],
  status,
  initialized = false,
  refreshTimer,
  noticeTimer,
  stream,
  latest = 0
const path = () => '/runs/' + selected
function notice(s) {
  clearTimeout(noticeTimer)
  $('notice').hidden = false
  $('notice').textContent = s
  noticeTimer = setTimeout(() => ($('notice').hidden = true), 6500)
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
    notice(e.message)
  } finally {
    el.disabled = false
  }
}
function list() {
  const visible = runs.filter((r) => !$('filter').value || r.status === $('filter').value)
  $('count').textContent = visible.length
  const focus = document.activeElement.dataset.run
  $('queue').innerHTML =
    visible
      .map(
        (r) =>
          '<button data-run="' +
          r.id +
          '" aria-current="' +
          (r.id === selected) +
          '"><strong>' +
          html(r.raw_prompt) +
          '</strong><small>' +
          dot(r.status) +
          html(r.gate?.replace('_', ' ') || r.status) +
          ' · ' +
          r.stage +
          '<time>' +
          date(r.updated) +
          '</time></small></button>',
      )
      .join('') ||
    '<p class="empty">' +
      (runs.length ? 'No runs match this filter.' : 'No runs yet. Start a run to track its progress here.') +
      '</p>'
  if (focus) document.querySelector('[data-run="' + focus + '"]')?.focus({ preventScroll: true })
}
function health() {
  $('online').textContent = status.ready ? 'Connected' : 'Starting'
  $('led').className = status.ready ? 'ready' : ''
  $('health').innerHTML = Object.entries(status.health)
    .map(([p, h]) => {
      const cooling = h.cooldown_until > Date.now()
      return (
        '<div class="provider">' +
        dot(!h.available ? 'offline' : cooling ? 'cooldown' : 'ready') +
        html(p) +
        '<small>' +
        (!h.available ? 'Unavailable' : cooling ? 'Until ' + date(h.cooldown_until) : html(h.detail)) +
        '</small>' +
        (cooling ? button('clear', 'Clear', p) : '') +
        (!h.available ? '<small class="reason">' + html(h.detail) + '</small>' : '') +
        '</div>'
      )
    })
    .join('')
}
function render(r) {
  const done = ['completed', 'aborted'].includes(r.status)
  const gate = r.status === 'waiting' && r.gates.at(-1)
  const hasTrees = r.tasks.some((t) => t.branch && !t.cleaned)
  $('heading').innerHTML =
    '<div class="row"><div class="meta">' +
    dot(r.status) +
    html(r.status) +
    ' · ' +
    date(r.created) +
    ' · ' +
    r.permission +
    '</div>' +
    (done ? '' : button('abort', 'Abort run')) +
    '</div><h1>' +
    html(r.raw_prompt) +
    '</h1><div class="meta">' +
    html(r.workspace_path) +
    ' · ' +
    r.id +
    '</div><div class="stages">' +
    ['intake', 'plan', 'work', 'review']
      .map(
        (s) =>
          '<span class="' +
          (r.stage === s ? 'current' : r.stages.some((x) => x.stage === s) ? 'passed' : '') +
          '">' +
          s[0].toUpperCase() +
          s.slice(1) +
          '</span>',
      )
      .join('') +
    '</div>'
  if ($('gate').dataset.id !== (gate?.id || '')) {
    $('gate').dataset.id = gate?.id || ''
    $('gate').innerHTML = gate
      ? '<h3>' +
        html(gate.kind.replace('_', ' ')) +
        '</h3><p>' +
        html(gate.message) +
        '</p><div class="actions">' +
        (gate.kind === 'merge_confirm'
          ? button('preflight', 'Check conflicts') +
            button('merge', 'Merge', '', true) +
            button('skip', 'Keep separate')
          : gate.kind === 'approval'
            ? button('approve', 'Approve', '', true)
            : button('answer', 'Respond', '', true)) +
        button('reject', 'Reject') +
        '</div>'
      : ''
  }
  $('report').textContent = r.report && gate?.kind !== 'merge_confirm' ? r.report : ''
  $('tasks').innerHTML =
    r.tasks
      .map((t) => {
        const a = r.attempts.findLast((a) => a.task === t.id)
        return (
          '<div class="task"><h3>' +
          html(t.id) +
          ' · ' +
          html(t.goal) +
          '</h3><div class="meta">' +
          dot(t.status) +
          t.status +
          ' · ' +
          (a?.provider || t.provider || 'Automatic') +
          ' · ' +
          html(t.owned_paths.join(', ') || 'Read only') +
          '</div>' +
          (t.depends.length ? '<p>Depends on ' + html(t.depends.join(', ')) + '</p>' : '') +
          (t.contract ? '<p>' + html(t.contract) + '</p>' : '') +
          (t.result ? details('Worker result', t.result.summary) : '') +
          (a && !t.cleaned && !r.merged && !r.attempts.some((x) => x.status === 'running')
            ? '<div class="actions">' +
              (a.session ? button('resume', 'Follow up', t.id) : '') +
              button('handoff', 'Hand off', t.id) +
              '</div>'
            : '') +
          '</div>'
        )
      })
      .join('') || '<p class="empty">Tasks will appear after intake and planning.</p>'
  $('history').innerHTML =
    details('Scope & answers', JSON.stringify({ spec: r.spec, answers: r.replies }, null, 2)) +
    details('Stages & gates', JSON.stringify({ stages: r.stages, gates: r.gates }, null, 2)) +
    r.attempts
      .slice()
      .reverse()
      .map((a) =>
        details(
          date(a.start) + ' · ' + (a.task || a.stage) + ' · ' + a.provider + ' · ' + a.status,
          JSON.stringify(a, null, 2),
        ),
      )
      .join('')
  $('changes').innerHTML =
    '<div class="actions">' +
    button('diff', 'Refresh diff') +
    (hasTrees && !r.merged
      ? button('preflight', 'Check conflicts') + (r.status === 'completed' ? button('merge', 'Merge') : '')
      : '') +
    (done && hasTrees ? button('cleanup', 'Clean up worktrees') : '') +
    '</div><div id="diff"></div>'
  showDiff(r.tasks.map((t) => ({ task: t.id, branch: t.branch, ...t.result })))
}
function showDiff(data) {
  $('diff').innerHTML = data
    .map(
      (x) =>
        '<section class="task"><h3>' +
        html(x.task) +
        ' ' +
        html(x.branch) +
        '</h3><pre>' +
        html([x.status, x.diff].filter(Boolean).join('\n') || 'No recorded changes') +
        '</pre></section>',
    )
    .join('')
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
      load().catch((e) => notice(e.message))
    }, 180)
}
function showTab(name) {
  tab = name
  for (const el of document.querySelectorAll('[data-tab]')) {
    const active = el.dataset.tab === name
    el.setAttribute('aria-pressed', active)
    $(el.dataset.tab).hidden = !active
  }
  if (name === 'events') $('log').scrollTop = $('log').scrollHeight
  if (name === 'changes' && run) act('diff').catch((e) => notice(e.message))
}
function select(id = '') {
  selected = id
  run = null
  $('create').hidden = !!id
  $('detail').hidden = !id
  document.body.classList.remove('queue')
  document.querySelector('main').scrollTop = 0
  list()
  stream?.close()
  $('log').replaceChildren()
  if (!id) return $('prompt').focus()
  for (const key of ['heading', 'gate', 'report', 'tasks', 'history', 'changes']) $(key).replaceChildren()
  $('gate').dataset.id = ''
  showTab('tasks')
  load().catch((e) => notice(e.message))
  stream = new EventSource('/api/events?run=' + id)
  stream.onmessage = (e) => {
    const event = JSON.parse(e.data),
      d = event.data,
      log = $('log')
    if (selected !== id) return
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40
    const line = document.createElement('div'),
      prefix = document.createElement('span')
    prefix.textContent =
      [date(event.time), d.task || d.stage, d.provider, event.type].filter(Boolean).join(' ') + '  '
    line.append(prefix, document.createTextNode(d.value || d.error || d.message || ''))
    log.append(line)
    if (log.childElementCount > 1000) log.firstChild.remove()
    if (stick) log.scrollTop = log.scrollHeight
    if (!['text', 'tool'].includes(event.type)) refresh()
  }
}
function dialog(title, fields, confirm, fn) {
  $('title').textContent = title
  $('fields').innerHTML = fields
  $('problem').textContent = ''
  $('confirm').textContent = confirm
  $('action').onsubmit = async (e) => {
    e.preventDefault()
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
async function act(action, task) {
  if (action === 'clear') {
    await api('/clear', { provider: task })
    return refresh()
  }
  if (!run) return
  const url = path(),
    gate = run.gates.at(-1)
  if (action === 'preflight') {
    await api(url + '/preflight')
    return notice('Preflight passed. No merge conflicts.')
  }
  if (action === 'diff') {
    const data = await api(url + '/diff')
    if (url === path()) showDiff(data)
    return
  }
  if (['resume', 'handoff', 'answer'].includes(action)) {
    const title = {
      resume: 'Follow up in the same session',
      handoff: 'Hand off to another provider',
      answer: 'Respond to ' + gate?.kind,
    }[action]
    const prev = run.attempts.findLast((a) => a.task === task)?.provider
    return dialog(
      title,
      (action === 'handoff'
        ? '<label>Provider<select name="provider"><option value="">Automatic</option>' +
          Object.keys(status.health)
            .filter((p) => p !== prev)
            .map((p) => '<option>' + p + '</option>')
            .join('') +
          '</select></label>'
        : '') + '<label>Message<textarea name="note" rows="5" required autofocus></textarea></label>',
      'Send',
      (data) =>
        action === 'answer'
          ? api(url + '/gate', { id: gate.id, answer: data.note })
          : api(url + '/' + action, { ...data, provider: data.provider || undefined, task }),
    )
  }
  const title = {
    abort: 'Abort this run?',
    reject: 'Reject and abort this run?',
    merge: 'Merge reviewed work into the workspace?',
    cleanup: 'Remove clean worktrees?',
    approve: 'Approve this plan?',
    skip: 'Keep branches separate?',
  }[action]
  dialog(
    title,
    action === 'cleanup'
      ? '<p>Unmerged branches will be kept. You can no longer resume tasks in removed worktrees.</p>'
      : '',
    'Confirm',
    () =>
      ['approve', 'reject', 'skip'].includes(action)
        ? api(url + '/gate', { id: gate.id, answer: action })
        : api(url + '/' + action, {}),
  )
}
$('cancel').onclick = () => $('dialog').close()
$('filter').onchange = list
$('new').onclick = () => select()
$('back').onclick = () => {
  document.body.classList.add('queue')
  $('new').focus()
}
$('doctor').onclick = () =>
  busy($('doctor'), async () => {
    await api('/doctor', {})
    await load()
    notice('Provider check complete')
  })
$('daemon').onclick = () =>
  dialog(
    'Local daemon',
    '<p>' +
      html(location.origin) +
      ' · PID ' +
      status?.pid +
      '</p><p>Stopping pauses active runs. Use pnpm orca start to reconnect.</p>' +
      '<label>Action<select name="action"><option value="restart">Restart and reload configuration</option><option value="stop">Stop daemon</option></select></label>',
    'Confirm',
    async ({ action }) => {
      await api('/' + action, {})
      if (action === 'stop') stream?.close()
      $('online').textContent = action === 'stop' ? 'Offline' : 'Starting'
      $('led').className = ''
    },
  )
document.addEventListener('click', (e) => {
  const el = e.target.closest('button')
  if (!el) return
  if (el.dataset.run) select(el.dataset.run)
  if (el.dataset.tab) showTab(el.dataset.tab)
  if (el.dataset.action) busy(el, () => act(el.dataset.action, el.dataset.task))
})
$('create').onsubmit = (e) => {
  e.preventDefault()
  busy($('launch'), async () => {
    const data = Object.fromEntries(new FormData($('create')))
    const r = await api('/runs', { ...data, fastPath: $('fast').checked, provider: data.provider || undefined })
    $('prompt').value = ''
    $('filter').value = ''
    select(r.id)
  })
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
      $('workspace').value = s.workspace
      $('fast').checked = s.fastPath
      if (s.allowFullAuto) $('permission').add(new Option('Full auto', 'full_auto'))
      $('permission').value = s.permission
      $('capacity').textContent = 'Up to ' + s.maxWorkers + ' workers'
    }
    await load()
  } catch {
    $('online').textContent = 'Offline'
    $('led').className = ''
  }
}
connect()
setInterval(connect, 5000)
