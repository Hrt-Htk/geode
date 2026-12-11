// #149: headless CLI conflict listing and resolution commands.

import { resolveConflictRow } from "../plugin/plumbing/conflict-actions.ts";
import { formatError } from "../plugin/plumbing/log.ts";
import { deviceNameMap } from "../plugin/plumbing/provisioning-client.ts";
import { openStateDB } from "../plugin/plumbing/state.ts";
import { loadPersistedState } from "../plugin/plumbing/state-persistence.ts";
import { withTimeout } from "../plugin/plumbing/timeout.ts";
import { type ActivityEntry, parseActivity } from "../plugin/sync/activity-log.ts";
import {
  buildConflictRows,
  type ConflictRow,
  countConflictFiles,
  enrichConflictRow,
} from "../plugin/sync/conflict-list.ts";
import type { ResolutionAction } from "../plugin/sync/conflict-resolve.ts";
import { HttpClient } from "../plugin/sync/http-client.ts";
import type { Transport } from "../plugin/sync/transport.ts";
import { keepActions, resolutionWords, versionSides } from "../plugin/ui/conflict-review-view.ts";
import { DiskVault } from "./disk-vault.ts";
import { readOptionalTextSync } from "./host.ts";
import { type BaseCmd, type CliIo, loadConfiguredSettings, normDir, sanitize } from "./runtime.ts";
import { withSyncedHost } from "./sync-commands.ts";
import { validateVaultPath } from "./trash-parse.ts";

const ENRICH_TIMEOUT_MS = 2_500;
const CHOICES = new Set<string>(["keep-original", "keep-conflict", "keep-both", "remove"]);

export type ConflictActionChoice = "keep-original" | "keep-conflict" | "keep-both" | "remove";

export type ConflictsCmd =
  | (BaseCmd & { kind: "conflicts" })
  | (BaseCmd & {
    kind: "conflicts-resolve";
    conflictPath: string;
    action: ConflictActionChoice;
    passphraseFile?: string;
  });

export function parseConflictsResolve(
  rest: string[],
  parsed: Record<string, unknown>,
  base: BaseCmd,
): Extract<ConflictsCmd, { kind: "conflicts-resolve" }> | string {
  const conflictPath = validateVaultPath(rest[0]);
  if (conflictPath === null) return `invalid path: ${rest[0]}`;
  if (!CHOICES.has(rest[1])) {
    return `invalid action: ${
      rest[1]
    } (expected keep-original, keep-conflict, keep-both, or remove)`;
  }
  return {
    kind: "conflicts-resolve",
    ...base,
    conflictPath,
    action: rest[1] as ConflictActionChoice,
    passphraseFile: parsed["passphrase-file"] as string | undefined,
  };
}

function conflictStatAdapter(vault: DiskVault) {
  return {
    ...vault.adapter,
    stat: async (path: string) => {
      const info = await vault.adapter.stat(path);
      if (!info) throw new Error(`missing: ${path}`);
      return info;
    },
  };
}

function toResolutionAction(choice: ConflictActionChoice, row: ConflictRow): ResolutionAction {
  if (choice === "keep-both") return "keep-both";
  if (choice === "remove") return "remove-conflict";
  return choice === "keep-original" ? keepActions(row).original : keepActions(row).conflict;
}

async function enrichRows(
  rows: ConflictRow[],
  settings: Exclude<ReturnType<typeof loadConfiguredSettings>, number>,
  dir: string,
  persisted: Awaited<ReturnType<typeof loadPersistedState>>,
): Promise<ConflictRow[]> {
  const state = openStateDB(
    persisted.persisted,
    persisted.persistedCursor,
    persisted.lastBackupAt,
  );
  const activity = new Map<string, ActivityEntry>(
    (parseActivity(readOptionalTextSync(`${dir}/activity-log.json`)) ?? []).map((e) => [
      e.path,
      e,
    ]),
  );
  const client = new HttpClient(settings.serverUrl, settings.vaultId, settings.deviceToken);
  const transport: Pick<Transport, "getVersionChain"> = {
    getVersionChain: (pathHash, upTo) =>
      withTimeout(client.getVersionChain(pathHash, upTo), ENRICH_TIMEOUT_MS, "version chain"),
  };
  let namesPromise: Promise<Map<string, string> | null> | null = null;
  const remoteNames = () => {
    namesPromise ??= withTimeout(
      deviceNameMap(settings.serverUrl, settings.vaultId, settings.deviceToken),
      ENRICH_TIMEOUT_MS,
      "device names",
    ).catch(() => null);
    return namesPromise;
  };
  return await Promise.all(
    rows.map((row) =>
      enrichConflictRow(row, {
        state,
        transport: transport as unknown as Transport,
        deviceName: settings.deviceName,
        deviceId: settings.deviceId,
        activity,
        remoteNames,
      })
    ),
  );
}

export async function runConflictsList(
  cmd: Extract<ConflictsCmd, { kind: "conflicts" }>,
  io: CliIo,
): Promise<number> {
  try {
    const settings = loadConfiguredSettings(cmd, io);
    if (typeof settings === "number") return settings;
    const dir = normDir(cmd.stateDir);
    const persisted = await loadPersistedState((p) => Deno.readFile(p), {
      localFiles: `${dir}/local-files.json`,
      cursor: `${dir}/sync-cursor.json`,
    });
    const active = (persisted.persisted ?? []).filter((r) => !r.deleted);
    if (countConflictFiles(active) === 0) return 0;

    const vault = new DiskVault(cmd.twinDir, dir);
    const adapter = conflictStatAdapter(vault);
    const rows = await buildConflictRows({
      files: () => active,
      stat: adapter.stat,
      read: adapter.readBinary,
      deviceName: settings.deviceName,
    });
    for (const row of rows) {
      if (!(await vault.adapter.exists(row.conflictPath))) {
        io.stderr(`conflict file missing under --twin ${cmd.twinDir}: ${row.conflictPath}\n`);
        return 1;
      }
    }

    const enriched = await enrichRows(rows, settings, dir, persisted);
    const lines = enriched.map((row) => {
      const { original, conflict } = versionSides(row);
      return [
        sanitize(row.conflictPath),
        sanitize(row.path),
        row.sameContent ? "identical" : "different",
        sanitize(original.device),
        original.time === null ? "-" : new Date(original.time).toISOString(),
        sanitize(conflict.device),
        conflict.time === null ? "-" : new Date(conflict.time).toISOString(),
      ].join("\t");
    });
    io.stdout(`${lines.join("\n")}\n`);
    return 0;
  } catch (error) {
    io.stderr(`conflicts failed: ${formatError(error)}\n`);
    return 1;
  }
}

export function runConflictsResolve(
  cmd: Extract<ConflictsCmd, { kind: "conflicts-resolve" }>,
  io: CliIo,
): Promise<number> {
  return withSyncedHost(cmd, io, async (host) => {
    const adapter = conflictStatAdapter(host.app.vault);
    const [row] = await buildConflictRows({
      files: () => [{ path: cmd.conflictPath }],
      stat: adapter.stat,
      read: adapter.readBinary,
      deviceName: host.pluginSettings.deviceName,
    });
    if (!row || !(await host.app.vault.adapter.exists(cmd.conflictPath))) {
      io.stderr(`not an open conflict: ${cmd.conflictPath}\n`);
      return 1;
    }
    const action = toResolutionAction(cmd.action, row);
    try {
      const keptPath = await resolveConflictRow(row, action, {
        vault: { adapter },
        state: host.state!,
        keys: host.keys!,
        transport: host.transport!,
        onConflict: (p, head) => host.syncManager?.handleConflict(p, head) ?? Promise.resolve(),
        onConflictFileDeleted: (p) => host.syncManager?.onConflictFileDeleted(p),
        deviceName: host.pluginSettings.deviceName,
        recordActivity: (input) => host.activity.record(input),
      });
      const words = resolutionWords(row, action);
      io.stdout(`Resolved ${row.conflictPath}: ${words}${keptPath ? ` (${keptPath})` : ""}\n`);
      return 0;
    } catch (error) {
      io.stderr(`conflicts resolve failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}
