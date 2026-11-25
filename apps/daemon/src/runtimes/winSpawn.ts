import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * Resolve npm-generated `.cmd` shims on Windows directly to their underlying
 * JS entrypoint so we never invoke `cmd.exe /c` with untrusted arguments
 * (mitigating BatBadBut / CVE-2024-24576 command injection and 8,191-char limits).
 */
function resolveWindowsCmdShimTarget(cmdPath: string): { argvPrefix: string[] } | null {
  try {
    const content = readFileSync(cmdPath, "utf8").slice(0, 4096);
    // Standard npm/pnpm/yarn Windows cmd shim pointing to a JS script:
    //   "%_prog%"  "%dp0%\node_modules\...\cli.js" %*
    const jsMatch = /"%(?:~?dp0)[\\/]([^"\r\n]+\.(?:[cm]?js|ts))"/i.exec(content);
    if (jsMatch?.[1]) {
      const scriptRel = jsMatch[1].replace(/\\/g, "/");
      if (!scriptRel.includes("..") && !scriptRel.includes("\0")) {
        const scriptAbs = resolve(dirname(cmdPath), scriptRel);
        if (existsSync(scriptAbs)) {
          const nodeBin = Bun.which("node") ?? process.execPath;
          return { argvPrefix: [nodeBin, scriptAbs] };
        }
      }
    }
    // Shim pointing directly to a sibling/nested .exe binary:
    const exeMatch = /"%(?:~?dp0)[\\/]([^"\r\n]+\.exe)"/i.exec(content);
    if (exeMatch?.[1]) {
      const exeRel = exeMatch[1].replace(/\\/g, "/");
      if (!exeRel.includes("..") && !exeRel.includes("\0")) {
        const exeAbs = resolve(dirname(cmdPath), exeRel);
        if (existsSync(exeAbs)) {
          return { argvPrefix: [exeAbs] };
        }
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
