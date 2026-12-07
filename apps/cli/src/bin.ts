#!/usr/bin/env bun
import { runAgentCli } from "./agent/cliRouter";
import { runInteractiveTui } from "./tui/app";
import type { CliGlobalOptions, ExitCode, ThemeId } from "./types";

const THEME_IDS: ThemeId[] = ["classic-blue", "catppuccin", "tokyo-night", "monochrome", "terminal"];

/** Global flags the interactive TUI understands. Everything else belongs to the agent CLI. */
const VALUE_FLAGS = new Set(["daemon", "daemon-url", "token", "theme"]);

interface ParsedArgv {
  positionals: string[];
  positionalIndexes: number[];
  flags: Set<string>;
  values: Map<string, string>;
}

function parseArgv(argv: string[]): ParsedArgv {
  const positionals: string[] = [];
  const positionalIndexes: number[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      positionalIndexes.push(index);
      continue;
    }
    const body = token.replace(/^--?/, "");
    const equals = body.indexOf("=");
    if (equals !== -1) {
      values.set(body.slice(0, equals), body.slice(equals + 1));
      continue;
    }
    if (VALUE_FLAGS.has(body)) {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        values.set(body, next);
        index += 1;
        continue;
      }
    }
    flags.add(body);
  }

  return { positionals, positionalIndexes, flags, values };
}

function toGlobalOptions(parsed: ParsedArgv): CliGlobalOptions {
  const theme = parsed.values.get("theme");
  const requestedTheme = THEME_IDS.find((candidate) => candidate === theme);
  const options: CliGlobalOptions = {
    json: parsed.flags.has("json"),
    ndjson: parsed.flags.has("ndjson"),
    quiet: parsed.flags.has("quiet") || parsed.flags.has("q"),
    noColor: parsed.flags.has("no-color") || Boolean(process.env.NO_COLOR),
    autoStart: !parsed.flags.has("no-auto-start"),
  };
  const daemonUrl = parsed.values.get("daemon-url") ?? parsed.values.get("daemon");
  if (daemonUrl) options.daemonUrl = daemonUrl;
  const token = parsed.values.get("token");
  if (token) options.token = token;
  if (requestedTheme) options.theme = requestedTheme;
  return options;
}

function wantsAgentCli(parsed: ParsedArgv): boolean {
  if (parsed.flags.has("json") || parsed.flags.has("ndjson")) return true;
  if (parsed.flags.has("help") || parsed.flags.has("version")) return true;
  const subcommand = parsed.positionals[0];
  return subcommand !== undefined && subcommand !== "tui";
}

async function main(): Promise<ExitCode> {
  const argv = process.argv.slice(2);
  const parsed = parseArgv(argv);

  if (wantsAgentCli(parsed)) return await runAgentCli(argv);

  const tuiIndex = parsed.positionals[0] === "tui" ? parsed.positionalIndexes[0] : undefined;
  const tuiArgv = tuiIndex === undefined ? argv : argv.filter((_, index) => index !== tuiIndex);
  return await runInteractiveTui(toGlobalOptions(parseArgv(tuiArgv)));
}

const code = await main();
process.exit(code);
