// #146: twin status, activity, and logs parity against real Obsidian and live server.
import { expect, test } from "@playwright/test";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { launchTwinPair, waitForTwinFile, writeTwinFile } from "../fixtures/twin";
import { commitPath, getLocalVersion, upsertVaultFile } from "../helpers/geode";

const PASSPHRASE = "twin-inspect-passphrase";

test("twin inspect: status, activity, and logs reflect live sync, conflicts, and offline state", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin } = pair;
  const cleanPath = "notes/inspect-clean.md";
  const conflictPath = "notes/inspect-conflict.md";
  const base = "line 1\nline 2\nline 3";
  const obsEdit = "line 1\nObsidian won line 2\nline 3";
  const twinEdit = "line 1\nTwin edited line 2\nline 3";

  try {
    await expect
      .poll(async () => (await twin.runCli(["status"])).stdout, { timeout: 30_000 })
      .toContain("state: live");
    const liveStatus = await twin.runCli(["status"]);
    expect(liveStatus.code).toBe(0);
    expect(liveStatus.stdout).toContain("daemon: running");
    expect(liveStatus.stdout).toContain("pending: 0");
    expect(liveStatus.stdout).toContain("dropped: 0");
    expect(liveStatus.stdout).toContain("conflicts: 0");
    expect(liveStatus.stdout).toContain("server_version: ");
    expect(liveStatus.stdout).not.toContain("server_version: unavailable");
    expect(liveStatus.stdout).toContain("storage: ");
    expect(liveStatus.stdout).not.toContain("storage: unavailable");

    await upsertVaultFile(A, cleanPath, "# Clean note\n");
    await commitPath(A, cleanPath);
    await waitForTwinFile(twin.twinDir, cleanPath, "# Clean note\n");

    await upsertVaultFile(A, conflictPath, base);
    await commitPath(A, conflictPath);
    await waitForTwinFile(twin.twinDir, conflictPath, base);

    await twin.stopWatch(0);

    const vBefore = await getLocalVersion(A, conflictPath);
    await upsertVaultFile(A, conflictPath, obsEdit);
    await commitPath(A, conflictPath);
    await expect
      .poll(() => getLocalVersion(A, conflictPath), { timeout: 30_000 })
      .toBeGreaterThan(vBefore);

    await writeTwinFile(twin.twinDir, conflictPath, twinEdit);
    await twin.startWatch();

    await waitForTwinFile(twin.twinDir, conflictPath, obsEdit, 45_000);
    await expect
      .poll(async () => (await listSiblingConflicts(twin.twinDir, conflictPath)).length, {
        timeout: 30_000,
        message: "conflict sibling on twin disk",
      })
      .toBe(1);

    await expect
      .poll(async () => (await twin.runCli(["status"])).stdout, { timeout: 30_000 })
      .toContain("conflicts: 1");

    await expect
      .poll(async () => (await twin.runCli(["activity"])).stdout, { timeout: 15_000 })
      .toContain("Conflict");
    const liveActivity = await twin.runCli(["activity"]);
    expect(liveActivity.code).toBe(0);
    expect(liveActivity.stdout).toContain(cleanPath);
    expect(liveActivity.stdout).toContain(conflictPath);
    expect(liveActivity.stdout).toContain("Conflict");

    await expect
      .poll(async () => (await twin.runCli(["logs"])).stdout, { timeout: 15_000 })
      .toContain("--- restarted ---");
    const liveLogs = await twin.runCli(["logs"]);
    expect(liveLogs.code).toBe(0);
    expect(liveLogs.stdout).toContain("Times: ");
    expect(liveLogs.stdout).toContain("[info] sync live");

    await twin.stopWatch(0);

    const stoppedStatus = await twin.runCli(["status"]);
    expect(stoppedStatus.code).toBe(0);
    expect(stoppedStatus.stdout).toContain("daemon: stopped");
    expect(stoppedStatus.stdout).not.toContain("state: ");
    expect(stoppedStatus.stdout).not.toContain("pending: ");
    expect(stoppedStatus.stdout).not.toContain("dropped: ");
    expect(stoppedStatus.stdout).toContain("conflicts: 1");
    expect(stoppedStatus.stdout).toContain("server_version: ");
    expect(stoppedStatus.stdout).toContain("storage: ");

    const stoppedActivity = await twin.runCli(["activity"]);
    expect(stoppedActivity.code).toBe(0);
    expect(stoppedActivity.stdout).toContain(cleanPath);
    expect(stoppedActivity.stdout).toContain(conflictPath);
    expect(stoppedActivity.stdout).toContain("Conflict");

    const stoppedLogs = await twin.runCli(["logs"]);
    expect(stoppedLogs.code).toBe(0);
    expect(stoppedLogs.stdout).toContain("Times: ");
    expect(stoppedLogs.stdout).toContain("--- restarted ---");
    expect(stoppedLogs.stdout).toContain("sync live");

    const [conflictSibling] = await listSiblingConflicts(twin.twinDir, conflictPath);
    await rm(path.join(twin.twinDir, ...conflictSibling.split("/")));
    expect((await twin.runCli(["sync"])).code).toBe(0);
    const afterClearStatus = await twin.runCli(["status"]);
    expect(afterClearStatus.code).toBe(0);
    expect(afterClearStatus.stdout).toContain("conflicts: 0");

    expect(await A.consoleErrors()).toEqual([]);
  } finally {
    await pair.stop();
  }
});

async function listSiblingConflicts(vaultDir: string, vaultPath: string): Promise<string[]> {
  const parts = vaultPath.split("/");
  const fileName = parts.pop()!;
  const dirPath = path.join(vaultDir, ...parts);
  const stem = fileName.replace(/\.[^.]+$/, "");
  const ext = path.extname(fileName);
  const entries = await readdir(dirPath).catch(() => []);
  return entries
    .filter((entry) => entry.startsWith(`${stem} (conflict `) && entry.endsWith(ext))
    .map((entry) => [...parts, entry].join("/"));
}
