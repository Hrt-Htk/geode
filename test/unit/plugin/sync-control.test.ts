// #145: unit tests for shared obsidian-free sync control (pause, resume, resync, rejoin).

import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  pauseSync,
  resumeSync,
  runRejoinRebuild,
  runResyncFromScratch,
  type SyncControlHost,
} from "../../../plugin/plumbing/sync-control.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";
import type { StateDB } from "../../../plugin/plumbing/state.ts";
import { serveOnPortZero } from "../../helpers/port.ts";

const realWebSocket = globalThis.WebSocket;

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  binaryType = "arraybuffer";
  constructor(_url: string) {
    super();
    FakeWebSocket.instances.push(this);
  }
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

type HostHarness = {
  host: SyncControlHost;
  events: string[];
  settings: PluginSettings;
};

function makeHost(overrides: Partial<PluginSettings> = {}, withRuntime = true): HostHarness {
  const settings: PluginSettings = {
    ...structuredClone(DEFAULT_SETTINGS),
    serverUrl: "http://127.0.0.1:1",
    vaultId: "vault-1",
    deviceId: "dev-1",
    deviceToken: "tok-1",
    ...overrides,
  };
  const events: string[] = [];
  const state = {
    getSyncCursor: () => 5,
    close: () => {},
    drainCursorWrites: () => Promise.resolve(),
  } as unknown as StateDB;

  const host = {
    keys: { enc_key: new Uint8Array(32), mac_key: new Uint8Array(32) } as unknown,
    pluginSettings: settings,
    manifest: { version: "1.0.0" },
    syncEpoch: 0,
    isUnlocked: true,
    lastBackupAt: 0,
    blockedNoticeShown: false,
    rekeyCursor: null,
    rekeyElsewhere: false,
    settingTab: null,
    deferredStartCleanup: null,
    activity: null,
    state: withRuntime ? state : null,
    transport: withRuntime
      ? ({
        start: () => events.push("transport.start"),
        stop: () => events.push("transport.stop"),
        isLive: () => false,
        isBlocked: () => false,
      } as unknown as SyncControlHost["transport"])
      : null,
    syncManager: withRuntime
      ? ({
        pause: () => events.push("syncManager.pause"),
        resume: () => events.push("syncManager.resume"),
        stop: () => events.push("syncManager.stop"),
      } as unknown as SyncControlHost["syncManager"])
      : null,
    eventHandler: null,
    statusBar: withRuntime
      ? ({
        setPausedAt: (ts: number) => events.push(`statusBar.setPausedAt:${ts}`),
        clearOffline: () => events.push("statusBar.clearOffline"),
        updateState: () => {},
        updatePending: () => {},
        updateDirty: () => {},
        setVersionStatus: () => {},
        setStoppedResync: () => {},
        setMassDeleteHold: () => {},
      } as unknown as SyncControlHost["statusBar"])
      : null,
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: {
          readBinary: () => Promise.reject(new Error("no state file")),
          writeBinary: () => Promise.resolve(),
          rename: () => Promise.resolve(),
          remove: () => Promise.resolve(),
          list: () => Promise.resolve({ files: [], folders: [] }),
          stat: () => Promise.resolve(null),
        },
        getAllLoadedFiles: () => [],
      },
      workspace: { onLayoutReady: () => {} },
      saveLocalStorage: () => {},
      loadLocalStorage: () => null,
    },
    pluginDataPath: (name: string) => `.obsidian/plugins/geode/${name}`,
    saveSettings: () => {
      events.push(`saveSettings:pauseAt=${settings.pauseAt}`);
      return Promise.resolve();
    },
    restartUnlockedSession: () => {
      events.push("restartUnlockedSession");
      return Promise.resolve();
    },
    setSyncingProgress: () => {},
    onVaultNameResolved: () => {},
    onHelloRekey: () => {},
    onBlocked: () => {},
    onMassDeleteHold: () => {},
    onServerVersion: () => {},
    onSyncCycleClean: () => {},
    notify: () => {},
    isMobile: false,
  } as unknown as SyncControlHost;

  return { host, events, settings };
}

Deno.test("sync-control - pauseSync persists pauseAt, stops session, and is idempotent", async () => {
  const { host, events, settings } = makeHost({ pauseAt: 0 });
  const first = await pauseSync(host);
  assertEquals(first, true);
  assert(settings.pauseAt > 0);
  assertEquals(events, [
    `saveSettings:pauseAt=${settings.pauseAt}`,
    "transport.stop",
    "syncManager.pause",
    `statusBar.setPausedAt:${settings.pauseAt}`,
  ]);

  const savedTs = settings.pauseAt;
  events.length = 0;
  const second = await pauseSync(host);
  assertEquals(second, false);
  assertEquals(settings.pauseAt, savedTs);
  assertEquals(events, []);

  // Null-safe for headless host with no live session or statusBar
  const headless = makeHost({ pauseAt: 0 }, false);
  assertEquals(await pauseSync(headless.host), true);
  assert(headless.settings.pauseAt > 0);
});

Deno.test("sync-control - resumeSync is idempotent, clears pauseAt, and keeps hold gated", async () => {
  const idle = makeHost({ pauseAt: 0 });
  assertEquals(await resumeSync(idle.host), { status: "not-paused" });
  assertEquals(idle.events, []);

  const paused = makeHost({ pauseAt: 12345 });
  assertEquals(await resumeSync(paused.host), { status: "resumed", backup: null });
  assertEquals(paused.settings.pauseAt, 0);
  assertEquals(paused.events, [
    "saveSettings:pauseAt=0",
    "syncManager.resume",
    "statusBar.clearOffline",
    "transport.start",
    "statusBar.setPausedAt:0",
  ]);

  const held = makeHost({
    pauseAt: 12345,
    massDeleteHold: { files: [{ path: "a.md", mtime: 1 }], totalTracked: 1, detectedAt: 1 },
  });
  assertEquals(await resumeSync(held.host), { status: "resumed", backup: null });
  assertEquals(held.settings.pauseAt, 0);
  assertEquals(held.events, [
    "saveSettings:pauseAt=0",
    "syncManager.resume",
    "statusBar.setPausedAt:0",
  ]);
});

Deno.test("sync-control - resumeSync on rejoinIncomplete keeps pauseAt until rebuild succeeds", async () => {
  const { port, shutdown } = serveOnPortZero((req) => {
    if (req.url.includes("/heads")) {
      return new Response("internal error", { status: 500 });
    }
    return new Response("not found", { status: 404 });
  });
  FakeWebSocket.instances = [];
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    const { host, settings, events } = makeHost({
      serverUrl: `http://127.0.0.1:${port}`,
      pauseAt: 999,
      rejoinIncomplete: true,
    });
    await assertRejects(() => resumeSync(host), Error);
    assert(!events.includes("saveSettings:pauseAt=0"), "must not clear pauseAt before rejoin");
    assert(settings.pauseAt > 0, "failed rejoin must keep pauseAt set");
    assertEquals(settings.rejoinIncomplete, true);
    assert(
      events.some((e) => e.startsWith("statusBar.setPausedAt:") && !e.endsWith(":0")),
      "restores paused status bar on rejoin failure",
    );

    const locked = makeHost({
      serverUrl: `http://127.0.0.1:${port}`,
      pauseAt: 999,
      rejoinIncomplete: true,
    });
    locked.host.keys = null;
    await assertRejects(
      () => resumeSync(locked.host),
      Error,
      "vault must be unlocked before resync",
    );
    assertEquals(locked.settings.pauseAt, 999);
    assertEquals(locked.settings.rejoinIncomplete, true);
    assert(!locked.events.includes("saveSettings:pauseAt=0"));
  } finally {
    globalThis.WebSocket = realWebSocket;
    await shutdown();
  }
});

Deno.test("sync-control - runResyncFromScratch checks unlock and rebuilds cleanly", async () => {
  const locked = makeHost({});
  locked.host.keys = null;
  await assertRejects(
    () => runResyncFromScratch(locked.host),
    Error,
    "vault must be unlocked before resync",
  );

  const { port, shutdown } = serveOnPortZero((req) => {
    if (req.url.includes("/heads")) {
      return new Response("");
    }
    return new Response("not found", { status: 404 });
  });
  FakeWebSocket.instances = [];
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    const { host } = makeHost({ serverUrl: `http://127.0.0.1:${port}` });
    const res = await runResyncFromScratch(host);
    assertEquals(res, {
      totalHeads: 0,
      appliedFiles: 0,
      deletedFiles: 0,
      latestSeq: 0,
      backup: null,
    });
  } finally {
    globalThis.WebSocket = realWebSocket;
    await shutdown();
  }
});

Deno.test("sync-control - runRejoinRebuild stops transport and preserves user pauseAt", async () => {
  const { port, shutdown } = serveOnPortZero((req) => {
    if (req.url.includes("/heads")) {
      return new Response("");
    }
    return new Response("not found", { status: 404 });
  });
  FakeWebSocket.instances = [];
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    const { host, settings, events } = makeHost({
      serverUrl: `http://127.0.0.1:${port}`,
      pauseAt: 555,
      rejoinIncomplete: false,
    });
    const backup = await runRejoinRebuild(host);
    assertEquals(backup, null);
    assertEquals(settings.pauseAt, 555, "user pause survives rejoin");
    assertEquals(FakeWebSocket.instances.length, 1);
    assertEquals(FakeWebSocket.instances[0].readyState, FakeWebSocket.CLOSED);
    assert(events.includes("statusBar.setPausedAt:555"));
  } finally {
    globalThis.WebSocket = realWebSocket;
    await shutdown();
  }
});
