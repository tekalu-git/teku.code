/* The shapes below are decoded from Freecode HTTP responses and device payloads this app does not own.
   The `record`, `text` and `number` helpers are the parse boundary; everything past them is typed. */
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread -- see the boundary note above */
/**
 * Local relay: an Anthropic-compatible `/v1/messages` on loopback, forwarded to Freecode's signed
 * inference endpoint.
 *
 *   POST http://127.0.0.1:<port>/v1/messages
 *     →  POST https://api.freecode.sh/api/workspace/inference/v1/messages
 *
 * opencode's `anthropic-compatible` provider speaks exactly this shape, so the relay is the whole
 * adapter: it rewrites the body's model id to the plain funded id, forwards the conversation
 * headers, and streams the response back untouched — including SSE.
 *
 * The key is generated per run and only accepted on loopback, so nothing else on the machine can use
 * the relay without the token this process hands to the engine it starts.
 */
import { randomUUID } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { Readable } from "node:stream"
import type { ReadableStream as NodeReadableStream } from "node:stream/web"
import { apiRequest, apiStream } from "./auth"
import { allowNow } from "./gate"

const INFERENCE_PATH = "/api/workspace/inference/v1/messages"

const BODY_LIMIT = 64 * 1024 * 1024

type Json = Record<string, unknown>

function record(value: unknown) {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

function reply(response: ServerResponse, status: number, body: Json) {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(body))
}

function errorBody(type: string, message: string) {
  return { type: "error", error: { type, message } }
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let received = 0

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)

    received += buffer.length

    if (received > BODY_LIMIT) throw new Error("request_too_large")

    chunks.push(buffer)
  }

  return Buffer.concat(chunks)
}

export type Relay = {
  readonly origin: string
  readonly key: string
  readonly conversation: string
  readonly model: string
  stop(): Promise<void>
}

/**
 * Serve the adapter on an ephemeral loopback port.
 *
 * `model` is the funded id used when the engine sends a body without one; a `provider/model` request
 * is narrowed to the bare id Freecode expects.
 */
export async function startRelay(input: { model: string; signal?: AbortSignal }): Promise<Relay> {
  const key = randomUUID()
  const conversation = `ses_tekucode_${randomUUID().replaceAll("-", "").slice(0, 24)}`
  const createdAt = new Date().toISOString()

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy()

        return
      }

      reply(response, 502, errorBody("api_error", error instanceof Error ? error.message : String(error)))
    })
  })

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")

    if (url.pathname === "/health") return reply(response, 200, { ok: true })

    if (url.pathname !== "/v1/messages") return reply(response, 404, errorBody("not_found_error", "POST /v1/messages"))

    const presented =
      String(request.headers["x-api-key"] ?? "") ||
      String(request.headers.authorization ?? "").replace(/^Bearer\s+/i, "")

    if (presented !== key) return reply(response, 401, errorBody("authentication_error", "Bad relay key"))

    // Per request, not per launch: an app that is already open is still an
    // instance that can be switched off.
    const gate = allowNow()
    if (!gate.allowed) {
      return reply(
        response,
        403,
        errorBody(
          "permission_error",
          gate.pending
            ? "TekuCode is checking this machine with the gate — try again in a moment."
            : `TekuCode is not available on this machine${gate.message ? `: ${gate.message}` : "."}`,
        ),
      )
    }

    if (request.method !== "POST") return reply(response, 405, errorBody("invalid_request_error", "POST only"))

    let body: Json

    try {
      body = record(JSON.parse((await readBody(request)).toString("utf8")))
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === "request_too_large"

      return reply(response, tooLarge ? 413 : 400, errorBody("invalid_request_error", "Malformed body"))
    }

    // opencode sends `provider/model`; Freecode's endpoint wants the bare id.
    const requested = typeof body.model === "string" ? body.model : input.model
    // The upstream body keeps the request's own fields; only `model` is replaced.
    // oxlint-disable-next-line anti-slop/no-known-value-widening -- the rest of the body is the caller's
    const forwarded: Json = { ...body, model: requested.includes("/") ? requested.split("/").pop()! : requested }

    // Built up below from the request; every entry is a header string by construction.
    // oxlint-disable-next-line anti-slop/no-known-value-widening -- wire accumulator
    const headers: Record<string, string> = {
      "x-freecode-conversation": conversation,
      "x-freecode-conversation-created-at": createdAt,
      "x-freecode-surface": "desktop",
    }

    const promptId = request.headers["x-freecode-prompt-id"]

    if (promptId) headers["x-freecode-prompt-id"] = String(promptId)

    const signal = input.signal ?? AbortSignal.timeout(15 * 60_000)

    // Streaming replies are piped byte for byte: the relay must not buffer a completion that can run
    // for minutes, and SSE framing is the provider's contract, not something to reinterpret here.
    if (!forwarded.stream) {
      const { response: upstream, payload } = await apiRequest(INFERENCE_PATH, {
        method: "POST",
        json: forwarded,
        headers,
        signal,
      }).catch((error: unknown) => {
        throw new Error(`Relay failed: ${error instanceof Error ? error.message : String(error)}`)
      })

      if (!upstream.ok) {
        return reply(response, upstream.status, failure(upstream.status, payload))
      }

      return reply(response, 200, record(payload))
    }

    const upstream = await apiStream(INFERENCE_PATH, { method: "POST", json: forwarded, headers, signal }).catch(
      (error: unknown) => {
        throw new Error(`Relay failed: ${error instanceof Error ? error.message : String(error)}`)
      },
    )

    if (!upstream.ok) {
      const failed = await upstream.text().catch(() => "")

      return reply(response, upstream.status, failure(upstream.status, parse(failed)))
    }

    response.writeHead(200, {
      "content-type": upstream.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    })

    if (!upstream.body) return response.end()

    Readable.fromWeb(upstream.body as NodeReadableStream).pipe(response)
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  // The engine owns the process lifetime; an idle relay must not keep it alive on its own.
  server.unref()

  const address = server.address()

  if (!address || typeof address === "string") throw new Error("relay did not bind a port")

  return {
    origin: `http://127.0.0.1:${address.port}`,
    key,
    conversation,
    model: input.model,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

function parse(text: string) {
  if (!text) return undefined

  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** Pass an upstream Anthropic-shaped error through, or synthesize one. */
function failure(status: number, payload: unknown): Json {
  const body = record(payload)

  if (body.error) return body

  return errorBody(status === 429 ? "rate_limit_error" : "api_error", `Upstream ${status}`)
}
