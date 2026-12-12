/* The panel's UI. Deliberately plain: every action is one fetch to the local
   server, which holds the admin token and forwards to the gate. */

const $ = (selector) => document.querySelector(selector)
const key = new URLSearchParams(location.search).get('k') || ''

const state = {
  kill: false,
  machines: [],
  blocked: [],
  filter: '',
  busy: false,
}

class PanelError extends Error {}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'x-panel-key': key, ...(options.body ? { 'content-type': 'application/json' } : {}) },
  })
  const text = await response.text()
  let body
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    throw new PanelError('the panel sent something that is not JSON')
  }
  if (!response.ok) throw new PanelError(body?.error?.message || `request failed (${response.status})`)
  return body
}

function toast(message) {
  const el = $('#toast')
  el.textContent = message
  el.classList.add('show')
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => el.classList.remove('show'), 2200)
}

function short(fingerprint) {
  return `${fingerprint.slice(0, 10)}…${fingerprint.slice(-4)}`
}

function when(at) {
  if (!at) return '—'
  const delta = Date.now() - at
  const minutes = Math.round(delta / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days} d ago`
  return new Date(at).toLocaleDateString()
}

function paintKill() {
  const hero = $('.hero')
  const control = $('#killSwitch')
  control.setAttribute('aria-checked', state.kill ? 'true' : 'false')
  hero.classList.toggle('on', state.kill)
  $('#killTitle').textContent = state.kill ? 'Paused' : 'Live'
  $('#killDetail').textContent = state.kill
    ? 'Every machine is refused, including yours.'
    : 'Everyone who is not blocked can run the build.'
}

function blockedFor(fingerprint) {
  return state.blocked.find((entry) => entry.fingerprint === fingerprint)
}

function paintMachines() {
  const body = $('#machineRows')
  body.innerHTML = ''

  const filter = state.filter.trim().toLowerCase()
  const rows = state.machines.filter((machine) => {
    if (!filter) return true
    const note = blockedFor(machine.fingerprint)?.note || ''
    return machine.fingerprint.toLowerCase().includes(filter) || note.toLowerCase().includes(filter)
  })

  $('#emptyMachines').classList.toggle('hide', rows.length > 0)
  $('#emptyMachines').textContent = state.machines.length
    ? 'No machine matches that filter.'
    : 'Nobody has run a build yet.'

  for (const machine of rows) {
    const blocked = blockedFor(machine.fingerprint)
    const row = document.createElement('tr')

    const id = document.createElement('td')
    id.innerHTML = '<span class="mono"></span>'
    id.querySelector('.mono').textContent = short(machine.fingerprint)
    id.title = machine.fingerprint
    row.appendChild(id)

    const runs = document.createElement('td')
    runs.className = 'dim mono'
    runs.textContent = String(machine.runs || 1)
    row.appendChild(runs)

    const seen = document.createElement('td')
    seen.className = 'dim'
    seen.textContent = when(machine.lastSeen)
    seen.title = machine.lastSeen ? new Date(machine.lastSeen).toLocaleString() : ''
    row.appendChild(seen)

    const version = document.createElement('td')
    version.className = 'dim mono'
    version.textContent = machine.version || '—'
    row.appendChild(version)

    const status = document.createElement('td')
    status.className = 'state'
    const pill = document.createElement('span')
    pill.className = `pill ${blocked ? 'bad' : 'ok'}`
    pill.textContent = blocked ? 'blocked' : 'allowed'
    status.appendChild(pill)
    row.appendChild(status)

    const actions = document.createElement('td')
    actions.className = 'actions'
    const toggle = document.createElement('button')
    toggle.className = `btn small ${blocked ? '' : 'danger'}`
    toggle.type = 'button'
    toggle.textContent = blocked ? 'Unblock' : 'Block'
    toggle.addEventListener('click', () => (blocked ? unblock(machine) : block(machine)))
    actions.appendChild(toggle)

    const forget = document.createElement('button')
    forget.className = 'btn small'
    forget.type = 'button'
    forget.textContent = 'Forget'
    forget.style.marginLeft = '6px'
    forget.addEventListener('click', () => forgetMachine(machine))
    actions.appendChild(forget)
    row.appendChild(actions)

    body.appendChild(row)
  }
}

function paintBlocked() {
  const list = $('#blockedList')
  list.innerHTML = ''
  if (!state.blocked.length) {
    const empty = document.createElement('li')
    empty.style.borderColor = 'var(--line1)'
    empty.style.background = 'var(--ink2)'
    empty.innerHTML = '<span class="grow dim">Nothing is blocked.</span>'
    list.appendChild(empty)
    return
  }
  for (const entry of state.blocked) {
    const item = document.createElement('li')

    const grow = document.createElement('div')
    grow.className = 'grow'
    const id = document.createElement('div')
    id.className = 'mono'
    id.textContent = short(entry.fingerprint)
    id.title = entry.fingerprint
    const note = document.createElement('div')
    note.className = 'note'
    note.textContent = entry.note || 'no note'
    grow.append(id, note)
    item.appendChild(grow)

    const stamp = document.createElement('div')
    stamp.className = 'when'
    stamp.textContent = when(entry.blockedAt)
    item.appendChild(stamp)

    const restore = document.createElement('button')
    restore.className = 'btn small'
    restore.type = 'button'
    restore.textContent = 'Unblock'
    restore.addEventListener('click', () => unblock(entry))
    item.appendChild(restore)

    list.appendChild(item)
  }
}

function paintGate() {
  $('#gateHost').textContent = state.gate || 'gate url unknown'
  $('#gateHost').title = state.gate || ''
}

function paintAll() {
  paintKill()
  paintMachines()
  paintBlocked()
  paintGate()
}

async function refresh({ quiet = false } = {}) {
  if (state.busy) return
  state.busy = true
  try {
    const data = await api('/api/state')
    state.kill = data.kill === true
    state.machines = Array.isArray(data.machines) ? data.machines : []
    state.blocked = Array.isArray(data.blocked) ? data.blocked : []
    state.gate = data.gate
    paintAll()
    if (!quiet) toast('Refreshed')
  } catch (error) {
    toast(error.message)
  } finally {
    state.busy = false
  }
}

async function toggleKill() {
  const next = !state.kill
  try {
    await api('/api/kill', { method: 'POST', body: JSON.stringify({ on: next }) })
    state.kill = next
    paintKill()
    toast(next ? 'Paused for everyone' : 'Everyone may run again')
    // The gate is authoritative; read it back so the panel never lies.
    setTimeout(() => refresh({ quiet: true }), 600)
  } catch (error) {
    toast(error.message)
  }
}

async function block(machine) {
  const note = prompt('Why is this machine being blocked? (optional)') ?? ''
  try {
    await api('/api/block', {
      method: 'POST',
      body: JSON.stringify({ fingerprint: machine.fingerprint, note }),
    })
    toast('Blocked')
    await refresh({ quiet: true })
  } catch (error) {
    toast(error.message)
  }
}

async function unblock(entry) {
  try {
    await api('/api/unblock', {
      method: 'POST',
      body: JSON.stringify({ fingerprint: entry.fingerprint }),
    })
    toast('Unblocked')
    await refresh({ quiet: true })
  } catch (error) {
    toast(error.message)
  }
}

async function forgetMachine(machine) {
  if (!confirm('Forget this machine? Its record and any block are both removed.')) return
  try {
    await api('/api/forget', {
      method: 'POST',
      body: JSON.stringify({ fingerprint: machine.fingerprint }),
    })
    toast('Forgotten')
    await refresh({ quiet: true })
  } catch (error) {
    toast(error.message)
  }
}

$('#killSwitch').addEventListener('click', toggleKill)
$('#refresh').addEventListener('click', () => refresh())
$('#filter').addEventListener('input', (event) => {
  state.filter = event.target.value
  paintMachines()
})
document.addEventListener('keydown', (event) => {
  if (event.key === 'r' && !event.metaKey && !event.ctrlKey && document.activeElement.tagName !== 'INPUT') {
    refresh()
  }
})

refresh({ quiet: true })
setInterval(() => refresh({ quiet: true }), 30000)
