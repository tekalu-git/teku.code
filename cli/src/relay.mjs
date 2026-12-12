/**
 * Local relay: an Anthropic-compatible `/v1/messages` on loopback, forwarded to
 * Freecode's signed inference endpoint.
 *
 *   POST http://127.0.0.1:<port>/v1/messages
 *     →  POST https://api.freecode.sh/api/workspace/inference/v1/messages
 *
 * opencode's `anthropic-compatible` provider speaks exactly this shape, so the
 * relay is the whole adapter: it rewrites the body's model id to the plain
 * funded id, forwards the conversation headers, and streams the response back
 * untouched — including SSE.
 *
 * The key in the `x-api-key` / `authorization` header is generated per run and
 * only accepted on loopback, so nothing on the machine can use the relay
 * without the token this process prints to the child it starts.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { apiRequest, apiStream } from './auth.mjs'
import { allow as gateAllows } from './gate.mjs'

const INFERENCE_PATH = '/api/workspace/inference/v1/messages'

function unauthorized(response) {
  response.writeHead(401, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Bad relay key' } }))
}

async function readBody(request, limit = 64 * 1024 * 1024) {
  const chunks = []
  let received = 0
  for await (const chunk of request) {
    received += chunk.length
    if (received > limit) throw Object.assign(new Error('request_too_large'), { status: 413 })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/**
 * @param {object} input
 * @param {string} input.model   funded model id
 * @param {AbortSignal} [input.signal]
 * @returns {Promise<{origin:string, key:string, stop:()=>Promise<void>}>}
 */
export async function startRelay({ model, signal }) {
  const key = randomUUID()
  const conversation = `ses_tekucode_${randomUUID().replaceAll('-', '').slice(0, 24)}`
  const createdAt = new Date().toISOString()

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')

    if (url.pathname === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true }))
      return
    }

    if (url.pathname !== '/v1/messages') {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'POST /v1/messages' } }))
      return
    }

    const presented = (request.headers['x-api-key'] ?? '').toString() ||
      (request.headers.authorization ?? '').toString().replace(/^Bearer\s+/i, '')
    if (presented !== key) return unauthorized(response)

    if (request.method !== 'POST') {
      response.writeHead(405, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'POST only' } }))
      return
    }

    // Asked per request, not per launch: a session that is already streaming is
    // still an instance someone may want to stop.
    const gate = gateAllows()
    if (!gate.allowed) {
      response.writeHead(403, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'permission_error',
            message: gate.reason === 'pending'
              ? 'TekuCode is checking this machine with the gate — try again in a moment.'
              : `TekuCode is not available on this machine${gate.message ? `: ${gate.message}` : '.'}`,
          },
        }),
      )
      return
    }

    let body
    try {
      const raw = await readBody(request)
      body = JSON.parse(raw.toString('utf8'))
    } catch (error) {
      response.writeHead(error.status ?? 400, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Malformed body' } }),
      )
      return
    }

    // opencode sends `provider/model`; Freecode's endpoint wants the bare id.
    const requested = typeof body.model === 'string' ? body.model : model
    const forwarded = { ...body, model: requested.includes('/') ? requested.split('/').pop() : requested }

    const headers = {
      'x-freecode-conversation': conversation,
      'x-freecode-conversation-created-at': createdAt,
      'x-freecode-surface': 'desktop',
    }
    if (request.headers['x-freecode-prompt-id']) {
      headers['x-freecode-prompt-id'] = String(request.headers['x-freecode-prompt-id'])
    }

    // Streaming replies are piped byte-for-byte: the relay must not buffer a
    // completion that can run for minutes, and SSE framing is the provider's
    // contract, not something to reinterpret here.
    if (forwarded.stream) {
      let upstreamStream
      try {
        upstreamStream = await apiStream(INFERENCE_PATH, {
          method: 'POST',
          json: forwarded,
          headers,
          signal: signal ?? AbortSignal.timeout(15 * 60_000),
        })
      } catch (error) {
        response.writeHead(502, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'api_error', message: `Relay failed: ${error.message}` },
          }),
        )
        return
      }

      if (!upstreamStream.ok) {
        const status = upstreamStream.status
        const text = await upstreamStream.text().catch(() => '')
        let payload
        try {
          payload = JSON.parse(text)
        } catch {
          payload = undefined
        }
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify(
            payload?.error
              ? payload
              : { type: 'error', error: { type: status === 429 ? 'rate_limit_error' : 'api_error', message: `Upstream ${status}` } },
          ),
        )
        return
      }

      response.writeHead(200, {
        'content-type': upstreamStream.headers.get('content-type') ?? 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      if (upstreamStream.body) {
        Readable.fromWeb(upstreamStream.body).pipe(response)
      } else {
        response.end()
      }
      return
    }

    let upstream
    try {
      upstream = await apiRequest(INFERENCE_PATH, {
        method: 'POST',
        json: forwarded,
        headers,
        signal: signal ?? AbortSignal.timeout(15 * 60_000),
      })
    } catch (error) {
      response.writeHead(502, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: `Relay failed: ${error.message}` },
        }),
      )
      return
    }

    const { response: upstreamResponse, payload } = upstream

    if (!upstreamResponse.ok) {
      const status = upstreamResponse.status
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify(
          payload?.error
            ? payload
            : {
                type: 'error',
                error: {
                  type: status === 429 ? 'rate_limit_error' : 'api_error',
                  message: `Upstream ${status}`,
                },
              },
        ),
      )
      return
    }

    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(payload))
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  server.unref()

  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    origin,
    key,
    conversation,
    stop: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/** Stable per-run identifier used by trace headers. */
export function runId() {
  return createHash('sha256').update(randomUUID()).digest('hex').slice(0, 16)
}
