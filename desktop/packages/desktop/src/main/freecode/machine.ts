/* The shapes below are decoded from Freecode HTTP responses and device payloads this app does not own.
   The `record`, `text` and `number` helpers are the parse boundary; everything past them is typed. */
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread -- see the boundary note above */
/**
 * The `x-freecode-machine-identity` header.
 *
 * The inference endpoint binds a token to a device and checks the envelope shape (`v`, `f`, `q`, `c`)
 * plus the shape of `c`. Reproducing the snapshot, the component hashing and the fingerprint domain
 * exactly is what makes a desktop install verify, so this file is a straight port of the shape the
 * CLI proved against the live endpoint. Only hashes leave the machine.
 *
 *   quality  strong with a machine id or hardware uuid, medium with usable MACs, weak otherwise
 *   c        sha256/base64url of each signal on its own
 *   f        sha256/base64url over `freecode:machine-fingerprint:v1\0<stable json>`
 */
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { arch, cpus, hostname, networkInterfaces, platform, release, totalmem, type } from "node:os"
import { basename, dirname } from "node:path"

const VERSION = 1

const MAX_MAC_ADDRESSES = 8

const HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/

// Placeholder uuids that firmware hands out on every board of a model.
const GENERIC_HARDWARE_UUIDS = new Set([
  "03000200040005000006000700080009",
  "00020003000400050006000700080009",
  "123456781234567890abcddeefaabbcc",
])

const sha256 = (input: string) => createHash("sha256").update(input).digest("base64url")

/** JSON with sorted keys, so the same hardware always hashes the same. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`

  if (value !== null && typeof value === "object")
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`

  return JSON.stringify(value)
}

function cleanSignal(value: unknown) {
  const text = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : ""

  if (!text) return ""

  if (/^(unknown|none|null|default string|to be filled by o\.e\.m\.?|not specified|not applicable|n\/a|system serial number|system product name|0+)$/i.test(text))
    return ""

  return text
}

function hardwareUuid(value: string) {
  const hex = value.replace(/-/g, "").toLowerCase()

  if (/^([\da-f]{2})\1{15}$/.test(hex)) return ""

  if (GENERIC_HARDWARE_UUIDS.has(hex)) return ""

  return value
}

function validMac(value: unknown): value is string {
  return (
    typeof value === "string" && !/^00(?::00){5}$/.test(value) && /^[\da-f]{2}(?::[\da-f]{2}){5}$/i.test(value)
  )
}

function firstReadable(paths: readonly string[]) {
  for (const path of paths) {
    try {
      const value = readFileSync(path, "utf8").trim()

      if (value) return value
    } catch {
      // try the next candidate
    }
  }

  return ""
}

function osReleaseValue(text: string, key: string) {
  for (const line of text.split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/)

    if (match && match[1] === key) return match[2].replace(/^["']|["']$/g, "")
  }

  return ""
}

function memoryBucket(bytes: number) {
  return Math.max(1, 2 ** Math.round(Math.log2(Math.max(1, bytes / 2 ** 30))))
}

function cpuManufacturer(model = "") {
  if (/apple/i.test(model)) return "Apple Inc."

  if (/intel/i.test(model)) return "Intel"

  if (/amd/i.test(model)) return "AMD"

  return ""
}

/**
 * Windows has no `/etc/machine-id`; the registry's MachineGuid is the same thing.
 *
 * Without it every Windows install fell back to "medium" quality and, worse, the
 * fingerprint was built from the current list of MAC addresses. A VPN or tunnel
 * adapter appearing, or Wi-Fi dropping while Ethernet stays up, changes that list
 * and therefore the fingerprint — and the API then refuses the device it had
 * already accepted. Reading MachineGuid makes the identity stable, exactly as
 * the Linux path does.
 */
function windowsMachineId(): string {
  try {
    // `reg query` is present on every supported Windows and needs no dependency.
    const output = execFileSync("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    })

    const match = output.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{36})/)

    return match ? match[1] : ""
  } catch {
    return ""
  }
}

function linuxHardware() {
  const machineId = firstReadable(["/etc/machine-id", "/var/lib/dbus/machine-id"])
  const osRelease = firstReadable(["/etc/os-release"])

  return {
    machineId,
    system: {
      manufacturer: cleanSignal(firstReadable(["/sys/class/dmi/id/sys_vendor"])),
      model: cleanSignal(firstReadable(["/sys/class/dmi/id/product_name"])),
      serial: cleanSignal(firstReadable(["/sys/class/dmi/id/product_serial"])),
      uuid: hardwareUuid(cleanSignal(firstReadable(["/sys/class/dmi/id/product_uuid"]))),
    },
    cpu: { manufacturer: "", brand: "", cores: 0, physicalCores: 0 },
    os: { distro: osReleaseValue(osRelease, "PRETTY_NAME") || osReleaseValue(osRelease, "NAME") },
  }
}

function hardwareSnapshot() {
  const processors = cpus()
  const interfaces = networkInterfaces()

  const macAddresses = Object.values(interfaces)
    .flat()
    .filter((entry) => entry && !entry.internal && validMac(entry.mac))
    .map((entry) => entry!.mac.toLowerCase())
    .sort()

  // Windows reports a different set of adapters from one launch to the next —
  // a VPN or Tailscale tunnel appears, Wi-Fi drops while Ethernet stays up — and
  // hashing that list made the fingerprint change and the API reject a device it
  // had already accepted. The identity is carried by MachineGuid there, so the
  // adapters are reported in `c` but kept out of the fingerprint.
  const stableNetwork = platform() === "win32" ? [] : macAddresses

  const info =
    platform() === "linux"
      ? linuxHardware()
      : {
          machineId: platform() === "win32" ? windowsMachineId() : "",
          system: {} as Record<string, string>,
          cpu: {} as Record<string, unknown>,
          os: {} as Record<string, string>,
        }
  const model = processors[0]?.model ?? ""

  return {
    machineId: cleanSignal(info.machineId),
    system: info.system,
    cpu: {
      manufacturer: cleanSignal(info.cpu.manufacturer) || cpuManufacturer(model),
      brand: cleanSignal(info.cpu.brand) || model,
      cores: processors.length,
      physicalCores: processors.length,
    },
    os: {
      platform: platform(),
      distro: cleanSignal(info.os.distro) || `${type()} ${release()}`,
      arch: arch(),
      hostname: hostname(),
    },
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      shell: basename(process.env.SHELL || process.env.ComSpec || ""),
      cpuCount: processors.length,
      memoryBucketGiB: memoryBucket(totalmem()),
    },
    network: { macAddresses: stableNetwork, interfaceCount: Object.keys(interfaces).length },

    // Kept for the components below, never for the fingerprint on Windows.
    reportedMacs: macAddresses,
  }
}

function componentHash(kind: string, value: string | undefined) {
  if (!value || value === "{}") return undefined

  return sha256(`freecode:machine-component:v${VERSION}:${kind}\0${value}`)
}

export function identify() {
  const snapshot = hardwareSnapshot()
  const strong = [snapshot.machineId, snapshot.system.uuid].filter(Boolean)
  const quality = strong.length ? "strong" : snapshot.network.macAddresses.length ? "medium" : "weak"

  const components = Object.fromEntries(
    Object.entries({
      os_machine: componentHash("os_machine", snapshot.machineId),
      hardware_uuid: componentHash("hardware_uuid", snapshot.system.uuid),
      hardware_serial: componentHash("hardware_serial", snapshot.system.serial),
      hostname: componentHash("hostname", snapshot.os.hostname),
      // oxlint-disable-next-line anti-slop/no-shape-in-symbol-names -- stable identity label
      system_shape: componentHash(
        "system_shape",
        stableJson({
          manufacturer: snapshot.system.manufacturer,
          model: snapshot.system.model,
          cpu: snapshot.cpu,
          platform: snapshot.os.platform,
          distro: snapshot.os.distro,
          arch: snapshot.os.arch,
          memoryBucketGiB: snapshot.runtime.memoryBucketGiB,
        }),
      ),
      mac: snapshot.reportedMacs.slice(0, MAX_MAC_ADDRESSES).map((value) => componentHash("mac", value)),
    }).filter(([, value]) => (Array.isArray(value) ? value.length > 0 : Boolean(value))),
  )

  // The fingerprint must not see `reportedMacs`: on Windows those are exactly the
  // values that move between launches, and the whole point is a stable identity.
  const { reportedMacs: _reported, ...stable } = snapshot
  const fingerprint = sha256(`freecode:machine-fingerprint:v${VERSION}\0${stableJson(stable)}`)

  return { version: VERSION, fingerprint, quality, components }
}

let cachedHeader: string | undefined

/** The `x-freecode-machine-identity` header value. */
export function machineHeader() {
  if (cachedHeader) return cachedHeader

  const identity = identify()

  if (!HASH_PATTERN.test(identity.fingerprint)) throw new TypeError("invalid machine identity")

  cachedHeader = Buffer.from(
    JSON.stringify({ v: identity.version, f: identity.fingerprint, q: identity.quality, c: identity.components }),
    "utf8",
  ).toString("base64url")

  return cachedHeader
}

/** Stable per-install id, so two installs on one machine are distinguishable. */
export function installationId(file: string) {
  try {
    const stored = readFileSync(file, "utf8").trim()

    if (stored) return stored
  } catch {
    // first run
  }

  const id = randomUUID()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${id}\n`, { mode: 0o600 })

  return id
}
