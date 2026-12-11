// #153: sync scope and settings CLI against real Obsidian while sync --watch holds daemon.lock.

import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchTwinPair, readTwinFile, waitForTwinFile } from "../fixtures/twin";
import { commitPath, upsertVaultFile } from "../helpers/geode";

const PASSPHRASE = "twin-config-passphrase";
const DENO_BIN = process.env.DENO_BIN ?? "deno";
const CLI_RUN_ARGS = [
  "run",
  "--allow-net",
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-sys=hostname",
  path.join(process.cwd(), "cli", "main.ts"),
];

async function runInStateDir(stateDir: string, twinDir: string, args: string[]): Promise<number> {
  const child = spawn(
    DENO_BIN,
    [...CLI_RUN_ARGS, ...args, "--state-dir", stateDir, "--twin", twinDir],
    { stdio: "ignore" },
  );
  const [code] = await once(child, "close");
  return code ?? 1;
}

function vaultFile(o: Awaited<ReturnType<typeof launchTwinPair>>["A"], filePath: string) {
  return o.eval<string | null>(
    `(async () => { try { return await app.vault.adapter.read(${
      JSON.stringify(filePath)
    }); } catch { return null; } })()`,
  );
}

async function vaultWriteRaw(
  o: Awaited<ReturnType<typeof launchTwinPair>>["A"],
  filePath: string,
  content: string,
) {
  await o.eval(`
    (async () => {
      const parts = ${JSON.stringify(filePath)}.split("/");
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join("/");
        if (!(await app.vault.adapter.exists(dir))) await app.vault.adapter.mkdir(dir);
      }
      await app.vault.adapter.write(${JSON.stringify(filePath)}, ${JSON.stringify(content)});
      return true;
    })()
  `);
}

async function vaultDelete(o: Awaited<ReturnType<typeof launchTwinPair>>["A"], filePath: string) {
  await o.eval(`
    (async () => {
      const f = app.vault.getAbstractFileByPath(${JSON.stringify(filePath)});
      if (f) await app.vault.delete(f);
      return true;
    })()
  `);
}

test("twin config: lock-free reads, folder catch-up, config sync, scalars and guards", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin } = pair;
  const fresh = await mkdtemp(path.join(tmpdir(), "geode-config-unconfigured-"));
  try {
    // 1. Lock-free reads while sync --watch holds daemon.lock.
    await upsertVaultFile(A, "Private/secret.md", "secret v1\n");
    await upsertVaultFile(A, "Private/gone.md", "gone v1\n");
    await commitPath(A, "Private/secret.md");
    await commitPath(A, "Private/gone.md");
    await waitForTwinFile(twin.twinDir, "Private/secret.md", "secret v1\n");
    await waitForTwinFile(twin.twinDir, "Private/gone.md", "gone v1\n");

    const summary = await twin.runCli(["config"]);
    expect(summary.code).toBe(0);
    expect(summary.stdout).toContain("sync-config: false");
    expect(summary.stdout).toContain("folders: all");
    expect(summary.stdout).not.toContain("pending_catchup:");

    const cats = await twin.runCli(["config", "get", "categories"]);
    expect(cats.code).toBe(0);
    expect(cats.stdout.trimEnd().split("\n")).toEqual([
      "appearance",
      "snippets",
      "hotkeys",
      "corePlugins",
      "other",
    ]);

    // Writes fail with exit 1 while sync --watch holds daemon.lock.
    expect((await twin.runCli(["config", "set", "mass-delete-files", "5"])).code).toBe(1);

    // 2. Folder exclusion & live re-include catch-up (local delete never reaches A).
    await twin.stopWatch(0);
    expect((await twin.runCli(["config", "exclude", "folder", "Private"])).code).toBe(0);
    const foldersTsv = await twin.runCli(["config", "get", "folders"]);
    expect(foldersTsv.code).toBe(0);
    expect(foldersTsv.stdout).toBe("excluded\tPrivate/\n");

    await unlink(path.join(twin.twinDir, "Private", "secret.md"));
    await upsertVaultFile(A, "Private/secret.md", "secret v2\n");
    await commitPath(A, "Private/secret.md");
    await vaultDelete(A, "Private/gone.md");
    await A.eval(`await app.plugins.plugins.geode.pushNow(); return true;`);

    const incFolder = await twin.runCli([
      "config",
      "include",
      "folder",
      "Private",
      "--passphrase-file",
      twin.passphraseFile,
    ]);
    expect(incFolder.code).toBe(0);
    expect(await readTwinFile(twin.twinDir, "Private/secret.md")).toBe("secret v2\n");
    expect(existsSync(path.join(twin.twinDir, "Private", "gone.md"))).toBe(false);
    expect(await vaultFile(A, "Private/secret.md")).toBe("secret v2\n");
    const savedAfterInclude = JSON.parse(
      await readFile(path.join(twin.stateDir, "settings.json"), "utf8"),
    ) as { pendingCatchUpFolders: string[] };
    expect(savedAfterInclude.pendingCatchUpFolders).toEqual([]);

    // 3. Nested exception: exclude Projects, include Projects/Active.
    expect((await twin.runCli(["config", "exclude", "folder", "Projects"])).code).toBe(0);
    expect(
      (await twin.runCli([
        "config",
        "include",
        "folder",
        "Projects/Active",
        "--passphrase-file",
        twin.passphraseFile,
      ])).code,
    ).toBe(0);
    await twin.startWatch();

    await upsertVaultFile(A, "Projects/Active/a.md", "active\n");
    await upsertVaultFile(A, "Projects/Other/b.md", "other\n");
    await commitPath(A, "Projects/Active/a.md");
    await commitPath(A, "Projects/Other/b.md");
    await waitForTwinFile(twin.twinDir, "Projects/Active/a.md", "active\n");
    await new Promise((r) => setTimeout(r, 3_000));
    expect(existsSync(path.join(twin.twinDir, "Projects", "Other", "b.md"))).toBe(false);

    // 4. Config sync, categories, and plugins.
    await A.eval(`
      app.plugins.plugins.geode.pluginSettings.syncObsidianConfig = true;
      app.plugins.plugins.geode.pluginSettings.syncedPlugins = ['sample-plugin'];
      app.plugins.plugins.geode.setSyncObsidianConfig(true);
      await app.plugins.plugins.geode.saveSettings();
      return true;
    `);
    await twin.stopWatch(0);
    expect((await twin.runCli(["config", "set", "sync-config", "true"])).code).toBe(0);
    expect((await twin.runCli(["config", "exclude", "category", "snippets"])).code).toBe(0);
    expect((await twin.runCli(["config", "include", "plugin", "sample-plugin"])).code).toBe(0);
    expect((await twin.runCli(["config", "include", "plugin", "geode"])).code).toBe(64);
    await twin.startWatch();

    await vaultWriteRaw(A, ".obsidian/snippets/s.css", "body { color: red; }\n");
    await vaultWriteRaw(A, ".obsidian/plugins/sample-plugin/data.json", '{"ok":true}');
    await A.eval(`await app.plugins.plugins.geode.pushNow(); return true;`);
    await waitForTwinFile(twin.twinDir, ".obsidian/plugins/sample-plugin/data.json", '{"ok":true}');
    await new Promise((r) => setTimeout(r, 3_000));
    expect(existsSync(path.join(twin.twinDir, ".obsidian", "snippets", "s.css"))).toBe(false);

    await twin.stopWatch(0);
    expect(
      (await twin.runCli([
        "config",
        "include",
        "category",
        "snippets",
        "--passphrase-file",
        twin.passphraseFile,
      ])).code,
    ).toBe(0);
    expect(await readTwinFile(twin.twinDir, ".obsidian/snippets/s.css")).toBe(
      "body { color: red; }\n",
    );

    // 5. Scalar settings & validation guards.
    expect((await twin.runCli(["config", "set", "mass-delete-files", "5"])).code).toBe(0);
    expect((await twin.runCli(["config", "set", "mass-delete-percent", "50"])).code).toBe(0);
    expect((await twin.runCli(["config", "set", "unlock-timeout", "48"])).code).toBe(0);
    expect((await twin.runCli(["config", "get", "mass-delete-files"])).stdout).toBe("5\n");
    expect((await twin.runCli(["config", "get", "mass-delete-percent"])).stdout).toBe("50\n");
    expect((await twin.runCli(["config", "get", "unlock-timeout"])).stdout).toBe("48\n");

    expect((await twin.runCli(["config", "set", "mass-delete-percent", "101"])).code).toBe(64);
    expect((await twin.runCli(["config", "set", "unlock-timeout", "0"])).code).toBe(64);
    expect((await twin.runCli(["config", "set", "debug-logging", "true"])).code).toBe(64);
    expect((await twin.runCli(["config", "get", "trash-retention"])).code).toBe(64);

    await mkdir(`${fresh}/twin`, { recursive: true });
    expect(await runInStateDir(`${fresh}/state`, `${fresh}/twin`, ["config"])).toBe(78);
  } finally {
    await pair.stop();
    await rm(fresh, { recursive: true, force: true });
  }
});
