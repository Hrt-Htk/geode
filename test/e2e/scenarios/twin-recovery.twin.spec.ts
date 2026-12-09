// #132: twin mass-delete hold recovery and remote re-key recovery against real Obsidian.
import { expect, test } from "@playwright/test";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { launchTwinPair, waitForTwinFile, writeTwinFile } from "../fixtures/twin";
import { readVaultTextIfPresent } from "../helpers/editor";
import { commitPath, writeVaultFileDirect } from "../helpers/geode";
import { serverVersionCount } from "../helpers/interrupt";
import { runRekeyCopy } from "../helpers/rekey";

const PASSPHRASE = "twin-recovery-pass";
const NEW_PASSPHRASE = "twin-recovery-new-pass";
const FOLDER = Array.from({ length: 20 }, (_, i) => `n/f${String(i).padStart(2, "0")}.md`);
const OTHERS = Array.from({ length: 10 }, (_, i) => `other/g${i}.md`);

test("twin mass-delete hold: exits 78, holds lists missing, restore-all resumes", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin, server } = pair;

  try {
    for (const file of [...FOLDER, ...OTHERS]) {
      await writeVaultFileDirect(A, file, `# ${file}\n`);
      await commitPath(A, file, "commit");
    }
    for (const file of [...FOLDER, ...OTHERS]) {
      await waitForTwinFile(twin.twinDir, file, `# ${file}\n`, 60_000);
    }

    await twin.stopWatch(0);

    for (const file of FOLDER) {
      await rm(path.join(twin.twinDir, ...file.split("/")));
    }
    const versionsBefore = serverVersionCount(server.dataDir, server.vaultId);

    await twin.startWatch({ allowEarlyExit: true });
    await twin.waitForWatchExit(78, 60_000);
    expect(serverVersionCount(server.dataDir, server.vaultId)).toBe(versionsBefore);
    for (const file of [...FOLDER, ...OTHERS]) {
      expect(await A.fileExists(file)).toBe(true);
    }

    const holds = await twin.runCli(["holds"]);
    expect(holds.code).toBe(0);
    expect(holds.stdout).toContain("20 missing of 30 tracked");
    for (const file of FOLDER) {
      expect(holds.stdout).toContain(file);
    }

    const resolved = await twin.runCli(
      ["holds", "resolve", "--restore-all", "--passphrase-file", twin.passphraseFile],
      60_000,
    );
    expect(resolved.code).toBe(0);
    for (const file of FOLDER) {
      await waitForTwinFile(twin.twinDir, file, `# ${file}\n`, 30_000);
    }

    await twin.startWatch();
    await writeTwinFile(twin.twinDir, "notes/after-hold.md", "# After hold\n");
    await expect
      .poll(() => readVaultTextIfPresent(A, "notes/after-hold.md"), { timeout: 30_000 })
      .toBe("# After hold\n");
    expect(await A.consoleErrors()).toEqual([]);
    await twin.stopWatch(0);
  } finally {
    await pair.stop();
  }
});

test("twin re-key: remote re-key stops twin with 78, unlock and watch restart converge", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE, registerAuth: true });
  const { A, twin } = pair;

  try {
    await writeVaultFileDirect(A, "notes/rekey.md", "# Rekey\nbefore\n");
    await commitPath(A, "notes/rekey.md");
    await waitForTwinFile(twin.twinDir, "notes/rekey.md", "# Rekey\nbefore\n");

    await runRekeyCopy(A, PASSPHRASE, NEW_PASSPHRASE);
    await twin.waitForWatchExit(78, 60_000);

    const newPassFile = path.join(path.dirname(twin.passphraseFile), "new-pass.txt");
    await writeFile(newPassFile, `${NEW_PASSPHRASE}\n`, { mode: 0o600 });
    const unlocked = await twin.runCli(["unlock", "--passphrase-file", newPassFile]);
    expect(unlocked.code).toBe(0);

    await twin.startWatch({ usePassphraseFile: false });
    await writeTwinFile(twin.twinDir, "notes/after-rekey.md", "# After rekey\nsynced\n");
    await expect
      .poll(() => readVaultTextIfPresent(A, "notes/after-rekey.md"), { timeout: 30_000 })
      .toBe("# After rekey\nsynced\n");
    expect(await A.consoleErrors()).toEqual([]);
    await twin.stopWatch(0);
  } finally {
    await pair.stop();
  }
});
