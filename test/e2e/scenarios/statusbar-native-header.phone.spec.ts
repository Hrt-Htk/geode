import { expect, test } from "@playwright/test";
import { connectPhone } from "../fixtures/phone-obsidian";
import { useRemoteServer } from "../fixtures/phone-server";
import { dismissModals } from "../helpers/mobile-ui";
import { shotPath } from "../helpers/shots";
import { waitForStatusBar } from "../helpers/waits";

// With Native interface on, Obsidian hides `.view-actions` and draws its own header buttons:
// the Geode button must be visible and clear of them, not merely present in the page.

type Phone = Awaited<ReturnType<typeof connectPhone>>;

async function readIcon(obsidian: Phone) {
  return await obsidian.eval<
    { native: boolean; visible: boolean; ok: boolean; right: number; nativeLeft: number }
  >(`(() => {
    const el = document.querySelector('[data-testid="geode-mobile-status"]');
    const nativeWidth = parseFloat(
      getComputedStyle(document.body).getPropertyValue("--native-header-actions-width"),
    ) || 0;
    return {
      native: document.body.classList.contains("has-native-chrome"),
      visible: el.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
      ok: el.classList.contains("geode-statusbar-ok"),
      right: el.getBoundingClientRect().right,
      nativeLeft: window.innerWidth - nativeWidth,
    };
  })()`);
}

async function setNativeInterface(obsidian: Phone, on: boolean): Promise<void> {
  await obsidian.eval(
    `(() => { app.vault.setConfig("mobileNativeInterface", ${on}); return true; })()`,
  );
  await expect.poll(async () => (await readIcon(obsidian)).native).toBe(on);
}

test("status icon is visible beside the native header buttons", async () => {
  test.skip(process.env.GEODE_PHONE !== "1", "requires connected phone (GEODE_PHONE=1)");
  test.slow();

  const server = await useRemoteServer();
  const device = await server.mintToken("native-header");
  const obsidian = await connectPhone({
    geodeSettings: {
      serverUrl: server.url,
      vaultId: server.vaultId,
      deviceId: device.deviceId,
      deviceToken: device.token,
      salt: server.salt,
    },
  });

  try {
    await obsidian.eval(`await app.plugins.plugins.geode.unlockVault("native-header-passphrase")`);
    await waitForStatusBar(obsidian.win, "Geode: synced", 60_000);
    await dismissModals(obsidian);
    await setNativeInterface(obsidian, true);

    await obsidian.eval(`(async () => {
      const file = await app.vault.create("Weekly planning notes.md", "- [ ] Build the raised bed");
      await app.workspace.getLeaf(false).openFile(file);
      return true;
    })()`);
    await waitForStatusBar(obsidian.win, "Geode: synced", 30_000);

    await expect.poll(async () => await readIcon(obsidian)).toMatchObject({
      visible: true,
      ok: true,
    });
    const icon = await readIcon(obsidian);
    expect(icon.right).toBeLessThanOrEqual(icon.nativeLeft);
    await obsidian.screenshot(shotPath("native-on.png"));

    await setNativeInterface(obsidian, false);
    expect(await readIcon(obsidian)).toMatchObject({ visible: true, ok: true });
    await obsidian.screenshot(shotPath("native-off.png"));

    await setNativeInterface(obsidian, true);
    await server.stop();
    await waitForStatusBar(obsidian.win, "Geode: offline", 60_000);
    expect(await readIcon(obsidian)).toMatchObject({ visible: true, ok: false });
    await obsidian.screenshot(shotPath("native-offline.png"));
  } finally {
    await setNativeInterface(obsidian, true).catch(() => {});
    await obsidian.close();
    await server.stop().catch(() => {});
  }
});
