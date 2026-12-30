const fileIcon =
  '<svg class="mention-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>'
const dirIcon =
  '<svg class="mention-icon is-dir" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h5l3 3h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>'

const MENTION_TOKEN_RE =
  /(^|[^a-zA-Z0-9._%+-])(@(?:\d+\/"[^"\r\n]+"|"[^"\r\n]+"|[^\s"'`<>|()[\]{},;，。！？、；：（）【】《》“”‘’]+))/g

function isWordBoundaryBeforeAt(text, atIndex) {
  return atIndex === 0 || !/[a-zA-Z0-9._%+-]/.test(text[atIndex - 1])
}

function escapeHtml(s) {
  return String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )
}

function isFileLikeToken(token, knownTokens) {
  if (knownTokens?.has(token)) return true
  if (token.includes('"')) return true
  const body = token.slice(1)
  if (/^\d+\//.test(body)) return true
  return body.includes('/') || (body.includes('.') && !/^[.,:;!?]+$/.test(body))
}

function stripTrailingPunct(token) {
  if (token.includes('"')) return token
  let out = token
  while (/[.,:;!?]$/.test(out) && out.length > 2) {
    out = out.slice(0, -1)
  }
  return out
}

export function extractPromptMentions(text, knownTokens = new Set()) {
  const src = String(text ?? '')
  const out = []
  const seen = new Set()
  if (!src.includes('@')) return out
  MENTION_TOKEN_RE.lastIndex = 0
  let m
  while ((m = MENTION_TOKEN_RE.exec(src))) {
    const raw = m[2]
    const clean = knownTokens.has(raw) ? raw : stripTrailingPunct(raw)
    if (!isFileLikeToken(clean, knownTokens)) continue
    if (seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

export function renderTextWithMentions(text, esc = escapeHtml) {
  const src = String(text ?? '')
  if (!src.includes('@')) return esc(src)
  let out = ''
  let last = 0
  MENTION_TOKEN_RE.lastIndex = 0
  let m
  while ((m = MENTION_TOKEN_RE.exec(src))) {
    const prefix = m[1]
    const raw = m[2]
    const tokenStart = m.index + prefix.length
    const clean = stripTrailingPunct(raw)
    if (!isFileLikeToken(clean)) continue
    out += esc(src.slice(last, tokenStart))
    out += '<span class="mention-chip is-inline">' + esc(clean) + '</span>'
    last = tokenStart + clean.length
  }
  out += esc(src.slice(last))
  return out
}

function findActiveTrigger(text, caret) {
  if (caret <= 0) return null
  let i = caret - 1
  while (i >= 0) {
    const ch = text[i]
    if (ch === '\n' || ch === '\r') return null
    if (ch === '@') {
      if (!isWordBoundaryBeforeAt(text, i)) return null
      const between = text.slice(i + 1, caret)
      // Allow quoted paths containing spaces: @"..." or @N/"..."
      const isQuoted = /^(?:\d+\/)?"[^"]*$/.test(between)
      if (!isQuoted && /\s/.test(between)) return null
      return {
        start: i,
        end: caret,
        query: between,
      }
    }
    i--
  }
  return null
}

function caretViewportRect(textarea, position) {
  const style = getComputedStyle(textarea)
  const mirror = document.createElement('div')
  const props = [
    'boxSizing',
    'width',
    'paddingTop',
    'paddingRight',
    'paddingBottom',
    'paddingLeft',
    'borderTopWidth',
    'borderRightWidth',
    'borderBottomWidth',
    'borderLeftWidth',
    'fontStyle',
    'fontVariant',
    'fontWeight',
    'fontSize',
    'fontFamily',
    'lineHeight',
    'letterSpacing',
    'wordSpacing',
    'textIndent',
    'textTransform',
    'whiteSpace',
    'overflowWrap',
    'wordBreak',
    'tabSize',
  ]
  mirror.style.position = 'fixed'
  mirror.style.visibility = 'hidden'
  mirror.style.pointerEvents = 'none'
  mirror.style.top = '-9999px'
  mirror.style.left = '-9999px'
  mirror.style.overflow = 'hidden'
  mirror.style.whiteSpace = 'pre-wrap'
  mirror.style.wordWrap = 'break-word'
  for (const prop of props) mirror.style[prop] = style[prop]

  const before = document.createTextNode(textarea.value.slice(0, position))
  const marker = document.createElement('span')
  marker.textContent = '\u200b'
  mirror.append(before, marker)
  document.body.append(mirror)

  const rect = textarea.getBoundingClientRect()
  const markerLeft = marker.offsetLeft
  const markerTop = marker.offsetTop
  const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.45 || 22
  mirror.remove()

  return {
    left: rect.left + markerLeft - textarea.scrollLeft,
    top: rect.top + markerTop - textarea.scrollTop,
    bottom: rect.top + markerTop - textarea.scrollTop + lineHeight,
    areaRect: rect,
  }
}

function highlightMatch(text, rawQuery) {
  const cleanQ = String(rawQuery ?? '')
    .trim()
    .replace(/^@/, '')
    .replace(/^"|"$/g, '')
    .replace(/^\d+\//, '')
    .split('/')
    .at(-1)
  if (!cleanQ) return escapeHtml(text)
  const lower = text.toLowerCase()
  const idx = lower.indexOf(cleanQ.toLowerCase())
  if (idx < 0) return escapeHtml(text)
  return (
    escapeHtml(text.slice(0, idx)) +
    '<mark class="mention-match">' +
    escapeHtml(text.slice(idx, idx + cleanQ.length)) +
    '</mark>' +
    escapeHtml(text.slice(idx + cleanQ.length))
  )
}

export function attachFileMentions(textarea, { api, getContext, onMentionsChange } = {}) {
  if (!textarea) return null
  const knownTokens = new Set()
  const listId = 'mention-list-' + Math.random().toString(36).slice(2, 9)

  const popover = document.createElement('div')
  popover.className = 'mention-popover'
  popover.hidden = true
  popover.innerHTML =
    '<div class="mention-head"><span class="mention-title">Workspace files</span><span class="mention-scope"></span></div>' +
    '<div class="mention-list" role="listbox" id="' +
    listId +
    '"></div>' +
    '<div class="mention-foot">↑↓ navigate · ↵ / Tab select · Esc close</div>'

  const mountTarget = textarea.closest('dialog') || document.body
  mountTarget.append(popover)

  const scopeEl = popover.querySelector('.mention-scope')
  const listEl = popover.querySelector('.mention-list')

  let activeTrigger = null
  let dismissedAt = -1
  let items = []
  let activeIndex = 0
  let requestSeq = 0
  let debounceTimer = null
  let lastCtxKey = ''
  let destroyed = false

  function emitMentions() {
    if (typeof onMentionsChange === 'function') {
      onMentionsChange(extractPromptMentions(textarea.value, knownTokens))
    }
  }

  function closePopover(markDismissed = false) {
    clearTimeout(debounceTimer)
    debounceTimer = null
    requestSeq++
    if (markDismissed && activeTrigger) dismissedAt = activeTrigger.start
    activeTrigger = null
    items = []
    activeIndex = 0
    popover.hidden = true
    textarea.removeAttribute('aria-expanded')
    textarea.removeAttribute('aria-controls')
    textarea.removeAttribute('aria-activedescendant')
  }

  function positionPopover() {
    if (popover.hidden) return
    const caret = textarea.selectionStart ?? textarea.value.length
    const pos = caretViewportRect(textarea, caret)
    const width = Math.min(460, Math.max(260, Math.min(window.innerWidth - 16, pos.areaRect.width)))
    popover.style.width = width + 'px'

    let left = pos.left
    if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8
    if (left < 8) left = 8

    const spaceBelow = window.innerHeight - pos.bottom - 10
    const height = popover.offsetHeight || 260
    const flip = spaceBelow < Math.min(height, 260) && pos.top > spaceBelow
    const top = flip ? Math.max(8, pos.top - height - 6) : Math.min(window.innerHeight - height - 8, pos.bottom + 6)

    popover.style.left = Math.round(left) + 'px'
    popover.style.top = Math.round(Math.max(8, top)) + 'px'
  }

  function renderItems(result, query) {
    if (destroyed || !activeTrigger) return
    items = Array.isArray(result?.items) ? result.items : []
    const folders = Array.isArray(result?.folders) ? result.folders : []
    const multi = folders.length > 1
    scopeEl.textContent = multi
      ? folders.length + ' folders'
      : folders[0]?.name || ''

    if (!items.length) {
      activeIndex = 0
      listEl.innerHTML = '<div class="mention-empty">No matching files in this workspace</div>'
      textarea.removeAttribute('aria-activedescendant')
    } else {
      activeIndex = Math.min(activeIndex, items.length - 1)
      listEl.innerHTML = items
        .map((item, i) => {
          const id = listId + '-opt-' + i
          const isSelected = i === activeIndex
          const displayName = item.name || item.path || '/'
          return (
            '<div class="mention-item' +
            (isSelected ? ' is-active' : '') +
            '" role="option" id="' +
            id +
            '" data-mention-idx="' +
            i +
            '" aria-selected="' +
            isSelected +
            '" title="' +
            escapeHtml(item.display) +
            '">' +
            (item.kind === 'dir' ? dirIcon : fileIcon) +
            '<div class="mention-main">' +
            '<span class="mention-name">' +
            highlightMatch(displayName, query) +
            (item.kind === 'dir' ? '/' : '') +
            '</span>' +
            (item.dir ? '<span class="mention-dir">' + escapeHtml(item.dir) + '</span>' : '') +
            '</div>' +
            (multi
              ? '<span class="mention-folder-tag">@' + escapeHtml(item.folder) + ' · ' + escapeHtml(item.folderName) + '</span>'
              : '') +
            (item.kind === 'dir' ? '<span class="mention-chevron" aria-hidden="true">›</span>' : '') +
            '</div>'
          )
        })
        .join('')
      const activeEl = listEl.querySelector('.mention-item.is-active')
      if (activeEl) textarea.setAttribute('aria-activedescendant', activeEl.id)
    }

    popover.hidden = false
    textarea.setAttribute('aria-expanded', 'true')
    textarea.setAttribute('aria-controls', listId)
    positionPopover()
  }

  function updateActive(nextIdx) {
    if (!items.length) return
    activeIndex = (nextIdx + items.length) % items.length
    const children = listEl.querySelectorAll('.mention-item')
    children.forEach((el, i) => {
      const selected = i === activeIndex
      el.classList.toggle('is-active', selected)
      el.setAttribute('aria-selected', String(selected))
      if (selected) {
        textarea.setAttribute('aria-activedescendant', el.id)
        el.scrollIntoView({ block: 'nearest' })
      }
    })
  }

  async function fetchSuggestions(query) {
    const ctx = typeof getContext === 'function' ? getContext() : null
    if (!ctx || (!ctx.run_id && !ctx.workspace_id && !ctx.workspace_path)) {
      closePopover()
      return
    }
    const ctxKey = JSON.stringify(ctx)
    lastCtxKey = ctxKey
    const seq = ++requestSeq
    try {
      const result = await api('/workspace-files', { ...ctx, query, limit: 30 })
      if (destroyed || seq !== requestSeq || !activeTrigger || lastCtxKey !== ctxKey) return
      renderItems(result, query)
    } catch {
      if (destroyed || seq !== requestSeq || !activeTrigger) return
      items = []
      listEl.innerHTML = '<div class="mention-empty">Unable to list files in this workspace</div>'
      popover.hidden = false
      positionPopover()
    }
  }

  function scheduleQuery(trigger, immediate = false) {
    clearTimeout(debounceTimer)
    const delay = immediate || !trigger.query || trigger.query.endsWith('/') ? 0 : 70
    if (delay === 0) {
      void fetchSuggestions(trigger.query)
    } else {
      debounceTimer = setTimeout(() => {
        void fetchSuggestions(trigger.query)
      }, delay)
    }
  }

  function syncTrigger(immediate = false) {
    if (destroyed) return
    if (document.activeElement !== textarea) return
    if (textarea.selectionStart !== textarea.selectionEnd) {
      closePopover()
      return
    }
    const caret = textarea.selectionStart
    const found = findActiveTrigger(textarea.value, caret)
    if (!found) {
      dismissedAt = -1
      if (activeTrigger) closePopover()
      return
    }
    if (found.start === dismissedAt) return
    const queryChanged = !activeTrigger || activeTrigger.query !== found.query || activeTrigger.start !== found.start
    activeTrigger = found
    if (queryChanged || immediate) {
      activeIndex = 0
      scheduleQuery(found, immediate)
    } else {
      positionPopover()
    }
  }

  function acceptItem(idx = activeIndex) {
    const item = items[idx]
    if (!item || !activeTrigger) return
    const val = textarea.value
    const before = val.slice(0, activeTrigger.start)
    const after = val.slice(activeTrigger.end)
    const isQuoted = item.token.includes('"')
    const drillDir = item.kind === 'dir' && !isQuoted
    const needsSpace = !drillDir && (!after || !/^\s/.test(after))
    const inserted = item.token + (needsSpace ? ' ' : '')
    const nextValue = before + inserted + after
    const nextCaret = before.length + inserted.length

    knownTokens.add(item.token)
    textarea.value = nextValue
    textarea.focus()
    textarea.setSelectionRange(nextCaret, nextCaret)
    dismissedAt = -1
    textarea.dispatchEvent(new Event('input', { bubbles: true }))

    if (drillDir) {
      activeTrigger = { start: before.length, end: nextCaret, query: item.token.slice(1) }
      activeIndex = 0
      scheduleQuery(activeTrigger, true)
    } else {
      closePopover()
    }
  }

  function onInput() {
    emitMentions()
    syncTrigger(false)
  }

  function onKeydown(e) {
    if (e.isComposing) return
    if (popover.hidden) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      e.stopPropagation()
      updateActive(activeIndex + 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      e.stopPropagation()
      updateActive(activeIndex - 1)
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.shiftKey)) {
      if (items.length) {
        e.preventDefault()
        e.stopPropagation()
        acceptItem(activeIndex)
      } else if (e.key === 'Tab') {
        closePopover(true)
      }
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      closePopover()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closePopover(true)
    }
  }

  function onClickOrKeyup(e) {
    if (e.type === 'keyup' && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) return
    syncTrigger(false)
  }

  function onBlur() {
    closePopover()
  }

  function onPopoverMouseDown(e) {
    const row = e.target.closest('.mention-item')
    if (!row) {
      e.preventDefault()
      return
    }
    e.preventDefault()
    acceptItem(Number(row.dataset.mentionIdx))
  }

  function onPopoverMouseMove(e) {
    const row = e.target.closest('.mention-item')
    if (!row) return
    const idx = Number(row.dataset.mentionIdx)
    if (Number.isInteger(idx) && idx !== activeIndex) updateActive(idx)
  }

  function onDocMouseDown(e) {
    if (popover.hidden) return
    if (e.target === textarea || popover.contains(e.target)) return
    closePopover()
  }

  function onScrollOrResize() {
    if (!popover.hidden) positionPopover()
  }

  textarea.addEventListener('input', onInput)
  textarea.addEventListener('keydown', onKeydown)
  textarea.addEventListener('keyup', onClickOrKeyup)
  textarea.addEventListener('click', onClickOrKeyup)
  textarea.addEventListener('blur', onBlur)
  textarea.addEventListener('scroll', onScrollOrResize)
  popover.addEventListener('mousedown', onPopoverMouseDown)
  popover.addEventListener('mousemove', onPopoverMouseMove)
  document.addEventListener('mousedown', onDocMouseDown)
  window.addEventListener('resize', onScrollOrResize)
  window.addEventListener('scroll', onScrollOrResize, true)

  return {
    trigger() {
      if (destroyed) return
      textarea.focus()
      const start = textarea.selectionStart ?? textarea.value.length
      const end = textarea.selectionEnd ?? start
      const val = textarea.value
      const before = val.slice(0, start)
      const after = val.slice(end)
      const insert = before && !/\s$/.test(before) ? ' @' : '@'
      const nextCaret = before.length + insert.length
      textarea.value = before + insert + after
      textarea.setSelectionRange(nextCaret, nextCaret)
      dismissedAt = -1
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      syncTrigger(true)
    },
    refresh() {
      lastCtxKey = ''
      if (!popover.hidden && activeTrigger) {
        activeIndex = 0
        scheduleQuery(activeTrigger, true)
      }
    },
    close() {
      closePopover()
    },
    getMentions() {
      return extractPromptMentions(textarea.value, knownTokens)
    },
    removeMention(token) {
      if (!token) return
      const val = textarea.value
      let next = val
      let idx = next.indexOf(token)
      while (idx >= 0) {
        const prev = idx === 0 ? '' : next[idx - 1]
        const end = idx + token.length
        const after = next[end] ?? ''
        const validPrev = idx === 0 || !/[a-zA-Z0-9._%+-]/.test(prev)
        const validAfter =
          !after || /[\s"'`<>|()[\]{},;，。！？、；：（）【】《》“”‘’.:!?]/.test(after)
        if (validPrev && validAfter) {
          const trimLeft = prev === ' ' && (after === ' ' || !after)
          const sliceStart = trimLeft ? idx - 1 : idx
          const sliceEnd = after === ' ' && prev !== ' ' ? end + 1 : end
          next = next.slice(0, sliceStart) + next.slice(sliceEnd)
          idx = next.indexOf(token, sliceStart)
        } else {
          idx = next.indexOf(token, end)
        }
      }
      if (next !== val) {
        knownTokens.delete(token)
        textarea.value = next
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
      }
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      closePopover()
      textarea.removeEventListener('input', onInput)
      textarea.removeEventListener('keydown', onKeydown)
      textarea.removeEventListener('keyup', onClickOrKeyup)
      textarea.removeEventListener('click', onClickOrKeyup)
      textarea.removeEventListener('blur', onBlur)
      textarea.removeEventListener('scroll', onScrollOrResize)
      popover.removeEventListener('mousedown', onPopoverMouseDown)
      popover.removeEventListener('mousemove', onPopoverMouseMove)
      document.removeEventListener('mousedown', onDocMouseDown)
      window.removeEventListener('resize', onScrollOrResize)
      window.removeEventListener('scroll', onScrollOrResize, true)
      popover.remove()
    },
  }
}
