// #130: offline unit tests for CLI commands, HeadlessHost events, and watcher onError.

import { assert, assertEquals, assertRejects } from "@std/assert";
import { type CliIo, runCliCommand } from "../../../cli/commands.ts";
import { HeadlessHost, type HeadlessStopReason } from "../../../cli/host.ts";
import { createWatcher } from "../../../cli/watcher.ts";
import { deriveKeys, makeVerifier } from "../../../core/crypto.ts";
import { b64encode } from "../../../core/protocol.ts";
import { log } from "../../../plugin/plumbing/log.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";

const TEST_KDF = { ops: 1, mem: 8192 };
const realWebSocket = globalThis.WebSocket;

class FakeWebSocket extends EventTarget {
  static mode: "live" | "blocked" | "rekey" = "live";
  readyState = 0;
  binaryType = "arraybuffer";
  constructor(_url: string, _protocols?: string | string[]) {
    super();
    setTimeout(() => {
      if (this.readyState === 3) return;
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }, 0);
  }
  send(data: string | ArrayBufferLike): void {
    if (typeof data !== "string") return;
    const msg = JSON.parse(data) as { type: string };
    if (msg.type !== "client_hello") return;
    setTimeout(() => {
      if (this.readyState === 3) return;
      if (FakeWebSocket.mode === "blocked") {
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "server_version_mismatch",
              server_version: "9.9.9",
              client_version: "0.0.0",
            }),
          }),
        );
        return;
      }
      if (FakeWebSocket.mode === "rekey") {
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "server_hello_ack",
              seq: 0,
              verifier_hash: "other-verifier",
            }),
          }),
        );
        return;
      }
      this.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "server_hello_ack",
            seq: 0,
            vault_name: "Test Vault",
            server_version: "1.0.0",
          }),
        }),
      );
    }, 0);
  }
  close(): void {
    this.readyState = 3;
  }
}

async function makeDirs() {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-cmd-" }));
  const twinDir = `${root}/twin`;
  const stateDir = `${root}/state`;
  await Deno.mkdir(twinDir);
  return {
    root,
    twinDir,
    stateDir,
    cleanup: () => Deno.removeSync(root, { recursive: true }),
  };
}

function makeIo(promptValue: string | null = null): {
  io: CliIo;
  out: string[];
  err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      promptSecret: () => promptValue,
      env: { get: () => undefined },
    },
  };
}

async function seedConfiguredState(
  stateDir: string,
  overrides: Partial<PluginSettings> = {},
): Promise<{ passFile: string }> {
  await Deno.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keys = await deriveKeys("test-passphrase", salt, {
    opsLimit: TEST_KDF.ops,
    memLimit: TEST_KDF.mem,
  });
  const verifier = b64encode(await makeVerifier(keys));
  const settings: PluginSettings = {
    ...DEFAULT_SETTINGS,
    serverUrl: "http://127.0.0.1:1",
    vaultId: "vault-1",
    vaultName: "Test Vault",
    deviceId: "dev-1",
    deviceName: "twin-box",
    deviceToken: "tok-1",
    salt: b64encode(salt),
    verifier,
    argon2Params: TEST_KDF,
    unlockTimeoutHours: 876_000,
    ...overrides,
  };
  await Deno.writeTextFile(`${stateDir}/settings.json`, JSON.stringify(settings, null, 2), {
    mode: 0o600,
  });
  const passFile = `${stateDir}/../pass.txt`;
  await Deno.writeTextFile(passFile, "test-passphrase\n");
  return { passFile };
}

Deno.test("cli-commands - status on unconfigured dir creates nothing and omits vault fields", async () => {
  const d = await makeDirs();
  try {
    const { io, out } = makeIo();
    const code = await runCliCommand(
      { kind: "status", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
      io,
    );
    assertEquals(code, 0);
    await assertRejects(() => Deno.stat(d.stateDir), Deno.errors.NotFound);
    const text = out.join("");
    assert(text.includes("configured: false"));
    assert(text.includes("daemon: stopped"));
    assert(!text.includes("server:"));
    assert(!text.includes("cursor_seq:"));
  } finally {
    d.cleanup();
  }
});

Deno.test("cli-commands - status and holds read persisted state while HeadlessHost holds daemon.lock", async () => {
  const d = await makeDirs();
  try {
    await seedConfiguredState(d.stateDir, {
      massDeleteHold: {
        files: [{ path: "a.md", mtime: 1000 }, { path: "b.md", mtime: 2000 }],
        totalTracked: 5,
        detectedAt: 1_700_000_000_000,
      },
    });
    await Deno.writeTextFile(
      `${d.stateDir}/local-files.json`,
      JSON.stringify([
        { path: "a.md", deleted: false },
        { path: "a (conflict Dev 2026-01-01 120000).md", deleted: false },
        { path: "gone.md", deleted: true },
      ]),
    );
    await Deno.writeTextFile(
      `${d.stateDir}/sync-cursor.json`,
      JSON.stringify({ last_seen_seq: 42, last_backup_at: 1_700_000_000_000 }),
    );

    const host = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      const statusIo = makeIo();
      const statusCode = await runCliCommand(
        { kind: "status", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        statusIo.io,
      );
      assertEquals(statusCode, 0);
      const statusOut = statusIo.out.join("");
      assert(statusOut.includes("configured: true"));
      assert(statusOut.includes("daemon: running"));
      assert(statusOut.includes("cursor_seq: 42"));
      assert(statusOut.includes("tracked_files: 2"));
      assert(statusOut.includes("conflicts: 1"));
      assert(statusOut.includes("mass_delete_hold: 2 missing of 5 tracked"));
      assert(!statusOut.includes("paused:"));
      assert(!statusOut.includes("resync_stop:"));
      assert(!statusOut.includes("rejoin_incomplete:"));

      const holdsIo = makeIo();
      const holdsCode = await runCliCommand(
        { kind: "holds", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        holdsIo.io,
      );
      assertEquals(holdsCode, 0);
      const holdsOut = holdsIo.out.join("");
      assert(holdsOut.includes("2 missing of 5 tracked"));
      assert(holdsOut.includes("a.md"));
      assert(holdsOut.includes("b.md"));
    } finally {
      await host.shutdown();
    }
  } finally {
    d.cleanup();
  }
});

Deno.test("cli-commands - unlock handles unconfigured 78, passphrase file, cached keys, and wrong passphrase", async () => {
  const d = await makeDirs();
  try {
    const unconf = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "unlock", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        unconf.io,
      ),
      78,
    );

    const { passFile } = await seedConfiguredState(d.stateDir);
    const wrongFile = `${d.root}/wrong.txt`;
    await Deno.writeTextFile(wrongFile, "wrong-pass\n");

    const bad = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "unlock",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          passphraseFile: wrongFile,
        },
        bad.io,
      ),
      1,
    );

    const ok = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "unlock",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          passphraseFile: passFile,
        },
        ok.io,
      ),
      0,
    );
    assert(ok.out.join("").includes("Unlocked"));

    const cached = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "unlock", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        cached.io,
      ),
      0,
    );
    assert(cached.out.join("").includes("Already unlocked"));
  } finally {
    d.cleanup();
  }
});

Deno.test("cli-commands - leave handles unconfigured with 0 and clears configured state while keeping twin files", async () => {
  const d = await makeDirs();
  try {
    const unconf = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "leave", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        unconf.io,
      ),
      0,
    );
    assert(unconf.out.join("").toLowerCase().includes("not joined"));

    await seedConfiguredState(d.stateDir);
    await Deno.writeTextFile(`${d.stateDir}/local-files.json`, "[]");
    await Deno.writeTextFile(`${d.twinDir}/note.md`, "keep me");

    const conf = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "leave", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        conf.io,
      ),
      0,
    );
    assert(conf.out.join("").includes("Left vault vault-1"));
    assertEquals(await Deno.readTextFile(`${d.twinDir}/note.md`), "keep me");
    const saved = JSON.parse(
      await Deno.readTextFile(`${d.stateDir}/settings.json`),
    ) as PluginSettings;
    assertEquals(saved.vaultId, "");
    assertEquals(saved.deviceToken, "");
    await assertRejects(() => Deno.stat(`${d.stateDir}/local-files.json`), Deno.errors.NotFound);
  } finally {
    d.cleanup();
  }
});

Deno.test("cli-commands - sync and sync --watch return 78 on pre-start guards", async () => {
  const d = await makeDirs();
  try {
    // Unconfigured
    assertEquals(
      await runCliCommand(
        {
          kind: "sync",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          watch: false,
          timeoutSec: 5,
        },
        makeIo().io,
      ),
      78,
    );

    const { passFile } = await seedConfiguredState(d.stateDir, {
      massDeleteHold: { files: [{ path: "a.md", mtime: 1 }], totalTracked: 1, detectedAt: 1 },
    });
    assertEquals(
      await runCliCommand(
        {
          kind: "sync",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          watch: false,
          timeoutSec: 5,
          passphraseFile: passFile,
        },
        makeIo().io,
      ),
      78,
    );

    await seedConfiguredState(d.stateDir, { resyncStop: "interrupted" });
    assertEquals(
      await runCliCommand(
        {
          kind: "sync",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          watch: true,
          timeoutSec: 5,
          passphraseFile: passFile,
        },
        makeIo().io,
      ),
      78,
    );

    await seedConfiguredState(d.stateDir, { pauseAt: 12345 });
    assertEquals(
      await runCliCommand(
        {
          kind: "sync",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          watch: false,
          timeoutSec: 5,
          passphraseFile: passFile,
        },
        makeIo().io,
      ),
      78,
    );
  } finally {
    d.cleanup();
  }
});

Deno.test({
  name:
    "cli-commands - sync one-pass completes clean, aborts 78 on stop, 1 on failure log or timeout",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const d = await makeDirs();
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    try {
      const { passFile } = await seedConfiguredState(d.stateDir);

      // 1. Clean one-pass via FakeWebSocket -> live -> startReconciler -> onClean
      FakeWebSocket.mode = "live";
      const ok = makeIo();
      const okCode = await runCliCommand(
        {
          kind: "sync",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          watch: false,
          timeoutSec: 5,
          passphraseFile: passFile,
        },
        ok.io,
      );
      assertEquals(okCode, 0);
      assert(ok.out.join("").includes("Sync clean"));

      // 2. Blocked server version -> onStop("blocked") -> 78
      FakeWebSocket.mode = "blocked";
      const blocked = makeIo();
      const blockedCode = await runCliCommand(
        {
          kind: "sync",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          watch: false,
          timeoutSec: 5,
          passphraseFile: passFile,
        },
        blocked.io,
      );
      assertEquals(blockedCode, 78);

      // 3. Rekey elsewhere -> onStop("rekey-elsewhere") -> 78
      FakeWebSocket.mode = "rekey";
      const rekeyed = makeIo();
      const rekeyCode = await runCliCommand(
        {
          kind: "sync",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          watch: false,
          timeoutSec: 5,
          passphraseFile: passFile,
        },
        rekeyed.io,
      );
      assertEquals(rekeyCode, 78);

      // 4. Timeout -> 1 with dropped count
      await seedConfiguredState(d.stateDir);
      class SilentWebSocket extends EventTarget {
        readyState = 0;
        binaryType = "arraybuffer";
        send(): void {}
        close(): void {
          this.readyState = 3;
        }
      }
      globalThis.WebSocket = SilentWebSocket as unknown as typeof WebSocket;
      const timed = makeIo();
      const timeoutCode = await runCliCommand(
        {
          kind: "sync",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          watch: false,
          timeoutSec: 0.05,
          passphraseFile: passFile,
        },
        timed.io,
      );
      assertEquals(timeoutCode, 1);
      assert(timed.err.join("").includes("dropped"));

      // 5. Log failure ("reconcile failed") -> 1 immediately
      const logFail = makeIo();
      const pending = runCliCommand(
        {
          kind: "sync",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          watch: false,
          timeoutSec: 10,
          passphraseFile: passFile,
        },
        logFail.io,
      );
      setTimeout(() => log.error("reconcile failed", { error: "disk error" }), 20);
      assertEquals(await pending, 1);
    } finally {
      globalThis.WebSocket = realWebSocket;
      d.cleanup();
    }
  },
});

Deno.test({
  name: "cli-commands - sync --watch exits 78 on stop and 1 on watcher error",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const d = await makeDirs();
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    try {
      const { passFile } = await seedConfiguredState(d.stateDir);
      FakeWebSocket.mode = "blocked";
      const codeBlocked = await runCliCommand(
        {
          kind: "sync",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          watch: true,
          timeoutSec: 120,
          passphraseFile: passFile,
        },
        makeIo().io,
      );
      assertEquals(codeBlocked, 78);

      // Watcher error -> exits 1
      FakeWebSocket.mode = "live";
      const realWatchFs = Deno.watchFs;
      Deno.watchFs = (() => {
        return {
          close() {},
          [Symbol.asyncIterator]() {
            return {
              next() {
                return Promise.reject(new Error("ENOSPC"));
              },
            };
          },
        } as unknown as Deno.FsWatcher;
      }) as typeof Deno.watchFs;
      try {
        const codeWatchErr = await runCliCommand(
          {
            kind: "sync",
            stateDir: d.stateDir,
            twinDir: d.twinDir,
            verbose: false,
            watch: true,
            timeoutSec: 120,
            passphraseFile: passFile,
          },
          makeIo().io,
        );
        assertEquals(codeWatchErr, 1);
      } finally {
        Deno.watchFs = realWatchFs;
      }
    } finally {
      globalThis.WebSocket = realWebSocket;
      d.cleanup();
    }
  },
});

Deno.test("cli-commands - HeadlessHost events passthrough and watcher onError callback", async () => {
  const d = await makeDirs();
  try {
    const stops: HeadlessStopReason[] = [];
    let cleans = 0;
    let started = 0;
    const host = new HeadlessHost(d.twinDir, d.stateDir, {
      onStop: (r) => stops.push(r),
      onClean: () => cleans++,
      onReconcilerStarted: () => started++,
    });
    try {
      host.onMassDeleteHold({ files: [], totalTracked: 0, detectedAt: 0 });
      host.onBlocked("2.0.0", "1.0.0", "old");
      host.onHelloRekey("passphrase-changed");
      host.onSyncCycleClean();
      host.onReconcilerStarted();
      assertEquals(stops, ["mass-delete-hold", "blocked", "rekey-elsewhere"]);
      assertEquals(cleans, 1);
      assertEquals(started, 1);
    } finally {
      await host.shutdown();
    }

    const errors: unknown[] = [];
    const realWatchFs = Deno.watchFs;
    Deno.watchFs = (() => ({
      close() {},
      [Symbol.asyncIterator]() {
        return {
          next: () => Promise.reject(new Error("watch boom")),
        };
      },
    })) as unknown as typeof Deno.watchFs;
    const watcher = createWatcher({
      twinDir: d.twinDir,
      scan: () => {},
      onError: (e) => errors.push(e),
    });
    try {
      await new Promise((r) => setTimeout(r, 20));
      assertEquals(errors.length, 1);
    } finally {
      Deno.watchFs = realWatchFs;
      await watcher.stop();
    }
  } finally {
    d.cleanup();
  }
});

Deno.test("cli-commands - holds resolve validates no-hold, pauseAt 78, and unknown --delete path 64", async () => {
  const d = await makeDirs();
  try {
    const { passFile } = await seedConfiguredState(d.stateDir);
    assertEquals(
      await runCliCommand(
        {
          kind: "holds-resolve",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          passphraseFile: passFile,
          mode: { kind: "restore-all" },
        },
        makeIo().io,
      ),
      0,
    );

    await seedConfiguredState(d.stateDir, {
      pauseAt: 123,
      massDeleteHold: { files: [{ path: "a.md", mtime: 1 }], totalTracked: 1, detectedAt: 1 },
    });
    assertEquals(
      await runCliCommand(
        {
          kind: "holds-resolve",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          passphraseFile: passFile,
          mode: { kind: "restore-all" },
        },
        makeIo().io,
      ),
      78,
    );

    await seedConfiguredState(d.stateDir, {
      pauseAt: 0,
      massDeleteHold: { files: [{ path: "a.md", mtime: 1 }], totalTracked: 1, detectedAt: 1 },
    });
    assertEquals(
      await runCliCommand(
        {
          kind: "holds-resolve",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          passphraseFile: passFile,
          mode: { kind: "delete", paths: ["missing.md"] },
        },
        makeIo().io,
      ),
      64,
    );
  } finally {
    d.cleanup();
  }
});

Deno.test("cli-commands - join refuses switching vault when already configured", async () => {
  const d = await makeDirs();
  try {
    await seedConfiguredState(d.stateDir, { vaultId: "vault-1" });
    const tokenFile = `${d.root}/tok.txt`;
    const passFile = `${d.root}/p.txt`;
    await Deno.writeTextFile(tokenFile, "admin\n");
    await Deno.writeTextFile(passFile, "pass\n");
    const res = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "join",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          serverUrl: "http://127.0.0.1:1",
          vaultId: "vault-other",
          adminTokenFile: tokenFile,
          passphraseFile: passFile,
        },
        res.io,
      ),
      1,
    );
    assert(res.err.join("").includes("leave"));
  } finally {
    d.cleanup();
  }
});
