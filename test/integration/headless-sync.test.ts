// #131: real-disk and real-server integration suite for the headless CLI host.

import { assert, assertEquals, assertExists, assertRejects } from "@std/assert";
import { type CliIo, runCliCommand } from "../../cli/commands.ts";
import { deriveAuthKey, deriveKeys, makeVerifier, type VaultKeys } from "../../core/crypto.ts";
import { hashPathHex, toHex } from "../../core/hash.ts";
import { b64encode, RENAME_MARKER, RENAME_NOTE } from "../../core/protocol.ts";
import { saveKeyCache } from "../../plugin/plumbing/key-cache.ts";
import { subscribeLog } from "../../plugin/plumbing/log.ts";
import { makeRekeyClient, putVaultAuth } from "../../plugin/plumbing/rekey-client.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../plugin/plumbing/settings-types.ts";
import { isConflictPath } from "../../plugin/sync/conflicts.ts";
import { runRekey } from "../../plugin/sync/rekey-run.ts";
import { hashDeviceToken } from "../../server/auth.ts";
import {
  memoryCursor,
  pathVersionCount,
  startTestServer,
  TEST_KDF,
  TestPlugin,
  type TestServer,
  trashCount,
  versionCount,
  waitFor,
} from "../two-vault-driver.ts";

const PASSPHRASE = "test";
const COMMAND_TIMEOUT_MS = 30_000;
const SYNC_TIMEOUT_SEC = 20;

interface TwinPair {
  root: string;
  twinDir: string;
  stateDir: string;
  passFile: string;
  tokenFile: string;
  server: TestServer;
  vaultId: string;
  salt: Uint8Array;
  keys: VaultKeys;
  plugin: TestPlugin;
  stop: () => Promise<void>;
}

function withTimeout<T>(promise: Promise<T>, label: string, ms = COMMAND_TIMEOUT_MS): Promise<T> {
  let id = 0;
  const timeout = new Promise<never>((_, reject) => {
    id = setTimeout(() => reject(new Error(`timed out waiting for ${label} after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(id));
}

function makeIo(signal?: AbortSignal): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      promptSecret: () => null,
      env: { get: () => undefined },
      signal,
    },
  };
}

function runSyncOnePass(
  stateDir: string,
  twinDir: string,
): Promise<{ code: number; err: string[] }> {
  const { io, err } = makeIo();
  return withTimeout(
    runCliCommand(
      {
        kind: "sync",
        stateDir,
        twinDir,
        verbose: false,
        watch: false,
        timeoutSec: SYNC_TIMEOUT_SEC,
      },
      io,
    ).then((code) => ({ code, err })),
    "cli sync one-pass",
  );
}

async function startWatch(
  stateDir: string,
  twinDir: string,
): Promise<{ controller: AbortController; done: Promise<number> }> {
  const controller = new AbortController();
  const { io, err } = makeIo(controller.signal);
  let sawWatchStarted = false;
  let sawSyncLive = false;
  let sawInitialReconcile = false;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const unsub = subscribeLog((entry) => {
    if (entry.msg === "watch started") sawWatchStarted = true;
    if (entry.msg === "sync live") sawSyncLive = true;
    if (sawSyncLive && entry.msg === "handleReconcilerOps started") sawInitialReconcile = true;
    if (sawWatchStarted && sawInitialReconcile) resolveReady();
  });
  const done = runCliCommand(
    {
      kind: "sync",
      stateDir,
      twinDir,
      verbose: false,
      watch: true,
      timeoutSec: SYNC_TIMEOUT_SEC,
    },
    io,
  );
  try {
    const outcome = await withTimeout(
      Promise.race([
        ready.then(() => "ready" as const),
        done.then((code) => ({ exited: code })),
      ]),
      "watch ready",
    );
    if (outcome !== "ready") {
      throw new Error(`watch exited early (${outcome.exited}): ${err.join("")}`);
    }
  } finally {
    unsub();
  }
  return { controller, done };
}

async function runSubprocess(
  args: string[],
  label: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = new Deno.Command(Deno.execPath(), {
    args,
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  let id = 0;
  const timeout = new Promise<never>((_, reject) => {
    id = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      reject(new Error(`timed out waiting for ${label} after ${COMMAND_TIMEOUT_MS}ms`));
    }, COMMAND_TIMEOUT_MS);
  });
  try {
    const output = await Promise.race([child.output(), timeout]);
    return {
      code: output.code,
      stdout: new TextDecoder().decode(output.stdout),
      stderr: new TextDecoder().decode(output.stderr),
    };
  } finally {
    clearTimeout(id);
  }
}

function maxSeq(server: TestServer, vaultId: string): number {
  const row = server.db
    .prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM file_versions WHERE vault_id = ?")
    .get(vaultId) as { s: number };
  return row.s;
}

function headRow(
  server: TestServer,
  vaultId: string,
  pathHash: string,
): { version: number; deleted: number; rename_mark: number } | null {
  return (server.db
    .prepare(
      "SELECT version, deleted, rename_mark FROM file_versions WHERE vault_id = ? AND path_hash = ? ORDER BY version DESC LIMIT 1",
    )
    .get(vaultId, pathHash) ?? null) as {
      version: number;
      deleted: number;
      rename_mark: number;
    } | null;
}

function listTwinFiles(twinDir: string): string[] {
  const out: string[] = [];
  function walk(dir: string, prefix: string): void {
    for (const entry of Deno.readDirSync(dir)) {
      if (entry.name === ".obsidian") continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory) walk(`${dir}/${entry.name}`, rel);
      else if (entry.isFile) out.push(rel);
    }
  }
  walk(twinDir, "");
  return out.sort();
}

async function withTwinPair(opts: { joinTwin?: boolean } = {}): Promise<TwinPair> {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-headless-" }));
  const twinDir = `${root}/twin`;
  const stateDir = `${root}/state`;
  Deno.mkdirSync(twinDir);
  const passFile = `${root}/pass.txt`;
  const tokenFile = `${root}/token.txt`;
  const server = startTestServer();
  Deno.writeTextFileSync(passFile, `${PASSPHRASE}\n`, { mode: 0o600 });
  Deno.writeTextFileSync(tokenFile, `${server.adminToken}\n`, { mode: 0o600 });

  const vaultId = crypto.randomUUID();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keys = await deriveKeys(PASSPHRASE, salt, {
    opsLimit: TEST_KDF.ops,
    memLimit: TEST_KDF.mem,
  });
  const verifierB64 = b64encode(await makeVerifier(keys));
  server.db.run(
    "INSERT INTO vaults(id, name, salt, created_at, verifier, argon2_ops, argon2_mem) VALUES(?,?,?,?,?,?,?)",
    vaultId,
    "test-vault",
    salt,
    Date.now(),
    verifierB64,
    TEST_KDF.ops,
    TEST_KDF.mem,
  );

  const pluginDeviceId = crypto.randomUUID();
  const pluginToken = crypto.randomUUID();
  server.db.run(
    "INSERT INTO devices(id, vault_id, name, token) VALUES(?,?,?,?)",
    pluginDeviceId,
    vaultId,
    "device-A",
    hashDeviceToken(pluginToken),
  );
  const plugin = new TestPlugin({
    url: server.url,
    vaultId,
    deviceId: pluginDeviceId,
    deviceToken: pluginToken,
    passphrase: PASSPHRASE,
    saltBytes: salt,
    verifierB64,
    deviceName: "device-A",
  });
  await plugin.start();
  await plugin.reconcileNow();

  if (opts.joinTwin !== false) {
    const twinDeviceId = crypto.randomUUID();
    const twinToken = crypto.randomUUID();
    server.db.run(
      "INSERT INTO devices(id, vault_id, name, token) VALUES(?,?,?,?)",
      twinDeviceId,
      vaultId,
      "twin",
      hashDeviceToken(twinToken),
    );
    Deno.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const settings: PluginSettings = {
      ...DEFAULT_SETTINGS,
      serverUrl: server.url,
      vaultId,
      vaultName: "test-vault",
      deviceId: twinDeviceId,
      deviceName: "twin",
      deviceToken: twinToken,
      salt: b64encode(salt),
      verifier: verifierB64,
      argon2Params: TEST_KDF,
      unlockTimeoutHours: 876_000,
    };
    Deno.writeTextFileSync(`${stateDir}/settings.json`, `${JSON.stringify(settings, null, 2)}\n`, {
      mode: 0o600,
    });
    saveKeyCache(
      (json) => Deno.writeTextFileSync(`${stateDir}/key-cache.json`, json, { mode: 0o600 }),
      keys,
    );
  }

  return {
    root,
    twinDir,
    stateDir,
    passFile,
    tokenFile,
    server,
    vaultId,
    salt,
    keys,
    plugin,
    stop: async () => {
      plugin.stop();
      await server.stop();
      try {
        Deno.removeSync(root, { recursive: true });
      } catch {
        // best-effort cleanup
      }
    },
  };
}

Deno.test("headless-sync - join via CLI subprocess populates state and pulls seeded file", async () => {
  const pair = await withTwinPair({ joinTwin: false });
  try {
    pair.plugin.fakeVault.write("seeded.md", "hello from server");
    await withTimeout(pair.plugin.flushPending(), "seed flush");
    await waitFor(() => versionCount(pair.server, pair.vaultId) >= 1, "seeded file on server");

    const joinRes = await runSubprocess(
      [
        "task",
        "geode",
        "join",
        "--server",
        pair.server.url,
        "--vault",
        pair.vaultId,
        "--device",
        "twin",
        "--admin-token-file",
        pair.tokenFile,
        "--passphrase-file",
        pair.passFile,
        "--state-dir",
        pair.stateDir,
        "--twin",
        pair.twinDir,
      ],
      "geode join subprocess",
    );
    assertEquals(joinRes.code, 0, `join stderr: ${joinRes.stderr}`);
    assertEquals(Deno.statSync(`${pair.stateDir}/settings.json`).mode! & 0o777, 0o600);
    assertEquals(Deno.statSync(`${pair.stateDir}/key-cache.json`).mode! & 0o777, 0o600);

    const deviceRow = pair.server.db
      .prepare("SELECT id FROM devices WHERE vault_id = ? AND name = ?")
      .get(pair.vaultId, "twin") as { id: string } | undefined;
    assertExists(deviceRow, "twin device row should exist in server.db");

    const statusRes = await runSubprocess(
      ["task", "geode", "status", "--state-dir", pair.stateDir, "--twin", pair.twinDir],
      "geode status subprocess",
    );
    assertEquals(statusRes.code, 0, `status stderr: ${statusRes.stderr}`);
    assert(statusRes.stdout.includes("configured: true"), statusRes.stdout);

    const syncRes = await runSubprocess(
      [
        "task",
        "geode",
        "sync",
        "--state-dir",
        pair.stateDir,
        "--twin",
        pair.twinDir,
        "--timeout",
        String(SYNC_TIMEOUT_SEC),
      ],
      "geode sync subprocess",
    );
    assertEquals(syncRes.code, 0, `sync stderr: ${syncRes.stderr}`);
    assertEquals(Deno.readTextFileSync(`${pair.twinDir}/seeded.md`), "hello from server");
  } finally {
    await pair.stop();
  }
});

Deno.test("headless-sync - push from disk via --watch syncs note and ignores .obsidian", async () => {
  const pair = await withTwinPair();
  try {
    Deno.mkdirSync(`${pair.twinDir}/.obsidian`, { recursive: true });
    Deno.writeTextFileSync(`${pair.twinDir}/.obsidian/app.json`, '{"vimMode":true}');

    const watch = await startWatch(pair.stateDir, pair.twinDir);
    try {
      Deno.writeTextFileSync(`${pair.twinDir}/note.md`, "hello from disk");
      await withTimeout(
        pair.plugin.waitForVersion("note.md", 1, 15_000),
        "plugin receives note.md",
      );
      assertEquals(
        new TextDecoder().decode(await pair.plugin.fakeVault.readBinary("note.md")),
        "hello from disk",
      );
      assertEquals(versionCount(pair.server, pair.vaultId), 1, "only note.md should sync");
      assertEquals(pair.plugin.fakeVault.fileExists(".obsidian/app.json"), false);
    } finally {
      watch.controller.abort();
      assertEquals(await withTimeout(watch.done, "watch stop"), 0);
    }
  } finally {
    await pair.stop();
  }
});

Deno.test("headless-sync - pull to disk via --watch preserves mtime, cursor, and suppresses self-write loop", async () => {
  const pair = await withTwinPair();
  try {
    Deno.mkdirSync(`${pair.twinDir}/.obsidian`, { recursive: true });
    Deno.writeTextFileSync(`${pair.twinDir}/.obsidian/app.json`, '{"vimMode":true}');

    const watch = await startWatch(pair.stateDir, pair.twinDir);
    try {
      const mtime = 1_700_000_001_000;
      pair.plugin.fakeVault.write("sub/from-plugin.md", "hello from plugin", { mtime });
      await withTimeout(pair.plugin.flushPending(), "plugin flush");
      const expectedSeq = maxSeq(pair.server, pair.vaultId);

      const diskPath = `${pair.twinDir}/sub/from-plugin.md`;
      await waitFor(
        () => {
          try {
            return Deno.statSync(diskPath).mtime?.getTime() === mtime;
          } catch {
            return false;
          }
        },
        "twin disk pull with mtime",
        15_000,
      );

      assertEquals(Deno.readTextFileSync(diskPath), "hello from plugin");
      assertEquals(Deno.statSync(diskPath).mtime?.getTime(), mtime);

      let resolveScan!: () => void;
      let rejectScan!: (err: Error) => void;
      const postApplyScan = new Promise<void>((resolve, reject) => {
        resolveScan = resolve;
        rejectScan = reject;
      });
      const unsubScan = subscribeLog((entry) => {
        if (entry.msg !== "handleReconcilerOps started") return;
        if (entry.fields.count === 0) resolveScan();
        else rejectScan(new Error(`unexpected echo ops: ${JSON.stringify(entry.fields)}`));
      });
      try {
        await withTimeout(postApplyScan, "post-apply watcher scan", 15_000);
      } finally {
        unsubScan();
      }

      assertEquals(versionCount(pair.server, pair.vaultId), 1, "no self-write echo commits");
      assertEquals(pair.plugin.fakeVault.fileExists(".obsidian/app.json"), false);

      watch.controller.abort();
      assertEquals(await withTimeout(watch.done, "watch stop"), 0);

      const status = makeIo();
      const statusCode = await withTimeout(
        runCliCommand(
          { kind: "status", stateDir: pair.stateDir, twinDir: pair.twinDir, verbose: false },
          status.io,
        ),
        "cli status",
      );
      assertEquals(statusCode, 0);
      assert(status.out.join("").includes(`cursor_seq: ${expectedSeq}`), status.out.join(""));
    } finally {
      watch.controller.abort();
      await withTimeout(watch.done, "watch teardown").catch(() => {});
    }
  } finally {
    await pair.stop();
  }
});

Deno.test("headless-sync - 3-way merge combines non-overlapping offline edits cleanly", async () => {
  const pair = await withTwinPair();
  try {
    pair.plugin.fakeVault.write("doc.md", "line 1\nline 2\nline 3\nline 4\nline 5\n");
    await withTimeout(pair.plugin.flushPending(), "seed doc.md");
    assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);

    pair.plugin.fakeVault.write("doc.md", "line 1 A\nline 2\nline 3\nline 4\nline 5\n");
    await withTimeout(pair.plugin.flushPending(), "plugin edit");
    await waitFor(() => versionCount(pair.server, pair.vaultId) >= 2, "plugin v2 on server");

    Deno.writeTextFileSync(
      `${pair.twinDir}/doc.md`,
      "line 1\nline 2\nline 3\nline 4\nline 5 twin\n",
    );

    const mergeRes = await runSyncOnePass(pair.stateDir, pair.twinDir);
    assertEquals(mergeRes.code, 0, mergeRes.err.join(""));

    const expected = "line 1 A\nline 2\nline 3\nline 4\nline 5 twin\n";
    assertEquals(Deno.readTextFileSync(`${pair.twinDir}/doc.md`), expected);
    assertEquals(listTwinFiles(pair.twinDir).filter(isConflictPath), []);
    await withTimeout(pair.plugin.waitForVersion("doc.md", 3, 15_000), "plugin receives merge v3");
    assertEquals(
      new TextDecoder().decode(await pair.plugin.fakeVault.readBinary("doc.md")),
      expected,
    );
    assertEquals(versionCount(pair.server, pair.vaultId), 3);
  } finally {
    await pair.stop();
  }
});

Deno.test("headless-sync - overlapping conflict writes conflict sibling and replicates on second pass", async () => {
  const pair = await withTwinPair();
  try {
    pair.plugin.fakeVault.write("doc.md", "line 1\nline 2\nline 3\n");
    await withTimeout(pair.plugin.flushPending(), "seed doc.md");
    assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);

    const serverWinner = "line 1\nplugin edited line 2\nline 3\n";
    const twinLoser = "line 1\ntwin edited line 2\nline 3\n";
    pair.plugin.fakeVault.write("doc.md", serverWinner);
    await withTimeout(pair.plugin.flushPending(), "plugin conflict edit");
    await waitFor(() => versionCount(pair.server, pair.vaultId) >= 2, "plugin v2 on server");

    Deno.writeTextFileSync(`${pair.twinDir}/doc.md`, twinLoser);

    assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);
    assertEquals(Deno.readTextFileSync(`${pair.twinDir}/doc.md`), serverWinner);

    const conflicts = listTwinFiles(pair.twinDir).filter(isConflictPath);
    assertEquals(conflicts.length, 1, `expected 1 conflict file, got ${JSON.stringify(conflicts)}`);
    const conflictPath = conflicts[0];
    assertEquals(Deno.readTextFileSync(`${pair.twinDir}/${conflictPath}`), twinLoser);

    // Conflict file is written through DiskVault (no-op events), so a second sync pass commits it.
    assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);

    await withTimeout(
      pair.plugin.waitForVersion(conflictPath, 1, 15_000),
      "plugin receives conflict file",
    );
    assertEquals(
      new TextDecoder().decode(await pair.plugin.fakeVault.readBinary(conflictPath)),
      twinLoser,
    );
    assert(
      pathVersionCount(pair.server, pair.vaultId, hashPathHex(pair.keys.mac_key, "doc.md")) >= 2,
    );
    assert(
      pathVersionCount(pair.server, pair.vaultId, hashPathHex(pair.keys.mac_key, conflictPath)) >=
        1,
    );
  } finally {
    await pair.stop();
  }
});

Deno.test("headless-sync - disk rename records marker and note without trashing", async () => {
  const pair = await withTwinPair();
  try {
    pair.plugin.fakeVault.write("old.md", "rename body");
    await withTimeout(pair.plugin.flushPending(), "seed old.md");
    assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);

    Deno.renameSync(`${pair.twinDir}/old.md`, `${pair.twinDir}/new.md`);
    assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);

    await withTimeout(pair.plugin.waitForVersion("new.md", 1, 15_000), "plugin receives new.md");
    await withTimeout(pair.plugin.waitForDeleted("old.md", 15_000), "plugin deletes old.md");
    assertEquals(
      new TextDecoder().decode(await pair.plugin.fakeVault.readBinary("new.md")),
      "rename body",
    );

    const oldHead = headRow(pair.server, pair.vaultId, hashPathHex(pair.keys.mac_key, "old.md"));
    const newHead = headRow(pair.server, pair.vaultId, hashPathHex(pair.keys.mac_key, "new.md"));
    assertExists(oldHead);
    assertExists(newHead);
    assertEquals([oldHead.deleted, oldHead.rename_mark], [1, RENAME_MARKER]);
    assertEquals([newHead.deleted, newHead.rename_mark], [0, RENAME_NOTE]);
    assertEquals(trashCount(pair.server, pair.vaultId), 0);
  } finally {
    await pair.stop();
  }
});

Deno.test("headless-sync - mass-delete hold blocks deletes with exit 78 and holds-resolve restores all", async () => {
  const pair = await withTwinPair();
  try {
    for (let i = 0; i < 25; i++) {
      pair.plugin.fakeVault.write(`n-${String(i).padStart(2, "0")}.md`, `note ${i}`);
    }
    await withTimeout(pair.plugin.flushPending(), "seed 25 notes");
    await waitFor(() => versionCount(pair.server, pair.vaultId) >= 25, "25 notes on server");

    assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);
    assertEquals(listTwinFiles(pair.twinDir).length, 25);

    const deleted = Array.from({ length: 20 }, (_, i) => `n-${String(i).padStart(2, "0")}.md`);
    for (const rel of deleted) Deno.removeSync(`${pair.twinDir}/${rel}`);

    const holdSync = await runSyncOnePass(pair.stateDir, pair.twinDir);
    assertEquals(holdSync.code, 78);
    assertEquals(versionCount(pair.server, pair.vaultId), 25);
    assertEquals(trashCount(pair.server, pair.vaultId), 0);
    assertEquals(pair.plugin.fakeVault.files.size, 25);

    const holdsIo = makeIo();
    const holdsCode = await withTimeout(
      runCliCommand(
        { kind: "holds", stateDir: pair.stateDir, twinDir: pair.twinDir, verbose: false },
        holdsIo.io,
      ),
      "cli holds",
    );
    assertEquals(holdsCode, 0);
    const holdsOut = holdsIo.out.join("");
    for (const rel of deleted) assert(holdsOut.includes(rel), `missing ${rel} in holds output`);

    const resolveIo = makeIo();
    const resolveCode = await withTimeout(
      runCliCommand(
        {
          kind: "holds-resolve",
          stateDir: pair.stateDir,
          twinDir: pair.twinDir,
          verbose: false,
          mode: { kind: "restore-all" },
        },
        resolveIo.io,
      ),
      "cli holds-resolve",
    );
    assertEquals(resolveCode, 0, resolveIo.err.join(""));
    assertEquals(listTwinFiles(pair.twinDir).length, 25);
    assertEquals(Deno.readTextFileSync(`${pair.twinDir}/n-00.md`), "note 0");

    const settings = JSON.parse(
      Deno.readTextFileSync(`${pair.stateDir}/settings.json`),
    ) as PluginSettings;
    assertEquals(settings.massDeleteHold, null);
  } finally {
    await pair.stop();
  }
});

Deno.test("headless-sync - restart catch-up applies offline changes using cached keys", async () => {
  const pair = await withTwinPair();
  try {
    pair.plugin.fakeVault.write("base.md", "base v1");
    pair.plugin.fakeVault.write("drop.md", "drop me");
    await withTimeout(pair.plugin.flushPending(), "seed baseline");
    assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);
    const s1 = maxSeq(pair.server, pair.vaultId);

    pair.plugin.fakeVault.write("added.md", "added offline");
    pair.plugin.fakeVault.write("base.md", "base v2");
    await pair.plugin.fakeVault.delete("drop.md");
    await withTimeout(pair.plugin.flushPending(), "offline changes");
    await waitFor(() => maxSeq(pair.server, pair.vaultId) >= s1 + 3, "3 offline changes on server");
    const s2 = maxSeq(pair.server, pair.vaultId);
    const versionsBefore = versionCount(pair.server, pair.vaultId);

    assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);

    assertEquals(Deno.readTextFileSync(`${pair.twinDir}/added.md`), "added offline");
    assertEquals(Deno.readTextFileSync(`${pair.twinDir}/base.md`), "base v2");
    await assertRejects(() => Deno.stat(`${pair.twinDir}/drop.md`), Deno.errors.NotFound);
    assertEquals(versionCount(pair.server, pair.vaultId), versionsBefore);

    const status = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand(
          { kind: "status", stateDir: pair.stateDir, twinDir: pair.twinDir, verbose: false },
          status.io,
        ),
        "cli status",
      ),
      0,
    );
    assert(status.out.join("").includes(`cursor_seq: ${s2}`), status.out.join(""));
  } finally {
    await pair.stop();
  }
});

Deno.test("headless-sync - re-key elsewhere stops watch with 78, clears cache, and unlock resumes sync", async () => {
  const pair = await withTwinPair();
  try {
    pair.plugin.fakeVault.write("note.md", "before rekey");
    await withTimeout(pair.plugin.flushPending(), "seed note.md");
    assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);

    const watch = await startWatch(pair.stateDir, pair.twinDir);
    try {
      const authKeyHex = toHex(deriveAuthKey(pair.keys));
      await withTimeout(
        putVaultAuth(
          pair.server.url,
          pair.vaultId,
          pair.plugin.pluginSettings.deviceToken,
          authKeyHex,
          pair.server.adminToken,
        ),
        "putVaultAuth",
      );
      const newKeys = await deriveKeys("newpass", pair.salt, {
        opsLimit: TEST_KDF.ops,
        memLimit: TEST_KDF.mem,
      });
      await withTimeout(
        runRekey({
          oldKeys: pair.keys,
          newKeys,
          params: TEST_KDF,
          mode: "replace",
          client: makeRekeyClient(
            pair.server.url,
            pair.vaultId,
            pair.plugin.pluginSettings.deviceToken,
            authKeyHex,
          ),
          cursor: memoryCursor(),
        }),
        "runRekey",
      );

      assertEquals(await withTimeout(watch.done, "watch stop on rekey", 15_000), 78);
      await assertRejects(() => Deno.stat(`${pair.stateDir}/key-cache.json`), Deno.errors.NotFound);

      const newPassFile = `${pair.root}/newpass.txt`;
      Deno.writeTextFileSync(newPassFile, "newpass\n", { mode: 0o600 });
      const unlockRes = await withTimeout(
        runCliCommand(
          {
            kind: "unlock",
            stateDir: pair.stateDir,
            twinDir: pair.twinDir,
            verbose: false,
            passphraseFile: newPassFile,
          },
          makeIo().io,
        ),
        "cli unlock after rekey",
      );
      assertEquals(unlockRes, 0);

      Deno.writeTextFileSync(`${pair.twinDir}/after-rekey.md`, "after rekey");
      assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);

      await withTimeout(pair.plugin.unlock("newpass"), "plugin unlock newpass", 15_000);
      await withTimeout(
        pair.plugin.waitForVersion("after-rekey.md", 1, 15_000),
        "plugin receives after-rekey.md",
      );
      assertEquals(
        new TextDecoder().decode(await pair.plugin.fakeVault.readBinary("after-rekey.md")),
        "after rekey",
      );
      assertEquals(
        pathVersionCount(pair.server, pair.vaultId, hashPathHex(newKeys.mac_key, "after-rekey.md")),
        1,
      );
    } finally {
      watch.controller.abort();
      await withTimeout(watch.done, "watch teardown").catch(() => {});
    }
  } finally {
    await pair.stop();
  }
});

Deno.test("headless-sync - version block stops sync with exit 78 and recovers once cleared", async () => {
  const pair = await withTwinPair();
  try {
    Deno.writeTextFileSync(`${pair.twinDir}/blocked.md`, "wait for unblock");

    Deno.env.set("GEODE_MIN_PLUGIN_VERSION", "99.0.0");
    try {
      const blockedRes = await runSyncOnePass(pair.stateDir, pair.twinDir);
      assertEquals(blockedRes.code, 78);
      assertEquals(versionCount(pair.server, pair.vaultId), 0);
    } finally {
      Deno.env.delete("GEODE_MIN_PLUGIN_VERSION");
    }

    assertEquals((await runSyncOnePass(pair.stateDir, pair.twinDir)).code, 0);
    await withTimeout(
      pair.plugin.waitForVersion("blocked.md", 1, 15_000),
      "plugin receives blocked.md",
    );
    assertEquals(
      new TextDecoder().decode(await pair.plugin.fakeVault.readBinary("blocked.md")),
      "wait for unblock",
    );
  } finally {
    await pair.stop();
  }
});
