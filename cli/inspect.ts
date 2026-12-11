// #130/#146: lock-free, read-only inspection commands (status, activity, logs, holds).

import { formatError, parseLogJsonl, RECENT_LOG_FILE } from "../plugin/plumbing/log.ts";
import { isCacheValid, loadKeyCache } from "../plugin/plumbing/key-cache.ts";
import { deviceNameMap } from "../plugin/plumbing/provisioning-client.ts";
import { isConfigured, type PluginSettings } from "../plugin/plumbing/settings-types.ts";
import { loadPersistedState } from "../plugin/plumbing/state-persistence.ts";
import { getServerStorage } from "../plugin/plumbing/storage-client.ts";
import { fetchServerVersion } from "../plugin/plumbing/update-client.ts";
import { buildRows, parseActivity } from "../plugin/sync/activity-log.ts";
import { countConflictFiles } from "../plugin/sync/conflict-list.ts";
import { describeVersionHint } from "../plugin/sync/version-state.ts";
import { formatLogExport } from "../plugin/ui/log-format.ts";
import { describeStorage, type StorageState } from "../plugin/ui/storage-status.ts";
import pkg from "../package.json" with { type: "json" };
import {
  type LiveStatusSnapshot,
  loadSettings,
  readOptionalTextSync,
  STATUS_FILE,
} from "./host.ts";

export interface InspectIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const normDir = (dir: string) => dir.replace(/\/+$/, "") || "/";

function isDaemonRunning(stateDir: string): boolean {
  try {
    const file = Deno.openSync(`${normDir(stateDir)}/daemon.lock`, { read: true, write: true });
    try {
      return !file.tryLockSync(true);
    } finally {
      file.close();
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

function readKeyCacheStatus(
  stateDir: string,
  timeoutHours: number,
): "valid" | "expired" | "missing" {
  const cached = loadKeyCache(() => readOptionalTextSync(`${normDir(stateDir)}/key-cache.json`));
  return !cached ? "missing" : isCacheValid(cached, timeoutHours) ? "valid" : "expired";
}

function readLiveStatus(dir: string): LiveStatusSnapshot | null {
  const raw = readOptionalTextSync(`${dir}/${STATUS_FILE}`);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof data !== "object" || data === null || Array.isArray(data) ||
      typeof data.state !== "string" ||
      typeof data.pending !== "number" ||
      typeof data.dropped !== "number"
    ) {
      return null;
    }
    return { state: data.state, pending: data.pending, dropped: data.dropped };
  } catch {
    return null;
  }
}

function withBestEffortTimeout<T>(promise: Promise<T>, ms = 2_500): Promise<T> {
  let id: number | undefined;
  const timeout = new Promise<never>((_, reject) => {
    id = setTimeout(() => reject(new Error("request timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (id !== undefined) clearTimeout(id);
  });
}

async function fetchRemoteStatus(
  settings: PluginSettings,
): Promise<{ serverVersion: string; versionHint: string | null; storage: string }> {
  const [verRes, storageRes] = await Promise.allSettled([
    withBestEffortTimeout(fetchServerVersion(settings.serverUrl)),
    withBestEffortTimeout(
      getServerStorage(settings.serverUrl, settings.vaultId, settings.deviceToken),
    ),
  ]);
  const validVer = verRes.status === "fulfilled" && typeof verRes.value === "string" &&
    verRes.value !== "";
  const serverVersion = validVer ? verRes.value : "unavailable";
  const versionHint = validVer ? describeVersionHint(pkg.version, verRes.value) : null;
  const s = storageRes.status === "fulfilled" ? storageRes.value : null;
  const hasNumbers = s !== null && typeof s === "object" &&
    typeof s.total === "number" && typeof s.free === "number" && typeof s.used === "number";
  const storageState: StorageState = hasNumbers ? { kind: "data", ...s } : { kind: "unavailable" };
  return { serverVersion, versionHint, storage: describeStorage(storageState).text };
}

function configuredStatusLines(
  cmd: { stateDir: string; twinDir: string },
  settings: PluginSettings,
  persisted: Awaited<ReturnType<typeof loadPersistedState>>,
  live: LiveStatusSnapshot | null,
  remote: { serverVersion: string; versionHint: string | null; storage: string },
): string[] {
  const active = (persisted.persisted ?? []).filter((r) => !r.deleted);
  const hold = settings.massDeleteHold;
  const lines: string[] = [];
  if (live) {
    lines.push(`state: ${live.state}`, `pending: ${live.pending}`, `dropped: ${live.dropped}`);
  }
  lines.push(
    `server: ${settings.serverUrl}`,
    `server_version: ${remote.serverVersion}`,
    ...(remote.versionHint ? [`version_hint: ${remote.versionHint}`] : []),
    `vault: ${
      settings.vaultName ? `${settings.vaultName} (${settings.vaultId})` : settings.vaultId
    }`,
    `device: ${settings.deviceName || settings.deviceId}`,
    `key_cache: ${readKeyCacheStatus(cmd.stateDir, settings.unlockTimeoutHours)}`,
    `cursor_seq: ${persisted.persistedCursor ?? 0}`,
    `tracked_files: ${active.length}`,
    `last_backup: ${
      persisted.lastBackupAt > 0 ? new Date(persisted.lastBackupAt).toLocaleString() : "never"
    }`,
    `conflicts: ${countConflictFiles(active)}`,
    `storage: ${remote.storage}`,
  );
  if (settings.pauseAt > 0) lines.push(`paused: ${new Date(settings.pauseAt).toLocaleString()}`);
  if (settings.resyncStop !== "") lines.push(`resync_stop: ${settings.resyncStop}`);
  if (settings.rejoinIncomplete) lines.push("rejoin_incomplete: true");
  lines.push(
    `mass_delete_hold: ${
      hold ? `${hold.files.length} missing of ${hold.totalTracked} tracked` : "none"
    }`,
  );
  return lines;
}

export async function runStatus(
  cmd: { stateDir: string; twinDir: string },
  io: InspectIo,
): Promise<number> {
  try {
    const dir = normDir(cmd.stateDir);
    const settings = loadSettings(`${dir}/settings.json`);
    const configured = isConfigured(settings);
    const running = isDaemonRunning(cmd.stateDir);
    const lines = [
      `state_dir: ${cmd.stateDir}`,
      `configured: ${configured}`,
      `daemon: ${running ? "running" : "stopped"}`,
    ];
    if (!configured) {
      io.stdout(`${lines.join("\n")}\n`);
      return 0;
    }
    const [persisted, remote] = await Promise.all([
      loadPersistedState((p) => Deno.readFile(p), {
        localFiles: `${dir}/local-files.json`,
        cursor: `${dir}/sync-cursor.json`,
      }),
      fetchRemoteStatus(settings),
    ]);
    const live = running ? readLiveStatus(dir) : null;
    lines.push(...configuredStatusLines(cmd, settings, persisted, live, remote));
    io.stdout(`${lines.join("\n")}\n`);
    return 0;
  } catch (error) {
    io.stderr(`status failed: ${formatError(error)}\n`);
    return 1;
  }
}

export async function runActivity(stateDir: string, io: InspectIo): Promise<number> {
  try {
    const dir = normDir(stateDir);
    const settings = loadSettings(`${dir}/settings.json`);
    const entries = parseActivity(readOptionalTextSync(`${dir}/activity-log.json`));
    if (!entries || entries.length === 0) {
      io.stdout("No sync activity yet.\n");
      return 0;
    }
    let deviceNames: Map<string, string> | undefined;
    if (isConfigured(settings) && entries.some((e) => e.deviceId !== null)) {
      try {
        deviceNames = (await withBestEffortTimeout(
          deviceNameMap(settings.serverUrl, settings.vaultId, settings.deviceToken),
        )) ?? undefined;
      } catch {
        deviceNames = undefined;
      }
    }
    const groups = buildRows(entries, { filter: "all", query: "", now: Date.now(), deviceNames });
    const lines: string[] = [];
    for (const group of groups) {
      lines.push(group.label);
      for (const row of group.rows) {
        lines.push(`  ${row.time}  ${row.entry.path}  ${row.detail}`);
      }
    }
    io.stdout(`${lines.join("\n")}\n`);
    return 0;
  } catch (error) {
    io.stderr(`activity failed: ${formatError(error)}\n`);
    return 1;
  }
}

export function runLogs(stateDir: string, io: InspectIo): number {
  try {
    const path = `${normDir(stateDir)}/${RECENT_LOG_FILE}`;
    let raw: Uint8Array | null = null;
    try {
      raw = Deno.readFileSync(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const entries = parseLogJsonl(raw);
    if (entries.length === 0) {
      io.stdout("No logs.\n");
      return 0;
    }
    io.stdout(`${formatLogExport(entries)}\n`);
    return 0;
  } catch (error) {
    io.stderr(`logs failed: ${formatError(error)}\n`);
    return 1;
  }
}

export function runHolds(stateDir: string, io: InspectIo): number {
  try {
    const hold = loadSettings(`${normDir(stateDir)}/settings.json`).massDeleteHold;
    if (!hold) {
      io.stdout("No mass-delete hold.\n");
      return 0;
    }
    const header =
      `Mass-delete hold: ${hold.files.length} missing of ${hold.totalTracked} tracked ` +
      `(detected ${new Date(hold.detectedAt).toLocaleString()})`;
    io.stdout(`${[header, ...hold.files.map((f) => f.path)].join("\n")}\n`);
    return 0;
  } catch (error) {
    io.stderr(`holds failed: ${formatError(error)}\n`);
    return 1;
  }
}
