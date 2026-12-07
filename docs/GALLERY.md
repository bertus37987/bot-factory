# Gallery

A Storybook-lite browser for small React elements and whole screens. Every preview is one
file, rendered in its own iframe, arranged in folders. `apps/gallery` owns the shell;
`apps/gallery/previews` owns the content.

## Run it

```bash
bun run dev:gallery          # http://127.0.0.1:5180
bun run build:gallery        # static build into apps/gallery/dist
```

From inside the app the same commands are `bun run dev` and `bun run build`. To serve the
build, `bun run preview` in `apps/gallery`.

## What counts as a preview

A preview is any file under a preview root whose name ends in `.preview.tsx`,
`.preview.jsx` or `.preview.ts`. Everything else in the folder is ignored, including
stylesheets and helper modules.

The id is the path relative to the root with the suffix removed, using forward slashes.
Folders above the file become the tree.

| File | Id |
|---|---|
| `previews/atoms/Buttons.preview.tsx` | `atoms/Buttons` |
| `previews/patterns/Dialog.preview.tsx` | `patterns/Dialog` |
| `previews/Empty.preview.tsx` | `Empty` |

Ids are used in the URL (`#/p/atoms/Buttons`), in the frame URL
(`/frame.html?id=atoms/Buttons&theme=dark`), and as the React key everywhere, so renaming
a file changes the id and breaks any link that pointed at it. Adding or deleting a preview
file makes the dev server regenerate the manifest and reload the page; editing one hot
updates it in place.

## The meta contract

Each preview exports `meta` and a default component. `meta` is optional to the loader
but every fixture in this repo provides it, because the tree, the toolbar and the docs all
read from it.

```tsx
import type { PreviewMeta } from "@gallery/lib/manifest";

export const meta: PreviewMeta = {
  title: "Card grid: bot shelf",
  kind: "element",
  description: "Three bot cards and a create tile in an auto-fit grid.",
  tags: ["cards", "grid"],
};

export default function CardGridPreview() {
  return <div>...</div>;
}
```

- `title` is what the tree and the header show. The manifest reads it statically with a
  regular expression so the tree has labels before anything loads; a title assembled at
  runtime (a template string, a constant) is reported as absent and the file name is used
  until the preview loads.
- `kind` is `"element"` or `"page"`. Missing means `"element"`.
- `description` and `tags` are documentation. Nothing renders them today.

## Element mode and page mode

`kind: "element"` centres the component on a padded canvas and lets the frame document
grow and scroll. Use it for a button, a field, a card, a table: anything with an intrinsic
size.

`kind: "page"` makes the frame's `#root` fill the frame and scroll internally (`height:
100%; overflow: auto` in `frame.css`). The preview owns the whole document, so a screen
with its own header, rail and scroll area behaves the way it will in the app. Use it for
whole screens.

Both modes only size the frame's document. A preview that needs `height: 100%` gets it in
page mode and, in element mode, gets whatever its content is.

## Themes, viewports, zoom

The shell controls the frame from outside:

- `?theme=dark|light` on first load, then a `postMessage` so switching the theme does not
  reload the preview and throw away its state.
- Zoom sets `--gallery-zoom` on the frame's `html`, so the preview is scaled rather than
  re-laid-out.
- Viewport presets (390, 834, 1280, 1512, or fluid) change the frame's width, which is how
  a narrow layout is checked without resizing the browser.

A preview reads nothing from the shell. It sees the CSS variables in `frame.css`:
`--f-bg`, `--f-ink`, `--f-ink-muted`, `--f-border`, `--f-danger`, `--f-mono`. Those flip
with the theme, which is what makes one fixture work in both.

## A second root

`GALLERY_ROOTS` takes a comma-separated list of folders, relative to `apps/gallery` or
absolute. The first entry is the convention, `previews`.

```bash
GALLERY_ROOTS="previews,../generated-previews" bun run dev:gallery
```

Every root is scanned the same way and the results land in one tree. Ids stay
root-relative, so `previews/atoms/Buttons.preview.tsx` and
`generated-previews/atoms/Buttons.preview.tsx` both want `atoms/Buttons`. Keep the file
names distinct across roots; a duplicate id is not detected. Roots outside the app but
inside the repo are served through Vite's `/@fs/` prefix, which is already allowed.

## Keyboard

| Key | Action |
|---|---|
| `j` / `ArrowDown` | next preview in tree order |
| `k` / `ArrowUp` | previous preview |
| `/` | focus the search box |
| `g` | toggle single and grid |
| `d` | toggle dark and light |
| `r` | reload the frame |
| `0` | reset zoom to 100% |
| `Escape` | blur the search box (it does not clear the query) |

Shortcuts are ignored while a text field has focus, so typing `g` in the search box
searches for "g".

## Writing a fixture

Three rules keep previews honest:

1. Import nothing from the shell. `apps/gallery/src/styles/gallery.css` does not load in
   the frame; a preview that depends on a shell class silently renders unstyled. Use
   `frame.css` variables or inline styles.
2. A stylesheet beside the fixture is fine and is the recommended way to get real
   `:hover`, `:active`, `:focus-visible` and `prefers-reduced-motion` behaviour, which a
   screenshot cannot show. `previews/atoms/atoms.css` and `previews/patterns/patterns.css`
   are examples; several fixtures share them rather than copying button paint around.
3. `frame.css` has no `box-sizing` reset. Anything that pairs `width: 100%` with padding or
   a border needs `box-sizing: border-box` of its own, or it will be wider than the column
   it sits in.

The fixtures in `apps/gallery/previews` are the reference set: atoms, cards, forms,
patterns, pages, edge cases, and one file that imports a real component from
`apps/web/src` to prove cross-app previewing works.

## Limits

Worth knowing before you trust what you see.

**The iframe isolates both ways.** A preview cannot reach the shell's DOM, stylesheet or
React tree, and the shell cannot reach into a preview. That is the point, and it also
means a preview cannot reuse a shell component directly. Same-origin iframes are not a
security boundary: a preview can `postMessage` to the shell. The shell validates every
inbound message before acting on it, and drops anything that does not match a known shape.

**A preview that imports app state drags that state in.** Import a component from
`apps/web` only if it does not pull in a store, a socket or a fetch on mount. If it does,
the frame will render something the app never would, or nothing at all.

**The error boundary only catches render-phase throws.** Event handlers, promise
rejections, `setTimeout` callbacks and errors inside effects after the first paint never
reach it. They surface in the frame's console, not in the shell's status chip. A
module-level throw is caught earlier, by the loader, and shows as "Import failed". An
unknown id shows "Unknown preview id". All three render the same failure surface, so a
blank frame always means something else, usually a stylesheet or a zero-height root.

**The grid caps live frames.** Sixteen iframes stay mounted; a cell outside the cap shows
"queued" and mounts when it scrolls near. The cap keeps a 100-preview sheet from running
100 React roots, and it means a cell can be visually empty until it reaches the viewport.

**Grid order is tree order, not your grid.** Search filters both views; a filter with no
matches shows an empty state in each.

**Titles are parsed, not imported.** See the `meta` section: a computed title shows as the
file name until the preview loads.

**No fixture is a test.** Nothing asserts that a preview still looks right. The shell
proves the plumbing; the fixtures prove the gallery can carry real UI. If a fixture breaks,
you find it by opening it.
