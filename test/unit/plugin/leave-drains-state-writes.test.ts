// #744: leaveVault disposed the runtime (which flushes the armed local-files
// throttle and always persists the cursor) and then deleted the state files
// without waiting for those writes: their rename landed after the remove, so a
// "fully unconfigured" vault kept local-files.json. Assert the leave drains the
// in-flight writes before it deletes.

import { assertEquals } from "@std/assert";
import { FakeTime } from "@std/testing/time";
import { openSessionState, writePluginDataFile } from "../../../plugin/session.ts";
import {
  clearLog,
  getRecentLog,
  log,
  RECENT_LOG_FILE,
  startLogPersistence,
  stopLogPersistence,
} from "../../../plugin/plumbing/log.ts";
import { type HttpFn, setHttpImpl } from "../../../plugin/plumbing/provisioning-client.ts";
import { leaveVault } from "../../../plugin/plumbing/vault-lock.ts";
import { DEFAULT_SETTINGS } from "../../../plugin/plumbing/settings-types.ts";

type Host = Parameters<typeof leaveVault>[0];

const fetchHttp: HttpFn = async ({ url, method, headers, body }) => {
  const res = await fetch(url, { method, headers, body });
  return { status: res.status, text: await res.text() };
};

/** Every adapter op yields macrotasks. A state write (temp write + rename
 *  through the FS bridge) outlives the leave's revoke round trip, which is what
 *  reorders the write against the delete. */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const slow = async (ticks: number) => {
  for (let i = 0; i < ticks; i++) await tick();
};

function makeAdapter(
  files: Map<string, Uint8Array>,
  onWriteBinary?: (path: string) => Promise<void>,
) {
  return {
    readBinary: async (path: string): Promise<ArrayBuffer> => {
      await tick();
      const data = files.get(path);
      if (!data) throw new Error(`ENOENT: ${path}`);
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    },
    writeBinary: async (path: string, data: Uint8Array): Promise<void> => {
      await onWriteBinary?.(path);
      await slow(3);
      files.set(path, new Uint8Array(data));
    },
    rename: async (from: string, to: string): Promise<void> => {
      await slow(2);
      const data = files.get(from);
      if (!data) throw new Error(`ENOENT: ${from}`);
      files.delete(from);
      files.set(to, data);
    },
    remove: async (path: string): Promise<void> => {
      await tick();
      if (!files.delete(path)) throw new Error(`ENOENT: ${path}`);
    },
  };
}

function makeHost(
  files: Map<string, Uint8Array>,
  onWriteBinary?: (path: string) => Promise<void>,
): Host {
  return {
    keys: null,
    isUnlocked: true,
    lastBackupAt: 0,
    blockedNoticeShown: false,
    rekeyCursor: null,
    rekeyElsewhere: false,
    settingTab: { applyLockState: () => {}, refresh: () => {} },
    statusBar: null,
    activity: null,
    transport: null,
    syncManager: null,
    state: null,
    eventHandler: null,
    deferredStartCleanup: null,
    pluginSettings: {
      ...DEFAULT_SETTINGS,
      vaultId: "vault-1",
      deviceToken: "tok",
      deviceId: "dev",
    },
    manifest: { version: "0.0.0" },
    app: {
      vault: { adapter: makeAdapter(files, onWriteBinary), configDir: ".obsidian" },
      workspace: { onLayoutReady: () => {} },
      saveLocalStorage: () => {},
      loadLocalStorage: () => null,
    },
    pluginDataPath: (name: string) => name,
    setSyncingProgress: () => {},
    onVaultNameResolved: () => {},
    onHelloRekey: () => {},
    onBlocked: () => {},
    onMassDeleteHold: () => {},
    onServerVersion: () => {},
    onSyncCycleClean: () => {},
    saveSettings: async () => {},
    notify: () => {},
    isMobile: false,
    restartUnlockedSession: async () => {},
  } as unknown as Host;
}

Deno.test("leaveVault - the leave drains the state writes its own teardown starts", async () => {
  const files = new Map<string, Uint8Array>();
  const host = makeHost(files);
  const state = await openSessionState(host);
  host.state = state;
  // Arms the 2 s local-files throttle, so the teardown flushes it on close().
  state.upsertLocalFile({
    path: "note.md",
    path_hash: "hash-note",
    size: 5,
    mtime: 1,
    plaintext_hash: "plain",
    last_seen_version: 1,
    chunk_hashes: [],
  });

  await leaveVault(host);

  assertEquals(
    files.has("local-files.json"),
    false,
    "local-files.json must be gone after the leave",
  );
  assertEquals(
    files.has("sync-cursor.json"),
    false,
    "sync-cursor.json must be gone after the leave",
  );
});

Deno.test("leaveVault - drains log warn from failed revoke and removes recent-log.jsonl", async () => {
  const files = new Map<string, Uint8Array>();
  let recentStarted!: () => void;
  const recentStartedPromise = new Promise<void>((r) => {
    recentStarted = r;
  });
  let releaseRecent!: () => void;
  const recentGate = new Promise<void>((r) => {
    releaseRecent = r;
  });
  const host = makeHost(files, async (path) => {
    if (path.startsWith(RECENT_LOG_FILE)) {
      recentStarted();
      await recentGate;
    }
  });
  clearLog();
  try {
    await startLogPersistence({
      read: () => Promise.resolve(files.get(RECENT_LOG_FILE) ?? null),
      write: (bytes) => writePluginDataFile(host, RECENT_LOG_FILE, bytes),
    });

    let leaveResolved = false;
    const leavePromise = leaveVault(host).then(() => {
      leaveResolved = true;
    });
    await recentStartedPromise;
    await slow(15);
    assertEquals(leaveResolved, false, "leaveVault must drain recent-log write before resolving");

    releaseRecent();
    await leavePromise;
    await slow(10);

    assertEquals(
      files.has(RECENT_LOG_FILE),
      false,
      "recent-log.jsonl must be gone after the leave",
    );
    assertEquals(getRecentLog(), [], "ring must be cleared after the leave");
  } finally {
    releaseRecent?.();
    stopLogPersistence();
    clearLog();
  }
});

Deno.test("leaveVault - cancels armed 2s log timer when revoke succeeds so file is not recreated", async () => {
  const files = new Map<string, Uint8Array>();
  const host = makeHost(files);
  host.pluginSettings.serverUrl = "https://geode.example";
  const time = new FakeTime(1_700_000_000_000);
  setHttpImpl(() => Promise.resolve({ status: 200, text: "{}" }));
  clearLog();
  try {
    await startLogPersistence({
      read: () => Promise.resolve(files.get(RECENT_LOG_FILE) ?? null),
      write: (bytes) => writePluginDataFile(host, RECENT_LOG_FILE, bytes),
    });
    log.info("pending info before leave");

    let done = false;
    const leaveDone = leaveVault(host).then(() => {
      done = true;
    });
    while (!done) {
      await time.runMicrotasks();
      if (!done) await time.tickAsync(1);
    }
    await leaveDone;

    assertEquals(files.has(RECENT_LOG_FILE), false);
    await time.tickAsync(3_000);
    assertEquals(
      files.has(RECENT_LOG_FILE),
      false,
      "cancelled 2s timer must not recreate recent-log.jsonl after leave",
    );
  } finally {
    setHttpImpl(fetchHttp);
    stopLogPersistence();
    clearLog();
    time.restore();
  }
});
