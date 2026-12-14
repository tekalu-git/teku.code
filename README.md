<!-- logo, on one line so it centres in GitHub's renderer -->
<p align="center">
  <img src=".github/assets/tekucode-dark.svg" alt="TekuCode" width="440">
</p>

<h3 align="center">A coding agent with funded models built in.</h3>

<p align="center">
  Sign in once and the models are ready — no API key to paste, no provider to configure.
</p>

<p align="center">
  <a href="https://github.com/tekalu-git/teku.code/releases/latest"><img src="https://img.shields.io/github/v/release/tekalu-git/teku.code?style=flat-square&color=5fd068" alt="latest release"></a>
  <a href="https://github.com/tekalu-git/teku.code/releases"><img src="https://img.shields.io/github/downloads/tekalu-git/teku.code/total?style=flat-square&color=5fd068&logo=github&logoColor=white" alt="downloads"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20Android-2f7a3a?style=flat-square" alt="platforms">
  <a href="desktop/LICENSE"><img src="https://img.shields.io/github/license/tekalu-git/teku.code?style=flat-square&color=5fd068" alt="MIT licence"></a>
  <img src="https://img.shields.io/badge/engine-opencode-5fd068?style=flat-square" alt="built on opencode">
</p>

---

**TekuCode** is a desktop coding agent, a CLI, and an Android build, all sharing one
engine and one sign-in. It is a branded build of [opencode](https://github.com/anomalyco/opencode)
(MIT) with a funded model endpoint underneath, so a fresh install is useful the
moment it opens.

## The parts

```
desktop/   the app — Solid UI in Electron, plus the engine it drives
cli/       tekucode — sign in, list funded models, relay inference, MCP store
mobile/    TekuCode Mobile — the server, the key and the relay on the phone
```

## Install

| Platform | Download | Notes |
| --- | --- | --- |
| **Windows** | [`TekuCode-Setup-x64.exe`](https://github.com/tekalu-git/teku.code/releases/latest) | per-user install, no admin needed |
| **Linux** — portable | `…-x86_64.AppImage` | `chmod +x` and run, nothing to install |
| **Linux** — Debian, Ubuntu, Mint | `…-amd64.deb` | `sudo apt install ./<file>.deb` |
| **Linux** — Fedora, RHEL | `…-x86_64.rpm` | `sudo dnf install ./<file>.rpm` |
| **Linux** — Arch, CachyOS, Manjaro | `…-x64.pkg.tar.zst` | `sudo pacman -U <file>` |
| **Android** | APK on the releases page | the server runs inside the app |

Nothing is code-signed, so Windows shows an unknown-publisher warning and Linux
packages are unsigned. That is expected for a build nobody paid a distributor for.

## Agents

Three primaries ship in the picker:

| agent | for |
| --- | --- |
| **Build** | normal work, with you watching |
| **Plan** | reading and proposing, no edits |
| **Autonomous** | work that runs for hours while you are away |

**Autonomous** is the one worth understanding. It is built for when nobody is
looking:

- **It never stops to ask.** The `question` permission is denied outright, because
  an unanswered question is exactly what ends an unattended run. Unclear decision?
  It takes the reading that serves the goal, records the assumption, and continues.
- **It works in passes, not a plan.** Look → choose → act → verify → record →
  repeat. A task with no natural end keeps passing until two passes stop producing
  a measurable improvement, then says so instead of inventing work.
- **Screenshots instead of guesses.** Anything visual is verified by capturing the
  screen and *reading the image* — `grim` on Wayland, `import` on X11, PowerShell
  on Windows. A capture that comes back black or wrong is treated as a failed
  measurement, not a result.
- **A report when it stops**, because that is what you read first on return.

Give it "optimize this machine" or "make this UI better", walk away, come back to
a log of what was measured, what changed, and what improved by how much.

## Sign-in

Each app owns its credential. Freecode's refresh tokens rotate on every use, so
borrowing another install's token would log that install out. Every app runs its
own OAuth 2.0 device grant (`freecode-cli`), keeps its own P-256 DPoP key, and
binds each request with a proof whose `ath` claim covers the access token.

A device identity header accompanies every request, built from hashed machine
signals — never raw hardware. On Windows that anchors to `MachineGuid` rather than
the adapter list, so a VPN appearing or Wi-Fi dropping cannot change the identity
underneath an already-trusted device.

## The CLI

```bash
node cli/bin/tekucode.mjs login      # device grant; approve in the browser
node cli/bin/tekucode.mjs doctor     # engine, account, models, relay, live inference
node cli/bin/tekucode.mjs launch     # the TUI on this app's config
node cli/bin/tekucode.mjs run "explain this repo"
```

It serves the engine an Anthropic-compatible `/v1/messages` on loopback and merges
your own opencode config with the funded provider and your MCP servers. The
credential lives at `~/.tekucode/session.json`, mode 600. `doctor` will not call
the app healthy without a real inference round trip.

## Build from source

```bash
cd desktop
bun install --frozen-lockfile
bun run --cwd packages/cli build          # the engine the app bundles
bun run --cwd packages/desktop build
bunx electron-builder --linux --x64 --config packages/desktop/electron-builder.config.ts
```

Toolchain and packaging detail is in [`desktop/README.md`](desktop/README.md); the
CLI has its own notes in [`cli/README.md`](cli/README.md), and the phone build in
[`mobile/README.md`](mobile/README.md).

## Tests

```bash
cd desktop/packages/desktop && bun test src/main/freecode   # app config, identity, relay
cd desktop && bun test packages/desktop/src/main/service    # service layer
node cli/test/run.mjs                                       # CLI, no account needed
```

## Licence

The desktop app and CLI are MIT — see [`desktop/LICENSE`](desktop/LICENSE).
TekuCode is not affiliated with Freecode, and is built on
[opencode](https://github.com/anomalyco/opencode), also MIT.
