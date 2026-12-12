/* TekuCode Mobile — the phone UI.
 * Vanilla ES modules on purpose: the server serves this straight from the
 * phone, so there is no build step and no toolchain between the tap and the
 * request. Everything the UI needs lives in /api/* on loopback.
 */
import { bindSurfaces, openSearchSettings, saveSearchKey, refreshUsage } from './surfaces.js'

/** The meter belongs to the account, so it is read again after signing in. */
function refreshUsageAfterLogin() {
  refreshUsage({ silent: true })
}

export const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]

const LS = {
  chats: 'teku.chats.v1',
  active: 'teku.active.v1',
  model: 'teku.model.v1',
  system: 'teku.system.v1',
  maxTokens: 'teku.maxTokens.v1',
}

const SUGGESTIONS = [
  'Explain this error message',
  'Write a Python script that renames files',
  'Review my API design',
  'Plan a weekend project',
]

const state = {
  server: null,
  models: [],
  defaultModel: null,
  model: null,
  chats: [],
  activeId: null,
  streaming: false,
  abort: null,
  pinned: true,
  login: null,
  loginTimer: null,
  install: null,
  settings: {
    system: '',
    maxTokens: 8192,
  },
}

/* ------------------------------------------------------------------ storage */

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) : fallback
  } catch {
    return fallback
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // storage full: drop the oldest chats and try once more
    state.chats = state.chats.slice(0, 12)
    try {
      localStorage.setItem(key, JSON.stringify(value))
    } catch {
      toast('Storage is full — delete an old chat')
    }
  }
}

function loadLocal() {
  state.chats = readJson(LS.chats, [])
  state.activeId = localStorage.getItem(LS.active) || null
  state.model = localStorage.getItem(LS.model) || null
  state.settings.system = localStorage.getItem(LS.system) || ''
  const tokens = Number(localStorage.getItem(LS.maxTokens))
  if (Number.isFinite(tokens) && tokens >= 256) state.settings.maxTokens = tokens
}

function persistChats() {
  state.chats.sort((a, b) => b.updatedAt - a.updatedAt)
  writeJson(LS.chats, state.chats.slice(0, 40))
  if (state.activeId) localStorage.setItem(LS.active, state.activeId)
}

/* --------------------------------------------------------------------- http */

class ApiError extends Error {
  constructor(message, status, code) {
    super(message)
    this.status = status
    this.code = code
  }
}

async function json(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  })
  if (response.status === 401) {
    recoverSession()
    throw new ApiError('Sign in on this phone', 401, 'authentication_required')
  }
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new ApiError(data?.error?.message ?? `Request failed (${response.status})`, response.status, data?.error?.code)
  }
  return data
}

let recovered = false
function recoverSession() {
  if (recovered) return
  recovered = true
  toast('Session expired — reloading')
  setTimeout(() => location.reload(), 700)
}

/* --------------------------------------------------------------------- boot */

async function boot() {
  loadLocal()
  renderChatList()
  try {
    const status = await json('/api/status')
    state.server = status
    if (status.signedIn) {
      await enterApp()
    } else {
      showLogin()
    }
  } catch (error) {
    if (error.status === 401) return
    showOffline(error)
  } finally {
    $('#boot').classList.add('done')
    setTimeout(() => $('#boot').remove(), 300)
  }
}

async function enterApp() {
  hideLogin()
  $('#app').classList.remove('hidden')
  updateAccount()
  await loadModels()
  refreshUsageAfterLogin()
  pickActiveChat()
  renderAll()
  paintModel()
}

function showOffline(error) {
  $('#boot').remove()
  showLogin()
  $('#loginStatus').textContent = `Can't reach the phone server (${error.message}). Is the terminal still running?`
}

function showLogin() {
  $('#app').classList.add('hidden')
  $('#login').classList.remove('hidden')
  $('#boot').classList.add('done')
}

function hideLogin() {
  $('#login').classList.add('hidden')
  stopLoginPolling()
}

/* -------------------------------------------------------------------- login */

async function startLogin() {
  const button = $('#startLogin')
  button.disabled = true
  button.textContent = 'Starting…'
  try {
    const flow = await json('/api/login/start', { method: 'POST', body: '{}' })
    state.login = flow
    $('#userCode').textContent = flow.userCode
    $('#codeCard').classList.remove('hidden')
    $('#loginCard').classList.add('hidden')
    $('#codeStatus').innerHTML = '<span class="spin"></span> waiting for approval…'
    pollLogin(flow.id)
    openVerify()
  } catch (error) {
    $('#loginStatus').textContent = error.message
    button.disabled = false
    button.textContent = 'Continue with Freecode'
  }
}

function openVerify() {
  if (!state.login?.url) return
  // A real anchor with target=_blank keeps the app alive even when the
  // standalone webview refuses a scripted window.open.
  const link = document.createElement('a')
  link.href = state.login.url
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

function stopLoginPolling() {
  if (state.loginTimer) clearTimeout(state.loginTimer)
  state.loginTimer = null
}

async function pollLogin(id) {
  stopLoginPolling()
  try {
    const result = await fetch(`/api/login/${id}`).then((r) => r.json())
    if (result.status === 'authenticated') {
      fetch(`/api/login/${id}`, { method: 'DELETE' }).catch(() => {})
      state.login = null
      state.server = await json('/api/status')
      await enterApp()
      toast(`Signed in${result.user?.email ? ` as ${result.user.email}` : ''}`)
      return
    }
    if (result.status === 'denied') {
      loginFailed('The request was denied in the browser.')
      return
    }
    if (result.status === 'expired') {
      loginFailed('The code expired.')
      return
    }
    if (result.status === 'failed') {
      loginFailed(result.error ?? 'Sign-in failed.')
      return
    }
    state.loginTimer = setTimeout(() => pollLogin(id), 2000)
  } catch {
    state.loginTimer = setTimeout(() => pollLogin(id), 3000)
  }
}

function loginFailed(message) {
  stopLoginPolling()
  $('#codeStatus').innerHTML = ''
  $('#codeStatus').textContent = message
  const retry = document.createElement('button')
  retry.className = 'btn ghost'
  retry.type = 'button'
  retry.textContent = 'Try again'
  retry.addEventListener('click', () => {
    $('#codeCard').classList.add('hidden')
    $('#loginCard').classList.remove('hidden')
    $('#startLogin').disabled = false
    $('#startLogin').textContent = 'Continue with Freecode'
    $('#loginStatus').textContent = ''
  })
  $('#codeStatus').appendChild(retry)
}

async function signOut() {
  if (!confirm('Sign out and remove the credential from this phone?')) return
  try {
    await json('/api/logout', { method: 'POST', body: '{}' })
  } catch {
    // fall through to the login screen regardless
  }
  closeDrawer()
  state.server = { signedIn: false }
  showLogin()
  $('#loginCard').classList.remove('hidden')
  $('#codeCard').classList.add('hidden')
}

/* ------------------------------------------------------------------- models */

async function loadModels() {
  try {
    const catalogue = await json('/api/models')
    state.models = Array.isArray(catalogue.models) ? catalogue.models : []
    state.defaultModel = catalogue.defaultModel ?? state.models[0]?.id ?? null
  } catch (error) {
    state.models = state.models.length ? state.models : [{ id: 'free', label: 'Free' }]
    state.defaultModel = state.defaultModel ?? state.models[0].id
    if (error.status !== 401) toast(error.message)
  }
  if (!state.models.length) {
    state.models = [{ id: 'free', label: 'Free' }]
    state.defaultModel = 'free'
  }
  const known = state.models.some((entry) => (entry.id ?? entry.model) === state.model)
  if (!known) state.model = state.defaultModel
  renderModels()
}

function modelLabel(entry) {
  return entry?.label ?? entry?.name ?? entry?.id ?? entry?.model ?? 'model'
}

function paintModel() {
  const entry = state.models.find((item) => (item.id ?? item.model) === state.model)
  $('#modelLabel').textContent = entry ? modelLabel(entry) : state.model ?? 'model'
  $('#srvVersion').textContent = state.server?.version ?? '—'
  $('#srvNode').textContent = state.server?.node ?? '—'
  $('#srvPlatform').textContent = state.server ? `${state.server.platform}/${state.server.arch}` : '—'
  $('#srvUrl').textContent = location.origin
  $('#aboutVersion').textContent = `TekuCode Mobile ${state.server?.version ?? ''} · ${location.origin}`
  const chat = activeChat()
  $('#sessionTitle').textContent = chat?.messages.length ? chat.title || chatTitle(chat) : 'New session'
}

function renderModels() {
  const list = $('#modelList')
  list.innerHTML = ''
  for (const entry of state.models) {
    const id = entry.id ?? entry.model
    const button = document.createElement('button')
    button.className = `option${id === state.model ? ' active' : ''}`
    button.type = 'button'
    button.innerHTML = `
      <span class="radio"></span>
      <span class="meta"><b></b><span></span></span>`
    $('b', button).textContent = modelLabel(entry)
    $('.meta span', button).textContent = id
    button.addEventListener('click', () => chooseModel(id))
    list.appendChild(button)
  }
}

function chooseModel(id) {
  state.model = id
  localStorage.setItem(LS.model, id)
  const chat = activeChat()
  if (chat && !chat.messages.length) chat.model = id
  renderModels()
  paintModel()
  closeSheets()
}

/* -------------------------------------------------------------------- chats */

function activeChat() {
  return state.chats.find((chat) => chat.id === state.activeId)
}

function pickActiveChat() {
  if (state.activeId && activeChat()) return
  const first = state.chats[0]
  state.activeId = first?.id ?? null
  if (!state.activeId) newChat({ toastIt: false })
}

function newChat({ toastIt = true } = {}) {
  if (state.streaming) stopStream()
  const chat = {
    id: `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    title: 'New chat',
    model: state.model ?? state.defaultModel ?? 'free',
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  state.chats.unshift(chat)
  state.activeId = chat.id
  persistChats()
  renderChatList()
  renderAll()
  closeDrawer()
  if (toastIt) $('#input').focus()
}

function chooseChat(id) {
  if (state.streaming) stopStream()
  state.activeId = id
  localStorage.setItem(LS.active, id)
  renderChatList()
  renderAll()
  closeDrawer()
}

function deleteChat(id) {
  const chat = state.chats.find((item) => item.id === id)
  if (!chat) return
  if (!confirm(`Delete "${chat.title}"?`)) return
  state.chats = state.chats.filter((item) => item.id !== id)
  if (state.activeId === id) {
    state.activeId = state.chats[0]?.id ?? null
    if (!state.activeId) newChat({ toastIt: false })
  }
  persistChats()
  renderChatList()
  renderAll()
}

function chatTitle(chat) {
  const first = chat.messages.find((message) => message.role === 'user' && message.content)
  if (!first) return 'New chat'
  return first.content.replace(/\s+/g, ' ').trim().slice(0, 44) || 'New chat'
}

function renderChatList() {
  const list = $('#chatList')
  list.innerHTML = ''
  if (!state.chats.length) {
    const empty = document.createElement('div')
    empty.className = 'chat-group'
    empty.textContent = 'No chats yet'
    list.appendChild(empty)
    return
  }
  const groups = new Map()
  for (const chat of state.chats) {
    const group = groupLabel(chat.updatedAt)
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push(chat)
  }
  for (const [group, chats] of groups) {
    const heading = document.createElement('div')
    heading.className = 'chat-group'
    heading.textContent = group
    list.appendChild(heading)
    for (const chat of chats) {
      const item = document.createElement('div')
      item.className = `chat-item${chat.id === state.activeId ? ' active' : ''}`
      item.innerHTML = `<span class="t"></span><button class="x" type="button" aria-label="Delete chat"><svg class="icon"><use href="#i-trash"/></svg></button>`
      const label = $('.t', item)
      label.textContent = chat.title || 'New chat'
      label.addEventListener('click', () => chooseChat(chat.id))
      $('.x', item).addEventListener('click', (event) => {
        event.stopPropagation()
        deleteChat(chat.id)
      })
      list.appendChild(item)
    }
  }
}

function groupLabel(timestamp) {
  const day = 24 * 60 * 60 * 1000
  const now = new Date()
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (timestamp >= start) return 'Today'
  if (timestamp >= start - day) return 'Yesterday'
  if (timestamp >= start - 7 * day) return 'Previous 7 days'
  return 'Older'
}

/* ----------------------------------------------------------------- rendering */

function renderAll() {
  const area = $('#messages')
  area.innerHTML = ''
  const chat = activeChat()
  const empty = $('#empty')
  const scroller = scrollArea()
  if (!chat || !chat.messages.length) {
    empty.classList.remove('hidden')
    area.classList.add('hidden')
    scroller.classList.remove('has-messages')
    paintModel()
    return
  }
  empty.classList.add('hidden')
  area.classList.remove('hidden')
  scroller.classList.add('has-messages')
  for (const message of chat.messages) area.appendChild(messageNode(message))
  paintModel()
  requestAnimationFrame(() => scrollToBottom(true))
}

function messageNode(message) {
  if (message.role === 'user') {
    const wrap = document.createElement('div')
    wrap.className = 'msg user'
    const bubble = document.createElement('div')
    bubble.className = 'bubble'
    bubble.textContent = message.content
    wrap.appendChild(bubble)
    return wrap
  }

  const wrap = document.createElement('div')
  wrap.className = 'msg assistant'
  wrap.dataset.id = message.id ?? ''
  wrap.innerHTML = `
    <div class="who"><svg class="mark"><use href="#mark"/></svg><span class="tag">TekuCode</span></div>
    <div class="tool-slot"></div>
    <div class="thinking-slot"></div>
    <div class="md"></div>
    <div class="error-slot"></div>
    <div class="msg-actions"><button type="button" data-copy-message><svg class="icon"><use href="#i-copy"/></svg>Copy</button></div>`

  paintAssistantBody(wrap, message)
  return wrap
}

/** What a tool call reads as in the timeline, and its icon. */
function describeTool(name) {
  const built = {
    terminal: { label: 'ran a command', icon: '#i-terminal' },
    search: { label: 'searched the web', icon: '#i-search' },
    fetch: { label: 'fetched a page', icon: '#i-globe' },
    browse: { label: 'read a page', icon: '#i-globe' },
    add_skill: { label: 'saved a skill', icon: '#i-book' },
    add_mcp_server: { label: 'connected a server', icon: '#i-plug' },
    list_capabilities: { label: 'checked its tools', icon: '#i-wrench' },
  }
  if (built[name]) return built[name]
  // An MCP tool is addressed as server__tool.
  if (name.includes('__')) {
    const [server, tool] = name.split('__')
    return { label: `${server} · ${tool.replace(/_/g, ' ')}`, icon: '#i-plug' }
  }
  return { label: name.replace(/_/g, ' '), icon: '#i-wrench' }
}

/** Paint the markdown body, thinking row, error panel and usage line for one assistant node. */
function paintAssistantBody(wrap, message) {
  const body = $('.md', wrap)
  const text = message.content || ''
  body.innerHTML = renderMarkdown(text + (message.streaming && oddFences(text) ? '\n```' : ''))
  body.classList.toggle('cursor', Boolean(message.streaming) && !message.error)

  const slot = $('.error-slot', wrap)
  slot.innerHTML = ''
  if (message.error) {
    const panel = document.createElement('div')
    panel.className = 'error-panel'
    panel.textContent = message.error
    const retry = document.createElement('button')
    retry.type = 'button'
    retry.textContent = 'Retry'
    retry.addEventListener('click', () => retryFrom(message))
    panel.appendChild(retry)
    slot.appendChild(panel)
  }

  // Thinking is a row above the body, created only once there is something to
  // show; reasoning deltas can arrive after the first text frame.
  const toolSlot = $('.tool-slot', wrap)
  if (toolSlot) {
    toolSlot.innerHTML = ''
    for (const tool of message.tools || []) {
      const row = document.createElement('div')
      row.className = 'tool-row'
      row.dataset.status = tool.status || 'done'
      const { label, icon } = describeTool(tool.name)
      row.innerHTML = `<svg class="icon"><use href="${icon}"/></svg><code></code><span class="state"></span>`
      // A tool call is one line: icon, what it touched, and where it got to.
      $('code', row).textContent = label
      const state = $('.state', row)
      state.textContent =
        tool.status === 'running' ? 'running' : tool.status === 'failed' ? 'failed' : tool.status === 'requested' ? 'calling' : 'done'
      if (tool.detail) row.title = tool.detail
      toolSlot.appendChild(row)
    }
  }

  const thinkingSlot = $('.thinking-slot', wrap)
  let thinking = $('.thinking', thinkingSlot)
  if (message.thinking && !thinking) {
    thinking = document.createElement('details')
    thinking.className = 'thinking'
    thinking.innerHTML = '<summary>Thinking</summary><div></div>'
    thinkingSlot.appendChild(thinking)
  }
  if (thinking && message.thinking) $('div', thinking).textContent = message.thinking
}

function oddFences(text) {
  return (text.match(/^```/gm) ?? []).length % 2 === 1
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
}

function inline(value) {
  const parts = escapeHtml(value).split(/(`[^`\n]+`)/g)
  return parts
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`')) return `<code>${part.slice(1, -1)}</code>`
      return part
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
        .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
        .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    })
    .join('')
}

function codeBlock(language, code) {
  const lang = (language || '').trim().slice(0, 24)
  return `<div class="code${lang ? ' has-lang' : ''}">${lang ? `<span class="lang">${escapeHtml(lang)}</span>` : ''}<button class="copy-btn" type="button" data-copy aria-label="Copy code"><svg class="icon"><use href="#i-copy"/></svg></button><pre><code>${escapeHtml(code)}</code></pre></div>`
}

function renderMarkdown(source) {
  const lines = String(source ?? '').replace(/\r\n/g, '\n').split('\n')
  let html = ''
  let index = 0
  const isBlockStart = (line) =>
    /^```/.test(line) ||
    /^#{1,4}\s/.test(line) ||
    /^\s*>\s?/.test(line) ||
    /^\s*([-*+]|\d+\.)\s+/.test(line) ||
    /^\s*([-*_])\1{2,}\s*$/.test(line) ||
    /^\|/.test(line)

  while (index < lines.length) {
    const line = lines[index]

    if (/^```/.test(line)) {
      const language = line.replace(/^```/, '').trim()
      const code = []
      index += 1
      while (index < lines.length && !/^```\s*$/.test(lines[index])) {
        code.push(lines[index])
        index += 1
      }
      index += 1
      html += codeBlock(language, code.join('\n'))
      continue
    }

    if (!line.trim()) {
      index += 1
      continue
    }

    const heading = line.match(/^(#{1,4})\s+(.*)$/)
    if (heading) {
      const level = heading[1].length
      html += `<h${level}>${inline(heading[2])}</h${level}>`
      index += 1
      continue
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      html += '<hr>'
      index += 1
      continue
    }

    if (/^\s*>\s?/.test(line)) {
      const quote = []
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s*>\s?/, ''))
        index += 1
      }
      html += `<blockquote>${inline(quote.join(' '))}</blockquote>`
      continue
    }

    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line)
      const items = []
      while (index < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[index])) {
        items.push(lines[index].replace(/^\s*([-*+]|\d+\.)\s+/, ''))
        index += 1
      }
      const tag = ordered ? 'ol' : 'ul'
      html += `<${tag}>${items.map((item) => `<li>${inline(item)}</li>`).join('')}</${tag}>`
      continue
    }

    if (/^\|/.test(line) && /^\s*\|?[\s:-]+\|/.test(lines[index + 1] ?? '')) {
      const cells = (row) =>
        row
          .replace(/^\s*\|/, '')
          .replace(/\|\s*$/, '')
          .split('|')
          .map((cell) => cell.trim())
      const head = cells(line)
      index += 2
      const rows = []
      while (index < lines.length && /^\|/.test(lines[index])) {
        rows.push(cells(lines[index]))
        index += 1
      }
      html += `<table><thead><tr>${head.map((cell) => `<th>${inline(cell)}</th>`).join('')}</tr></thead><tbody>${rows
        .map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`)
        .join('')}</tbody></table>`
      continue
    }

    const paragraph = [line]
    index += 1
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines[index])) {
      paragraph.push(lines[index])
      index += 1
    }
    html += `<p>${inline(paragraph.join(' '))}</p>`
  }
  return html
}

/* ------------------------------------------------------------------ streaming */

function scrollArea() {
  return $('#scroll')
}

function nearBottom() {
  const area = scrollArea()
  return area.scrollHeight - area.scrollTop - area.clientHeight < 96
}

function scrollToBottom(force = false) {
  const area = scrollArea()
  if (!force && !nearBottom()) return
  area.classList.add('nosmooth')
  area.scrollTop = area.scrollHeight
  requestAnimationFrame(() => area.classList.remove('nosmooth'))
  state.pinned = true
  $('#jump').classList.add('hidden')
}

function updateJump() {
  const chat = activeChat()
  const show = Boolean(chat?.messages.length) && !nearBottom()
  $('#jump').classList.toggle('hidden', !show)
}

function setStreaming(on) {
  state.streaming = on
  $('#send').classList.toggle('hidden', on)
  $('#stop').classList.toggle('hidden', !on)
  updateComposer()
}

function updateComposer() {
  const input = $('#input')
  const empty = !input.value.trim()
  $('#send').disabled = empty || state.streaming
  input.style.height = 'auto'
  input.style.height = `${Math.min(input.scrollHeight, Math.round(window.innerHeight * 0.34))}px`
}

async function send(text) {
  const value = String(text ?? '').trim()
  if (!value || state.streaming) return
  let chat = activeChat()
  if (!chat) {
    newChat({ toastIt: false })
    chat = activeChat()
  }
  if (!chat) return

  const input = $('#input')
  input.value = ''
  updateComposer()

  chat.messages.push({ role: 'user', content: value, id: `m_${Date.now().toString(36)}` })
  chat.updatedAt = Date.now()
  if (!chat.title || chat.title === 'New chat') chat.title = chatTitle(chat)
  if (!chat.model) chat.model = state.model
  persistChats()
  renderChatList()
  renderAll()

  await runAssistant(chat)
}

async function runAssistant(chat) {
  const placeholder = {
    id: `m_${Date.now().toString(36)}_a`,
    role: 'assistant',
    content: '',
    thinking: '',
    streaming: true,
    error: null,
    usage: null,
  }
  chat.messages.push(placeholder)
  chat.updatedAt = Date.now()
  renderAll()
  setStreaming(true)

  const wrap = () => $(`#messages .msg.assistant:last-child`)
  const controller = new AbortController()
  state.abort = controller

  const payload = {
    model: state.model ?? chat.model ?? state.defaultModel,
    conversation: chat.id,
    system: state.settings.system.trim() || undefined,
    maxTokens: state.settings.maxTokens,
    messages: chat.messages
      .filter((message) => message.content && !message.streaming && message !== placeholder)
      .map((message) => ({ role: message.role, content: message.content })),
  }

  let frame = 0
  let scheduled = false
  const paint = () => {
    scheduled = false
    const node = wrap()
    if (!node) return
    paintAssistantBody(node, placeholder)
    if (nearBottom()) scrollToBottom()
  }
  const schedulePaint = () => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(paint)
  }

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })

    if (response.status === 401) {
      recoverSession()
      throw new Error('Session expired')
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}))
      throw new Error(data?.error?.message ?? `Request failed (${response.status})`)
    }
    if (!response.body) throw new Error('No response body')

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const boundary = buffer.indexOf('\n\n')
        if (boundary === -1) break
        const raw = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = raw
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n')
        if (!data) continue
        let event
        try {
          event = JSON.parse(data)
        } catch {
          continue
        }
        if (event.type === 'tool') {
          placeholder.tools = placeholder.tools || []
          const existing = placeholder.tools.find((entry) => entry.name === event.name)
          if (existing) {
            existing.status = event.status
            if (event.detail) existing.detail = event.detail
          } else {
            placeholder.tools.push({ name: event.name, status: event.status, detail: event.detail || '' })
          }
          schedulePaint()
        } else if (event.type === 'text') {
          placeholder.content += event.text
          frame += 1
          if (frame % 2 === 0 || placeholder.content.length < 240) schedulePaint()
        } else if (event.type === 'thinking') {
          placeholder.thinking += event.text
          schedulePaint()
        } else if (event.type === 'usage') {
          placeholder.usage = event.usage
        } else if (event.type === 'error') {
          placeholder.error = event.message
        }
      }
    }
    schedulePaint()
  } catch (error) {
    if (error.name === 'AbortError') {
      placeholder.stopped = true
      if (!placeholder.content) placeholder.error = 'Stopped before a reply arrived.'
    } else {
      placeholder.error = error.message || 'Request failed'
    }
  } finally {
    placeholder.streaming = false
    state.abort = null
    setStreaming(false)
    if (!placeholder.content && !placeholder.error) placeholder.error = 'No reply — try again.'
    chat.updatedAt = Date.now()
    persistChats()
    renderChatList()
    const node = wrap()
    if (node) paintAssistantBody(node, placeholder)
    if (nearBottom()) scrollToBottom()
  }
}

export async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text)
    if (button) {
      const original = button.innerHTML
      button.innerHTML = '<svg class="icon"><use href="#i-check"/></svg> Copied'
      setTimeout(() => (button.innerHTML = original), 1200)
    }
    toast('Copied')
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    document.body.appendChild(area)
    area.select()
    try {
      document.execCommand('copy')
      toast('Copied')
    } catch {
      toast('Copy failed')
    }
    area.remove()
  }
}

function stopStream() {
  if (state.abort) {
    state.abort.abort()
    state.abort = null
  }
}

function retryFrom(message) {
  const chat = activeChat()
  if (!chat || state.streaming) return
  const index = chat.messages.indexOf(message)
  if (index === -1) return
  // Drop the failed reply and the user turn stays; ask again.
  chat.messages.splice(index, 1)
  persistChats()
  renderAll()
  runAssistant(chat)
}

/* ---------------------------------------------------------------------- sheets */

export function openSheet(id) {
  closeDrawer()
  $$('.sheet').forEach((sheet) => sheet.classList.toggle('open', sheet.id === id))
  $('#scrim').classList.add('show')
}

export function closeSheets() {
  $$('.sheet').forEach((sheet) => sheet.classList.remove('open'))
  if (!$('#drawer').classList.contains('open')) $('#scrim').classList.remove('show')
}

function openDrawer() {
  $('#drawer').classList.add('open')
  $('#scrim').classList.add('show')
  renderChatList()
}

function closeDrawer() {
  $('#drawer').classList.remove('open')
  if (!$$('.sheet.open').length) $('#scrim').classList.remove('show')
}

/* --------------------------------------------------------------------- toast */

let toastTimer
export function toast(message) {
  const el = $('#toast')
  el.textContent = message
  el.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200)
}

/* ------------------------------------------------------------------- settings */

function openSettings() {
  $('#systemPrompt').value = state.settings.system
  $('#maxTokens').value = state.settings.maxTokens
  openSearchSettings()
  paintModel()
  openSheet('settingsSheet')
  closeDrawer()
}

function saveSettings() {
  state.settings.system = $('#systemPrompt').value
  const tokens = Number($('#maxTokens').value)
  state.settings.maxTokens = Number.isFinite(tokens) ? Math.min(32000, Math.max(256, Math.trunc(tokens))) : 8192
  localStorage.setItem(LS.system, state.settings.system)
  localStorage.setItem(LS.maxTokens, String(state.settings.maxTokens))
  saveSearchKey().catch(() => {})
  closeSheets()
  toast('Saved')
}

/* -------------------------------------------------------------------- wiring */

function updateAccount() {
  const user = state.server?.user
  $('#accountLabel').textContent = user?.email ?? user?.id ?? (state.server?.signedIn ? 'signed in' : 'not signed in')
}

function bind() {
  $('#startLogin').addEventListener('click', startLogin)
  $('#openVerify').addEventListener('click', openVerify)
  $('#copyCode').addEventListener('click', () => copyText(state.login?.userCode ?? ''))

  $('#openDrawer').addEventListener('click', openDrawer)
  $('#newChat').addEventListener('click', () => newChat())
  $('#newChatDrawer').addEventListener('click', () => newChat())
  $('#openModels').addEventListener('click', () => openSheet('modelSheet'))
  $('#openSettings').addEventListener('click', openSettings)
  $('#openAbout').addEventListener('click', () => {
    paintModel()
    openSheet('aboutSheet')
    closeDrawer()
  })
  $('#signOut').addEventListener('click', signOut)
  $('#saveSettings').addEventListener('click', saveSettings)
  $('#closeSettings').addEventListener('click', closeSheets)
  $('#closeAbout').addEventListener('click', closeSheets)

  $('#scrim').addEventListener('click', () => {
    closeSheets()
    closeDrawer()
  })

  $('#composer').addEventListener('submit', (event) => {
    event.preventDefault()
    send($('#input').value)
  })
  $('#stop').addEventListener('click', stopStream)

  const input = $('#input')
  input.addEventListener('input', updateComposer)
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      if (window.matchMedia('(pointer: coarse)').matches) return
      event.preventDefault()
      send(input.value)
    }
  })

  $('#scroll').addEventListener('scroll', () => {
    state.pinned = nearBottom()
    updateJump()
  }, { passive: true })
  $('#jump').addEventListener('click', () => scrollToBottom(true))

  $('#suggestions').addEventListener('click', (event) => {
    const button = event.target.closest('.suggestion')
    if (button) send(button.textContent)
  })

  $('#messages').addEventListener('click', (event) => {
    const messageCopy = event.target.closest('[data-copy-message]')
    if (messageCopy) {
      const text = messageCopy.closest('.msg')?.querySelector('.md')?.textContent ?? ''
      copyText(text.trim(), messageCopy)
      return
    }
    const button = event.target.closest('[data-copy]')
    if (!button) return
    const code = button.closest('.code')?.querySelector('pre code')
    if (code) copyText(code.textContent, button)
  })

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeSheets()
      closeDrawer()
    }
  })

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    state.install = event
    $('#installApp').classList.remove('hidden')
  })
  $('#installApp').addEventListener('click', async () => {
    if (!state.install) return
    state.install.prompt()
    await state.install.userChoice.catch(() => {})
    state.install = null
    $('#installApp').classList.add('hidden')
  })

  window.visualViewport?.addEventListener('resize', () => {
    if (nearBottom()) scrollToBottom()
  })

  const shell = window.tekuShell
  if (shell && shell.onChange) {
    shell.onChange((geometry, theme) => {
      // A keyboard opening changes the usable height; keep the newest reply in view.
      if (geometry && geometry.ime > 0 && nearBottom()) scrollToBottom()
      if (theme && theme.dark !== undefined) {
        document.documentElement.dataset.mode = theme.dark ? 'dark' : 'light'
      }
    })
  }
}

/* ---------------------------------------------------------------------- sw */

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {})
  })
}

bind()
bindSurfaces()
boot()
