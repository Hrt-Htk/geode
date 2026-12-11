import type { VaultKeys } from "../core/crypto.ts";
import {
  formatError,
  log,
  RECENT_LOG_FILE,
  startLogPersistence,
  stopLogPersistence,
} from "../plugin/plumbing/log.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../plugin/plumbing/settings-types.ts";
import type { StateDB } from "../plugin/plumbing/state.ts";
import {
  disposeRuntime,
  enterRekeyLockedState,
  restartUnlockedSession as restartSession,
  tryCachedKeys,
  unlockVault,
  type VaultLockHost,
} from "../plugin/plumbing/vault-lock.ts";
import {
  awaitStateWrites,
  type SessionStartOptions,
  type SyncSessionHost,
  writeActivityFile,
  writePluginDataFile,
} from "../plugin/session.ts";
import { ActivityRecorder } from "../plugin/sync/activity-log.ts";
import type { VaultEventHandler } from "../plugin/sync/events.ts";
import { detectRejoin as detectRejoinState } from "../plugin/sync/join-plan.ts";
import type { MassDeleteHold } from "../plugin/sync/mass-delete-hold.ts";
import { runRejoinRebuild, type SyncControlHost } from "../plugin/plumbing/sync-control.ts";
import { rejoinAction } from "../plugin/sync/rebuild-flow.ts";
import type { RejoinBackup } from "../plugin/sync/rejoin.ts";
import type { RekeyCursor } from "../plugin/sync/rekey-run.ts";
import type { HelloRekeyDecision } from "../plugin/sync/rekey-signal.ts";
import type { SyncManager } from "../plugin/sync/sync-manager.ts";
import type { Transport } from "../plugin/sync/transport.ts";
import type { VersionStatus } from "../plugin/sync/version-state.ts";
import pkg from "../package.json" with { type: "json" };
import { DiskVault } from "./disk-vault.ts";

const KEY_CACHE_KEY = "key-cache";
export const STATUS_FILE = "status.json";
const noop = () => {};

export type LiveStatusSnapshot = { state: string; pending: number; dropped: number };
export type HeadlessStopReason = "mass-delete-hold" | "rekey-elsewhere" | "blocked";

export interface HeadlessHostEvents {
  onStop?: (reason: HeadlessStopReason) => void;
  onClean?: () => void;
  onReconcilerStarted?: () => void;
}

export function defaultStateDir(): string {
  const base = Deno.env.get("XDG_STATE_HOME") || `${Deno.env.get("HOME") ?? "."}/.local/state`;
  return `${base.replace(/\/+$/, "")}/geode`;
}

export function readOptionalTextSync(path: string): string | null {
  try {
    return Deno.readTextFileSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

export const readSecretFile = async (p: string) =>
  (await Deno.readTextFile(p)).replace(/\r?\n$/, "");

export function loadSettings(path: string): PluginSettings {
  const raw = readOptionalTextSync(path);
  if (raw === null) return { ...DEFAULT_SETTINGS };
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`invalid settings JSON in ${path}`);
  }
  return { ...DEFAULT_SETTINGS, ...(parsed as Partial<PluginSettings>) };
}

export class HeadlessHost implements SyncSessionHost, VaultLockHost {
  readonly stateDir: string;
  readonly manifest = { version: pkg.version };
  readonly isMobile = false;
  readonly statusBar: NonNullable<SyncControlHost["statusBar"]>;
  readonly settingTab = null;
  readonly activity: ActivityRecorder;
  readonly app: {
    vault: DiskVault;
    workspace: { onLayoutReady(cb: () => void): void };
    saveLocalStorage(key: string, value: unknown): void;
    loadLocalStorage(key: string): string | null;
  };

  keys: VaultKeys | null = null;
  pluginSettings: PluginSettings;
  syncEpoch = 0;
  transport: Transport | null = null;
  syncManager: SyncManager | null = null;
  state: StateDB | null = null;
  eventHandler: VaultEventHandler | null = null;
  deferredStartCleanup: (() => void) | null = null;
  isUnlocked = false;
  lastBackupAt = 0;
  blockedNoticeShown = false;
  versionStatus: VersionStatus = { kind: "ok" };
  rekeyCursor: RekeyCursor | null = null;
  rekeyElsewhere = false;
  lastRejoinBackup: RejoinBackup | null = null;

  private rekeyInProgress = false;
  private shuttingDown = false;
  private pendingRestart: Promise<void> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private saveChain: Promise<void> = Promise.resolve();
  private lockFile: Deno.FsFile | null = null;
  private readonly settingsPath: string;
  private readonly keyCachePath: string;
  private readonly status: LiveStatusSnapshot = { state: "disconnected", pending: 0, dropped: 0 };
  private statusInFlight = false;
  private statusDirty = false;
  private readonly logReady: Promise<void>;

  constructor(
    twinDir: string,
    stateDir: string = defaultStateDir(),
    private readonly events?: HeadlessHostEvents,
  ) {
    const dir = stateDir.replace(/\/+$/, "") || "/";
    this.stateDir = dir;
    Deno.mkdirSync(dir, { recursive: true, mode: 0o700 });
    Deno.chmodSync(dir, 0o700);
    const lock = Deno.openSync(`${dir}/daemon.lock`, {
      read: true,
      write: true,
      create: true,
      mode: 0o600,
    });
    this.lockFile = lock;
    try {
      if (!lock.tryLockSync(true)) {
        throw new Error(
          `state dir held by another process: ${dir} (stop geode sync --watch first)`,
        );
      }
      this.settingsPath = `${dir}/settings.json`;
      this.keyCachePath = `${dir}/key-cache.json`;
      this.pluginSettings = loadSettings(this.settingsPath);
      this.app = {
        vault: new DiskVault(twinDir, dir),
        workspace: { onLayoutReady: (cb: () => void) => cb() },
        saveLocalStorage: (key, value) => this.saveLocalStorage(key, value),
        loadLocalStorage: (key) => this.loadLocalStorage(key),
      };
      this.activity = new ActivityRecorder({
        now: () => Date.now(),
        deviceName: () => this.pluginSettings.deviceName,
        myDeviceId: () => this.pluginSettings.deviceId,
        persist: (json) => writeActivityFile(this, json),
      });
      this.activity.load(readOptionalTextSync(`${dir}/activity-log.json`));
      this.statusBar = this.makeStatusBar();
      const recentLogPath = `${dir}/${RECENT_LOG_FILE}`;
      this.logReady = startLogPersistence({
        version: this.manifest.version,
        read: () => {
          try {
            return Promise.resolve(Deno.readFileSync(recentLogPath));
          } catch (error) {
            return error instanceof Deno.errors.NotFound
              ? Promise.resolve(null)
              : Promise.reject(error);
          }
        },
        write: (bytes) => writePluginDataFile(this, RECENT_LOG_FILE, bytes),
      });
    } catch (error) {
      this.lockFile = null;
      lock.close();
      throw error;
    }
  }

  pluginDataPath(name: string): string {
    return this.app.vault.statePath(name);
  }

  setSyncingProgress(_progress: { current: number; total: number } | null): void {}

  onVaultNameResolved(name: string): void {
    this.pluginSettings.vaultName = name;
    void this.saveSettings().catch((error) => {
      log.error("failed to persist vault name", { error: formatError(error) });
    });
  }

  onHelloRekey(decision: HelloRekeyDecision): void {
    if (decision === "passphrase-changed") {
      this.rekeyInProgress = false;
      enterRekeyLockedState(this);
      this.events?.onStop?.("rekey-elsewhere");
      return;
    }
    if (decision === "rekey-in-progress") {
      this.rekeyInProgress = true;
      this.syncManager?.pause();
      return;
    }
    const wasRekeying = this.rekeyInProgress;
    this.rekeyInProgress = false;
    if (!wasRekeying || this.shuttingDown) return;
    void this.trackRestart(this.restartUnlockedSession()).catch((error) => {
      log.error("failed to restart session after re-key", { error: formatError(error) });
    });
  }

  onBlocked(serverVersion: string, clientVersion: string, reason: string): void {
    log.error("sync blocked", { serverVersion, clientVersion, reason });
    this.events?.onStop?.("blocked");
  }

  onMassDeleteHold(hold: MassDeleteHold): void {
    log.warn("mass delete held", { files: hold.files.length, totalTracked: hold.totalTracked });
    this.events?.onStop?.("mass-delete-hold");
  }

  onServerVersion(_serverVersion: string): void {}

  onSyncCycleClean(): void {
    this.lastBackupAt = this.state?.recordBackup(Date.now()) ?? this.lastBackupAt;
    this.events?.onClean?.();
  }

  onReconcilerStarted(): void {
    this.events?.onReconcilerStarted?.();
  }

  isRekeyInProgress(): boolean {
    return this.rekeyInProgress;
  }

  saveSettings(): Promise<void> {
    const body = `${JSON.stringify(this.pluginSettings, null, 2)}\n`;
    const run = this.saveChain.then(async () => {
      const tmp = `${this.settingsPath}.tmp`;
      await Deno.writeTextFile(tmp, body, { mode: 0o600 });
      await Deno.chmod(tmp, 0o600);
      await Deno.rename(tmp, this.settingsPath);
    });
    this.saveChain = run.catch(() => {});
    return run;
  }

  notify(message: string): void {
    log.info(message);
  }

  restartUnlockedSession(
    existingState?: StateDB,
    opts?: SessionStartOptions,
  ): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    const run = (async () => {
      if (this.shuttingDown) return;
      if (rejoinAction(this.pluginSettings) === "rejoin") {
        await this.beginRejoinRebuild();
        return;
      }
      await restartSession(this, existingState, opts);
    })();
    return this.trackRestart(run);
  }

  detectRejoin(vaultId: string): Promise<boolean> {
    return detectRejoinState(this as unknown as Parameters<typeof detectRejoinState>[0], vaultId);
  }

  async beginRejoinRebuild(): Promise<RejoinBackup | null> {
    this.lastRejoinBackup = null;
    const backup = await runRejoinRebuild(this);
    this.lastRejoinBackup = backup;
    return backup;
  }

  async unlock(passphrasePath?: string): Promise<boolean> {
    if (await tryCachedKeys(this)) return true;
    if (!passphrasePath) return false;
    const passphrase = await readSecretFile(passphrasePath);
    try {
      await unlockVault(this, passphrase);
    } catch (error) {
      if (error instanceof Error && error.message === "incorrect passphrase") {
        log.error("unlock failed", { error: error.message });
        return false;
      }
      throw error;
    }
    return this.isUnlocked;
  }

  shutdown(): Promise<void> {
    this.shutdownPromise ??= this.runShutdown();
    return this.shutdownPromise;
  }

  private trackRestart(promise: Promise<void>): Promise<void> {
    const tracked = promise.finally(() => {
      if (this.pendingRestart === tracked) this.pendingRestart = null;
    });
    this.pendingRestart = tracked;
    return tracked;
  }

  private async runShutdown(): Promise<void> {
    this.shuttingDown = true;
    this.statusDirty = false;
    const lock = this.lockFile;
    this.lockFile = null;
    try {
      if (this.pendingRestart) {
        try {
          await this.pendingRestart;
        } catch (error) {
          log.error("pending restart failed during shutdown", { error: formatError(error) });
        }
      }
      this.isUnlocked = false;
      disposeRuntime(this, { clearKeys: true, updateStatus: false });
      if (this.activity.entries.size > 0) this.activity.flush();
      await this.logReady;
      await stopLogPersistence();
      await this.saveChain;
      await awaitStateWrites();
      removeOptionalSync(`${this.stateDir}/${STATUS_FILE}`);
    } finally {
      lock?.close();
    }
  }

  private makeStatusBar(): NonNullable<SyncControlHost["statusBar"]> {
    return {
      updateDirty: noop,
      clearSyncingProgress: noop,
      updateLastSync: noop,
      updateLastAck: noop,
      updateSyncingProgress: noop,
      updateRetries: noop,
      updateConflicts: noop,
      setMassDeleteHold: noop,
      updateReconnectDelay: noop,
      clearOffline: noop,
      setVersionStatus: noop,
      setStoppedResync: noop,
      setPausedAt: noop,
      updateState: (state) => {
        if (this.status.state !== state) {
          this.status.state = state;
          this.flushStatus();
        }
      },
      updatePending: (pending) => {
        if (this.status.pending !== pending) {
          this.status.pending = pending;
          this.flushStatus();
        }
      },
      updateDropped: (dropped) => {
        if (this.status.dropped !== dropped) {
          this.status.dropped = dropped;
          this.flushStatus();
        }
      },
    };
  }

  private flushStatus(): void {
    if (this.shuttingDown) return;
    if (this.statusInFlight) {
      this.statusDirty = true;
      return;
    }
    this.statusInFlight = true;
    const bytes = new TextEncoder().encode(JSON.stringify(this.status));
    void writePluginDataFile(this, STATUS_FILE, bytes)
      .catch(() => {})
      .finally(() => {
        this.statusInFlight = false;
        if (this.statusDirty && !this.shuttingDown) {
          this.statusDirty = false;
          this.flushStatus();
        }
      });
  }

  private saveLocalStorage(key: string, value: unknown): void {
    if (key !== KEY_CACHE_KEY) return;
    if (value === null) {
      removeOptionalSync(this.keyCachePath);
      return;
    }
    Deno.writeTextFileSync(this.keyCachePath, String(value), { mode: 0o600 });
  }

  private loadLocalStorage(key: string): string | null {
    return key === KEY_CACHE_KEY ? readOptionalTextSync(this.keyCachePath) : null;
  }
}

function removeOptionalSync(path: string): void {
  try {
    Deno.removeSync(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}
