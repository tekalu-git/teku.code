/**
 * Machine identity header, `x-freecode-machine-identity`.
 *
 * The API binds inference to a device, and it verifies two things about the
 * header: the envelope (`v`, `f`, `q`, `c`) and the *shape* of `c`. So the
 * snapshot, the component hashing and the fingerprint domain are reproduced
 * exactly as the service expects them:
 *
 *   quality   strong if there is a machine id or hardware uuid, medium if there
 *             are usable MACs, weak otherwise
 *   c         sha256/base64url hashes of individual signals, not raw hardware
 *   f         sha256/base64url over `freecode:machine-fingerprint:v1\0<stable json>`
 *
 * Only hashes leave this machine.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { arch, cpus, hostname, networkInterfaces, platform, release, totalmem, type } from 'node:os'
import { basename, dirname } from 'node:path'

const VERSION = 1
const MAX_MAC_ADDRESSES = 8
const HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/
const GENERIC_HARDWARE_UUIDS = new Set([
  '03000200040005000006000700080009',
  '00020003000400050006000700080009',
  '123456781234567890abcddeefaabbcc',
])

const sha256 = (input) => createHash('sha256').update(input).digest('base64url')

/** JSON with sorted keys, so the same hardware always hashes the same. */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/** Placeholder serials and uuids that firmware hands out on every board. */
function cleanSignal(value) {
  const text = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  if (!text) return ''
  if (/^(unknown|none|null|default string|to be filled by o\.e\.m\.?|not specified|not applicable|n\/a|system serial number|system product name|0+)$/i.test(text)) {
    return ''
  }
  return text
}

function hardwareUuid(value) {
  const hex = value.replace(/-/g, '').toLowerCase()
  // All-zero and repeating patterns are not identities.
  if (/^([\da-f]{2})\1{15}$/.test(hex)) return ''
  if (GENERIC_HARDWARE_UUIDS.has(hex)) return ''
  return value
}

function validMac(value) {
  return typeof value === 'string' && !/^00(?::00){5}$/.test(value) && /^[\da-f]{2}(?::[\da-f]{2}){5}$/i.test(value)
}

function firstReadable(paths) {
  for (const path of paths) {
    try {
      const value = readFileSync(path, 'utf8').trim()
      if (value) return value
    } catch {
      // try the next one
    }
  }
  return ''
}

function osReleaseValue(text, key) {
  for (const line of text.split('\n')) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (match && match[1] === key) return match[2].replace(/^["']|["']$/g, '')
  }
  return ''
}

function memoryBucket(bytes) {
  return Math.max(1, 2 ** Math.round(Math.log2(Math.max(1, bytes / 2 ** 30))))
}

function cpuManufacturer(model = '') {
  if (/apple/i.test(model)) return 'Apple Inc.'
  if (/intel/i.test(model)) return 'Intel'
  if (/amd/i.test(model)) return 'AMD'
  return ''
}

/**
 * Windows has no /etc/machine-id; the registry's MachineGuid is the same thing.
 *
 * Without it the fingerprint was built from the current list of MAC addresses,
 * so a VPN or tunnel adapter appearing between launches changed the identity and
 * the API refused a device it had already accepted.
 */
function windowsMachineId() {
  try {
    const output = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    })
    const match = output.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{36})/)
    return match ? match[1] : ''
  } catch {
    return ''
  }
}

function linuxHardware() {
  // Android/Termux has no /etc/machine-id. The app persists a random id under
  // ~/.tekucode/machine-id and passes it here, so the phone still reports the
  // strong-quality shape the API expects and the fingerprint survives reboots.
  const machineId =
    firstReadable(['/etc/machine-id', '/var/lib/dbus/machine-id']) || cleanSignal(process.env.TEKUCODE_MACHINE_ID || '')
  const osRelease = firstReadable(['/etc/os-release'])
  return {
    machineId,
    system: {
      manufacturer: cleanSignal(firstReadable(['/sys/class/dmi/id/sys_vendor'])),
      model: cleanSignal(firstReadable(['/sys/class/dmi/id/product_name'])),
      serial: cleanSignal(firstReadable(['/sys/class/dmi/id/product_serial'])),
      uuid: hardwareUuid(cleanSignal(firstReadable(['/sys/class/dmi/id/product_uuid']))),
    },
    cpu: { manufacturer: '', brand: '', cores: 0, physicalCores: 0 },
    os: { distro: osReleaseValue(osRelease, 'PRETTY_NAME') || osReleaseValue(osRelease, 'NAME') },
  }
}

function hardwareSnapshot() {
  const processors = cpus()
  const interfaces = networkInterfaces()
  const macAddresses = Object.values(interfaces)
    .flat()
    .filter((entry) => entry && !entry.internal && validMac(entry.mac))
    .map((entry) => entry.mac.toLowerCase())
    .sort()
  const unstableOnWindows = platform() === 'win32'

  const info =
    platform() === 'linux'
      ? linuxHardware()
      : { machineId: platform() === 'win32' ? windowsMachineId() : '', system: {}, cpu: {}, os: {} }
  const model = processors[0]?.model ?? ''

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
      shell: basename(process.env.SHELL || process.env.ComSpec || ''),
      cpuCount: processors.length,
      memoryBucketGiB: memoryBucket(totalmem()),
    },
    network: { macAddresses: unstableOnWindows ? [] : macAddresses, interfaceCount: Object.keys(interfaces).length },
    reportedMacs: macAddresses,
  }
}

function componentHash(kind, value) {
  if (!value || value === '{}') return undefined
  return sha256(`freecode:machine-component:v${VERSION}:${kind}\0${value}`)
}

/** @returns {{version:number, fingerprint:string, quality:string, components:object}} */
export function identify() {
  const snapshot = hardwareSnapshot()
  const strong = [snapshot.machineId, snapshot.system.uuid].filter(Boolean)
  const quality = strong.length ? 'strong' : snapshot.network.macAddresses.length ? 'medium' : 'weak'

  const components = Object.fromEntries(
    Object.entries({
      os_machine: componentHash('os_machine', snapshot.machineId),
      hardware_uuid: componentHash('hardware_uuid', snapshot.system.uuid),
      hardware_serial: componentHash('hardware_serial', snapshot.system.serial),
      hostname: componentHash('hostname', snapshot.os.hostname),
      system_shape: componentHash(
        'system_shape',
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
      mac: snapshot.reportedMacs.slice(0, MAX_MAC_ADDRESSES).map((value) => componentHash('mac', value)),
    }).filter(([, value]) => (Array.isArray(value) ? value.length > 0 : Boolean(value))),
  )

  // `reportedMacs` is for the components only: on Windows those values move
  // between launches, and a stable fingerprint is the point.
  const { reportedMacs: _reported, ...stable } = snapshot
  const fingerprint = sha256(`freecode:machine-fingerprint:v${VERSION}\0${stableJson(stable)}`)
  return { version: VERSION, fingerprint, quality, components }
}

/** The `x-freecode-machine-identity` header value. */
export function machineHeader() {
  const identity = identify()
  if (!HASH_PATTERN.test(identity.fingerprint)) throw new TypeError('invalid machine identity')
  return Buffer.from(
    JSON.stringify({ v: identity.version, f: identity.fingerprint, q: identity.quality, c: identity.components }),
    'utf8',
  ).toString('base64url')
}

/** Stable per-install id, so two installs on one machine are distinguishable. */
export function installationId(file) {
  try {
    const stored = readFileSync(file, 'utf8').trim()
    if (stored) return stored
  } catch {
    // first run
  }
  const id = randomUUID()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${id}\n`, { mode: 0o600 })
  return id
}
