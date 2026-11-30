import { expect, test } from "@playwright/test";
import { connectPhone } from "../fixtures/phone-obsidian";
import { useRemoteServer } from "../fixtures/phone-server";
import { waitForPluginLoaded, waitForUnlocked } from "../helpers/geode";
import { unlockIfLocked } from "../helpers/interrupt";
import { dismissModals } from "../helpers/mobile-ui";
import { readGeodeStatusBar, waitForStatusBar } from "../helpers/waits";

// #108 (phone): persisted recent log across am force-stop + relaunch with restart marker.
const PASSPHRASE = "log-persist-phone-pass";

type LogEntry = { ts: number; level: string; msg: string; fields: Record<string, unknown> };

test("log persistence (phone): survives am force-stop relaunch with restart marker", async () => {
  test.skip(process.env.GEODE_PHONE !== "1", "requires connected phone (GEODE_PHONE=1)");
  test.setTimeout(300_000);

  const server = await useRemoteServer();
  const device = await server.mintToken("log-persist-phone");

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
    await expect
      .poll(async () => await readGeodeStatusBar(obsidian.win), { timeout: 30_000 })
      .toBe("Geode: locked");
    await obsidian.eval(
      `await app.plugins.plugins.geode.unlockVault(${JSON.stringify(PASSPHRASE)}); return true;`,
    );
    await waitForUnlocked(obsidian);
    await waitForStatusBar(obsidian.win, "Geode: synced", 120_000);
    await dismissModals(obsidian);

    // Real info + real error (empty salt -> unlockVault logs "no salt configured")
    await obsidian.eval(`
      await app.vault.create("phone-before-crash.md", "hello phone");
      const geode = app.plugins.plugins.geode;
      const saved = geode.pluginSettings.salt;
      geode.pluginSettings.salt = "";
      await geode.unlockVault("anything");
      geode.pluginSettings.salt = saved;
      return true;
    `);

    const preKill = await obsidian.eval<LogEntry[]>("app.plugins.plugins.geode.getRecentLog()");
    const errEntry = preKill.find((e) => e.level === "error" && e.msg === "no salt configured");
    expect(errEntry, "pre-kill error entry must exist").toBeDefined();
    expect(typeof errEntry!.ts).toBe("number");

    // Wait until the immediate error write lands on disk before am force-stop
    await expect
      .poll(
        async () =>
          await obsidian.eval<string>(`
            (async () => {
              const geode = app.plugins.plugins.geode;
              const p = geode.pluginDataPath("recent-log.jsonl");
              if (!(await app.vault.adapter.exists(p))) return "";
              const raw = await app.vault.adapter.readBinary(p);
              return new TextDecoder().decode(raw);
            })()
          `),
        { timeout: 10_000 },
      )
      .toContain("no salt configured");

    const obsidian2 = await obsidian.relaunch();
    try {
      await waitForPluginLoaded(obsidian2);
      await unlockIfLocked(obsidian2, PASSPHRASE);
      await waitForUnlocked(obsidian2);
      await waitForStatusBar(obsidian2.win, "Geode: synced", 120_000);

      const postKill = await obsidian2.eval<LogEntry[]>(
        "app.plugins.plugins.geode.getRecentLog()",
      );
      const restoredErrIdx = postKill.findIndex(
        (e) => e.level === "error" && e.msg === "no salt configured" && e.ts === errEntry!.ts,
      );
      const markerIdx = postKill.findIndex(
        (e) => e.level === "info" && e.msg === "--- restarted ---",
      );
      expect(restoredErrIdx, "pre-kill error restored with exact epoch ms ts")
        .toBeGreaterThanOrEqual(
          0,
        );
      expect(markerIdx, "restart marker follows restored entries").toBeGreaterThan(restoredErrIdx);
      expect(postKill.length, "post-restart entries follow marker").toBeGreaterThan(markerIdx + 1);

      const exported = await obsidian2.eval<string>("app.plugins.plugins.geode.exportLog()");
      expect(exported).toContain("no salt configured");
      expect(exported).toContain("--- restarted ---");
    } finally {
      await obsidian2.close().catch(() => {});
    }
  } finally {
    await obsidian.close().catch(() => {});
    await server.stop().catch(() => {});
  }
});
