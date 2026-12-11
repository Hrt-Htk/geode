// #148: offline unit tests for the lock-free trash commands: list, restore,
// purge and retention (stubbed HTTP, no real server).

import { assert, assertEquals } from "@std/assert";
import { type CliIo, runCliCommand } from "../../../cli/commands.ts";
import { HeadlessHost } from "../../../cli/host.ts";
import {
  deriveKeys,
  encryptMetadata,
  encryptPath,
  makeVerifier,
  type VaultKeys,
} from "../../../core/crypto.ts";
import { hashPathHex } from "../../../core/hash.ts";
import { b64encode, type FileMeta } from "../../../core/protocol.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";
import { serveOnPortZero } from "../../helpers/port.ts";

const TEST_KDF = { ops: 1, mem: 8192 };
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY = 86400;
const nowSec = () => Math.floor(Date.now() / 1000);

function makeIo(
  promptValue: string | null = null,
  env: Record<string, string | undefined> = {},
): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      stdoutBytes: (b: Uint8Array) => out.push(Buffer.from(b).toString("base64")),
      promptSecret: () => promptValue,
      env: { get: (key: string) => env[key] },
    },
  };
}

type TrashRow = {
  path_hash: string;
  trashed_at: number;
  deleted_by_device: string;
  path_ciphertext?: string;
  enc_metadata?: string;
  version?: number;
};

type Fixture = { trash: TrashRow[]; retentionDays: number; posts: string[] };

function startStubServer(fx: Fixture) {
  return serveOnPortZero((req) => {
    const url = new URL(req.url);
    if (req.method === "POST") fx.posts.push(`${url.pathname}`);
    if (url.pathname === "/vaults/vault-1/trash" && req.method === "GET") {
      return Response.json({ trash: fx.trash, retention_days: fx.retentionDays });
    }
    if (/^\/vaults\/vault-1\/trash\/[^/]+\/(restore|purge)$/.test(url.pathname)) {
      return Response.json({ purged: true, versions: 1 });
    }
    if (url.pathname === "/vaults/vault-1/trash/restore-all") {
      return Response.json({ restored: 2, skipped: 1 });
    }
    if (url.pathname === "/vaults/vault-1/trash/purge-expired") {
      return Response.json({ purged: 1 });
    }
    if (url.pathname === "/vaults/vault-1/trash/purge-all") {
      return Response.json({ purged: 2 });
    }
    if (/^\/vaults\/vault-1\/versions\//.test(url.pathname)) {
      return new Response("walk failed", { status: 500 });
    }
    return new Response("not found", { status: 404 });
  });
}

/** Temp dirs + a configured state pointing at a fresh stub server. */
async function setup(overrides: Partial<PluginSettings> = {}) {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-trash-" }));
  const twinDir = `${root}/twin`;
  const stateDir = `${root}/state`;
  await Deno.mkdir(twinDir);
  const fx: Fixture = { trash: [], retentionDays: 30, posts: [] };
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
    base: { stateDir, twinDir, verbose: false },
    cleanup: async () => {
      await server.shutdown();
      Deno.removeSync(root, { recursive: true });
    },
  };
}

/** One stub trash row with its encrypted path and metadata, like the server sends. */
async function trashRow(
  keys: VaultKeys,
  path: string,
  trashedAt: number,
  device = "dev-1",
  withMeta = true,
): Promise<TrashRow> {
  const pathHash = hashPathHex(keys.mac_key, path);
  const meta: FileMeta = {
    path,
    mtime: 1,
    size: 42,
    mime: "text/markdown",
    plaintext_hash: "a".repeat(64),
  };
  return {
    path_hash: pathHash,
    trashed_at: trashedAt,
    deleted_by_device: device,
    path_ciphertext: b64encode(await encryptPath(path, keys, pathHash)),
    ...(withMeta ? { enc_metadata: b64encode(await encryptMetadata(meta, keys, pathHash)) } : {}),
  };
}

Deno.test("cli-trash - trash prints TSV newest first with retention, bytes and device labels", async () => {
  const s = await setup();
  try {
    s.fx.trash = [
      await trashRow(s.keys, "notes/a.md", nowSec() - 60),
      await trashRow(s.keys, "notes/b.md", nowSec() - 40 * DAY, "dev-2"),
      { ...await trashRow(s.keys, "notes/c.md", nowSec() - 60), path_ciphertext: undefined },
      { ...await trashRow(s.keys, "notes/d.md", nowSec() - 60), enc_metadata: undefined },
    ];
    const res = makeIo();
    const code = await runCliCommand(
      { kind: "trash", passphraseFile: s.passFile, ...s.base },
      res.io,
    );
    assertEquals(code, 0);
    const rows = res.out.join("").trimEnd().split("\n").map((line) => line.split("\t"));
    assertEquals(rows.length, 4);
    for (const row of rows) assertEquals(row.length, 5);
    assertEquals(rows[0][0], "notes/a.md");
    assert(ISO_RE.test(rows[0][1]));
    assertEquals(rows[0][2], "twin-box");
    assertEquals(rows[0][3], "42");
    assertEquals(rows[0][4], "purges in 30 days");
    assertEquals(rows[1][2], "Another device");
    assertEquals(rows[1][4], "expired");
    assertEquals(rows[2][0], hashPathHex(s.keys.mac_key, "notes/c.md"));
    assertEquals(rows[3][3], "-");
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-trash - empty trash prints nothing and exits 0", async () => {
  const s = await setup();
  try {
    const res = makeIo();
    assertEquals(
      await runCliCommand({ kind: "trash", passphraseFile: s.passFile, ...s.base }, res.io),
      0,
    );
    assertEquals(res.out.join(""), "");
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-trash - unconfigured exits 78 and locked exits 78", async () => {
  const s = await setup();
  try {
    const unconfigured = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-trash-" }));
    await Deno.mkdir(`${unconfigured}/twin`);
    assertEquals(
      await runCliCommand(
        {
          kind: "trash",
          stateDir: `${unconfigured}/state`,
          twinDir: `${unconfigured}/twin`,
          verbose: false,
        },
        makeIo().io,
      ),
      78,
    );
    Deno.removeSync(unconfigured, { recursive: true });
    assertEquals(await runCliCommand({ kind: "trash", ...s.base }, makeIo().io), 78);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-trash - restore resolves every path before mutating: one unknown restores nothing", async () => {
  const s = await setup();
  try {
    s.fx.trash = [
      await trashRow(s.keys, "notes/a.md", nowSec() - 60),
      await trashRow(s.keys, "notes/b.md", nowSec() - 60),
    ];
    const typo = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "trash-restore",
          paths: ["notes/a.md", "notes/ghost.md"],
          all: false,
          passphraseFile: s.passFile,
          ...s.base,
        },
        typo.io,
      ),
      1,
    );
    assert(typo.err.join("").includes("notes/ghost.md"));
    assertEquals(s.fx.posts.length, 0);
    const ok = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "trash-restore",
          paths: ["notes/a.md"],
          all: false,
          passphraseFile: s.passFile,
          ...s.base,
        },
        ok.io,
      ),
      0,
    );
    assertEquals(ok.out.join(""), "Restored 1 file(s)\n");
    assertEquals(s.fx.posts, [
      "/vaults/vault-1/trash/" + hashPathHex(s.keys.mac_key, "notes/a.md") + "/restore",
    ]);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-trash - restore --all is keyless and reports skipped", async () => {
  const s = await setup();
  try {
    const res = makeIo();
    assertEquals(
      await runCliCommand({ kind: "trash-restore", paths: [], all: true, ...s.base }, res.io),
      0,
    );
    assertEquals(res.out.join(""), "Restored 2 file(s), skipped 1\n");
    assertEquals(s.fx.posts, ["/vaults/vault-1/trash/restore-all"]);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-trash - purge inside the floor without a token exits 78 purging nothing; with one it purges", async () => {
  const s = await setup();
  try {
    s.fx.trash = [await trashRow(s.keys, "notes/a.md", nowSec() - 60)];
    const denied = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "trash-purge",
          paths: ["notes/a.md"],
          all: false,
          expired: false,
          passphraseFile: s.passFile,
          ...s.base,
        },
        denied.io,
      ),
      78,
    );
    assert(denied.err.join("").includes("admin token"));
    assertEquals(s.fx.posts.filter((p) => p.includes("/purge")).length, 0);
    const tokenFile = `${s.root}/admin.txt`;
    await Deno.writeTextFile(tokenFile, "admin-tok\n");
    const ok = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "trash-purge",
          paths: ["notes/a.md"],
          all: false,
          expired: false,
          adminTokenFile: tokenFile,
          passphraseFile: s.passFile,
          ...s.base,
        },
        ok.io,
      ),
      0,
    );
    assertEquals(ok.out.join(""), "Purged 1 file(s)\n");
    assertEquals(s.fx.posts.filter((p) => p.includes("/purge")).length, 1);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-trash - purge of a failed history walk exits 1 and purges nothing", async () => {
  const s = await setup();
  try {
    const row = await trashRow(s.keys, "notes/a.md", nowSec() - 60 * DAY);
    s.fx.trash = [{ ...row, version: 2 }];
    const res = makeIo();
    assertEquals(
      await runCliCommand(
        {
          kind: "trash-purge",
          paths: ["notes/a.md"],
          all: false,
          expired: false,
          passphraseFile: s.passFile,
          ...s.base,
        },
        res.io,
      ),
      1,
    );
    assert(res.err.join("").includes("history"));
    assertEquals(s.fx.posts.filter((p) => p.includes("/purge")).length, 0);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-trash - purge --expired is keyless; purge --all needs the admin token", async () => {
  const s = await setup();
  try {
    const expired = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "trash-purge", paths: [], all: false, expired: true, ...s.base },
        expired.io,
      ),
      0,
    );
    assertEquals(expired.out.join(""), "Purged 1 expired file(s)\n");

    const denied = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "trash-purge", paths: [], all: true, expired: false, ...s.base },
        denied.io,
      ),
      78,
    );
    const withEnv = makeIo(null, { GEODE_ADMIN_TOKEN: "admin-tok" });
    assertEquals(
      await runCliCommand(
        { kind: "trash-purge", paths: [], all: true, expired: false, ...s.base },
        withEnv.io,
      ),
      0,
    );
    assertEquals(withEnv.out.join(""), "Purged 2 file(s)\n");
    assertEquals(s.fx.posts.at(-1), "/vaults/vault-1/trash/purge-all");
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-trash - retention prints client, floor and effective; unavailable when offline", async () => {
  const s = await setup();
  try {
    const online = makeIo();
    assertEquals(await runCliCommand({ kind: "trash-retention", ...s.base }, online.io), 0);
    assertEquals(
      online.out.join(""),
      "retention_days: 30\nserver_floor_days: 30\neffective_days: 30\n",
    );
    await s.server.shutdown();
    const offline = makeIo();
    assertEquals(await runCliCommand({ kind: "trash-retention", ...s.base }, offline.io), 0);
    assertEquals(
      offline.out.join(""),
      "retention_days: 30\nserver_floor_days: unavailable\neffective_days: unavailable\n",
    );
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-trash - retention <days> saves settings and refuses while daemon.lock is held", async () => {
  const s = await setup();
  try {
    const res = makeIo();
    assertEquals(await runCliCommand({ kind: "trash-retention", days: 45, ...s.base }, res.io), 0);
    assertEquals(res.out.join(""), "Trash retention set to 45 day(s)\n");
    const saved = JSON.parse(
      await Deno.readTextFile(`${s.stateDir}/settings.json`),
    ) as PluginSettings;
    assertEquals(saved.trashRetentionDays, 45);

    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const held = makeIo();
      assertEquals(
        await runCliCommand({ kind: "trash-retention", days: 10, ...s.base }, held.io),
        1,
      );
      assert(held.err.join("").includes("stop geode sync --watch first"));
    } finally {
      await host.shutdown();
    }
  } finally {
    await s.cleanup();
  }
});
