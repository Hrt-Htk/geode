// #147: twin history, show, and restore across a rename, against real Obsidian.
import { expect, test } from "@playwright/test";
import { launchTwinPair, waitForTwinFile, waitForTwinMissing } from "../fixtures/twin";
import { commitPath, upsertVaultFile } from "../helpers/geode";
import { serverVersionCount } from "../helpers/interrupt";
import { renameInVault } from "../helpers/rename-links";

const PASSPHRASE = "twin-history-passphrase";

test("twin history: versions across renames, exact show bytes, and append-only restore", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin, server } = pair;
  const oldPath = "notes/history-old.md";
  const newPath = "notes/history-new.md";
  const v1 = "first version\nline two\n";
  const v2 = "second version\nline two changed\n";

  try {
    await upsertVaultFile(A, oldPath, v1);
    await commitPath(A, oldPath);
    await waitForTwinFile(twin.twinDir, oldPath, v1);

    await upsertVaultFile(A, oldPath, v2);
    await commitPath(A, oldPath);
    await waitForTwinFile(twin.twinDir, oldPath, v2);

    // Rename in Obsidian A; the twin follows over the live WS replay.
    await renameInVault(A, oldPath, newPath);
    await waitForTwinFile(twin.twinDir, newPath, v2);

    // Lock-free reads while `sync --watch` holds daemon.lock.
    const hist = await twin.runCli(["history", newPath]);
    expect(hist.code).toBe(0);
    const rows = hist.stdout.trimEnd().split("\n").map((line) => line.split("\t"));
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const row of rows) {
      expect(row).toHaveLength(6);
      expect(Number(row[0])).toBeGreaterThan(0);
      expect(row[1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(row[2].length).toBeGreaterThan(0);
      expect(Number(row[3])).toBeGreaterThanOrEqual(0);
      expect(["save", "deleted", "restored"]).toContain(row[4]);
    }
    expect(rows[0][5]).toBe(newPath);
    // The pre-rename saves keep their old path across the rename.
    const oldRows = rows.filter((row) => row[5] === oldPath);
    expect(oldRows.length).toBeGreaterThanOrEqual(2);
    const first = oldRows[oldRows.length - 1];
    expect(first[4]).toBe("save");
    expect(Number(first[3])).toBe(new TextEncoder().encode(v1).length);

    // `show` returns the pre-rename bytes exactly.
    const show = await twin.runCli(["show", newPath, first[0]]);
    expect(show.code).toBe(0);
    expect(show.stdout).toBe(v1);

    // Append-only restore with the daemon stopped.
    await twin.stopWatch(0);
    const countBefore = serverVersionCount(server.dataDir, server.vaultId);
    const restored = await twin.runCli(["restore", newPath, first[0]]);
    expect(restored.code).toBe(0);
    expect(restored.stdout).toContain("Restored");
    await waitForTwinFile(twin.twinDir, newPath, v1);
    // Obsidian A converges to the restored content over its live WS.
    await expect
      .poll(async () => await A.readVaultFile(newPath), {
        timeout: 30_000,
        message: "Obsidian A converges to restored content",
      })
      .toBe(v1);
    // The restore appended exactly one version; the previous head stays in history.
    expect(serverVersionCount(server.dataDir, server.vaultId)).toBe(countBefore + 1);
    const afterHist = await twin.runCli(["history", newPath]);
    expect(afterHist.code).toBe(0);
    expect(afterHist.stdout).toContain(oldPath);

    // Idempotent: a second restore is unchanged and adds no server version.
    const again = await twin.runCli(["restore", newPath, first[0]]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("Unchanged");
    expect(serverVersionCount(server.dataDir, server.vaultId)).toBe(countBefore + 1);

    // Restore refuses while `sync --watch` holds daemon.lock.
    await twin.startWatch();
    const refused = await twin.runCli(["restore", newPath, first[0]]);
    expect(refused.code).toBe(1);
    await twin.stopWatch(0);

    expect(await A.consoleErrors()).toEqual([]);
  } finally {
    await pair.stop();
  }
});

test("twin history: restoring an old path while the twin was stopped lands at the new name", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin } = pair;
  const oldPath = "notes/stale-old.md";
  const newPath = "notes/stale-new.md";
  const v1 = "first\n";
  const v2 = "second\n";

  try {
    await upsertVaultFile(A, oldPath, v1);
    await commitPath(A, oldPath);
    await waitForTwinFile(twin.twinDir, oldPath, v1);
    await upsertVaultFile(A, oldPath, v2);
    await commitPath(A, oldPath);
    await waitForTwinFile(twin.twinDir, oldPath, v2);

    // The rename reaches the server while the twin is stopped: its state and
    // disk are stale until the restore session's replay catches it up.
    await twin.stopWatch(0);
    await renameInVault(A, oldPath, newPath);
    await expect
      .poll(async () => (await twin.runCli(["history", newPath])).stdout, {
        timeout: 30_000,
        message: "server carries the rename",
      })
      .toContain(oldPath);

    const hist = await twin.runCli(["history", oldPath]);
    expect(hist.code).toBe(0);
    const first = hist.stdout.trimEnd().split("\n").at(-1)!.split("\t");
    expect(first[4]).toBe("save");
    const restored = await twin.runCli(["restore", oldPath, first[0]]);
    expect(restored.code).toBe(0);
    expect(restored.stdout).toContain("Restored");

    // The content lands at the new name; the old name does not reappear.
    await waitForTwinFile(twin.twinDir, newPath, v1);
    await waitForTwinMissing(twin.twinDir, oldPath);
    await expect
      .poll(async () => await A.readVaultFile(newPath), {
        timeout: 30_000,
        message: "Obsidian A converges to the restored content",
      })
      .toBe(v1);
    await expect
      .poll(
        async () =>
          await A.eval<boolean>(
            `app.vault.getAbstractFileByPath(${JSON.stringify(oldPath)}) === null`,
          ),
        { timeout: 30_000, message: "the old name stays deleted in Obsidian A" },
      )
      .toBe(true);
    expect(await A.consoleErrors()).toEqual([]);
  } finally {
    await pair.stop();
  }
});
