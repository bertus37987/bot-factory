# Feature: In-App Mini-Browser, Versioned Artifacts, Variants & Interactive PTY Terminal

## User-Visible Contract
1. Saving an artifact via `PUT /api/projects/:id/artifact` creates an immutable version snapshot (`v1`, `v2`, ...) under `.botfactory/artifact-versions/`; `GET /api/projects/:id/artifact?path=...&version=v1` returns historical bytes, and `Range: bytes=start-end` returns HTTP `206 Partial Content`.
2. Inline artifact cards in Main Chat allow stepping through stored versions (`Prev`/`Next`) and opening in the In-App Mini-Browser with automatic viewer routing (`doc`, `image`, `pdf`, `video`, `model_3d`, `terminal`).
3. Interactive Terminal sessions (`POST /api/projects/:id/terminal/sessions`) preserve working directory state across commands, reject path escapes outside `repoPath`, stream output over SSE, and terminate cleanly on `DELETE` or daemon stop.

## Verification Checks
1. Run `bun test tests/p16_media_viewers_inline_artifacts.test.ts tests/p12_variants_surveillance_terminal.test.ts tests/v25_runtime_depth_gaps.test.ts`.
2. Drive `theme-and-browser` via `verify_harness.ts` and inspect `theme-and-browser-after.png`.
