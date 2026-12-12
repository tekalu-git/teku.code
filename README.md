# teku.code

TekuCode: the desktop app, the CLI it runs on, and the phone build.

```
desktop/   the branded opencode desktop app (Solid + Electron) with the TekuCode shell
cli/       tekucode — sign in, list funded models, relay inference, MCP store
mobile/    TekuCode Mobile — an Android APK: the server, the key and the relay run on the phone
           mobile/web is the shared shell; mobile/android is the app around it
gate/      a kill switch for builds you hand out — Cloudflare Worker + local control panel
```

## desktop/

The full source of the desktop application: `packages/app` (the UI), `packages/desktop`
(Electron main/preload/build), `packages/cli` (the engine the app drives),
`packages/ui` / `packages/session-ui` (design system, theme, markdown), and the
services and scripts around them.

The TekuCode shell is in `packages/app`: the `tekucode` wordmark and TC mark in
`packages/ui/src/typography/wordmark`, and the `grass` theme in
`packages/ui/src/theme/themes/grass.json` — surface `#101316`, hairline
`#24282d`, text `#cfd4d9`, accent `#5fd068`.

Build output and installed dependencies are not in the repo; see
`desktop/README.md` for the toolchain (bun 1.4.4, Electron 44) and
`desktop/packages/desktop` for the pack scripts.

Built on [opencode](https://github.com/anomalyco/opencode), MIT. The licence text
is in `desktop/LICENSE`.

## cli/

The small standalone app that keeps the TekuCode face on top of the engine:

```bash
node cli/bin/tekucode.mjs login      # device grant, approve in the browser
node cli/bin/tekucode.mjs doctor     # engine, account, models, relay, live inference
node cli/bin/tekucode.mjs launch     # the TUI on this app's config
node cli/bin/tekucode.mjs run "explain this repo"
```

It signs in with its own device grant and DPoP key, serves the engine an
Anthropic-compatible `/v1/messages` on loopback, and merges your own opencode
config with the funded provider and your MCP servers. Credential:
`~/.tekucode/session.json`, mode 600. Tests: `node cli/test/run.mjs`.

## mobile/

TekuCode with no PC in the loop. Two ways to run it:

* **the APK** — a native Android app. The server is plain Java inside the app
  process, the UI loads from loopback, and the credential lives in the app's
  private storage. Material You, MCP servers, skills, a page reader and the real
  usage meter are built in.
* **Termux** — the same server as a Node process, for anyone who prefers a shell.

```bash
node mobile/bin/tekucode-mobile.mjs serve --open     # Termux / any desktop
adb install -r mobile/android-dist/tekucode-mobile-0.1.0-debug-signed.apk
```

`mobile/android-dist/` holds the built APK; `mobile/android/README.md` has the
toolchain and the device-integration table, `mobile/README.md` the server, and
`mobile/termux/README.md` the shell path.

## The gate

A kill switch, so builds you hand out can be switched off or cut per machine.

* `gate/worker` is a Cloudflare Worker with one KV namespace: `POST /v1/attest`
  answers yes or no, and the admin routes drive the switch.
* `gate/panel` is a local web control panel on `127.0.0.1`: one big switch, the
  machines that have asked, and a block list.
* both clients ask before the funded model is offered — the CLI in
  `launch`/`run`/`doctor`, the desktop in `freecode/gate.ts` before it starts the
  relay. No relay, no model.

A machine is identified by the same fingerprint hash it already sends to the
Freecode API, so the gate stores no hardware detail, no email and no content.
A cached yes expires; a cached no does not; an unreachable gate is a refusal.
See `gate/README.md` for the honest account of what that does and does not stop.

## Sign-in

Both apps own their credential. Freecode's refresh tokens rotate on every use, so
borrowing another install's token would log that install out. Each app runs its
own OAuth 2.0 device grant (`freecode-cli`), keeps its own P-256 DPoP key and
binds every request with a proof whose `ath` claim covers the access token.

## Licence

The desktop app and CLI are MIT (see `desktop/LICENSE`). TekuCode is not
affiliated with Freecode.
