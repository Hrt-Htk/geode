// #151: unit tests for geode export: target refusals, confinement against
// hostile vault paths, and the byte-exact exported tree (stub server, real
// temp dirs, a real symlink, no mocks).

import { assert, assertEquals, assertRejects } from "@std/assert";
import { type CliIo, runCliCommand } from "../../../cli/commands.ts";
import { DiskVault } from "../../../cli/disk-vault.ts";
import { HeadlessHost } from "../../../cli/host.ts";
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
import { b64encode, type FileMeta, type HeadRecord } from "../../../core/protocol.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";
import { serveOnPortZero } from "../../helpers/port.ts";

const TEST_KDF = { ops: 1, mem: 8192 };
const enc = new TextEncoder();

type Fixture = { heads: HeadRecord[]; blobs: Map<string, Uint8Array> };

/** Answers the two routes the export reads: heads (NDJSON) and blobs. */
function startStubServer(fx: Fixture) {
  return serveOnPortZero((req) => {
    const url = new URL(req.url);
    if (url.pathname === "/vaults/vault-1/heads") {
      return new Response(fx.heads.map((head) => JSON.stringify(head)).join("\n"));
    }
    const blob = url.pathname.match(/^\/blobs\/(.+)$/);
    if (blob && req.method === "GET") {
      const bytes = fx.blobs.get(blob[1]);
      return bytes ? new Response(bytes) : new Response(null, { status: 404 });
    }
    return new Response("not found", { status: 404 });
  });
}

function makeIo(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      stdoutBytes: () => {},
      promptSecret: () => null,
      env: { get: () => undefined },
    },
  };
}

async function makeHead(
  keys: VaultKeys,
  spec: { path: string; seq: number; body?: Uint8Array; deleted?: boolean },
  blobs: Map<string, Uint8Array>,
): Promise<HeadRecord> {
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
  };
  return {
    path_hash: pathHash,
    version: spec.seq,
    seq: spec.seq,
    enc_metadata: b64encode(await encryptMetadata(meta, keys, pathHash)),
    chunk_hashes: chunkHashes,
    deleted: spec.deleted ?? false,
    path_ciphertext: null,
    rename_mark: 0,
  };
}

/** Temp dirs + a configured state pointing at a fresh stub server; push heads into `fx`. */
async function setup() {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-export-" }));
  const twinDir = `${root}/twin`;
  const stateDir = `${root}/state`;
  await Deno.mkdir(twinDir);
  const fx: Fixture = { heads: [], blobs: new Map() };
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

type Setup = Awaited<ReturnType<typeof setup>>;

function exportCmd(s: Setup, target: string, passphraseFile?: string) {
  return {
    kind: "export" as const,
    target,
    stateDir: s.stateDir,
    twinDir: s.twinDir,
    verbose: false,
    passphraseFile,
  };
}

Deno.test("cli-export - exits 78 when the vault is not configured and creates nothing", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-export-" }));
  try {
    const target = `${root}/out`;
    const res = makeIo();
    const code = await runCliCommand(
      {
        kind: "export",
        target,
        stateDir: `${root}/state`,
        twinDir: `${root}/twin`,
        verbose: false,
      },
      res.io,
    );
    assertEquals(code, 78);
    assert(res.err.join("").includes("geode join"));
    await assertRejects(() => Deno.stat(target), Deno.errors.NotFound);
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("cli-export - exits 78 when locked without a key cache and creates nothing", async () => {
  const s = await setup();
  try {
    const target = `${s.root}/out`;
    const res = makeIo();
    const code = await runCliCommand(exportCmd(s, target), res.io);
    assertEquals(code, 78);
    assert(res.err.join("").includes("vault is locked"));
    await assertRejects(() => Deno.stat(target), Deno.errors.NotFound);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-export - writes a byte-exact plaintext tree and skips deleted heads", async () => {
  const s = await setup();
  try {
    const binary = new Uint8Array([0, 255, 10, 0, 65]);
    s.fx.heads.push(
      await makeHead(
        s.keys,
        { path: "notes/a.md", seq: 1, body: enc.encode("# hi\n") },
        s.fx.blobs,
      ),
      await makeHead(s.keys, { path: "bin/a.bin", seq: 2, body: binary }, s.fx.blobs),
      await makeHead(s.keys, { path: "notes/gone.md", seq: 3, deleted: true }, s.fx.blobs),
    );
    const target = `${s.root}/out/deep`;
    const res = makeIo();
    const code = await runCliCommand(exportCmd(s, target, s.passFile), res.io);
    assertEquals(code, 0, res.err.join(""));
    assertEquals(res.out.join(""), `Exported 2 file(s) to ${target}\n`);
    assertEquals(await Deno.readTextFile(`${target}/notes/a.md`), "# hi\n");
    assertEquals(await Deno.readFile(`${target}/bin/a.bin`), binary);
    await assertRejects(() => Deno.stat(`${target}/notes/gone.md`), Deno.errors.NotFound);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-export - refuses a target inside or equal to the twin or state folder with 64", async () => {
  const s = await setup();
  try {
    for (
      const target of [
        s.twinDir,
        `${s.twinDir}/out`,
        `${s.twinDir}/a/b`,
        s.stateDir,
        `${s.stateDir}/out`,
      ]
    ) {
      const existed = await Deno.stat(target).then(() => true, () => false);
      const res = makeIo();
      const code = await runCliCommand(exportCmd(s, target, s.passFile), res.io);
      assertEquals(code, 64, `expected 64 for ${target}: ${res.err.join("")}`);
      const errText = res.err.join("");
      if (target.startsWith(s.twinDir)) {
        assert(errText.includes(`twin folder ${s.twinDir}`), `names the twin: ${errText}`);
        assert(errText.includes("--twin"), `names the flag: ${errText}`);
      } else {
        assert(errText.includes(`state folder ${s.stateDir}`), `names the state: ${errText}`);
        assert(errText.includes("--state-dir"), `names the flag: ${errText}`);
      }
      if (!existed) {
        await assertRejects(() => Deno.stat(target), Deno.errors.NotFound);
      }
    }
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-export - refuses a non-empty folder or a file target with 64 and leaves it untouched", async () => {
  const s = await setup();
  try {
    const full = `${s.root}/full`;
    await Deno.mkdir(full);
    await Deno.writeTextFile(`${full}/keep.txt`, "x");
    const fileTarget = `${s.root}/a-file`;
    await Deno.writeTextFile(fileTarget, "y");
    for (const target of [full, fileTarget]) {
      const res = makeIo();
      const code = await runCliCommand(exportCmd(s, target, s.passFile), res.io);
      assertEquals(code, 64, `expected 64 for ${target}: ${res.err.join("")}`);
    }
    assertEquals(await Deno.readTextFile(`${full}/keep.txt`), "x");
    assertEquals(await Deno.readTextFile(fileTarget), "y");
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-export - refuses a vault path with .. and keeps the target empty", async () => {
  const s = await setup();
  try {
    s.fx.heads.push(
      await makeHead(
        s.keys,
        { path: "../../escape.md", seq: 1, body: enc.encode("escaped\n") },
        s.fx.blobs,
      ),
    );
    const target = `${s.root}/out`;
    const res = makeIo();
    const code = await runCliCommand(exportCmd(s, target, s.passFile), res.io);
    assertEquals(code, 1);
    assert(res.err.join("").includes("export failed"), res.err.join(""));
    await assertRejects(() => Deno.stat(`${s.root}/escape.md`), Deno.errors.NotFound);
    const entries: string[] = [];
    for await (const entry of Deno.readDir(target)) entries.push(entry.name);
    assertEquals(entries, []);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-export - the confined writer refuses a symlink leaf pointing outside the target", async () => {
  const s = await setup();
  try {
    const target = `${s.root}/out`;
    const outside = `${s.root}/outside`;
    await Deno.mkdir(target);
    await Deno.mkdir(outside);
    await Deno.symlink(outside, `${target}/link`);
    const vault = new DiskVault(target, target);
    await assertRejects(
      () => vault.adapter.writeBinary("link/file.md", enc.encode("x")),
      Error,
      "escapes",
    );
    await assertRejects(() => Deno.stat(`${outside}/file.md`), Deno.errors.NotFound);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-export - the first write failure exits 1 and keeps the partial folder", async () => {
  const s = await setup();
  try {
    s.fx.heads.push(
      await makeHead(
        s.keys,
        { path: "keep.md", seq: 1, body: enc.encode("first\n") },
        s.fx.blobs,
      ),
      await makeHead(
        s.keys,
        { path: "keep.md/inner.md", seq: 2, body: enc.encode("blocked\n") },
        s.fx.blobs,
      ),
    );
    const target = `${s.root}/out`;
    const res = makeIo();
    const code = await runCliCommand(exportCmd(s, target, s.passFile), res.io);
    assertEquals(code, 1);
    assert(res.err.join("").includes("keep.md"), res.err.join(""));
    assertEquals(await Deno.readTextFile(`${target}/keep.md`), "first\n");
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-export - export is lock-free while daemon.lock is held", async () => {
  const s = await setup();
  try {
    s.fx.heads.push(
      await makeHead(
        s.keys,
        { path: "notes/a.md", seq: 1, body: enc.encode("x\n") },
        s.fx.blobs,
      ),
    );
    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const target = `${s.root}/out`;
      const res = makeIo();
      const code = await runCliCommand(exportCmd(s, target, s.passFile), res.io);
      assertEquals(code, 0, res.err.join(""));
      assertEquals(await Deno.readTextFile(`${target}/notes/a.md`), "x\n");
    } finally {
      await host.shutdown();
    }
  } finally {
    await s.cleanup();
  }
});
