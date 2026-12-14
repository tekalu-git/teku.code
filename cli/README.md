# TekuCode

A standalone app that keeps the old TekuCode face — the TC mark and the grass
palette — on top of [opencode](https://github.com/anomalyco/opencode) (MIT), with
Freecode's funded models and your own MCP servers.

It is its own program. Nothing here reads, patches or writes the closed-source
Freecode desktop app; that install is only ever read for protocol research, and
every experiment on it was reverted.

```
tekucode/
  bin/tekucode.mjs      CLI: login, models, mcp, doctor, launch, run, config
  src/auth.mjs          device grant, refresh rotation, signed API calls
  src/dpop.mjs          DPoP proofs (ES256 over P-256)
  src/identity.mjs      x-freecode-machine-identity
  src/relay.mjs         loopback /v1/messages → Freecode inference
  src/config.mjs        merges your config, the provider and MCP servers
  src/mcp.mjs           MCP server store
  src/probe.mjs         MCP handshake check
  prompts/autonomous.md the unattended agent's instructions
  themes/grass.json     the old project's terminal theme
  assets/               icon.png, icon.ico, tc-ink.svg, tc-grass.svg
  test/                 loopback-API test suite (no account needed)
```

## Run it

```bash
node bin/tekucode.mjs login      # device code; approve in the browser
node bin/tekucode.mjs doctor     # engine, account, models, relay, live inference
node bin/tekucode.mjs launch     # the TUI on this app's config
node bin/tekucode.mjs run "explain this repo"   # one-shot, no TUI
```

`doctor` is the honest check: it refuses to call the app healthy without a real
`POST /v1/messages` round trip through the relay. `--offline` skips that call.

## Why it signs in separately

Freecode's refresh tokens rotate on every use. Borrowing the desktop app's
credential would rotate the token out from under it and log that app out, so this
app runs its own device grant and stores its own credential:

```
~/.tekucode/session.json     mode 600 — refresh token + DPoP private key
~/.tekucode/installation     per-install id (x-freecode-installation)
~/.tekucode/mcp.json         servers added here
~/.tekucode/config/opencode/ generated opencode.json + themes/grass.json
~/.tekucode/{data,cache,state}
```

The chain is OAuth 2.0 device grant (`freecode-cli`, scope `openid profile email
offline_access freecode:inference`), proof-of-possession on every request,
`authorization: DPoP <token>`, and a `DPoP` proof whose `ath` claim binds the
access token. The device identity header has to match the shape the service
verifies — hashed components (`os_machine`, `hostname`, `system_shape`, `mac`),
`quality` from machine id / uuid / MACs — or gated inference answers 403.

## How the model reaches opencode

opencode's `anthropic-compatible` provider speaks the Messages API, so the whole
adapter is a loopback server:

```
opencode → http://127.0.0.1:<port>/v1/messages → https://api.freecode.sh/api/workspace/inference/v1/messages
```

* the port is ephemeral and the run key is generated per launch, so nothing else
  on the machine can drive the account through it
* `provider/model` is stripped to the bare funded id
* `x-freecode-conversation`, `-created-at` and `-surface` are attached
* streaming replies are piped byte for byte; SSE is never re-framed or buffered
* the relay lives exactly as long as the child engine

## Config merge

Your own `~/.config/opencode/opencode.json` is read, never written. The generated
file is a merge of three sources:

1. your config (providers, MCP servers, theme, everything else)
2. the `tekucode` provider — funded models, pointed at the relay
3. servers from `~/.tekucode/mcp.json`

Both `providers` and `mcp.servers` are merged key by key, because opencode
replaces a whole top-level key when it reads a higher-priority source — handing it
a partial config would drop your `llamacpp` provider or your `browse` server.
`theme` stays whatever you chose, otherwise it becomes `grass`.

The child engine runs with `--standalone` (so it never talks to the desktop app's
background service) and with `FREECODE_*` / inherited `XDG_*` dropped: those point
at the closed-source install, and a child that kept them would write into it.

## Agents

Three agents ship with the app:

| agent | for |
|---|---|
| `build` | normal work, with you watching |
| `plan` | reading and proposing, no edits |
| `autonomous` | work that runs for hours while you are away |

`autonomous` is the odd one. Its prompt (`prompts/autonomous.md`) forbids asking
questions outright, denies the `question` permission in config, and runs the task
as a loop — look, choose, act, verify, record, repeat — instead of a plan. For
anything visual it verifies with a screenshot (`grim` on Wayland, `import` on
X11, PowerShell + `System.Drawing` on Windows) rather than remembering what the
layout should look like. It stops when the goal is verified, when two passes stop
producing a measurable improvement, or when it needs a decision only you can make
— and writes a report either way.

The agent section is written in the generation the installed engine reads, because
opencode's two config generations are mutually exclusive and each refuses the
other's key:

    engine 1.x   agent   { prompt, permission: { question: "deny" } }
    engine 2.x   agents  { system, permissions: [{ action, resource, effect }] }

A 1.x engine given `agents` keeps the id and silently drops the prompt, which for
this agent is the worst case — it appears with no instructions and immediately
asks a question nobody is there to answer. A 1.x engine given the 2.x ruleset
refuses to start at all.

## MCP

```bash
tekucode mcp add browse -- /home/you/.local/bin/browse mcp
tekucode mcp add docs --url https://example.test/mcp --header Authorization="Bearer …"
tekucode mcp add figure --env FIGURE_TOKEN=… -- /usr/bin/figure-mcp
tekucode mcp list
tekucode mcp test browse     # runs initialize → notifications/initialized → tools/list
tekucode mcp remove docs
```

`mcp test` is a real handshake against a real process, not a config lint: it
reports the server's name, protocol version and tool names, or the stderr tail
that explains why it failed.

Servers land in opencode's own `mcp.servers` shape (`type`, `command`, `cwd`,
`environment`, `url`, `headers`, `disabled`, `pool`, `timeout`), so at launch the
entry is passed through untouched — MCP is surfaced by the app, not hidden.

Verified end to end: with a stdio echo server configured, a one-shot run answered
by calling `tools.echo.echo` and returned `mcp-works`.

## Branding

`themes/grass.json` is the old project's terminal theme, installed into the
generated config directory as `themes/grass.json`. `assets/` carries the TC mark
and icons from `tekucode-2.3.3/packages/desktop/icons` (`tc-ink.svg`,
`tc-grass.svg`, `prod/128x128@2x.png`, `prod/icon.ico`), with the palette taken
from that project's own `grass.json` files rather than eyedropped.

## Tests

```bash
node test/run.mjs
```

No account and no network: a loopback stub implements the Freecode endpoints
(device token, refresh, session, funded models, inference) so DPoP signing,
refresh rotation, the relay, config merging and the MCP handshake are all
exercised, including the streaming path.
