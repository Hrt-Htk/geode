import { expect, test } from "@playwright/test";
import { connectPhone } from "../fixtures/phone-obsidian";
import { TEST_ARGON2_PARAMS } from "../fixtures/obsidian";
import { useRemoteServer } from "../fixtures/phone-server";
import { readGeodeStatusBar } from "../helpers/waits";
import { computeVerifier } from "../helpers/verifier";
import { dismissModals } from "../helpers/mobile-ui";
import { expectFits } from "../helpers/fit";
import { shotPath } from "../helpers/shots";

// #143 on-device: unloading (disable or reload) while locked closes the startup PassphraseModal.

const PASSPHRASE = "passphrase-unload-phone";
const MODAL_SEL = '.modal:has([data-testid="geode-passphrase-input"])';

async function reloadGeode(
  obsidian: Awaited<ReturnType<typeof connectPhone>>,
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

async function clearNotices(
  obsidian: Awaited<ReturnType<typeof connectPhone>>,
): Promise<void> {
  await obsidian.eval(
    `document.querySelectorAll(".notice").forEach((n) => n.remove()); return true;`,
  );
}

test("passphrase modal closes on plugin reload and disable while locked", async () => {
  test.skip(process.env.GEODE_PHONE !== "1", "requires connected phone (GEODE_PHONE=1)");
  test.slow();

  const server = await useRemoteServer();
  const device = await server.mintToken("passphrase-modal-unload-phone");
  const verifier = await computeVerifier(
    PASSPHRASE,
    server.salt,
    { ops: TEST_ARGON2_PARAMS.ops, mem: TEST_ARGON2_PARAMS.mem },
  );

  const obsidian = await connectPhone({
    geodeSettings: {
      serverUrl: server.url,
      vaultId: server.vaultId,
      deviceId: device.deviceId,
      deviceToken: device.token,
      salt: server.salt,
      verifier,
      argon2Params: TEST_ARGON2_PARAMS,
    },
  });

  try {
    await expect.poll(
      async () => await readGeodeStatusBar(obsidian.win),
      { timeout: 30_000 },
    ).toBe("Geode: locked");

    const modals = obsidian.win.locator(MODAL_SEL);
    await reloadGeode(obsidian);
    await expect(modals).toHaveCount(1, { timeout: 10_000 });
    await expect(modals.first()).toBeVisible();

    await reloadGeode(obsidian);
    await expect(modals.first()).toBeVisible({ timeout: 10_000 });
    await clearNotices(obsidian);
    await obsidian.screenshot(shotPath("after-reload.png"));
    await expect(modals).toHaveCount(1);
    await expectFits(modals.first());

    await obsidian.eval(`await app.plugins.disablePlugin("geode"); return true;`);
    await expect(modals).toHaveCount(0, { timeout: 10_000 });
    await clearNotices(obsidian);
    await obsidian.screenshot(shotPath("after-disable.png"));

    expect(await obsidian.consoleErrors()).toEqual([]);
  } finally {
    await obsidian.eval(
      `if (!app.plugins.plugins.geode) await app.plugins.enablePlugin("geode"); return true;`,
    ).catch(() => {});
    await dismissModals(obsidian).catch(() => {});
    await obsidian.close();
    await server.stop().catch(() => {});
  }
});
