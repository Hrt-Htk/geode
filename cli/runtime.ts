// #145: shared headless CLI runtime helpers (types, daemon.lock host wrapper, unlock).

import { formatError } from "../plugin/plumbing/log.ts";
import { unlockVault } from "../plugin/plumbing/vault-lock.ts";
import { HeadlessHost, type HeadlessHostEvents } from "./host.ts";
import type { InspectIo } from "./inspect.ts";

export type BaseCmd = { stateDir: string; twinDir: string; verbose: boolean };

export interface CliIo extends InspectIo {
  promptSecret: (label: string) => string | null;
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
