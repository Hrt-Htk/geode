// #132: twin sync, rename, and restart catch-up against real Obsidian.
import { expect, test } from "@playwright/test";
import { rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  launchTwinPair,
  readTwinFile,
  waitForTwinFile,
  waitForTwinMissing,
  writeTwinFile,
} from "../fixtures/twin";
import { readVaultFile } from "../helpers/editor";
import { commitPath, revealFileInExplorer, upsertVaultFile } from "../helpers/geode";
import {
  serverMaxSeq,
  serverTrashCount,
  serverVersionCount,
  waitForServerState,
} from "../helpers/interrupt";
import { expectRenameLinks } from "../helpers/rename-links";
import { waitForFileInExplorer, waitForFileMissingInExplorer } from "../helpers/waits";

const PASSPHRASE = "twin-sync-passphrase";

test("twin sync: create, modify, and delete converge both ways without echo loop", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin, server } = pair;
  const obsPath = "notes/from-obsidian.md";
  const twinPath = "notes/from-twin.md";

  try {
    await upsertVaultFile(A, obsPath, "# From Obsidian\nhello\n");
    await commitPath(A, obsPath);
    await waitForTwinFile(twin.twinDir, obsPath, "# From Obsidian\nhello\n");
    expect(serverVersionCount(server.dataDir, server.vaultId)).toBe(1);

    await upsertVaultFile(A, obsPath, "# From Obsidian\nupdated\n");
    await commitPath(A, obsPath);
    await waitForTwinFile(twin.twinDir, obsPath, "# From Obsidian\nupdated\n");
    expect(serverVersionCount(server.dataDir, server.vaultId)).toBe(2);

    await A.eval(`
      const f = app.vault.getAbstractFileByPath(${JSON.stringify(obsPath)});
      if (!f) throw new Error("expected file to delete: " + ${JSON.stringify(obsPath)});
      await app.vault.delete(f);
      return true;
    `);
    await commitPath(A, obsPath, "delete");
    await waitForTwinMissing(twin.twinDir, obsPath);

    await writeTwinFile(twin.twinDir, twinPath, "# From Twin\nhello\n");
    await expect.poll(() => A.fileExists(twinPath), { timeout: 30_000 }).toBe(true);
    await revealFileInExplorer(A, twinPath);
    await waitForFileInExplorer(A.win, twinPath, 30_000);
    expect(await readVaultFile(A, twinPath)).toBe("# From Twin\nhello\n");

    await writeTwinFile(twin.twinDir, twinPath, "# From Twin\nupdated\n");
    await expect.poll(() => readVaultFile(A, twinPath), { timeout: 30_000 }).toBe(
      "# From Twin\nupdated\n",
    );

    await rm(path.join(twin.twinDir, ...twinPath.split("/")));
    await waitForFileMissingInExplorer(A.win, twinPath, 30_000);
    expect(await A.fileExists(twinPath)).toBe(false);
    expect(await A.consoleErrors()).toEqual([]);
    await twin.stopWatch(0);
  } finally {
    await pair.stop();
  }
});

test("twin rename: both-way rename preserves history with zero trash rows", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin, server } = pair;
  const content = "# Rename note\nline 1\n";

  try {
    await upsertVaultFile(A, "notes/old.md", content);
    await commitPath(A, "notes/old.md");
    await waitForTwinFile(twin.twinDir, "notes/old.md", content);

    await A.eval(`
      const entry = app.vault.getAbstractFileByPath("notes/old.md");
      if (!entry) throw new Error("expected notes/old.md to rename");
      await app.vault.rename(entry, "notes/renamed.md");
      return true;
    `);
    await waitForTwinFile(twin.twinDir, "notes/renamed.md", content);
    await waitForTwinMissing(twin.twinDir, "notes/old.md");
    await expectRenameLinks(
      server,
      [
        { version: 2, deleted: 1, rename_mark: 1 },
        { version: 1, deleted: 0, rename_mark: 2 },
      ],
      30_000,
    );
    expect(serverTrashCount(server.dataDir, server.vaultId)).toBe(0);

    await rename(
      path.join(twin.twinDir, "notes", "renamed.md"),
      path.join(twin.twinDir, "notes", "twin-renamed.md"),
    );
    await expect.poll(() => A.fileExists("notes/twin-renamed.md"), { timeout: 30_000 }).toBe(true);
    await revealFileInExplorer(A, "notes/twin-renamed.md");
    await waitForFileInExplorer(A.win, "notes/twin-renamed.md", 30_000);
    await waitForFileMissingInExplorer(A.win, "notes/renamed.md", 30_000);
    expect(await readVaultFile(A, "notes/twin-renamed.md")).toBe(content);
    expect(serverTrashCount(server.dataDir, server.vaultId)).toBe(0);
    expect(await A.consoleErrors()).toEqual([]);
    await twin.stopWatch(0);
  } finally {
    await pair.stop();
  }
});

test("twin restart catch-up: sync --watch resumes from key-cache without passphrase file", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin, server } = pair;

  try {
    await upsertVaultFile(A, "notes/base.md", "base v1\n");
    await commitPath(A, "notes/base.md");
    await upsertVaultFile(A, "notes/drop.md", "drop v1\n");
    await commitPath(A, "notes/drop.md");
    await waitForTwinFile(twin.twinDir, "notes/base.md", "base v1\n");
    await waitForTwinFile(twin.twinDir, "notes/drop.md", "drop v1\n");

    await twin.stopWatch(0);

    for (let i = 1; i <= 5; i++) {
      const p = `notes/added-${i}.md`;
      await upsertVaultFile(A, p, `added ${i}\n`);
      await commitPath(A, p);
    }
    await upsertVaultFile(A, "notes/base.md", "base v2\n");
    await commitPath(A, "notes/base.md");
    await A.eval(`
      const f = app.vault.getAbstractFileByPath("notes/drop.md");
      if (!f) throw new Error("expected notes/drop.md to delete");
      await app.vault.delete(f);
      return true;
    `);
    await commitPath(A, "notes/drop.md", "delete");

    const targetSeq = await waitForServerState(
      () => serverMaxSeq(server.dataDir, server.vaultId),
      (s) => s >= 9,
      30_000,
      "server seq >= 9",
    );

    await twin.startWatch({ usePassphraseFile: false });
    for (let i = 1; i <= 5; i++) {
      await waitForTwinFile(twin.twinDir, `notes/added-${i}.md`, `added ${i}\n`);
    }
    await waitForTwinFile(twin.twinDir, "notes/base.md", "base v2\n");
    await waitForTwinMissing(twin.twinDir, "notes/drop.md");

    await twin.stopWatch(0);
    const status = await twin.runCli(["status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(`cursor_seq: ${targetSeq}`);
    expect(await readTwinFile(twin.twinDir, "notes/base.md")).toBe("base v2\n");
    expect(await A.consoleErrors()).toEqual([]);
  } finally {
    await pair.stop();
  }
});
