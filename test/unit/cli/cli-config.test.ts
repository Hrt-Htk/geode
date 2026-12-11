// #153: offline unit tests for geode config commands (lock-free reads, offline writes, live catch-up).

import { assert, assertEquals } from "@std/assert";
import { type CliIo, runCliCommand } from "../../../cli/commands.ts";
import { HeadlessHost } from "../../../cli/host.ts";
import {
  deriveKeys,
  encryptChunk,
  encryptMetadata,
  makeVerifier,
  type VaultKeys,
} from "../../../core/crypto.ts";
import { chunk } from "../../../core/chunker.ts";
import { blake3Hex, hashPathHex } from "../../../core/hash.ts";
import { normalizeForHash } from "../../../core/normalize.ts";
import { b64encode, type FileMeta, type HeadRecord } from "../../../core/protocol.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";
import { serveOnPortZero } from "../../helpers/port.ts";

const TEST_KDF = { ops: 1, mem: 8192 };
const realWebSocket = globalThis.WebSocket;
const enc = new TextEncoder();

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static constructed = 0;
  static commits = 0;
  readyState = 0;
  binaryType = "arraybuffer";
  constructor(_url: string, _protocols?: string | string[]) {
    super();
    FakeWebSocket.constructed++;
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
      FakeWebSocket.commits++;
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
          }),
        }),
      );
    }, 0);
  }
  close(): void {
    this.readyState = 3;
  }
}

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

type Fixture = { heads: HeadRecord[]; blobs: Map<string, Uint8Array>; failHeads: boolean };

function startStubServer(fx: Fixture) {
  return serveOnPortZero((req) => {
    const url = new URL(req.url);
    if (url.pathname === "/vaults/vault-1/heads") {
      if (fx.failHeads) return new Response("boom", { status: 500 });
      return new Response(fx.heads.map((h) => JSON.stringify(h)).join("\n"));
    }
    const blob = url.pathname.match(/^\/blobs\/(.+)$/);
    if (blob && req.method === "GET") {
      const bytes = fx.blobs.get(blob[1]);
      return bytes ? new Response(bytes as BodyInit) : new Response(null, { status: 404 });
    }
    return new Response("not found", { status: 404 });
  });
}

async function makeHead(
  keys: VaultKeys,
  path: string,
  seq: number,
  body: string,
  blobs: Map<string, Uint8Array>,
): Promise<HeadRecord> {
  const pathHash = hashPathHex(keys.mac_key, path);
  const raw = normalizeForHash(path, enc.encode(body));
  const chunkHashes: string[] = [];
  for (const part of chunk(raw)) {
    const h = blake3Hex(part);
    chunkHashes.push(h);
    blobs.set(h, await encryptChunk(part, keys, h));
  }
  const meta: FileMeta = {
    path,
    mtime: 1000,
    size: raw.length,
    mime: "text/markdown",
    plaintext_hash: blake3Hex(raw),
  };
  return {
    path_hash: pathHash,
    version: seq,
    seq,
    deleted: false,
    rename_mark: 0,
    enc_metadata: b64encode(await encryptMetadata(meta, keys, pathHash)),
    chunk_hashes: chunkHashes,
  };
}

async function setup(overrides: Partial<PluginSettings> = {}) {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-cfg-" }));
  const twinDir = `${root}/twin`;
  const stateDir = `${root}/state`;
  await Deno.mkdir(twinDir);
  const fx: Fixture = { heads: [], blobs: new Map(), failHeads: false };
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
    base: { stateDir, twinDir, verbose: false },
    cleanup: async () => {
      await server.shutdown();
      Deno.removeSync(root, { recursive: true });
    },
  };
}

const savedSettings = async (stateDir: string) =>
  JSON.parse(await Deno.readTextFile(`${stateDir}/settings.json`)) as PluginSettings;

Deno.test("cli-config - unconfigured stateDir exits 78 for all config commands", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-cfg-" }));
  try {
    const base = { stateDir: `${root}/state`, twinDir: `${root}/twin`, verbose: false };
    for (
      const cmd of [
        { kind: "config", ...base },
        { kind: "config-get", key: "sync-config", ...base },
        { kind: "config-set", key: "sync-config", value: true, ...base },
        { kind: "config-include", scope: "folder", item: "Private", ...base },
        { kind: "config-exclude", scope: "folder", item: "Private", ...base },
      ] as const
    ) {
      assertEquals(await runCliCommand(cmd, makeIo().io), 78);
    }
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("cli-config - config and config get are lock-free while daemon.lock is held", async () => {
  const s = await setup({
    syncObsidianConfig: true,
    massDeleteMinFiles: 5,
    massDeleteMinPercent: 40,
    unlockTimeoutHours: 48,
    excludedFolders: ["Projects/"],
    includedFolders: ["Projects/Active/"],
    configCategories: ["appearance", "hotkeys"],
    syncedPlugins: ["dataview"],
  });
  try {
    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const summary = makeIo();
      assertEquals(await runCliCommand({ kind: "config", ...s.base }, summary.io), 0);
      assertEquals(
        summary.out.join(""),
        [
          "sync-config: true",
          "mass-delete-files: 5",
          "mass-delete-percent: 40",
          "unlock-timeout: 48",
          "folders: excluded Projects/; included Projects/Active/",
          "categories: appearance, hotkeys",
          "plugins: dataview",
          "",
        ].join("\n"),
      );

      const folders = makeIo();
      assertEquals(
        await runCliCommand({ kind: "config-get", key: "folders", ...s.base }, folders.io),
        0,
      );
      assertEquals(folders.out.join(""), "excluded\tProjects/\nincluded\tProjects/Active/\n");

      const cats = makeIo();
      assertEquals(
        await runCliCommand({ kind: "config-get", key: "categories", ...s.base }, cats.io),
        0,
      );
      assertEquals(cats.out.join(""), "appearance\nhotkeys\n");

      const pct = makeIo();
      assertEquals(
        await runCliCommand({ kind: "config-get", key: "mass-delete-percent", ...s.base }, pct.io),
        0,
      );
      assertEquals(pct.out.join(""), "40\n");
    } finally {
      await host.shutdown();
    }
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-config - config set and offline scope edits mutate settings under daemon.lock", async () => {
  const s = await setup({ syncObsidianConfig: false, pendingCatchUpFolders: ["Archive/"] });
  try {
    assertEquals(
      await runCliCommand(
        { kind: "config-set", key: "mass-delete-files", value: 7, ...s.base },
        makeIo().io,
      ),
      0,
    );
    assertEquals(
      await runCliCommand(
        { kind: "config-set", key: "mass-delete-percent", value: 60, ...s.base },
        makeIo().io,
      ),
      0,
    );
    assertEquals(
      await runCliCommand(
        { kind: "config-set", key: "unlock-timeout", value: 12, ...s.base },
        makeIo().io,
      ),
      0,
    );
    assertEquals(
      await runCliCommand(
        { kind: "config-exclude", scope: "category", item: "hotkeys", ...s.base },
        makeIo().io,
      ),
      0,
    );
    // syncObsidianConfig is false: category include stays offline without WebSocket.
    assertEquals(
      await runCliCommand(
        { kind: "config-include", scope: "category", item: "hotkeys", ...s.base },
        makeIo().io,
      ),
      0,
    );
    assertEquals(
      await runCliCommand(
        { kind: "config-include", scope: "plugin", item: "dataview", ...s.base },
        makeIo().io,
      ),
      0,
    );

    const saved = await savedSettings(s.stateDir);
    assertEquals(saved.massDeleteMinFiles, 7);
    assertEquals(saved.massDeleteMinPercent, 60);
    assertEquals(saved.unlockTimeoutHours, 12);
    assert(saved.configCategories.includes("hotkeys"));
    assertEquals(saved.pendingCatchUpFolders, ["Archive/"]);
    assertEquals(saved.syncedPlugins, ["dataview"]);

    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const locked = makeIo();
      assertEquals(
        await runCliCommand(
          { kind: "config-set", key: "unlock-timeout", value: 24, ...s.base },
          locked.io,
        ),
        1,
      );
      assert(locked.err.join("").includes("stop geode sync --watch first"));
    } finally {
      await host.shutdown();
    }
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-config - include folder runs live catch-up, restores missing file without deleting, and skips live when already in scope", async () => {
  const s = await setup({ excludedFolders: ["Private/"] });
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    FakeWebSocket.constructed = 0;
    FakeWebSocket.commits = 0;
    s.fx.heads.push(await makeHead(s.keys, "Private/secret.md", 1, "from server\n", s.fx.blobs));

    // Locked without passphrase exits 78 and leaves settings untouched.
    const locked = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "config-include", scope: "folder", item: "Private", ...s.base },
        locked.io,
      ),
      78,
    );
    assertEquals((await savedSettings(s.stateDir)).excludedFolders, ["Private/"]);

    // With passphrase: runs live catch-up, writes Private/secret.md, clears pendingCatchUpFolders.
    const ok = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "config-include",
          scope: "folder",
          item: "Private",
          passphraseFile: s.passFile,
          ...s.base,
        },
        ok.io,
      ),
      0,
    );
    assertEquals(await Deno.readTextFile(`${s.twinDir}/Private/secret.md`), "from server\n");
    assertEquals(FakeWebSocket.commits, 0);
    assertEquals((await savedSettings(s.stateDir)).excludedFolders, []);
    assertEquals((await savedSettings(s.stateDir)).pendingCatchUpFolders, []);

    // Already in scope and not pending: no live session opened.
    const before = FakeWebSocket.constructed;
    assertEquals(
      await runCliCommand(
        { kind: "config-include", scope: "folder", item: "Private", ...s.base },
        makeIo().io,
      ),
      0,
    );
    assertEquals(FakeWebSocket.constructed, before);
  } finally {
    globalThis.WebSocket = realWebSocket;
    await s.cleanup();
  }
});

Deno.test("cli-config - failed catch-up leaves pending entry and exits 1 with sync hint", async () => {
  const s = await setup({ excludedFolders: ["Private/"] });
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    s.fx.failHeads = true;
    const failed = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "config-include",
          scope: "folder",
          item: "Private",
          passphraseFile: s.passFile,
          ...s.base,
        },
        failed.io,
      ),
      1,
    );
    assert(failed.err.join("").includes("geode sync"));
    const saved = await savedSettings(s.stateDir);
    assertEquals(saved.excludedFolders, []);
    assertEquals(saved.pendingCatchUpFolders, ["Private/"]);

    const show = makeIo();
    assertEquals(await runCliCommand({ kind: "config", ...s.base }, show.io), 0);
    assert(show.out.join("").includes("pending_catchup: Private/"));
  } finally {
    globalThis.WebSocket = realWebSocket;
    await s.cleanup();
  }
});

Deno.test("cli-config - include category runs live catch-up when syncObsidianConfig is true and refuses 78 when paused", async () => {
  const s = await setup({
    syncObsidianConfig: true,
    configCategories: ["appearance", "hotkeys", "corePlugins", "other"],
  });
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    s.fx.heads.push(await makeHead(s.keys, ".obsidian/snippets/a.css", 1, "body{}\n", s.fx.blobs));
    assertEquals(
      await runCliCommand(
        {
          kind: "config-include",
          scope: "category",
          item: "snippets",
          passphraseFile: s.passFile,
          ...s.base,
        },
        makeIo().io,
      ),
      0,
    );
    assertEquals(await Deno.readTextFile(`${s.twinDir}/.obsidian/snippets/a.css`), "body{}\n");
    assertEquals((await savedSettings(s.stateDir)).pendingCatchUpFolders, []);

    const cur = await savedSettings(s.stateDir);
    await Deno.writeTextFile(
      `${s.stateDir}/settings.json`,
      JSON.stringify({ ...cur, pauseAt: 12345, excludedFolders: ["Private/"] }),
      { mode: 0o600 },
    );
    assertEquals(
      await runCliCommand(
        {
          kind: "config-include",
          scope: "folder",
          item: "Private",
          passphraseFile: s.passFile,
          ...s.base,
        },
        makeIo().io,
      ),
      78,
    );
    assertEquals((await savedSettings(s.stateDir)).excludedFolders, ["Private/"]);
  } finally {
    globalThis.WebSocket = realWebSocket;
    await s.cleanup();
  }
});
