# Variants, surveillance and artifacts

The preview side of the daemon. Variant slots let one dev server stand in for up to four UI
variants through `/__bf-variant/<slot>/…`, and a Mix & Lock selection becomes a design decision
in the ledger. The surveillance grid tracks live browser tiles with their own probe/capture
lifecycle. Artifacts are the files under a project's `plans/`, `artifacts/` and `handoffs/`:
readable, writable, versioned, and strictly confined to the project root.

## Sub-features

- `variant-slots` — `GET /api/browser/variants/slots` lists slots 1–4 with `configured`,
  `baseUrl`, `updatedAt`.
- `variant-slot-set` — `POST` with `{ slot, baseUrl }` (loopback only) configures a slot.
- `variant-slot-proxy` — `GET /__bf-variant/<slot>/<subPath>` forwards to the configured base.
- `variant-slot-clear` — `DELETE /api/browser/variants/slots/<slot>` unconfigures it.
- `variant-lock` — `POST /api/projects/<id>/variants/lock` writes a `design` decision tagged
  `variant-picker` and mirrors it to `.botfactory/decisions.json`.
- `surveillance-lifecycle` — create, list, probe, capture, read frame, focus, delete a tile.
- `artifact-read` — `GET /api/projects/<id>/artifact?path=…` serves the seeded
  `plans/roadmap.md` as markdown.
- `artifact-write` — `PUT` the same route with `{ path, content }` and read the new body back.
- `artifact-versions` — `GET …/artifact/versions?path=…` lists the snapshots a write left.
- `artifact-guards` — a `..` path escape is `403`, an unsupported extension is `415`.

## How to get to it (user POV)

- The Studio's variant tiles resolve `/__bf-variant/1..4`; the cross-tab picker posts the Mix &
  Lock selection.
- The Mini-Browser surfaces a project's `plans/`, `artifacts/` and `handoffs/` as previews, and
  the Markdown editor saves through the artifact route.
- The surveillance grid opens tiles for loopback pages and shows the live frame or its probe
  status.
- `bf variants slots|set-slot|clear-slot`, `bf files list|read` reach the same state from a
  terminal.

## Driving it with verify_api_harness.ts

Preconditions:

- `doctor` passes for an instance this run launched.
- A project with seeded artifacts exists (`ensureProject` creates `verify-api-project` with
  `plans/roadmap.md`, `artifacts/ui-mockup.svg`, `artifacts/hero-monolith.glb`).

```bash
H=.vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts
bun $H launch --out docs/verification/api-cli-proof
bun $H doctor
bun $H drive variants-surveillance-and-artifacts
bun $H cleanup
```

- **Slots.** `GET /api/browser/variants/slots` → `ok: true`, four slots. `POST` with
  `{ slot: 1, baseUrl: "<daemon origin>" }` → `ok: true`, `slot.slot === 1`. Then
  `GET /__bf-variant/1/api/health` → the upstream's answer relayed (`200` or `401`; both prove
  forwarding). `DELETE /api/browser/variants/slots/1` → `removed: true`, and a fresh list shows
  `configured: false`.
- **Mix & Lock.** `POST /api/projects/<id>/variants/lock` with
  `{ title, winningVariant: 2, mixSelections: [...], pins: [{ variantIndex: 2, tool: "region", x, y, comment }], summaryNote }`.
  Expect `ok: true`, `decisionId`, `decision.category === "design"`, and that ID inside
  `ledgerPath`.
- **Create a tile.** `POST /api/browser/sessions` with
  `{ projectId, label: "Verification tile", url: "<daemon origin>/api/health", fps: 1 }`.
  Expect `session.id`.
- **List.** `GET /api/browser/sessions` → the tile is present.
- **Probe.** `POST /api/browser/sessions/<id>/probe` → `session.networkLogs` has at least one
  entry.
- **Capture.** `POST /api/browser/sessions/<id>/capture` → `frame` with `frameKind`,
  `captured`, `reason`, `statusCode: 200`. Without a browser runner this is
  `frameKind: "probe_only"`, `reason: "browser_capture_unavailable"` — assert that, not a PNG.
- **Frame.** `GET /api/browser/sessions/<id>/frame` → `200` with a `frame` key.
- **Focus.** `POST /api/browser/sessions/<id>/focus` → `200`.
- **Delete.** `DELETE /api/browser/sessions/<id>` → `deleted: true`; the listing no longer has
  it, and `GET …/frame` is `404 surveillance_session_not_found`.
- **Seeded read.** `GET /api/projects/<id>/artifact?path=plans/roadmap.md` → `200`,
  `content-type: text/markdown; charset=utf-8`, non-empty body.
- **Write and read back.** `PUT` the same route with
  `{ path: "plans/roadmap.md", content: "# Roadmap (verification edit)…" }` → `ok: true`; a
  fresh `GET` returns exactly that content.
- **Versions.** `GET …/artifact/versions?path=plans/roadmap.md` → at least one version entry
  after the write.
- **Guards.** `GET …?path=../../secrets.env` → `403`. `PUT …?path=artifacts/hostile.exe` →
  `415 unsupported_artifact_extension`.

## Gotchas

- Slots are `1..4`. `slot: 0` or `5` is rejected; the proxy returns
  `404 variant_slot_not_configured` for a slot that was never set.
- `POST /api/browser/variants/slots` accepts `baseUrl` **or** `url` (`apiClient` sends `url`),
  and the base URL must be loopback or it throws `variant_base_url_must_be_loopback`. The stored
  record echoes both `baseUrl` and `url`.
- The slot proxy only forwards `GET`/`HEAD`; anything else is `405
  variant_proxy_method_not_allowed`, and it drops the incoming credentials, so an authenticated
  upstream answers `401` through the proxy. That `401` is a successful forward.
- Surveillance `capture` is honest about capability: with no capture runner the frame is
  `probe_only` with an HTTP status, not a pixel capture. Never record that as a screenshot
  proof.
- A tile URL must be loopback. A non-loopback URL yields
  `frameKind: "probe_only"`, `reason: "surveillance_url_must_be_loopback"` — a refusal, not a
  capture.
- Deleting a tile is what makes `…/frame` a `404`. Reading the frame before deleting, and again
  after, is the pair that proves the delete.
- Artifact paths are confined to `plans/`, `artifacts/` and `handoffs/` under the project root,
  and symlink/junction escapes are rejected too. An unsupported extension is `415`; an oversized
  body is `413`.
- The write is what creates a version, so `versions` is only non-empty *after* a `PUT`. Reading
  versions before writing proves nothing about history.
- `plans/roadmap.md` is seeded content. Re-driving the feature overwrites it with the
  verification body — harmless in the isolated root, destructive against a real workspace, which
  is exactly why this skill never points at one.
