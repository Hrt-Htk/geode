// #130: offline unit tests for CLI commands, HeadlessHost events, and watcher onError.

import { assert, assertEquals, assertRejects } from "@std/assert";
import { type CliIo, runCliCommand } from "../../../cli/commands.ts";
import { HeadlessHost, type HeadlessStopReason, STATUS_FILE } from "../../../cli/host.ts";
import { runHolds, runStatus } from "../../../cli/inspect.ts";
import { createWatcher } from "../../../cli/watcher.ts";
import { deriveKeys, makeVerifier } from "../../../core/crypto.ts";
import { b64encode } from "../../../core/protocol.ts";
import { clearLog, log, RECENT_LOG_FILE, subscribeLog } from "../../../plugin/plumbing/log.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";
import { serializeActivity } from "../../../plugin/sync/activity-log.ts";
import pkg from "../../../package.json" with { type: "json" };
import { serveOnPortZero } from "../../helpers/port.ts";

const TEST_KDF = { ops: 1, mem: 8192 };
const realWebSocket = globalThis.WebSocket;
const realFetch = globalThis.fetch;

function stubOfflineFetch(): void {
  globalThis.fetch = (() => Promise.resolve(new Response(null, { status: 200 }))) as typeof fetch;
}

function withTimeout<T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> {
  let id: number;
  const timeout = new Promise<never>((_, reject) => {
    id = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(id));
}

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static mode: "live" | "blocked" | "rekey" | "rekey-in-progress" = "live";
  static commits: Array<Record<string, unknown>> = [];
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
    if (msg.type === "client_commit") {
      FakeWebSocket.commits.push(msg as Record<string, unknown>);
      const seq = FakeWebSocket.commits.length;
      setTimeout(() => {
        if (this.readyState === 3) return;
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({ type: "server_commit_ack", seq, version: seq }),
          }),
        );
      }, 0);
      return;
    }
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
            ...(FakeWebSocket.mode === "rekey-in-progress" ? { rekey: true } : {}),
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

function makeIo(
  promptValue: string | null = null,
  signal?: AbortSignal,
): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      stdoutBytes: () => {},
      promptSecret: () => promptValue,
      env: { get: () => undefined },
      signal,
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
    const code = await runStatus({ stateDir: d.stateDir, twinDir: d.twinDir }, io);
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
    await Deno.writeTextFile(`${d.twinDir}/a.md`, "a");
    await Deno.writeTextFile(`${d.twinDir}/a (conflict Dev 2026-01-01 120000).md`, "conflict");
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
      await Deno.writeTextFile(
        `${d.stateDir}/${STATUS_FILE}`,
        JSON.stringify({ state: "live", pending: 3, dropped: 1 }),
      );
      const statusIo = makeIo();
      const statusCode = await runStatus({ stateDir: d.stateDir, twinDir: d.twinDir }, statusIo.io);
      assertEquals(statusCode, 0);
      const statusOut = statusIo.out.join("");
      assert(statusOut.includes("configured: true"));
      assert(statusOut.includes("daemon: running"));
      assert(statusOut.includes("state: live"));
      assert(statusOut.includes("pending: 3"));
      assert(statusOut.includes("dropped: 1"));
      assert(statusOut.includes("cursor_seq: 42"));
      assert(statusOut.includes("tracked_files: 2"));
      assert(statusOut.includes("conflicts: 1"));
      assert(statusOut.includes("server_version: unavailable"));
      assert(statusOut.includes("unavailable"));
      assert(statusOut.includes("mass_delete_hold: 2 missing of 5 tracked"));
      assert(!statusOut.includes("paused:"));
      assert(!statusOut.includes("resync_stop:"));
      assert(!statusOut.includes("rejoin_incomplete:"));

      const holdsIo = makeIo();
      const holdsCode = runHolds(d.stateDir, holdsIo.io);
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
    assert(cached.out.join("").includes("Already unlocked (cached keys valid)"));

    const cachedWithFile = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "unlock",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          passphraseFile: passFile,
        },
        cachedWithFile.io,
      ),
      0,
    );
    assert(cachedWithFile.out.join("").includes("Already unlocked (cached keys valid)"));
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
    const resyncStoppedIo = makeIo();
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
        resyncStoppedIo.io,
      ),
      78,
    );
    assert(resyncStoppedIo.err.join("").includes("run geode resync"));

    await seedConfiguredState(d.stateDir, { pauseAt: 12345 });
    const pausedIo = makeIo();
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
        pausedIo.io,
      ),
      78,
    );
    assert(pausedIo.err.join("").includes("run geode resume"));
  } finally {
    d.cleanup();
  }
});

Deno.test("cli-commands - sync one-pass commits twin files, exits 1 on rekey-in-progress, CommitFileVanished, log error, timeout, 78 on stop", async () => {
  const d = await makeDirs();
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  stubOfflineFetch();
  try {
    const { passFile } = await seedConfiguredState(d.stateDir);
    await Deno.writeTextFile(`${d.twinDir}/local.md`, "hello world");

    // 1. Clean one-pass commits local.md before returning 0
    FakeWebSocket.mode = "live";
    FakeWebSocket.commits = [];
    const ok = makeIo();
    const okCode = await withTimeout(
      runCliCommand(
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
      ),
      "sync one-pass clean",
    );
    assertEquals(okCode, 0);
    assertEquals(FakeWebSocket.commits.length, 1);
    assert(ok.out.join("").includes("Sync clean (seq 1)"));

    // 2. Re-key in progress -> exits 1 immediately with message
    FakeWebSocket.mode = "rekey-in-progress";
    const rekeyProg = makeIo();
    const rekeyProgCode = await withTimeout(
      runCliCommand(
        {
          kind: "sync",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          watch: false,
          timeoutSec: 5,
          passphraseFile: passFile,
        },
        rekeyProg.io,
      ),
      "sync rekey-in-progress",
    );
    assertEquals(rekeyProgCode, 1);
    assert(rekeyProg.err.join("").includes("re-key in progress, retry later"));

    // 3. CommitFileVanished -> dropped without retry log -> exits 1 immediately with dropped count
    FakeWebSocket.mode = "live";
    await Deno.writeTextFile(`${d.twinDir}/vanish.md`, "bye");
    let vanished = false;
    const unsubVanish = subscribeLog((entry) => {
      if (!vanished && entry.msg === "reconciler found ops") {
        vanished = true;
        Deno.removeSync(`${d.twinDir}/vanish.md`);
      }
    });
    const vanishRes = makeIo();
    try {
      const vanishCode = await withTimeout(
        runCliCommand(
          {
            kind: "sync",
            stateDir: d.stateDir,
            twinDir: d.twinDir,
            verbose: false,
            watch: false,
            timeoutSec: 5,
            passphraseFile: passFile,
          },
          vanishRes.io,
        ),
        "sync CommitFileVanished",
      );
      assertEquals(vanishCode, 1);
      assert(vanishRes.err.join("").includes("1 dropped"));
    } finally {
      unsubVanish();
    }

    // 4. Blocked server version -> onStop("blocked") -> 78
    FakeWebSocket.mode = "blocked";
    const blocked = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand(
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
        ),
        "sync blocked",
      ),
      78,
    );

    // 5. Rekey elsewhere -> onStop("rekey-elsewhere") -> 78
    FakeWebSocket.mode = "rekey";
    const rekeyed = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand(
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
        ),
        "sync rekey-elsewhere",
      ),
      78,
    );

    // 6. Timeout -> 1 with dropped count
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
    const timeoutCode = await withTimeout(
      runCliCommand(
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
      ),
      "sync timeout",
    );
    assertEquals(timeoutCode, 1);
    assert(timed.err.join("").includes("dropped"));

    // 7. Log failure ("reconcile failed") -> 1 immediately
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
    const timer = setTimeout(() => log.error("reconcile failed", { error: "disk error" }), 20);
    try {
      assertEquals(await withTimeout(pending, "sync log failure"), 1);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    globalThis.WebSocket = realWebSocket;
    globalThis.fetch = realFetch;
    d.cleanup();
  }
});

Deno.test("cli-commands - sync --watch logs watch started, stops cleanly on AbortSignal, exits 78 on stop, 1 on watcher error", async () => {
  const d = await makeDirs();
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    const { passFile } = await seedConfiguredState(d.stateDir);

    // 1. AbortSignal stops --watch cleanly with exit 0 and releases daemon.lock
    FakeWebSocket.mode = "live";
    const controller = new AbortController();
    let watchStartedResolve!: () => void;
    const watchStarted = new Promise<void>((r) => {
      watchStartedResolve = r;
    });
    const unsubWatch = subscribeLog((entry) => {
      if (entry.msg === "watch started") watchStartedResolve();
    });
    const abortIo = makeIo(null, controller.signal);
    const runPromise = runCliCommand(
      {
        kind: "sync",
        stateDir: d.stateDir,
        twinDir: d.twinDir,
        verbose: false,
        watch: true,
        timeoutSec: 120,
        passphraseFile: passFile,
      },
      abortIo.io,
    );
    try {
      await withTimeout(watchStarted, "watch started");
      controller.abort();
      assertEquals(await withTimeout(runPromise, "watch abort"), 0);
      const checkLock = new HeadlessHost(d.twinDir, d.stateDir);
      await checkLock.shutdown();
    } finally {
      unsubWatch();
    }

    // 2. Blocked -> 78
    FakeWebSocket.mode = "blocked";
    const codeBlocked = await withTimeout(
      runCliCommand(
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
      ),
      "watch blocked",
    );
    assertEquals(codeBlocked, 78);

    // 3. Watcher error -> 1
    FakeWebSocket.mode = "live";
    const realWatchFs = Deno.watchFs;
    Deno.watchFs = (() => ({
      close() {},
      [Symbol.asyncIterator]() {
        return {
          next: () => Promise.reject(new Error("ENOSPC")),
        };
      },
    })) as unknown as typeof Deno.watchFs;
    try {
      const codeWatchErr = await withTimeout(
        runCliCommand(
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
        ),
        "watch error",
      );
      assertEquals(codeWatchErr, 1);
    } finally {
      Deno.watchFs = realWatchFs;
    }
  } finally {
    globalThis.WebSocket = realWebSocket;
    d.cleanup();
  }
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
    let errorDone!: () => void;
    const gotError = new Promise<void>((r) => {
      errorDone = r;
    });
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
      onError: (e) => {
        errors.push(e);
        errorDone();
      },
    });
    try {
      await gotError;
      assertEquals(errors.length, 1);
    } finally {
      Deno.watchFs = realWatchFs;
      await watcher.stop();
    }
  } finally {
    d.cleanup();
  }
});

Deno.test("cli-commands - holds resolve succeeds on active hold, validates no-hold, pauseAt 78, and unknown --delete 64", async () => {
  const d = await makeDirs();
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  stubOfflineFetch();
  try {
    FakeWebSocket.mode = "live";
    const { passFile } = await seedConfiguredState(d.stateDir);
    assertEquals(
      await withTimeout(
        runCliCommand(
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
        "holds-resolve no hold",
      ),
      0,
    );

    await seedConfiguredState(d.stateDir, {
      pauseAt: 123,
      massDeleteHold: { files: [{ path: "a.md", mtime: 1 }], totalTracked: 1, detectedAt: 1 },
    });
    assertEquals(
      await withTimeout(
        runCliCommand(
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
        "holds-resolve pauseAt",
      ),
      78,
    );

    await seedConfiguredState(d.stateDir, {
      pauseAt: 0,
      massDeleteHold: { files: [{ path: "a.md", mtime: 1 }], totalTracked: 1, detectedAt: 1 },
    });
    assertEquals(
      await withTimeout(
        runCliCommand(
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
        "holds-resolve unknown --delete",
      ),
      64,
    );

    // Active hold with a.md present on disk -> --restore-all clears hold and returns 0
    await Deno.writeTextFile(`${d.twinDir}/a.md`, "restored");
    const resolveIo = makeIo();
    const resolveCode = await withTimeout(
      runCliCommand(
        {
          kind: "holds-resolve",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          passphraseFile: passFile,
          mode: { kind: "restore-all" },
        },
        resolveIo.io,
      ),
      "holds-resolve active hold",
    );
    assertEquals(resolveCode, 0);
    assert(resolveIo.out.join("").includes("Resolved hold: restored 1, deleted 0"));
    const saved = JSON.parse(
      await Deno.readTextFile(`${d.stateDir}/settings.json`),
    ) as PluginSettings;
    assertEquals(saved.massDeleteHold, null);
  } finally {
    globalThis.WebSocket = realWebSocket;
    globalThis.fetch = realFetch;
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

Deno.test("cli-commands - pause handles unconfigured 78, idempotency, and daemon.lock conflict", async () => {
  const d = await makeDirs();
  try {
    assertEquals(
      await runCliCommand(
        { kind: "pause", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        makeIo().io,
      ),
      78,
    );

    await seedConfiguredState(d.stateDir);
    const first = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "pause", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        first.io,
      ),
      0,
    );
    assert(first.out.join("").includes("Sync paused"));
    const saved1 = JSON.parse(
      await Deno.readTextFile(`${d.stateDir}/settings.json`),
    ) as PluginSettings;
    assert(saved1.pauseAt > 0);

    const second = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "pause", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        second.io,
      ),
      0,
    );
    assert(second.out.join("").includes("Already paused"));
    const saved2 = JSON.parse(
      await Deno.readTextFile(`${d.stateDir}/settings.json`),
    ) as PluginSettings;
    assertEquals(saved2.pauseAt, saved1.pauseAt);

    const host = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      const held = makeIo();
      assertEquals(
        await runCliCommand(
          { kind: "pause", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
          held.io,
        ),
        1,
      );
      assert(held.err.join("").includes("stop geode sync --watch first"));
    } finally {
      await host.shutdown();
    }
  } finally {
    d.cleanup();
  }
});

Deno.test("cli-commands - resume handles unconfigured, not-paused, normal without secret, hold hint, and single-rebuild rejoin", async () => {
  const d = await makeDirs();
  let headsRequests = 0;
  const { port, shutdown } = serveOnPortZero((req) => {
    if (req.url.includes("/heads")) {
      headsRequests++;
      return new Response("");
    }
    return new Response("not found", { status: 404 });
  });
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    FakeWebSocket.mode = "live";
    assertEquals(
      await runCliCommand(
        { kind: "resume", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        makeIo().io,
      ),
      78,
    );

    const { passFile } = await seedConfiguredState(d.stateDir, {
      serverUrl: `http://127.0.0.1:${port}`,
      pauseAt: 0,
    });
    const notPaused = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "resume", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        notPaused.io,
      ),
      0,
    );
    assert(notPaused.out.join("").includes("Not paused"));

    // Normal resume works without passphrase and preserves hold hint
    await seedConfiguredState(d.stateDir, {
      serverUrl: `http://127.0.0.1:${port}`,
      pauseAt: 12345,
      massDeleteHold: { files: [{ path: "a.md", mtime: 1 }], totalTracked: 1, detectedAt: 1 },
    });
    const normal = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "resume", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        normal.io,
      ),
      0,
    );
    assert(normal.out.join("").includes("Sync resumed"));
    assert(normal.out.join("").includes("geode holds"));
    const afterNormal = JSON.parse(
      await Deno.readTextFile(`${d.stateDir}/settings.json`),
    ) as PluginSettings;
    assertEquals(afterNormal.pauseAt, 0);
    assert(afterNormal.massDeleteHold !== null);

    // rejoinIncomplete locked -> 78 without clearing pauseAt
    await seedConfiguredState(d.stateDir, {
      serverUrl: `http://127.0.0.1:${port}`,
      pauseAt: 999,
      rejoinIncomplete: true,
    });
    assertEquals(
      await runCliCommand(
        { kind: "resume", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        makeIo().io,
      ),
      78,
    );
    const stillPaused = JSON.parse(
      await Deno.readTextFile(`${d.stateDir}/settings.json`),
    ) as PluginSettings;
    assertEquals(stillPaused.pauseAt, 999);
    assertEquals(stillPaused.rejoinIncomplete, true);

    // rejoinIncomplete unlocked -> runs ONE rebuild and clears both markers
    headsRequests = 0;
    const rejoin = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand(
          {
            kind: "resume",
            stateDir: d.stateDir,
            twinDir: d.twinDir,
            verbose: false,
            passphraseFile: passFile,
          },
          rejoin.io,
        ),
        "resume rejoinIncomplete",
      ),
      0,
    );
    assertEquals(headsRequests, 1);
    assert(rejoin.out.join("").includes("Sync resumed"));
    const afterRejoin = JSON.parse(
      await Deno.readTextFile(`${d.stateDir}/settings.json`),
    ) as PluginSettings;
    assertEquals(afterRejoin.pauseAt, 0);
    assertEquals(afterRejoin.rejoinIncomplete, false);

    // Normal resume prints resyncStop hint while preserving resyncStop
    await seedConfiguredState(d.stateDir, {
      serverUrl: `http://127.0.0.1:${port}`,
      pauseAt: 12345,
      resyncStop: "disk error",
    });
    const resyncHint = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "resume", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        resyncHint.io,
      ),
      0,
    );
    assert(resyncHint.out.join("").includes("Sync resumed"));
    assert(resyncHint.out.join("").includes("run geode resync"));
  } finally {
    globalThis.WebSocket = realWebSocket;
    await shutdown();
    d.cleanup();
  }
});

Deno.test("cli-commands - resync clears resyncStop, preserves pauseAt, gates held+paused 78, and runs one rebuild on rejoinIncomplete", async () => {
  const d = await makeDirs();
  let headsRequests = 0;
  const { port, shutdown } = serveOnPortZero((req) => {
    if (req.url.includes("/heads")) {
      headsRequests++;
      return new Response("");
    }
    return new Response("not found", { status: 404 });
  });
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    FakeWebSocket.mode = "live";
    assertEquals(
      await runCliCommand(
        { kind: "resync", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        makeIo().io,
      ),
      78,
    );

    const { passFile } = await seedConfiguredState(d.stateDir, {
      serverUrl: `http://127.0.0.1:${port}`,
      pauseAt: 777,
      resyncStop: "interrupted",
    });

    // Locked -> 78
    assertEquals(
      await runCliCommand(
        { kind: "resync", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        makeIo().io,
      ),
      78,
    );

    // Clears resyncStop while preserving user pauseAt
    headsRequests = 0;
    const ok = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand(
          {
            kind: "resync",
            stateDir: d.stateDir,
            twinDir: d.twinDir,
            verbose: false,
            passphraseFile: passFile,
          },
          ok.io,
        ),
        "resync clears resyncStop",
      ),
      0,
    );
    assertEquals(headsRequests, 1);
    assert(ok.out.join("").includes("Resync complete (applied 0, deleted 0, seq 0)"));
    const afterOk = JSON.parse(
      await Deno.readTextFile(`${d.stateDir}/settings.json`),
    ) as PluginSettings;
    assertEquals(afterOk.resyncStop, "");
    assertEquals(afterOk.pauseAt, 777);

    // Held + paused -> 78
    await seedConfiguredState(d.stateDir, {
      serverUrl: `http://127.0.0.1:${port}`,
      pauseAt: 777,
      massDeleteHold: { files: [{ path: "a.md", mtime: 1 }], totalTracked: 1, detectedAt: 1 },
    });
    assertEquals(
      await withTimeout(
        runCliCommand(
          {
            kind: "resync",
            stateDir: d.stateDir,
            twinDir: d.twinDir,
            verbose: false,
            passphraseFile: passFile,
          },
          makeIo().io,
        ),
        "resync held+paused",
      ),
      78,
    );

    // rejoinIncomplete -> one rebuild, not two
    await seedConfiguredState(d.stateDir, {
      serverUrl: `http://127.0.0.1:${port}`,
      pauseAt: 999,
      rejoinIncomplete: true,
    });
    headsRequests = 0;
    const rejoin = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand(
          {
            kind: "resync",
            stateDir: d.stateDir,
            twinDir: d.twinDir,
            verbose: false,
            passphraseFile: passFile,
          },
          rejoin.io,
        ),
        "resync rejoinIncomplete",
      ),
      0,
    );
    assertEquals(headsRequests, 1);
    assert(rejoin.out.join("").includes("Resync complete (rejoin)"));
    const afterRejoin = JSON.parse(
      await Deno.readTextFile(`${d.stateDir}/settings.json`),
    ) as PluginSettings;
    assertEquals(afterRejoin.rejoinIncomplete, false);
    assertEquals(afterRejoin.pauseAt, 0);
  } finally {
    globalThis.WebSocket = realWebSocket;
    await shutdown();
    d.cleanup();
  }
});

Deno.test("cli-commands - resync exits 78 on blocked and rekey-elsewhere without running HTTP rebuild", async () => {
  const d = await makeDirs();
  let headsRequests = 0;
  const { port, shutdown } = serveOnPortZero((req) => {
    if (req.url.includes("/heads")) {
      headsRequests++;
      return new Response("");
    }
    return new Response("not found", { status: 404 });
  });
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    const { passFile } = await seedConfiguredState(d.stateDir, {
      serverUrl: `http://127.0.0.1:${port}`,
    });

    // 1. Version blocked during WS handshake -> 78 without HTTP rebuild
    FakeWebSocket.mode = "blocked";
    const blocked = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand(
          {
            kind: "resync",
            stateDir: d.stateDir,
            twinDir: d.twinDir,
            verbose: false,
            passphraseFile: passFile,
          },
          blocked.io,
        ),
        "resync blocked",
      ),
      78,
    );
    assertEquals(headsRequests, 0);
    assert(blocked.err.join("").includes("resync stopped (blocked)"));

    // 2. Remote re-key with cached keys -> 78, clears key cache, no resyncStop written
    FakeWebSocket.mode = "live";
    assertEquals(
      await runCliCommand(
        {
          kind: "unlock",
          stateDir: d.stateDir,
          twinDir: d.twinDir,
          verbose: false,
          passphraseFile: passFile,
        },
        makeIo().io,
      ),
      0,
    );
    await Deno.stat(`${d.stateDir}/key-cache.json`);

    FakeWebSocket.mode = "rekey";
    const rekeyed = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand(
          { kind: "resync", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
          rekeyed.io,
        ),
        "resync rekey-elsewhere",
      ),
      78,
    );
    assertEquals(headsRequests, 0);
    assert(rekeyed.err.join("").includes("resync stopped (rekey-elsewhere)"));
    const saved = JSON.parse(
      await Deno.readTextFile(`${d.stateDir}/settings.json`),
    ) as PluginSettings;
    assertEquals(saved.resyncStop, "");
    await assertRejects(() => Deno.stat(`${d.stateDir}/key-cache.json`), Deno.errors.NotFound);
  } finally {
    globalThis.WebSocket = realWebSocket;
    await shutdown();
    d.cleanup();
  }
});

Deno.test("cli-commands - resume and resync exit 1 on failed rejoin, keep pauseAt/rejoinIncomplete, and release daemon.lock", async () => {
  const d = await makeDirs();
  const { port, shutdown } = serveOnPortZero((req) => {
    if (req.url.includes("/heads")) {
      return new Response("server boom", { status: 500 });
    }
    return new Response("not found", { status: 404 });
  });
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    FakeWebSocket.mode = "live";
    const { passFile } = await seedConfiguredState(d.stateDir, {
      serverUrl: `http://127.0.0.1:${port}`,
      pauseAt: 999,
      rejoinIncomplete: true,
    });

    for (const kind of ["resume", "resync"] as const) {
      const io = makeIo();
      assertEquals(
        await withTimeout(
          runCliCommand(
            {
              kind,
              stateDir: d.stateDir,
              twinDir: d.twinDir,
              verbose: false,
              passphraseFile: passFile,
            },
            io.io,
          ),
          `${kind} failed rejoin`,
        ),
        1,
      );
      const saved = JSON.parse(
        await Deno.readTextFile(`${d.stateDir}/settings.json`),
      ) as PluginSettings;
      assert(saved.pauseAt > 0);
      assertEquals(saved.rejoinIncomplete, true);

      // daemon.lock was released in finally
      const lockCheck = new HeadlessHost(d.twinDir, d.stateDir);
      await lockCheck.shutdown();
    }
  } finally {
    globalThis.WebSocket = realWebSocket;
    await shutdown();
    d.cleanup();
  }
});

Deno.test("cli-commands - status fetches live server_version + storage, ignores stale status.json when stopped, and counts tracked conflicts", async () => {
  const d = await makeDirs();
  const { port, shutdown } = serveOnPortZero((req) => {
    const url = new URL(req.url);
    if (url.pathname === "/version") {
      return Response.json({ version: "99.0.0" });
    }
    if (url.pathname === "/vaults/vault-1/storage") {
      return Response.json({
        total: 10 * 1024 ** 3,
        free: 8 * 1024 ** 3,
        used: 2 * 1024 ** 3,
        vault_used: 2048,
      });
    }
    return new Response("not found", { status: 404 });
  });
  try {
    await seedConfiguredState(d.stateDir, { serverUrl: `http://127.0.0.1:${port}` });
    await Deno.writeTextFile(
      `${d.stateDir}/${STATUS_FILE}`,
      JSON.stringify({ state: "live", pending: 9, dropped: 2 }),
    );
    await Deno.writeTextFile(
      `${d.stateDir}/local-files.json`,
      JSON.stringify([{ path: "a (conflict Dev 2026-01-01 120000).md", deleted: false }]),
    );
    const res = makeIo();
    const code = await runCliCommand(
      { kind: "status", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
      res.io,
    );
    assertEquals(code, 0);
    const text = res.out.join("");
    assert(text.includes("daemon: stopped"));
    assert(!text.includes("state: live"));
    assert(!text.includes("pending: 9"));
    assert(text.includes("conflicts: 1"));
    assert(text.includes("server_version: 99.0.0"));
    assert(text.includes("version_hint: Plugin update available"));
    assert(text.includes("storage: This vault 2 KB · 8 GB free"));
    assert(pkg.version !== "99.0.0");
  } finally {
    await shutdown();
    d.cleanup();
  }
});

Deno.test("cli-commands - activity prints empty message, formats rows lock-free, and resolves device names", async () => {
  const d = await makeDirs();
  const { port, shutdown } = serveOnPortZero((req) => {
    const url = new URL(req.url);
    if (url.pathname === "/vaults/vault-1/devices/status") {
      return Response.json({
        head_seq: 1,
        devices: [{ id: "dev-remote", name: "Phone", last_seen_at: 1, applied_seq: 1 }],
      });
    }
    return new Response("not found", { status: 404 });
  });
  try {
    const empty = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "activity", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        empty.io,
      ),
      0,
    );
    assertEquals(empty.out.join(""), "No sync activity yet.\n");
    await assertRejects(() => Deno.stat(d.stateDir), Deno.errors.NotFound);

    await seedConfiguredState(d.stateDir, { serverUrl: `http://127.0.0.1:${port}` });
    await Deno.writeTextFile(
      `${d.stateDir}/activity-log.json`,
      serializeActivity([
        {
          path: "notes/remote.md",
          kind: "download",
          deviceId: "dev-remote",
          deviceLabel: "Another device",
          cause: null,
          at: Date.now(),
          saves: 0,
        },
        {
          path: "notes/local.md",
          kind: "upload",
          deviceId: null,
          deviceLabel: "twin-box",
          cause: null,
          at: Date.now() - 1000,
          saves: 2,
        },
      ]),
    );
    const host = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      const res = makeIo();
      assertEquals(
        await runCliCommand(
          { kind: "activity", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
          res.io,
        ),
        0,
      );
      const out = res.out.join("");
      assert(out.includes("Today\n"));
      assert(out.includes("notes/remote.md"));
      assert(out.includes("Downloaded · Phone"));
      assert(out.includes("notes/local.md"));
      assert(out.includes("Uploaded · twin-box · 2 saves"));
    } finally {
      await host.shutdown();
    }
  } finally {
    await shutdown();
    d.cleanup();
  }
});

Deno.test("cli-commands - logs prints empty message and Copy-logs format lock-free", async () => {
  const d = await makeDirs();
  clearLog();
  try {
    const empty = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "logs", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
        empty.io,
      ),
      0,
    );
    assertEquals(empty.out.join(""), "No logs.\n");
    await assertRejects(() => Deno.stat(d.stateDir), Deno.errors.NotFound);

    await seedConfiguredState(d.stateDir);
    await Deno.writeTextFile(
      `${d.stateDir}/${RECENT_LOG_FILE}`,
      [
        JSON.stringify({ ts: 1_700_000_000_000, level: "info", msg: "hello", fields: { seq: 5 } }),
        '{"ts":1700000001000,"level":"warn","msg":"torn',
        JSON.stringify({ ts: 1_700_000_002_000, level: "warn", msg: "watch out", fields: {} }),
      ].join("\n"),
    );

    const host = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      const res = makeIo();
      assertEquals(
        await runCliCommand(
          { kind: "logs", stateDir: d.stateDir, twinDir: d.twinDir, verbose: false },
          res.io,
        ),
        0,
      );
      const out = res.out.join("");
      assert(out.startsWith("Times: "));
      assert(out.includes("[info] hello · seq=5"));
      assert(out.includes("[warn] watch out"));
      assert(!out.includes("torn"));
    } finally {
      await host.shutdown();
    }
  } finally {
    clearLog();
    d.cleanup();
  }
});
