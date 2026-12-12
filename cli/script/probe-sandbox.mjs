/**
 * Discover what the Workers API sandbox actually is.
 *
 * The `execute` tool validates its code by parsing an expression, so statements
 * (`const`, `return`) are rejected and a bare `cloudflare` reference complains
 * that it is "not a function" — which means the sandbox expects an expression
 * whose value it then calls. This probes the shape instead of guessing:
 * `globalThis` keys, and the constructor of `cloudflare`.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const home = process.env.TEKUCODE_HOME || join(homedir(), '.tekucode')
const store = JSON.parse(await readFile(join(home, 'mcp.json'), 'utf8'))
const config = store.servers['cloudflare-api']
const record = JSON.parse(await readFile(join(home, 'mcp-oauth', 'cloudflare-api.json'), 'utf8'))

const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  authorization: `Bearer ${record.access_token}`,
}

function firstMessage(text) {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return undefined
    }
  }
  for (const line of trimmed.split('\n')) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') continue
    try {
      const message = JSON.parse(data)
      if (message.result || message.error) return message
    } catch {
      // keep scanning
    }
  }
  return undefined
}

async function post(body) {
  const response = await fetch(config.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return firstMessage(text)
}

await post({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'probe', version: '0' },
  },
})
await fetch(config.url, {
  method: 'POST',
  headers,
  body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
}).catch(() => {})

async function call(code) {
  const result = await post({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'execute', arguments: { code } },
  })
  if (result?.error) return `ERR: ${result.error.message}`
  const parts = result?.result?.content ?? []
  return parts.map((part) => part.text ?? '').join('\n') || JSON.stringify(result?.result)
}

const probes = [
  'globalThis',
  'Object.keys(globalThis)',
  'String(cloudflare)',
  'cloudflare.constructor.name',
  'Object.keys(cloudflare)',
]

for (const probe of probes) {
  process.stdout.write(`\n=== ${probe}\n`)
  process.stdout.write(`${(await call(probe)).slice(0, 600)}\n`)
}
