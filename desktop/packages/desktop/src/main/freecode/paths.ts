import { homedir } from "node:os"
import path from "node:path"

// The desktop app signs in through the same on-device credential store the TekuCode CLI uses, so a
// login in either surface serves both. Nothing here touches the Freecode desktop app's own session
// under `~/.freecode/native/desktop`: its refresh tokens rotate on use, so borrowing one would sign
// that app out.
const root = process.env.TEKUCODE_HOME || path.join(homedir(), ".tekucode")

/** Credential store (mode 600): the rotated refresh token and the DPoP key. */
export const sessionFile = path.join(root, "session.json")

/** Stable per-install id, so two installs on one machine stay distinguishable. */
export const installationFile = path.join(root, "installation")

/** The explicit opencode config the engine is started with (`OPENCODE_CONFIG`). */
export const opencodeFile = path.join(root, "config", "opencode", "opencode.json")

/** This install's own root: every XDG directory the engine resolves lives under it. */
export const installRoot = root

export function credentialRoot() {
  return root
}
