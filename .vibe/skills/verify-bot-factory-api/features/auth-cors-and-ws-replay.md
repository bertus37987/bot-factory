# Auth, CORS and WebSocket replay

Every daemon route that is not `GET /api/health` or `GET /api/auth/status` requires
credentials: an `x-bf-token` / `Authorization: Bearer` header, or the `HttpOnly; SameSite=Strict`
`bf_session` cookie minted by `POST /api/auth/session`. A browser cannot set headers on a
`WebSocket`, so `/ws` also accepts a single-use ticket minted over HTTP. Once a client is
subscribed, a reconnecting client resumes from the last sequence it saw instead of losing the
events in between.

## Sub-features

- `auth-open-health` — `GET /api/health` without credentials answers `{ ok, authRequired: true }`
  and no projection.
- `auth-challenge` — a protected route without credentials answers `401` with
  `www-authenticate: Bearer`.
- `auth-status` — `GET /api/auth/status` reports `authenticated` for the calling request.
- `auth-session` — `POST /api/auth/session` exchanges the token for the `bf_session` cookie;
  a wrong token is `401 unauthorized`.
- `cors-preflight` — `OPTIONS` is answered `204` before the auth gate, for a loopback origin.
- `cors-credentials` — `access-control-allow-credentials` appears only for the daemon's own
  origin; a cross-port loopback origin gets the CORS grant without it.
- `cors-refuse-foreign` — a non-loopback `Origin`, or a forged `Host`, is `403`.
- `ws-ticket` — `POST /api/auth/ws-ticket` returns `ticket`, `expiresAt` and `wsPath`; the
  ticket is single use.
- `ws-subscribe` — subscribing to `global:status` delivers a `snapshot` frame with the status
  projection, projects, agents and quotas.
- `ws-afterSeq` — subscribing with `afterSeq: <last seen>` replays the missed events; a cursor
  at the tail re-delivers nothing.
- `ws-http-replay` — `GET /api/events/replay?topic=…&afterSeq=…` serves the same window to a
  poller, and `400 event_buffer_topic_required` without a topic.

## How to get to it (user POV)

- Open `http://127.0.0.1:<port>/?token=<token>` in a browser: the daemon answers `302` with the
  `bf_session` cookie, then the Studio loads authenticated.
- Unlock the Studio's `AuthUnlockGate`, which posts the token to `POST /api/auth/session`.
- Run `bf health --json` (a non-browser client sending `x-bf-token`).
- Let the Studio's socket reconnect after a drop: it re-subscribes with `afterSeq` and expects
  the events it missed, or a `gap` frame telling it to resync.
- Point a custom frontend on `http://localhost:3000` at the daemon: cross-origin reads work,
  but the page must send a token header because the cookie grant is withheld.

## Driving it with verify_api_harness.ts

Preconditions:

- `doctor` passes for an instance this run launched.
- The daemon's `url` and `token` come from the harness state file.
- A project exists (`ensureProject` creates `verify-api-project` with seeded artifacts).

```bash
H=.vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts
bun $H launch --out docs/verification/api-cli-proof
bun $H doctor
bun $H drive auth-cors-and-ws-replay
bun $H cleanup
```

- **Open projection.** `GET /api/health` with no credentials. Expect `200`,
  `ok: true`, `authRequired: true`, and no `status` object in the body.
- **Challenge.** `GET /api/snapshot` with no credentials. Expect `401`, header
  `www-authenticate: Bearer`, body `{ ok: false, error: "unauthorized" }`.
- **Status before login.** `GET /api/auth/status` anonymously. Expect `authenticated: false`.
- **Wrong token.** `POST /api/auth/session` with `{ token: "<wrong>" }`. Expect `401 unauthorized`.
- **Mint the cookie.** `POST /api/auth/session` with the real token. Expect `200` and a
  `set-cookie` carrying `bf_session=`, `HttpOnly`, `SameSite=Strict`.
- **Use the cookie.** `GET /api/snapshot` with that cookie and `Origin: <daemon origin>`.
  Expect `200` and a `projects` array.
- **Preflight.** `OPTIONS /api/health` with `Origin: <daemon origin>` and
  `access-control-request-method: POST`. Expect `204`, `access-control-allow-origin` equal to
  that origin, and `access-control-allow-credentials: true`.
- **Cross-port origin.** `GET /api/health` with `Origin: http://127.0.0.1:59999`. Expect the
  same allow-origin echo and **no** allow-credentials header.
- **Foreign origin and forged Host.** Expect `403` for both.
- **Ticket.** `POST /api/auth/ws-ticket`, then open `${wsPath}`. Expect a WS `open`, then after
  `{ "kind": "subscribe", "topic": "global:status" }` a `snapshot` frame with a numeric `seq`.
  Replaying the same ticket gives `401`.
- **Live event.** Open a socket, subscribe to `project:<id>:previews`, then
  `PUT /api/projects/<id>/artifact?path=plans/verify-replay-probe.md`. Expect an
  `event` frame with `eventType: "artifact.updated"` and a `seq` above zero.
- **Resume.** Reconnect and subscribe with `afterSeq: <seq - 1>`. Expect the same event again.
  Subscribe with `afterSeq: <seq>`. Expect that event **not** to arrive.
- **Poll the same window.** `GET /api/events/replay?topic=<encoded>&afterSeq=<seq - 1>`.
  Expect `200`, an `events` entry at `<seq>`, and `currentSeq >= <seq>`. Without `topic`,
  expect `400 event_buffer_topic_required`.

## Gotchas

- The harness redacts `set-cookie` to `bf_session=[REDACTED_COOKIE]` before writing proof, so
  extract the cookie from the live response, never from a proof file.
- The cookie grant is refused for a cross-port origin even on loopback. Sending both the cookie
  and a foreign `Origin` gives you `401`, not a CORS error — the daemon never echoes the
  cookie's authority across origins.
- `POST /api/health` is a `GET` route; only `OPTIONS` and `GET` are handled. Do not read a `405`
  as a router regression.
- A spent ticket returns `401` only because tickets are consumed on the winning upgrade. Do not
  reuse one socket's ticket for the next subscription; mint a fresh ticket per connection.
- `afterSeq` is per topic. A cursor from `global:status` means nothing on
  `project:<id>:previews`; the buffer's sequence numbers are global but the replay window is
  per topic.
- `events/replay` returns `gap: { fromSeq, toSeq }` when the cursor fell out of the retained
  window (500 events / 2 MiB per topic). A gap is not a failure, but it is not proof of
  continuity either: resync from the snapshot before asserting.
- The WS `snapshot` on a fresh daemon has `seq: 0` and empty `projects`/`agents`. Create the
  project first if a step needs populated state.
