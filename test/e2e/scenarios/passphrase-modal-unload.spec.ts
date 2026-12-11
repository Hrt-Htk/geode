import { expect, test } from "@playwright/test";
import { launchObsidian, TEST_ARGON2_PARAMS } from "../fixtures/obsidian";
import { startServer } from "../fixtures/server";
import { readGeodeStatusBar } from "../helpers/waits";
import { computeVerifier } from "../helpers/verifier";
import { shotPath } from "../helpers/shots";

// #143: unloading (disable or reload) while locked closes the startup PassphraseModal.

const PASSPHRASE = "passphrase-unload-test";
const MODAL_SEL = '.modal:has([data-testid="geode-passphrase-input"])';

async function reloadGeode(
  obsidian: Awaited<ReturnType<typeof launchObsidian>>,
): Promise<void> {
  await obsidian.eval(`(async () => {
    await app.plugins.disablePlugin("geode");
    await app.plugins.enablePlugin("geode");
    return true;
  })()`);
  await expect.poll(
    async () => await readGeodeStatusBar(obsidian.win),
    { timeout: 30_000 },
  ).toBe("Geode: locked");
  // Let showStartupModal()'s async tryCachedKeys() settle before counting modals.
  await new Promise((r) => setTimeout(r, 500));
}

test("passphrase modal closes on plugin reload and disable while locked", async () => {
  test.slow();

  const server = await startServer();
  const device = await server.mintToken("passphrase-modal-unload");
  const verifier = await computeVerifier(
    PASSPHRASE,
    server.salt,
    { ops: TEST_ARGON2_PARAMS.ops, mem: TEST_ARGON2_PARAMS.mem },
  );

  const obsidian = await launchObsidian({
    geodeSettings: {
      serverUrl: server.url,
      vaultId: server.vaultId,
      deviceId: device.deviceId,
      deviceToken: device.token,
      salt: server.salt,
      verifier,
      argon2Params: TEST_ARGON2_PARAMS,
    },
    keepStartupModal: true,
  });

  try {
    await expect.poll(
      async () => await readGeodeStatusBar(obsidian.win),
      { timeout: 30_000 },
    ).toBe("Geode: locked");
    await obsidian.eval(`app.setting?.close?.(); return true;`);

    const modals = obsidian.win.locator(MODAL_SEL);
    await expect(modals).toHaveCount(1, { timeout: 10_000 });
    await expect(modals.first()).toBeVisible();

    await reloadGeode(obsidian);
    await expect(modals.first()).toBeVisible({ timeout: 10_000 });
    await obsidian.win.screenshot({ path: shotPath("after-reload.png") });
    await expect(modals).toHaveCount(1);

    await obsidian.eval(`await app.plugins.disablePlugin("geode"); return true;`);
    await expect(modals).toHaveCount(0, { timeout: 10_000 });
    await obsidian.win.screenshot({ path: shotPath("after-disable.png") });

    expect(obsidian.consoleErrors()).toEqual([]);
  } finally {
    await obsidian.close();
    await server.stop().catch(() => {});
  }
});
