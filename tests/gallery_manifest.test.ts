import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  describePreview,
  isPreviewFile,
  PREVIEW_SUFFIXES,
  previewId,
  previewSuffix,
  readMetaHint,
  scanRoot,
  sortPreviews,
  toImportSpecifier,
} from "../apps/gallery/src/vite/discovery";
import { collectPreviews, renderManifestModule } from "../apps/gallery/src/vite/manifestPlugin";
import {
  buildTree,
  displayTitle,
  filterEntries,
  flattenTree,
  type PreviewEntry,
} from "../apps/gallery/src/lib/manifest";
import { frameUrl, parseFrameMessage, readFrameRoute } from "../apps/gallery/src/lib/protocol";
import { stepZoom, viewportById, VIEWPORTS } from "../apps/gallery/src/lib/viewports";
import {
  MAX_LIVE_FRAMES,
  pickAnchor,
  planLiveSet,
  sameIds,
} from "../apps/gallery/src/lib/lazyMount";

setDefaultTimeout(30_000);

const REPO_ROOT = resolve(import.meta.dir, "..");
const GALLERY_ROOT = resolve(REPO_ROOT, "apps/gallery");

function makeEntry(id: string, overrides: Partial<PreviewEntry> = {}): PreviewEntry {
  const segments = id.split("/");
  return {
    id,
    name: segments[segments.length - 1] ?? id,
    folder: segments.slice(0, -1),
    file: `${id}.preview.tsx`,
    titleHint: "",
    load: () => Promise.reject(new Error("not loaded in this test")),
    ...overrides,
  };
}

describe("preview discovery", () => {
  it("recognises the supported suffixes and nothing else", () => {
    expect(isPreviewFile("atoms/Button.preview.tsx")).toBe(true);
    expect(isPreviewFile("atoms/Button.preview.ts")).toBe(true);
    expect(isPreviewFile("atoms/Button.preview.jsx")).toBe(true);
    expect(isPreviewFile("atoms/Button.tsx")).toBe(false);
    expect(isPreviewFile("atoms/preview.tsx")).toBe(false);
    expect(isPreviewFile("atoms/Button.preview.txt")).toBe(false);
  });

  it("reports the longest matching suffix so the id is not truncated to '.ts'", () => {
    expect(previewSuffix("a/B.preview.tsx")).toBe(".preview.tsx");
    expect(previewSuffix("a/B.preview.jsx")).toBe(".preview.jsx");
    expect(previewSuffix("a/B.preview.ts")).toBe(".preview.ts");
  });

  it("keeps no suffix a suffix of another, so match order cannot change the result", () => {
    // This is why PREVIEW_SUFFIXES order is not load-bearing today. Adding an overlapping
    // suffix later (for example ".preview.tsx.bak") would make previewSuffix ambiguous and
    // must fail here rather than silently truncate ids in the wild.
    for (const suffix of PREVIEW_SUFFIXES) {
      for (const other of PREVIEW_SUFFIXES) {
        if (suffix === other) continue;
        expect(other.endsWith(suffix)).toBe(false);
      }
    }
  });

  it("derives a folder id from the path below the root", () => {
    expect(previewId("C:/repo/apps/gallery/previews", "C:/repo/apps/gallery/previews/forms/Input.preview.tsx")).toBe(
      "forms/Input",
    );
    expect(previewId("C:/repo/apps/gallery/previews", "C:/repo/apps/gallery/previews/Top.preview.tsx")).toBe("Top");
  });

  it("normalises Windows separators and trailing slashes on the root", () => {
    expect(previewId("C:\\repo\\gallery\\previews\\", "C:\\repo\\gallery\\previews\\a\\B.preview.tsx")).toBe("a/B");
  });

  it("refuses a file outside the root instead of guessing an id", () => {
    expect(previewId("C:/repo/previews", "C:/other/previews/a/B.preview.tsx")).toBe(null);
    expect(previewId("C:/repo/previews", "C:/repo/previews-sibling/B.preview.tsx")).toBe(null);
  });

  it("splits an id into folder and name", () => {
    const described = describePreview("C:/r/p", "C:/r/p/a/b/Thing.preview.tsx");
    expect(described).not.toBe(null);
    expect(described?.id).toBe("a/b/Thing");
    expect(described?.name).toBe("Thing");
    expect(described?.folder).toEqual(["a", "b"]);
    expect(described?.file).toBe("a/b/Thing.preview.tsx");
  });
});

describe("import specifiers", () => {
  it("uses a /-rooted URL inside the Vite root so Vite treats it as a project module", () => {
    expect(toImportSpecifier("C:/gallery/previews/a/B.preview.tsx", "C:/gallery")).toBe("/previews/a/B.preview.tsx");
  });

  it("uses the /@fs/ prefix outside the Vite root", () => {
    expect(toImportSpecifier("C:/elsewhere/B.preview.tsx", "C:/gallery")).toBe("/@fs/C:/elsewhere/B.preview.tsx");
  });

  it("normalises backslashes on both sides", () => {
    expect(toImportSpecifier("C:\\gallery\\previews\\a\\B.preview.tsx", "C:\\gallery\\")).toBe("/previews/a/B.preview.tsx");
  });
});

describe("filesystem scan", () => {
  let root = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "gallery-scan-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function write(relativePath: string, body = "export default () => null;\n"): void {
    const full = join(root, relativePath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body, "utf8");
  }

  it("finds nested previews and ignores non-preview files", () => {
    write("atoms/Button.preview.tsx");
    write("atoms/Button.tsx");
    write("patterns/forms/Input.preview.tsx");
    const found = scanRoot(root).map((file) => file.slice(root.replace(/\\/g, "/").length + 1));
    expect(found.sort()).toEqual(["atoms/Button.preview.tsx", "patterns/forms/Input.preview.tsx"]);
  });

  it("skips node_modules, dist and dot directories", () => {
    write("keep/One.preview.tsx");
    write("node_modules/pkg/Nope.preview.tsx");
    write("dist/Nope.preview.tsx");
    write(".cache/Nope.preview.tsx");
    const found = scanRoot(root);
    expect(found.length).toBe(1);
    expect(found[0]).toContain("keep");
  });

  it("returns an empty list for a missing root instead of throwing", () => {
    expect(scanRoot(join(root, "does-not-exist"))).toEqual([]);
  });

  it("collects root-relative records with literal import specifiers", () => {
    write("a/B.preview.tsx", 'export const meta = { title: "A B" };\nexport default () => null;\n');
    const records = collectPreviews([root], root);
    expect(records.length).toBe(1);
    expect(records[0].id).toBe("a/B");
    expect(records[0].specifier).toBe("/a/B.preview.tsx");
    expect(records[0].titleHint).toBe("A B");
  });

  it("de-duplicates a file reachable from two overlapping roots", () => {
    write("a/B.preview.tsx");
    const records = collectPreviews([root, join(root, "a")], root);
    expect(records.length).toBe(1);
  });
});

describe("meta hint extraction", () => {
  let root = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "gallery-hint-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function hintFor(body: string): string {
    const full = join(root, "X.preview.tsx");
    writeFileSync(full, body, "utf8");
    return readMetaHint(full).title;
  }

  it("reads a plain double-quoted title", () => {
    expect(hintFor('export const meta = { title: "Buttons" };\n')).toBe("Buttons");
  });

  it("reads a single-quoted title", () => {
    expect(hintFor("export const meta: PreviewMeta = { title: 'Round trip' };\n")).toBe("Round trip");
  });

  it("returns empty when there is no meta export", () => {
    expect(hintFor("export default function X() { return null; }\n")).toBe("");
  });

  it("returns empty when meta has no title", () => {
    expect(hintFor('export const meta = { kind: "page" };\n')).toBe("");
  });

  it("returns empty for a missing file instead of throwing", () => {
    expect(readMetaHint(join(root, "absent.preview.tsx")).title).toBe("");
  });

  it("ignores a title far below the meta block", () => {
    const body = [
      "export const meta = { kind: 'element' };",
      `// ${"padding ".repeat(200)}`,
      "const unrelated = { title: 'not this one' };",
      "",
    ].join("\n");
    expect(hintFor(body)).not.toBe("not this one");
  });
});

describe("generated manifest module", () => {
  it("emits a literal import per entry and no runtime scan", () => {
    const source = renderManifestModule([
      {
        id: "atoms/Buttons",
        name: "Buttons",
        folder: ["atoms"],
        file: "atoms/Buttons.preview.tsx",
        absolutePath: "C:/g/p/atoms/Buttons.preview.tsx",
        specifier: "/previews/atoms/Buttons.preview.tsx",
        titleHint: "Buttons",
      },
    ]);
    expect(source).toContain('load: () => import("/previews/atoms/Buttons.preview.tsx")');
    expect(source).toContain('id: "atoms/Buttons"');
    expect(source).toContain('folder: ["atoms"]');
    expect(source).not.toContain("/@fs/");
    expect(source.startsWith("// Generated by gallery:manifest")).toBe(true);
  });

  it("escapes a title that contains a double quote", () => {
    const source = renderManifestModule([
      {
        id: "a/B",
        name: "B",
        folder: ["a"],
        file: "a/B.preview.tsx",
        absolutePath: "C:/g/p/a/B.preview.tsx",
        specifier: "/a/B.preview.tsx",
        titleHint: 'The "big" one',
      },
    ]);
    expect(source).toContain('titleHint: "The \\"big\\" one"');
  });
});

describe("folder tree", () => {
  it("nests folders and sorts folders before previews", () => {
    const tree = buildTree([
      makeEntry("zebra"),
      makeEntry("atoms/Button"),
      makeEntry("atoms/forms/Input"),
      makeEntry("atoms/Avatar"),
    ]);
    expect(tree.map((node) => (node.kind === "folder" ? node.name : node.entry.name))).toEqual(["atoms", "zebra"]);
    const atoms = tree[0];
    if (atoms.kind !== "folder") throw new Error("expected a folder");
    expect(atoms.previewCount).toBe(3);
    expect(atoms.children.map((node) => (node.kind === "folder" ? node.name : node.entry.name))).toEqual([
      "forms",
      "Avatar",
      "Button",
    ]);
  });

  it("counts a nested preview in every ancestor folder", () => {
    const tree = buildTree([makeEntry("a/b/c/Deep")]);
    const a = tree[0];
    if (a.kind !== "folder") throw new Error("expected a folder");
    const b = a.children[0];
    if (b.kind !== "folder") throw new Error("expected a folder");
    const c = b.children[0];
    if (c.kind !== "folder") throw new Error("expected a folder");
    expect([a.previewCount, b.previewCount, c.previewCount]).toEqual([1, 1, 1]);
    expect(c.path).toBe("a/b/c");
  });

  it("flattens in the same order the tree renders", () => {
    const entries = [makeEntry("zebra"), makeEntry("atoms/Button"), makeEntry("atoms/Avatar")];
    expect(flattenTree(buildTree(entries)).map((entry) => entry.id)).toEqual([
      "atoms/Avatar",
      "atoms/Button",
      "zebra",
    ]);
  });

  it("handles an empty manifest", () => {
    expect(buildTree([])).toEqual([]);
    expect(flattenTree([])).toEqual([]);
  });
});

describe("search filter", () => {
  const entries = [
    makeEntry("atoms/Buttons", { titleHint: "Primary buttons", folder: ["atoms"] }),
    makeEntry("pages/Studio", { titleHint: "Studio screen", folder: ["pages"] }),
    makeEntry("atoms/forms/Input"),
  ];

  it("returns everything for an empty or whitespace query", () => {
    expect(filterEntries(entries, "").length).toBe(3);
    expect(filterEntries(entries, "   ").length).toBe(3);
  });

  it("is case-insensitive and matches the folder path", () => {
    expect(filterEntries(entries, "ATOMS").map((entry) => entry.id)).toEqual([
      "atoms/Buttons",
      "atoms/forms/Input",
    ]);
  });

  it("requires every word to match (AND, not OR)", () => {
    expect(filterEntries(entries, "atoms buttons").map((entry) => entry.id)).toEqual(["atoms/Buttons"]);
    expect(filterEntries(entries, "atoms studio")).toEqual([]);
  });

  it("matches the title hint", () => {
    expect(filterEntries(entries, "primary").map((entry) => entry.id)).toEqual(["atoms/Buttons"]);
  });
});

describe("display title precedence", () => {
  it("prefers the loaded meta title", () => {
    expect(displayTitle(makeEntry("a/B", { titleHint: "hint" }), { title: "Meta" })).toBe("Meta");
  });

  it("falls back to the static hint, then the file name", () => {
    expect(displayTitle(makeEntry("a/B", { titleHint: "hint" }))).toBe("hint");
    expect(displayTitle(makeEntry("a/B"))).toBe("B");
    expect(displayTitle(makeEntry("a/B", { titleHint: "  " }))).toBe("B");
  });
});

describe("frame protocol", () => {
  it("round-trips id and theme through the URL", () => {
    const url = frameUrl("atoms/forms/Input", "light", "http://127.0.0.1:5180/");
    const search = new URL(url).search;
    expect(readFrameRoute(search)).toEqual({ id: "atoms/forms/Input", theme: "light" });
  });

  it("defaults the theme when the value is not a known theme", () => {
    expect(readFrameRoute("?id=a/B&theme=neon").theme).toBe("dark");
    expect(readFrameRoute("?theme=light").id).toBe("");
  });

  it("accepts a well-formed ready and error message", () => {
    expect(parseFrameMessage({ type: "gallery:frame-ready", id: "a/B", kind: "page", title: "B" })).toEqual({
      type: "gallery:frame-ready",
      id: "a/B",
      kind: "page",
      title: "B",
    });
    expect(parseFrameMessage({ type: "gallery:frame-error", id: "a/B", message: "boom" })).toEqual({
      type: "gallery:frame-error",
      id: "a/B",
      message: "boom",
    });
  });

  it("drops hostile or malformed payloads instead of trusting them", () => {
    expect(parseFrameMessage(null)).toBe(null);
    expect(parseFrameMessage("gallery:frame-ready")).toBe(null);
    expect(parseFrameMessage({ type: "gallery:frame-ready" })).toBe(null);
    expect(parseFrameMessage({ type: "gallery:frame-ready", id: 42 })).toBe(null);
    expect(parseFrameMessage({ type: "gallery:other", id: "a/B" })).toBe(null);
  });

  it("falls back to element kind and an empty title rather than rejecting a valid id", () => {
    expect(parseFrameMessage({ type: "gallery:frame-ready", id: "a/B", kind: "nonsense" })).toEqual({
      type: "gallery:frame-ready",
      id: "a/B",
      kind: "element",
      title: "",
    });
  });
});

describe("grid live-frame planner", () => {
  const ids = ["a/1", "a/2", "b/1", "b/2", "c/1"];
  const near = new Set(ids);

  it("never exceeds the cap, even when every cell is near", () => {
    const live = planLiveSet({ ids, live: new Set(), near, anchor: 0, cap: 3 });
    expect(live.size).toBe(3);
    expect(MAX_LIVE_FRAMES).toBeGreaterThan(3);
  });

  it("admits from the anchor outwards, so the nearest cells win a contested slot", () => {
    // anchor is b/2. The second slot goes to b/1: same distance as c/1, earlier in display
    // order, and the tiebreak is documented in planLiveSet.
    const live = planLiveSet({ ids, live: new Set(), near, anchor: 3, cap: 2 });
    expect([...live]).toEqual(["b/1", "b/2"]);
  });

  it("keeps a mounted cell that is still near instead of reloading it", () => {
    const live = planLiveSet({ ids, live: new Set(["a/1"]), near, anchor: 0, cap: 3 });
    expect(live.has("a/1")).toBe(true);
  });

  it("drops a cell that scrolled out, so its frame is freed", () => {
    const live = planLiveSet({ ids, live: new Set(["c/1"]), near: new Set(["a/1"]), anchor: 0, cap: 3 });
    expect(live.has("c/1")).toBe(false);
    expect(live.has("a/1")).toBe(true);
  });

  it("returns ids in display order regardless of admission order", () => {
    const live = planLiveSet({ ids, live: new Set(), near, anchor: 4, cap: 3 });
    expect([...live]).toEqual(["b/1", "b/2", "c/1"]);
  });

  it("mounts nothing for a zero or non-finite cap instead of running away", () => {
    expect(planLiveSet({ ids, live: new Set(["a/1"]), near, anchor: 0, cap: 0 }).size).toBe(0);
    expect(planLiveSet({ ids, live: new Set(["a/1"]), near, anchor: 0, cap: Number.NaN }).size).toBe(0);
  });
});

describe("anchor and set comparison", () => {
  it("picks the most visible cell and falls back to the top", () => {
    const ratios = new Map([
      ["a", 0.1],
      ["b", 0.9],
      ["c", 0.4],
    ]);
    expect(pickAnchor(["a", "b", "c"], ratios)).toBe(1);
    expect(pickAnchor(["a", "b"], new Map())).toBe(0);
  });

  it("treats two equal sets as unchanged so no re-render is scheduled", () => {
    expect(sameIds(new Set(["a", "b"]), new Set(["b", "a"]))).toBe(true);
    expect(sameIds(new Set(["a"]), new Set(["a", "b"]))).toBe(false);
    expect(sameIds(new Set(["a"]), new Set(["b"]))).toBe(false);
  });
});

describe("viewports and zoom", () => {
  it("falls back to the first preset for an unknown id", () => {
    expect(viewportById("nope").id).toBe(VIEWPORTS[0].id);
    expect(viewportById(null).id).toBe(VIEWPORTS[0].id);
    expect(viewportById("mobile").width).toBe(390);
  });

  it("clamps zoom at both ends instead of running off the list", () => {
    expect(stepZoom(1, 1)).toBe(1.25);
    expect(stepZoom(1, -1)).toBe(0.75);
    expect(stepZoom(2, 1)).toBe(2);
    expect(stepZoom(0.5, -1)).toBe(0.5);
  });

  it("resets to 1 for an off-list zoom value", () => {
    expect(stepZoom(0.83, 1)).toBe(1);
  });
});

describe("gallery app on disk", () => {
  it("has both HTML entry points", () => {
    expect(Bun.file(resolve(GALLERY_ROOT, "index.html")).size).toBeGreaterThan(0);
    expect(Bun.file(resolve(GALLERY_ROOT, "frame.html")).size).toBeGreaterThan(0);
  });

  it("discovers the fixtures that ship with the app", () => {
    const records = collectPreviews(["previews"], GALLERY_ROOT);
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      expect(record.id.length).toBeGreaterThan(0);
      expect(record.specifier.startsWith("/previews/")).toBe(true);
      expect(record.file.endsWith(".preview.tsx")).toBe(true);
    }
  });

  it("sorts deterministically so the tree does not jump between reloads", () => {
    const records = collectPreviews(["previews"], GALLERY_ROOT);
    const ids = records.map((record) => record.id);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b, "en")));
    expect(sortPreviews(records).map((record) => record.id)).toEqual(ids);
  });
});
