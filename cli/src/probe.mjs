/**
 * MCP handshake check.
 *
 * A configured server is only useful if it actually speaks MCP, so `tekucode
 * mcp test` runs the same three calls the engine runs at startup — `initialize`,
 * `notifications/initialized`, `tools/list` — and reports the tool names.
 *
 * stdio framing is newline-delimited JSON-RPC; remote servers get one POST per
 * message and answer with JSON or an SSE stream, both of which are accepted.
 */
import { spawn } from 'node:child_process'
import { accessToken } from './oauth.mjs'

const PROTOCOL_VERSION = '2024-11-05'
const REQUEST_TIMEOUT_MS = 10_000

export class ProbeError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ProbeError'
  }
}

function rpc(id, method, params) {
  return `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`
}

function notification(method) {
  return `${JSON.stringify({ jsonrpc: '2.0', method })}\n`
}

/** Collect complete lines from a chunk, keeping the remainder for next time. */
function lineReader() {
  let buffer = ''
  return (chunk) => {
    buffer += chunk
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    return lines.map((line) => line.trim()).filter(Boolean)
  }
}

function parseMessages(line) {
  if (line.startsWith('data:')) {
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') return []
    try {
      return [JSON.parse(payload)]
    } catch {
      return []
    }
  }
  try {
    const parsed = JSON.parse(line)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

async function probeLocal(config) {
  const [command, ...args] = config.command
  const child = spawn(command, args, {
    cwd: config.cwd,
    env: { ...process.env, ...(config.environment ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-4000)
  })

  const result = { serverInfo: undefined, protocolVersion: undefined, tools: [] }

  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new ProbeError(`no tools/list reply within ${REQUEST_TIMEOUT_MS} ms${stderr ? `; stderr: ${stderr.trim()}` : ''}`))
    }, REQUEST_TIMEOUT_MS)
    const finish = (error) => {
      clearTimeout(timer)
      child.kill('SIGTERM')
      if (error) reject(error)
      else resolve(result)
    }

    const read = lineReader()
    child.stdout.on('data', (chunk) => {
      for (const line of read(chunk.toString('utf8'))) {
        for (const message of parseMessages(line)) {
          if (message.id === 1 && message.result) {
            result.serverInfo = message.result.serverInfo
            result.protocolVersion = message.result.protocolVersion
            child.stdin.write(notification('notifications/initialized'))
            child.stdin.write(rpc(2, 'tools/list', {}))
            continue
          }
          if (message.id === 1 && message.error) {
            finish(new ProbeError(message.error.message ?? 'initialize failed'))
            return
          }
          if (message.id === 2) {
            if (message.error) {
              finish(new ProbeError(message.error.message ?? 'tools/list failed'))
              return
            }
            result.tools = Array.isArray(message.result?.tools) ? message.result.tools : []
            finish()
            return
          }
        }
      }
    })

    child.on('error', (error) => finish(new ProbeError(`could not start ${command}: ${error.message}`)))
    child.on('exit', (code, signal) => {
      // A server that exits mid-handshake is a failed check, not a hang.
      finish(new ProbeError(`server exited early (${signal ?? `code ${code}`})${stderr ? `: ${stderr.trim()}` : ''}`))
    })

    child.stdin.write(
      rpc(1, 'initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'tekucode', version: '0.1.0' },
      }),
    )
  })

  return await done
}

async function probeRemote(config, token) {
  // A stored OAuth token wins over a bare header: a server that requires a
  // bearer will 401 without one, and this is the only place that knows it.
  const auth = token ? { authorization: `Bearer ${token}` } : {}
  const post = async (body) => {
    const response = await fetch(config.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...auth,
        ...(config.headers ?? {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    if (!response.ok) throw new ProbeError(`HTTP ${response.status}: ${text.slice(0, 200)}`)
    // A stream may carry several messages; take the first well-formed one.
    for (const line of text.split('\n')) {
      const [message] = parseMessages(line.trim())
      if (message) return message
    }
    throw new ProbeError('response was not JSON-RPC')
  }

  const init = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'tekucode', version: '0.1.0' },
    },
  })
  if (init.error) throw new ProbeError(init.error.message ?? 'initialize failed')
  await fetch(config.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth, ...(config.headers ?? {}) },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => {})

  const listed = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  if (listed.error) throw new ProbeError(listed.error.message ?? 'tools/list failed')
  return {
    serverInfo: init.result?.serverInfo,
    protocolVersion: init.result?.protocolVersion,
    tools: Array.isArray(listed.result?.tools) ? listed.result.tools : [],
  }
}

/**
 * @param {object} config
 * @param {object} [options]
 * @param {string} [options.server]  the store name, so a stored token can be found
 */
export async function probe(config, { server } = {}) {
  if (config.disabled) return { skipped: true, serverInfo: undefined, tools: [] }
  if (config.type !== 'remote') return await probeLocal(config)
  const token = server ? await accessToken(server).catch(() => undefined) : undefined
  return await probeRemote(config, token)
}
