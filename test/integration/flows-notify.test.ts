import { assert, assertEquals } from "@std/assert";
import { openDb } from "../../server/db.ts";
import { blobRoutes } from "../../server/blob-routes.ts";
import { vaultRoutes } from "../../server/routes.ts";
import { createVaultFlow, joinWithAdminFlow } from "../../plugin/sync/flows.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../plugin/plumbing/settings-types.ts";
import { rejoinFailedNotice, rejoinResultText } from "../../plugin/ui/setup-wizard-logic.ts";
import type { RejoinBackup } from "../../plugin/sync/rejoin.ts";
import { makeTempDataDir, removeTempDir } from "../helpers/temp-dir.ts";
import { serveOnPortZero } from "../helpers/port.ts";

const ADMIN_TOKEN = "test-admin-token-12345";
const PASSPHRASE = "correct horse battery staple";

type Notice = { message: string; timeoutMs?: number };

type RejoinBehavior = {
  detectRejoin?: boolean;
  rebuild?: () => Promise<RejoinBackup | null>;
};

function makeHost(notices: Notice[], rejoin: RejoinBehavior = {}) {
  return {
    pluginSettings: { ...DEFAULT_SETTINGS } as PluginSettings,
    keys: null,
    isUnlocked: false,
    saveSettings: () => Promise.resolve(),
    restartUnlockedSession: () => Promise.resolve(),
    detectRejoin: () => Promise.resolve(rejoin.detectRejoin ?? false),
    beginRejoinRebuild: (): Promise<RejoinBackup | null> =>
      rejoin.rebuild ? rejoin.rebuild() : Promise.resolve(null),
    notify(message: string, timeoutMs?: number): void {
      notices.push({ message, timeoutMs });
    },
  };
}

async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
  const dataDir = makeTempDataDir();
  const db = openDb(dataDir);
  const blobHandler = blobRoutes(dataDir, db);
  const vaultHandler = vaultRoutes(db, ADMIN_TOKEN, dataDir);
  const { port, shutdown, finished } = serveOnPortZero(
    (req) => blobHandler(req).then((r) => (r.status === 404 ? vaultHandler(req) : r)),
  );
  try {
    await fn(`http://localhost:${port}`);
  } finally {
    await shutdown();
    await finished;
    db.close();
    removeTempDir(dataDir);
  }
}

function createOpts(base: string, vaultName: string) {
  return {
    serverUrl: base,
    adminToken: ADMIN_TOKEN,
    vaultName,
    deviceName: "test-device",
    passphrase: PASSPHRASE,
  };
}

Deno.test({
  name: "flows - createVaultFlow reports the created vault through the host notify",
  async fn() {
    await withServer(async (base) => {
      const notices: Notice[] = [];
      const host = makeHost(notices);
      await createVaultFlow(host, createOpts(base, "vault-create"));
      assertEquals(notices, [{ message: "Geode: vault created", timeoutMs: undefined }]);
      assert(host.isUnlocked);
    });
  },
});

Deno.test({
  name: "flows - joinWithAdminFlow reports the joined vault through the host notify",
  async fn() {
    await withServer(async (base) => {
      const creatorNotices: Notice[] = [];
      const creator = makeHost(creatorNotices);
      await createVaultFlow(creator, createOpts(base, "vault-join"));

      const notices: Notice[] = [];
      const joiner = makeHost(notices);
      await joinWithAdminFlow(joiner, {
        serverUrl: base,
        adminToken: ADMIN_TOKEN,
        vaultId: creator.pluginSettings.vaultId,
        deviceName: "second-device",
        passphrase: PASSPHRASE,
      });
      assertEquals(notices, [{ message: "Geode: joined vault", timeoutMs: undefined }]);
    });
  },
});

Deno.test({
  name: "flows - a failed rejoin rebuild notifies the paused-sync message with the 15 s timeout",
  async fn() {
    await withServer(async (base) => {
      const creatorNotices: Notice[] = [];
      const creator = makeHost(creatorNotices);
      await createVaultFlow(creator, createOpts(base, "vault-rejoin-fail"));

      const notices: Notice[] = [];
      const joiner = makeHost(notices, {
        detectRejoin: true,
        rebuild: () => Promise.reject(new Error("rebuild failed")),
      });
      let threw = false;
      try {
        await joinWithAdminFlow(joiner, {
          serverUrl: base,
          adminToken: ADMIN_TOKEN,
          vaultId: creator.pluginSettings.vaultId,
          deviceName: "rejoin-device",
          passphrase: PASSPHRASE,
        });
      } catch {
        threw = true;
      }
      assert(threw, "the rebuild error must propagate");
      assertEquals(notices, [{ message: rejoinFailedNotice(), timeoutMs: 15000 }]);
    });
  },
});

Deno.test({
  name: "flows - a completed rejoin rebuild reports the kept files through the host notify",
  async fn() {
    await withServer(async (base) => {
      const creatorNotices: Notice[] = [];
      const creator = makeHost(creatorNotices);
      await createVaultFlow(creator, createOpts(base, "vault-rejoin-ok"));

      const notices: Notice[] = [];
      const joiner = makeHost(notices, {
        detectRejoin: true,
        rebuild: () => Promise.resolve({ count: 2, folder: "Geode backup/test" }),
      });
      const { rejoin } = await joinWithAdminFlow(joiner, {
        serverUrl: base,
        adminToken: ADMIN_TOKEN,
        vaultId: creator.pluginSettings.vaultId,
        deviceName: "rejoin-device",
        passphrase: PASSPHRASE,
      });
      assert(rejoin);
      assertEquals(notices, [
        { message: "Geode: joined vault", timeoutMs: undefined },
        { message: rejoinResultText(2, "Geode backup/test"), timeoutMs: undefined },
      ]);
    });
  },
});
