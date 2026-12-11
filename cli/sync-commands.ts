// #145: sync and holds-resolve CLI command drivers.

import { formatError, log, subscribeLog } from "../plugin/plumbing/log.ts";
import { MASS_DELETE_NEEDS_RESUME } from "../plugin/sync/mass-delete-hold.ts";
import type { HeadlessHost, HeadlessHostEvents } from "./host.ts";
import { type BaseCmd, type CliIo, createSettler, prepareSyncHost, withHost } from "./runtime.ts";
import { createWatcher } from "./watcher.ts";

const DEFAULT_TIMEOUT_SEC = 120;
const FAILURE_LOG_MSGS = new Set(["reconcile failed", "commit dropped after retry limit"]);

export type HoldsResolveMode =
  | { kind: "restore-all" }
  | { kind: "delete-all" }
  | { kind: "delete"; paths: string[] };

function subscribeFailureLogs(io: CliIo, onFail: () => void): () => void {
  return subscribeLog((entry) => {
    if (FAILURE_LOG_MSGS.has(entry.msg)) {
      io.stderr(`sync failed: ${entry.msg}\n`);
      onFail();
    }
  });
}

async function runReconcilePass(
  host: HeadlessHost,
  outcome: ReturnType<typeof createSettler<number>>,
  setOnClean: (fn: (() => void) | null) => void,
  io: CliIo,
): Promise<number> {
  const clean = createSettler<number>();
  let armed = false;
  setOnClean(() => {
    if (armed) clean.settle(0);
  });
  try {
    await Promise.race([host.syncManager!.reconcileNow(), outcome.promise]);
    if (outcome.isSettled()) return await outcome.promise;
    const dropped = host.syncManager?.getDroppedCount() ?? 0;
    if (dropped > 0) {
      io.stderr(
        `sync failed: ${dropped} dropped (rerun geode sync or restart geode sync --watch)\n`,
      );
      return 1;
    }
    if ((host.syncManager?.getPendingOps().length ?? 0) === 0 && host.transport?.isLive()) {
      return 0;
    }
    armed = true;
    return await Promise.race([clean.promise, outcome.promise]);
  } finally {
    setOnClean(null);
  }
}

async function finishAfterReconcile(
  host: HeadlessHost,
  outcome: ReturnType<typeof createSettler<number>>,
  setOnClean: (fn: (() => void) | null) => void,
  io: CliIo,
): Promise<number> {
  const conflictsBefore = host.syncManager?.getConflictCount() ?? 0;
  const code = await runReconcilePass(host, outcome, setOnClean, io);
  if (code !== 0) return code;
  if ((host.syncManager?.getConflictCount() ?? 0) > conflictsBefore) {
    return await runReconcilePass(host, outcome, setOnClean, io);
  }
  return 0;
}

export function withSyncedHost(
  cmd: BaseCmd & { timeoutSec?: number; passphraseFile?: string },
  io: CliIo,
  onClean: (host: HeadlessHost) => Promise<number> | number,
): Promise<number> {
  const timeoutSec = cmd.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  const outcome = createSettler<number>();
  const started = createSettler<void>();
  let onCleanHit: (() => void) | null = null;
  const unsub = subscribeFailureLogs(io, () => outcome.settle(1));
  const events: HeadlessHostEvents = {
    onStop: (reason) => {
      io.stderr(`sync stopped (${reason})\n`);
      outcome.settle(78);
    },
    onReconcilerStarted: () => started.settle(),
    onClean: () => onCleanHit?.(),
  };
  return withHost(cmd, io, async (host) => {
    const timer = setTimeout(() => {
      const dropped = host.syncManager?.getDroppedCount() ?? 0;
      io.stderr(`sync timed out after ${timeoutSec}s (dropped: ${dropped})\n`);
      outcome.settle(1);
    }, timeoutSec * 1000);
    try {
      const stopCode = await prepareSyncHost(host, cmd.passphraseFile, true, io);
      if (stopCode !== null) return stopCode;
      await Promise.race([started.promise, outcome.promise]);
      if (outcome.isSettled()) return await outcome.promise;
      if (host.isRekeyInProgress()) {
        io.stderr("re-key in progress, retry later\n");
        return 1;
      }
      const code = await finishAfterReconcile(
        host,
        outcome,
        (fn) => {
          onCleanHit = fn;
        },
        io,
      );
      clearTimeout(timer);
      if (code !== 0) return code;
      return await onClean(host);
    } catch (error) {
      io.stderr(`sync failed: ${formatError(error)}\n`);
      return 1;
    } finally {
      clearTimeout(timer);
      unsub();
    }
  }, events);
}

export function runSyncOnePass(
  cmd: BaseCmd & { watch: boolean; timeoutSec: number; passphraseFile?: string },
  io: CliIo,
): Promise<number> {
  return withSyncedHost(cmd, io, (host) => {
    io.stdout(`Sync clean (seq ${host.state?.getSyncCursor() ?? 0})\n`);
    return 0;
  });
}

export function runSyncWatch(
  cmd: BaseCmd & { watch: boolean; timeoutSec: number; passphraseFile?: string },
  io: CliIo,
): Promise<number> {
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

export function runHoldsResolve(
  cmd: BaseCmd & { passphraseFile?: string; mode: HoldsResolveMode },
  io: CliIo,
): Promise<number> {
  const outcome = createSettler<number>();
  let holdCleared = false;
  let onCleanHit: (() => void) | null = null;
  let summary = "";
  const unsub = subscribeFailureLogs(io, () => outcome.settle(1));
  const events: HeadlessHostEvents = {
    onStop: (reason) => {
      if (reason === "mass-delete-hold" && !holdCleared) return;
      outcome.settle(78);
    },
    onClean: () => onCleanHit?.(),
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
      const code = await finishAfterReconcile(
        host,
        outcome,
        (fn) => {
          onCleanHit = fn;
        },
        io,
      );
      if (code === 0) io.stdout(`${summary}\n`);
      return code;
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
