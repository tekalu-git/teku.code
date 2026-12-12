// A local stand-in for the Worker runtime, so the gate and the panel can be
// exercised without a Cloudflare account. Implements just the KV surface and
// the fetch entrypoint the worker uses.
import { createServer } from 'node:http'

const store = new Map()

const kv = {
  async get(key, type) {
    const value = store.get(key)
    if (value === undefined) return null
    if (type === 'json') {
      try {
        return JSON.parse(value)
      } catch {
        return null
      }
    }
    return value
  },
  async put(key, value) {
    store.set(key, typeof value === 'string' ? value : JSON.stringify(value))
  },
  async delete(key) {
    store.delete(key)
  },
  async list({ prefix = '', limit = 1000 } = {}) {
    const keys = [...store.keys()].filter((key) => key.startsWith(prefix)).sort()
    return { keys: keys.slice(0, limit).map((name) => ({ name })), list_complete: keys.length <= limit }
  },
}

const { default: worker } = await import('../worker/src/index.js')

const env = {
  GATE: kv,
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || 'test-token',
  ATTEST_TTL: '60',
  ALLOW_ORIGIN: '*',
}

const server = createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = chunks.length ? Buffer.concat(chunks) : undefined

  const url = `http://127.0.0.1${request.url}`
  const requestInit = {
    method: request.method,
    headers: request.headers,
    body: body && body.length ? body : undefined,
  }

  // The worker takes a Request and returns a Response.
  const workerRequest = new Request(url, requestInit)
  const result = await worker.fetch(workerRequest, env)
  const text = await result.text()

  response.writeHead(result.status, Object.fromEntries(result.headers.entries()))
  response.end(text)
})

const port = Number(process.argv[2]) || 8788
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`stub gate on http://127.0.0.1:${port}\n`)
})
