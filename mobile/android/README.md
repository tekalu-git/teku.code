# TekuCode Mobile — the Android app

A native APK. The server, the DPoP key, the device grant and the relay all run
inside the app process; there is no PC, no Termux, and no Node runtime.

```
android/
  app/src/main/java/sh/tekucode/mobile/
    MainActivity.java   one WebView, edge to edge, reports geometry + palette
    AppService.java     foreground service that owns the loopback server
    WebServer.java      the HTTP server and the JSON API
    Freecode.java       device grant, refresh rotation, streaming Messages API
    Chat.java           one turn, including the tool loop
    Jose.java           base64url, ES256, DPoP proofs
    Identity.java       the machine-identity header, from Android's own signals
    Device.java         what the device reports about itself
    Material.java       the Material You palette
    Mcp.java            remote MCP servers over Streamable HTTP
    Skills.java         instruction files, seeded and user-editable
    Browser.java        a page reader for the model
    Search.java         Exa search, free, through its hosted MCP server
    Terminal.java       a persistent shell for the model, no native library
    Usage.java          today's allowance
  app/src/main/assets/skills/    the bundled skills (copied out on first run)
  app/src/main/res/              icons from the desktop app's own mark
```

The UI is `../web`, copied into the APK's assets at build time — the same shell
the browser build serves, so there is one place to change it.

## Build

Needs a JDK 21 and an Android SDK with platform 35 and build-tools 35. No Android
Studio and no Gradle install are required if you point at a Gradle 8.9
distribution.

```bash
export JAVA_HOME=/path/to/jdk-21
export PATH="$JAVA_HOME/bin:$PATH"
echo "sdk.dir=$HOME/Android/Sdk" > mobile/android/local.properties   # your SDK here
gradle -p mobile/android :app:assembleDebug     # or :app:assembleRelease
adb install -r mobile/android/app/build/outputs/apk/release/app-release.apk
```

The release build is signed with the debug keystore so it installs without
ceremony. Replace `signingConfig` in `app/build.gradle` before shipping it
anywhere real.

## What the device decides

Nothing about the layout is guessed from a model name.

| Reported | Where it goes |
|---|---|
| `WindowInsets.systemBars()` / `displayCutout()` | `--safe-top/right/bottom/left` |
| `WindowInsets.ime()` | the composer's lift, and scroll-to-latest |
| `WindowInsets.getRoundedCorner()` | `--corner-tl/tr/bl/br`, sheet clipping |
| `android.R.color.system_*` | the whole Material palette |
| `uiMode` | light or dark, without waiting for a media query |
| `screenWidthDp` | compact vs wide layout |
| `getMode().getRefreshRate()` | full vs reduced motion |
| `isLowRamDevice()`, free storage | how much history is kept |
| `isPowerSaveMode()` | backdrop blur and meter transitions off |
| `fontScale` | prose size only, so the chrome stays predictable |

All of it is pushed over `window.__tekuInsets` / `__tekuTheme` / `__tekuDevice`
(see `../web/shell.js`). A plain browser gets the CSS `env()` fallback instead.

## Tools the model can call

Built in, always available:

| Tool | What it does |
|---|---|
| `terminal` | A real shell as the app, with toybox (`ls`, `grep`, `sed`, `find`, `getprop`…). One persistent `sh` process, so `cd` persists; framed with a sentinel so each call returns its own output and exit code. |
| `search` | Exa web search. Free — it uses Exa's hosted MCP server at `mcp.exa.ai/mcp`, which needs no account and no key. |
| `fetch` | Exa page text for one or more URLs, when an excerpt is not enough. |
| `browse` | Fetches a URL locally, strips the chrome, keeps the headings. |
| `add_skill` | Saves a skill file and enables it, so the model can teach itself a workflow. |
| `add_mcp_server` | Connects a remote MCP server and handshakes it immediately. |
| `list_capabilities` | Lists the installed skills and servers. |

Search is a first-class tool rather than an MCP server the user has to add: it is
always present and never needs setup. If a key is supplied in Settings the paid
REST endpoint is used instead, for a larger result budget — a bad key falls back
to the free server rather than failing.

`add_skill` and `add_mcp_server` rebuild the tool list on every round, so what the
model adds takes effect in the same conversation, not the next one.

User-added MCP servers are spoken to directly over Streamable HTTP —
`initialize`, `notifications/initialized`, `tools/list`, `tools/call` — and their
tools are offered to the model as `server__tool`.

A turn may run up to six tool rounds before it must answer. Every call shows in
the timeline as one line, with what it touched and whether it finished.

## The terminal

Two engines, chosen at runtime. The good one is Termux.

### Termux (preferred)

This is Termux's own documented integration, not a shell-out: the app posts an
intent to `com.termux.app.RunCommandService` with a `PendingIntent`, Termux runs
the command in its own userland, and stdout, stderr and the exit code come back.
That is a **real Linux** — verified on the device:

```
node -v        → v26.14.0
npm -v         → 10.x
git --version  → git version 2.56.1
python3 -V     → Python 3.14.10
npm i left-pad → installed, `require()` works
```

It works for the same reason an app cannot do it itself: Termux targets an old
SDK and its binaries live in its own data directory, so `execve` is allowed and
`pkg install` is possible.

Requirements — both surfaced in Settings, never assumed:

1. **Termux from F-Droid or GitHub releases.** The **Google Play** build does not
   declare `com.termux.permission.RUN_COMMAND` at all (stripped, by policy), so
   `pm grant` fails with "Unknown permission" and it can never accept commands.
   The app detects this specifically and says so instead of failing obscurely.
2. `com.termux.permission.RUN_COMMAND` granted to TekuCode, and
   `allow-external-apps=true` in `~/.termux/termux.properties`, followed by
   `termux-reload-settings`.

Both are one-time. A useful gotcha: Termux's `pkg` wrapper calls `curl`, so if a
package upgrade left curl's libs mismatched, `pkg` fails — `apt update && apt
full-upgrade` uses its own transport and fixes it.

Commands run with a five-minute timeout, backgrounded so Termux keeps its
foreground service rather than opening a terminal window. For longer work, start
it under `tmux` and poll.

### Built-in shell (fallback)

Always present, no Termux needed, and honest about its limits: Android's toybox
(~210 applets), a persistent shell in `~/work`, `wget`/`curl` proxied through the
app (a shell gets no DNS), and a script installer.

Three dead ends shaped that fallback, each verified rather than assumed:

- **BusyBox cannot run in an app.** Its static-PIE startup issues `rseq`, which
  the app's seccomp filter kills with SIGSYS (exit 159). Three builds, three ABIs.
- **An app cannot execute a file it writes.** `execve` on app storage is EACCES
  since Android 10, so `~/bin` holds shell *functions*, not scripts.
- **A shell gets no `/etc/resolv.conf`**, and an app cannot create one.

That is why Termux is the answer rather than a bundle: those three limits do not
apply to it.

## Production build

* `assembleRelease` runs R8 with `shrinkResources`, and the release APK is 1.2 MB.
* `WebView.setWebContentsDebuggingEnabled` is `BuildConfig.DEBUG`, so a shipped
  build exposes no devtools socket.
* Request logging is compiled out of release.
* Assets are served `no-store`: they ship inside the APK, so a cache only risks
  serving stale JS after an update.
* Signing still uses the debug keystore so a sideload works — replace
  `signingConfig` before publishing.

## The launcher icon

An adaptive icon with a dark tile (`#0B1410`) and the TC mark in grass, so it
reads on a light *and* a dark launcher. A `monochrome` layer is declared in
`mipmap-anydpi-v33` for themed icons; launchers that support themed icons (Pixel)
will tint it, and Trebuchet on Lineage currently does not. The legacy PNGs are
generated from the same artwork, so an old launcher sees the same icon.

## Contrast

Secondary text is not a fixed colour. The shell corrects it at runtime against
every surface it can land on (page, raised sheet, tonal container) to clear
WCAG 4.5:1, and picks near-black or white ink for the accent by measuring it —
which is why a yellow wallpaper gives dark ink on the buttons and a blue one
gives light ink. An audit of every visible text node in the running app reports
zero failures; the checker lives in the commit that added it.

## Credential

`SharedPreferences("session")` in the app's private data directory, which only
this app can read: the refresh token plus the DPoP private key (P-256). Refresh
tokens rotate on every use and the new one is written before the access token is
handed out, so a crash cannot leave a dead chain. Signing out clears it and keeps
the installation id.
