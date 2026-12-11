// #145: shared headless CLI runtime helpers (types, daemon.lock host wrapper, unlock, pre-start guards).

import { checkVerifier, deriveKeys, type VaultKeys } from "../core/crypto.ts";
import { b64decode } from "../core/protocol.ts";
import { formatError } from "../plugin/plumbing/log.ts";
import { isCacheValid, loadKeyCache, resolveCachedKeys } from "../plugin/plumbing/key-cache.ts";
import { isConfigured, type PluginSettings } from "../plugin/plumbing/settings-types.ts";
import { HttpClient } from "../plugin/sync/http-client.ts";
import { unlockVault } from "../plugin/plumbing/vault-lock.ts";
import {
  HeadlessHost,
  type HeadlessHostEvents,
  loadSettings,
  readOptionalTextSync,
  readSecretFile,
} from "./host.ts";
import type { InspectIo } from "./inspect.ts";

export type BaseCmd = { stateDir: string; twinDir: string; verbose: boolean };

export const YEAR_HOURS_100 = 876_000;

const LIVE_SESSION_TIMEOUT_MS = 120_000;

export function createSettler<T = number>(): {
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

export const normDir = (dir: string) => dir.replace(/\/+$/, "") || "/";

export const sanitize = (s: string) => s.replace(/[\t\r\n]/g, " ");

export type ReadContext = {
  settings: PluginSettings;
  keys: VaultKeys;
  client: HttpClient;
};

export function loadConfiguredSettings(cmd: BaseCmd, io: CliIo): PluginSettings | number {
  const settings = loadSettings(`${normDir(cmd.stateDir)}/settings.json`);
  if (!isConfigured(settings)) {
    io.stderr("vault is not configured; run geode join first\n");
    return 78;
  }
  return settings;
}

export async function resolveReadContext(
  cmd: BaseCmd & { passphraseFile?: string },
  io: CliIo,
): Promise<ReadContext | number> {
  const settings = loadConfiguredSettings(cmd, io);
  if (typeof settings === "number") return settings;
  const dir = normDir(cmd.stateDir);
  const cached = loadKeyCache(() => readOptionalTextSync(`${dir}/key-cache.json`));
  let keys = isCacheValid(cached, settings.unlockTimeoutHours) ? resolveCachedKeys(cached) : null;
  if (keys && !(await checkVerifier(keys, b64decode(settings.verifier)))) keys = null;
  if (!keys && cmd.passphraseFile) {
    const passphrase = await readSecretFile(cmd.passphraseFile);
    const derived = await deriveKeys(passphrase, b64decode(settings.salt), {
      opsLimit: settings.argon2Params.ops,
      memLimit: settings.argon2Params.mem,
    });
    if (await checkVerifier(derived, b64decode(settings.verifier))) keys = derived;
  }
  if (!keys) {
    io.stderr("vault is locked; pass --passphrase-file or run geode unlock first\n");
    return 78;
  }
  return {
    settings,
    keys,
    client: new HttpClient(settings.serverUrl, settings.vaultId, settings.deviceToken),
  };
}

export async function readAdminToken(
  adminTokenFile: string | undefined,
  io: CliIo,
): Promise<string | null> {
  if (adminTokenFile) return await readSecretFile(adminTokenFile);
  const fromEnv = io.env.get("GEODE_ADMIN_TOKEN");
  if (fromEnv) return fromEnv;
  try {
    return io.promptSecret("Admin token: ");
  } catch {
    return null;
  }
}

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

export function withLiveSession(
  cmd: BaseCmd & { passphraseFile?: string },
  io: CliIo,
  label: string,
  fn: (host: HeadlessHost) => Promise<number>,
): Promise<number> {
  const outcome = createSettler<number>();
  const started = createSettler<void>();
  const events: HeadlessHostEvents = {
    onStop: (reason) => {
      io.stderr(`${label} stopped (${reason})\n`);
      outcome.settle(78);
    },
    onReconcilerStarted: () => started.settle(),
  };
  return withHost(cmd, io, async (host) => {
    const timer = setTimeout(() => {
      io.stderr(`${label} timed out waiting for the sync session to start\n`);
      outcome.settle(1);
    }, LIVE_SESSION_TIMEOUT_MS);
    try {
      const stopCode = await prepareSyncHost(host, cmd.passphraseFile, true, io);
      if (stopCode !== null) return stopCode;
      await Promise.race([started.promise, outcome.promise]);
      clearTimeout(timer);
      if (outcome.isSettled()) return await outcome.promise;
      if (host.isRekeyInProgress()) {
        io.stderr("re-key in progress, retry later\n");
        return 1;
      }
      return await fn(host);
    } finally {
      clearTimeout(timer);
    }
  }, events);
}
