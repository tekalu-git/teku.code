/**
 * DPoP (RFC 9449) proofs, ES256 over P-256.
 *
 * Freecode's API is proof-of-possession: every request carries a short-lived
 * signed JWT in the `DPoP` header, and authenticated requests bind the access
 * token into it with the `ath` claim. The key never leaves this device.
 */
import { createHash, randomUUID, webcrypto } from 'node:crypto'

const subtle = webcrypto.subtle
const encoder = new TextEncoder()

export function base64url(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

/** A fresh P-256 signing key as a private JWK (`{kty,crv,x,y,d}`). */
export async function generateKey() {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const jwk = await subtle.exportKey('jwk', pair.privateKey)
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }
}

export function isPrivateKey(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    value.kty === 'EC' &&
    value.crv === 'P-256' &&
    typeof value.x === 'string' &&
    typeof value.y === 'string' &&
    typeof value.d === 'string'
  )
}

/** `htu` is the origin plus path, with query and fragment stripped. */
function normalizeHtu(url) {
  const parsed = new URL(url)
  return `${parsed.origin}${parsed.pathname}`
}

/**
 * Sign one proof.
 *
 * @param {object} input
 * @param {object} input.key          private JWK from `generateKey()`
 * @param {string} input.method       HTTP method
 * @param {string} input.url          absolute request URL
 * @param {string} [input.accessToken] binds `ath` when the call is authenticated
 */
export async function createProof({ key, method, url, accessToken }) {
  if (!isPrivateKey(key)) throw new TypeError('invalid_dpop_key')
  const header = base64url(
    encoder.encode(
      JSON.stringify({
        typ: 'dpop+jwt',
        alg: 'ES256',
        jwk: { kty: key.kty, crv: key.crv, x: key.x, y: key.y },
      }),
    ),
  )
  const claims = {
    htm: String(method || 'GET').toUpperCase(),
    htu: normalizeHtu(url),
    iat: Math.floor(Date.now() / 1000),
    jti: randomUUID(),
  }
  if (accessToken) {
    claims.ath = base64url(createHash('sha256').update(accessToken).digest())
  }
  const payload = base64url(encoder.encode(JSON.stringify(claims)))
  const signingInput = `${header}.${payload}`
  const signingKey = await subtle.importKey(
    'jwk',
    { kty: key.kty, crv: key.crv, x: key.x, y: key.y, d: key.d, key_ops: ['sign'], ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const signature = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, encoder.encode(signingInput))
  // WebCrypto ECDSA returns r||s; JWTs want exactly that, base64url encoded.
  return `${signingInput}.${base64url(new Uint8Array(signature))}`
}
