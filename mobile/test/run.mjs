/**
 * End-to-end test for the phone server: login, models, streaming chat, doctor,
 * logout and the local-only guard. No account, no network — a stub speaks the
 * Freecode endpoints in test/stub.mjs.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startStub } from './stub.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function main() {
  const stub = await startStub()
  const home = mkdtempSync(join(tmpdir(), 'teku-mobile-test-'))
  process.env.TEKUCODE_HOME = home
  process.env.TEKUCODE_AUTH_URL = stub.origin
  process.env.TEKUCODE_API_URL = stub.origin

  const { createApp } = await import('../server/app.mjs')
  const app = await createApp({ port: 0 })

  try {
    // The launch URL trades the run key for a cookie.
    assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+\/\?k=/)
    const launch = await fetch(app.url, { redirect: 'manual' })
    assert.equal(launch.status, 200)
    const cookie = (launch.headers.getSetCookie?.() ?? [launch.headers.get('set-cookie')])
      .filter(Boolean)
      .map((value) => value.split(';')[0])
      .join('; ')
    assert.match(cookie, /teku=/)
    const headers = { cookie }

    // Local guard: no cookie, no API.
    const denied = await fetch(`http://127.0.0.1:${app.port}/api/status`)
    assert.equal(denied.status, 401)

    const status = await fetch(`http://127.0.0.1:${app.port}/api/status`, { headers }).then((r) => r.json())
    assert.equal(status.signedIn, false)

    // Device grant: start, wait for the poll loop, then the account exists.
    const flow = await fetch(`http://127.0.0.1:${app.port}/api/login/start`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.json())
    assert.equal(flow.userCode, 'TEST-CODE')
    assert.match(flow.url, /verify/)

    let polled
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await sleep(400)
      polled = await fetch(`http://127.0.0.1:${app.port}/api/login/${flow.id}`, { headers }).then((r) => r.json())
      if (polled.status === 'authenticated') break
    }
    assert.equal(polled.status, 'authenticated', 'device grant completed')
    assert.equal(polled.user.email, 'test@example.test')
    assert.ok(existsSync(join(home, 'session.json')), 'credential stored on the phone')

    const models = await fetch(`http://127.0.0.1:${app.port}/api/models`, { headers }).then((r) => r.json())
    assert.deepEqual(models.models.map((model) => model.id), ['free'])

    // Streaming chat: the server must forward text and thinking frames.
    const chat = await fetch(`http://127.0.0.1:${app.port}/api/chat`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'free',
        conversation: 'test-chat',
        system: 'be brief',
        maxTokens: 512,
        messages: [{ role: 'user', content: 'hello there' }],
      }),
    })
    assert.equal(chat.status, 200)
    assert.match(chat.headers.get('content-type') ?? '', /text\/event-stream/)
    const raw = await chat.text()
    const frames = raw
      .split('\n\n')
      .map((chunk) => chunk.replace(/^data:\s*/, '').trim())
      .filter(Boolean)
      .map((chunk) => JSON.parse(chunk))
    const text = frames.filter((frame) => frame.type === 'text').map((frame) => frame.text).join('')
    assert.equal(text, 'hello from the phone')
    assert.equal(frames.find((frame) => frame.type === 'thinking')?.text, 'pondering')
    assert.equal(frames.at(-1).type, 'done')

    const forwarded = stub.seen.inference.at(-1)
    assert.equal(forwarded.model, 'free')
    assert.equal(forwarded.max_tokens, 512)
    assert.equal(forwarded.system, 'be brief')
    assert.equal(forwarded.stream, true)

    const doctor = await fetch(`http://127.0.0.1:${app.port}/api/doctor`, { headers }).then((r) => r.json())
    assert.equal(doctor.ok, true)
    assert.ok(doctor.checks.some((check) => check.name === 'account' && check.ok))

    // Sign out removes the credential and the API reports it.
    await fetch(`http://127.0.0.1:${app.port}/api/logout`, { method: 'POST', headers, body: '{}' })
    assert.equal(existsSync(join(home, 'session.json')), false)
    const after = await fetch(`http://127.0.0.1:${app.port}/api/status`, { headers }).then((r) => r.json())
    assert.equal(after.signedIn, false)

    process.stdout.write('mobile: 11 checks passed\n')
  } finally {
    await app.close()
    await stub.close()
    rmSync(home, { recursive: true, force: true })
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`)
  process.exit(1)
})
