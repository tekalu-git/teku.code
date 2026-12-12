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

## Credential

`SharedPreferences("session")` in the app's private data directory, which only
this app can read: the refresh token plus the DPoP private key (P-256). Refresh
tokens rotate on every use and the new one is written before the access token is
handed out, so a crash cannot leave a dead chain. Signing out clears it and keeps
the installation id.
