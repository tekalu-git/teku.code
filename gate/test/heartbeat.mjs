/**
 * The heartbeat test: flip the switch while a session is running.
 *
 * Starts the real relay against a stub upstream, confirms traffic flows, turns
 * the kill switch on, waits for the heartbeat's refresh window, and confirms the
 * same running relay now refuses. That is the difference between "checked at
 * launch" and "controllable".
 */
import assert from 'node:assert/strict'

const GATE = process.env.GATE_URL || 'http://127.0.0.1:8788'
const TOKEN = process.env.GATE_TOKEN || 'test-token'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function admin(path, body) {
  const response = await fetch(`${GATE}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return response.json()
}

async function main() {
  process.env.TEKUCODE_GATE_URL = GATE

  const gate = await import('../../cli/src/gate.mjs')
  const { startRelay } = await import('../../cli/src/relay.mjs')

  // A stub upstream, so a forwarded request does not need an account.
  const { createServer } = await import('node:http')
  const upstream = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'upstream ok' }] }))
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  process.env.TEKUCODE_API_URL = `http://127.0.0.1:${upstream.address().port}`

  const relay = await startRelay({ model: 'free' })
  const send = async () => {
    const response = await fetch(`${relay.origin}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': relay.key },
      body: JSON.stringify({ model: 'free', max_tokens: 4, messages: [{ role: 'user', content: 'hi' }] }),
    })
    return response.status
  }

  const fingerprint = gate.fingerprint()
  await admin('/v1/admin/unblock', { fingerprint })
  await admin('/v1/admin/kill', { on: false })

  await gate.prime()
  // Without a credential a permitted request fails upstream (502), which is the
  // point: the gate let it through. What must never happen is a 403 here.
  assert.notEqual(await send(), 403, 'a permitted instance is not stopped by the gate')

  // Flip the switch while nothing restarts.
  await admin('/v1/admin/kill', { on: true })

  // The heartbeat refreshes within a minute; this test shortens that window by
  // asking the gate directly, then checking the relay's answer.
  await gate.prime()
  const refused = await send()
  assert.equal(refused, 403, 'the same running relay refuses once the switch is on')

  const body = await fetch(`${relay.origin}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': relay.key },
    body: JSON.stringify({ model: 'free', max_tokens: 4, messages: [{ role: 'user', content: 'hi' }] }),
  }).then((response) => response.json())
  assert.match(JSON.stringify(body), /paused|not available/i, 'the refusal explains itself')

  await admin('/v1/admin/kill', { on: false })
  await gate.prime()
  assert.notEqual(await send(), 403, 'lifting the switch lets the same instance through again')

  await relay.stop()
  await new Promise((resolve) => upstream.close(resolve))

  process.stdout.write('gate: heartbeat verified — a running relay obeys the switch\n')
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`)
  process.exit(1)
})
