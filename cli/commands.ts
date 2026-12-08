// #130: headless CLI command handlers reusing the plugin sync engine.

import { formatError, log, subscribeLog } from "../plugin/plumbing/log.ts";
import { isCacheValid, loadKeyCache, saveKeyCache } from "../plugin/plumbing/key-cache.ts";
import { isConfigured, type PluginSettings } from "../plugin/plumbing/settings-types.ts";
import { loadPersistedState } from "../plugin/plumbing/state-persistence.ts";
import { leaveVault, unlockVault } from "../plugin/plumbing/vault-lock.ts";
import { countConflictFiles } from "../plugin/sync/conflict-list.ts";
import { joinWithAdminFlow } from "../plugin/sync/flows.ts";
import { MASS_DELETE_NEEDS_RESUME } from "../plugin/sync/mass-delete-hold.ts";
import { rejoinResultText } from "../plugin/ui/setup-wizard-logic.ts";
import { HeadlessHost, type HeadlessHostEvents, loadSettings } from "./host.ts";
import { createWatcher } from "./watcher.ts";

const YEAR_HOURS_100 = 876_000;
const FAILURE_LOG_MSGS = new Set(["reconcile failed", "commit dropped after retry limit"]);

export type HoldsResolveMode =
  | { kind: "restore-all" }
  | { kind: "delete-all" }
  | { kind: "delete"; paths: string[] };

type BaseCmd = { stateDir: string; twinDir: string; verbose: boolean };
export type CliCommand =
  | (BaseCmd & {
    kind: "join";
    serverUrl: string;
    vaultId: string;
    deviceName?: string;
    adminTokenFile?: string;
    passphraseFile?: string;
  })
  | (BaseCmd & { kind: "unlock"; passphraseFile?: string })
  | (BaseCmd & { kind: "leave" })
  | (BaseCmd & { kind: "sync"; watch: boolean; timeoutSec: number; passphraseFile?: string })
  | (BaseCmd & { kind: "status" })
  | (BaseCmd & { kind: "holds" })
  | (BaseCmd & { kind: "holds-resolve"; passphraseFile?: string; mode: HoldsResolveMode });

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  promptSecret: (label: string) => string | null;
  env: { get(key: string): string | undefined };
}

const normDir = (dir: string) => dir.replace(/\/+$/, "") || "/";
const readSecretFile = async (p: string) => (await Deno.readTextFile(p)).replace(/\r?\n$/, "");

function createSettler(): { promise: Promise<number>; settle: (code: number) => void } {
  let done!: (code: number) => void;
  let settled = false;
  const promise = new Promise<number>((r) => {
    done = r;
  });
  return {
    promise,
    settle: (code: number) => {
      if (settled) return;
      settled = true;
      done(code);
    },
  };
}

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

function preStartStopReason(settings: PluginSettings, checkHold: boolean): string | null {
  if (!isConfigured(settings)) return "vault is not configured; run geode join first";
  if (checkHold && settings.massDeleteHold) return "mass-delete hold is active; run geode holds";
  if (settings.resyncStop !== "") return `sync stopped by resync: ${settings.resyncStop}`;
  if (settings.pauseAt > 0) return "sync is paused";
  return null;
}

async function unlockHeadless(
  host: HeadlessHost,
  passphraseFile: string | undefined,
  promptSecret: (label: string) => string | null,
): Promise<{ unlocked: boolean; usedCache: boolean; reason?: string }> {
  if (await host.unlock(passphraseFile)) return { unlocked: true, usedCache: !passphraseFile };
  if (passphraseFile) return { unlocked: false, usedCache: false, reason: "incorrect passphrase" };
  const secret = promptSecret("Passphrase: ");
  if (!secret) {
    return {
      unlocked: false,
      usedCache: false,
      reason: "vault is locked; pass --passphrase-file or run in a terminal",
    };
  }
  try {
    await unlockVault(host, secret);
  } catch (error) {
    if (error instanceof Error && error.message === "incorrect passphrase") {
      return { unlocked: false, usedCache: false, reason: error.message };
    }
    throw error;
  }
  return { unlocked: host.isUnlocked, usedCache: false };
}

async function withHost(
  cmd: BaseCmd,
  io: CliIo,
  fn: (host: HeadlessHost) => Promise<number>,
  events?: HeadlessHostEvents,
): Promise<number> {
  let host: HeadlessHost;
  try {
    host = new HeadlessHost(cmd.twinDir, cmd.stateDir, events);
  } catch (error) {
    io.stderr(`${formatError(error)}\n`);
    return 1;
  }
  try {
    return await fn(host);
  } finally {
    await host.shutdown();
  }
}

async function prepareSyncHost(
  host: HeadlessHost,
  passphraseFile: string | undefined,
  checkHold: boolean,
  io: CliIo,
): Promise<number | null> {
  const blocked = preStartStopReason(host.pluginSettings, checkHold);
  if (blocked) {
    io.stderr(`${blocked}\n`);
    return 78;
  }
  const unlock = await unlockHeadless(host, passphraseFile, io.promptSecret);
  if (!unlock.unlocked) {
    io.stderr(`${unlock.reason ?? "vault is locked"}\n`);
    return 78;
  }
  if (
    host.rekeyElsewhere ||
    (checkHold && host.pluginSettings.massDeleteHold) ||
    host.transport?.isBlocked()
  ) {
    return 78;
  }
  return null;
}

function runJoin(cmd: Extract<CliCommand, { kind: "join" }>, io: CliIo): Promise<number> {
  return withHost(cmd, io, async (host) => {
    try {
      if (isConfigured(host.pluginSettings) && host.pluginSettings.vaultId !== cmd.vaultId) {
        io.stderr(
          `already configured for vault ${host.pluginSettings.vaultId}; run geode leave first\n`,
        );
        return 1;
      }
      const adminToken = cmd.adminTokenFile
        ? await readSecretFile(cmd.adminTokenFile)
        : (io.env.get("GEODE_ADMIN_TOKEN") || io.promptSecret("Admin token: "));
      const passphrase = cmd.passphraseFile
        ? await readSecretFile(cmd.passphraseFile)
        : io.promptSecret("Passphrase: ");
      if (!adminToken || !passphrase) {
        io.stderr("missing admin token or passphrase\n");
        return 1;
      }
      const deviceName = cmd.deviceName ?? Deno.hostname();
      const { rejoin } = await joinWithAdminFlow(host, {
        serverUrl: cmd.serverUrl,
        adminToken,
        vaultId: cmd.vaultId,
        deviceName,
        passphrase,
      });
      host.pluginSettings.unlockTimeoutHours = YEAR_HOURS_100;
      await host.saveSettings();
      if (host.keys) saveKeyCache((j) => host.app.saveLocalStorage("key-cache", j), host.keys);
      io.stdout(`Joined vault ${cmd.vaultId} as ${deviceName}\n`);
      if (rejoin) io.stdout(`${rejoinResultText(rejoin.count, rejoin.folder)}\n`);
      return 0;
    } catch (error) {
      io.stderr(`join failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

function runUnlock(cmd: Extract<CliCommand, { kind: "unlock" }>, io: CliIo): Promise<number> {
  return withHost(cmd, io, async (host) => {
    try {
      if (!isConfigured(host.pluginSettings)) {
        io.stderr("vault is not configured; run geode join first\n");
        return 78;
      }
      const res = await unlockHeadless(host, cmd.passphraseFile, io.promptSecret);
      if (!res.unlocked) {
        io.stderr(`${res.reason ?? "unlock failed"}\n`);
        return 1;
      }
      io.stdout(res.usedCache ? "Already unlocked (cached keys valid)\n" : "Unlocked\n");
      return 0;
    } catch (error) {
      io.stderr(`unlock failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

function runLeave(cmd: Extract<CliCommand, { kind: "leave" }>, io: CliIo): Promise<number> {
  return withHost(cmd, io, async (host) => {
    try {
      if (!isConfigured(host.pluginSettings)) {
        io.stdout("not joined\n");
        return 0;
      }
      const vaultId = host.pluginSettings.vaultId;
      await leaveVault(host);
      io.stdout(`Left vault ${vaultId} (twin files kept)\n`);
      return 0;
    } catch (error) {
      io.stderr(`leave failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

function runSyncOnePass(cmd: Extract<CliCommand, { kind: "sync" }>, io: CliIo): Promise<number> {
  const { promise, settle } = createSettler();
  let cleanArmed = false;
  let hostRef: HeadlessHost | null = null;
  const unsub = subscribeLog((entry) => {
    if (FAILURE_LOG_MSGS.has(entry.msg)) {
      io.stderr(`sync failed: ${entry.msg}\n`);
      settle(1);
    }
  });
  const events: HeadlessHostEvents = {
    onStop: (reason) => {
      io.stderr(`sync stopped (${reason})\n`);
      settle(78);
    },
    onReconcilerStarted: () => {
      cleanArmed = true;
    },
    onClean: () => {
      if (!cleanArmed) return;
      if ((hostRef?.syncManager?.getDroppedCount() ?? 0) > 0) {
        io.stderr("sync failed: commit dropped\n");
        settle(1);
        return;
      }
      io.stdout(`Sync clean (seq ${hostRef?.state?.getSyncCursor() ?? 0})\n`);
      settle(0);
    },
  };
  return withHost(cmd, io, async (host) => {
    hostRef = host;
    const timer = setTimeout(() => {
      const dropped = host.syncManager?.getDroppedCount() ?? 0;
      io.stderr(`sync timed out after ${cmd.timeoutSec}s (dropped: ${dropped})\n`);
      settle(1);
    }, cmd.timeoutSec * 1000);
    try {
      const stopCode = await prepareSyncHost(host, cmd.passphraseFile, true, io);
      return stopCode ?? await promise;
    } catch (error) {
      io.stderr(`sync failed: ${formatError(error)}\n`);
      return 1;
    } finally {
      clearTimeout(timer);
      unsub();
    }
  }, events);
}

function runSyncWatch(cmd: Extract<CliCommand, { kind: "sync" }>, io: CliIo): Promise<number> {
  const { promise, settle } = createSettler();
  const events: HeadlessHostEvents = {
    onStop: (reason) => {
      io.stderr(`watch stopped (${reason})\n`);
      settle(78);
    },
  };
  return withHost(cmd, io, async (host) => {
    const onSig = () => settle(0);
    let watcher: ReturnType<typeof createWatcher> | null = null;
    Deno.addSignalListener("SIGINT", onSig);
    Deno.addSignalListener("SIGTERM", onSig);
    try {
      const stopCode = await prepareSyncHost(host, cmd.passphraseFile, true, io);
      if (stopCode !== null) return stopCode;
      watcher = createWatcher({
        twinDir: cmd.twinDir,
        scan: () => host.syncManager?.reconcileNow(),
        onError: (error) => {
          log.error("watch mode aborted", { error: formatError(error) });
          settle(1);
        },
      });
      return await promise;
    } catch (error) {
      io.stderr(`watch failed: ${formatError(error)}\n`);
      return 1;
    } finally {
      Deno.removeSignalListener("SIGINT", onSig);
      Deno.removeSignalListener("SIGTERM", onSig);
      await watcher?.stop();
    }
  }, events);
}

async function runStatus(cmd: Extract<CliCommand, { kind: "status" }>, io: CliIo): Promise<number> {
  try {
    const dir = normDir(cmd.stateDir);
    const settings = loadSettings(`${dir}/settings.json`);
    const configured = isConfigured(settings);
    const lines = [
      `state_dir: ${cmd.stateDir}`,
      `configured: ${configured}`,
      `daemon: ${isDaemonRunning(cmd.stateDir) ? "running" : "stopped"}`,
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
      `key_cache: ${readKeyCacheStatus(cmd.stateDir, settings.unlockTimeoutHours)}`,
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

function runHolds(cmd: Extract<CliCommand, { kind: "holds" }>, io: CliIo): number {
  try {
    const hold = loadSettings(`${normDir(cmd.stateDir)}/settings.json`).massDeleteHold;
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

function resolveDeletePaths(
  mode: HoldsResolveMode,
  heldPaths: string[],
  io: CliIo,
): string[] | null {
  if (mode.kind === "restore-all") return [];
  if (mode.kind === "delete-all") return heldPaths;
  const heldSet = new Set(heldPaths);
  for (const p of mode.paths) {
    if (!heldSet.has(p)) {
      io.stderr(`path is not in mass-delete hold: ${p}\n`);
      return null;
    }
  }
  return mode.paths;
}

function runHoldsResolve(
  cmd: Extract<CliCommand, { kind: "holds-resolve" }>,
  io: CliIo,
): Promise<number> {
  const { promise, settle } = createSettler();
  let cleanArmed = false;
  const events: HeadlessHostEvents = {
    onStop: () => settle(78),
    onClean: () => {
      if (cleanArmed) settle(0);
    },
  };
  return withHost(cmd, io, async (host) => {
    try {
      const stopCode = await prepareSyncHost(host, cmd.passphraseFile, false, io);
      if (stopCode !== null) return stopCode;
      const hold = host.syncManager?.getMassDeleteHold();
      if (!hold) {
        io.stdout("No mass-delete hold.\n");
        return 0;
      }
      const deletePaths = resolveDeletePaths(cmd.mode, hold.files.map((f) => f.path), io);
      if (deletePaths === null) return 64;
      cleanArmed = true;
      await host.syncManager!.resolveMassDeleteHold(deletePaths);
      const code = await promise;
      if (code !== 0) return code;
      const deleted = new Set(deletePaths).size;
      io.stdout(`Resolved hold: restored ${hold.files.length - deleted}, deleted ${deleted}\n`);
      return 0;
    } catch (error) {
      const msg = formatError(error);
      io.stderr(`holds resolve failed: ${msg}\n`);
      return msg.includes(MASS_DELETE_NEEDS_RESUME) ? 78 : 1;
    }
  }, events);
}

export function runCliCommand(cmd: CliCommand, io: CliIo): Promise<number> {
  switch (cmd.kind) {
    case "join":
      return runJoin(cmd, io);
    case "unlock":
      return runUnlock(cmd, io);
    case "leave":
      return runLeave(cmd, io);
    case "sync":
      return cmd.watch ? runSyncWatch(cmd, io) : runSyncOnePass(cmd, io);
    case "status":
      return runStatus(cmd, io);
    case "holds":
      return Promise.resolve(runHolds(cmd, io));
    case "holds-resolve":
      return runHoldsResolve(cmd, io);
  }
}
