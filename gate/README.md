# The gate

A kill switch for TekuCode builds you hand out: one Worker, one local panel, and
a check in both clients.

```
gate/
  worker/    Cloudflare Worker + KV — the authority
  panel/     local web control panel (Node, 127.0.0.1 only)
  test/      a local stand-in for the runtime, so this is testable offline
```

## Why it is a fingerprint and not a licence key

The app already computes a 43-character base64url hash of the machine snapshot for
`x-freecode-machine-identity`. The gate stores that hash and nothing else: no
email, no hardware detail, no token, no prompt or reply. Blocking a machine means
deleting one KV key.

## How it is enforced

Honest version, because it matters:

- The desktop's **only** route to the funded model is the relay it starts at
  launch. The gate is consulted *before* the relay starts, so a refused machine
  has no funded model at all.
- Every path to the model goes through that check: `launch`, `run`, `doctor`, and
  the desktop's startup.
- A cached **yes** expires (12h by default). A cached **no** never expires, so a
  blocked machine cannot wait its way back in by going offline.
- A gate that cannot be reached is a **refusal**, not a pass.
- The relay asks again **per completion**, not per launch: the heartbeat re-asks
  every minute, so a session already streaming is switched off within that
  window without a restart. `gate/test/heartbeat.mjs` proves it against a
  running relay.

What this is not: cryptographic enforcement, and it cannot be made into it from
this side. Each user signs into Freecode with their own account and the app talks
to Freecode directly, so the only thing a switch can control is **your build**.
A determined person can patch the client, or call Freecode themselves. Tightening
it would need Freecode's cooperation (their API refusing ungated traffic), which
is not something this repository can arrange.

So the gate is a client-side switch with a server-side authority: good enough to
pause a build you handed out, to cut off an abusive user of *your* app, and to
see who is running it. Not a licence server against a motivated attacker.

## What it controls, precisely

| | |
|---|---|
| A build that has not started | refused before sign-in, before the relay |
| A session already running | refused per request, within the heartbeat window |
| Someone who edits the source | not stopped |
| Someone who calls Freecode directly | not stopped |

## Deploy

See `worker/README.md`. Two commands beyond `wrangler login`:

```bash
wrangler kv namespace create GATE
wrangler secret put ADMIN_TOKEN
wrangler deploy
```

## Run the panel

```bash
TEKUCODE_GATE_URL=https://tekucode-gate.YOU.workers.dev \
TEKUCODE_ADMIN_TOKEN=<the same secret> \
node gate/panel/server.mjs --open
```

It serves on `127.0.0.1:8790` and holds the admin token in the process, so the
browser never sees it and nothing on your network can reach it. The page gets a
per-run key in its URL, which is why another local process cannot drive it just
by finding the port.

What you get:

- **Everyone, at once** — the kill switch. Off means every machine is refused,
  including yours.
- **Machines** — every fingerprint that has asked, with run count, last seen,
  version. Block or forget one.
- **Blocked** — the list, with the note you gave and when.

## Try it without a Cloudflare account

```bash
node gate/test/stub.mjs 8788 &
TEKUCODE_GATE_URL=http://127.0.0.1:8788 \
TEKUCODE_ADMIN_TOKEN=test-token \
node gate/panel/server.mjs
```

The stub implements the KV calls and hands requests to the real Worker code, so
the switch, blocking, the caching rules and the panel are all exercised for
real. `cli/src/gate.mjs` honours `TEKUCODE_GATE_URL`, so `tekucode gate`,
`tekucode run` and `tekucode launch` behave against it exactly as they would
against the deployed Worker.

## Point a client at it

```bash
export TEKUCODE_GATE_URL=https://tekucode-gate.YOU.workers.dev
tekucode gate        # the answer, and this machine's id
tekucode run "hi"    # refuses before touching the account
```

Unset `TEKUCODE_GATE_URL` and the gate is skipped — which is right for
development and wrong for a build you hand out. If you want a shipped binary to
be gated even with the variable missing, bake the URL into the build instead of
reading it from the environment.
