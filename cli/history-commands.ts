// #147: file history listing, past-version show, and single-file restore.

import { checkVerifier, decryptMetadata, deriveKeys, type VaultKeys } from "../core/crypto.ts";
import { hashPathHex } from "../core/hash.ts";
import { b64decode, type VersionRecord } from "../core/protocol.ts";
import { formatError } from "../plugin/plumbing/log.ts";
import { isCacheValid, loadKeyCache, resolveCachedKeys } from "../plugin/plumbing/key-cache.ts";
import { deviceNameMap } from "../plugin/plumbing/provisioning-client.ts";
import { isConfigured, type PluginSettings } from "../plugin/plumbing/settings-types.ts";
import {
  type HistorySource,
  HistoryWalk,
  reconstructVersion,
} from "../plugin/sync/history-fetch.ts";
import { HttpClient } from "../plugin/sync/http-client.ts";
import { RestoreBusy, RestorePaused, RestoreUnsynced } from "../plugin/sync/history-restore.ts";
import { RESTORE_BUSY_NOTICE, RESTORE_PAUSED_NOTICE } from "../plugin/ui/history-view.ts";
import { deviceNameLabel } from "../plugin/ui/trash-format.ts";
import {
  type HeadlessHostEvents,
  loadSettings,
  readOptionalTextSync,
  readSecretFile,
} from "./host.ts";
import { type BaseCmd, type CliIo, prepareSyncHost, withHost } from "./runtime.ts";
import { createSettler } from "./sync-commands.ts";

const RECONCILER_START_TIMEOUT_MS = 120_000;

export type HistoryCmd = BaseCmd & {
  kind: "history";
  path: string;
  passphraseFile?: string;
};
export type SeqCmd = BaseCmd & {
  kind: "show" | "restore";
  path: string;
  seq: number;
  passphraseFile?: string;
};

type ReadArgs = BaseCmd & { path: string; passphraseFile?: string };

const sanitize = (s: string) => s.replace(/[\t\r\n]/g, " ");
const normDir = (dir: string) => dir.replace(/\/+$/, "") || "/";

export function restoreFailureText(error: unknown): string {
  if (error instanceof RestoreBusy) return RESTORE_BUSY_NOTICE;
  if (error instanceof RestorePaused) return RESTORE_PAUSED_NOTICE;
  if (error instanceof RestoreUnsynced) {
    return `${error.message} is already restored on disk; the next geode sync uploads it`;
  }
  return formatError(error);
}

async function resolveReadContext(
  cmd: ReadArgs,
  io: CliIo,
): Promise<{ settings: PluginSettings; keys: VaultKeys; client: HttpClient } | number> {
  const dir = normDir(cmd.stateDir);
  const settings = loadSettings(`${dir}/settings.json`);
  if (!isConfigured(settings)) {
    io.stderr("vault is not configured; run geode join first\n");
    return 78;
  }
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

async function walkAll(
  source: HistorySource,
  keys: VaultKeys,
  path: string,
): Promise<VersionRecord[]> {
  const walk = new HistoryWalk(source, keys, hashPathHex(keys.mac_key, path));
  while (!walk.done) await walk.next();
  return walk.rows();
}

async function findRecord(
  source: HistorySource,
  keys: VaultKeys,
  path: string,
  seq: number,
): Promise<{ record: VersionRecord } | { error: string }> {
  const rows = await walkAll(source, keys, path);
  const record = rows.find((row) => row.seq === seq);
  if (!record) return { error: `no version with seq ${seq} for ${path}` };
  if (record.deleted) return { error: `seq ${seq} is a deletion tombstone` };
  return { record };
}

function kindOf(row: VersionRecord): string {
  if (row.deleted) return "deleted";
  return row.restored === true ? "restored" : "save";
}

export async function runHistory(cmd: HistoryCmd, io: CliIo): Promise<number> {
  try {
    const ctx = await resolveReadContext(cmd, io);
    if (typeof ctx === "number") return ctx;
    const rows = await walkAll(ctx.client, ctx.keys, cmd.path);
    if (rows.length === 0) {
      io.stderr(`no history for ${cmd.path}\n`);
      return 1;
    }
    const names = await deviceNameMap(
      ctx.settings.serverUrl,
      ctx.settings.vaultId,
      ctx.settings.deviceToken,
    );
    const lines: string[] = [];
    for (const row of rows) {
      const meta = await decryptMetadata(b64decode(row.enc_metadata), ctx.keys, row.path_hash);
      const device = row.device_id === ctx.settings.deviceId
        ? (ctx.settings.deviceName || row.device_id)
        : deviceNameLabel(row.device_id, names);
      lines.push(
        [
          row.seq,
          new Date(row.created_at).toISOString(),
          sanitize(device),
          meta.size,
          kindOf(row),
          sanitize(meta.path),
        ].join("\t"),
      );
    }
    io.stdout(`${lines.join("\n")}\n`);
    return 0;
  } catch (error) {
    io.stderr(`history failed: ${formatError(error)}\n`);
    return 1;
  }
}

export async function runShow(cmd: SeqCmd, io: CliIo): Promise<number> {
  try {
    const ctx = await resolveReadContext(cmd, io);
    if (typeof ctx === "number") return ctx;
    const found = await findRecord(ctx.client, ctx.keys, cmd.path, cmd.seq);
    if ("error" in found) {
      io.stderr(`${found.error}\n`);
      return 1;
    }
    const { bytes } = await reconstructVersion(
      found.record,
      ctx.keys,
      (hash) => ctx.client.getBlob(hash),
    );
    io.stdoutBytes(bytes);
    return 0;
  } catch (error) {
    io.stderr(`show failed: ${formatError(error)}\n`);
    return 1;
  }
}

export function runRestore(cmd: SeqCmd, io: CliIo): Promise<number> {
  const outcome = createSettler<number>();
  const started = createSettler<void>();
  const events: HeadlessHostEvents = {
    onStop: (reason) => {
      io.stderr(`restore stopped (${reason})\n`);
      outcome.settle(78);
    },
    onReconcilerStarted: () => started.settle(),
  };
  return withHost(cmd, io, async (host) => {
    const timer = setTimeout(() => {
      io.stderr("restore timed out waiting for the sync session to start\n");
      outcome.settle(1);
    }, RECONCILER_START_TIMEOUT_MS);
    try {
      const stopCode = await prepareSyncHost(host, cmd.passphraseFile, true, io);
      if (stopCode !== null) return stopCode;
      await Promise.race([started.promise, outcome.promise]);
      // Bounds only the session-start wait: a later slow restore must not hit it.
      clearTimeout(timer);
      if (outcome.isSettled()) return await outcome.promise;
      if (host.isRekeyInProgress()) {
        io.stderr("re-key in progress, retry later\n");
        return 1;
      }
      const found = await findRecord(host.transport!, host.keys!, cmd.path, cmd.seq);
      if ("error" in found) {
        io.stderr(`${found.error}\n`);
        return 1;
      }
      const result = await host.syncManager!.restoreVersion(found.record, cmd.path);
      if (result === "unchanged") {
        io.stdout(`Unchanged: seq ${cmd.seq} of ${cmd.path} is already the current content\n`);
        return 0;
      }
      io.stdout(`Restored seq ${cmd.seq} of ${cmd.path}\n`);
      return 0;
    } catch (error) {
      io.stderr(`restore failed: ${restoreFailureText(error)}\n`);
      return 1;
    } finally {
      clearTimeout(timer);
    }
  }, events);
}
