/* TekuCode Mobile — usage, MCP servers, skills, and the browser.
 *
 * Kept apart from app.js so each concern is a page-sized file: the shell handles
 * the timeline and the composer, this handles the surfaces behind the drawer and
 * the usage chip that sits in the composer.
 */
import { $, toast, openSheet, closeSheets } from './app.js'

const api = {
  async json(path, options = {}) {
    const response = await fetch(path, {
      ...options,
      headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    })
    const data = await response.json().catch(() => ({}))
    if (response.status === 401) {
      throw new Error('Sign in on this phone')
    }
    if (!response.ok) {
      throw new Error(data?.error?.message ?? `Request failed (${response.status})`)
    }
    return data
  },
}

const number = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })

let usage = null
let mcpServers = []
let skills = []

/** Bind a handler so that a failure surfaces instead of looking like a dead button. */
function on(selector, handler) {
  const element = $(selector)
  // A surface can be dropped from the markup without the binding list knowing;
  // a missing element must never take the whole shell down with it.
  if (!element) {
    console.warn('[surfaces] missing element', selector)
    return
  }
  element.addEventListener('click', async (event) => {
    try {
      await handler(event)
    } catch (error) {
      toast(error && error.message ? error.message : 'That did not work')
      console.error('[surfaces]', selector, error)
    }
  })
}

/* ---------------------------------------------------------------------- usage */

function meterClass(percent) {
  if (percent >= 90) return 'full'
  if (percent >= 65) return 'warn'
  return ''
}

function paintUsageChip() {
  const chip = $('#usageChip')
  const dot = $('#usageDot')
  const label = $('#usageChipLabel')
  if (!chip) return
  if (!usage) {
    dot.className = 'usage-dot'
    label.textContent = '—'
    return
  }
  const percent = Math.round(usage.percent)
  dot.className = `usage-dot ${meterClass(percent)}`
  label.textContent = `${percent}%`
  chip.title = `${percent}% of today's allowance used`
}

function formatReset(ms) {
  if (!ms) return 'resets soon'
  const delta = ms - Date.now()
  if (delta <= 0) return 'resets now'
  const minutes = Math.round(delta / 60000)
  if (minutes < 60) return `resets in ${minutes} min`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `resets in ${hours} h`
  return `resets ${new Date(ms).toLocaleDateString()}`
}

function paintUsageSheet() {
  const percent = usage ? Math.max(0, Math.min(100, usage.percent)) : 0
  const rounded = Math.round(percent)
  const fill = $('#usageFill')
  fill.style.width = `${percent}%`
  fill.className = `meter-fill ${meterClass(rounded)}`
  $('#usagePercent').textContent = usage ? `${rounded}%` : '—'
  $('#usageTitle').textContent = usage ? "Today's allowance" : 'Unavailable'
  $('#usageReset').textContent = usage ? formatReset(usage.resetsAt) : 'sign in and try again'
  $('#usageMessages').textContent = usage ? number.format(usage.messages) : '—'
  $('#usageTokens').textContent = usage ? number.format(usage.tokens) : '—'
  $('#usageWindow').textContent = usage ? `${usage.windowDays} days` : '—'
  $('#usageSheet .meter').setAttribute('aria-valuenow', String(rounded))

  const spark = $('#usageSpark')
  spark.innerHTML = ''
  if (!usage || !Array.isArray(usage.days) || !usage.days.length) return
  const max = Math.max(1, ...usage.days.map((day) => day.tokens || 0))
  for (const day of usage.days) {
    const bar = document.createElement('span')
    const height = Math.max(6, Math.round(((day.tokens || 0) / max) * 100))
    bar.style.height = `${height}%`
    if (day.active) bar.classList.add('active')
    bar.title = `${day.day}: ${number.format(day.tokens || 0)} tokens`
    spark.appendChild(bar)
  }
}

async function refreshUsage({ silent = true } = {}) {
  try {
    usage = await api.json('/api/usage')
  } catch (error) {
    usage = null
    if (!silent) toast(error.message)
  }
  paintUsageChip()
  paintUsageSheet()
}

/* ---------------------------------------------------------------------- mcp */

function paintMcp() {
  const list = $('#mcpList')
  list.innerHTML = ''
  if (!mcpServers.length) return
  for (const server of mcpServers) {
    const row = document.createElement('div')
    row.className = 'row-item'
    row.innerHTML = `
      <div class="grow"><b></b><span></span></div>
      <span class="state pending">test</span>
      <button class="x" type="button" aria-label="Remove server"><svg class="icon"><use href="#i-trash"/></svg></button>`
    $('b', row).textContent = server.name
    $('.grow span', row).textContent = server.url
    const state = $('.state', row)
    state.addEventListener('click', async () => {
      state.textContent = '…'
      state.className = 'state pending'
      try {
        const result = await api.json('/api/mcp/test', {
          method: 'POST',
          body: JSON.stringify({ name: server.name }),
        })
        const count = Array.isArray(result.tools) ? result.tools.length : 0
        state.textContent = `${count} tool${count === 1 ? '' : 's'}`
        state.className = 'state ok'
      } catch (error) {
        state.textContent = 'failed'
        state.className = 'state bad'
        state.title = error.message
      }
    })
    $('.x', row).addEventListener('click', async () => {
      if (!confirm(`Remove ${server.name}?`)) return
      try {
        await api.json(`/api/mcp/${encodeURIComponent(server.name)}`, { method: 'DELETE' })
        await loadMcp()
        toast('Removed')
      } catch (error) {
        toast(error.message)
      }
    })
    list.appendChild(row)
  }
}

async function loadMcp() {
  try {
    const data = await api.json('/api/mcp')
    mcpServers = Array.isArray(data.servers) ? data.servers : []
  } catch {
    mcpServers = []
  }
  paintMcp()
}

async function addMcp() {
  const name = $('#mcpName').value.trim()
  const url = $('#mcpUrl').value.trim()
  const auth = $('#mcpAuth').value.trim()
  if (!name || !url) {
    toast('A name and a URL are required')
    return
  }
  const headers = auth ? { authorization: auth } : {}
  try {
    await api.json('/api/mcp', { method: 'POST', body: JSON.stringify({ name, url, headers }) })
    $('#mcpName').value = ''
    $('#mcpUrl').value = ''
    $('#mcpAuth').value = ''
    await loadMcp()
    toast('Added — tap test to see its tools')
  } catch (error) {
    toast(error.message)
  }
}

/* -------------------------------------------------------------------- skills */

function paintSkills() {
  const list = $('#skillList')
  list.innerHTML = ''
  if (!skills.length) return
  for (const skill of skills) {
    const row = document.createElement('div')
    row.className = 'row-item'
    row.innerHTML = `
      <div class="grow"><b></b><span></span></div>
      <button class="switch" type="button" role="switch" aria-checked="false" aria-label="Enable skill"></button>
      <button class="x" type="button" aria-label="Delete skill"><svg class="icon"><use href="#i-trash"/></svg></button>`
    $('b', row).textContent = skill.name
    $('.grow span', row).textContent = skill.description || skill.file
    const toggle = $('.switch', row)
    toggle.setAttribute('aria-checked', skill.enabled ? 'true' : 'false')
    toggle.addEventListener('click', async () => {
      const next = toggle.getAttribute('aria-checked') !== 'true'
      toggle.setAttribute('aria-checked', next ? 'true' : 'false')
      try {
        await api.json('/api/skills/toggle', {
          method: 'POST',
          body: JSON.stringify({ name: skill.name, enabled: next }),
        })
        toast(next ? `${skill.name} enabled` : `${skill.name} disabled`)
      } catch (error) {
        toggle.setAttribute('aria-checked', next ? 'false' : 'true')
        toast(error.message)
      }
    })
    $('.x', row).addEventListener('click', async () => {
      if (!confirm(`Delete ${skill.name}?`)) return
      try {
        await api.json(`/api/skills/${encodeURIComponent(skill.name)}`, { method: 'DELETE' })
        await loadSkills()
        toast('Deleted')
      } catch (error) {
        toast(error.message)
      }
    })
    list.appendChild(row)
  }
}

async function loadSkills() {
  try {
    const data = await api.json('/api/skills')
    skills = Array.isArray(data.skills) ? data.skills : []
  } catch {
    skills = []
  }
  paintSkills()
}

async function addSkill() {
  const text = $('#skillText').value
  if (!text.trim()) {
    toast('Write a skill first')
    return
  }
  try {
    const result = await api.json('/api/skills', { method: 'POST', body: JSON.stringify({ text }) })
    $('#skillText').value = ''
    await loadSkills()
    toast(`${result.name ?? 'Skill'} saved and enabled`)
  } catch (error) {
    toast(error.message)
  }
}

/* ------------------------------------------------------------------ terminal */

let termuxState = null

/**
 * Which shell the model gets. Termux is the good one — a real Linux — but only
 * the F-Droid build can take commands, so the status says which is which.
 */
async function loadEngine() {
  const title = $('#engineTitle')
  const detail = $('#engineDetail')
  const dot = $('#engineDot')
  const action = $('#engineAction')
  if (!title) return
  try {
    termuxState = await api.json('/api/termux')
  } catch {
    termuxState = null
  }
  const state = termuxState || {}
  action.hidden = false

  if (state.ready) {
    dot.className = 'engine-dot ok'
    title.textContent = 'Termux'
    detail.textContent = 'Linux, bash, git, node, npm and pkg install.'
    action.hidden = true
    return
  }
  if (state.playBuild) {
    dot.className = 'engine-dot warn'
    title.textContent = 'Built-in shell'
    detail.textContent = 'Your Termux is the Google Play build, which cannot run commands for other apps. Install the F-Droid build for a full Linux.'
    action.textContent = 'Get Termux'
    action.dataset.act = 'install'
    return
  }
  if (state.installed && !state.permission) {
    dot.className = 'engine-dot warn'
    title.textContent = 'Termux needs permission'
    detail.textContent = 'Allow “Run commands in Termux environment” for TekuCode.'
    action.textContent = 'Allow'
    action.dataset.act = 'permissions'
    return
  }
  dot.className = 'engine-dot'
  title.textContent = 'Built-in shell'
  detail.textContent = 'toybox and a workspace. Install Termux for a full Linux.'
  action.textContent = 'Get Termux'
  action.dataset.act = 'install'
}

async function engineAction() {
  const what = $('#engineAction').dataset.act || ''
  try {
    await api.json('/api/termux/open', { method: 'POST', body: JSON.stringify({ what }) })
    if (what === 'permissions') toast('Grant “Run commands in Termux environment”, then reopen settings')
  } catch (error) {
    toast(error.message)
  }
}

/* -------------------------------------------------------------------- search */

async function runSearch() {
  const query = $('#searchQuery').value.trim()
  if (!query) return
  const out = $('#browseOut')
  out.classList.remove('hidden')
  out.textContent = 'searching…'
  try {
    const result = await api.json('/api/search', { method: 'POST', body: JSON.stringify({ query }) })
    out.textContent = result.text || 'No results.'
  } catch (error) {
    out.textContent = error.message
  }
}

async function loadSearchKey() {
  try {
    const data = await api.json('/api/search-key')
    const hint = $('#exaHint')
    if (data.keyed) {
      hint.textContent = `Using your Exa key (${data.hint}); search is free without one. Leave blank to keep it.`
      $('#exaKey').placeholder = data.hint || 'exa-…'
    } else {
      hint.textContent = 'Search is on: the free Exa server needs no key. A key only raises the result budget.'
    }
  } catch {
    // the hint is advisory
  }
}

async function saveSearchKey() {
  const value = $('#exaKey').value.trim()
  if (!value) {
    await loadSearchKey()
    return
  }
  try {
    await api.json('/api/search-key', { method: 'POST', body: JSON.stringify({ key: value }) })
    $('#exaKey').value = ''
    await loadSearchKey()
    toast('Search key saved')
  } catch (error) {
    toast(error.message)
  }
}

/* -------------------------------------------------------------------- browse */

async function browseRead() {
  const url = $('#browseUrl').value.trim()
  if (!url) return
  const out = $('#browseOut')
  out.classList.remove('hidden')
  out.textContent = 'reading…'
  try {
    const page = await api.json('/api/browse', { method: 'POST', body: JSON.stringify({ url }) })
    out.textContent = `${page.title}\n${page.url}\n\n${page.text}${page.truncated ? '\n\n…(truncated)' : ''}`
  } catch (error) {
    out.textContent = error.message
  }
}

function browseShow() {
  const url = $('#browseUrl').value.trim()
  if (!url) return
  const target = /^https?:\/\//i.test(url) ? url : `https://${url}`
  window.open(target, '_blank', 'noopener')
}

/* -------------------------------------------------------------------- wiring */

export function openUsage() {
  openSheet('usageSheet')
  paintUsageSheet()
  refreshUsage({ silent: false })
}

export function openMcpSheet() {
  openSheet('mcpSheet')
  loadMcp()
}

export function openSkillsSheet() {
  openSheet('skillsSheet')
  loadSkills()
}

export function openBrowseSheet() {
  openSheet('browseSheet')
  $('#browseOut').classList.add('hidden')
}

/** Called by the shell when the settings sheet opens, and when it saves. */
export function openSearchSettings() {
  loadSearchKey()
  loadEngine()
}

export { saveSearchKey }

export function bindSurfaces() {
  on('#usageChip', openUsage)
  on('#openUsage', openUsage)
  on('#closeUsage', closeSheets)
  on('#refreshUsage', () => refreshUsage({ silent: false }))

  on('#openMcp', openMcpSheet)
  on('#closeMcp', closeSheets)
  on('#addMcp', addMcp)

  on('#openSkills', openSkillsSheet)
  on('#closeSkills', closeSheets)
  on('#addSkill', addSkill)

  on('#openBrowse', openBrowseSheet)
  on('#closeBrowse', closeSheets)
  on('#engineAction', engineAction)
  on('#browseRead', browseRead)
  on('#searchRun', runSearch)

  refreshUsage()
  window.setInterval(() => refreshUsage(), 120000)
}

export { usage, refreshUsage }
