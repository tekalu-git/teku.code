/* The shapes below are decoded from Freecode HTTP responses and device payloads this app does not own.
   The `record`, `text` and `number` helpers are the parse boundary; everything past them is typed. */
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread -- see the boundary note above */
/**
 * The opencode config that turns the funded model into a provider the engine can run.
 *
 * The desktop app never edits your own config. It writes one explicit config file — passed to the
 * engine as `OPENCODE_CONFIG` — that is merged above your global config, and only carries the keys
 * it owns:
 *
 *   providers          this install's `tekucode` provider, and nothing else
 *   enabled_providers  `tekucode`, which denies every other provider the engine would otherwise list
 *   model              the funded model, so a new session starts on it
 *
 * `providers` is written whole rather than merged with your file because a higher-priority config
 * replaces that top-level key anyway, so the catalog providers this build has no funded route to —
 * Ollama Cloud, Nvidia, a local llama.cpp server — never reach the picker. Your own config keeps
 * them for the CLI; this file only governs the engine this app starts. `enabled_providers` is what
 * removes the ones the catalog adds on its own, since those are not in any config file's `providers`.
 *
 * MCP servers are deliberately not written here — they stay in the config the app's own MCP screen
 * edits, so adding one takes effect without a restart.
 */
import { chmod, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { opencodeFile } from "./paths"

export const PROVIDER_ID = "tekucode"

export const PROVIDER_PACKAGE = "@opencode/ai/providers/anthropic-compatible"

type Json = Record<string, unknown>

function record(value: unknown) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined
}

export type FundedModel = { id: string; name: string; context?: number; output?: number }

/**
 * One funded model as an opencode model entry.
 *
 * The limits are the model's real ones, not guesses: the relay forwards a full 1M-token prompt and the
 * upstream accepts it, so declaring 200K made the app compact early and drop history it never had to
 * drop. Output follows the same rule — the ceiling is what the upstream will emit, and the app should
 * not trim a long answer to suit a number it invented.
 */
export function modelEntry(funded: Record<string, unknown>) {
  const id = text(funded.id) ?? text(funded.model) ?? text(funded.slug)

  if (!id) throw new Error("funded model has no id")

  const limit = record(funded.limit) ?? {}

  return {
    id,
    entry: {
      name: text(funded.label) ?? text(funded.name) ?? id,
      type: "chat",
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      limit: {
        context: number(limit.context) ?? number(funded.context) ?? 1_000_000,
        output: number(limit.output) ?? number(funded.max_output) ?? 64_000,
      },
    },
  }
}

function text(value: unknown) {
  return typeof value === "string" && value ? value : undefined
}

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export type BuiltConfig = { config: Json; selected: string }

/**
 * Merge the provider into your config.
 *
 * Nothing the user already had for this provider id survives: the relay origin and key are per run.
 *
 * The catalog's own providers (Ollama Cloud, Nvidia, the local llama.cpp the user had) are denied here
 * rather than filtered in the renderer: `enabled_providers` turns into a deny-all policy with one allow,
 * so the engine never lists them, never offers them for a session and never spends a startup on a
 * provider this build has no funded route to. Your own config is left untouched; only this file, which
 * the engine reads above it, carries the restriction.
 */
export async function buildConfig(input: {
  relayOrigin: string
  relayKey: string
  models: readonly Record<string, unknown>[]
  defaultModel?: string
}): Promise<BuiltConfig> {
  const providerModels: Json = {}

  for (const funded of input.models) {
    const { id, entry } = modelEntry(funded)

    providerModels[id] = entry
  }

  const modelIds = Object.keys(providerModels)

  if (!modelIds.length) throw new Error("no funded models to configure")

  const selected =
    input.defaultModel && providerModels[input.defaultModel] ? input.defaultModel : (modelIds[0] as string)

  const provider = {
    name: "TekuCode",
    canonical: "anthropic",
    package: PROVIDER_PACKAGE,
    settings: { baseURL: `${input.relayOrigin}/v1`, apiKey: input.relayKey },
    models: providerModels,
  }

  return {
    config: {
      // oxlint-disable-next-line anti-slop/no-known-value-widening -- wire payload keyed by provider id
      providers: { [PROVIDER_ID]: provider },
      enabled_providers: [PROVIDER_ID],
      model: `${PROVIDER_ID}/${selected}`,
    },
    selected,
  }
}

/** Write the generated config where the engine reads it, and return the path. */
export async function writeConfig(config: Json) {
  await mkdir(path.dirname(opencodeFile), { recursive: true })
  await writeFile(opencodeFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  await chmod(opencodeFile, 0o600).catch(() => {})

  return opencodeFile
}
