// #130: headless CLI command drivers backed by HeadlessHost.

import { formatError, log, subscribeLog } from "../plugin/plumbing/log.ts";
import { saveKeyCache } from "../plugin/plumbing/key-cache.ts";
import { isConfigured, type PluginSettings } from "../plugin/plumbing/settings-types.ts";
import { leaveVault, unlockVault } from "../plugin/plumbing/vault-lock.ts";
import { joinWithAdminFlow } from "../plugin/sync/flows.ts";
import { MASS_DELETE_NEEDS_RESUME } from "../plugin/sync/mass-delete-hold.ts";
import { rejoinResultText } from "../plugin/ui/setup-wizard-logic.ts";
import { HeadlessHost, type HeadlessHostEvents } from "./host.ts";
import { type InspectIo, runHolds, runStatus } from "./inspect.ts";
import { createWatcher } from "./watcher.ts";

const YEAR_HOURS_100 = 876_000;
const DEFAULT_TIMEOUT_SEC = 120;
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

export interface CliIo extends InspectIo {
  promptSecret: (label: string) => string | null;
  env: { get(key: string): string | undefined };
  signal?: AbortSignal;
}

const readSecretFile = async (p: string) => (await Deno.readTextFile(p)).replace(/\r?\n$/, "");

function createSettler<T = number>(): {
  promise: Promise<T>;
  settle: (value: T) => void;
  isSettled: () => boolean;
} {
  let done!: (value: T) => void;
  let settled = false;
  const promise = new Promise<T>((r) => {
    done = r;
  });
  return {
    promise,
    isSettled: () => settled,
    settle: (value: T) => {
      if (settled) return;
      settled = true;
      done(value);
    },
  };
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
  if (await host.unlock()) return { unlocked: true, usedCache: true };
  if (passphraseFile) {
    return (await host.unlock(passphraseFile))
      ? { unlocked: true, usedCache: false }
      : { unlocked: false, usedCache: false, reason: "incorrect passphrase" };
  }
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

function subscribeFailureLogs(io: CliIo, onFail: () => void): () => void {
  return subscribeLog((entry) => {
    if (FAILURE_LOG_MSGS.has(entry.msg)) {
      io.stderr(`sync failed: ${entry.msg}\n`);
      onFail();
    }
  });
}

async function finishAfterReconcile(
  host: HeadlessHost,
  outcome: ReturnType<typeof createSettler<number>>,
  armClean: () => void,
  onSuccess: () => void,
  io: CliIo,
): Promise<number> {
  await Promise.race([host.syncManager!.reconcileNow(), outcome.promise]);
  if (outcome.isSettled()) return await outcome.promise;
  const dropped = host.syncManager?.getDroppedCount() ?? 0;
  if (dropped > 0) {
    io.stderr(`sync failed: ${dropped} dropped\n`);
    return 1;
  }
  if ((host.syncManager?.getPendingOps().length ?? 0) === 0 && host.transport?.isLive()) {
    onSuccess();
    return 0;
  }
  armClean();
  return await outcome.promise;
}

function runSyncOnePass(cmd: Extract<CliCommand, { kind: "sync" }>, io: CliIo): Promise<number> {
  const outcome = createSettler<number>();
  const started = createSettler<void>();
  let cleanArmed = false;
  let hostRef: HeadlessHost | null = null;
  const printClean = () => io.stdout(`Sync clean (seq ${hostRef?.state?.getSyncCursor() ?? 0})\n`);
  const unsub = subscribeFailureLogs(io, () => outcome.settle(1));
  const events: HeadlessHostEvents = {
    onStop: (reason) => {
      io.stderr(`sync stopped (${reason})\n`);
      outcome.settle(78);
    },
    onReconcilerStarted: () => started.settle(),
    onClean: () => {
      if (!cleanArmed) return;
      printClean();
      outcome.settle(0);
    },
  };
  return withHost(cmd, io, async (host) => {
    hostRef = host;
    const timer = setTimeout(() => {
      const dropped = host.syncManager?.getDroppedCount() ?? 0;
      io.stderr(`sync timed out after ${cmd.timeoutSec}s (dropped: ${dropped})\n`);
      outcome.settle(1);
    }, cmd.timeoutSec * 1000);
    try {
      const stopCode = await prepareSyncHost(host, cmd.passphraseFile, true, io);
      if (stopCode !== null) return stopCode;
      await Promise.race([started.promise, outcome.promise]);
      if (outcome.isSettled()) return await outcome.promise;
      if (host.isRekeyInProgress()) {
        io.stderr("re-key in progress, retry later\n");
        return 1;
      }
      return await finishAfterReconcile(
        host,
        outcome,
        () => {
          cleanArmed = true;
        },
        printClean,
        io,
      );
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
  if (io.signal?.aborted) return Promise.resolve(0);
  const { promise, settle, isSettled } = createSettler();
  const events: HeadlessHostEvents = {
    onStop: (reason) => {
      io.stderr(`watch stopped (${reason})\n`);
      settle(78);
    },
  };
  return withHost(cmd, io, async (host) => {
    const onStopSignal = () => settle(0);
    let watcher: ReturnType<typeof createWatcher> | null = null;
    Deno.addSignalListener("SIGINT", onStopSignal);
    Deno.addSignalListener("SIGTERM", onStopSignal);
    io.signal?.addEventListener("abort", onStopSignal, { once: true });
    try {
      const stopCode = await prepareSyncHost(host, cmd.passphraseFile, true, io);
      if (stopCode !== null) return stopCode;
      if (isSettled() || io.signal?.aborted) return await promise;
      watcher = createWatcher({
        twinDir: cmd.twinDir,
        scan: () => host.syncManager?.reconcileNow(),
        onError: (error) => {
          log.error("watch mode aborted", { error: formatError(error) });
          settle(1);
        },
      });
      log.info("watch started");
      return await promise;
    } catch (error) {
      io.stderr(`watch failed: ${formatError(error)}\n`);
      return 1;
    } finally {
      io.signal?.removeEventListener("abort", onStopSignal);
      Deno.removeSignalListener("SIGINT", onStopSignal);
      Deno.removeSignalListener("SIGTERM", onStopSignal);
      await watcher?.stop();
    }
  }, events);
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
  const outcome = createSettler<number>();
  let holdCleared = false;
  let cleanArmed = false;
  let summary = "";
  const printSummary = () => io.stdout(`${summary}\n`);
  const unsub = subscribeFailureLogs(io, () => outcome.settle(1));
  const events: HeadlessHostEvents = {
    onStop: (reason) => {
      if (reason === "mass-delete-hold" && !holdCleared) return;
      outcome.settle(78);
    },
    onClean: () => {
      if (!cleanArmed) return;
      printSummary();
      outcome.settle(0);
    },
  };
  return withHost(cmd, io, async (host) => {
    const timer = setTimeout(() => {
      const dropped = host.syncManager?.getDroppedCount() ?? 0;
      io.stderr(`holds resolve timed out after ${DEFAULT_TIMEOUT_SEC}s (dropped: ${dropped})\n`);
      outcome.settle(1);
    }, DEFAULT_TIMEOUT_SEC * 1000);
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
      const deleted = new Set(deletePaths).size;
      summary = `Resolved hold: restored ${hold.files.length - deleted}, deleted ${deleted}`;
      await host.syncManager!.resolveMassDeleteHold(deletePaths);
      holdCleared = true;
      return await finishAfterReconcile(
        host,
        outcome,
        () => {
          cleanArmed = true;
        },
        printSummary,
        io,
      );
    } catch (error) {
      const msg = formatError(error);
      io.stderr(`holds resolve failed: ${msg}\n`);
      return msg.includes(MASS_DELETE_NEEDS_RESUME) ? 78 : 1;
    } finally {
      clearTimeout(timer);
      unsub();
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
      return runStatus(cmd.stateDir, io);
    case "holds":
      return Promise.resolve(runHolds(cmd.stateDir, io));
    case "holds-resolve":
      return runHoldsResolve(cmd, io);
  }
}
