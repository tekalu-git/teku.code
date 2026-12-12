/**
 * Where this app keeps everything.
 *
 * Nothing here is shared with the Freecode desktop app: its credential store
 * lives under `~/.freecode/native/desktop`, and its refresh tokens rotate on
 * use, so borrowing one would log that app out. This app signs in on its own.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

export const home = process.env.TEKUCODE_HOME || join(homedir(), '.tekucode')

/** Credential store (mode 600). Holds the refresh token and the DPoP key. */
export const sessionFile = join(home, 'session.json')

/** MCP servers this app adds on top of the ones you already configured. */
export const mcpFile = join(home, 'mcp.json')

/** opencode config directory handed to the app through `XDG_CONFIG_HOME`. */
export const configDir = join(home, 'config', 'opencode')

/** Where the generated opencode.json lives. The app rewrites nothing here. */
export const opencodeFile = join(configDir, 'opencode.json')

/** Scratch space the engine keeps (state, cache, database). */
export const stateDir = join(home, 'state')
export const cacheDir = join(home, 'cache')
export const dataDir = join(home, 'data')

/** Your normal opencode config, read so existing providers/MCP survive. */
export function userConfigDir() {
  if (process.env.TEKUCODE_USER_CONFIG_DIR) return process.env.TEKUCODE_USER_CONFIG_DIR
  const xdg = process.env.XDG_CONFIG_HOME
  // Freecode's runtime repoints XDG under its own tree; that config carries its
  // ephemeral relay key, so it is never treated as the user's own config.
  if (xdg && !xdg.includes('/.freecode/')) return join(xdg, 'opencode')
  return join(homedir(), '.config', 'opencode')
}
