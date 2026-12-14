#!/usr/bin/env node
/**
 * Test suite for the tekucode app.
 *
 * Runs with no account and no network: a loopback stand-in implements the
 * Freecode endpoints (device token, refresh, session, funded models, inference)
 * so the real code paths — DPoP signing, refresh rotation, the relay, config
 * merging, the MCP handshake — are exercised end to end.
 *
 *   node test/run.mjs
 */
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Point the app at a scratch home and a loopback API before any module reads
// these paths — `paths.mjs` and `auth.mjs` bind them at import time.
const home = mkdtempSync(join(tmpdir(), 'tekucode-test-'))
process.env.TEKUCODE_HOME = home
process.env.TEKUCODE_NO_BROWSER = '1'

const checks = []
function check(name, fn) {
  checks.push({ name, fn })
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function equal(actual, expected, message) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${message}: expected ${b}, got ${a}`)
}

const hash = (path) => (existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : '')

/* ------------------------------------------------------------------ api stub */

const seen = { inference: [], headers: [] }

function sseChunk(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

async function readStream(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const text = chunks.length ? Buffer.concat(chunks).toString('utf8') : ''
  // Token exchanges are form-encoded, inference is JSON.
  if ((request.headers['content-type'] ?? '').includes('json')) {
    return text ? JSON.parse(text) : undefined
  }
  return text
}

const api = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1')
  seen.headers.push({ path: url.pathname, headers: request.headers })

  if (url.pathname === '/api/auth/oauth2/token') {
    await readStream(request)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 }))
    return
  }

  if (url.pathname === '/api/auth/get-session') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ user: { id: 'user-1', email: 'tester@example.test', tier: 'free' } }))
    return
  }

  if (url.pathname === '/api/workspace/funded-models') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ models: [{ id: 'free', label: 'DeepSeek 4.1 Flash' }], defaultModel: 'free' }))
    return
  }

  if (url.pathname === '/api/workspace/inference/v1/messages') {
    const body = await readStream(request)
    seen.inference.push({ body, headers: request.headers })
    // Same stub, two shapes: the relay must pass SSE through untouched.
    if (body?.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(sseChunk('message_start', { type: 'message_start', message: { id: 'msg_1' } }))
      response.write(sseChunk('content_block_delta', { type: 'content_block_delta', delta: { text: 'ok' } }))
      response.write(sseChunk('message_stop', { type: 'message_stop' }))
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ content: [{ type: 'text', text: 'stub' }] }))
    return
  }

  response.writeHead(404, { 'content-type': 'application/json' })
  response.end('{}')
})

await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
const apiOrigin = `http://127.0.0.1:${api.address().port}`
process.env.TEKUCODE_AUTH_URL = apiOrigin
process.env.TEKUCODE_API_URL = apiOrigin

/* ------------------------------------------------------------------- imports */

const paths = await import('../src/paths.mjs')
const dpop = await import('../src/dpop.mjs')
const config = await import('../src/config.mjs')
const mcp = await import('../src/mcp.mjs')
const probeModule = await import('../src/probe.mjs')

/* --------------------------------------------------------------------- tests */

check('jsonc: comments and trailing commas are removed', () => {
  const parsed = config.parseJsonc(`{
    // a comment
    "url": "http://127.0.0.1:1/v1", /* block */
    "list": [1, 2, 3,],
  }`)
  equal(JSON.parse(parsed), { url: 'http://127.0.0.1:1/v1', list: [1, 2, 3] }, 'jsonc parse')
})

check('jsonc: a comment marker inside a string survives', () => {
  const parsed = config.parseJsonc('{"a": "x // y /* z */", "b": 1}')
  equal(JSON.parse(parsed), { a: 'x // y /* z */', b: 1 }, 'string content')
})

check('modelEntry: label and limits come from the catalogue', () => {
  const { id, entry } = config.modelEntry({ id: 'free', label: 'DeepSeek 4.1 Flash', limit: { context: 1, output: 2 } })
  equal(id, 'free', 'id')
  equal(entry.name, 'DeepSeek 4.1 Flash', 'name')
  equal(entry.limit, { context: 1, output: 2 }, 'limit')
  equal(entry.capabilities.tools, true, 'tools')
})

check('modelEntry: missing limits fall back to the endpoint shape', () => {
  const { entry } = config.modelEntry({ id: 'free' })
  equal(entry.limit, { context: 200000, output: 32768 }, 'defaults')
})

check('mcp: local server normalises', () => {
  equal(
    mcp.normalize('browse', { command: ['/bin/browse', 'mcp'], environment: { A: '1' }, pool: true }),
    { type: 'local', command: ['/bin/browse', 'mcp'], pool: true, environment: { A: '1' } },
    'local',
  )
})

check('mcp: remote server normalises and keeps oauth=false', () => {
  const remote = mcp.normalize('docs', { url: 'https://example.test/mcp', headers: { A: 'b' }, oauth: false })
  equal(remote.type, 'remote', 'type')
  equal(remote.url, 'https://example.test/mcp', 'url')
  equal(remote.oauth, false, 'oauth')
  equal(remote.headers, { A: 'b' }, 'headers')
})

check('mcp: bad names, commands and urls are refused', () => {
  for (const [name, value] of [
    ['bad name', { command: ['/bin/true'] }],
    ['ok', { command: [] }],
    ['ok', { command: ['/bin/true'], environment: { A: 1 } }],
    ['ok', { url: 'ftp://example.test' }],
    ['ok', { command: ['/bin/true'], timeout: { startup: 0 } }],
  ]) {
    let threw = false
    try {
      mcp.normalize(name, value)
    } catch {
      threw = true
    }
    assert(threw, `expected ${JSON.stringify(value)} to be refused`)
  }
})

check('mcp: argv parses a local command with env', () => {
  equal(
    mcp.fromArgv(['--', '/bin/browse', 'mcp', '--env', 'A=1']),
    { type: 'local', command: ['/bin/browse', 'mcp', '--env', 'A=1'] },
    'command after -- is taken verbatim',
  )
  equal(
    mcp.fromArgv(['--env', 'A=1', '--', '/bin/browse']),
    { type: 'local', command: ['/bin/browse'], environment: { A: '1' } },
    'flags before --',
  )
})

check('mcp: argv parses a remote server with headers', () => {
  equal(
    mcp.fromArgv(['--url', 'https://example.test/mcp', '--header', 'Authorization=Bearer x']),
    { type: 'remote', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer x' } },
    'remote',
  )
})

check('mcp: store round-trips through disk and removes', async () => {
  await mcp.add('echo', { command: [process.execPath, 'test/fixtures/mcp-echo-server.mjs'] })
  const listed = await mcp.list()
  assert('echo' in listed.servers, 'server listed')
  assert((await mcp.get('echo')).type === 'local', 'server retrievable')
  assert(await mcp.remove('echo'), 'remove reports true')
  assert(!(await mcp.get('echo')), 'server gone')
  assert(!(await mcp.remove('echo')), 'second remove reports false')
})

check('mcp: the store file is mode 600', async () => {
  await mcp.add('echo', { command: ['/bin/true'] })
  const mode = (await import('node:fs')).statSync(paths.mcpFile).mode & 0o777
  equal(mode, 0o600, 'mode')
  await mcp.remove('echo')
})

check('probe: the fixture server answers the handshake', async () => {
  // The probe resolves the fixture relative to this repo, not the cwd.
  const fixture = new URL('./fixtures/mcp-echo-server.mjs', import.meta.url).pathname
  const result = await probeModule.probe({ type: 'local', command: [process.execPath, fixture] })
  equal(result.serverInfo?.name, 'echo-fixture', 'serverInfo')
  equal(result.tools.map((tool) => tool.name), ['echo'], 'tools')
})

check('probe: a command that does not exist fails cleanly', async () => {
  let error
  try {
    await probeModule.probe({ type: 'local', command: ['/nonexistent/mcp-server'] })
  } catch (caught) {
    error = caught
  }
  assert(error, 'expected a probe error')
})

check('config: user providers and MCP servers survive the merge', async () => {
  const userDir = join(home, 'user-config', 'opencode')
  mkdirSync(userDir, { recursive: true })
  const userFile = join(userDir, 'opencode.json')
  writeFileSync(
    userFile,
    JSON.stringify({
      providers: { llamacpp: { name: 'llama.cpp', package: 'aisdk:@ai-sdk/openai-compatible', models: {} } },
      mcp: { servers: { browse: { type: 'local', command: ['/bin/browse', 'mcp'] } } },
      theme: 'grass',
    }),
  )
  process.env.TEKUCODE_USER_CONFIG_DIR = join(home, 'user-config', 'opencode')
  const before = hash(userFile)

  await mcp.add('echo', { command: ['/bin/true'] })
  const { config: merged, selected } = await config.buildConfig({
    relayOrigin: 'http://127.0.0.1:12345',
    relayKey: 'run-key',
    models: [{ id: 'free', label: 'DeepSeek' }],
  })

  assert(merged.providers.llamacpp, 'user provider kept')
  assert(merged.providers.tekucode, 'tekucode provider added')
  equal(merged.providers.tekucode.settings.baseURL, 'http://127.0.0.1:12345/v1', 'relay baseURL')
  equal(merged.model, 'tekucode/free', 'default model')
  equal(selected, 'free', 'selected model')
  assert(merged.mcp.servers.browse, 'user mcp server kept')
  assert(merged.mcp.servers.echo, 'app mcp server added')
  equal(merged.theme, 'grass', 'unrelated keys kept')
  equal(hash(userFile), before, 'user config untouched')

  await mcp.remove('echo')
  delete process.env.TEKUCODE_USER_CONFIG_DIR
})

check('config: the generated file is written mode 600', async () => {
  await config.writeConfig({ providers: {} })
  const mode = (await import('node:fs')).statSync(paths.opencodeFile).mode & 0o777
  equal(mode, 0o600, 'mode')
})

check('launchEnv: drops the desktop app environment, repoints XDG', () => {
  const env = config.launchEnv({
    PATH: '/usr/bin',
    FREECODE_CLIENT: 'desktop',
    FREECODE_ENGINE_BINARY: '/somewhere',
    XDG_CONFIG_HOME: '/home/x/.freecode/native/desktop/config',
    XDG_DATA_HOME: '/home/x/.freecode/native/data',
    OPENCODE_SESSION_ID: 'ses_freecode_chat',
  })
  assert(env.PATH === '/usr/bin', 'PATH preserved')
  assert(!('FREECODE_CLIENT' in env), 'FREECODE_* dropped')
  assert(!('OPENCODE_SESSION_ID' in env), 'session id dropped')
  equal(env.XDG_CONFIG_HOME, join(home, 'config'), 'config home')
  equal(env.XDG_DATA_HOME, join(home, 'data'), 'data home')
  equal(env.TEKUCODE, '1', 'marker')
})

check('auth: a stored credential refreshes and reports the account', async () => {
  const key = await dpop.generateKey()
  writeFileSync(paths.sessionFile, JSON.stringify({ version: 1, refreshToken: 'refresh-1', key }), { mode: 0o600 })
  const auth = await import('../src/auth.mjs')
  const who = await auth.account()
  equal(who?.email, 'tester@example.test', 'account email')
  const { models } = await auth.fundedModels()
  equal(models.map((model) => model.id), ['free'], 'funded models')

  // The refresh must have rotated the stored token.
  const stored = JSON.parse(readFileSync(paths.sessionFile, 'utf8'))
  equal(stored.refreshToken, 'refresh-2', 'refresh token rotated')

  const tokenCall = seen.headers.find((entry) => entry.path === '/api/auth/oauth2/token')
  assert(tokenCall.headers.dpop, 'refresh carried a DPoP proof')
  const sessionCall = seen.headers.find((entry) => entry.path === '/api/auth/get-session')
  equal(sessionCall.headers.authorization, 'DPoP access-1', 'authorization scheme')
  assert(sessionCall.headers['x-freecode-machine-identity'], 'machine identity header')
})

check('config: the unattended agent follows the engine generation', async () => {
  // The two generations are mutually exclusive — a 1.x engine refuses a file
  // carrying the 2.x permissions ruleset, and keeps a 2.x `agents` entry's id
  // while dropping its prompt. Either failure leaves an agent that stops to ask
  // a question nobody is there to answer.
  const v1 = await config.buildConfig({
    relayOrigin: 'http://127.0.0.1:1',
    relayKey: 'k',
    models: [{ id: 'free' }],
    engineMajor: 1,
  })
  const v2 = await config.buildConfig({
    relayOrigin: 'http://127.0.0.1:1',
    relayKey: 'k',
    models: [{ id: 'free' }],
    engineMajor: 2,
  })

  equal(v2.config.agent, undefined, 'v2 writes only the plural key')
  equal(v1.config.agents, undefined, 'v1 writes only the singular key')

  const one = v1.config.agent.autonomous
  const two = v2.config.agents.autonomous

  equal(one.mode, 'primary', 'v1 agent is primary')
  assert(one.prompt.includes('Never stop to ask'), 'v1 prompt is the unattended one')
  equal(one.permission.question, 'deny', 'v1 denies questions')
  equal(one.system, undefined, 'v1 entry carries no v2 field')

  equal(two.mode, 'primary', 'v2 agent is primary')
  assert(two.system.includes('Never stop to ask'), 'v2 prompt is the unattended one')
  equal(two.prompt, undefined, 'v2 entry carries no v1 field')
  assert(
    two.permissions.some((rule) => rule.action === 'question' && rule.effect === 'deny' && rule.resource === '*'),
    'v2 denies questions as a ruleset',
  )
  for (const rule of two.permissions) {
    equal(Object.keys(rule).sort(), ['action', 'effect', 'resource'], 'rule has exactly the schema fields')
  }
})

check('relay: rejects a request without the run key', async () => {
  const { startRelay } = await import('../src/relay.mjs')
  const relay = await startRelay({ model: 'free' })
  try {
    const response = await fetch(`${relay.origin}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'wrong' },
      body: JSON.stringify({ model: 'free', messages: [] }),
    })
    equal(response.status, 401, 'status')
  } finally {
    await relay.stop()
  }
})

check('relay: forwards the model id and Freecode surface headers', async () => {
  const { startRelay } = await import('../src/relay.mjs')
  const relay = await startRelay({ model: 'free' })
  try {
    const response = await fetch(`${relay.origin}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': relay.key },
      body: JSON.stringify({ model: 'tekucode/free', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    })
    const body = await response.json()
    equal(response.status, 200, 'status')
    equal(body.content[0].text, 'stub', 'upstream body')

    const last = seen.inference.at(-1)
    equal(last.body.model, 'free', 'provider prefix stripped')
    equal(last.headers['x-freecode-surface'], 'desktop', 'surface header')
    equal(last.headers.authorization, 'DPoP access-1', 'signed upstream call')
    assert(last.headers.dpop, 'upstream carried a DPoP proof')
  } finally {
    await relay.stop()
  }
})

check('relay: streaming replies are piped, not buffered', async () => {
  const { startRelay } = await import('../src/relay.mjs')
  const relay = await startRelay({ model: 'free' })
  try {
    const response = await fetch(`${relay.origin}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': relay.key },
      body: JSON.stringify({ model: 'free', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    equal(response.status, 200, 'status')
    const contentType = response.headers.get('content-type') ?? ''
    assert(contentType.includes('event-stream'), `content-type was ${contentType}`)
    const text = await response.text()
    assert(text.includes('message_start'), 'first event arrived')
    assert(text.includes('message_stop'), 'last event arrived')
    assert(text.trimEnd().endsWith('data: {"type":"message_stop"}'), `framing preserved, got ${text.slice(-60)}`)
  } finally {
    await relay.stop()
  }
})

/* -------------------------------------------------------------------- runner */

let failed = 0
for (const { name, fn } of checks) {
  try {
    await fn()
    process.stdout.write(`ok    ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`FAIL  ${name}\n      ${error.message}\n`)
  }
}

api.close()
process.stdout.write(`\n${checks.length - failed}/${checks.length} passed\n`)
process.exit(failed ? 1 : 0)
