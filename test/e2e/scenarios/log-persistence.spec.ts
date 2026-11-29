import { expect, test } from "@playwright/test";
import { rm } from "node:fs/promises";
import { launchObsidian } from "../fixtures/obsidian";
import { startServer } from "../fixtures/server";
import { waitForUnlocked } from "../helpers/geode";
import { relaunchDesktop, unlockIfLocked } from "../helpers/interrupt";
import { waitForStatusBar } from "../helpers/waits";

// #108: persisted recent log across hard-kill + relaunch, restart marker, and leave cleanup.
const PASSPHRASE = "log-persist-pass";

type LogEntry = { ts: number; level: string; msg: string; fields: Record<string, unknown> };

test("log persistence: survives SIGKILL relaunch with restart marker, cleared on leave", async () => {
  test.slow();

  const server = await startServer();
  const device = await server.mintToken("log-persist-desktop");
  const a = await launchObsidian({
    geodeSettings: {
      serverUrl: server.url,
      vaultId: server.vaultId,
      deviceId: device.deviceId,
      deviceToken: device.token,
      salt: server.salt,
    },
    unlockPassphrase: PASSPHRASE,
    keepVaultDir: true,
    keepUserDataDir: true,
  });

  try {
    await waitForUnlocked(a);
    await waitForStatusBar(a.win, "Geode: synced", 60_000);

    // Real info + real error (empty salt -> unlockVault logs "no salt configured")
    await a.eval(`
      await app.vault.create("before-crash.md", "hello before crash");
      const geode = app.plugins.plugins.geode;
      const saved = geode.pluginSettings.salt;
      geode.pluginSettings.salt = "";
      await geode.unlockVault("anything");
      geode.pluginSettings.salt = saved;
      return true;
    `);

    const preKill = await a.eval<LogEntry[]>("app.plugins.plugins.geode.getRecentLog()");
    const errEntry = preKill.find((e) => e.level === "error" && e.msg === "no salt configured");
    expect(errEntry, "pre-kill error entry must exist").toBeDefined();
    expect(typeof errEntry!.ts).toBe("number");

    // Wait until the immediate error write lands on disk before SIGKILL
    await expect
      .poll(
        async () =>
          await a.eval<string>(`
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

    const a2 = await relaunchDesktop(a);
    try {
      await unlockIfLocked(a2, PASSPHRASE);
      await waitForStatusBar(a2.win, "Geode: synced", 60_000);

      const postKill = await a2.eval<LogEntry[]>("app.plugins.plugins.geode.getRecentLog()");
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

      const exported = await a2.eval<string>("app.plugins.plugins.geode.exportLog()");
      expect(exported).toContain("no salt configured");
      expect(exported).toContain("--- restarted ---");

      await a2.eval("await app.plugins.plugins.geode.leaveVault(); return true;");
      const logFileGone = await a2.eval<boolean>(
        `!(await app.vault.adapter.exists(
          app.plugins.plugins.geode.pluginDataPath("recent-log.jsonl")))`,
      );
      expect(logFileGone, "recent-log.jsonl must be deleted on leaveVault").toBe(true);
    } finally {
      await a2.close();
    }
  } finally {
    await a.close();
    await rm(a.vaultDir, { recursive: true, force: true });
    await rm(a.userDataDir, { recursive: true, force: true });
    await server.stop().catch(() => {});
  }
});
