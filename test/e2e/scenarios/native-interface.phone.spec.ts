import { spawnSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { connectPhone } from "../fixtures/phone-obsidian";
import { useRemoteServer } from "../fixtures/phone-server";
import { waitForPluginLoaded } from "../helpers/geode";
import { dismissModals } from "../helpers/mobile-ui";
import { shotPath } from "../helpers/shots";
import { waitForStatusBar } from "../helpers/waits";

// The other phone specs run with Obsidian 1.16's Native interface off. These cover what users have:
// a menu drawn by Android, and Settings (with every window opened from it) in its own document.

type Phone = Awaited<ReturnType<typeof connectPhone>>;

function adb(...args: string[]): string {
  const result = spawnSync(process.env.ADB_PATH || "adb", args, {
    encoding: "utf-8",
    timeout: 20_000,
  });
  if (result.status !== 0) throw new Error(`adb ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** Tap what Android shows under this label: a native button, menu item or web element. */
async function tapLabel(label: RegExp): Promise<void> {
  await expect(() => {
    const nodes = adb("exec-out", "uiautomator", "dump", "--windows", "/dev/tty").split("<node ");
    const node = nodes.find((n) =>
      [...n.matchAll(/ ?(?:text|content-desc)="([^"]+)"/g)].some((m) => label.test(m[1]))
    );
    const b = node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)?.slice(1).map(Number);
    if (!b) throw new Error(`not on screen: ${label}`);
    adb("shell", "input", "tap", `${(b[0] + b[2]) >> 1}`, `${(b[1] + b[3]) >> 1}`);
  }).toPass({ timeout: 20_000 });
}

/** Titles of the open windows, and whether each sits in the same document as Settings. */
async function openWindows(obsidian: Phone): Promise<{ title: string; inSettings: boolean }[]> {
  return await obsidian.eval(`(() => {
    const settings = app.plugins.plugins.geode.settingTab.containerEl.ownerDocument;
    return [...new Set([document, settings])].flatMap((doc) =>
      [...doc.querySelectorAll(".modal-container .modal:not(.mod-settings)")].map((m) => ({
        title: (m.querySelector(".modal-title, h2")?.textContent ?? "").trim(),
        inSettings: doc === settings && doc !== document,
      })));
  })()`);
}

async function clickInSettings(obsidian: Phone, testid: string): Promise<void> {
  const selector = JSON.stringify(`[data-testid="${testid}"]`);
  await expect.poll(async () =>
    await obsidian.eval<boolean>(`(() => {
      const el = app.plugins.plugins.geode.settingTab.containerEl.querySelector(${selector});
      if (!el?.isConnected || !el.getClientRects().length) return false;
      el.click();
      return true;
    })()`), { timeout: 15_000 }).toBe(true);
}

/** Close the windows over Settings, then Settings: the next spec shares the app. */
async function closeSettings(obsidian: Phone): Promise<void> {
  await obsidian.eval(`(() => {
    const doc = app.plugins.plugins.geode.settingTab.containerEl.ownerDocument;
    doc.querySelectorAll(".modal:not(.mod-settings) .modal-header-button").forEach((b) => b.click());
    app.setting.close();
    return true;
  })()`);
}

test("native interface: icon, menu, Geode settings and the Devices window", async () => {
  test.skip(process.env.GEODE_PHONE !== "1", "requires connected phone (GEODE_PHONE=1)");
  test.slow();

  const server = await useRemoteServer();
  const device = await server.mintToken("native-interface");
  const obsidian = await connectPhone({
    geodeSettings: {
      serverUrl: server.url,
      vaultId: server.vaultId,
      deviceId: device.deviceId,
      deviceToken: device.token,
      salt: server.salt,
    },
    nativeInterface: true,
  });

  try {
    await obsidian.eval(`await app.plugins.plugins.geode.unlockVault("native-interface-pass")`);
    await waitForStatusBar(obsidian.win, "Geode: synced", 60_000);
    await dismissModals(obsidian);

    await tapLabel(/^Geode: synced/);
    await tapLabel(/^Geode settings$/);
    await clickInSettings(obsidian, "geode-settings-devices-manage");
    await expect.poll(() => openWindows(obsidian)).toEqual([
      { title: "Devices", inSettings: true },
    ]);
    await obsidian.screenshot(shotPath("native-devices.png"));
    expect(await obsidian.consoleErrors()).toEqual([]);
  } finally {
    await closeSettings(obsidian);
    await obsidian.close();
    await server.stop();
  }
});

test("native interface: the setup wizard opens over Settings", async () => {
  test.skip(process.env.GEODE_PHONE !== "1", "requires connected phone (GEODE_PHONE=1)");
  test.slow();

  const obsidian = await connectPhone({
    geodeSettings: { serverUrl: "", vaultId: "", deviceId: "", deviceToken: "", salt: "" },
    nativeInterface: true,
  });

  try {
    await waitForPluginLoaded(obsidian);
    await dismissModals(obsidian);
    await obsidian.eval(`app.setting.open(); app.setting.openTabById("geode"); return true;`);
    await clickInSettings(obsidian, "geode-settings-run-wizard");
    await expect.poll(() => openWindows(obsidian)).toEqual([
      { title: "Set up Geode", inSettings: true },
    ]);
    await obsidian.screenshot(shotPath("native-wizard.png"));
  } finally {
    await closeSettings(obsidian);
    await obsidian.close();
  }
});
