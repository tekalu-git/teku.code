#!/usr/bin/env node
/**
 * tekucode — opencode (MIT) with Freecode's funded models and your own MCP servers.
 *
 *   tekucode login            sign in with the device grant
 *   tekucode logout           forget the credential on this machine
 *   tekucode models           the funded catalogue for this account
 *   tekucode mcp list|add|remove|test
 *   tekucode doctor           engine, account, models, config, relay round-trip
 *   tekucode launch [args]    start the engine against this app's config
 *
 * The relay is loopback only and lives as long as the child engine does: its key
 * is generated per launch, so nothing else on the machine can drive the account.
 */
import { spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { account, AuthError, fundedModels, pollLogin, startLogin } from '../src/auth.mjs'
import { check as gateCheck, gateUrl, GateError, heartbeat, prime, shortFingerprint } from '../src/gate.mjs'
import { buildConfig, launchEnv, writeConfig } from '../src/config.mjs'
import * as mcp from '../src/mcp.mjs'
import * as oauth from '../src/oauth.mjs'
import { probe } from '../src/probe.mjs'
import { startRelay } from '../src/relay.mjs'
import { home, opencodeFile, sessionFile } from '../src/paths.mjs'

const USAGE = `tekucode — opencode with Freecode's funded models and your MCP servers

  tekucode login                    sign in (device code; opens the browser)
  tekucode logout                   remove this machine's credential
  tekucode models                   list funded models
  tekucode mcp list                 configured MCP servers
  tekucode mcp add <name> [flags]    add a server
      --url <url> [--header K=V]     remote server
      -- <command...> [--env K=V]    local server
  tekucode mcp remove <name>        remove a server
  tekucode mcp test <name>          run the MCP handshake and list tools
  tekucode mcp auth <name>          OAuth for a remote server that needs it
  tekucode mcp logout <name>        forget that server's token
  tekucode gate                     gate answer and this machine's id
  tekucode doctor [--offline]       check engine, account, models, relay
  tekucode launch [-- args]         run the engine on this app's config
  tekucode run <message...>         one-shot run (same config, no TUI)
  tekucode config                   show the generated config

Everything lives in ${home}; nothing is written to another app's files.`

function fail(message) {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

function engineBinary() {
  return process.env.TEKUCODE_OPENCODE || 'opencode'
}

async function requireAccount() {
  const signedIn = await account()
  if (!signedIn) {
    fail('not signed in — run `tekucode login`')
  }
  return signedIn
}

/**
 * Ask the gate before anything can run.
 *
 * This is the one place the app consents to being switched off, so it is called
 * from every path that reaches the model — `launch`, `run` and `doctor` — and
 * not from the paths that only read local state.
 */
async function requireGate() {
  try {
    const decision = await gateCheck()
    if (decision.cached) {
      process.stderr.write(`tekucode: gate ok (${decision.reason})\n`)
    }
    return decision
  } catch (error) {
    if (error instanceof GateError) {
      fail(`tekucode is not available on this machine (${error.reason})\n${error.message ?? ''}\n\ngate: ${gateUrl() ?? 'unset'}\nmachine: ${shortFingerprint()}`)
    }
    throw error
  }
}

async function cmdLogin() {
  const flow = await startLogin()
  process.stdout.write(`\nOpen ${flow.url}\n\nand enter the code: ${flow.userCode}\n\nwaiting...\n`)

  if (process.env.TEKUCODE_NO_BROWSER !== '1') {
    const opener = spawn('xdg-open', [flow.url], { stdio: 'ignore', detached: true })
    opener.on('error', () => {})
    opener.unref()
  }

  let interval = flow.intervalSeconds
  while (Date.now() < flow.expiresAt) {
    await new Promise((resolve) => setTimeout(resolve, interval * 1000))
    const polled = await pollLogin(flow)
    if (polled.status === 'authenticated') {
      process.stdout.write(`\nsigned in as ${polled.user.email ?? polled.user.id}\n`)
      return
    }
    if (polled.status === 'denied') fail('the sign-in was denied')
    if (polled.status === 'expired') fail('the code expired — run `tekucode login` again')
    if (polled.intervalSeconds) interval = polled.intervalSeconds
  }
  fail('the code expired — run `tekucode login` again')
}

async function cmdLogout() {
  await rm(sessionFile, { force: true })
  process.stdout.write('credential removed\n')
}

async function cmdModels() {
  await requireAccount()
  const { models, defaultModel } = await fundedModels()
  for (const model of models) {
    const id = model.id ?? model.model ?? model.slug
    const label = model.label ?? model.name ?? ''
    process.stdout.write(`${id === defaultModel ? '*' : ' '} ${id}${label ? `  ${label}` : ''}\n`)
  }
}

async function cmdMcp(argv) {
  const [action, name, ...rest] = argv
  if (!action || action === 'list') {
    const { servers } = await mcp.list()
    const entries = Object.entries(servers)
    if (!entries.length) {
      process.stdout.write('no MCP servers\n')
      return
    }
    for (const [key, config] of entries) {
      const where = config.type === 'remote' ? config.url : config.command.join(' ')
      process.stdout.write(`${key.padEnd(16)} ${config.type.padEnd(7)} ${where}\n`)
    }
    return
  }

  if (action === 'add') {
    if (!name) fail('usage: tekucode mcp add <name> [--url <url> | -- <command...>]')
    const config = mcp.fromArgv(rest)
    await mcp.add(name, config)
    process.stdout.write(`added ${name}\n`)
    return
  }

  if (action === 'auth') {
    if (!name) fail('usage: tekucode mcp auth <name>')
    const config = await mcp.get(name)
    if (!config || config.type !== 'remote') fail(`${name} is not a remote server`)
    const openUrl = (url) => {
      const child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true })
      child.on('error', () => {})
      child.unref()
    }
    process.stdout.write(`authorizing ${name}…\n`)
    const record = await oauth.authorize(name, config.url, openUrl)
    process.stdout.write(`authorized ${name} (expires ${new Date(record.expires_at).toLocaleString()})\n`)
    return
  }

  if (action === 'logout') {
    if (!name) fail('usage: tekucode mcp logout <name>')
    await oauth.forget(name)
    process.stdout.write(`forgot credentials for ${name}\n`)
    return
  }

  if (action === 'remove' || action === 'rm') {
    if (!name) fail('usage: tekucode mcp remove <name>')
    const removed = await mcp.remove(name)
    process.stdout.write(removed ? `removed ${name}\n` : `no server named ${name}\n`)
    return
  }

  if (action === 'test') {
    if (!name) fail('usage: tekucode mcp test <name>')
    const config = await mcp.get(name)
    if (!config) fail(`no server named ${name}`)
    const result = await probe(config, { server: name })
    const title = result.serverInfo?.name ?? name
    process.stdout.write(`${title} — ${result.tools.length} tool(s), protocol ${result.protocolVersion ?? '?'}\n`)
    for (const tool of result.tools) {
      process.stdout.write(`  ${tool.name}${tool.description ? `  ${String(tool.description).split('\n')[0]}` : ''}\n`)
    }
    return
  }

  fail(`unknown mcp action "${action}"`)
}

/** Run the engine on a fresh relay, then tear both down together. */
async function launchEngine(childArgs = []) {
  await requireGate()
  // The relay checks per request; priming means the first one is not refused
  // while the heartbeat is still in flight.
  if (gateUrl()) {
    const state = await prime()
    if (!state.allowed) fail(`tekucode is not available on this machine (${state.reason})`)
  }
  await requireAccount()
  const { models, defaultModel } = await fundedModels()
  const relay = await startRelay({ model: defaultModel })

  try {
    const { config, selected, mcpCount, userConfigPath } = await buildConfig({
      relayOrigin: relay.origin,
      relayKey: relay.key,
      models,
      defaultModel,
    })
    await writeConfig(config)
    process.stderr.write(
      `tekucode: model ${selected} · relay ${relay.origin} · ${mcpCount} mcp server(s)` +
        `${userConfigPath ? ` · merged ${userConfigPath}` : ''}\n`,
    )

    const child = spawn(engineBinary(), ['--standalone', ...childArgs], {
      env: launchEnv(),
      stdio: 'inherit',
    })

    const shutdown = async (signal) => {
      child.kill(signal)
      await relay.stop()
    }
    process.on('SIGINT', () => shutdown('SIGINT'))
    process.on('SIGTERM', () => shutdown('SIGTERM'))

    const code = await new Promise((resolve) => child.on('exit', (status) => resolve(status ?? 0)))
    await relay.stop()
    return code
  } catch (error) {
    await relay.stop()
    throw error
  }
}

async function cmdDoctor(argv) {
  const offline = argv.includes('--offline')
  const lines = []
  let ok = true
  const record = (label, value, good = true) => {
    lines.push(`${good ? 'ok  ' : 'FAIL'}  ${label.padEnd(22)} ${value}`)
    if (!good) ok = false
  }

  record('node', process.version)

  if (gateUrl()) {
    try {
      const decision = await gateCheck({ force: true })
      record('gate', `${gateUrl()} · allowed${decision.cached ? ' (cached)' : ''}`)
      await prime()
      const beat = heartbeat()
      record('gate heartbeat', beat.allowed ? 'allowing' : 'refusing', beat.allowed === true)
    } catch (error) {
      record('gate', `${gateUrl()} · ${error.reason ?? 'unknown'}: ${error.message ?? ''}`, false)
      process.stdout.write(`${lines.join('\n')}\n`)
      process.exit(1)
    }
  } else {
    record('gate', 'not configured (TEKUCODE_GATE_URL unset)', false)
  }

  // The engine is whatever `opencode` this machine has; report the version so a
  // mismatch with MCP support is obvious.
  const version = await new Promise((resolve) => {
    const child = spawn(engineBinary(), ['--version'], { env: launchEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.on('error', () => resolve(undefined))
    child.on('exit', () => resolve(out.trim() || undefined))
  })
  record('engine', version ?? `${engineBinary()} not found`, Boolean(version))

  const signedIn = await account()
  record('account', signedIn ? `${signedIn.email ?? signedIn.id} (${signedIn.tier ?? 'unknown tier'})` : 'not signed in', Boolean(signedIn))

  if (!signedIn) {
    process.stdout.write(`${lines.join('\n')}\n`)
    process.exit(1)
  }

  const { models, defaultModel } = await fundedModels().catch((error) => {
    record('funded models', error.message, false)
    return { models: [], defaultModel: undefined }
  })
  if (models.length) record('funded models', models.map((model) => model.id ?? model.model).join(', '))

  const relay = models.length ? await startRelay({ model: defaultModel }) : undefined
  try {
    const { config, selected, userConfigPath } = await buildConfig({
      relayOrigin: relay?.origin ?? 'http://127.0.0.1:1',
      relayKey: relay?.key ?? 'unused',
      models: models.length ? models : [{ id: 'free' }],
      defaultModel,
    })
    await writeConfig(config)
    record('config', `${opencodeFile} → ${selected}`)
    record('mcp servers', `${Object.keys(config.mcp?.servers ?? {}).length} merged`)
    record('user config', userConfigPath ? `${userConfigPath} (read, not modified)` : 'none found')

    if (relay && !offline) {
      const started = Date.now()
      const response = await fetch(`${relay.origin}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': relay.key },
        body: JSON.stringify({
          model: selected,
          max_tokens: 8,
          messages: [{ role: 'user', content: 'reply with the single word: ok' }],
        }),
        signal: AbortSignal.timeout(120_000),
      })
      const text = await response.text()
      let detail = text.slice(0, 120)
      try {
        const parsed = JSON.parse(text)
        detail = parsed.content?.[0]?.text?.trim() ?? parsed.error?.message ?? detail
      } catch {
        // leave the raw slice
      }
      record('inference', `${response.status} ${Date.now() - started}ms — ${detail}`, response.ok)
    }
  } finally {
    await relay?.stop()
  }

  process.stdout.write(`${lines.join('\n')}\n`)
  process.exit(ok ? 0 : 1)
}

/** Show the gate's answer and this machine's identifier, for the panel. */
async function cmdGate() {
  const url = gateUrl()
  process.stdout.write(`gate    ${url ?? 'unset (TEKUCODE_GATE_URL)'}\n`)
  process.stdout.write(`machine ${shortFingerprint()}\n`)
  if (!url) return
  try {
    const decision = await gateCheck({ force: true })
    process.stdout.write(`answer  allowed${decision.cached ? ' (cached)' : ''}\n`)
  } catch (error) {
    process.stdout.write(`answer  refused · ${error.reason ?? 'unknown'}\n`)
    if (error.message) process.stdout.write(`        ${error.message}\n`)
    process.exitCode = 1
  }
}

async function cmdConfig() {
  const { models, defaultModel } = await fundedModels()
  const relay = await startRelay({ model: defaultModel })
  try {
    const { config } = await buildConfig({
      relayOrigin: relay.origin,
      relayKey: relay.key,
      models,
      defaultModel,
    })
    process.stdout.write(`${JSON.stringify(config, null, 2)}\n`)
  } finally {
    await relay.stop()
  }
}

async function main() {
  const [command, ...argv] = process.argv.slice(2)
  try {
    switch (command) {
      case 'login':
        return await cmdLogin()
      case 'logout':
        return await cmdLogout()
      case 'models':
        return await cmdModels()
      case 'mcp':
        return await cmdMcp(argv)
      case 'doctor':
        return await cmdDoctor(argv)
      case 'gate':
        return await cmdGate()
      case 'config':
        return await cmdConfig()
      case 'run':
        return await launchEngine(['run', ...(argv[0] === '--' ? argv.slice(1) : argv)])
      case 'launch':
        return await launchEngine(argv[0] === '--' ? argv.slice(1) : argv)
      case undefined:
      case '--help':
      case '-h':
        process.stdout.write(`${USAGE}\n`)
        return
      default:
        fail(`unknown command "${command}"\n\n${USAGE}`)
    }
  } catch (error) {
    if (error instanceof AuthError && error.code === 'authentication_required') {
      fail('not signed in — run `tekucode login`')
    }
    fail(error instanceof Error ? error.message : String(error))
  }
}

// stdout is the artifact; every status line goes to stderr.
await main()
