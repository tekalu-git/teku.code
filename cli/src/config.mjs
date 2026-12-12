/**
 * Build the opencode config this app runs on.
 *
 * Three sources are merged, in this order:
 *
 *   1. your own opencode config (`~/.config/opencode/opencode.json`) — read only
 *   2. the `tekucode` provider — the funded model, pointed at the loopback relay
 *   3. MCP servers from this app's store (`~/.tekucode/mcp.json`)
 *
 * The app never writes your global config; the merge happens here and the
 * result goes to `~/.tekucode/config/opencode/opencode.json`, which the child
 * engine reads through `XDG_CONFIG_HOME`. Both `providers` and `mcp.servers`
 * are merged key by key — opencode replaces a whole top-level key when it reads
 * a higher-priority source, so handing it a partial config would drop your
 * `llamacpp` provider or your `browse` server.
 */
import { readFile, writeFile, mkdir, chmod, copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cacheDir, configDir, dataDir, home, opencodeFile, stateDir, userConfigDir } from './paths.mjs'
import { list as listMcp } from './mcp.mjs'

export const PROVIDER_ID = 'tekucode'
export const PROVIDER_PACKAGE = '@opencode/ai/providers/anthropic-compatible'

/** The old project's grass theme, shipped with the app (`themes/grass.json`). */
const THEME_SOURCE = fileURLToPath(new URL('../themes/grass.json', import.meta.url))

/** Strip `//` and block comments and trailing commas, leaving strings intact. */
export function parseJsonc(text) {
  let out = ''
  let index = 0
  while (index < text.length) {
    const char = text[index]
    const next = text[index + 1]
    if (char === '"') {
      // Copy the string verbatim: a `//` inside a URL is not a comment.
      let end = index + 1
      while (end < text.length) {
        if (text[end] === '\\') {
          end += 2
          continue
        }
        if (text[end] === '"') break
        end += 1
      }
      out += text.slice(index, end + 1)
      index = end + 1
      continue
    }
    if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && next === '*') {
      const close = text.indexOf('*/', index + 2)
      index = close === -1 ? text.length : close + 2
      continue
    }
    out += char
    index += 1
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

async function readConfigFile(directory) {
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const path = join(directory, name)
    try {
      return { path, value: JSON.parse(parseJsonc(await readFile(path, 'utf8'))) }
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw new Error(`could not read ${path}: ${error.message}`)
    }
  }
  return undefined
}

/** Your own config, or `{}` when there is none. */
export async function readUserConfig() {
  const found = await readConfigFile(userConfigDir())
  if (!found || found.value === null || typeof found.value !== 'object' || Array.isArray(found.value)) {
    return { config: {}, path: found?.path }
  }
  return { config: found.value, path: found.path }
}

/**
 * One funded model as an opencode model entry.
 *
 * Freecode's catalogue is the authority on what the account may run, so ids and
 * labels come from there; limits fall back to what the endpoint advertises.
 */
export function modelEntry(funded) {
  const id = funded?.id ?? funded?.model ?? funded?.slug
  if (typeof id !== 'string' || !id) throw new Error('funded model has no id')
  const limit = funded?.limit ?? {}
  return {
    id,
    entry: {
      name: funded?.label ?? funded?.name ?? id,
      type: 'chat',
      capabilities: { tools: true, input: ['text'], output: ['text'] },
      limit: {
        context: Number(limit.context ?? funded?.context ?? 200_000),
        output: Number(limit.output ?? funded?.max_output ?? 32_768),
      },
    },
  }
}

/**
 * @param {object} input
 * @param {string} input.relayOrigin   loopback origin the relay listens on
 * @param {string} input.relayKey      per-run key the engine must present
 * @param {Array<object>} input.models funded catalogue
 * @param {string} [input.defaultModel]
 */
export async function buildConfig({ relayOrigin, relayKey, models, defaultModel }) {
  const { config: user, path } = await readUserConfig()
  const { servers } = await listMcp()

  const providerModels = {}
  for (const funded of models) {
    const { id, entry } = modelEntry(funded)
    providerModels[id] = entry
  }
  const modelIds = Object.keys(providerModels)
  if (!modelIds.length) throw new Error('no funded models to configure')
  const selected = defaultModel && providerModels[defaultModel] ? defaultModel : modelIds[0]

  // Anything the user already had for this provider id is replaced wholesale:
  // the relay origin and key are per run.
  const providers = {
    ...(user.providers ?? {}),
    [PROVIDER_ID]: {
      name: 'TekuCode',
      canonical: 'anthropic',
      package: PROVIDER_PACKAGE,
      settings: { baseURL: `${relayOrigin}/v1`, apiKey: relayKey },
      models: providerModels,
    },
  }

  const merged = {
    ...user,
    // Project config files would otherwise add their own model/MCP entries
    // under a working directory this app knows nothing about.
    providers,
    mcp: {
      ...(user.mcp ?? {}),
      servers: { ...(user.mcp?.servers ?? {}), ...servers },
    },
    // The grass theme ships here; a theme you already chose stays yours.
    theme: user.theme ?? 'grass',
    model: `${PROVIDER_ID}/${selected}`,
  }

  return { config: merged, selected, userConfigPath: path, mcpCount: Object.keys(servers).length }
}

/** Theme files live beside the config, which is where the engine looks. */
export async function installTheme() {
  const directory = join(configDir, 'themes')
  await mkdir(directory, { recursive: true })
  const target = join(directory, 'grass.json')
  await copyFile(THEME_SOURCE, target).catch(() => {})
  return target
}

/** Write the generated config where the child engine will find it. */
export async function writeConfig(config) {
  await mkdir(configDir, { recursive: true })
  await writeFile(opencodeFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  await chmod(opencodeFile, 0o600).catch(() => {})
  await installTheme()
  return opencodeFile
}

/**
 * Environment for the child engine.
 *
 * The desktop app's variables are dropped rather than inherited: they point at
 * its own XDG tree (and its relay key), so a child that kept them would write
 * into the closed-source install instead of this app's directory. `XDG_*` is
 * repointed at `~/.tekucode`, and `--standalone` keeps the engine off the
 * background service that belongs to the desktop app.
 */
export function launchEnv(base = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(base)) {
    if (key.startsWith('FREECODE_')) continue
    if (key === 'OPENCODE_SESSION_ID' || key === 'OPENCODE_PASSWORD' || key === 'OPENCODE_TERMINAL') continue
    if (key.startsWith('XDG_')) continue
    env[key] = value
  }
  return {
    ...env,
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: dataDir,
    XDG_CACHE_HOME: cacheDir,
    XDG_STATE_HOME: stateDir,
    TEKUCODE: '1',
  }
}
