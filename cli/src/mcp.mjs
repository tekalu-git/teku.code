/**
 * MCP server store for this app, kept separate from any other config.
 *
 * Shape is opencode's own `mcp.servers` record, so a server added here is a
 * plain config entry once the app launches — nothing is translated:
 *
 *   local   { type:'local',  command:['bin','arg'], cwd?, environment?, disabled?, timeout?, pool? }
 *   remote  { type:'remote', url, headers?, oauth?, disabled?, timeout?, pool? }
 *
 * Written to `~/.tekucode/mcp.json` as `{ "servers": { <name>: <config> } }`.
 */
import { mkdir, readFile, rename, writeFile, chmod } from 'node:fs/promises'
import { dirname } from 'node:path'
import { mcpFile } from './paths.mjs'

export class McpError extends Error {
  constructor(message) {
    super(message)
    this.name = 'McpError'
  }
}

/** Server names become config keys and tool prefixes, so keep them boring. */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const isString = (value) => typeof value === 'string'

function stringRecord(value, field) {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new McpError(`${field} must be an object of strings`)
  }
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!isString(entry)) throw new McpError(`${field}.${key} must be a string`)
    out[key] = entry
  }
  return out
}

async function readState() {
  try {
    const parsed = JSON.parse(await readFile(mcpFile, 'utf8'))
    const servers = parsed?.servers
    if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) return { servers: {} }
    return { servers: { ...servers } }
  } catch {
    return { servers: {} }
  }
}

export async function list() {
  return await readState()
}

/** Validate one server entry and return the normalised form. */
export function normalize(name, config) {
  if (!isString(name) || !NAME_PATTERN.test(name)) {
    throw new McpError(`invalid server name "${name}" (letters, digits, . _ -; max 64)`)
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new McpError('server config must be an object')
  }

  const type = config.type ?? (config.url ? 'remote' : 'local')
  const shared = {}
  if (config.disabled !== undefined) {
    if (typeof config.disabled !== 'boolean') throw new McpError('disabled must be a boolean')
    shared.disabled = config.disabled
  }
  if (config.pool !== undefined) {
    if (typeof config.pool !== 'boolean') throw new McpError('pool must be a boolean')
    shared.pool = config.pool
  }
  if (config.timeout !== undefined) {
    if (config.timeout === null || typeof config.timeout !== 'object' || Array.isArray(config.timeout)) {
      throw new McpError('timeout must be an object of millisecond values')
    }
    const timeout = {}
    for (const key of ['startup', 'catalog', 'execution']) {
      const value = config.timeout[key]
      if (value === undefined) continue
      if (!Number.isInteger(value) || value <= 0) throw new McpError(`timeout.${key} must be a positive integer`)
      timeout[key] = value
    }
    shared.timeout = timeout
  }

  if (type === 'local') {
    if (!Array.isArray(config.command) || config.command.length === 0 || !config.command.every(isString)) {
      throw new McpError('command must be a non-empty array of strings')
    }
    const local = { type: 'local', command: [...config.command], ...shared }
    if (config.cwd !== undefined) {
      if (!isString(config.cwd)) throw new McpError('cwd must be a string')
      local.cwd = config.cwd
    }
    const environment = stringRecord(config.environment, 'environment')
    if (environment !== undefined) local.environment = environment
    return local
  }

  if (type === 'remote') {
    if (!isString(config.url) || !/^https?:\/\//i.test(config.url)) {
      throw new McpError('url must be an http(s) URL')
    }
    const remote = { type: 'remote', url: config.url, ...shared }
    const headers = stringRecord(config.headers, 'headers')
    if (headers !== undefined) remote.headers = headers
    if (config.oauth === false) remote.oauth = false
    return remote
  }

  throw new McpError(`unknown server type "${type}"`)
}

/** Atomic write: a torn file would cost every configured server. */
async function writeState(state) {
  await mkdir(dirname(mcpFile), { recursive: true })
  const temporary = `${mcpFile}.tmp`
  await writeFile(temporary, `${JSON.stringify({ version: 1, ...state }, null, 2)}\n`, { mode: 0o600 })
  await chmod(temporary, 0o600).catch(() => {})
  await rename(temporary, mcpFile)
}

export async function add(name, config) {
  const normalized = normalize(name, config)
  const state = await readState()
  state.servers[name] = normalized
  await writeState(state)
  return normalized
}

export async function remove(name) {
  const state = await readState()
  if (!(name in state.servers)) return false
  delete state.servers[name]
  await writeState(state)
  return true
}

export async function get(name) {
  const state = await readState()
  const config = state.servers[name]
  return config === undefined ? undefined : normalize(name, config)
}

/**
 * Parse the CLI's `--env` / `--header` flags and the command tail.
 *
 *   mcp add browse -- /home/tekalu/.local/bin/browse mcp
 *   mcp add docs --url https://example/mcp --header Authorization=Bearer\ x
 */
export function fromArgv(argv) {
  const command = []
  const environment = {}
  const headers = {}
  let url
  let cwd

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--url') {
      url = argv[++index]
      continue
    }
    if (token === '--cwd') {
      cwd = argv[++index]
      continue
    }
    if (token === '--env') {
      const pair = argv[++index] ?? ''
      const split = pair.indexOf('=')
      if (split < 1) throw new McpError('--env expects KEY=value')
      environment[pair.slice(0, split)] = pair.slice(split + 1)
      continue
    }
    if (token === '--header') {
      const pair = argv[++index] ?? ''
      const split = pair.indexOf('=')
      if (split < 1) throw new McpError('--header expects Name=value')
      headers[pair.slice(0, split)] = pair.slice(split + 1)
      continue
    }
    if (token === '--') {
      command.push(...argv.slice(index + 1))
      break
    }
    throw new McpError(`unknown flag "${token}" (use -- before the command)`)
  }

  if (url) {
    const config = { type: 'remote', url }
    if (Object.keys(headers).length) config.headers = headers
    return config
  }
  if (!command.length) throw new McpError('a local server needs a command after `--`')
  const config = { type: 'local', command }
  if (cwd) config.cwd = cwd
  if (Object.keys(environment).length) config.environment = environment
  return config
}
