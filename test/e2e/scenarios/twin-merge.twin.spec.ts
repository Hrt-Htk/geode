// #132: twin non-overlapping 3-way merge and overlapping conflict file against real Obsidian.
import { expect, test } from "@playwright/test";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { isConflictPath } from "../../../plugin/sync/conflicts";
import { launchTwinPair, readTwinFile, waitForTwinFile, writeTwinFile } from "../fixtures/twin";
import { readVaultFile, readVaultTextIfPresent } from "../helpers/editor";
import { commitPath, getLocalVersion, upsertVaultFile } from "../helpers/geode";

const PASSPHRASE = "twin-merge-passphrase";

test("twin merge: non-overlapping offline edits merge cleanly without conflict files", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin } = pair;
  const filePath = "notes/merge.md";
  const base = "line 1\nline 2\nline 3\nline 4\nline 5";
  const obsEdit = "A edited line 1\nline 2\nline 3\nline 4\nline 5";
  const twinEdit = "line 1\nline 2\nline 3\nline 4\nT edited line 5";

  try {
    await upsertVaultFile(A, filePath, base);
    await commitPath(A, filePath);
    await waitForTwinFile(twin.twinDir, filePath, base);

    await twin.stopWatch(0);

    const vBefore = await getLocalVersion(A, filePath);
    await upsertVaultFile(A, filePath, obsEdit);
    await commitPath(A, filePath);
    await expect
      .poll(() => getLocalVersion(A, filePath), { timeout: 30_000 })
      .toBeGreaterThan(vBefore);

    await writeTwinFile(twin.twinDir, filePath, twinEdit);
    await twin.startWatch();

    await expect
      .poll(
        async () => {
          const t = await readTwinFile(twin.twinDir, filePath);
          const a = await readVaultFile(A, filePath);
          return t === a && t.includes("A edited line 1") && t.includes("T edited line 5")
            ? t
            : null;
        },
        { timeout: 45_000, message: "merged note convergence" },
      )
      .not.toBeNull();

    const merged = await readTwinFile(twin.twinDir, filePath);
    expect(merged).not.toContain("<<<<<<<");
    expect(merged).not.toContain("=======");
    expect(merged).not.toContain(">>>>>>>");
    expect(await listSiblingConflicts(twin.twinDir, filePath)).toEqual([]);
    expect(await listSiblingConflicts(A.vaultDir, filePath)).toEqual([]);
    expect(await A.consoleErrors()).toEqual([]);
    await twin.stopWatch(0);
  } finally {
    await pair.stop();
  }
});

test("twin conflict file: overlapping offline edits keep winner canonical and sync sibling", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin } = pair;
  const filePath = "notes/conflict.md";
  const base = "line 1\nline 2\nline 3";
  const obsEdit = "line 1\nA edited line 2\nline 3";
  const twinEdit = "line 1\nT edited line 2\nline 3";

  try {
    await upsertVaultFile(A, filePath, base);
    await commitPath(A, filePath);
    await waitForTwinFile(twin.twinDir, filePath, base);

    await twin.stopWatch(0);

    const vBefore = await getLocalVersion(A, filePath);
    await upsertVaultFile(A, filePath, obsEdit);
    await commitPath(A, filePath);
    await expect
      .poll(() => getLocalVersion(A, filePath), { timeout: 30_000 })
      .toBeGreaterThan(vBefore);

    await writeTwinFile(twin.twinDir, filePath, twinEdit);
    await twin.startWatch();

    await waitForTwinFile(twin.twinDir, filePath, obsEdit, 45_000);
    await expect
      .poll(() => readVaultFile(A, filePath), { timeout: 30_000 })
      .toBe(obsEdit);

    await expect
      .poll(async () => (await listSiblingConflicts(twin.twinDir, filePath)).length, {
        timeout: 30_000,
        message: "conflict sibling on twin disk",
      })
      .toBe(1);

    const [conflictPath] = await listSiblingConflicts(twin.twinDir, filePath);
    expect(isConflictPath(conflictPath)).toBe(true);
    expect(await readTwinFile(twin.twinDir, conflictPath)).toBe(twinEdit);
    await expect
      .poll(() => readVaultTextIfPresent(A, conflictPath), { timeout: 30_000 })
      .toBe(twinEdit);

    const canonical = await readTwinFile(twin.twinDir, filePath);
    expect(canonical).not.toContain("<<<<<<<");
    expect(await A.consoleErrors()).toEqual([]);
    await twin.stopWatch(0);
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
