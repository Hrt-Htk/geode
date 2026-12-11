// #148: trash list, restore, purge and retention from the terminal, against real
// Obsidian while `sync --watch` holds daemon.lock.
import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { launchTwinPair, waitForTwinFile, waitForTwinMissing } from "../fixtures/twin";
import { commitPath, deleteVaultFile, upsertVaultFile } from "../helpers/geode";

const PASSPHRASE = "twin-trash-passphrase";

test("twin trash: list, trashed-path history, restore, purge gates and retention", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin } = pair;
  try {
    const p1 = "notes/trash-one.md";
    const v1 = "one v1\n";
    await upsertVaultFile(A, p1, v1);
    await commitPath(A, p1);
    await waitForTwinFile(twin.twinDir, p1, v1);
    await deleteVaultFile(A, p1);
    await commitPath(A, p1, "delete");
    await waitForTwinMissing(twin.twinDir, p1);

    const list = await twin.runCli(["trash"]);
    expect(list.code).toBe(0);
    const rows = list.stdout.trimEnd().split("\n").map((line) => line.split("\t"));
    expect(rows).toHaveLength(1);
    expect(rows[0][0]).toBe(p1);
    expect(rows[0][1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(rows[0][4]).toMatch(/^purges in \d+ days$/);

    // #148: a trashed path keeps its history and its exact bytes readable.
    const hist = await twin.runCli(["history", p1]);
    expect(hist.code).toBe(0);
    const histRows = hist.stdout.trimEnd().split("\n").map((line) => line.split("\t"));
    expect(histRows[0][4]).toBe("deleted");
    const saveRow = histRows.find((row) => row[4] === "save");
    expect(saveRow).toBeDefined();
    const show = await twin.runCli(["show", p1, saveRow![0]]);
    expect(show.code).toBe(0);
    expect(show.stdout).toBe(v1);

    // Restore over the live watch: twin and Obsidian A get the file back.
    const restored = await twin.runCli(["trash", "restore", p1]);
    expect(restored.code).toBe(0);
    expect(restored.stdout).toContain("Restored 1 file(s)");
    await waitForTwinFile(twin.twinDir, p1, v1);
    await expect
      .poll(() => A.readVaultFile(p1), { timeout: 30_000, message: "Obsidian A converges" })
      .toBe(v1);

    const p2 = "notes/trash-two.md";
    const p3 = "notes/trash-three.md";
    await upsertVaultFile(A, p2, "two\n");
    await upsertVaultFile(A, p3, "three\n");
    await commitPath(A, p2);
    await commitPath(A, p3);
    await waitForTwinFile(twin.twinDir, p2, "two\n");
    await waitForTwinFile(twin.twinDir, p3, "three\n");
    await deleteVaultFile(A, p2);
    await deleteVaultFile(A, p3);
    await commitPath(A, p2, "delete");
    await commitPath(A, p3, "delete");
    await waitForTwinMissing(twin.twinDir, p2);
    await waitForTwinMissing(twin.twinDir, p3);

    const all = await twin.runCli(["trash", "restore", "--all"]);
    expect(all.code).toBe(0);
    await waitForTwinFile(twin.twinDir, p2, "two\n");
    await waitForTwinFile(twin.twinDir, p3, "three\n");

    await deleteVaultFile(A, p2);
    await deleteVaultFile(A, p3);
    await commitPath(A, p2, "delete");
    await commitPath(A, p3, "delete");
    await waitForTwinMissing(twin.twinDir, p2);

    // Inside the retention floor a device token purges nothing.
    const denied = await twin.runCli(["trash", "purge", p2]);
    expect(denied.code).toBe(78);
    const stillThere = await twin.runCli(["trash"]);
    expect(stillThere.stdout).toContain(p2);

    const unknown = await twin.runCli(["trash", "purge", "notes/nope.md"]);
    expect(unknown.code).toBe(1);

    const purged = await twin.runCli([
      "trash",
      "purge",
      p2,
      "--admin-token-file",
      twin.adminTokenFile,
    ]);
    expect(purged.code).toBe(0);
    expect(purged.stdout).toContain("Purged 1 file(s)");

    const emptied = await twin.runCli([
      "trash",
      "purge",
      "--all",
      "--admin-token-file",
      twin.adminTokenFile,
    ]);
    expect(emptied.code).toBe(0);
    const empty = await twin.runCli(["trash"]);
    expect(empty.stdout.trim()).toBe("");

    // Retention: readable lock-free, settable only without the daemon lock.
    const retention = await twin.runCli(["trash", "retention"]);
    expect(retention.code).toBe(0);
    expect(retention.stdout).toContain("server_floor_days:");
    const held = await twin.runCli(["trash", "retention", "45"]);
    expect(held.code).toBe(1);

    await twin.stopWatch(0);
    const set = await twin.runCli(["trash", "retention", "45"]);
    expect(set.code).toBe(0);
    const saved = JSON.parse(
      await readFile(path.join(twin.stateDir, "settings.json"), "utf8"),
    ) as { trashRetentionDays: number };
    expect(saved.trashRetentionDays).toBe(45);
    const after = await twin.runCli(["trash", "retention"]);
    expect(after.stdout).toContain("retention_days: 45");
  } finally {
    await pair.stop();
  }
});
