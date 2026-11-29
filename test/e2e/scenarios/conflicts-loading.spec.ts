import { expect, test } from "@playwright/test";
import { launchObsidian } from "../fixtures/obsidian";
import { startServer } from "../fixtures/server";
import { waitForUnlocked } from "../helpers/geode";
import { shotPath } from "../helpers/shots";
import { waitForStatusBar } from "../helpers/waits";

// #96: Conflicts list never waits on the server; binary cards and Review header
// keys show a loading indicator until the server answers or falls back to
// "Another device".

const PASSPHRASE = "conflicts-loading-pass";
const DEVICE_NAME = "Laptop A";
const NOTE_PATH = "Notes/plan.md";
const NOTE_CONFLICT = "Notes/plan (conflict Laptop B 2026-10-21 1405).md";
const IMG_PATH = "Attachments/photo.png";
const IMG_CONFLICT = "Attachments/photo (conflict Laptop B 2026-10-21 1405).png";
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("conflicts loading: rows render from disk while server enriches cards and review", async () => {
  test.slow();
  const server = await startServer();
  const device = await server.mintToken(DEVICE_NAME);
  const obsidian = await launchObsidian({
    geodeSettings: {
      serverUrl: server.url,
      vaultId: server.vaultId,
      deviceId: device.deviceId,
      deviceToken: device.token,
      salt: server.salt,
      deviceName: DEVICE_NAME,
    },
    unlockPassphrase: PASSPHRASE,
  });

  try {
    await waitForUnlocked(obsidian);
    await waitForStatusBar(obsidian.win, "Geode: synced", 60_000);

    await obsidian.eval(`
      const bytes = Uint8Array.from(atob(${
      JSON.stringify(TINY_PNG_B64)
    }), (c) => c.charCodeAt(0)).buffer;
      await app.vault.createFolder("Notes").catch(() => {});
      await app.vault.createFolder("Attachments").catch(() => {});
      await app.vault.create(${JSON.stringify(NOTE_PATH)}, "# Plan\\n\\nOriginal line\\n");
      await app.vault.create(${JSON.stringify(NOTE_CONFLICT)}, "# Plan\\n\\nConflict line\\n");
      await app.vault.createBinary(${JSON.stringify(IMG_PATH)}, bytes);
      await app.vault.createBinary(${JSON.stringify(IMG_CONFLICT)}, bytes);
      return true;
    `);

    await expect
      .poll(
        () =>
          obsidian.eval<boolean>(
            `Boolean(app.plugins.plugins.geode.state.getLocalFile(${
              JSON.stringify(NOTE_PATH)
            }) && app.plugins.plugins.geode.state.getLocalFile(${JSON.stringify(IMG_PATH)}))`,
          ),
        { timeout: 30_000 },
      )
      .toBe(true);

    // Gate getVersionChain behind a controllable promise so loading states stay deterministic.
    await obsidian.eval(`
      const transport = app.plugins.plugins.geode.transport;
      const realGetChain = transport.getVersionChain.bind(transport);
      window.__geodeChainMode = "hold";
      window.__geodeWaiters = [];
      window.__geodeReleaseChain = () => {
        window.__geodeChainMode = "pass";
        for (const fn of window.__geodeWaiters.splice(0)) fn();
      };
      window.__geodeHoldChain = () => {
        window.__geodeChainMode = "hold";
      };
      window.__geodeFailChain = () => {
        window.__geodeChainMode = "fail";
      };
      transport.getVersionChain = async (pathHash, upTo) => {
        if (window.__geodeChainMode === "fail") throw new Error("E2E server failure");
        if (window.__geodeChainMode === "hold") {
          await new Promise((resolve) => window.__geodeWaiters.push(resolve));
        }
        return realGetChain(pathHash, upTo);
      };
      return true;
    `);

    /* 1. List opens at once from disk; binary original card shows loading. */
    await obsidian.eval(`app.plugins.plugins.geode.openConflictsModal(); return true;`);
    const modal = obsidian.win.locator(".geode-conflicts-modal");
    await expect(modal).toBeVisible({ timeout: 10_000 });
    const rows = modal.locator("[data-testid=geode-conflict-row]");
    await expect(rows).toHaveCount(2, { timeout: 5_000 });
    await expect(modal.locator("[data-testid=geode-conflicts-empty]")).toHaveCount(0);

    const imgRow = modal.locator(`[data-testid=geode-conflict-row][data-path="${IMG_PATH}"]`);
    const imgCards = imgRow.locator(".geode-conflict-version");
    await expect(imgCards.nth(0).locator("[data-testid=geode-conflict-loading]")).toBeVisible();
    await expect(imgCards.nth(0).locator(".geode-conflict-meta")).toContainText("68 B");
    await expect(imgCards.nth(1).locator(".geode-conflict-device")).toHaveText("Laptop B");
    await expect(imgCards.nth(1).locator(".geode-conflict-meta")).toContainText("68 B");
    await modal.screenshot({ path: shotPath("96-list-loading.png") });

    /* 2. Release server: loading disappears and original card shows device name. */
    await obsidian.eval(`window.__geodeReleaseChain(); return true;`);
    await expect(imgRow.locator("[data-testid=geode-conflict-loading]")).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(imgCards.nth(0).locator(".geode-conflict-device")).toHaveText(DEVICE_NAME);
    await modal.screenshot({ path: shotPath("96-list-loaded.png") });

    /* 3. Review on a note shows diff at once while key meta shows loading. */
    await obsidian.eval(`window.__geodeHoldChain(); return true;`);
    const noteRow = modal.locator(`[data-testid=geode-conflict-row][data-path="${NOTE_PATH}"]`);
    await noteRow.locator("[data-testid=geode-conflict-review]").click();
    const review = obsidian.win.locator(".geode-conflict-review-modal");
    await expect(review).toBeVisible({ timeout: 10_000 });
    await expect(review.locator("[data-testid=geode-conflict-diff]")).toBeVisible({
      timeout: 5_000,
    });
    const origKey = review.locator("[data-testid=geode-conflict-key-original]");
    const confKey = review.locator("[data-testid=geode-conflict-key-conflict]");
    await expect(origKey.locator("[data-testid=geode-conflict-loading]")).toBeVisible();
    await expect(confKey).toContainText("Laptop B");
    await review.screenshot({ path: shotPath("96-review-loading.png") });

    /* 4. Release server: key loading resolves to device name and date. */
    await obsidian.eval(`window.__geodeReleaseChain(); return true;`);
    await expect(origKey.locator("[data-testid=geode-conflict-loading]")).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(origKey).toContainText(DEVICE_NAME);
    await review.screenshot({ path: shotPath("96-review-loaded.png") });

    await review.locator("[data-testid=geode-conflict-back]").click();
    await expect(review).not.toBeVisible();
    await modal.locator("[data-testid=geode-conflicts-done]").click();
    await expect(modal).not.toBeVisible();

    /* 5. Server failure falls back to "Another device" (never a stuck spinner). */
    await obsidian.eval(`window.__geodeFailChain(); return true;`);
    await obsidian.eval(`app.plugins.plugins.geode.openConflictsModal(); return true;`);
    await expect(modal).toBeVisible({ timeout: 10_000 });
    await expect(imgRow.locator("[data-testid=geode-conflict-loading]")).toHaveCount(0, {
      timeout: 10_000,
    });
    await expect(imgCards.nth(0).locator(".geode-conflict-device")).toHaveText("Another device");
    await modal.screenshot({ path: shotPath("96-list-fallback.png") });

    await noteRow.locator("[data-testid=geode-conflict-review]").click();
    await expect(review).toBeVisible({ timeout: 10_000 });
    await expect(origKey.locator("[data-testid=geode-conflict-loading]")).toHaveCount(0, {
      timeout: 10_000,
    });
    await expect(origKey).toContainText("Another device");
    await review.screenshot({ path: shotPath("96-review-fallback.png") });

    expect(obsidian.consoleErrors()).toEqual([]);
  } finally {
    await obsidian.close();
    await server.stop().catch(() => {});
  }
});
