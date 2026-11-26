import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

function resolveShimPrefixRoot(cmdRealDir: string): string {
  const base = basename(cmdRealDir).toLowerCase();
  if (base === ".bin") {
    const parent = dirname(cmdRealDir);
    if (basename(parent).toLowerCase() === "node_modules") {
      return dirname(parent);
    }
    return parent;
  }
  if (base === "bin" || base === "shims" || base === "scripts") {
    return dirname(cmdRealDir);
  }
  return cmdRealDir;
}

function isRealpathWithinPrefix(prefixRootReal: string, targetReal: string): boolean {
  const normRoot = process.platform === "win32" ? prefixRootReal.toLowerCase() : prefixRootReal;
  const normTarget = process.platform === "win32" ? targetReal.toLowerCase() : targetReal;
  const rel = relative(normRoot, normTarget);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveContainedShimTarget(cmdPath: string, rawRelTarget: string): string | null {
  if (!rawRelTarget || rawRelTarget.includes("\0")) return null;
  const rel = rawRelTarget.replace(/\\/g, "/");
  if (rel.startsWith("//") || /^[A-Za-z]:/.test(rel) || isAbsolute(rel)) {
    return null;
  }

  const candidateAbs = resolve(dirname(cmdPath), rel);
  if (!existsSync(candidateAbs)) return null;

  try {
    const cmdRealPath = realpathSync(cmdPath);
    const targetRealPath = realpathSync(candidateAbs);
    const prefixRoot = resolveShimPrefixRoot(dirname(cmdRealPath));
    if (!isRealpathWithinPrefix(prefixRoot, targetRealPath)) {
      return null;
    }
    return targetRealPath;
  } catch {
    return null;
  }
}

function pickPreferredShimMatch(content: string, rx: RegExp): string | null {
  const lines = content.split(/\r?\n/);
  const matches: Array<{ rel: string; invokesArgs: boolean }> = [];
  for (const line of lines) {
    const m = rx.exec(line);
    if (!m?.[1]) continue;
    matches.push({ rel: m[1], invokesArgs: /%\*/.test(line) });
  }
  if (matches.length === 0) return null;
  const withArgs = matches.find((m) => m.invokesArgs);
  if (withArgs) return withArgs.rel;
  // npm.cmd defines NPM_PREFIX_JS before NPM_CLI_JS; skip helper prefix-probe script if a CLI target exists.
  const nonPrefixHelper = matches.find((m) => !/npm-prefix\.js$/i.test(m.rel));
  return (nonPrefixHelper ?? matches[matches.length - 1])?.rel ?? null;
}

/**
 * Resolve npm/pnpm/Bun/yarn `.cmd` shims on Windows directly to their underlying
 * entrypoint so we never invoke `cmd.exe /c` with untrusted arguments
 * (mitigating BatBadBut / CVE-2024-24576 command injection and 8,191-char limits).
 */
export function resolveWindowsCmdShimTarget(cmdPath: string): { argvPrefix: string[] } | null {
  try {
    const content = readFileSync(cmdPath, "utf8").slice(0, 4096);
    // Standard npm/pnpm/yarn/Bun Windows cmd shim pointing to a JS/TS script:
    //   "%_prog%"  "%dp0%\node_modules\...\cli.js" %*
    //   "%_prog%"  "%dp0%\..\lib\...\cli.js" %*
    const jsRel = pickPreferredShimMatch(content, /"%(?:~dp0|dp0%)[\\/]?([^"\r\n]+\.(?:[cm]?js|ts))"/i);
    if (jsRel) {
      const targetReal = resolveContainedShimTarget(cmdPath, jsRel);
      if (targetReal) {
        const siblingNode = resolve(dirname(cmdPath), "node.exe");
        const nodeBin = existsSync(siblingNode) ? siblingNode : (Bun.which("node") ?? process.execPath);
        return { argvPrefix: [nodeBin, targetReal] };
      }
    }

    // Shim pointing directly to a sibling/nested/prefix-contained .exe binary:
    const exeRel = pickPreferredShimMatch(content, /"%(?:~dp0|dp0%)[\\/]?([^"\r\n]+\.exe)"/i);
    if (exeRel) {
      const targetReal = resolveContainedShimTarget(cmdPath, exeRel);
      if (targetReal) {
        return { argvPrefix: [targetReal] };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Escape an argument for `cmd.exe /d /s /c` with `windowsVerbatimArguments: true`.
 * Rejects NUL bytes, flattens CR/LF (which cmd.exe would otherwise treat as command separators),
 * and caret-escapes cmd.exe metacharacters to block BatBadBut injection.
 */
function escapeCmdExeArg(arg: string): string {
  if (arg.includes("\0")) {
    throw new Error("unsafe_cmd_argument_nul");
  }
  const singleLine = arg.replace(/\r?\n/g, " ");
  const escaped = singleLine.replace(/"/g, '\\"').replace(/([()%!^"<>&|])/g, "^$1");
  return `"${escaped}"`;
}

export function buildSafeSpawnCommand(
  command: string,
  args: string[],
): { argv: string[]; usesCmdShell: boolean; windowsVerbatimArguments?: boolean } {
  if (args.some((a) => a.includes("\0"))) {
    throw new Error("unsafe_spawn_argument_nul");
  }

  // If spawning "bun" inside a Bun host, invoke the current executable directly without cmd.exe.
  if (command.toLowerCase() === "bun" && existsSync(process.execPath) && /bun(?:\.exe)?$/i.test(process.execPath)) {
    return { argv: [process.execPath, ...args], usesCmdShell: false };
  }

  if (process.platform === "win32") {
    const resolved = existsSync(command) ? command : Bun.which(command);
    if (resolved && /\.(cmd|bat)$/i.test(resolved)) {
      const shimTarget = resolveWindowsCmdShimTarget(resolved);
      if (shimTarget) {
        return {
          argv: [...shimTarget.argvPrefix, ...args],
          usesCmdShell: false,
        };
      }
      const cmdLine = `"${escapeCmdExeArg(resolved)}${args.length > 0 ? ` ${args.map(escapeCmdExeArg).join(" ")}` : ""}"`;
      return {
        argv: ["cmd.exe", "/d", "/s", "/c", cmdLine],
        usesCmdShell: true,
        windowsVerbatimArguments: true,
      };
    }
  }

  return { argv: [command, ...args], usesCmdShell: false };
}
