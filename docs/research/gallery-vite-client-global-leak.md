# `vite/client` types leak `boolean` into `process.env` for the whole program

Status: **verified by measurement** on this repository.
Found while adding `apps/gallery` (the preview gallery) to the workspace.

## Symptom

Adding a single line to a new `.d.ts` file:

```ts
/// <reference types="vite/client" />
```

made `bun run typecheck` fail in **ten** places that were never touched, across
`apps/daemon` and `tests`:

```
apps/daemon/src/git/worktrees.ts(37,3): error TS2322:
  Type '{ GIT_TERMINAL_PROMPT: string; NODE_ENV?: string; TZ?: string;
          BASE_URL: string; MODE: string; DEV: boolean; PROD: boolean; SSR: boolean; }'
  is not assignable to type 'Record<string, string | undefined>'.
```

The offending code is ordinary:

```ts
function gitEnv(extra?: Record<string, string>): Record<string, string | undefined> {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extra };
}
```

## Cause, with the exact declarations

Three global declarations compose:

1. `vite/types/importMeta.d.ts:14-21` declares `interface ImportMetaEnv` **globally**
   with `BASE_URL: string`, `MODE: string`, `DEV: boolean`, `PROD: boolean`, `SSR: boolean`.
   It is a declaration-merging augmentation, not a module-local type.
2. `bun-types/overrides.d.ts:5` declares
   `interface ProcessEnv extends Bun.Env, ImportMetaEnv {}`.
   So `process.env`'s type **includes whatever `ImportMetaEnv` contains**.
3. Therefore referencing `vite/client` anywhere in the program adds `DEV: boolean` and
   `PROD: boolean` to `process.env` for *every* file, and every `{ ...process.env }` spread
   stops being assignable to `Record<string, string | undefined>`.

Nothing in the daemon changed. A type reference in a UI app retyped the backend.

## Measured

| State | `tsc --noEmit` errors |
|---|---|
| `main`, before the gallery existed | 0 |
| gallery added **without** the reference | 0 |
| gallery added **with** `/// <reference types="vite/client" />` | 10 |

Reproduce: add the reference to any `.d.ts` inside the tsconfig `include`, run
`bun x tsc --noEmit`, remove it, run again.

## Rule

Do not add a global `vite/client` reference to this repository. Declare the individual
module types a file actually needs:

```ts
declare module "*.css" {
  const stylesheet: string;
  export default stylesheet;
}
```

`apps/web/src/vite-env.d.ts` already follows this rule — it declares only `*.png` and
references nothing. `apps/gallery/src/gallery-env.d.ts` follows it too, with the warning
inlined so the next person does not re-add the reference "for CSS imports".

## What is still unknown (UNVERIFIED)

- Whether `vite/client` can be referenced *and* the daemon restored, for example by
  narrowing `ImportMetaEnv` back to `{}`. Not attempted: it would put a fragile global
  workaround in the type path of a security-sensitive daemon.
- Whether the behaviour differs on another TypeScript minor. Only TypeScript 5.8.3 and
  bun-types 1.2.15 were measured here.
