import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSafeRepoFile } from "../apps/daemon/src/git/worktrees";

setDefaultTimeout(30_000);

// NTFS resolves several spellings to one file, so a denylist that compares the raw basename is
// bypassable: "secrets.env::$DATA" is the default stream of secrets.env, and "CONFIG~1.JSO" is the
// 8.3 short name of config.json. Both were served verbatim by readSafeRepoFile before this guard.
// The sensitive-path check runs before the file-existence check, so these assertions hold on every
// platform even where the aliases cannot resolve.

const SECRET = "TOP_SECRET_CONTENT";
const MASTER = '{"token":"master"}';
const PRIVATE = "PRIVATE_KEY";

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bf-alias-denylist-"));
  writeFileSync(join(root, "secrets.env"), SECRET);
  writeFileSync(join(root, "config.json"), MASTER);
  writeFileSync(join(root, "id_rsa"), PRIVATE);
  writeFileSync(join(root, "README.md"), "harmless");
});

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

function outcomeFor(relPath: string): string {
  try {
    readSafeRepoFile(root, relPath);
  } catch (err) {
    return (err as Error).message;
  }
  return "READ_SUCCEEDED";
}

describe("safe repo reads refuse NTFS aliases of denylisted files", () => {
  const spellings = [
    "secrets.env",
    "config.json",
    "id_rsa",
    "secrets.env::$DATA",
    "ID_RSA::$DATA",
    "secrets.env:$DATA",
    "config.json:$DATA",
    "CONFIG~1.JSO",
    "config~1.jso",
    "ID_RSA~1",
  ];

  for (const relPath of spellings) {
    it(`refuses ${relPath}`, () => {
      expect(outcomeFor(relPath)).toBe("sensitive_path_blocked");
    });
  }

  it("still serves an ordinary file", () => {
    expect(readSafeRepoFile(root, "README.md").content).toBe("harmless");
  });

  it.skipIf(process.platform !== "win32")("closes a real on-disk alias end to end", () => {
    // Proves the alias names the blocked file's content to the OS, so the guard is the only thing
    // standing between a bot and the secret.
    expect(readFileSync(join(root, "secrets.env::$DATA"), "utf8")).toBe(SECRET);
    expect(readFileSync(join(root, "CONFIG~1.JSO"), "utf8")).toBe(MASTER);
    expect(outcomeFor("secrets.env::$DATA")).toBe("sensitive_path_blocked");
    expect(outcomeFor("CONFIG~1.JSO")).toBe("sensitive_path_blocked");
  });
});
