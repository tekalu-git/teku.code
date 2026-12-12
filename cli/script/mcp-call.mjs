/**
 * Call one Cloudflare MCP tool directly, for when the tool needs to be driven
 * from a script rather than through an editor's MCP client.
 *
 *   node script/mcp-call.mjs cloudflare-api execute '{"code":"..."}'
 *   node script/mcp-call.mjs cloudflare-api whoami '{}'
 *
 * The token comes from `~/.tekucode/mcp-oauth/<server>.json`, written by
 * `script/auth-listen.mjs`. Nothing is cached: each call opens a session, runs
 * one tool and closes, which is slower than a pooled client but leaves no state
 * to go stale between runs.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const [server, tool, rawArguments] = process.argv.slice(2)
if (!server || !tool) {
  process.stderr.write('usage: mcp-call.mjs <server> <tool> [json-arguments]\n')
  process.exit(2)
}

const home = process.env.TEKUCODE_HOME || join(homedir(), '.tekucode')
const store = JSON.parse(await readFile(join(home, 'mcp.json'), 'utf8'))
const config = store.servers?.[server]
if (!config?.url) {
  process.stderr.write(`no remote server named ${server}\n`)
  process.exit(1)
}

const tokenFile = join(home, 'mcp-oauth', `${server}.json`)
let token
try {
  const record = JSON.parse(await readFile(tokenFile, 'utf8'))
  token = record.access_token
} catch {
  // Not every remote server is protected; a missing token is only fatal if the
  // server actually answers 401.
  token = undefined
}

const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  ...(token ? { authorization: `Bearer ${token}` } : {}),
}

/** Read the JSON-RPC message out of a plain or SSE response. */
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
    signal: AbortSignal.timeout(120_000),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`)
  return firstMessage(text)
}

const initHeaders = { ...headers }
const initialise = await post({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'tekucode-script', version: '0.1.0' },
  },
})
if (initialise?.error) throw new Error(initialise.error.message ?? 'initialize failed')

// The session id is handed back on the initialize response in a header; without
// it a stateful server treats tools/call as a different session.
void initHeaders

await fetch(config.url, {
  method: 'POST',
  headers,
  body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  signal: AbortSignal.timeout(30_000),
}).catch(() => {})

const result = await post({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name: tool, arguments: rawArguments ? JSON.parse(rawArguments) : {} },
})
if (result?.error) {
  process.stderr.write(`${result.error.message ?? 'call failed'}\n`)
  if (result.error.data) process.stderr.write(`${JSON.stringify(result.error.data).slice(0, 800)}\n`)
  process.exit(1)
}

const content = result?.result?.content ?? []
for (const part of content) {
  if (part.type === 'text') process.stdout.write(`${part.text}\n`)
}
if (result?.result?.isError) {
  process.stderr.write('the tool reported an error\n')
  process.exit(1)
}
