// #130: headless CLI entrypoint, argument parser, and log sink.

import { parseArgs } from "@std/cli/parse-args";
import { promptSecret } from "@std/cli/prompt-secret";
import { setDebugEnabled } from "../core/log.ts";
import { subscribeLog } from "../plugin/plumbing/log.ts";
import { type CliCommand, type CliIo, type HoldsResolveMode, runCliCommand } from "./commands.ts";
import { parseConfigCommand } from "./config-commands.ts";
import { parseConflictsResolve } from "./conflicts-commands.ts";
import { parseDevicesCommand } from "./device-commands.ts";
import { parseExportCommand } from "./export-commands.ts";
import { parseHistoryCommand } from "./history-commands.ts";
import { defaultStateDir } from "./host.ts";
import { parseTrashCommand, type TrashKind } from "./trash-parse.ts";
import { parseUpdateCommand } from "./update-commands.ts";
import { parseVaultCommand } from "./vault-commands.ts";

const EXIT_USAGE = 64;
const DEFAULT_SYNC_TIMEOUT_SEC = 120;

const USAGE = `Usage: geode <command> [options]

Commands:
  join            Join an existing vault (--server, --vault, [--device])
  create          Create a new vault (--server, --name, [--device], [--strength])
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
  conflicts       List open conflicts as TSV (lock-free)
  conflicts resolve  Resolve one conflict (<conflict-path> <keep-original|keep-conflict|keep-both|remove>)
  history         List a file's versions across renames as TSV
  show            Print a past version's exact bytes to stdout
  restore         Restore a past version as a new head version
  trash           List trashed files as TSV (lock-free)
  trash restore   Restore trashed files (<path>... or --all)
  trash purge     Purge trashed files (<path>..., --expired or --all)
  trash retention Print retention, or set days (takes daemon.lock to set)
  devices         List the vault's devices as TSV (lock-free)
  devices rename  Rename this device (takes daemon.lock)
  devices revoke  Revoke a device with the admin token
  config          Show managed sync scope and settings (lock-free)
  config get      Print one setting or list (lock-free)
  config set      Set a scalar setting (takes daemon.lock)
  config include  Include a folder, config category, or plugin in sync
  config exclude  Exclude a folder, config category, or plugin from sync
  export          Write a decrypted plaintext copy of the vault to <target>
  vaults          List the server's vaults as TSV (admin token, lock-free)
  vault rename    Rename this vault (takes daemon.lock)
  server          Change this vault's server address (takes daemon.lock)
  update          Show the server version and whether an update is available
  update run      Trigger a server update and wait for its result
  lock            Clear the key cache (takes daemon.lock)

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
  "name",
  "strength",
];
const BOOL_FLAGS = ["verbose", "watch", "restore-all", "delete-all", "all", "expired", "help"];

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
  export: new Set([...GLOBAL_FLAGS, "passphrase-file"]),
  conflicts: new Set(GLOBAL_FLAGS),
  "conflicts-resolve": new Set([...GLOBAL_FLAGS, "passphrase-file"]),
  history: new Set([...GLOBAL_FLAGS, "passphrase-file"]),
  show: new Set([...GLOBAL_FLAGS, "passphrase-file"]),
  restore: new Set([...GLOBAL_FLAGS, "passphrase-file"]),
  trash: new Set([...GLOBAL_FLAGS, "passphrase-file"]),
  "trash-restore": new Set([...GLOBAL_FLAGS, "passphrase-file", "all"]),
  "trash-purge": new Set([
    ...GLOBAL_FLAGS,
    "passphrase-file",
    "admin-token-file",
    "all",
    "expired",
  ]),
  "trash-retention": new Set(GLOBAL_FLAGS),
  devices: new Set(GLOBAL_FLAGS),
  "devices-rename": new Set(GLOBAL_FLAGS),
  "devices-revoke": new Set([...GLOBAL_FLAGS, "admin-token-file"]),
  create: new Set([
    ...GLOBAL_FLAGS,
    "server",
    "name",
    "device",
    "strength",
    "admin-token-file",
    "passphrase-file",
  ]),
  vaults: new Set([...GLOBAL_FLAGS, "server", "admin-token-file"]),
  "vault-rename": new Set(GLOBAL_FLAGS),
  server: new Set(GLOBAL_FLAGS),
  update: new Set(GLOBAL_FLAGS),
  "update-run": new Set([...GLOBAL_FLAGS, "admin-token-file"]),
  lock: new Set(GLOBAL_FLAGS),
  config: new Set(GLOBAL_FLAGS),
  "config-get": new Set(GLOBAL_FLAGS),
  "config-set": new Set(GLOBAL_FLAGS),
  "config-include": new Set([...GLOBAL_FLAGS, "passphrase-file"]),
  "config-exclude": new Set(GLOBAL_FLAGS),
};

/** Positional arguments per command: the rest of the argv before the flags. */
const POSITIONALS: Partial<Record<CliCommand["kind"], string[]>> = {
  export: ["<target>"],
  "conflicts-resolve": ["<conflict-path>", "<action>"],
  history: ["<path>"],
  show: ["<path>", "<seq>"],
  restore: ["<path>", "<seq>"],
  devices: [],
  "devices-rename": ["<name>"],
  "devices-revoke": ["<device-id>"],
  "vault-rename": ["<name>"],
  server: ["<url>"],
  "config-get": ["<key>"],
  "config-set": ["<key>", "<value>"],
  "config-include": ["<scope>", "<item>"],
  "config-exclude": ["<scope>", "<item>"],
};

/** Commands whose positionals are variadic or optional: the parser checks them. */
const VARIADIC_POSITIONALS = new Set<CliCommand["kind"]>([
  "trash",
  "trash-restore",
  "trash-purge",
  "trash-retention",
]);

function checkPositionals(kind: CliCommand["kind"], rest: string[]): string | null {
  const expected = POSITIONALS[kind];
  if (!expected) {
    return rest.length > 0 ? `unexpected argument: ${rest[0]}` : null;
  }
  if (rest.length < expected.length) {
    return `${kind} requires ${expected.join(" ")}`;
  }
  if (rest.length > expected.length) {
    return `unexpected argument: ${rest[expected.length]}`;
  }
  return null;
}

export type ParsedCliArgs =
  | { ok: true; help: true }
  | { ok: true; help: false; command: CliCommand }
  | { ok: false; message: string; exitCode: typeof EXIT_USAGE };

function usageError(message: string): ParsedCliArgs {
  return { ok: false, message, exitCode: EXIT_USAGE };
}

const SINGLE_WORD_COMMANDS = new Set<CliCommand["kind"]>([
  "join",
  "unlock",
  "leave",
  "sync",
  "pause",
  "resume",
  "resync",
  "status",
  "activity",
  "logs",
  "export",
  "history",
  "show",
  "restore",
  "create",
  "vaults",
  "server",
  "lock",
]);

const SUBCOMMANDS: Record<string, Set<string>> = {
  holds: new Set(["resolve"]),
  trash: new Set(["restore", "purge", "retention"]),
  devices: new Set(["rename", "revoke"]),
  config: new Set(["get", "set", "include", "exclude"]),
  conflicts: new Set(["resolve"]),
  update: new Set(["run"]),
};

function resolveCommandKind(pos: string[]): { kind: CliCommand["kind"]; rest: string[] } | null {
  const subs = SUBCOMMANDS[pos[0]];
  if (subs) {
    const sub = pos[1];
    return subs.has(sub)
      ? { kind: `${pos[0]}-${sub}` as CliCommand["kind"], rest: pos.slice(2) }
      : { kind: pos[0] as CliCommand["kind"], rest: pos.slice(1) };
  }
  if (pos[0] === "vault") {
    if (pos[1] === "rename") return { kind: "vault-rename", rest: pos.slice(2) };
    return null;
  }
  const kind = pos[0] as CliCommand["kind"];
  return SINGLE_WORD_COMMANDS.has(kind) ? { kind, rest: pos.slice(1) } : null;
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

type ArgsParser = (
  kind: CliCommand["kind"],
  rest: string[],
  parsed: Record<string, unknown>,
  base: { stateDir: string; twinDir: string; verbose: boolean },
) => CliCommand | string;

const PARSERS: Partial<Record<CliCommand["kind"], ArgsParser>> = {
  devices: parseDevicesCommand as ArgsParser,
  "devices-rename": parseDevicesCommand as ArgsParser,
  "devices-revoke": parseDevicesCommand as ArgsParser,
  config: parseConfigCommand as ArgsParser,
  "config-get": parseConfigCommand as ArgsParser,
  "config-set": parseConfigCommand as ArgsParser,
  "config-include": parseConfigCommand as ArgsParser,
  "config-exclude": parseConfigCommand as ArgsParser,
  export: parseExportCommand,
  "conflicts-resolve": (_kind, rest, parsed, base) => parseConflictsResolve(rest, parsed, base),
  history: parseHistoryCommand as ArgsParser,
  show: parseHistoryCommand as ArgsParser,
  restore: parseHistoryCommand as ArgsParser,
  create: parseVaultCommand as ArgsParser,
  vaults: parseVaultCommand as ArgsParser,
  "vault-rename": parseVaultCommand as ArgsParser,
  server: parseVaultCommand as ArgsParser,
  lock: parseVaultCommand as ArgsParser,
  update: parseUpdateCommand as ArgsParser,
  "update-run": parseUpdateCommand as ArgsParser,
};

type SimpleKind = "leave" | "pause" | "status" | "activity" | "logs" | "holds" | "conflicts";

function buildCommand(
  kind: CliCommand["kind"],
  rest: string[],
  parsed: Record<string, unknown>,
  base: { stateDir: string; twinDir: string; verbose: boolean },
): ParsedCliArgs {
  const parser = PARSERS[kind];
  if (parser) {
    const command = parser(kind, rest, parsed, base);
    return typeof command === "string" ? usageError(command) : { ok: true, help: false, command };
  }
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
  return { ok: true, help: false, command: { kind: kind as SimpleKind, ...base } };
}

export function parseCliArgs(
  argv: string[],
  env: { get(key: string): string | undefined } = Deno.env,
): ParsedCliArgs {
  let badFlagError: string | null = null;
  const parsed = parseArgs(argv, {
    // "_" keeps numeric-looking positionals ("007", "1e3") strings.
    string: [...STRING_FLAGS, "_"],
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
  if (!VARIADIC_POSITIONALS.has(resolved.kind)) {
    const positionalError = checkPositionals(resolved.kind, resolved.rest);
    if (positionalError) return usageError(positionalError);
  }

  const flagError = checkAllowedAndValues(resolved.kind, parsed);
  if (flagError) return usageError(flagError);

  const stateDir = (parsed["state-dir"] as string | undefined) ||
    env.get("GEODE_STATE_DIR") ||
    defaultStateDir();
  const twinDir = (parsed.twin as string | undefined) || env.get("GEODE_TWIN_DIR") || ".";
  const base = { stateDir, twinDir, verbose: parsed.verbose === true };
  if (VARIADIC_POSITIONALS.has(resolved.kind)) {
    const trashCmd = parseTrashCommand(resolved.kind as TrashKind, resolved.rest, parsed, base);
    return typeof trashCmd === "string"
      ? usageError(trashCmd)
      : { ok: true, help: false, command: trashCmd };
  }
  return buildCommand(resolved.kind, resolved.rest, parsed, base);
}

function makeStdIo(): CliIo {
  const enc = new TextEncoder();
  const writeAll = (stream: "stdout" | "stderr", bytes: Uint8Array) => {
    let at = 0;
    while (at < bytes.length) {
      at += stream === "stdout"
        ? Deno.stdout.writeSync(bytes.subarray(at))
        : Deno.stderr.writeSync(bytes.subarray(at));
    }
  };
  return {
    stdout: (text: string) => writeAll("stdout", enc.encode(text)),
    stderr: (text: string) => writeAll("stderr", enc.encode(text)),
    stdoutBytes: (bytes: Uint8Array) => writeAll("stdout", bytes),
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
  if (cmd.kind === "status" || cmd.kind === "activity" || cmd.kind === "conflicts") Deno.exit();
}

if (import.meta.main) {
  await main();
}
