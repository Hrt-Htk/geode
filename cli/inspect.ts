// #130: lock-free, read-only inspection commands (status and holds listing).

import { formatError } from "../plugin/plumbing/log.ts";
import { isCacheValid, loadKeyCache } from "../plugin/plumbing/key-cache.ts";
import { isConfigured } from "../plugin/plumbing/settings-types.ts";
import { loadPersistedState } from "../plugin/plumbing/state-persistence.ts";
import { countConflictFiles } from "../plugin/sync/conflict-list.ts";
import { loadSettings } from "./host.ts";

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
  const path = `${normDir(stateDir)}/key-cache.json`;
  const cached = loadKeyCache(() => {
    try {
      return Deno.readTextFileSync(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
  });
  return !cached ? "missing" : isCacheValid(cached, timeoutHours) ? "valid" : "expired";
}

export async function runStatus(stateDir: string, io: InspectIo): Promise<number> {
  try {
    const dir = normDir(stateDir);
    const settings = loadSettings(`${dir}/settings.json`);
    const configured = isConfigured(settings);
    const lines = [
      `state_dir: ${stateDir}`,
      `configured: ${configured}`,
      `daemon: ${isDaemonRunning(stateDir) ? "running" : "stopped"}`,
    ];
    if (!configured) {
      io.stdout(`${lines.join("\n")}\n`);
      return 0;
    }
    const persisted = await loadPersistedState((p) => Deno.readFile(p), {
      localFiles: `${dir}/local-files.json`,
      cursor: `${dir}/sync-cursor.json`,
    });
    const active = (persisted.persisted ?? []).filter((r) => !r.deleted);
    const hold = settings.massDeleteHold;
    lines.push(
      `server: ${settings.serverUrl}`,
      `vault: ${
        settings.vaultName ? `${settings.vaultName} (${settings.vaultId})` : settings.vaultId
      }`,
      `device: ${settings.deviceName || settings.deviceId}`,
      `key_cache: ${readKeyCacheStatus(stateDir, settings.unlockTimeoutHours)}`,
      `cursor_seq: ${persisted.persistedCursor ?? 0}`,
      `tracked_files: ${active.length}`,
      `last_backup: ${
        persisted.lastBackupAt > 0 ? new Date(persisted.lastBackupAt).toLocaleString() : "never"
      }`,
      `conflicts: ${countConflictFiles(active)}`,
    );
    if (settings.pauseAt > 0) lines.push(`paused: ${new Date(settings.pauseAt).toLocaleString()}`);
    if (settings.resyncStop !== "") lines.push(`resync_stop: ${settings.resyncStop}`);
    if (settings.rejoinIncomplete) lines.push("rejoin_incomplete: true");
    lines.push(
      `mass_delete_hold: ${
        hold ? `${hold.files.length} missing of ${hold.totalTracked} tracked` : "none"
      }`,
    );
    io.stdout(`${lines.join("\n")}\n`);
    return 0;
  } catch (error) {
    io.stderr(`status failed: ${formatError(error)}\n`);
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
