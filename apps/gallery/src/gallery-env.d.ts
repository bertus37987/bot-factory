/**
 * Type declarations for the gallery app. Deliberately local, deliberately narrow.
 *
 * DO NOT add `/// <reference types="vite/client" />` here.
 *
 * That reference augments the global `ImportMetaEnv` with `DEV: boolean` and
 * `PROD: boolean` (vite/types/importMeta.d.ts:14-21), and bun-types declares
 * `interface ProcessEnv extends Bun.Env, ImportMetaEnv {}` (bun-types/overrides.d.ts:5).
 * The result is that `process.env` inherits those boolean keys for the *entire*
 * TypeScript program, and every `{ ...process.env }` spread in the daemon stops being
 * assignable to `Record<string, string | undefined>`. Measured on this repo: 0 errors
 * without the reference, 10 errors across apps/daemon and tests with it. The gallery does
 * not use `import.meta.env`, so it needs nothing from that file.
 *
 * If a stylesheet or asset type is ever needed, declare that single module below.
 */

declare module "*.css" {
  const stylesheet: string;
  export default stylesheet;
}

declare module "virtual:gallery-manifest" {
  import type { PreviewEntry } from "./lib/manifest";
  export const entries: PreviewEntry[];
}
