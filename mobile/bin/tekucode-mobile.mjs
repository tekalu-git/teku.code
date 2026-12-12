#!/usr/bin/env node
/**
 * tekucode-mobile — TekuCode on the phone.
 *
 *   tekucode-mobile serve [--port 8787] [--open]   start the phone server
 *   tekucode-mobile login                          sign in without the UI
 *   tekucode-mobile logout                         forget the credential
 *   tekucode-mobile models                         funded catalogue
 *   tekucode-mobile doctor [--live]                account + models (+ a round trip)
 *
 * `serve` is the whole app: open the URL it prints in the phone browser, sign in
 * there, and every reply is fetched by this process and relayed to the UI.
 * Nothing is sent to a PC.
 */
import { spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { account, AuthError, fundedModels, pollLogin, startLogin } from '../../cli/src/auth.mjs'
import { sessionFile } from '../../cli/src/paths.mjs'
import { createApp } from '../server/app.mjs'
import { bareModel, openChat, ssePayloads, translateEvent, upstreamError } from '../server/inference.mjs'

const VERSION = '0.1.0'

const USAGE = `tekucode-mobile ${VERSION} — TekuCode, running on this phone

  tekucode-mobile serve [--port <n>] [--open]   start the app server
  tekucode-mobile login                         device-code sign in (no UI)
  tekucode-mobile logout                        remove this phone's credential
  tekucode-mobile models                        list funded models
  tekucode-mobile doctor [--live]               checks; --live spends a few tokens

The server listens on 127.0.0.1 only. Open the printed URL in the phone browser
(or add it to the home screen) and sign in there. Credential: ${sessionFile}`

function fail(message) {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

function flag(argv, name) {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}

function openUrl(url) {
  const candidates = ['termux-open-url', 'xdg-open']
  for (const command of candidates) {
    try {
      const child = spawn(command, [url], { stdio: 'ignore', detached: true })
      child.on('error', () => {})
      child.unref()
      return
    } catch {
      // next
    }
  }
}

async function cmdServe(argv) {
  const port = Number(flag(argv, '--port')) || 8787
  const app = await createApp({ port })

  process.stdout.write(
    [
      '',
      `  TekuCode Mobile ${VERSION}`,
      `  ${app.url}`,
      '',
      '  Open that URL on this phone. The run key is traded for a cookie and',
      '  dropped from the address bar. Sign in with the device code there.',
      '',
      '  Keep this terminal alive while you use the app.',
      '',
    ].join('\n'),
  )

  if (argv.includes('--open')) openUrl(app.url)

  const shutdown = async () => {
    await app.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  await new Promise(() => {})
}

async function cmdLogin() {
  const flow = await startLogin()
  process.stdout.write(`\nOpen ${flow.url}\nand enter the code: ${flow.userCode}\n`)
  openUrl(flow.url)
  let interval = flow.intervalSeconds
  while (Date.now() < flow.expiresAt) {
    await new Promise((resolve) => setTimeout(resolve, interval * 1000))
    const polled = await pollLogin(flow)
    if (polled.status === 'authenticated') {
      process.stdout.write(`\nsigned in as ${polled.user.email ?? polled.user.id}\n`)
      return
    }
    if (polled.status === 'denied') fail('the sign-in was denied')
    if (polled.status === 'expired') fail('the code expired — run the command again')
    if (polled.intervalSeconds) interval = polled.intervalSeconds
  }
}

async function cmdLogout() {
  await rm(sessionFile, { force: true })
  process.stdout.write('credential removed from this phone\n')
}

async function cmdModels() {
  const { models } = await fundedModels()
  for (const entry of models) process.stdout.write(`${entry.id}\t${entry.label ?? ''}\n`)
}

async function cmdDoctor(argv) {
  const checks = []
  const record = (name, ok, detail) => {
    checks.push(`${ok ? 'ok  ' : 'FAIL'}  ${name.padEnd(16)} ${detail}`)
  }
  const user = await account().catch(() => undefined)
  record('node', true, process.version)
  record('account', Boolean(user), user ? `${user.email ?? user.id}` : 'not signed in')
  if (!user) {
    process.stdout.write(`${checks.join('\n')}\n`)
    process.exit(1)
  }
  const { models, defaultModel } = await fundedModels()
  record('funded models', models.length > 0, models.map((entry) => entry.id).join(', '))

  if (argv.includes('--live')) {
    const started = Date.now()
    const response = await openChat({
      model: bareModel(defaultModel ?? models[0]?.id),
      messages: [{ role: 'user', content: 'reply with the single word: ok' }],
      maxTokens: 8,
      conversation: 'doctor',
      signal: AbortSignal.timeout(120_000),
    })
    if (!response.ok) {
      record('inference', false, await upstreamError(response))
    } else {
      let text = ''
      for await (const payload of ssePayloads(response.body)) {
        try {
          for (const frame of translateEvent(JSON.parse(payload))) {
            if (frame.type === 'text') text += frame.text
          }
        } catch {
          // ignore a malformed frame
        }
      }
      record('inference', true, `${Date.now() - started}ms — ${text.trim() || 'ok'}`)
    }
  }

  process.stdout.write(`${checks.join('\n')}\n`)
  process.exit(checks.every((line) => line.startsWith('ok')) ? 0 : 1)
}

async function main() {
  const [command, ...argv] = process.argv.slice(2)
  try {
    switch (command) {
      case undefined:
      case 'serve':
        return await cmdServe(argv)
      case 'login':
        return await cmdLogin()
      case 'logout':
        return await cmdLogout()
      case 'models':
        return await cmdModels()
      case 'doctor':
        return await cmdDoctor(argv)
      case '--help':
      case '-h':
      case 'help':
        process.stdout.write(`${USAGE}\n`)
        return
      default:
        fail(`unknown command "${command}"\n\n${USAGE}`)
    }
  } catch (error) {
    if (error instanceof AuthError && error.code === 'authentication_required') {
      fail('not signed in — open the app and sign in, or run `tekucode-mobile login`')
    }
    fail(error instanceof Error ? error.message : String(error))
  }
}

await main()
