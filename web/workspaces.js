const $ = (id) => document.getElementById(id)
export const folderName = (path) =>
  path
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .at(-1) || path
export const folderIcon =
  '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h5l3 3h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>'

export function workspaceControls({ api, dialog, onChange, onSave }) {
  const picker = $('workspace')
  const primary = $('primary-folder')
  let workspaces = []
  let root
  const current = () => workspaces.find((w) => w.id === picker.value)

  function select(id, path) {
    const w = workspaces.find((item) => item.id === id) ?? workspaces[0]
    if (!w) return
    picker.value = w.id
    const multi = w.folders.length > 1
    $('primary-field').hidden = !multi
    primary.replaceChildren(
      ...w.folders.map((dir) => {
        const name = folderName(dir)
        const unique = w.folders.filter((p) => folderName(p) === name).length === 1
        const opt = new Option(unique ? name : dir, dir)
        opt.title = dir
        return opt
      }),
    )
    primary.value = w.folders.includes(path) ? path : w.folders[0]
    primary.title = primary.value
    const paths = $('workspace-paths')
    paths.textContent = primary.value
    if (multi) {
      const rest = w.folders.filter((p) => p !== primary.value)
      const more = document.createElement('details')
      const summary = document.createElement('summary')
      summary.textContent = '+ ' + rest.length + ' more'
      more.append(summary)
      for (const dir of rest) {
        const row = document.createElement('div')
        row.textContent = dir
        more.append(row)
      }
      paths.append(more)
    }
    try {
      localStorage.setItem('orca.workspace', w.id)
      localStorage.setItem('orca.primary', primary.value)
    } catch {}
  }

  function sync(items, defaultPath) {
    root = defaultPath
    if (JSON.stringify(items) === JSON.stringify(workspaces)) return
    let id = picker.value
    let path = primary.value
    if (!id) {
      try {
        id = localStorage.getItem('orca.workspace')
        path = localStorage.getItem('orca.primary')
      } catch {}
    }
    workspaces = items
    picker.replaceChildren(
      ...items.map((w) => {
        const suffix = w.folders.length > 1 ? ' · ' + w.folders.length + ' folders' : ''
        const option = new Option(w.name + suffix, w.id)
        option.title = w.folders.join('\n')
        return option
      }),
    )
    select(id, path)
  }

  function edit(w) {
    dialog(
      w ? 'Edit workspace' : 'New workspace',
      `<label>Workspace name<input name="name" id="workspace-name" required maxlength="100" autocomplete="off" placeholder="Project name" /></label>
       <div class="row folder-label"><strong>Folders</strong>
         <button type="button" id="add-folder" class="link-btn">＋ Add folder</button>
       </div>
       <div id="workspace-folders"></div>
       <small>The first folder is the default. Each task runs in one folder.</small>`,
      w ? 'Save changes' : 'Create workspace',
      async ({ name }) => {
        const folders = [...$('workspace-folders').querySelectorAll('input')].map((el) => el.value.trim())
        const saved = await api('/workspaces' + (w ? '/' + w.id : ''), { name, folders })
        const items = w ? workspaces.map((item) => (item.id === saved.id ? saved : item)) : [...workspaces, saved]
        sync(items, root)
        select(saved.id, w ? primary.value : undefined)
        onSave(saved, items)
      },
    )
    $('workspace-name').value = w?.name ?? ''
    const clearError = () => {
      $('problem').textContent = ''
    }
    $('workspace-name').oninput = clearError
    const rows = $('workspace-folders')
    rows.oninput = clearError
    function add(dir) {
      const row = document.createElement('div')
      row.className = 'folder-row'
      row.innerHTML = `<input required autocomplete="off" spellcheck="false" aria-label="Folder path" placeholder="Absolute folder path" />
        <button type="button" class="browse">Browse</button>
        <button type="button" class="remove-folder ghost-btn" title="Remove folder" aria-label="Remove folder">×</button>`
      const input = row.querySelector('input')
      input.value = dir
      row.querySelector('.browse').onclick = () => browse(input)
      row.querySelector('.remove-folder').onclick = () => {
        const next = row.nextElementSibling || row.previousElementSibling
        row.remove()
        clearError()
        next?.querySelector('input').focus()
      }
      rows.append(row)
      return input
    }
    for (const path of w?.folders ?? ['']) add(path)
    $('add-folder').onclick = () => add('').focus()
    $('workspace-name').focus()
  }

  const browser = $('folder-dialog')
  const location = $('folder-location')
  let request = 0
  function browse(input) {
    async function open(path) {
      const version = ++request
      $('folder-error').textContent = ''
      $('folder-choose').disabled = true
      $('folder-up').disabled = true
      $('folder-entries').replaceChildren()
      location.value = path ?? ''
      try {
        const result = await api('/folders', { path })
        if (version !== request) return
        location.value = result.path
        $('folder-up').disabled = !result.parent
        $('folder-up').onclick = () => open(result.parent)
        $('folder-choose').disabled = false
        for (const folder of result.folders) {
          const button = document.createElement('button')
          button.type = 'button'
          button.innerHTML = folderIcon
          button.append(folderName(folder))
          button.onclick = () => open(folder)
          $('folder-entries').append(button)
        }
        if (!result.folders.length) $('folder-entries').textContent = 'No subfolders'
        $('folder-entries').scrollTop = 0
      } catch (e) {
        if (version === request) $('folder-error').textContent = e.message
      }
    }
    $('folder-home').onclick = () => open()
    $('folder-root').onclick = () => open(root)
    $('navigate-folder').onsubmit = (e) => {
      e.preventDefault()
      open(location.value.trim())
    }
    location.oninput = () => {
      request++
      $('folder-choose').disabled = true
    }
    $('folder-choose').onclick = () => {
      input.value = location.value
      input.dispatchEvent(new Event('input', { bubbles: true }))
      browser.close()
      input.focus()
    }
    $('folder-cancel').onclick = () => browser.close()
    browser.showModal()
    open(input.value.trim() || primary.value || root)
  }

  picker.onchange = () => {
    select(picker.value)
    onChange(picker.value)
  }
  primary.onchange = () => select(picker.value, primary.value)
  $('edit-workspace').onclick = () => edit(current())
  $('add-workspace').onclick = $('new-workspace').onclick = () => edit()
  return { select, sync }
}
