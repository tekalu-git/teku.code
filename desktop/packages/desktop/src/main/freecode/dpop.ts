/* The shapes below are decoded from Freecode HTTP responses and device payloads this app does not own.
   The `record`, `text` and `number` helpers are the parse boundary; everything past them is typed. */
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread -- see the boundary note above */
// Export name spells the wire claim (`ath`); WebCrypto's `subtle` is the only platform piece here.
import { createHash, randomUUID, webcrypto } from "node:crypto"

const subtle = webcrypto.subtle

const encoder = new TextEncoder()

export type PrivateKey = { kty: "EC"; crv: "P-256"; x: string; y: string; d: string }

export function base64url(bytes: Uint8Array | ArrayBuffer | string) {
  return Buffer.from(bytes as never).toString("base64url")
}

/** A fresh P-256 signing key, as a private JWK. */
export async function generateKey(): Promise<PrivateKey> {
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await subtle.exportKey("jwk", pair.privateKey)

  return { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y!, d: jwk.d! }
}

export function isPrivateKey(value: unknown): value is PrivateKey {
  if (value === null || typeof value !== "object") return false

  const key = value as Record<string, unknown>

  return (
    key.kty === "EC" &&
    key.crv === "P-256" &&
    typeof key.x === "string" &&
    typeof key.y === "string" &&
    typeof key.d === "string"
  )
}

/** `htu` is origin plus path, with query and fragment stripped. */
function normalizeHtu(url: string) {
  const parsed = new URL(url)

  return `${parsed.origin}${parsed.pathname}`
}

/** One DPoP proof. `ath` binds the access token when the call is authenticated. */
export async function createProof(input: {
  key: PrivateKey
  method: string
  url: string
  accessToken?: string
}) {
  if (!isPrivateKey(input.key)) throw new TypeError("invalid_dpop_key")

  const header = base64url(
    encoder.encode(
      JSON.stringify({
        typ: "dpop+jwt",
        alg: "ES256",
        jwk: { kty: input.key.kty, crv: input.key.crv, x: input.key.x, y: input.key.y },
      }),
    ),
  )

  // JWT claims are added one at a time, and `ath` only when an access token is present.
  // oxlint-disable-next-line anti-slop/no-known-value-widening -- wire accumulator
  const claims: Record<string, string | number> = {
    htm: input.method.toUpperCase(),
    htu: normalizeHtu(input.url),
    iat: Math.floor(Date.now() / 1000),
    jti: randomUUID(),
  }

  if (input.accessToken) claims.ath = base64url(createHash("sha256").update(input.accessToken).digest())

  const payload = base64url(encoder.encode(JSON.stringify(claims)))
  const signingInput = `${header}.${payload}`

  const signingKey = await subtle.importKey(
    "jwk",
    { kty: input.key.kty, crv: input.key.crv, x: input.key.x, y: input.key.y, d: input.key.d, key_ops: ["sign"], ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  )

  const signature = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, encoder.encode(signingInput))

  // WebCrypto returns r||s, which is exactly what a JWS ES256 signature is.
  return `${signingInput}.${base64url(new Uint8Array(signature))}`
}
