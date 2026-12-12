# Deploying the gate

A Cloudflare Worker with one KV namespace. No dependencies, no build step.

## One time

```bash
cd gate/worker
npm install -g wrangler        # or: npx wrangler
wrangler login                 # or set CLOUDFLARE_API_TOKEN

# A KV namespace for the switch and the machine list.
wrangler kv namespace create GATE
# → copy the id into wrangler.toml, replacing REPLACE_WITH_KV_ID

# The admin token the panel will send. Generate something long.
openssl rand -hex 32
wrangler secret put ADMIN_TOKEN

wrangler deploy
```

`wrangler deploy` prints the Worker URL, e.g.
`https://tekucode-gate.<account>.workers.dev`. Put that in:

- the panel: `TEKUCODE_GATE_URL`
- the app: `tekucode config gate <url>` (or `TEKUCODE_GATE_URL`)

## Routes

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/v1/attest` | none | a client asks whether it may run |
| GET | `/health` | none | liveness |
| GET | `/v1/admin/state` | admin | kill switch, machines seen, blocked list |
| POST | `/v1/admin/kill` | admin | `{on: true}` pauses everyone |
| POST | `/v1/admin/block` | admin | `{fingerprint, note}` cuts one machine off |
| POST | `/v1/admin/unblock` | admin | restores one machine |
| POST | `/v1/admin/forget` | admin | drops a machine's record entirely |

Admin auth is `authorization: Bearer <ADMIN_TOKEN>`, compared in constant time.
Set `ADMIN_TOKEN` as a Worker secret, never in `wrangler.toml`.

## What a refusal looks like

```json
{ "allowed": false, "reason": "kill_switch", "message": "TekuCode has been paused by its author." }
```

`reason` is one of `kill_switch`, `blocked`, `invalid_fingerprint`. The client
treats anything it cannot parse as a refusal, so a broken deployment fails closed
rather than quietly letting everyone through.

## Limits worth knowing

- KV is eventually consistent (up to ~60s worldwide). Flipping the kill switch
  is fast in the region you are in and can lag briefly elsewhere. If you need it
  instant, put a Durable Object in front; the code is small enough to swap.
- `list` is capped at 1000 keys per call. That is a lot of machines, but if you
  ever pass it, the panel will need paging.
- The gate sees a fingerprint hash and the app version. No email, no token, no
  content.
