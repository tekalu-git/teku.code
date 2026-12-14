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

/** A plain object, or `{}` — the shape guard for anything read off disk. */
function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/** The agent ids this app ships a prompt for. */
export const BRANDED_AGENTS = ['build', 'plan']

export const PROVIDER_ID = 'tekucode'
export const PROVIDER_PACKAGE = '@opencode/ai/providers/anthropic-compatible'

/** The old project's grass theme, shipped with the app (`themes/grass.json`). */
const THEME_SOURCE = fileURLToPath(new URL('../themes/grass.json', import.meta.url))

/** This app's agent prompt, shipped with the app (`prompts/tekucode.md`). */
const AGENT_PROMPT_SOURCE = fileURLToPath(new URL('../prompts/tekucode.md', import.meta.url))

/**
 * The unattended agent's prompt, shipped with the app (`prompts/autonomous.md`).
 *
 * Separate from the voice prompt on purpose: `build` and `plan` talk to someone
 * who is present and can answer a question, so their rules assume a conversation.
 * This one runs while nobody is looking, so its rules are about not stopping.
 */
const AUTONOMOUS_PROMPT_SOURCE = fileURLToPath(new URL('../prompts/autonomous.md', import.meta.url))

/**
 * The present-user agent prompt, or '' when it is missing.
 *
 * `build` and `plan` talk to someone who can answer a question, so their rules
 * assume a conversation. `autonomous` gets its own, below.
 */
export async function readAgentPrompt() {
  try {
    return (await readFile(AGENT_PROMPT_SOURCE, 'utf8')).trim()
  } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw new Error(`could not read ${AGENT_PROMPT_SOURCE}: ${error.message}`)
  }
}

/** The unattended agent's prompt, or '' when it is missing. */
export async function readAutonomousPrompt() {
  try {
    return (await readFile(AUTONOMOUS_PROMPT_SOURCE, 'utf8')).trim()
  } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw new Error(`could not read ${AUTONOMOUS_PROMPT_SOURCE}: ${error.message}`)
  }
}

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
/**
 * The agents this app installs beside the engine's own.
 *
 * `build` and `plan` are the two people expect; `autonomous` is the third: a
 * primary agent for work that runs unattended for hours. It is a primary rather
 * than a subagent because the user starts their day by switching to it, and it
 * carries its own prompt — the present-user rules would have it stop and ask.
 *
 * Nothing here overrides a config entry the user wrote: an existing entry for the
 * same id keeps its fields, and only a missing `prompt`/`system` is filled in.
 *
 * @returns {Promise<object>} the record merged into `agents`
 */
export async function buildAgentEntries() {
  const prompt = await readAgentPrompt()
  const autonomous = await readAutonomousPrompt()
  const entries = {}

  for (const id of prompt ? BRANDED_AGENTS : []) entries[id] = { prompt }

  // Nobody is at the keyboard, so nothing may block on a prompt. `question` is
  // denied outright — an unanswered question ends the run — and edits are
  // allowed so a long task is not stalled waiting for approval that never
  // comes. Bash stays on the engine's default so a first run still shows what
  // it intends to execute.
  if (autonomous) {
    entries.autonomous = {
      description: "Unattended work — runs a task to completion without asking anything",
      mode: "primary",
      prompt: autonomous,
      permission: { question: "deny", edit: "allow", todowrite: "allow" },
    }
  }

  return entries
}

/**
 * @param {object} input
 * @param {string} input.relayOrigin   loopback origin the relay listens on
 * @param {string} input.relayKey      per-run key the engine must present
 * @param {Array<object>} input.models funded catalogue
 * @param {string} [input.defaultModel]
 */
export async function buildConfig({ relayOrigin, relayKey, models, defaultModel, engineMajor = 1 }) {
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

  // The user's own entries win: an entry they wrote keeps every field, and a
  // missing prompt/system on it is filled in from here. This is what puts
  // `build`, `plan` and `autonomous` in the agent picker.
  const agents = await buildAgentEntries()
  const userAgents = record(user.agents)
  const mergedAgents = {}
  for (const [id, entry] of Object.entries({ ...agents, ...userAgents })) {
    const theirs = record(entry) ?? {}
    const ours = record(agents[id]) ?? {}
    if (theirs.prompt || theirs.system) {
      mergedAgents[id] = { ...ours, ...theirs }
      continue
    }
    mergedAgents[id] = { ...ours, ...theirs, ...(ours.prompt ? { prompt: ours.prompt } : {}) }
  }

  // opencode's config has two generations and they do not read each other's
  // agent key: V1 takes `agent` and honours each entry's `prompt`/permission, V2
  // takes `agents` with `system`. A V1 engine given only `agents` keeps the ids
  // and silently drops the prompt — the agent appears in the picker with no
  // instructions at all, which for `autonomous` means it stops and asks, the one
  // thing it must never do. Both keys are written, same ids, same text.
  // Both generations cannot be satisfied by one file, and each refuses the
  // other's key outright — V1 exits with "V2 permissions are not supported by
  // OpenCode V1" and refuses to start. So the shape is chosen for the engine
  // that will read it:
  //
  //   engine 1.x   agent   { prompt,     permission: { question: 'deny' } }
  //   engine 2.x   agents  { system,     permissions: [{ action, resource, effect }] }
  const v2 = engineMajor >= 2
  const agentEntries = {}
  for (const [id, entry] of Object.entries(mergedAgents)) {
    const text = entry.prompt ?? entry.system ?? ''
    const permissions = record(entry.permission)

    if (v2) {
      const rules = Object.entries(permissions).map(([action, effect]) => ({
        action,
        resource: '*',
        effect: typeof effect === 'string' ? effect : 'ask',
      }))
      agentEntries[id] = {
        description: entry.description,
        mode: entry.mode ?? 'primary',
        system: text,
        ...(rules.length ? { permissions: rules } : {}),
      }
      continue
    }

    agentEntries[id] = {
      description: entry.description,
      mode: entry.mode ?? 'primary',
      prompt: text,
      ...(Object.keys(permissions).length ? { permission: permissions } : {}),
    }
  }

  const merged = {
    ...user,
    // Project config files would otherwise add their own model/MCP entries
    // under a working directory this app knows nothing about.
    providers,
    ...(v2
      ? { agents: { ...record(user.agents), ...agentEntries } }
      : { agent: { ...record(user.agent), ...agentEntries } }),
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
