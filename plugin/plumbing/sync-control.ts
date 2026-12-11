// #145: shared obsidian-free sync control (pause, resume, resync, rejoin) for plugin and CLI.

import { pauseSessionSync, resumeSessionSync } from "../session.ts";
import {
  type RebuildHost,
  rebuildVault,
  rejoinAction,
  startRebuildTransport,
} from "../sync/rebuild-flow.ts";
import type { ProgressInfo, RecoveryStats } from "../sync/recovery.ts";
import type { RejoinBackup } from "../sync/rejoin.ts";

export type SyncControlHost = RebuildHost & {
  statusBar: (RebuildHost["statusBar"] & { setPausedAt(ts: number): void }) | null;
};

export type ResumeResult =
  | { status: "not-paused" }
  | { status: "resumed"; backup: RejoinBackup | null };

export type ResyncResult =
  | { kind: "resync"; stats: RecoveryStats }
  | { kind: "rejoin"; backup: RejoinBackup | null };

export async function pauseSync(host: SyncControlHost): Promise<boolean> {
  if (host.pluginSettings.pauseAt > 0) return false;
  host.pluginSettings.pauseAt = Date.now();
  await host.saveSettings();
  pauseSessionSync(host);
  host.statusBar?.setPausedAt(host.pluginSettings.pauseAt);
  return true;
}

export async function resumeSync(
  host: SyncControlHost,
  onProgress?: (progress: ProgressInfo) => void,
): Promise<ResumeResult> {
  if (host.pluginSettings.pauseAt === 0) return { status: "not-paused" };
  if (rejoinAction(host.pluginSettings) === "rejoin") {
    return { status: "resumed", backup: await runRejoinRebuild(host, onProgress) };
  }
  host.pluginSettings.pauseAt = 0;
  await host.saveSettings();
  resumeSessionSync(host);
  host.statusBar?.setPausedAt(0);
  return { status: "resumed", backup: null };
}

export async function runResyncFromScratch(
  host: SyncControlHost,
  onProgress?: (progress: ProgressInfo) => void,
): Promise<ResyncResult> {
  if (rejoinAction(host.pluginSettings) === "rejoin") {
    return { kind: "rejoin", backup: await runRejoinRebuild(host, onProgress) };
  }
  const stats = await rebuildVault(host, null, { onProgress });
  return { kind: "resync", stats };
}

export async function runRejoinRebuild(
  host: SyncControlHost,
  onProgress?: (progress: ProgressInfo) => void,
): Promise<RejoinBackup | null> {
  const transport = startRebuildTransport(host);
  try {
    return (await rebuildVault(host, transport, { rejoin: true, onProgress })).backup;
  } finally {
    transport.stop();
    // Not an unconditional zero: a pause the user chose survives a rejoin.
    host.statusBar?.setPausedAt(host.pluginSettings.pauseAt);
  }
}
