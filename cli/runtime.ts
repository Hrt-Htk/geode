// #145: shared headless CLI runtime helpers (types, daemon.lock host wrapper, unlock, pre-start guards).

import { formatError } from "../plugin/plumbing/log.ts";
import { isConfigured, type PluginSettings } from "../plugin/plumbing/settings-types.ts";
import { unlockVault } from "../plugin/plumbing/vault-lock.ts";
import { HeadlessHost, type HeadlessHostEvents } from "./host.ts";
import type { InspectIo } from "./inspect.ts";

export type BaseCmd = { stateDir: string; twinDir: string; verbose: boolean };

export interface CliIo extends InspectIo {
  promptSecret: (label: string) => string | null;
  stdoutBytes: (bytes: Uint8Array) => void;
  env: { get(key: string): string | undefined };
  signal?: AbortSignal;
}

export async function withHost(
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

export async function unlockHeadless(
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

function preStartStopReason(settings: PluginSettings, checkHold: boolean): string | null {
  if (!isConfigured(settings)) return "vault is not configured; run geode join first";
  if (checkHold && settings.massDeleteHold) return "mass-delete hold is active; run geode holds";
  if (settings.resyncStop !== "") {
    return `sync stopped by resync (${settings.resyncStop}); run geode resync`;
  }
  if (settings.pauseAt > 0) return "sync is paused; run geode resume";
  return null;
}

/** Pre-start guards shared by every daemon.lock command: stop conditions 78,
 * unlock via cache/passphrase/TTY 78, rekey-elsewhere/hold/blocked 78. */
export async function prepareSyncHost(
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
