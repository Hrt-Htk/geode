// #147: offline unit tests for the lock-free history/show reads and the
// daemon.lock restore driver (stubbed HTTP + FakeWebSocket, no real server).

import { assert, assertEquals, assertRejects } from "@std/assert";
import { type CliIo, runCliCommand } from "../../../cli/commands.ts";
import { HeadlessHost } from "../../../cli/host.ts";
import { restoreFailureText } from "../../../cli/history-commands.ts";
import {
  RestoreBusy,
  RestorePaused,
  RestoreUnsynced,
} from "../../../plugin/sync/history-restore.ts";
import { chunk } from "../../../core/chunker.ts";
import {
  deriveKeys,
  encryptChunk,
  encryptMetadata,
  makeVerifier,
  type VaultKeys,
} from "../../../core/crypto.ts";
import { blake3Hex, hashPathHex } from "../../../core/hash.ts";
import { normalizeForHash } from "../../../core/normalize.ts";
import {
  b64encode,
  type FileMeta,
  RENAME_MARKER,
  RENAME_NOTE,
  type VersionRecord,
} from "../../../core/protocol.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";
import { serveOnPortZero } from "../../helpers/port.ts";

const TEST_KDF = { ops: 1, mem: 8192 };
const realWebSocket = globalThis.WebSocket;

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const enc = new TextEncoder();

function withTimeout<T>(promise: Promise<T>, label: string, ms = 15_000): Promise<T> {
  let id = 0;
  const timeout = new Promise<never>((_, reject) => {
    id = setTimeout(() => reject(new Error(`timed out waiting for ${label} after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(id));
}

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static mode: "live" | "rekey-in-progress" = "live";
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

function makeIo(promptValue: string | null = null): {
  io: CliIo;
  out: string[];
  err: string[];
  bytes: Uint8Array[];
} {
  const out: string[] = [];
  const err: string[] = [];
  const bytes: Uint8Array[] = [];
  return {
    out,
    err,
    bytes,
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      stdoutBytes: (b: Uint8Array) => bytes.push(b),
      promptSecret: () => promptValue,
      env: { get: () => undefined },
    },
  };
}

function joinedBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, b) => n + b.length, 0);
  const all = new Uint8Array(total);
  let at = 0;
  for (const b of chunks) {
    all.set(b, at);
    at += b.length;
  }
  return all;
}

type Fixture = {
  rows: VersionRecord[];
  blobs: Map<string, Uint8Array>;
  devices: Array<{ id: string; name: string }>;
};

/** Answers the routes the CLI reads: versions chain, blobs, and the device list. */
function startStubServer(fx: Fixture) {
  return serveOnPortZero((req) => {
    const url = new URL(req.url);
    const versions = url.pathname.match(/^\/vaults\/vault-1\/versions\/([0-9a-f]+)$/);
    if (versions) {
      const upTo = url.searchParams.has("up_to") ? Number(url.searchParams.get("up_to")) : Infinity;
      const rows = fx.rows
        .filter((r) => r.path_hash === versions[1] && r.version <= upTo)
        .sort((a, b) => b.version - a.version);
      return Response.json(rows);
    }
    const blob = url.pathname.match(/^\/blobs\/(.+)$/);
    if (blob) {
      if (req.method === "GET") {
        const bytes = fx.blobs.get(blob[1]);
        return bytes ? new Response(bytes) : new Response(null, { status: 404 });
      }
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/vaults/vault-1/devices/status") {
      return Response.json({ head_seq: 0, devices: fx.devices });
    }
    return new Response("not found", { status: 404 });
  });
}

/** Temp dirs + a configured state pointing at a fresh stub server; push rows into `fx`. */
async function setup(overrides: Partial<PluginSettings> = {}) {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-hist-" }));
  const twinDir = `${root}/twin`;
  const stateDir = `${root}/state`;
  await Deno.mkdir(twinDir);
  const fx: Fixture = { rows: [], blobs: new Map(), devices: [] };
  const server = startStubServer(fx);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keys = await deriveKeys("test-passphrase", salt, {
    opsLimit: TEST_KDF.ops,
    memLimit: TEST_KDF.mem,
  });
  const settings: PluginSettings = {
    ...DEFAULT_SETTINGS,
    serverUrl: `http://127.0.0.1:${server.port}`,
    vaultId: "vault-1",
    vaultName: "Test Vault",
    deviceId: "dev-1",
    deviceName: "twin-box",
    deviceToken: "tok-1",
    salt: b64encode(salt),
    verifier: b64encode(await makeVerifier(keys)),
    argon2Params: TEST_KDF,
    unlockTimeoutHours: 876_000,
    ...overrides,
  };
  await Deno.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await Deno.writeTextFile(`${stateDir}/settings.json`, JSON.stringify(settings, null, 2), {
    mode: 0o600,
  });
  const passFile = `${root}/pass.txt`;
  await Deno.writeTextFile(passFile, "test-passphrase\n");
  return {
    root,
    twinDir,
    stateDir,
    passFile,
    keys,
    fx,
    server,
    cleanup: async () => {
      await server.shutdown();
      Deno.removeSync(root, { recursive: true });
    },
  };
}

type RecordSpec = {
  path: string;
  version: number;
  seq: number;
  deviceId?: string;
  body?: Uint8Array;
  deleted?: boolean;
  restored?: boolean;
  renameMark?: number;
  renamedTo?: string;
  renamedFrom?: string;
  renamedFromVersion?: number;
  createdAt?: number;
};

/** One version row with its encrypted metadata and content blobs, like head-record.ts. */
async function makeRecord(
  keys: VaultKeys,
  spec: RecordSpec,
  blobs: Map<string, Uint8Array>,
): Promise<VersionRecord> {
  const pathHash = hashPathHex(keys.mac_key, spec.path);
  const body = spec.body ?? new Uint8Array();
  const normalized = normalizeForHash(spec.path, body);
  const chunkHashes: string[] = [];
  for (const part of chunk(normalized)) {
    const hash = blake3Hex(part);
    chunkHashes.push(hash);
    blobs.set(hash, await encryptChunk(part, keys, hash));
  }
  const meta: FileMeta = {
    path: spec.path,
    mtime: 1,
    size: normalized.length,
    mime: "text/markdown",
    plaintext_hash: blake3Hex(normalized),
    renamed_to: spec.renamedTo,
    renamed_from: spec.renamedFrom,
    renamed_from_version: spec.renamedFromVersion,
  };
  return {
    version: spec.version,
    parent: null,
    path_hash: pathHash,
    chunk_hashes: chunkHashes,
    enc_metadata: b64encode(await encryptMetadata(meta, keys, pathHash)),
    compacted_range: null,
    path_ciphertext: null,
    device_id: spec.deviceId ?? "dev-1",
    seq: spec.seq,
    created_at: spec.createdAt ?? 1_700_000_000_000 + spec.seq,
    deleted: spec.deleted ? 1 : 0,
    rename_mark: spec.renameMark ?? 0,
    ...(spec.restored ? { restored: true } : {}),
  };
}

type Row = { seq: string; iso: string; device: string; bytes: string; kind: string; path: string };

function tsv(out: string[]): Row[] {
  return out.join("").trimEnd().split("\n").map((line) => {
    const f = line.split("\t");
    return { seq: f[0], iso: f[1], device: f[2], bytes: f[3], kind: f[4], path: f[5] };
  });
}

Deno.test("cli-history - restoreFailureText maps the restore errors to clear text", () => {
  assertEquals(
    restoreFailureText(new RestoreBusy("notes/a.md")),
    "Still syncing this file. Try again in a moment.",
  );
  assertEquals(
    restoreFailureText(new RestorePaused("notes/a.md")),
    "Sync is paused. Resume sync to restore this version.",
  );
  const unsynced = restoreFailureText(new RestoreUnsynced("notes/a.md"));
  assert(unsynced.includes("notes/a.md"));
  assert(unsynced.includes("already restored on disk"));
  assert(unsynced.includes("geode sync"));
  assertEquals(restoreFailureText(new Error("boom")), "boom");
});

Deno.test("cli-history - history exits 78 when the vault is not configured", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-hist-" }));
  try {
    const res = makeIo();
    const code = await runCliCommand(
      {
        kind: "history",
        path: "notes/a.md",
        stateDir: `${root}/state`,
        twinDir: `${root}/twin`,
        verbose: false,
      },
      res.io,
    );
    assertEquals(code, 78);
    assert(res.err.join("").includes("geode join"));
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("cli-history - history exits 1 with empty stdout when the file has no versions", async () => {
  const s = await setup();
  try {
    const res = makeIo();
    const code = await runCliCommand(
      {
        kind: "history",
        path: "notes/ghost.md",
        passphraseFile: s.passFile,
        stateDir: s.stateDir,
        twinDir: s.twinDir,
        verbose: false,
      },
      res.io,
    );
    assertEquals(code, 1);
    assertEquals(res.out.join(""), "");
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-history - history prints TSV across renames with tombstones, restores, and device fallback", async () => {
  const s = await setup();
  try {
    const OLD = "notes/old.md";
    const NEW = "notes/new.md";
    s.fx.rows.push(
      await makeRecord(s.keys, {
        path: OLD,
        version: 1,
        seq: 1,
        restored: true,
        body: enc.encode("first\n"),
      }, s.fx.blobs),
      await makeRecord(
        s.keys,
        { path: OLD, version: 2, seq: 2, body: enc.encode("second\n") },
        s.fx.blobs,
      ),
      await makeRecord(
        s.keys,
        { path: OLD, version: 3, seq: 3, deleted: true, renameMark: RENAME_MARKER, renamedTo: NEW },
        s.fx.blobs,
      ),
      await makeRecord(
        s.keys,
        {
          path: NEW,
          version: 4,
          seq: 4,
          renameMark: RENAME_NOTE,
          renamedFrom: OLD,
          renamedFromVersion: 3,
        },
        s.fx.blobs,
      ),
      await makeRecord(s.keys, {
        path: NEW,
        version: 5,
        seq: 5,
        deviceId: "dev-2",
        body: enc.encode("third\n"),
      }, s.fx.blobs),
      await makeRecord(s.keys, { path: NEW, version: 6, seq: 6, deleted: true }, s.fx.blobs),
    );
    s.fx.devices.push({ id: "dev-2", name: "Bad\tName" });
    const res = makeIo();
    const code = await runCliCommand(
      {
        kind: "history",
        path: NEW,
        passphraseFile: s.passFile,
        stateDir: s.stateDir,
        twinDir: s.twinDir,
        verbose: false,
      },
      res.io,
    );
    assertEquals(code, 0);
    const parsed = tsv(res.out);
    assertEquals(parsed.length, 5);
    for (const row of parsed) {
      assert(ISO_RE.test(row.iso), `bad iso: ${row.iso}`);
      assert(Number(row.seq) > 0);
      assert(Number(row.bytes) >= 0);
      assert(["save", "deleted", "restored"].includes(row.kind), `bad kind: ${row.kind}`);
    }
    assertEquals(
      parsed.map((r) => [r.seq, r.device, r.kind, r.path]),
      [
        ["6", "twin-box", "deleted", NEW],
        ["5", "Bad Name", "save", NEW],
        ["4", "twin-box", "save", NEW],
        ["2", "twin-box", "save", OLD],
        ["1", "twin-box", "restored", OLD],
      ],
    );
    assertEquals(parsed[0].bytes, "0");
    assertEquals(parsed[4].bytes, String(enc.encode("first\n").length));
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-history - history is lock-free while daemon.lock is held", async () => {
  const s = await setup();
  try {
    s.fx.rows.push(
      await makeRecord(
        s.keys,
        { path: "notes/a.md", version: 1, seq: 1, body: enc.encode("x\n") },
        s.fx.blobs,
      ),
    );
    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const res = makeIo();
      const code = await runCliCommand(
        {
          kind: "history",
          path: "notes/a.md",
          passphraseFile: s.passFile,
          stateDir: s.stateDir,
          twinDir: s.twinDir,
          verbose: false,
        },
        res.io,
      );
      assertEquals(code, 0);
      assertEquals(
        res.out.join("").trimEnd(),
        `1\t${new Date(1_700_000_000_001).toISOString()}\ttwin-box\t2\tsave\tnotes/a.md`,
      );
    } finally {
      await host.shutdown();
    }
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-history - history exits 78 when locked and never writes key-cache.json", async () => {
  const s = await setup();
  try {
    const res = makeIo();
    const code = await runCliCommand(
      {
        kind: "history",
        path: "notes/a.md",
        stateDir: s.stateDir,
        twinDir: s.twinDir,
        verbose: false,
      },
      res.io,
    );
    assertEquals(code, 78);
    await assertRejects(() => Deno.stat(`${s.stateDir}/key-cache.json`), Deno.errors.NotFound);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-history - history resolves a valid key cache without a passphrase and falls back past a torn one", async () => {
  const s = await setup();
  try {
    s.fx.rows.push(
      await makeRecord(
        s.keys,
        { path: "notes/a.md", version: 1, seq: 1, body: enc.encode("x\n") },
        s.fx.blobs,
      ),
    );
    const cache = {
      content_key: b64encode(s.keys.content_key),
      mac_key: b64encode(s.keys.mac_key),
      nonce_key: b64encode(s.keys.nonce_key),
      cached_at: Date.now(),
    };
    await Deno.writeTextFile(`${s.stateDir}/key-cache.json`, JSON.stringify(cache), {
      mode: 0o600,
    });
    const cached = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "history",
          path: "notes/a.md",
          stateDir: s.stateDir,
          twinDir: s.twinDir,
          verbose: false,
        },
        cached.io,
      ),
      0,
    );
    await Deno.writeTextFile(`${s.stateDir}/key-cache.json`, "{torn", { mode: 0o600 });
    const torn = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "history",
          path: "notes/a.md",
          passphraseFile: s.passFile,
          stateDir: s.stateDir,
          twinDir: s.twinDir,
          verbose: false,
        },
        torn.io,
      ),
      0,
    );
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-history - history exits 78 on a wrong passphrase (verifier mismatch)", async () => {
  const s = await setup();
  try {
    const wrongFile = `${s.root}/wrong.txt`;
    await Deno.writeTextFile(wrongFile, "wrong-pass\n");
    const res = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "history",
          path: "notes/a.md",
          passphraseFile: wrongFile,
          stateDir: s.stateDir,
          twinDir: s.twinDir,
          verbose: false,
        },
        res.io,
      ),
      78,
    );
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-history - show writes exact bytes for text and binary versions and rejects tombstones", async () => {
  const s = await setup();
  try {
    const binary = new Uint8Array([0, 255, 10, 0, 65]);
    s.fx.rows.push(
      await makeRecord(s.keys, {
        path: "notes/a.md",
        version: 1,
        seq: 1,
        body: enc.encode("# hi\n"),
      }, s.fx.blobs),
      await makeRecord(s.keys, { path: "bin/a.bin", version: 2, seq: 2, body: binary }, s.fx.blobs),
      await makeRecord(
        s.keys,
        { path: "notes/a.md", version: 3, seq: 3, deleted: true },
        s.fx.blobs,
      ),
    );
    const base = {
      stateDir: s.stateDir,
      twinDir: s.twinDir,
      verbose: false,
      passphraseFile: s.passFile,
    };
    const text = makeIo();
    assertEquals(
      await runCliCommand({ kind: "show", path: "notes/a.md", seq: 1, ...base }, text.io),
      0,
    );
    assertEquals(new TextDecoder().decode(joinedBytes(text.bytes)), "# hi\n");
    assertEquals(text.out.join(""), "");

    const bin = makeIo();
    assertEquals(
      await runCliCommand({ kind: "show", path: "bin/a.bin", seq: 2, ...base }, bin.io),
      0,
    );
    assertEquals(joinedBytes(bin.bytes), binary);

    const missing = makeIo();
    assertEquals(
      await runCliCommand({ kind: "show", path: "notes/a.md", seq: 99, ...base }, missing.io),
      1,
    );
    const tomb = makeIo();
    assertEquals(
      await runCliCommand({ kind: "show", path: "notes/a.md", seq: 3, ...base }, tomb.io),
      1,
    );
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-history - restore refuses unconfigured 78, locked 78, paused 78, and a held daemon.lock 1", async () => {
  const s = await setup();
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    const base = { stateDir: s.stateDir, twinDir: s.twinDir, verbose: false };
    const unconfigured = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-hist-" }));
    await Deno.mkdir(`${unconfigured}/twin`);
    assertEquals(
      await runCliCommand(
        {
          kind: "restore",
          path: "notes/a.md",
          seq: 1,
          stateDir: `${unconfigured}/state`,
          twinDir: `${unconfigured}/twin`,
          verbose: false,
        },
        makeIo().io,
      ),
      78,
    );
    Deno.removeSync(unconfigured, { recursive: true });

    const locked = makeIo();
    assertEquals(
      await runCliCommand({ kind: "restore", path: "notes/a.md", seq: 1, ...base }, locked.io),
      78,
    );

    await Deno.writeTextFile(
      `${s.stateDir}/settings.json`,
      JSON.stringify({
        ...JSON.parse(await Deno.readTextFile(`${s.stateDir}/settings.json`)),
        pauseAt: 12345,
      }),
      { mode: 0o600 },
    );
    const paused = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand(
          { kind: "restore", path: "notes/a.md", seq: 1, passphraseFile: s.passFile, ...base },
          paused.io,
        ),
        "restore paused",
      ),
      78,
    );
    assert(paused.err.join("").includes("geode resume"));

    await Deno.writeTextFile(
      `${s.stateDir}/settings.json`,
      JSON.stringify({
        ...JSON.parse(await Deno.readTextFile(`${s.stateDir}/settings.json`)),
        pauseAt: 0,
      }),
      { mode: 0o600 },
    );
    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const held = makeIo();
      assertEquals(
        await runCliCommand(
          { kind: "restore", path: "notes/a.md", seq: 1, passphraseFile: s.passFile, ...base },
          held.io,
        ),
        1,
      );
      assert(held.err.join("").includes("stop geode sync --watch first"));
    } finally {
      await host.shutdown();
    }
  } finally {
    globalThis.WebSocket = realWebSocket;
    await s.cleanup();
  }
});

Deno.test("cli-history - restore writes the old version at the current name, append-only", async () => {
  const s = await setup();
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    FakeWebSocket.mode = "live";
    FakeWebSocket.commits = [];
    s.fx.rows.push(
      await makeRecord(s.keys, {
        path: "notes/x.md",
        version: 7,
        seq: 7,
        body: enc.encode("old\n"),
      }, s.fx.blobs),
    );
    await Deno.mkdir(`${s.twinDir}/notes`, { recursive: true });
    await Deno.writeTextFile(`${s.twinDir}/notes/x.md`, "current\n");
    const res = makeIo();
    const code = await withTimeout(
      runCliCommand(
        {
          kind: "restore",
          path: "notes/x.md",
          seq: 7,
          passphraseFile: s.passFile,
          stateDir: s.stateDir,
          twinDir: s.twinDir,
          verbose: false,
        },
        res.io,
      ),
      "restore happy path",
    );
    assertEquals(code, 0);
    assert(res.out.join("").includes("Restored seq 7 of notes/x.md"));
    assertEquals(await Deno.readTextFile(`${s.twinDir}/notes/x.md`), "old\n");
    assert(FakeWebSocket.commits.length >= 1);
  } finally {
    globalThis.WebSocket = realWebSocket;
    await s.cleanup();
  }
});

Deno.test("cli-history - restore is unchanged when the disk already holds the version and lands old-name records at the given path", async () => {
  const s = await setup();
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    FakeWebSocket.mode = "live";
    FakeWebSocket.commits = [];
    // The new name's chain carries the rename note that links to the old name:
    // a record under the old name is only reachable through that link.
    s.fx.rows.push(
      await makeRecord(s.keys, {
        path: "notes/old.md",
        version: 5,
        seq: 5,
        body: enc.encode("old\n"),
      }, s.fx.blobs),
      await makeRecord(
        s.keys,
        {
          path: "notes/new.md",
          version: 6,
          seq: 6,
          renameMark: RENAME_NOTE,
          renamedFrom: "notes/old.md",
          renamedFromVersion: 5,
        },
        s.fx.blobs,
      ),
    );
    const base = {
      stateDir: s.stateDir,
      twinDir: s.twinDir,
      verbose: false,
      passphraseFile: s.passFile,
    };
    await Deno.mkdir(`${s.twinDir}/notes`, { recursive: true });
    await Deno.writeTextFile(`${s.twinDir}/notes/new.md`, "current\n");
    const renamed = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand({ kind: "restore", path: "notes/new.md", seq: 5, ...base }, renamed.io),
        "restore old-name record",
      ),
      0,
    );
    assert(renamed.out.join("").includes("Restored seq 5 of notes/new.md"));
    assertEquals(await Deno.readTextFile(`${s.twinDir}/notes/new.md`), "old\n");

    FakeWebSocket.commits = [];
    const again = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand({ kind: "restore", path: "notes/new.md", seq: 5, ...base }, again.io),
        "restore unchanged",
      ),
      0,
      `again err: ${again.err.join("")}`,
    );
    assert(again.out.join("").includes("Unchanged"));
    assertEquals(FakeWebSocket.commits.length, 0);
  } finally {
    globalThis.WebSocket = realWebSocket;
    await s.cleanup();
  }
});

Deno.test("cli-history - restore exits 1 on a missing seq and on re-key in progress", async () => {
  const s = await setup();
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    FakeWebSocket.mode = "live";
    s.fx.rows.push(
      await makeRecord(
        s.keys,
        { path: "notes/x.md", version: 1, seq: 1, body: enc.encode("x\n") },
        s.fx.blobs,
      ),
    );
    const base = {
      stateDir: s.stateDir,
      twinDir: s.twinDir,
      verbose: false,
      passphraseFile: s.passFile,
    };
    const missing = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand({ kind: "restore", path: "notes/x.md", seq: 42, ...base }, missing.io),
        "restore missing seq",
      ),
      1,
    );

    FakeWebSocket.mode = "rekey-in-progress";
    const rekey = makeIo();
    assertEquals(
      await withTimeout(
        runCliCommand({ kind: "restore", path: "notes/x.md", seq: 1, ...base }, rekey.io),
        "restore rekey in progress",
      ),
      1,
    );
    assert(rekey.err.join("").includes("re-key in progress"));
  } finally {
    globalThis.WebSocket = realWebSocket;
    await s.cleanup();
  }
});
