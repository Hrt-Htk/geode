// #145: headless CLI pause, resume, and resync command drivers.

import { formatError } from "../plugin/plumbing/log.ts";
import { isConfigured } from "../plugin/plumbing/settings-types.ts";
import { pauseSync, resumeSync, runResyncFromScratch } from "../plugin/plumbing/sync-control.ts";
import { MASS_DELETE_NEEDS_RESUME } from "../plugin/sync/mass-delete-hold.ts";
import { rejoinAction } from "../plugin/sync/rebuild-flow.ts";
import type { RejoinBackup } from "../plugin/sync/rejoin.ts";
import { rejoinResultText } from "../plugin/ui/setup-wizard-logic.ts";
import type { HeadlessHost, HeadlessHostEvents, HeadlessStopReason } from "./host.ts";
import { type BaseCmd, type CliIo, unlockHeadless, withHost } from "./runtime.ts";
import { createSettler } from "./sync-commands.ts";

function printRejoinBackup(io: CliIo, backup: RejoinBackup | null): void {
  if (backup) io.stdout(`${rejoinResultText(backup.count, backup.folder)}\n`);
}

function printResumeHints(host: HeadlessHost, io: CliIo): void {
  if (host.pluginSettings.massDeleteHold) {
    io.stdout("Mass-delete hold is still active; run geode holds\n");
  }
  if (host.pluginSettings.resyncStop !== "") {
    io.stdout(`Resync stopped (${host.pluginSettings.resyncStop}); run geode resync\n`);
  }
}

async function finishRejoinViaUnlock(
  host: HeadlessHost,
  passphraseFile: string | undefined,
  io: CliIo,
  doneLine: string,
  op: string,
): Promise<number> {
  // #145: unlockHeadless triggers restartUnlockedSession -> beginRejoinRebuild once.
  const unlock = await unlockHeadless(host, passphraseFile, io.promptSecret);
  if (!unlock.unlocked) {
    io.stderr(`${unlock.reason ?? "vault is locked"}\n`);
    return 78;
  }
  if (host.pluginSettings.rejoinIncomplete) {
    io.stderr(`${op} failed: incomplete rejoin did not finish\n`);
    return 1;
  }
  io.stdout(`${doneLine}\n`);
  printRejoinBackup(io, host.lastRejoinBackup);
  return 0;
}

export function runPause(cmd: BaseCmd, io: CliIo): Promise<number> {
  return withHost(cmd, io, async (host) => {
    try {
      if (!isConfigured(host.pluginSettings)) {
        io.stderr("vault is not configured; run geode join first\n");
        return 78;
      }
      const paused = await pauseSync(host);
      io.stdout(paused ? "Sync paused\n" : "Already paused\n");
      return 0;
    } catch (error) {
      io.stderr(`pause failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

export function runResume(
  cmd: BaseCmd & { passphraseFile?: string },
  io: CliIo,
): Promise<number> {
  return withHost(cmd, io, async (host) => {
    try {
      if (!isConfigured(host.pluginSettings)) {
        io.stderr("vault is not configured; run geode join first\n");
        return 78;
      }
      if (host.pluginSettings.pauseAt === 0) {
        io.stdout("Not paused\n");
        return 0;
      }
      if (rejoinAction(host.pluginSettings) === "rejoin") {
        return await finishRejoinViaUnlock(host, cmd.passphraseFile, io, "Sync resumed", "resume");
      }
      await resumeSync(host);
      io.stdout("Sync resumed\n");
      printResumeHints(host, io);
      return 0;
    } catch (error) {
      io.stderr(`resume failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

function stoppedReason(host: HeadlessHost, eventStop: HeadlessStopReason | null): string | null {
  if (eventStop !== null) return eventStop;
  if (host.rekeyElsewhere) return "rekey-elsewhere";
  if (host.transport?.isBlocked()) return "blocked";
  return null;
}

async function waitForSessionHandshake(
  host: HeadlessHost,
  settled: ReturnType<typeof createSettler<void>>,
): Promise<void> {
  const transport = host.transport;
  if (!transport || transport.getState() !== "connecting" || settled.isSettled()) return;
  const done = () => settled.settle();
  transport.addEventListener("hello_ack", done, { once: true });
  transport.addEventListener("blocked", done, { once: true });
  transport.addEventListener("reconnect", done, { once: true });
  try {
    await settled.promise;
  } finally {
    transport.removeEventListener("hello_ack", done);
    transport.removeEventListener("blocked", done);
    transport.removeEventListener("reconnect", done);
  }
}

export function runResync(
  cmd: BaseCmd & { passphraseFile?: string },
  io: CliIo,
): Promise<number> {
  let stopReason: HeadlessStopReason | null = null;
  const settled = createSettler<void>();
  const events: HeadlessHostEvents = {
    onStop: (reason) => {
      if (reason === "blocked" || reason === "rekey-elsewhere") {
        stopReason = reason;
        settled.settle();
      }
    },
    onReconcilerStarted: () => settled.settle(),
  };
  return withHost(cmd, io, async (host) => {
    try {
      if (!isConfigured(host.pluginSettings)) {
        io.stderr("vault is not configured; run geode join first\n");
        return 78;
      }
      if (rejoinAction(host.pluginSettings) === "rejoin") {
        return await finishRejoinViaUnlock(
          host,
          cmd.passphraseFile,
          io,
          "Resync complete (rejoin)",
          "resync",
        );
      }
      const unlock = await unlockHeadless(host, cmd.passphraseFile, io.promptSecret);
      if (!unlock.unlocked) {
        io.stderr(`${unlock.reason ?? "vault is locked"}\n`);
        return 78;
      }
      await waitForSessionHandshake(host, settled);
      const stopped = stoppedReason(host, stopReason);
      if (stopped) {
        io.stderr(`resync stopped (${stopped})\n`);
        return 78;
      }
      const { appliedFiles, deletedFiles, latestSeq } = await runResyncFromScratch(host);
      io.stdout(
        `Resync complete (applied ${appliedFiles}, deleted ${deletedFiles}, seq ${latestSeq})\n`,
      );
      return 0;
    } catch (error) {
      const stopped = stoppedReason(host, stopReason);
      if (stopped) {
        io.stderr(`resync stopped (${stopped})\n`);
        return 78;
      }
      const msg = formatError(error);
      io.stderr(`resync failed: ${msg}\n`);
      return msg.includes(MASS_DELETE_NEEDS_RESUME) ? 78 : 1;
    }
  }, events);
}
