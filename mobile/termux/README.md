# TekuCode Mobile on Android

Termux is enough. There is no build step, no Gradle, no Android SDK — the app is a
Node server plus a web shell that installs to the home screen.

## One-time setup

```bash
pkg update && pkg install nodejs git
git clone <this repo> ~/teku.code
mkdir -p ~/bin
cp ~/teku.code/mobile/termux/tekucode ~/bin/tekucode
chmod +x ~/bin/tekucode
```

`~/bin` is on `PATH` in Termux by default; if it is not, add this to
`~/.bashrc`:

```bash
export PATH="$HOME/bin:$PATH"
```

## Every time

```bash
tekucode
```

That starts the server, takes a wake lock, prints the loopback URL and opens it in
the phone browser. Sign in there once; the credential lives at
`~/.tekucode/session.json` and never leaves the phone.

Then: browser menu → **Add to Home screen**. The shell is a PWA, so it opens
standalone without browser chrome and its shell assets are cached offline.

`tekucode stop` stops the server and releases the wake lock. `tekucode doctor
--live` spends a handful of tokens to prove inference works end to end.

## Notes

- The server binds `127.0.0.1` only. Nothing on your network can reach it, and the
  API additionally requires the per-run cookie the launch URL installs.
- Termux's `nodejs` package is Node 22 or newer; the app needs 20+.
- Battery optimisation can kill the server when the screen is off. Termux →
  settings → *Acquire wakelocks* on, and exempt Termux from battery
  optimisation in Android settings.
- If a phone-side firewall or VPN app blocks loopback, the app cannot reach its
  own server; exclude `127.0.0.1`.
