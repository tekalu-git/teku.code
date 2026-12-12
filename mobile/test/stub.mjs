/**
 * A stub Freecode service for the mobile tests.
 *
 * Implements exactly the endpoints the app touches — device grant, refresh,
 * session, funded models and a streaming Messages API — so the whole phone
 * server can be exercised without an account or the network.
 */
import { createServer } from 'node:http'

const encoder = new TextEncoder()

function json(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

async function readBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

function sse(response, frames) {
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
  })
  for (const frame of frames) {
    response.write(`event: ${frame.type}\n`)
    response.write(`data: ${JSON.stringify(frame)}\n\n`)
  }
  response.end()
}

export async function startStub() {
  const seen = { inference: [], tokens: 0 }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://stub')
    const body = await readBody(request)

    if (url.pathname === '/api/auth/device/code' && request.method === 'POST') {
      return json(response, 200, {
        device_code: 'device-code-1',
        user_code: 'TEST-CODE',
        verification_uri: 'http://stub/verify',
        verification_uri_complete: 'http://stub/verify?code=TEST-CODE',
        interval: 1,
        expires_in: 60,
      })
    }

    if (url.pathname === '/api/auth/oauth2/token' && request.method === 'POST') {
      const form = new URLSearchParams(body)
      seen.tokens += 1
      if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') !== 'refresh-1') {
        return json(response, 400, { error: 'invalid_grant' })
      }
      return json(response, 200, {
        access_token: `access-${seen.tokens}`,
        refresh_token: `refresh-${seen.tokens}`,
        expires_in: 3600,
        token_type: 'DPoP',
      })
    }

    if (url.pathname === '/api/auth/get-session') {
      if (!String(request.headers.authorization ?? '').startsWith('DPoP ')) {
        return json(response, 401, { error: 'unauthorized' })
      }
      if (!request.headers.dpop) return json(response, 401, { error: 'dpop_required' })
      return json(response, 200, { user: { id: 'user-1', email: 'test@example.test', tier: 'free' } })
    }

    if (url.pathname === '/api/workspace/funded-models') {
      return json(response, 200, { models: [{ id: 'free', label: 'Stub Model' }], defaultModel: 'free' })
    }

    if (url.pathname === '/api/workspace/inference/v1/messages' && request.method === 'POST') {
      seen.inference.push(JSON.parse(body || '{}'))
      return sse(response, [
        { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello ' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'from the phone' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'pondering' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
        { type: 'message_stop' },
      ])
    }

    return json(response, 404, { error: 'not_found' })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    origin,
    seen,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

