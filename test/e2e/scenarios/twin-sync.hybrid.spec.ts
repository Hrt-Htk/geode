// #132: phone <-> twin live sync in the hybrid suite.
import { expect, test } from "@playwright/test";
import { rm } from "node:fs/promises";
import path from "node:path";
import { TEST_ARGON2_PARAMS } from "../fixtures/obsidian";
import { connectPhone } from "../fixtures/phone-obsidian";
import { useRemoteServer } from "../fixtures/phone-server";
import {
  launchTwin,
  type TwinInstance,
  waitForTwinFile,
  waitForTwinLive,
  waitForTwinMissing,
  writeTwinFile,
} from "../fixtures/twin";
import { PhoneDevice } from "../helpers/device-abstraction";
import { readVaultFile } from "../helpers/editor";
import { commitPath, upsertVaultFile, waitForUnlocked } from "../helpers/geode";
import {
  waitForFileInExplorer,
  waitForFileMissingInExplorer,
  waitForStatusBar,
} from "../helpers/waits";

const PASSPHRASE = "twin-hybrid-passphrase";

test("twin hybrid: create, modify, and delete converge both ways with phone", async () => {
  test.skip(process.env.GEODE_PHONE !== "1", "requires connected phone (GEODE_PHONE=1)");
  test.slow();

  const server = await useRemoteServer();
  let phone: PhoneDevice | null = null;
  let twin: TwinInstance | null = null;

  try {
    const phoneCreds = await server.mintToken("device-phone");
    await server.registerVerifier(phoneCreds.token, PASSPHRASE, TEST_ARGON2_PARAMS);

    phone = new PhoneDevice(
      await connectPhone({
        geodeSettings: {
          serverUrl: server.url,
          vaultId: server.vaultId,
          deviceId: phoneCreds.deviceId,
          deviceToken: phoneCreds.token,
          salt: server.salt,
          syncObsidianConfig: false,
        },
      }),
    );
    await phone.eval(
      `await app.plugins.plugins.geode.unlockVault(${JSON.stringify(PASSPHRASE)})`,
    );
    await waitForUnlocked(phone);
    await waitForStatusBar(phone, "Geode: synced", 60_000);

    twin = await launchTwin({ server, passphrase: PASSPHRASE, deviceName: "twin-hybrid" });
    await waitForTwinLive(twin);

    const phonePath = "notes/from-phone.md";
    await upsertVaultFile(phone, phonePath, "# From Phone\nhello\n");
    await commitPath(phone, phonePath);
    await waitForTwinFile(twin.twinDir, phonePath, "# From Phone\nhello\n", 60_000);

    await upsertVaultFile(phone, phonePath, "# From Phone\nupdated\n");
    await commitPath(phone, phonePath);
    await waitForTwinFile(twin.twinDir, phonePath, "# From Phone\nupdated\n", 60_000);

    await phone.eval(`
      const f = app.vault.getAbstractFileByPath(${JSON.stringify(phonePath)});
      if (!f) throw new Error("expected file to delete: " + ${JSON.stringify(phonePath)});
      await app.vault.delete(f);
      return true;
    `);
    await commitPath(phone, phonePath, "delete");
    await waitForTwinMissing(twin.twinDir, phonePath, 60_000);

    const twinPath = "notes/from-twin.md";
    await writeTwinFile(twin.twinDir, twinPath, "# From Twin\nhello\n");
    await waitForFileInExplorer(phone, twinPath, 60_000);
    await expect
      .poll(() => readVaultFile(phone, twinPath), { timeout: 30_000 })
      .toBe("# From Twin\nhello\n");

    await writeTwinFile(twin.twinDir, twinPath, "# From Twin\nupdated\n");
    await expect
      .poll(() => readVaultFile(phone, twinPath), { timeout: 30_000 })
      .toBe("# From Twin\nupdated\n");

    await rm(path.join(twin.twinDir, ...twinPath.split("/")));
    await waitForFileMissingInExplorer(phone, twinPath, 60_000);
    expect(await phone.consoleErrors()).toEqual([]);
    await twin.stopWatch(0);
  } finally {
    await Promise.allSettled([twin?.close(), phone?.close(), server.stop()]);
  }
});
