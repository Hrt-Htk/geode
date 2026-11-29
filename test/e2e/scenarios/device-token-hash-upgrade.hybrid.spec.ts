// #40: existing devices created with plaintext tokens in SQLite keep syncing
// across a server restart that hashes device tokens at startup, desktop and phone.
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchHybridPair } from "../fixtures/hybrid-pair";
import { commitPath, upsertVaultFile } from "../helpers/geode";
import { waitForConvergence, waitForStatusBar } from "../helpers/waits";

const PASSPHRASE = "token-hash-upgrade-pass";

test("existing desktop and phone devices keep syncing after plaintext token DB upgrades to hashed tokens", async () => {
  test.skip(process.env.GEODE_PHONE !== "1", "requires connected phone (GEODE_PHONE=1)");
  test.slow();

  const pair = await launchHybridPair({ passphrase: PASSPHRASE });
  try {
    await waitForStatusBar(pair.A, "Geode: synced", 60_000);
    await waitForStatusBar(pair.B, "Geode: synced", 60_000);

    await upsertVaultFile(pair.A, "notes/pre-upgrade.md", "# Pre-upgrade\nhello\n");
    await commitPath(pair.A, "notes/pre-upgrade.md");
    expect(await waitForConvergence(pair.A, pair.B, "notes/pre-upgrade.md", 60_000)).toBe(
      "# Pre-upgrade\nhello\n",
    );

    const credsA = await pair.A.eval<{ deviceId: string; deviceToken: string }>(
      `(() => { const s = app.plugins.plugins.geode.pluginSettings; return { deviceId: s.deviceId, deviceToken: s.deviceToken }; })()`,
    );
    const credsB = await pair.B.eval<{ deviceId: string; deviceToken: string }>(
      `(() => { const s = app.plugins.plugins.geode.pluginSettings; return { deviceId: s.deviceId, deviceToken: s.deviceToken }; })()`,
    );

    await pair.server.shutdown();

    // Restore pre-upgrade plaintext token rows in SQLite while the server is down,
    // then restart the new server so startup migration hashes them in place.
    const dbPath = path.join(pair.server.dataDir, "geode.db");
    const db = new DatabaseSync(dbPath);
    try {
      const update = db.prepare("UPDATE devices SET token = ? WHERE id = ?");
      update.run(credsA.deviceToken, credsA.deviceId);
      update.run(credsB.deviceToken, credsB.deviceId);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }

    await pair.server.restart();

    await waitForStatusBar(pair.A, "Geode: synced", 60_000);
    await waitForStatusBar(pair.B, "Geode: synced", 60_000);

    await upsertVaultFile(
      pair.A,
      "notes/after-upgrade-desktop.md",
      "# Post-upgrade\nfrom desktop\n",
    );
    await commitPath(pair.A, "notes/after-upgrade-desktop.md");
    expect(
      await waitForConvergence(pair.A, pair.B, "notes/after-upgrade-desktop.md", 60_000),
    ).toBe("# Post-upgrade\nfrom desktop\n");

    await upsertVaultFile(pair.B, "notes/after-upgrade-phone.md", "# Post-upgrade\nfrom phone\n");
    await commitPath(pair.B, "notes/after-upgrade-phone.md");
    expect(
      await waitForConvergence(pair.A, pair.B, "notes/after-upgrade-phone.md", 60_000),
    ).toBe("# Post-upgrade\nfrom phone\n");

    // Verify DB stores sha256 hashes and no raw tokens remain in geode.db bytes.
    const roDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = roDb.prepare("SELECT id, token FROM devices WHERE vault_id = ?").all(
        pair.server.vaultId,
      ) as Array<{ id: string; token: string }>;
      expect(rows.length).toBe(2);
      for (const row of rows) {
        expect(row.token).toMatch(/^sha256:[0-9a-f]{64}$/);
      }
    } finally {
      roDb.close();
    }
    const dbBytes = readFileSync(dbPath);
    expect(dbBytes.includes(Buffer.from(credsA.deviceToken))).toBe(false);
    expect(dbBytes.includes(Buffer.from(credsB.deviceToken))).toBe(false);

    expect(await pair.A.consoleErrors()).toEqual([]);
    expect(await pair.B.consoleErrors()).toEqual([]);
  } finally {
    await pair.stop();
  }
});
