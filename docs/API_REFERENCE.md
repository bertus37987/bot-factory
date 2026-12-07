# Bot Factory Daemon API Reference

Version 1.0.0. This document is the complete contract for a custom frontend. You do not need to
read daemon source to build one.

Three transports exist:

- HTTP JSON under `/api/*` for reads, writes and one-shot commands.
- `POST /api/command` for the same 50 command variants the WebSocket carries, executed synchronously.
- `GET /ws` for real-time snapshots, events and streaming command acknowledgement.

Everything is machine-readable too. `GET /api/openapi.json` serves an OpenAPI 3.1.0 document and
`GET /api/endpoints` serves a discovery catalog with live and reserved route flags. The canonical
catalog lives in [openapi.ts](/C:/Users/willy/Documents/bot-factory-gh/apps/daemon/src/rpc/openapi.ts)
and the typed client in [apiClient.ts](/C:/Users/willy/Documents/bot-factory-gh/packages/shared/src/apiClient.ts).

## Route status

Every route in the catalog carries a status:

- `live`: dispatched by the daemon. Safe to call.
- `reserved`: the slot and contract are defined, the handler is not wired yet. A call returns `404`
  until the route flips to `live`. Reserved routes are never published under `paths` in the OpenAPI
  document; they appear under `x-bot-factory-reserved-routes`.

`GET /api/endpoints` reports the flag per route, and it is authoritative. The catalog can lag the
handler by a release, in either direction. Render from the response, not from this document.

The routes that are not dispatched yet are listed in section 3.13. Everything else in section 3 is
live.

---

# 1. Quickstart for a Custom Frontend (5 Minute Setup)

## 1.1 Base URL

```
http://127.0.0.1:4310
```

`hub.host` is the literal `127.0.0.1` and `hub.port` defaults to `4310`. The port may move. Read the
real value from `GET /api/health`, which echoes `host` and `port` after the origin gate.

## 1.2 Where the token lives

Resolution order at boot:

1. Environment variable `BOT_FACTORY_TOKEN`.
2. `<root>/system/.daemon-token`.
3. Generated and written to `<root>/system/.daemon-token` with mode `0600`, formatted `bf_<32 hex>`.

`<root>` defaults to `~/bot-factory`. `BOT_FACTORY_ROOT` overrides it. An isolated dev daemon uses
`./.dev-runtime/system/.daemon-token`.

```bash
TOKEN="$(cat "$HOME/bot-factory/system/.daemon-token")"
```

The token is a full-privilege session token. It is never returned by any endpoint. `GET /api/secrets`
excludes it by name.

## 1.3 CORS and the origin gate

The daemon is loopback only. Two checks run before anything else, including auth:

- `Host` must match `127.0.0.1`, `localhost` or `[::1]`, each with an optional port.
- When `Origin` is present it must be a loopback origin on any port:
  `http://localhost:<any-port>`, `http://127.0.0.1:<any-port>`, `http://[::1]:<any-port>`.

Anything else gets `403` with the plain text body `Forbidden origin/host`. Non-browser clients that
send no `Origin` header pass on `Host` alone.

Preflight is answered directly on every path:

```
OPTIONS /api/anything
204 No Content
Access-Control-Allow-Origin: <the exact loopback origin, echoed>
Vary: Origin
Access-Control-Allow-Credentials: true   # same-origin loopback only; omitted cross-origin
Access-Control-Allow-Methods: GET, POST, PUT, DELETE, HEAD, OPTIONS
Access-Control-Allow-Headers: Content-Type, Authorization, x-bf-token, Last-Event-ID, Range, If-Range, X-Request-Id
Access-Control-Expose-Headers: Content-Range, Accept-Ranges, ETag, X-Request-Id
```

Your UI runs on any port it likes, for example `http://localhost:3000`. Keep it loopback and keep the
scheme `http`. A foreign origin gets no CORS headers at all, so the browser blocks the response even
before the gate answers `403`. Cross-origin loopback requests must authenticate with `Authorization:
Bearer <token>` or `x-bf-token: <token>`; the `bf_session` cookie is accepted only on same-origin
requests.

## 1.4 The four auth mechanisms

| Mechanism | How it is sent | When to use |
| --- | --- | --- |
| Bearer | `Authorization: Bearer <token>` | Server-side callers, scripts, `curl`. Preflight-friendly cross-origin fetches. |
| Token header | `x-bf-token: <token>` | Simplest browser path. Header is allowlisted in preflight. Takes precedence over `Authorization`. |
| Session cookie | `bf_session=<v1.HMAC-SHA256>`, `HttpOnly; SameSite=Strict; Path=/` | Same-origin UI only. `SameSite=Strict` means a cross-site request never carries it. |
| WS ticket | `ticket` query param on `/ws` | Browser WebSockets from a different origin. Single use, short lived. |

Mint the cookie, either way:

```bash
curl -i -X POST http://127.0.0.1:4310/api/auth/session \
  -H 'content-type: application/json' \
  -d "{\"token\":\"$TOKEN\"}"
```

```
HTTP/1.1 200 OK
set-cookie: bf_session=v1.<hmac>; HttpOnly; SameSite=Strict; Path=/
content-type: application/json

{"ok":true,"authenticated":true}
```

```bash
# Full-page handoff: sets the cookie and redirects to the UI root.
open "http://127.0.0.1:4310/?token=$TOKEN"
```

```bash
# Header auth, no cookie involved.
curl http://127.0.0.1:4310/api/config -H "x-bf-token: $TOKEN"
curl http://127.0.0.1:4310/api/config -H "Authorization: Bearer $TOKEN"
```

Wrong token on `POST /api/auth/session` gives `401 {"ok":false,"error":"unauthorized"}`. A malformed
body gives `400 {"ok":false,"error":"invalid_auth_body"}` or `invalid_auth_json`.

`GET /api/auth/status` is the only `/api/*` route that never returns `401`:

```bash
curl -s http://127.0.0.1:4310/api/auth/status -H "x-bf-token: $TOKEN"
{"authenticated":true}
```

## 1.5 Cross-origin WebSockets: the ticket flow

Browsers cannot set headers on `WebSocket`. Exchange the token for a single-use ticket, then pass it
as a query param.

```bash
TICKET=$(curl -s -X POST http://127.0.0.1:4310/api/auth/ws-ticket \
  -H "x-bf-token: $TOKEN" | jq -r .ticket)

echo "ws://127.0.0.1:4310/ws?ticket=$TICKET"
```

```
POST /api/auth/ws-ticket
Auth: bearer / x-bf-token / cookie (same-origin only)
200 {"ok":true,"ticket":"wst_<hex>","expiresAt":1765000000000,"wsPath":"/ws?ticket=wst_<hex>"}
401 {"ok":false,"error":"unauthorized"}
429 {"ok":false,"error":"ws_ticket_rate_limit"}
```

Rules: the ticket is single use, consumed by the first successful upgrade, and lives for 30 seconds.
At most 256 tickets are live at once; once full, expired tickets are swept and new mints return `429`
until capacity frees up (live tickets are never evicted). Mint a fresh ticket for every connect and
every reconnect. Never put the session token in a URL.

## 1.6 TypeScript client

`createBotFactoryClient` from [apiClient.ts](/C:/Users/willy/Documents/bot-factory-gh/packages/shared/src/apiClient.ts)
wraps every route, fills in `commandId`, and handles ticket minting, heartbeat and reconnect.

```ts
import { createBotFactoryClient } from "@bot-factory/shared";

const client = createBotFactoryClient({
  baseUrl: "http://127.0.0.1:4310",
  token: process.env.BOT_FACTORY_TOKEN,
  // credentials: "include",            // default; cookie auth also works
  // reconnect: { baseDelayMs: 500, maxDelayMs: 15_000, maxAttempts: 20 }
});

const health = await client.health();
const snapshot = await client.getSnapshot();
console.log(health.port, snapshot.projects.length);

const created = await client.executeCommand({ type: "project.create", name: "demo" });
```

Live updates, with snapshot replay across a dropped socket:

```ts
const ws = await client.connectWs({
  topics: ["global:status", "chat:meta"],
  onStatus: (s) => console.log("ws", s.state, s.attempt),
  onGap: (gap) => console.warn("missed", gap.topic, gap.fromSeq, gap.toSeq),
  onMessage: (msg) => {
    if (msg.kind === "event") console.log(msg.topic, msg.eventType, msg.seq);
    if (msg.kind === "snapshot") console.log("snapshot", msg.topic);
    if (msg.kind === "ack") console.log("command", msg.commandId, msg.ok, msg.error);
  },
});

ws.subscribe("project:proj_abc:board");
ws.sendCommand({ type: "task.create", projectId: "proj_abc", title: "Ship the UI" });
```

`BotFactoryApiError` carries `status`, `code` and the parsed `body` for every non-2xx response.

## 1.7 Five-minute smoke test

```bash
BASE=http://127.0.0.1:4310
TOKEN="$(cat "$HOME/bot-factory/system/.daemon-token")"

curl -s $BASE/api/health                                   # port + authRequired
curl -s $BASE/api/auth/status -H "x-bf-token: $TOKEN"      # authenticated
curl -s $BASE/api/snapshot -H "x-bf-token: $TOKEN"         # projects, agents, status
curl -s $BASE/api/endpoints -H "x-bf-token: $TOKEN"        # full route catalog
curl -s -X POST $BASE/api/command -H "x-bf-token: $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"commandId":"cmd_001","type":"project.create","name":"demo"}'
```

---

# 2. Discovery and Machine-Readable Contracts

## GET /api/health

No auth required, by design, so readiness probes work. Response shape depends on auth state.

```bash
curl -s http://127.0.0.1:4310/api/health
```

```json
{"ok":true,"host":"127.0.0.1","port":4310,"authRequired":true}
```

Authenticated callers get the full body:

```json
{
  "ok": true,
  "epoch": 3,
  "ftsStale": false,
  "host": "127.0.0.1",
  "port": 4310,
  "authRequired": false,
  "status": { "...": "QuietStatusProjection" }
}
```

Fields: `epoch` is the projection epoch, `ftsStale` flags a stale full-text index, `status` is the
same projection that `global:status` publishes.

Status codes: `200`, `403` from the origin gate.

## GET /api/openapi.json

Full OpenAPI 3.1.0 document built by `buildOpenApiSpec(baseUrl)`. Live routes under `paths`, reserved
routes under `x-bot-factory-reserved-routes`, the WebSocket protocol mirrored under
`x-bot-factory-ws` (OpenAPI cannot express it natively), and command schemas under
`components.schemas.RpcCommand` as a discriminated union on `type`.

```
200 application/json
```

## GET /api/endpoints

Compact discovery payload for hand-written clients.

```json
{
  "name": "bot-factory-daemon",
  "apiVersion": "1.0.0",
  "openapiVersion": "3.1.0",
  "baseUrl": "http://127.0.0.1:4310",
  "openapiUrl": "http://127.0.0.1:4310/api/openapi.json",
  "endpointsUrl": "http://127.0.0.1:4310/api/endpoints",
  "websocketUrl": "ws://127.0.0.1:4310/ws",
  "auth": {
    "schemes": ["bearerAuth", "tokenHeader", "sessionCookie", "wsTicket", "mcpToken"],
    "primary": "Authorization: Bearer <session token>",
    "originGate": "Loopback Host/Origin only; any other origin gets 403 before auth is evaluated."
  },
  "counts": { "routes": 73, "liveRoutes": 65, "reservedRoutes": 8, "commands": 50, "topics": 7 },
  "routes": [
    {
      "method": "GET",
      "path": "/api/config",
      "operationId": "getConfig",
      "group": "system",
      "status": "live",
      "auth": ["bearerAuth", "tokenHeader", "sessionCookie"],
      "summary": "Resolved daemon configuration (secrets excluded)"
    }
  ],
  "websocket": {
    "path": "/ws",
    "topics": ["global:status", "global:selfmod", "chat:meta", "project:{projectId}:board",
               "project:{projectId}:previews", "project:{projectId}:debates", "bot:{botId}:timeline"],
    "inboundFrames": ["ping", "subscribe", "unsubscribe", "command"],
    "outboundFrames": ["pong", "ack", "snapshot", "event", "gap"],
    "replayUrl": "http://127.0.0.1:4310/api/events/replay"
  },
  "commands": { "total": 50, "categories": { "agent": 8 }, "types": ["chat.send"] }
}
```

Read `counts` at boot and render only routes whose `status` is `live`. The counts above are the ones
for API `1.0.0`; treat the response as authoritative, not this document.

---

# 3. HTTP Endpoint Reference

Conventions used in this section:

- `Auth: session` means any of bearer, `x-bf-token` or the `bf_session` cookie.
- Every authenticated route also returns `401 {"ok":false,"error":"unauthorized"}` and
  `403 Forbidden origin/host` (plain text) from the origin gate. Those two are not repeated per route.
- `{projectId}`, `{sessionId}`, `{key}`, `{tool}` and similar are path params. Percent-encode them.
- Unless stated otherwise, error bodies are `{"ok":false,"error":"<code>"}`.
- `401` responses carry `www-authenticate: Bearer`. Under `/api/*` the body is JSON
  `{"ok":false,"error":"unauthorized"}`. On `/ws` and the variant proxy it is plain text
  `Unauthorized`.
- Every response, including failures, carries `x-request-id`.

## 3.1 Auth and health

| Method | Path | Query / Body | Success | Other statuses |
| --- | --- | --- | --- | --- |
| GET | `/` | `?token=<token>` | `302` to `/` with `set-cookie: bf_session=...` | `401 Unauthorized` (plain text, bad token) |
| GET | `/api/auth/status` | none | `200 {"authenticated":boolean}` | never `401` |
| POST | `/api/auth/session` | `{"token":string}` | `200 {"ok":true,"authenticated":true}` + cookie | `400 invalid_auth_body` / `invalid_auth_json`, `401 unauthorized` |
| POST | `/api/auth/ws-ticket` | none | `200 {"ok":true,"ticket":string,"expiresAt":number,"wsPath":string}` | `401 unauthorized` |
| GET | `/api/health` | none | `200` reduced or full body | `403` |

## 3.2 Core: snapshot, commands, replay

### GET /api/snapshot

Global orchestration state in one call. Use it to hydrate before subscribing.

```json
{
  "status": { "...": "QuietStatusProjection" },
  "projects": [{ "id": "proj_abc", "slug": "demo", "name": "Demo", "status": "active" }],
  "agents": [{ "id": "bot_1", "projectId": "proj_abc", "name": "Scout", "status": "running" }],
  "goals": [],
  "providers": [{ "name": "anthropic", "runtime": "acp", "models": ["claude-sonnet-4-5"] }]
}
```

Status codes: `200`.

### POST /api/command

Runs one `RpcCommand` synchronously. Same union as the WS `command` frame, same idempotency semantics.

```bash
curl -s -X POST http://127.0.0.1:4310/api/command \
  -H "x-bf-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"commandId":"cmd_001","type":"task.create","projectId":"proj_abc","title":"Build UI"}'
```

```
200 {"ok":true,"result":{"taskId":"task_9f1"}}
400 {"ok":false,"error":"<scrubbed message>"}
```

`commandId` is required. Validation failure, unknown `type` and handler failures all return
`400` with the scrubbed error string, not a structured code. Read `ok` first, then `error`.

Status codes: `200`, `400`, `401`, `403`.

### GET /api/events/replay

Replay retained topic events after a cursor. Same data the ring buffer holds for `/ws`.

```
GET /api/events/replay?topic=project:proj_abc:board&afterSeq=120
```

```json
{
  "ok": true,
  "topic": "project:proj_abc:board",
  "afterSeq": 120,
  "currentSeq": 130,
  "events": [
    { "seq": 121, "topic": "project:proj_abc:board", "eventType": "task.updated", "data": {}, "recordedAt": 1765000000000 }
  ],
  "gap": null
}
```

Each event is shaped exactly like a WS `event` frame plus `recordedAt`. `gap` is `null` or
`{"fromSeq":number,"toSeq":number}`. A non-null `gap` means the window is gone: drop the cursor and
refetch the topic snapshot. When `gap` is set, `events` is empty by design. Buffer depth is 500
events per topic, evicted per topic, while sequence numbers stay global and monotonic.

Status codes: `200`; `400 event_buffer_topic_required` (missing or invalid `topic`); `401`; `403`.

## 3.3 Config, system, quotas, traces, templates

| Method | Path | Query / Body | Success body |
| --- | --- | --- | --- |
| GET | `/api/config` | none | `{"config":HubConfig}` (secrets excluded) |
| GET | `/api/system/profile` | `?refresh=1` to force a re-probe | `{"profile":MachineProfile,"firstRun":boolean}` |
| GET | `/api/system/quotas` | none | `{"quotas":ProviderQuotaSnapshot[]}` |
| GET | `/api/quotas` | `?provider=` | `{"ok":true,"quotas":ProviderQuotaSnapshot[]}` |
| GET | `/api/traces` | `?projectId=&boundary=&limit=` (`limit` default `60`) | `{"traces":BoundaryTrace[]}` |
| GET | `/api/team-templates` | none | `{"templates":TeamTemplateRecord[]}` (most recent 50) |

`QuotasResponse` items are `ProviderQuotaSnapshot`:
`{ provider, exposed, statusLabel, requestsLimit, requestsRemaining, requestsPercentRemaining,
tokensLimit, tokensRemaining, tokensPercentRemaining, resetAt, updatedAt, stale, ageMs, ttlMs,
staleAfterMs }`. Every numeric field may be `null` when the provider does not expose it. `stale`
means the snapshot aged past `staleAfterMs`.

`TracesResponse` items are `BoundaryTraceRecord`: `{ id, projectId, agentId, boundary, action, status,
durationMs, detailJson, createdAt }` where `status` is `ok` or `error` and `detailJson` is a JSON
string. All statuses: `200`, `401`, `403`.

## 3.4 Secrets

| Method | Path | Query / Body | Success body |
| --- | --- | --- | --- |
| GET | `/api/secrets` | none | `{"keys":[{"key":string,"present":boolean,"source":string}]}` |
| POST | `/api/secrets` | `{"key":string,"value":string}` | `{"ok":true}` |
| DELETE | `/api/secrets/{key}` | none | `{"ok":true}` |
| POST | `/api/secrets/test` | `{"provider":string}` | `{"ok":boolean,"detail":string}` |

Values are never returned. `BOT_FACTORY_TOKEN` is filtered out of the list. Key shape is
`^[A-Z][A-Z0-9_]{1,63}$`.

Status codes: `200`; `400 invalid_secret_body` / `invalid_secret_json` / `invalid_secret_key` /
`invalid_secret_value`; `404` from `/api/secrets/test` for an unknown provider; `401`; `403`.

## 3.5 Memory L1 and L2

### GET /api/memory/l1

`?projectId=` is optional. Response:

```json
{
  "user": { "target": "user", "filePath": "system/memory/L1-user.md", "content": "# ...", "usedChars": 421, "maxChars": 4000, "gaugeHeader": "..." },
  "global": { "target": "global", "filePath": "system/memory/L1-global.md", "content": "# ...", "usedChars": 512, "maxChars": 4000, "gaugeHeader": "..." },
  "project": { "target": "project", "projectId": "proj_abc", "filePath": "memory/L1-project.md", "content": "# ...", "usedChars": 300, "maxChars": 4000, "gaugeHeader": "..." },
  "targets": ["..."]
}
```

`project` is `null` when no `projectId` is given. Each snapshot is
`{ target, projectId?, filePath, content, usedChars, maxChars, gaugeHeader }`. Status: `200`,
`404 project_not_found`.

### GET /api/memory/facts

`?namespace=&projectId=&query=&limit=` with `limit` default `100`, clamped to `1..500`. A `projectId`
with no explicit `namespace` resolves to `project:<slug>`.

```json
{
  "facts": [{ "id": "fact_1", "namespace": "project:demo", "factText": "...", "source": "agent", "createdAt": 0, "forgetReason": null }],
  "total": 1
}
```

`factText` and `forgetReason` are scrubbed. Status: `200`, `404 project_not_found`.

## 3.6 Projects: decisions, choice cards, checkpoints, merge authority, self reviews

| Method | Path | Query / Body | Success body |
| --- | --- | --- | --- |
| GET | `/api/projects/{projectId}/decisions` | `?status=locked\|superseded\|all` (default `all`) | `{"projectId":string,"decisions":DecisionRecord[],"ledgerPath":".botfactory/decisions.json","planPath":"Plan.md"}` |
| GET | `/api/projects/{projectId}/choice-cards` | `?status=open\|answered\|dismissed` (default `all`) | `{"ok":true,"projectId":string,"choiceCards":ChoiceCardRecord[],"cards":ChoiceCardRecord[]}` |
| GET | `/api/projects/{projectId}/checkpoints` | `?agentId=` | `{"ok":true,"projectId":string,"checkpoints":CheckpointRecord[]}` |
| GET | `/api/projects/{projectId}/merge-authority` | none | `{"ok":true,"policy":ProjectMergePolicy}` |
| GET | `/api/projects/{projectId}/self-reviews` | `?agentId=&status=active\|pruned` | `{"ok":true,"reviews":BotSelfReviewRecord[]}` |
| POST | `/api/projects/{projectId}/variants/lock` | see below | `{"ok":true,"decisionId":string,"ledgerPath":string,"planPath":string,"decision":DecisionRecord}` |

`choiceCards` and `cards` carry the same array. Either key works.

`ProjectMergePolicy`: `{ projectId, mode: "review_team" | "single_bot" | "pm" | "manual", autoMergeOnPass: boolean, requireCleanChecks: boolean, updatedBy: "setup" | "main_agent" | "operator", updatedAt: number }`.

`variants/lock` body:

```json
{
  "title": "Nav mix",
  "winningVariant": 2,
  "mixSelections": [{ "variantIndex": 1, "region": "hero", "note": "tighter kerning" }],
  "pins": [{ "variantIndex": 2, "x": 0.42, "y": 0.18, "note": "CTA" }],
  "summaryNote": "Merged variant 1 hero with variant 2 CTA"
}
```

All body fields optional. The resulting decision is appended to the ledger and `Plan.md`, and
`project:{projectId}:board` emits `decision.locked`.

Status codes for the group: `200`; `400 bad_request` / `invalid_project_id`; `404 project_not_found`;
`401`; `403`.

## 3.7 Files, diffs, artifacts, ranges, HEAD

### GET /api/projects/{projectId}/files

`?agentId=` selects an agent worktree instead of the project root.

```json
{ "files": [{ "relativePath": "src/App.tsx", "name": "App.tsx", "sizeBytes": 2104, "ext": ".tsx" }] }
```

Excluded paths: `.git`, `node_modules`, `dist`, `.next`, `worktrees`, `.bun`, `.ssh`, `.aws`, dotfiles
matching `.env`, `.env.*`, `secrets.env`, `config.json`, `.daemon-token`, `.npmrc`, `*.pem*`, `*.key*`,
`*.db`, `*.db-wal`, `*.db-shm`, `*.sqlite`, `id_rsa*`, `id_ed25519*`.

Status: `200`; `400 Bad Request` (plain text); `404 Not found` (plain text).

### GET /api/projects/{projectId}/file

`?path=<relative path>` required, `?agentId=` optional.

```json
{ "path": "src/App.tsx", "content": "...", "sizeBytes": 2104, "truncated": false }
```

Files above the size cap come back with `truncated: true`. Content is scrubbed.

Status: `200`; `403 Forbidden`; `404 Not found`; `413 Payload too large`; `415 Unsupported media type`
(binary). Plain text bodies for all four errors.

### GET /api/projects/{projectId}/diff

`?agentId=` optional. Returns `GitDiffResponse`:
`{ branch, filesChanged, insertions, deletions, files: GitDiffFileSummary[] }`. Status: `200`,
`400 Bad Request`, `404 Not found`.

### Artifact routes

Artifacts live under three top directories only: `plans/`, `artifacts/`, `handoffs/`, resolved against
the project root. The repo-read routes above resolve against the project repo instead (`repo/`, or an
agent worktree when you pass `agentId`), so a file you write as `plans/x.md` does not appear in
`/files` and cannot be read through `/file`.

| Method | Path | Query / Body | Result |
| --- | --- | --- | --- |
| GET | `/api/projects/{projectId}/artifact` | `?path=&version=`; `Range: bytes=` | Bytes, `200` or `206` |
| HEAD | `/api/projects/{projectId}/artifact` | `?path=&version=` | Same headers, no body |
| PUT | `/api/projects/{projectId}/artifact` | `?path=` and `{"content":string,"encoding":"utf8"\|"base64"}` | `{"ok":true,"relativePath":string,"sizeBytes":number,"updatedAt":number,"version":ArtifactVersionEntry}` |
| GET | `/api/projects/{projectId}/artifact/versions` | `?path=` | `{"ok":true,"relativePath":string,"versions":ArtifactVersionEntry[]}` |

`ArtifactVersionEntry`: `{ versionId, seq, relativePath, sha256, bytes, label, createdAt }`.

`GET` details:

- Text artifacts: `.md`, `.txt`, `.json`, `.svg`. `content-type` from extension.
- Media artifacts: `.png`, `.webp`, `.jpg`, `.jpeg`, `.pdf`, `.mp4`, `.webm`, `.mov`, `.glb`, `.gltf`.
- Response carries a sandbox CSP:
  `sandbox; default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'`.
  Render inside `<iframe sandbox>`.
- `accept-ranges: bytes`, `etag: W/"<bytes>-<mtime>"`, `x-content-type-options: nosniff`.
- Single-range requests only. `Range: bytes=0-1023` returns `206` with
  `content-range: bytes 0-1023/<total>` and a matching `content-length`. Multi-range and unknown units
  are ignored and served as `200`. An unsatisfiable range returns `416 Range Not Satisfiable` with
  `content-range: bytes */<total>`.
- `If-Range` is honored: a validator that does not match the current `etag` serves the whole file
  instead of a stale slice.
- `?version=<versionId>` pins a historical version. An unknown version is `404 Version not found`.
- `HEAD` returns the same headers and status for the same path, version and range, with no body.

`PUT` details: the target path comes from `?path=` or, failing that, from `path` in the body. Text
`utf8` is capped at 2 MiB, image `base64` at 8 MiB, and base64 padding and an optional `data:`
prefix are handled for you. Writes are atomic via temp file plus rename, and each write appends a new
version.

Status codes: `GET` `200`, `206`, `403`, `404`, `416`; `PUT` `200`, `400` (`missing_artifact_path`,
`missing_artifact_content`, `unsupported_artifact_extension`, `invalid_encoding_for_text_artifact`,
`invalid_encoding_for_image_artifact`), `403 forbidden`, `404`, `413 artifact_too_large`, `415`, `500`.

Path containment failures return `403 {"ok":false,"error":"forbidden"}` for the two internal causes
`path_traversal_blocked` and `artifact_scope_restricted`.

## 3.8 Browser surveillance and the variant proxy

| Method | Path | Query / Body | Success body |
| --- | --- | --- | --- |
| GET | `/api/browser/sessions` | none | `{"sessions":BrowserSessionRecord[]}` |
| POST | `/api/browser/sessions` | `{"projectId"?,"label"?,"url","fps"?}` | `{"ok":true,"session":BrowserSessionRecord}` |
| DELETE | `/api/browser/sessions/{sessionId}` | none | `{"ok":true,"deleted":boolean}` |
| POST | `/api/browser/sessions/{sessionId}/focus` | none | `{"ok":true,"session":BrowserSessionRecord}` |
| POST | `/api/browser/sessions/{sessionId}/probe` | none | `{"ok":true,"session":BrowserSessionRecord}` |
| POST | `/api/browser/sessions/{sessionId}/capture` | none | `{"ok":true,"frame":LatestFrame,"session":BrowserSessionRecord}` |
| GET | `/api/browser/sessions/{sessionId}/frame` | none | `{"ok":true,"frame":LatestFrame}` |
| GET | `/api/browser/runtime-status` | none | `{ detected runtime, browser-use availability }` |
| POST | `/api/browser/browser-use/inspect` | `{"url","timeoutMs"?}` | adapter inspect result |
| POST | `/api/browser/cdp-probe` | `{"url","timeoutMs"?}` | probe result |
| GET | `/api/browser/variants/slots` | none | `{"ok":true,"slots":VariantSlot[]}` |
| POST | `/api/browser/variants/slots` | `{"slot":1-4,"baseUrl"}` (`"url"` also accepted) | `{"ok":true,"slot":VariantSlot}` |
| DELETE | `/api/browser/variants/slots/{slot}` | none | `{"ok":true,"removed":boolean}` |
| GET | `/__bf-variant/{slot}/{artifactPath}` | session auth | `application/octet-stream` |
| HEAD | `/__bf-variant/{slot}/{artifactPath}` | session auth | headers only |

`BrowserSessionRecord`: `{ id, projectId, agentId, label, url, fps, status, focused, frameSeq,
lastFrameAt, lastFrameSvgDataUrl, latestFrame, consoleLogs, networkLogs, createdAt }`. Render
`lastFrameSvgDataUrl` in an `<img>` for a live grid tile.

`LatestFrame`: `{ captured, frameKind, reason, statusCode, checkedAt, contentType, byteLength,
pngBase64 }`. Render `data:image/png;base64,` plus `pngBase64`, or use `lastFrameSvgDataUrl` from the
session for a cheaper tile.

`VariantSlot`: `{ slot, url, baseUrl, projectId, variantId, updatedAt }`. Slots are numbered `1` to `4`.

### Variant proxy

`/__bf-variant/{slot}/{artifactPath}` forwards to the loopback base URL stored for that numeric slot.
It is a same-machine preview surface, not a general proxy.

- Requires session auth. Unauthenticated calls get `401`.
- `GET` and `HEAD` only. Anything else is `405 variant_proxy_method_not_allowed`.
- `redirect: "manual"`, so an upstream `3xx` is surfaced instead of followed.
- 8 second upstream timeout.
- Hop-by-hop and cookie headers are stripped in both directions.
- Responses carry `x-bf-variant-slot`.
- `400 variant_slot_out_of_range` for a non-numeric slot, `404 variant_slot_not_configured` for an
  empty slot, `502 variant_proxy_upstream_unreachable` when the target is down.

SSRF rules for slots and probes:

- Slot base URLs must be loopback. Userinfo, non-loopback hosts, CRLF and oversized URLs are rejected.
- `variant_base_url_must_be_loopback` is thrown on store and again on every resolve, so a stored slot
  cannot become an SSRF pivot later.
- `browser-use/inspect` and `cdp-probe` apply the same rule and return `400 browser_probe_url_invalid`.

Status codes: `200`; `400 bad_request` / `browser_probe_url_invalid` / `invalid_variant_slot_body` /
`invalid_variant_slot_json` / `variant_slot_out_of_range`; `401`; `403`; `404
surveillance_session_not_found` / `variant_slot_not_configured`; `405`; `502`.

## 3.9 Interactive terminal (PTY) and SSE

All PTY routes are project scoped.

| Method | Path | Query / Body | Success body |
| --- | --- | --- | --- |
| GET | `/api/projects/{projectId}/terminal/sessions` | none | `{"ok":true,"sessions":TerminalSessionRecord[]}` |
| POST | `/api/projects/{projectId}/terminal/sessions` | `{"cwdRel"?,"cols"?,"rows"?}` | `{"ok":true,"session":TerminalSessionRecord}` |
| DELETE | `/api/projects/{projectId}/terminal/sessions/{sessionId}` | none | `{"ok":true,"closed":boolean}` |
| GET | `/api/projects/{projectId}/terminal/sessions/{sessionId}/output` | `?afterSeq=` | `{"ok":true,"chunks":PtyChunk[],"session":TerminalSessionRecord}` |
| POST | `/api/projects/{projectId}/terminal/sessions/{sessionId}/write` | `{"data":string}` | `{"ok":true,"session":TerminalSessionRecord}` |
| POST | `/api/projects/{projectId}/terminal/sessions/{sessionId}/resize` | `{"cols","rows"}` | `{"ok":true,"session":TerminalSessionRecord}` |
| GET | `/api/projects/{projectId}/terminal/sessions/{sessionId}/stream` | `?afterSeq=` or `Last-Event-ID` header | `text/event-stream` |
| POST | `/api/projects/{projectId}/terminal/exec` | `{"command","cwdRel"?,"timeoutMs"?}` | `{ ok, exitCode, stdout, stderr, cwd, durationMs, timedOut }` |

`TerminalSessionRecord`: `{ id, projectId, cwd, shell, status: "running"|"exited"|"closed", pid, cols,
rows, seq, exitCode, createdAt, exitedAt }`.

`terminal/exec` constraints: `timeoutMs` is clamped to `500..30000` (default `15000`), output is capped
at 64 KiB, and the child process gets a sanitized environment with no session token and no secrets. A
timeout returns `ok: false` with `timedOut: true`.

### SSE stream

`content-type: text/event-stream`, `cache-control: no-cache, no-transform`.

```
data: {"kind":"snapshot","session":{...},"chunks":[{"seq":1,"stream":"stdout","data":"hi\r\n","ts":1765000000000}]}

id: 2
data: {"kind":"chunk","chunk":{"seq":2,"stream":"stdout","data":"$ ls\r\n","ts":1765000001000},"session":{...}}

: ping
```

- First frame is always `kind: snapshot`, with buffered chunks after the cursor and no `id:` line.
- Every later frame is `kind: chunk` and carries `id: <seq>`.
- `PtyChunk`: `{ seq, stream: "stdout" | "stderr", data, ts }`.
- A `: ping` comment every 20 seconds. Any byte keeps the connection alive; ignore comment lines.
- Resume after a broken connection by reconnecting to the same URL. `EventSource` sends
  `Last-Event-ID: <last id>` for you. A manual client can send that header or `?afterSeq=<last seq>`.
- `?afterSeq=` wins when both are present.

Status: `200`; `400`; `404` (`pty_session_not_found`, `project_not_found`); `401`; `403`.

Write errors: `400 pty_write_data_required`, `400 invalid_session_id`, `404 pty_session_not_found`.

### Project-agnostic terminal aliases

Catalogued mirrors that add `projectId` to the body. Not dispatched yet, see section 3.13. Use the
project-scoped forms above.

| Method | Path | Body adds |
| --- | --- | --- |
| GET | `/api/terminal/sessions` | none |
| POST | `/api/terminal/sessions` | `projectId` |
| DELETE | `/api/terminal/sessions/{sessionId}` | none |
| GET | `/api/terminal/sessions/{sessionId}/output` | `?afterSeq=` |
| POST | `/api/terminal/sessions/{sessionId}/write` | `{"data":string}` |
| POST | `/api/terminal/sessions/{sessionId}/resize` | `{"cols","rows"}` |
| GET | `/api/terminal/sessions/{sessionId}/stream` | `?afterSeq=` |
| POST | `/api/terminal/exec` | `{"projectId","command","cwdRel"?,"timeoutMs"?}` |

## 3.10 Desktop computer use (MCP-adjacent)

Consent gates every action. Without consent, snapshot and action fail closed.

| Method | Path | Query / Body | Success body |
| --- | --- | --- | --- |
| GET | `/api/desktop/status` | none | `DesktopStatusReport` |
| POST | `/api/desktop/consent` | `{"enabled":boolean,"reason"?}` | `{"ok":true,"consent":DesktopConsentState,"status":DesktopStatusReport}` |
| GET | `/api/desktop/snapshot` | `?targetApp=` | `{"ok":true,"snapshot":DesktopSnapshot}` |
| POST | `/api/desktop/action` | `{"action":"snapshot"\|"list_windows"\|"click"\|"type"\|"press","ref"?,"text"?,"key"?,"targetApp"?}` | `{"ok":true,"action":string,"executedAt":number,"output":string,"data"?}` |

`DesktopStatusReport`: `{ consent, platform, accessibilityBackend, agentDesktop: { installed, binaryPath,
installHint }, isolation: { vmRequired, mode, notes }, tauriShell: { scaffoldPresent, cratePath,
daemonBoundary }, auditLog: [{ id, at, action, ok, detail }] }`.

`DesktopSnapshot`: `{ capturedAt, mode, platform, fpsBudget, tree, actionableRefs: [{ ref, role, name }],
surveillanceFrameDataUrl, note }`. Walk `tree` (nodes with `id`, `role`, `name`, `ref`, `bounds`,
`focused`, `children`) and click through `actionableRefs[].ref`.

Consent gating: `POST /api/desktop/consent` toggles the flag and appends an audit record
(`consent.enable` / `consent.disable`). Snapshot and action then check it per call and fail with
`403 {"ok":false,"error":"desktop_computer_use_consent_required"}` while it is off, logging
`consent.blocked`. Revoking consent takes effect immediately, with no restart.

Status codes:

- Consent: `200`; `400 invalid_desktop_consent_body` / `invalid_desktop_consent_json` /
  `invalid_desktop_consent_enabled`.
- Snapshot: `200`; `403 desktop_computer_use_consent_required`; `400` for any other adapter failure.
- Action: `200`; `400 invalid_desktop_action_json`; `403 desktop_computer_use_consent_required`; `503
  agent_desktop_not_installed`.

A successful action returns the adapter result directly: `{ ok, action, executedAt, output, data? }`.

## 3.11 MCP tool bridge

### POST /api/mcp/{tool}

Invokes one daemon MCP tool. Authenticates with a per-agent scoped token from `engine.resolveMcpToken`
or the master session token.

```bash
curl -s -X POST http://127.0.0.1:4310/api/mcp/bf_task_list \
  -H "x-bf-token: $SCOPED_TOKEN" -H 'content-type: application/json' \
  -d '{"args":{}}'
```

Body: `{"projectId"?, "agentId"?, "args"?}`.

Scope rules:

- A scoped token pins `projectId` and `agentId`. Omit both and they are filled from the token.
- Sending a **different** `projectId` or `agentId` returns `403 mcp_scope_forbidden`.
- With the master session token both fields are **required** as strings. Sending neither, or only one,
  returns `400 invalid_mcp_identity`.

The 18 tools: `bf_task_list`, `bf_task_claim`, `bf_task_update`, `bf_handoff_write`,
`bf_memory_search`, `bf_fix_tasks_list`, `bf_fix_task_resolve`, `bf_debate_post`,
`bf_decision_conflict`, `bf_subagent_spawn`, `bf_subagent_status`, `bf_subagent_wait`,
`bf_subagent_message`, `bf_subagent_kill`, `bf_subagent_apply_patch`, `bf_codemode_eval`,
`bf_desktop_snapshot`, `bf_desktop_action`.

Status: `200` (tool result), `400 invalid_mcp_tool` / `invalid_mcp_body` / `invalid_mcp_json` /
`invalid_mcp_identity`, `401 unauthorized_mcp_token`, `403 mcp_scope_forbidden`.

An unknown tool name is not an HTTP error. It returns `200` with
`{"error":"unknown_mcp_tool:<name>"}`, so check the body for an `error` key as well as the status.

## 3.12 Static UI

### GET /{assetPath}

Serves the bundled web app. Unknown paths fall back to `index.html` for client-side routing. Paths are
contained inside the web `dist` root. Status: `200 text/html`, `400 Bad Request`, `403 Forbidden`.

## 3.13 Routes not dispatched yet

These are catalogued with full contracts and return `404` today. Nothing else in section 3 is affected.

| Method | Path | Note |
| --- | --- | --- |
| GET | `/api/terminal/sessions` | Project-agnostic alias. Use `/api/projects/{projectId}/terminal/sessions`. |
| POST | `/api/terminal/sessions` | Same, with `projectId` in the body. |
| DELETE | `/api/terminal/sessions/{sessionId}` | Same. |
| GET | `/api/terminal/sessions/{sessionId}/output` | Same. |
| POST | `/api/terminal/sessions/{sessionId}/write` | Same. |
| POST | `/api/terminal/sessions/{sessionId}/resize` | Same. |
| GET | `/api/terminal/sessions/{sessionId}/stream` | Same. |
| POST | `/api/terminal/exec` | Same, with `projectId` in the body. |

Confirm against `GET /api/endpoints` before relying on any route outside this reference.

---

# 4. WebSocket Real-Time Protocol

Endpoint: `ws://127.0.0.1:4310/ws`. Same origin gate as HTTP. Auth is evaluated before the upgrade.

## 4.1 Connecting

Three ways in, in order of preference:

```
ws://127.0.0.1:4310/ws?ticket=<ticket>     # browser, cross-origin: mint via POST /api/auth/ws-ticket
ws://127.0.0.1:4310/ws                     # cookie present (same-origin UI)
ws://127.0.0.1:4310/ws                     # Authorization / x-bf-token header (Node, Bun, non-browser)
```

Cross-origin flow, complete:

```ts
const { ticket } = await fetch("http://127.0.0.1:4310/api/auth/ws-ticket", {
  method: "POST",
  headers: { "x-bf-token": token },
}).then((r) => r.json());

const ws = new WebSocket(`ws://127.0.0.1:4310/ws?ticket=${encodeURIComponent(ticket)}`);
```

Rejections: `401 Unauthorized` in plain text with `www-authenticate: Bearer` (missing, bad, expired or
already used ticket; bad cookie; bad header), `403 Forbidden origin/host`, `400 WebSocket upgrade failed`.

## 4.2 Inbound frames (client to server)

```ts
type WsClientMessage =
  | { kind: "ping"; ts: number }
  | { kind: "subscribe"; topic: SubscriptionTopic; afterSeq?: number }
  | { kind: "unsubscribe"; topic: SubscriptionTopic }
  | { kind: "command"; payload: RpcCommand };
```

| Frame | Fields | Server reaction |
| --- | --- | --- |
| `ping` | `ts: number` | `pong` with the same `ts`. |
| `subscribe` | `topic`, optional `afterSeq` | One of three replies. See the table below. |
| `unsubscribe` | `topic` | Stops delivery. No reply. |
| `command` | `payload: RpcCommand` | `ack` with `commandId`, `ok`, optional `result` or `error`. |

`afterSeq` is the highest `seq` you already hold for that topic. Omit it, or pass `0`, for a clean
first subscribe.

Subscribe reply shapes, exactly as the daemon sends them:

| Case | Frames sent, in order |
| --- | --- |
| No `afterSeq`, or `afterSeq: 0` | `snapshot` with `seq` set to the topic's current seq |
| `afterSeq > 0`, events still retained | one `event` per missing event, then `ack {commandId:"subscribe:<topic>", ok:true, result:{topic, replayed, currentSeq}}` |
| `afterSeq > 0`, window evicted | `gap {fromSeq, toSeq}`, then `snapshot` carrying `seq: currentSeq` |
| `afterSeq > 0`, topic never had events | `snapshot` with `seq: 0` |
| `afterSeq` at or beyond the topic seq | `ack {commandId:"subscribe:<topic>", ok:true, result:{topic, replayed:0, currentSeq}}`, no snapshot |

Three consequences for client code:

- A resume that succeeds does **not** send a snapshot. Keep the state you already hold and apply the
  replayed events on top.
- `ack` with `commandId` prefixed `subscribe:` is a replay receipt, not a command result. Correlate
  command acks against ids you generated.
- A `gap` is always followed by a snapshot for the same topic, so you can replace local state and move
  on without a second request.

## 4.3 Outbound frames (server to client)

```ts
type WsServerMessage =
  | { kind: "pong"; ts: number }
  | { kind: "ack"; commandId: string; ok: boolean; result?: unknown; error?: string }
  | { kind: "snapshot"; topic: SubscriptionTopic; data: unknown; seq: number }
  | { kind: "event"; topic: SubscriptionTopic; eventType: string; data: unknown; seq: number }
  | { kind: "gap"; topic: SubscriptionTopic; fromSeq: number; toSeq: number };
```

| Frame | Meaning |
| --- | --- |
| `pong` | Heartbeat reply. Echoes `ts`. |
| `ack` | Command result. Correlate on `commandId`. `error` is scrubbed. |
| `snapshot` | Full topic state. `seq` is the topic seq at the moment the snapshot was built. Use it as `afterSeq` on the next connect. |
| `event` | Incremental update. `seq` is globally monotonic and strictly increasing. |
| `gap` | `fromSeq..toSeq` is unrecoverable. Discard local state for the topic and resubscribe without `afterSeq`. |

## 4.4 Topics

Topic strings are `scope:id:channel`. Ids cannot contain a colon. Pattern:
`^(?:global:(?:status|selfmod)|chat:meta|project:[^:]+:(?:board|previews|debates)|bot:[^:]+:timeline)$`.

| Topic | Snapshot data | Event types |
| --- | --- | --- |
| `global:status` | `{ status, projects, agents, goals?, providers }` | `status.updated`, `project.created`, `project.updated`, `agent.spawned`, `agent.status`, `config.updated`, `permission.requested`, `permission.resolved`, `memory.l1.updated` |
| `global:selfmod` | `{ proposals }` | `selfmod.updated` |
| `chat:meta` | `{ messages, cards?, choiceCards? }` | `chat.delta`, `chat.thought`, `chat.message`, `chat.artifact_card`, `choice_card.created`, `choice_card.updated` |
| `project:{projectId}:board` | `{ project, tasks, agents, goals, decisions, conflicts }` | `task.created`, `task.updated`, `board.updated`, `decision.locked`, `decision.superseded`, `agent.spawned`, `goal.reported`, `task.merge_failed` |
| `project:{projectId}:previews` | `{ artifacts, annotations }` | `annotation.created`, `annotation.updated`, `artifact.updated` |
| `project:{projectId}:debates` | `{ debates, messagesByDebate, verifications }` | `debate.updated`, `debate.message`, `verification.completed` |
| `bot:{agentId}:timeline` | `{ timeline }` | `timeline.delta`, `timeline.item`, `agent.status`, `permission.requested`, `permission.resolved` |

Subscribe only to what the visible view needs. `chat:meta` and `bot:*:timeline` carry high-frequency
deltas.

## 4.5 Heartbeat, reconnect and resync

```
1. Mint a ws-ticket, then open ws://127.0.0.1:4310/ws?ticket=<ticket>.
2. On open, subscribe to every tracked topic with no afterSeq (first connect).
3. Send {kind:"ping", ts:Date.now()} every 15 seconds.
4. If no pong arrives within 38 seconds, close the socket and treat it as a failure.
5. On close, reconnect with backoff min(10s, 500ms * 2^n), n starting at 1, capped at 20 attempts.
6. Mint a fresh ticket for every reconnect attempt. A used ticket always fails with 401.
7. On open, resubscribe to every tracked topic with afterSeq = highest seq you hold for it.
8. Apply replayed event frames in seq order. Ignore the subscribe ack except to confirm replay ended.
9. On {kind:"gap"}, replace the topic state with the snapshot that follows it and reset your cursor.
10. Command timeouts are 20 seconds; correlate acks on the commandId you generated.
```

Sequence numbers are global, not per topic, so a topic's events are a subsequence of all `seq` values.
Never assume contiguity across topics. Only compare within one topic.

---

# 5. Command Reference (50 types)

Two transports, identical payloads and semantics:

```
POST /api/command   {"commandId":"cmd_1","type":"...", ...}   -> {ok:true,result}
WS  {"kind":"command","payload":{"commandId":"cmd_1","type":"...", ...}} -> {kind:"ack",commandId,ok,result?,error?}
```

## 5.1 Idempotency contract

`commandId` is required on every command and is the idempotency key.

- The daemon stores a receipt per `commandId` in the same atomic write that applies projections.
- Replaying the same `commandId` returns the stored result and emits **no** events and **no** effects.
- The receipt check runs before any pre-commit I/O, so a retry after a network drop cannot double-spawn
  an agent, double-lock a decision, or double-enqueue an effect.
- A failed command stores no receipt, so a corrected retry must use a new `commandId`.
- Use a UUID or `cmd_<random>` per logical action. Reuse the same id only for the same action.
- Nothing expires. Reusing an id for a different payload returns the first result, not an error.

## 5.2 Emitted topics

`emits` names the WS topics an event-carrying run publishes to. A command that emits nothing is a read:
call it over HTTP. `memory.l1.get`, `decision.list` and `checkpoint.list` are reads.

## 5.3 chat (2)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `chat.send` | `commandId`, `text` | `projectId`, `reasoningEffort`, `autonomyLevel` | `chat:meta`, `global:status` |
| `steer.submit` | `commandId`, `projectId`, `message` | `reasoningEffort`, `autonomyLevel` | `chat:meta`, `global:status` |

`reasoningEffort`: `low` | `medium` | `high` | `max`. `autonomyLevel`: `spec` | `low` | `medium` | `high`.

## 5.4 project (4)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `project.create` | `commandId`, `name` | `slug`, `externalRepoPath`, `seedDemoArtifacts`, `verifyChecks` | `global:status`, `project:{projectId}:board` |
| `project.archive` | `commandId`, `projectId`, `status` | - | `global:status` |
| `routing.set_override` | `commandId`, `projectId`, `intent`, `target` | - | `global:status` |
| `project.set_merge_authority` | `commandId`, `projectId`, `mode` | `autoMergeOnPass`, `requireCleanChecks`, `updatedBy` | `global:status` |

`status`: `active` | `paused` | `archived`. `mode`: `pm_only` | `auto` | `manual`.

## 5.5 agent (8)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `bot.spawn` | `commandId`, `projectId`, `name` | `scope`, `provider`, `model`, `taskId`, `parentAgentId`, `autonomyLevel`, `reasoningEffort` | `global:status`, `project:{projectId}:board` |
| `bot.pause` | `commandId`, `agentId` | - | `global:status`, `bot:{agentId}:timeline` |
| `bot.stop` | `commandId`, `agentId` | `initiatedBy`, `requestedByAgentId`, `reason` | `global:status`, `bot:{agentId}:timeline` |
| `bot.resume` | `commandId`, `agentId` | - | `global:status`, `bot:{agentId}:timeline` |
| `bot.update_model` | `commandId`, `agentId`, `provider`, `model` | `initiatedBy`, `requestedByAgentId`, `reason` | `global:status`, `bot:{agentId}:timeline` |
| `bot.message` | `commandId`, `projectId`, `agentId`, `message` | `senderAgentId`, `senderRole` | `bot:{agentId}:timeline` |
| `bot.self_review.record` | `commandId`, `projectId`, `agentId`, `lesson` | `category`, `severity` | `bot:{agentId}:timeline` |
| `bot.self_review.prune` | `commandId`, `reviewId` | `prunedBy`, `reason` | `bot:{agentId}:timeline` |

`scope`: `global` | `project` | `peer` | `sidekick` | `verifier` (default `peer`).

## 5.6 approval (2)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `permission.respond` | `commandId`, `permissionId`, `decision` | - | `global:status`, `bot:{agentId}:timeline` |
| `approval.respond` | `commandId`, `approvalId`, `decision` | `note` | `global:status` |

## 5.7 task (5)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `task.create` | `commandId`, `projectId`, `title` | `specMd`, `priority`, `dependsOn` | `project:{projectId}:board` |
| `task.dispatch` | `commandId`, `projectId`, `taskId` | `agentId`, `autonomous` | `project:{projectId}:board`, `bot:{agentId}:timeline` |
| `task.verify` | `commandId`, `projectId`, `taskId` | `checks` | `project:{projectId}:board`, `project:{projectId}:debates` |
| `task.merge` | `commandId`, `projectId`, `taskId` | `strategy`, `commitMessage`, `overrideReason` | `project:{projectId}:board`, `global:status` |
| `task.pm_approve_merge` | `commandId`, `projectId`, `taskId` | `approvedBy`, `note` | `project:{projectId}:board`, `global:status` |

A merge blocked by policy surfaces as `task.merge_failed` on `project:{projectId}:board`.

## 5.8 annotation (2)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `annotation.create` | `commandId`, `projectId`, `anchor`, `comment` | `snapshotDataUrl`, `requestFixNow` | `project:{projectId}:previews` |
| `annotation.resolve` | `commandId`, `annotationId`, `status` | - | `project:{projectId}:previews` |

## 5.9 session (1)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `session.resolve_unknown` | `commandId`, `admissionId`, `expectedGeneration` | - | `global:status` |

## 5.10 debate (3)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `debate.open` | `commandId`, `projectId`, `topic`, `reason`, `participantAgentIds` | `taskId`, `maxRounds` | `project:{projectId}:debates` |
| `debate.post` | `commandId`, `debateId`, `agentId`, `position` | `evidence` | `project:{projectId}:debates` |
| `debate.resolve` | `commandId`, `debateId`, `decision` | `resolvedByAgentId` | `project:{projectId}:debates` |

## 5.11 selfmod (4)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `selfmod.propose` | `commandId`, `kind`, `targetId`, `title`, `rationale`, `content` | `authorAgentId`, `autoVerify` | `global:selfmod`, `global:status` |
| `selfmod.verify` | `commandId`, `proposalId` | - | `global:selfmod`, `global:status` |
| `selfmod.promote` | `commandId`, `proposalId` | - | `global:selfmod`, `global:status` |
| `selfmod.rollback` | `commandId`, `proposalId` | `reason` | `global:selfmod`, `global:status` |

## 5.12 config (1)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `config.update` | `commandId`, `patchJson` | - | `global:status` |

`patchJson` is a JSON-encoded string holding the merge object, not an inline object:

```json
{"commandId":"cmd_9","type":"config.update","patchJson":"{\"hub\":{\"port\":4310}}"}
```

## 5.13 memory (2)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `memory.l1.get` | `commandId`, `target` | `projectId` | none (read) |
| `memory.l1.update` | `commandId`, `target`, `content` | `projectId` | `global:status` |

`target`: `user` | `global` | `project`.

## 5.14 checkpoint (2)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `checkpoint.list` | `commandId`, `projectId` | `agentId` | none (read) |
| `checkpoint.rollback` | `commandId`, `projectId`, `checkpointId` | - | `global:status`, `project:{projectId}:board` |

## 5.15 inbox (1)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `inbox.dismiss` | `commandId`, `noticeId` | - | `global:status` |

## 5.16 decision (5)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `decision.lock` | `commandId`, `projectId`, `title`, `summary` | `category`, `tags`, `sourceKind`, `sourceMessageId`, `sourceWidgetId`, `sourceAnnotationId`, `artifactSnippet`, `userComments`, `createdBy` | `project:{projectId}:board` |
| `decision.supersede` | `commandId`, `projectId`, `decisionId`, `newSummary` | `newTitle`, `category`, `tags`, `artifactSnippet`, `userComments`, `createdBy` | `project:{projectId}:board` |
| `decision.list` | `commandId`, `projectId` | `includeSuperseded` | none (read) |
| `decision.conflict.open` | `commandId`, `projectId`, `decisionId`, `reason`, `proposedAlternative`, `tradeOffSummary` | `decisionTitle`, `agentId`, `taskId` | `project:{projectId}:board` |
| `decision.conflict.resolve` | `commandId`, `projectId`, `conflictId`, `resolution` | `note`, `adjustedSummary` | `project:{projectId}:board` |

## 5.17 choice_card (2)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `choice_card.create` | `commandId`, `title`, `prompt`, `options` | `projectId`, `agentId`, `category`, `multiSelect`, `sprintId`, `sprintStep`, `sprintStepIndex`, `sprintTotalSteps` | `chat:meta` |
| `choice_card.respond` | `commandId`, `cardId`, `selectedOptionIds` | `commentsByOption`, `customReply`, `frozenSnapshots` | `chat:meta` |

## 5.18 design (2)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `design_sprint.start` | `commandId` | `projectId`, `title` | `chat:meta` |
| `idea.brainstorm` | `commandId`, `prompt` | `projectId` | `chat:meta` |

## 5.19 system (1)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `system.profile.apply_recommended` | `commandId` | - | `global:status` |

## 5.20 team_template (3)

| Type | Required | Optional | Emits |
| --- | --- | --- | --- |
| `team_template.save` | `commandId`, `name` | `description`, `sourceProjectId`, `members` | `global:status` |
| `team_template.instantiate` | `commandId`, `templateId`, `projectId` | `namePrefix` | `global:status` |
| `team_template.delete` | `commandId`, `templateId` | - | `global:status` |

---

# 6. Error Codes and Security Boundaries

## 6.1 Error shapes

Three shapes exist. Handle all three.

```jsonc
// Structured, most routes
{"ok": false, "error": "project_not_found"}

// Structured without ok, MCP bridge
{"error": "unauthorized_mcp_token"}

// Plain text, transport-level failures
Forbidden origin/host
Not found
Bad Request
Payload too large
Unsupported media type
Range Not Satisfiable
Unauthorized
WebSocket upgrade failed
```

Parse defensively: read `error` from JSON when the body parses, otherwise use the status text. The
typed client does exactly this and throws `BotFactoryApiError` with `status`, `code`, `body`.

## 6.2 Enumerated codes

| Code | Status | Meaning |
| --- | --- | --- |
| `unauthorized` | 401 | Bad, missing or expired credential. Also the body of `POST /api/auth/session` on a wrong token. |
| `unauthorized_mcp_token` | 401 | `/api/mcp/{tool}` got neither a scoped token nor the master token. |
| `mcp_scope_forbidden` | 403 | A scoped MCP token was used with a different `projectId` or `agentId`. |
| `forbidden` | 403 | Artifact path contained outside its allowed root. |
| `project_not_found` | 404 | Unknown `projectId`. |
| `not_found` | 404 | No route matched. |
| `invalid_project_id` | 400 | Empty or undecodable `projectId`. |
| `bad_request` | 400 | Body or query failed validation. |
| `invalid_auth_body` / `invalid_auth_json` | 400 | `POST /api/auth/session` body must be a JSON object with a string `token`. |
| `invalid_secret_body` / `invalid_secret_json` / `invalid_secret_key` / `invalid_secret_value` | 400 | Secret write validation. Key pattern `^[A-Z][A-Z0-9_]{1,63}$`. |
| `invalid_mcp_body` / `invalid_mcp_json` / `invalid_mcp_identity` / `invalid_mcp_tool` | 400 | MCP bridge body, tool name or identity fields. |
| `browser_probe_url_invalid` | 400 | Browser probe URL rejected, including non-loopback targets. |
| `invalid_browser_use_body` / `invalid_browser_use_json` | 400 | browser-use inspect payload. |
| `invalid_cdp_probe_body` / `invalid_cdp_probe_json` | 400 | CDP probe payload. |
| `invalid_desktop_consent_body` / `invalid_desktop_consent_json` / `invalid_desktop_consent_enabled` | 400 | Consent payload. `enabled` must be boolean. |
| `invalid_desktop_action_json` | 400 | Desktop action body is not JSON. |
| `desktop_computer_use_consent_required` | 403 | Desktop call without consent. |
| `agent_desktop_not_installed` | 503 | The `agent-desktop` binary is missing. `installHint` is in `/api/desktop/status`. |
| `event_buffer_topic_required` | 400 | `/api/events/replay` without a valid `topic`. |
| `invalid_variant_slot_body` / `invalid_variant_slot_json` | 400 | Variant slot write payload. |
| `variant_slot_out_of_range` | 400 | Slot is not an integer in `1..4`. |
| `variant_slot_not_configured` | 404 | Variant proxy called for an empty slot. |
| `variant_proxy_method_not_allowed` | 405 | Variant proxy with a verb other than `GET` or `HEAD`. |
| `variant_proxy_upstream_unreachable` | 502 | Variant proxy target refused or timed out. |
| `surveillance_session_not_found` | 404 | Browser session id unknown. |
| `invalid_artifact_body` / `invalid_artifact_json` | 400 | Artifact write payload. |
| `invalid_base64_image` | 400 | Image artifact content is not valid base64. |
| `missing_artifact_path` / `missing_artifact_content` | 400 | Artifact write missing a field. |
| `unsupported_artifact_extension` | 415 | Extension outside the allowed artifact sets. |
| `invalid_encoding_for_text_artifact` / `invalid_encoding_for_image_artifact` | 400 | `encoding` does not match the extension class. |
| `artifact_too_large` | 413 | Above 2 MiB text or 8 MiB image. |
| `invalid_session_id` / `pty_session_not_found` / `pty_write_data_required` | 400 / 404 / 400 | PTY routes. |
| `path_traversal_blocked` | 403 (`forbidden`) | Internal reason for a rejected path. Parents must be the top directory, symlinked escapes are caught. |
| `artifact_scope_restricted` | 403 (`forbidden`) | Path outside `plans/`, `artifacts/`, `handoffs/`. |
| `variant_base_url_must_be_loopback` | 400 | Variant slot or probe target is not loopback, or carries userinfo, CRLF or an oversized URL. |

## 6.3 Response headers

| Header | Value | Purpose |
| --- | --- | --- |
| `www-authenticate` | `Bearer` | Present on `401` so generic HTTP clients retry with a credential. |
| `x-request-id` | Inbound value when it matches `^[A-Za-z0-9._:-]{4,64}$`, else a fresh `req_<hex>` | Correlation. Echo it in bug reports. |
| `access-control-allow-origin` | The exact loopback origin, echoed. Never `*`. | CORS for a custom UI on any local port. |
| `vary` | `Origin` | Keeps caches correct across local origins. |
| `content-range` | `bytes <start>-<end>/<total>` on `206`, `bytes */<total>` on `416` | Artifact ranges. |
| `content-security-policy` | `sandbox; default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'` | Artifact responses. Render in a sandboxed frame. |
| `cache-control` | `no-cache, no-transform` | SSE streams. |

## 6.4 Path containment

- Artifact paths are resolved by `resolveSafeProjectFile`, which rejects absolute paths, drive letters,
  `\\` prefixes, `//` prefixes, traversal, and anything resolving outside the project root.
- After containment, the first path segment must be one of `plans`, `artifacts`, `handoffs`, and there
  must be at least two segments.
- Symlinks and NTFS junctions are re-checked against the resolved top directory, not just the root.
- Repo file reads apply a separate depth filter: `.git`, `node_modules`, `dist`, `.next`, `worktrees`,
  `.bun`, `.ssh`, `.aws`, `.env`, `.env.*`, `secrets.env`, `config.json`, `.daemon-token`, `.npmrc`,
  `*.pem*`, `*.key*`, `*.db`, `*.db-wal`, `*.db-shm`, `*.sqlite`, `id_rsa*`, `id_ed25519*`.
- All text returned by repo, memory and artifact routes is passed through the secret scrubber.

## 6.5 SSRF boundaries

- Variant slot base URLs must be loopback. Validation runs on store and again on every resolve.
- `POST /api/browser/browser-use/inspect` and `POST /api/browser/cdp-probe` validate the target URL
  with the same loopback rule and reject `browser_probe_url_invalid` otherwise.
- `/__bf-variant/{slot}/{artifactPath}` requires session auth, accepts only `GET` and `HEAD`, refuses to
  follow upstream redirects, and proxies to a loopback origin only, never to an arbitrary host.

## 6.6 Consent gating

Desktop computer use is off until an operator turns it on:

1. `POST /api/desktop/consent {"enabled": true, "reason": "..."}` records consent plus an audit entry.
2. Every snapshot and action re-checks the flag. Off means `403 desktop_computer_use_consent_required`
   and a `consent.blocked` audit entry.
3. `{"enabled": false}` revokes immediately, with no restart.
4. `GET /api/desktop/status` exposes `consent` and the audit log so your UI can show the state and the
   history.

## 6.7 What a custom frontend must never assume

- Do not assume the daemon is on port 4310 at runtime. Read `port` from `GET /api/health`.
- Do not assume `Origin`-less requests are authenticated. The gate checks `Host` too.
- Do not send the session token in a URL, except the one `GET /?token=` bootstrap that immediately
  converts it to a cookie. Use the ticket flow for sockets.
- Do not assume `/api/auth/status` returns `401`. It always returns `200`.
- Do not assume error bodies are JSON. Transport failures are plain text.
- Do not reuse a `commandId` for a different action. You will receive the first result.
- Do not treat `seq` as per-topic contiguous. It is globally monotonic.
