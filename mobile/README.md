# TekuCode Mobile

TekuCode on the phone, with nothing else in the loop. The app server, the DPoP
key, the device grant and the relay all run on the phone; the model is reached
directly from that process. No desktop app, no PC, no forwarded port.

```
mobile/
  bin/tekucode-mobile.mjs   serve | login | logout | models | doctor
  server/app.mjs            the loopback HTTP server and the JSON API
  server/login.mjs          device grant, polled from the phone
  server/inference.mjs      signed Messages API → the UI's SSE frames
  server/util.mjs           body limits, cookies, content types
  web/                      the app shell (index.html, style.css, app.js, sw.js)
  termux/                   the Termux launcher and install notes
  test/                     end-to-end tests against a stub Freecode service
```

## Run it on the phone

```bash
pkg install nodejs        # Termux; anything with Node 20+ works
node bin/tekucode-mobile.mjs serve --open
```

Open the printed `http://127.0.0.1:8787/?k=…` URL in the phone's browser. The
run key is traded for a cookie and dropped from the address bar, then you sign in
there with the Freecode device code. Add it to the home screen and it behaves
like an installed app (standalone window, offline shell).

Keep the terminal alive: the server is the app. `termux/tekucode` wraps that in
a launcher with a wake lock.

## How it talks

```
phone browser ──/api/*──▶ 127.0.0.1:8787 ──signed DPoP──▶ auth.freecode.sh
                                            └─────────▶ api.freecode.sh/v1/messages
```

* `/api/chat` streams: the upstream Anthropic SSE is translated to four small
  frames (`text`, `thinking`, `usage`, `stop`) plus a closing `done`, so the UI
  never parses upstream event grammar.
* the listener is `127.0.0.1` only and rejects any socket that is not loopback
* the API needs the per-run cookie (or `x-teku-key`), so another app on the phone
  cannot drive the account just by finding the port
* the credential is `~/.tekucode/session.json`, mode 600, refresh chain rotating
  on every use — the same store the CLI uses, so one sign-in serves both

## Android identity

Android has no `/etc/machine-id`, and the inference endpoint binds to a device
fingerprint of at least `strong`-quality shape. On first launch the server writes
a random id to `~/.tekucode/machine-id` and hands it to `identity.mjs`, so the
fingerprint is stable across reboots and still hashes rather than sending raw
hardware.

## The shell

Built from the desktop app's own design system rather than approximate CSS: the
`grass` theme tokens (surface `#101316`, hairline `#24282d`, text `#cfd4d9`,
accent `#5fd068`), Inter for prose and OpenMono for code, the drawn `tekucode`
wordmark and TC mark from `packages/ui`, the desktop's markdown scale, its
composer pill, and its 10px user bubble with the tightened trailing corner.

## Tests

```bash
node test/run.mjs
```

No account and no network: a stub implements the device token, refresh, session,
funded models and inference endpoints. Covers the launch-cookie exchange, the
401 guard, the full device grant, the streaming translation, the doctor response
and sign-out.
