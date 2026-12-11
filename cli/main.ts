// #130: headless CLI entrypoint, argument parser, and log sink.

import { parseArgs } from "@std/cli/parse-args";
import { promptSecret } from "@std/cli/prompt-secret";
import { setDebugEnabled } from "../core/log.ts";
import { subscribeLog } from "../plugin/plumbing/log.ts";
import { type CliCommand, type CliIo, type HoldsResolveMode, runCliCommand } from "./commands.ts";
import { defaultStateDir } from "./host.ts";

const EXIT_USAGE = 64;
const DEFAULT_SYNC_TIMEOUT_SEC = 120;

const USAGE = `Usage: geode <command> [options]

Commands:
  join            Join an existing vault (--server, --vault, [--device])
  unlock          Unlock the local state with passphrase or key cache
  leave           Revoke this twin and clear local state (keeps twin files)
  sync            Run one sync pass (or --watch for daemon mode)
  pause           Pause sync until resumed
  resume          Resume paused sync ([--passphrase-file] if completing rejoin)
  resync          Rebuild local sync state from server heads ([--passphrase-file])
  status          Show local sync status without taking daemon.lock
  activity        Show persisted sync activity log without taking daemon.lock
  logs            Export recent persisted logs without taking daemon.lock
  holds           List active mass-delete hold
  holds resolve   Resolve a hold (--restore-all | --delete-all | --delete <path>)

Global options:
  --state-dir <dir>  Override state dir (or GEODE_STATE_DIR)
  --twin <dir>       Override twin dir (or GEODE_TWIN_DIR, default .)
  --verbose          Enable debug logs
  -h, --help         Show this help
`;

const GLOBAL_FLAGS = ["state-dir", "twin", "verbose", "help"];
const STRING_FLAGS = [
  "state-dir",
  "twin",
  "server",
  "vault",
  "device",
  "admin-token-file",
  "passphrase-file",
  "timeout",
  "delete",
];
const BOOL_FLAGS = ["verbose", "watch", "restore-all", "delete-all", "help"];

const ALLOWED_FLAGS: Record<CliCommand["kind"], Set<string>> = {
  join: new Set([
    ...GLOBAL_FLAGS,
    "server",
    "vault",
    "device",
    "admin-token-file",
    "passphrase-file",
  ]),
  unlock: new Set([...GLOBAL_FLAGS, "passphrase-file"]),
  leave: new Set(GLOBAL_FLAGS),
  sync: new Set([...GLOBAL_FLAGS, "watch", "timeout", "passphrase-file"]),
  pause: new Set(GLOBAL_FLAGS),
  resume: new Set([...GLOBAL_FLAGS, "passphrase-file"]),
  resync: new Set([...GLOBAL_FLAGS, "passphrase-file"]),
  status: new Set(GLOBAL_FLAGS),
  activity: new Set(GLOBAL_FLAGS),
  logs: new Set(GLOBAL_FLAGS),
  holds: new Set(GLOBAL_FLAGS),
  "holds-resolve": new Set([
    ...GLOBAL_FLAGS,
    "passphrase-file",
    "restore-all",
    "delete-all",
    "delete",
  ]),
};

export type ParsedCliArgs =
  | { ok: true; help: true }
  | { ok: true; help: false; command: CliCommand }
  | { ok: false; message: string; exitCode: typeof EXIT_USAGE };

function usageError(message: string): ParsedCliArgs {
  return { ok: false, message, exitCode: EXIT_USAGE };
}

function resolveCommandKind(pos: string[]): { kind: CliCommand["kind"]; rest: string[] } | null {
  if (pos[0] === "holds" && pos[1] === "resolve") {
    return { kind: "holds-resolve", rest: pos.slice(2) };
  }
  if (pos[0] === "holds") return { kind: "holds", rest: pos.slice(1) };
  if (
    pos[0] === "join" || pos[0] === "unlock" || pos[0] === "leave" ||
    pos[0] === "sync" || pos[0] === "pause" || pos[0] === "resume" ||
    pos[0] === "resync" || pos[0] === "status" || pos[0] === "activity" ||
    pos[0] === "logs"
  ) {
    return { kind: pos[0], rest: pos.slice(1) };
  }
  return null;
}

function checkAllowedAndValues(
  kind: CliCommand["kind"],
  parsed: Record<string, unknown>,
): string | null {
  const allowed = ALLOWED_FLAGS[kind];
  for (const flag of STRING_FLAGS) {
    const raw = parsed[flag];
    if (raw === undefined) continue;
    const values = Array.isArray(raw) ? raw : [raw];
    if (Array.isArray(raw) && values.length === 0) continue;
    if (!allowed.has(flag)) return `unknown flag for ${kind}: --${flag}`;
    if (values.some((v) => typeof v !== "string" || v.trim() === "")) {
      return `missing value for --${flag}`;
    }
  }
  for (const flag of BOOL_FLAGS) {
    if (parsed[flag] === true && !allowed.has(flag)) return `unknown flag for ${kind}: --${flag}`;
  }
  return null;
}

function parseHoldsResolveMode(parsed: Record<string, unknown>): HoldsResolveMode | string {
  const restoreAll = parsed["restore-all"] === true;
  const deleteAll = parsed["delete-all"] === true;
  const delPaths = (parsed.delete as string[] | undefined) ?? [];
  const count = Number(restoreAll) + Number(deleteAll) + Number(delPaths.length > 0);
  if (count !== 1) {
    return "holds resolve requires exactly one of --restore-all, --delete-all, or --delete <path>";
  }
  if (restoreAll) return { kind: "restore-all" };
  if (deleteAll) return { kind: "delete-all" };
  return { kind: "delete", paths: delPaths };
}

function buildCommand(
  kind: CliCommand["kind"],
  parsed: Record<string, unknown>,
  base: { stateDir: string; twinDir: string; verbose: boolean },
): ParsedCliArgs {
  if (kind === "join") {
    const serverUrl = parsed.server as string | undefined;
    const vaultId = parsed.vault as string | undefined;
    if (!serverUrl || !vaultId) return usageError("join requires --server and --vault");
    return {
      ok: true,
      help: false,
      command: {
        kind: "join",
        ...base,
        serverUrl,
        vaultId,
        deviceName: parsed.device as string | undefined,
        adminTokenFile: parsed["admin-token-file"] as string | undefined,
        passphraseFile: parsed["passphrase-file"] as string | undefined,
      },
    };
  }
  if (kind === "sync") {
    const rawTimeout = parsed.timeout as string | undefined;
    const timeoutSec = rawTimeout === undefined ? DEFAULT_SYNC_TIMEOUT_SEC : Number(rawTimeout);
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      return usageError(`invalid --timeout: ${rawTimeout}`);
    }
    return {
      ok: true,
      help: false,
      command: {
        kind: "sync",
        ...base,
        watch: parsed.watch === true,
        timeoutSec,
        passphraseFile: parsed["passphrase-file"] as string | undefined,
      },
    };
  }
  if (kind === "holds-resolve") {
    const mode = parseHoldsResolveMode(parsed);
    if (typeof mode === "string") return usageError(mode);
    return {
      ok: true,
      help: false,
      command: {
        kind: "holds-resolve",
        ...base,
        passphraseFile: parsed["passphrase-file"] as string | undefined,
        mode,
      },
    };
  }
  if (kind === "unlock" || kind === "resume" || kind === "resync") {
    return {
      ok: true,
      help: false,
      command: {
        kind,
        ...base,
        passphraseFile: parsed["passphrase-file"] as string | undefined,
      },
    };
  }
  return { ok: true, help: false, command: { kind, ...base } };
}

export function parseCliArgs(
  argv: string[],
  env: { get(key: string): string | undefined } = Deno.env,
): ParsedCliArgs {
  let badFlagError: string | null = null;
  const parsed = parseArgs(argv, {
    string: STRING_FLAGS,
    boolean: BOOL_FLAGS,
    collect: ["delete"],
    alias: { h: "help" },
    unknown: (arg, key) => {
      if (key === undefined) return true;
      if (!badFlagError) {
        badFlagError = key === "passphrase" || key === "admin-token"
          ? `--${key} is not allowed on argv (use --${key}-file or a terminal prompt)`
          : `unknown option: ${arg}`;
      }
      return false;
    },
  });
  if (badFlagError) return usageError(badFlagError);

  const pos = parsed._.map(String);
  if (parsed.help === true) return { ok: true, help: true };
  if (pos.length === 0) return usageError(USAGE.trimEnd());

  const resolved = resolveCommandKind(pos);
  if (!resolved) return usageError(`unknown command: ${pos[0]}`);
  if (resolved.rest.length > 0) return usageError(`unexpected argument: ${resolved.rest[0]}`);

  const flagError = checkAllowedAndValues(resolved.kind, parsed);
  if (flagError) return usageError(flagError);

  const stateDir = (parsed["state-dir"] as string | undefined) ||
    env.get("GEODE_STATE_DIR") ||
    defaultStateDir();
  const twinDir = (parsed.twin as string | undefined) || env.get("GEODE_TWIN_DIR") || ".";
  return buildCommand(resolved.kind, parsed, {
    stateDir,
    twinDir,
    verbose: parsed.verbose === true,
  });
}

function makeStdIo(): CliIo {
  const enc = new TextEncoder();
  return {
    stdout: (text: string) => {
      Deno.stdout.writeSync(enc.encode(text));
    },
    stderr: (text: string) => {
      Deno.stderr.writeSync(enc.encode(text));
    },
    promptSecret: (label: string) => promptSecret(label, { mask: "" }),
    env: Deno.env,
  };
}

async function main(): Promise<void> {
  const io = makeStdIo();
  const parsed = parseCliArgs(Deno.args, io.env);
  if (!parsed.ok) {
    io.stderr(`${parsed.message}\n`);
    Deno.exitCode = parsed.exitCode;
    return;
  }
  if (parsed.help) {
    io.stdout(USAGE);
    Deno.exitCode = 0;
    return;
  }
  const cmd = parsed.command;
  if (cmd.verbose) setDebugEnabled(true);
  const logAll = cmd.kind === "sync" || cmd.verbose;
  const unsub = logAll
    ? subscribeLog((entry) => {
      if (entry.level === "debug" && !cmd.verbose) return;
      io.stderr(`${JSON.stringify(entry)}\n`);
    })
    : null;
  try {
    Deno.exitCode = await runCliCommand(cmd, io);
  } finally {
    unsub?.();
  }
  if (cmd.kind === "status" || cmd.kind === "activity") Deno.exit();
}

if (import.meta.main) {
  await main();
}
