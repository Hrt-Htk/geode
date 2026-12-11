// #151: twin export: a byte-identical plaintext copy while `sync --watch` runs,
// deleted files absent, and refused targets that create nothing.
import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { launchTwinPair, waitForTwinFile, waitForTwinMissing } from "../fixtures/twin";
import { collectRelativeFiles, treesMatchBytes } from "../helpers/files";
import { commitPath, deleteVaultFile, upsertVaultFile } from "../helpers/geode";

const PASSPHRASE = "twin-export-passphrase";

test("twin export: byte-identical copy while sync --watch runs, deletion absent, refusals create nothing", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin } = pair;
  const rootDir = path.dirname(twin.twinDir);
  const files = [
    { path: "export-twin/one.md", body: "# One\nfirst version\n" },
    { path: "export-twin/nested/two.md", body: "line one\nline two\n" },
    { path: "export-twin/gone.md", body: "deleted before export\n" },
  ];

  try {
    for (const file of files) {
      await upsertVaultFile(A, file.path, file.body);
      await commitPath(A, file.path);
      await waitForTwinFile(twin.twinDir, file.path, file.body);
    }

    await deleteVaultFile(A, files[2].path);
    await commitPath(A, files[2].path, "delete");
    await waitForTwinMissing(twin.twinDir, files[2].path);

    // Lock-free: `sync --watch` holds daemon.lock for the whole run.
    const outDir = path.join(rootDir, "export-out");
    const exported = await twin.runCli([
      "export",
      outDir,
      "--passphrase-file",
      twin.passphraseFile,
    ]);
    expect(exported.code).toBe(0);
    expect(exported.stdout).toMatch(/^Exported \d+ file\(s\) to /);

    // Superset check like gate6: the committed files are byte-identical, the
    // deleted one is absent (extra synced config files may come along).
    const tree = await collectRelativeFiles(outDir);
    expect(tree).toContain(files[0].path);
    expect(tree).toContain(files[1].path);
    expect(tree).not.toContain(files[2].path);
    expect(
      await treesMatchBytes(outDir, twin.twinDir, [files[0].path, files[1].path]),
    ).toBe(true);

    // Refusals: inside the twin (existing, absent-nested, and the twin root
    // itself), inside the state folder, and a non-empty folder: 64, nothing
    // created, the pre-existing content untouched.
    const insideTwin = path.join(twin.twinDir, "export-inside");
    const refusedTwin = await twin.runCli([
      "export",
      insideTwin,
      "--passphrase-file",
      twin.passphraseFile,
    ]);
    expect(refusedTwin.code).toBe(64);
    expect(existsSync(insideTwin)).toBe(false);

    const deepInside = path.join(twin.twinDir, "a", "b");
    const refusedDeep = await twin.runCli([
      "export",
      deepInside,
      "--passphrase-file",
      twin.passphraseFile,
    ]);
    expect(refusedDeep.code).toBe(64);
    expect(existsSync(deepInside)).toBe(false);
    expect(existsSync(path.join(twin.twinDir, "a"))).toBe(false);

    const refusedSelf = await twin.runCli([
      "export",
      twin.twinDir,
      "--passphrase-file",
      twin.passphraseFile,
    ]);
    expect(refusedSelf.code).toBe(64);

    const insideState = path.join(twin.stateDir, "export-inside");
    const refusedState = await twin.runCli([
      "export",
      insideState,
      "--passphrase-file",
      twin.passphraseFile,
    ]);
    expect(refusedState.code).toBe(64);
    expect(existsSync(insideState)).toBe(false);

    const full = path.join(rootDir, "export-full");
    await mkdir(full);
    await writeFile(path.join(full, "keep.txt"), "untouched\n");
    const refusedFull = await twin.runCli([
      "export",
      full,
      "--passphrase-file",
      twin.passphraseFile,
    ]);
    expect(refusedFull.code).toBe(64);
    expect(await readFile(path.join(full, "keep.txt"), "utf8")).toBe("untouched\n");

    expect(await A.consoleErrors()).toEqual([]);
  } finally {
    await pair.stop();
  }
});
