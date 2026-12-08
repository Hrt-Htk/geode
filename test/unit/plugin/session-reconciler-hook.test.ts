// #130: unit test verifying SyncSessionHost.onReconcilerStarted fires after startReconciler.

import { assertEquals } from "@std/assert";
import {
  disposeSession,
  startUnlockedSession,
  type SyncSessionHost,
} from "../../../plugin/session.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";
import type { VaultKeys } from "../../../core/crypto.ts";

const realWebSocket = globalThis.WebSocket;

class FakeWebSocket extends EventTarget {
  readyState = 0;
  binaryType = "arraybuffer";
  constructor(_url: string, _protocols?: string | string[]) {
    super();
    setTimeout(() => {
      if (this.readyState === 3) return;
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }, 0);
  }
  send(data: string | ArrayBufferLike): void {
    if (typeof data !== "string") return;
    const msg = JSON.parse(data) as { type: string };
    if (msg.type === "client_hello") {
      setTimeout(() => {
        if (this.readyState === 3) return;
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({ type: "server_hello_ack", seq: 0 }),
          }),
        );
      }, 0);
    }
  }
  close(): void {
    this.readyState = 3;
  }
}

Deno.test({
  name: "session-reconciler-hook - fires onReconcilerStarted after startReconciler on live",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    try {
      let called = 0;
      let resolved: () => void;
      const done = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timed out waiting for onReconcilerStarted")),
          1000,
        );
        resolved = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      const files = new Map<string, Uint8Array>();
      const vault = {
        on: () => {},
        off: () => {},
        configDir: ".obsidian",
        getAllLoadedFiles: () => [],
        adapter: {
          readBinary: (p: string) => {
            const b = files.get(p);
            if (!b) throw new Error(`missing: ${p}`);
            return b;
          },
          writeBinary: (p: string, d: Uint8Array) => {
            files.set(p, d);
          },
          rename: (f: string, t: string) => {
            const b = files.get(f);
            if (b) files.set(t, b);
            files.delete(f);
          },
          remove: (p: string) => {
            files.delete(p);
          },
        },
      };
      const settings: PluginSettings = {
        ...DEFAULT_SETTINGS,
        serverUrl: "http://127.0.0.1:1",
        vaultId: "v1",
        deviceId: "d1",
        deviceToken: "tok",
        salt: "c2FsdA==",
      };
      const host: SyncSessionHost = {
        keys: {} as VaultKeys,
        pluginSettings: settings,
        syncEpoch: 0,
        manifest: { version: "0.0.0-test" },
        app: {
          vault: vault as unknown as SyncSessionHost["app"]["vault"],
          workspace: { onLayoutReady: (cb: () => void) => cb() },
        },
        pluginDataPath: (name: string) => `data/${name}`,
        statusBar: null,
        setSyncingProgress: () => {},
        transport: null,
        syncManager: null,
        state: null,
        eventHandler: null,
        deferredStartCleanup: null,
        activity: null,
        onVaultNameResolved: () => {},
        onHelloRekey: () => {},
        onBlocked: () => {},
        onMassDeleteHold: () => {},
        onServerVersion: () => {},
        onSyncCycleClean: () => {},
        onReconcilerStarted: () => {
          called++;
          resolved();
        },
        saveSettings: () => Promise.resolve(),
        notify: () => {},
        isMobile: false,
      };
      await startUnlockedSession(host);
      await done;
      assertEquals(called, 1);
      disposeSession(host);
    } finally {
      globalThis.WebSocket = realWebSocket;
    }
  },
});
