// #149: unit tests for CLI conflicts list, resolve, and one-shot sync conflict surfacing.

import { assert, assertEquals } from "@std/assert";
import { type CliIo, runCliCommand } from "../../../cli/commands.ts";
import { HeadlessHost } from "../../../cli/host.ts";
import { chunk } from "../../../core/chunker.ts";
import {
  deriveKeys,
  encryptChunk,
  encryptMetadata,
  encryptPath,
  makeVerifier,
  type VaultKeys,
} from "../../../core/crypto.ts";
import { blake3HexAsync, hashPathHex } from "../../../core/hash.ts";
import { b64encode, type HeadRecord, type VersionRecord } from "../../../core/protocol.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";
import type { LocalFileRow } from "../../../plugin/plumbing/state.ts";
import { parseActivity } from "../../../plugin/sync/activity-log.ts";
import { serveOnPortZero } from "../../helpers/port.ts";

const TEST_KDF = { ops: 1, mem: 8192 };
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const realWebSocket = globalThis.WebSocket;
const realFetch = globalThis.fetch;

function makeIo(promptValue: string | null = null): { io: CliIo; out: string[]; err: string[] } {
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
    },
  };
}

function row(path: string, pathHash: string, version = 1, deleted = false): LocalFileRow {
  return {
    path,
    path_hash: pathHash,
    size: 10,
    mtime: 1_700_000_000_000,
    plaintext_hash: `ph-${path}`,
    last_seen_version: version,
    chunk_hashes: [],
    deleted,
  };
}

type StubState = {
  requests: string[];
  devices: Array<{ id: string; name: string }>;
  chains: Map<string, VersionRecord[]>;
  heads: HeadRecord[];
  blobs: Map<string, Uint8Array>;
  failAll?: boolean;
  delayMs?: number;
};

function startStubServer(st: StubState) {
  return serveOnPortZero(async (req) => {
    const url = new URL(req.url);
    st.requests.push(`${req.method} ${url.pathname}${url.search}`);
    if (st.delayMs) await new Promise((r) => setTimeout(r, st.delayMs));
    if (st.failAll) return new Response("boom", { status: 500 });
    if (url.pathname === "/vaults/vault-1/devices/status" && req.method === "GET") {
      return Response.json({ head_seq: 1, devices: st.devices });
    }
    const verMatch = url.pathname.match(/^\/vaults\/vault-1\/versions\/([^/]+)$/);
    if (verMatch && req.method === "GET") {
      return Response.json(st.chains.get(verMatch[1]) ?? []);
    }
    if (url.pathname === "/vaults/vault-1/heads" && req.method === "GET") {
      return new Response(st.heads.map((h) => JSON.stringify(h)).join("\n"));
    }
    const blobMatch = url.pathname.match(/^\/blobs\/([^/]+)$/);
    if (blobMatch) {
      if (req.method === "HEAD") {
        return new Response(null, { status: st.blobs.has(blobMatch[1]) ? 200 : 404 });
      }
      if (req.method === "POST") {
        st.blobs.set(blobMatch[1], new Uint8Array(await req.arrayBuffer()));
        return new Response(null, { status: 201 });
      }
      if (req.method === "GET") {
        const bytes = st.blobs.get(blobMatch[1]);
        return bytes ? new Response(bytes as BodyInit) : new Response(null, { status: 404 });
      }
    }
    return new Response("not found", { status: 404 });
  });
}

async function setup(overrides: Partial<PluginSettings> = {}) {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-conflicts-" }));
  const twinDir = `${root}/twin`;
  const stateDir = `${root}/state`;
  await Deno.mkdir(twinDir);
  await Deno.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const st: StubState = {
    requests: [],
    devices: [{ id: "dev-1", name: "twin-box" }, { id: "dev-2", name: "Laptop B" }],
    chains: new Map(),
    heads: [],
    blobs: new Map(),
  };
  const server = startStubServer(st);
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
    st,
    server,
    base: { stateDir, twinDir, verbose: false },
    cleanup: async () => {
      await server.shutdown();
      Deno.removeSync(root, { recursive: true });
    },
  };
}

class ConflictFakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static mode: "live" | "rekey-in-progress" | "conflict-once" = "live";
  static conflictHash = "";
  static commits: Array<{ path_hash: string; deleted: boolean }> = [];
  readyState = 0;
  binaryType = "arraybuffer";
  private seq = 0;
  private conflicted = false;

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
    const msg = JSON.parse(data) as {
      type: string;
      path_hash?: string;
      deleted?: boolean;
    };
    if (msg.type === "client_hello") {
      setTimeout(() => {
        if (this.readyState === 3) return;
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "server_hello_ack",
              seq: 0,
              vault_name: "Test Vault",
              server_version: "1.0.0",
              ...(ConflictFakeWebSocket.mode === "rekey-in-progress" ? { rekey: true } : {}),
            }),
          }),
        );
      }, 0);
      return;
    }
    if (msg.type !== "client_commit") return;
    const pathHash = msg.path_hash!;
    ConflictFakeWebSocket.commits.push({ path_hash: pathHash, deleted: msg.deleted === true });
    if (
      ConflictFakeWebSocket.mode === "conflict-once" &&
      !this.conflicted &&
      pathHash === ConflictFakeWebSocket.conflictHash
    ) {
      this.conflicted = true;
      setTimeout(() => {
        if (this.readyState === 3) return;
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "server_conflict",
              vault_id: "vault-1",
              path_hash: pathHash,
              parent_version: 2,
              reason: "version_conflict",
            }),
          }),
        );
      }, 0);
      return;
    }
    const seq = ++this.seq;
    setTimeout(() => {
      if (this.readyState === 3) return;
      this.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "server_commit_ack", seq, version: seq }),
        }),
      );
    }, 0);
  }

  close(): void {
    this.readyState = 3;
  }
}

async function makeRemoteHead(
  keys: VaultKeys,
  path: string,
  content: string,
  version = 2,
): Promise<{ head: HeadRecord; blobs: Map<string, Uint8Array> }> {
  const bytes = new TextEncoder().encode(content);
  const pathHash = hashPathHex(keys.mac_key, path);
  const plaintextHash = await blake3HexAsync(bytes);
  const blobs = new Map<string, Uint8Array>();
  const chunkHashes: string[] = [];
  for (const part of chunk(bytes)) {
    const ch = await blake3HexAsync(part);
    chunkHashes.push(ch);
    blobs.set(ch, await encryptChunk(part, keys, ch));
  }
  const encMeta = await encryptMetadata(
    {
      path,
      mtime: 1_700_000_000_000,
      size: bytes.length,
      mime: "text/markdown",
      plaintext_hash: plaintextHash,
    },
    keys,
    pathHash,
  );
  const pathCipher = await encryptPath(path, keys, pathHash);
  return {
    blobs,
    head: {
      path_hash: pathHash,
      version,
      seq: version,
      enc_metadata: b64encode(encMeta),
      chunk_hashes: chunkHashes,
      deleted: false,
      path_ciphertext: b64encode(pathCipher),
      rename_mark: 0,
    },
  };
}

Deno.test("cli-conflicts - list unconfigured exits 78 and empty list makes zero HTTP calls", async () => {
  const s = await setup();
  try {
    const unconfDir = `${s.root}/unconfigured`;
    await Deno.mkdir(`${unconfDir}/twin`, { recursive: true });
    const unconf = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "conflicts",
          stateDir: `${unconfDir}/state`,
          twinDir: `${unconfDir}/twin`,
          verbose: false,
        },
        unconf.io,
      ),
      78,
    );

    const empty = makeIo();
    assertEquals(
      await runCliCommand({ kind: "conflicts", ...s.base } as never, empty.io),
      0,
    );
    assertEquals(empty.out.join(""), "");
    assertEquals(s.st.requests, []);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-conflicts - list reads tracked rows, prints 7-col TSV, memoizes /devices, skips backup/.obsidian", async () => {
  const s = await setup();
  try {
    const noteA = "notes/a.md";
    const confA = "notes/a (conflict Laptop B 2026-10-12 140205).md";
    const noteB = "notes/b.md";
    const confB = "notes/b.conflict-2026-07-07T10-00-00.md";
    const missingOrig = "notes/c.md";
    const confC = "notes/c (conflict twin-box 2026-10-12 140300).md";
    const backupConf = "Geode backup/old (conflict Laptop B 2026-10-12 140205).md";
    const deletedConf = "notes/gone (conflict Laptop B 2026-10-12 140205).md";
    const untrackedConf = "notes/untracked (conflict Laptop B 2026-10-12 140205).md";

    await Deno.mkdir(`${s.twinDir}/notes`, { recursive: true });
    await Deno.mkdir(`${s.twinDir}/Geode backup`, { recursive: true });
    await Deno.writeTextFile(`${s.twinDir}/${noteA}`, "same\n");
    await Deno.writeTextFile(`${s.twinDir}/${confA}`, "same\r\n");
    await Deno.writeTextFile(`${s.twinDir}/${noteB}`, "mine");
    await Deno.writeTextFile(`${s.twinDir}/${confB}`, "theirs");
    await Deno.writeTextFile(`${s.twinDir}/${confC}`, "orphan");
    await Deno.writeTextFile(`${s.twinDir}/${backupConf}`, "backup");
    await Deno.writeTextFile(`${s.twinDir}/${untrackedConf}`, "untracked");

    const hashA = hashPathHex(s.keys.mac_key, noteA);
    const hashB = hashPathHex(s.keys.mac_key, noteB);
    const hashConfB = hashPathHex(s.keys.mac_key, confB);
    s.st.chains.set(hashA, [{
      version: 1,
      parent: null,
      path_hash: hashA,
      chunk_hashes: [],
      enc_metadata: "",
      deleted: false,
      device_id: "dev-1",
      created_at: 1_700_000_001_000,
    }]);
    s.st.chains.set(hashB, [{
      version: 2,
      parent: 1,
      path_hash: hashB,
      chunk_hashes: [],
      enc_metadata: "",
      deleted: false,
      device_id: "dev-2",
      created_at: 1_700_000_002_000,
    }]);
    s.st.chains.set(hashConfB, [{
      version: 1,
      parent: null,
      path_hash: hashConfB,
      chunk_hashes: [],
      enc_metadata: "",
      deleted: false,
      device_id: "dev-2",
      created_at: 1_700_000_003_000,
    }]);

    await Deno.writeTextFile(
      `${s.stateDir}/local-files.json`,
      JSON.stringify([
        row(noteA, hashA),
        row(confA, hashPathHex(s.keys.mac_key, confA)),
        row(noteB, hashB),
        row(confB, hashConfB),
        row(confC, hashPathHex(s.keys.mac_key, confC)),
        row(backupConf, hashPathHex(s.keys.mac_key, backupConf)),
        row(deletedConf, hashPathHex(s.keys.mac_key, deletedConf), 1, true),
      ]),
    );

    // Lock-free while HeadlessHost holds daemon.lock
    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const res = makeIo();
      const code = await runCliCommand({ kind: "conflicts", ...s.base } as never, res.io);
      assertEquals(code, 0);
      const lines = res.out.join("").trimEnd().split("\n").map((l) => l.split("\t"));
      assertEquals(lines.length, 3);
      for (const cols of lines) assertEquals(cols.length, 7);

      // Sorted by original path: notes/a.md, notes/b.md, notes/c.md
      assertEquals(lines[0][0], confA);
      assertEquals(lines[0][1], noteA);
      assertEquals(lines[0][2], "identical");
      assertEquals(lines[0][3], "twin-box");
      assertEquals(lines[0][4], new Date(1_700_000_001_000).toISOString());
      assertEquals(lines[0][5], "Laptop B");
      assert(ISO_RE.test(lines[0][6]));

      assertEquals(lines[1][0], confB);
      assertEquals(lines[1][1], noteB);
      assertEquals(lines[1][2], "different");
      assertEquals(lines[1][3], "Laptop B");
      assertEquals(lines[1][4], new Date(1_700_000_002_000).toISOString());
      assertEquals(lines[1][5], "Laptop B");
      assert(ISO_RE.test(lines[1][6]));

      assertEquals(lines[2][0], confC);
      assertEquals(lines[2][1], missingOrig);
      assertEquals(lines[2][2], "different");
      assertEquals(lines[2][3], "Another device");
      assertEquals(lines[2][4], "-");
      assertEquals(lines[2][5], "twin-box");
      assert(ISO_RE.test(lines[2][6]));

      // /devices/status fetched only once for all rows
      const deviceCalls = s.st.requests.filter((r) => r.includes("/devices/status"));
      assertEquals(deviceCalls.length, 1);

      // Server failure falls back gracefully without failing list
      s.st.failAll = true;
      const offline = makeIo();
      assertEquals(
        await runCliCommand({ kind: "conflicts", ...s.base } as never, offline.io),
        0,
      );
      const offLines = offline.out.join("").trimEnd().split("\n").map((l) => l.split("\t"));
      assertEquals(offLines.length, 3);
      assertEquals(offLines[0][3], "Another device");
    } finally {
      await host.shutdown();
    }
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-conflicts - list fails with 1 naming --twin when tracked conflict file is missing on disk", async () => {
  const s = await setup();
  try {
    const conf = "notes/a (conflict Laptop B 2026-10-12 140205).md";
    await Deno.writeTextFile(
      `${s.stateDir}/local-files.json`,
      JSON.stringify([row(conf, hashPathHex(s.keys.mac_key, conf))]),
    );
    const wrongTwin = `${s.root}/other-twin`;
    await Deno.mkdir(wrongTwin);
    const res = makeIo();
    const code = await runCliCommand(
      { kind: "conflicts", stateDir: s.stateDir, twinDir: wrongTwin, verbose: false } as never,
      res.io,
    );
    assertEquals(code, 1);
    assert(res.err.join("").includes(wrongTwin));
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-conflicts - resolve refuses daemon.lock 1, stop states 78, pre-resolve sync failure 1, missing/non-conflict 1, missing original 1, remove drift 1", async () => {
  const s = await setup();
  globalThis.WebSocket = ConflictFakeWebSocket as unknown as typeof WebSocket;
  try {
    const conf = "notes/a (conflict Laptop B 2026-10-12 140205).md";
    // 1. Held daemon.lock -> 1
    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const held = makeIo();
      assertEquals(
        await runCliCommand(
          {
            kind: "conflicts-resolve",
            conflictPath: conf,
            action: "keep-original",
            passphraseFile: s.passFile,
            ...s.base,
          } as never,
          held.io,
        ),
        1,
      );
      assert(held.err.join("").includes("stop geode sync --watch first"));
    } finally {
      await host.shutdown();
    }

    // 2. Paused -> 78
    await Deno.writeTextFile(
      `${s.stateDir}/settings.json`,
      JSON.stringify({
        ...JSON.parse(await Deno.readTextFile(`${s.stateDir}/settings.json`)),
        pauseAt: 12345,
      }),
    );
    assertEquals(
      await runCliCommand(
        {
          kind: "conflicts-resolve",
          conflictPath: conf,
          action: "keep-original",
          passphraseFile: s.passFile,
          ...s.base,
        } as never,
        makeIo().io,
      ),
      78,
    );
    // Clear pauseAt
    await Deno.writeTextFile(
      `${s.stateDir}/settings.json`,
      JSON.stringify({
        ...JSON.parse(await Deno.readTextFile(`${s.stateDir}/settings.json`)),
        pauseAt: 0,
      }),
    );

    // 3. Pre-resolve sync failure (rekey-in-progress) -> 1, nothing resolved
    ConflictFakeWebSocket.mode = "rekey-in-progress";
    await Deno.mkdir(`${s.twinDir}/notes`, { recursive: true });
    await Deno.writeTextFile(`${s.twinDir}/notes/a.md`, "orig");
    await Deno.writeTextFile(`${s.twinDir}/${conf}`, "conf");
    const rekeyFail = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "conflicts-resolve",
          conflictPath: conf,
          action: "keep-original",
          passphraseFile: s.passFile,
          ...s.base,
        } as never,
        rekeyFail.io,
      ),
      1,
    );
    assertEquals(await Deno.readTextFile(`${s.twinDir}/${conf}`), "conf");

    // 4. Non-conflict path -> 1; missing conflict file -> 1
    ConflictFakeWebSocket.mode = "live";
    const nonConf = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "conflicts-resolve",
          conflictPath: "notes/a.md",
          action: "keep-original",
          passphraseFile: s.passFile,
          ...s.base,
        } as never,
        nonConf.io,
      ),
      1,
    );

    const missingConf = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "conflicts-resolve",
          conflictPath: "notes/missing (conflict Laptop B 2026-10-12 140205).md",
          action: "keep-original",
          passphraseFile: s.passFile,
          ...s.base,
        } as never,
        missingConf.io,
      ),
      1,
    );

    // 5. remove on differing content -> 1, conflict file untouched
    const diffRemove = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "conflicts-resolve",
          conflictPath: conf,
          action: "remove",
          passphraseFile: s.passFile,
          ...s.base,
        } as never,
        diffRemove.io,
      ),
      1,
    );
    assertEquals(await Deno.readTextFile(`${s.twinDir}/${conf}`), "conf");

    // 6. keep-original with missing original -> 1, suggests keep-conflict or keep-both, conflict file stays
    await Deno.remove(`${s.twinDir}/notes/a.md`);
    const missingOrig = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "conflicts-resolve",
          conflictPath: conf,
          action: "keep-original",
          passphraseFile: s.passFile,
          ...s.base,
        } as never,
        missingOrig.io,
      ),
      1,
    );
    assert(missingOrig.err.join("").includes("keep-conflict"));
    assertEquals(await Deno.readTextFile(`${s.twinDir}/${conf}`), "conf");
  } finally {
    globalThis.WebSocket = realWebSocket;
    await s.cleanup();
  }
});

Deno.test("cli-conflicts - resolve commits resolution and records activity", async () => {
  const s = await setup();
  globalThis.WebSocket = ConflictFakeWebSocket as unknown as typeof WebSocket;
  try {
    ConflictFakeWebSocket.mode = "live";
    ConflictFakeWebSocket.commits = [];
    const orig = "notes/r.md";
    const conf = "notes/r (conflict Laptop B 2026-10-12 140205).md";
    await Deno.mkdir(`${s.twinDir}/notes`, { recursive: true });
    await Deno.writeTextFile(`${s.twinDir}/${orig}`, "orig body");
    await Deno.writeTextFile(`${s.twinDir}/${conf}`, "conf body");

    const res = makeIo();
    const code = await runCliCommand(
      {
        kind: "conflicts-resolve",
        conflictPath: conf,
        action: "keep-conflict",
        passphraseFile: s.passFile,
        ...s.base,
      } as never,
      res.io,
    );
    assertEquals(code, 0);
    assert(res.out.join("").includes("kept conflict"));
    assertEquals(await Deno.readTextFile(`${s.twinDir}/${orig}`), "conf body");
    await assert(
      await Deno.stat(`${s.twinDir}/${conf}`).then(() => false, () => true),
      "conflict file deleted",
    );
    const activity = parseActivity(await Deno.readTextFile(`${s.stateDir}/activity-log.json`)) ??
      [];
    assert(
      activity.some((e) =>
        e.path === orig && e.kind === "resolved" && e.deviceLabel === "kept conflict"
      ),
    );
  } finally {
    globalThis.WebSocket = realWebSocket;
    await s.cleanup();
  }
});

Deno.test("cli-conflicts - decision 8: one-shot geode sync commits a conflict file surfaced during the pass", async () => {
  const s = await setup();
  globalThis.WebSocket = ConflictFakeWebSocket as unknown as typeof WebSocket;
  try {
    const note = "notes/race.md";
    const noteHash = hashPathHex(s.keys.mac_key, note);
    const remote = await makeRemoteHead(s.keys, note, "remote line\n", 2);
    s.st.heads = [remote.head];
    for (const [h, b] of remote.blobs) s.st.blobs.set(h, b);

    await Deno.mkdir(`${s.twinDir}/notes`, { recursive: true });
    await Deno.writeTextFile(`${s.twinDir}/${note}`, "local edit\n");
    await Deno.writeTextFile(
      `${s.stateDir}/local-files.json`,
      JSON.stringify([row(note, noteHash, 1)]),
    );

    ConflictFakeWebSocket.mode = "conflict-once";
    ConflictFakeWebSocket.conflictHash = noteHash;
    ConflictFakeWebSocket.commits = [];

    const res = makeIo();
    const code = await runCliCommand(
      { kind: "sync", watch: false, timeoutSec: 10, passphraseFile: s.passFile, ...s.base },
      res.io,
    );
    assertEquals(code, 0);

    const files = [...Deno.readDirSync(`${s.twinDir}/notes`)].map((e) => e.name);
    const conflictName = files.find((n) => n.includes("(conflict "));
    assert(conflictName, "conflict file should be surfaced on disk");
    const conflictPath = `notes/${conflictName}`;
    const conflictHash = hashPathHex(s.keys.mac_key, conflictPath);

    assert(
      ConflictFakeWebSocket.commits.some((c) => c.path_hash === conflictHash && !c.deleted),
      "one-shot geode sync must commit the newly surfaced conflict file in the same pass",
    );
    const persisted = JSON.parse(
      await Deno.readTextFile(`${s.stateDir}/local-files.json`),
    ) as LocalFileRow[];
    assert(
      persisted.some((r) => r.path === conflictPath && !r.deleted),
      "local-files.json must track the newly surfaced conflict file after one-shot sync",
    );
  } finally {
    globalThis.WebSocket = realWebSocket;
    globalThis.fetch = realFetch;
    await s.cleanup();
  }
});
