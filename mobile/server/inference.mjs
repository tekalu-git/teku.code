/**
 * Inference for the mobile UI.
 *
 * The phone speaks the same signed Messages API the desktop relay speaks, but
 * there is no opencode engine between the UI and the model here, so the server
 * adapts the browser's simple chat shape straight to Freecode's endpoint:
 *
 *   POST /api/chat  {model, messages, system}  ──▶  signed POST /v1/messages
 *   SSE {type:"text"|"thinking"|"usage"|"done"}  ◀──  Anthropic SSE
 *
 * Delta frames are re-emitted as our own tiny SSE protocol so the UI never has
 * to know Anthropic's event grammar. The upstream stream is never buffered.
 */
import { randomUUID } from 'node:crypto'
import { apiStream, AuthError } from '../../cli/src/auth.mjs'

const INFERENCE_PATH = '/api/workspace/inference/v1/messages'

function conversationId(seed) {
  const clean = String(seed ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)
  return `ses_teku_mobile_${clean || randomUUID().replaceAll('-', '').slice(0, 24)}`
}

/** Keep only what the Messages API accepts; a browser is an untrusted edge. */
function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw Object.assign(new Error('messages_required'), { status: 400 })
  }
  const out = []
  for (const entry of messages.slice(-200)) {
    if (!entry || (entry.role !== 'user' && entry.role !== 'assistant')) continue
    const content =
      typeof entry.content === 'string'
        ? entry.content
        : Array.isArray(entry.content)
          ? entry.content
          : undefined
    if (content === undefined) continue
    if (typeof content === 'string' && !content.trim()) continue
    out.push({ role: entry.role, content })
  }
  if (!out.length) throw Object.assign(new Error('messages_required'), { status: 400 })
  return out
}

export function bareModel(model) {
  const value = String(model ?? '').trim()
  if (!value) throw Object.assign(new Error('model_required'), { status: 400 })
  return value.includes('/') ? value.split('/').pop() : value
}

/**
 * Open the upstream stream.
 *
 * @returns {Promise<Response>} undici response with the body untouched
 */
export async function openChat({ model, messages, system, maxTokens, conversation, signal }) {
  const body = {
    model: bareModel(model),
    max_tokens: maxTokens,
    messages: normalizeMessages(messages),
    stream: true,
  }
  if (typeof system === 'string' && system.trim()) body.system = system.trim()

  return apiStream(INFERENCE_PATH, {
    method: 'POST',
    json: body,
    headers: {
      'x-freecode-conversation': conversationId(conversation),
      'x-freecode-conversation-created-at': new Date().toISOString(),
      'x-freecode-surface': 'desktop',
    },
    signal,
  })
}

/** Async iterator over `data:` payloads of an SSE body. */
export async function* ssePayloads(stream) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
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
        if (data) yield data
      }
    }
    buffer += decoder.decode()
    const tail = buffer.trim()
    if (tail.startsWith('data:')) yield tail.slice(5).trimStart()
  } finally {
    reader.releaseLock()
  }
}

/**
 * Map one Anthropic event to zero or more UI frames.
 * Unknown events are ignored so a new upstream type cannot break the app.
 */
export function translateEvent(event) {
  const frames = []
  switch (event?.type) {
    case 'content_block_delta': {
      const delta = event.delta ?? {}
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        frames.push({ type: 'text', text: delta.text })
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        frames.push({ type: 'thinking', text: delta.thinking })
      }
      break
    }
    case 'message_delta': {
      if (event.usage) frames.push({ type: 'usage', usage: event.usage })
      if (event.delta?.stop_reason) frames.push({ type: 'stop', reason: event.delta.stop_reason })
      break
    }
    case 'error': {
      frames.push({ type: 'error', message: event.error?.message ?? 'upstream_error' })
      break
    }
    default:
      break
  }
  return frames
}

/** Read an upstream error body into one message, never throwing. */
export async function upstreamError(response) {
  const text = await response.text().catch(() => '')
  try {
    const parsed = JSON.parse(text)
    return parsed?.error?.message ?? parsed?.message ?? `upstream ${response.status}`
  } catch {
    return text.slice(0, 240) || `upstream ${response.status}`
  }
}

export { AuthError }
