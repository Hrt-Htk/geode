// #152: offline unit tests for the vault setup commands: create, list,
// self-rename, server address and lock (stubbed HTTP, no real server).

import { assert, assertEquals } from "@std/assert";
import { deriveKeys, makeVerifier } from "../../../core/crypto.ts";
import { b64encode } from "../../../core/protocol.ts";
import { type CliIo, runCliCommand } from "../../../cli/commands.ts";
import { HeadlessHost, readOptionalTextSync } from "../../../cli/host.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";
import { ENCRYPTION_PARAMS } from "../../../plugin/ui/setup-wizard-logic.ts";
import { serveOnPortZero } from "../../helpers/port.ts";

const TEST_KDF = { ops: 1, mem: 8192 };
const nowSec = () => Math.floor(Date.now() / 1000);

function makeIo(
  promptValues: (string | null)[] = [],
  env: Record<string, string | undefined> = {},
): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  let promptIndex = 0;
  return {
    out,
    err,
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      stdoutBytes: (b: Uint8Array) => out.push(Buffer.from(b).toString("base64")),
      promptSecret: () => promptValues[promptIndex++] ?? null,
      env: { get: (key: string) => env[key] },
    },
  };
}

type VaultRow = {
  id: string;
  name: string;
  device_count: number;
  created_at: number;
  last_seen_at: number;
};
type Fixture = {
  vaultRows: VaultRow[];
  renameStatus: number;
  probeStatus: number;
  requests: string[];
  verifierBody: Record<string, unknown> | null;
};

function startStubServer(fx: Fixture) {
  return serveOnPortZero(async (req) => {
    const url = new URL(req.url);
    fx.requests.push(`${req.method} ${url.pathname}`);
    if (url.pathname === "/vaults" && req.method === "POST") {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      return Response.json({ vault_id: "vault-new", salt: b64encode(salt) }, { status: 201 });
    }
    if (url.pathname === "/vaults/vault-new/devices" && req.method === "POST") {
      return Response.json({
        device_id: "dev-new",
        token: "tok-new",
        salt: "",
        verifier: null,
        argon2_ops: null,
        argon2_mem: null,
      });
    }
    if (url.pathname === "/vaults/vault-new/verifier" && req.method === "PUT") {
      fx.verifierBody = await req.json() as Record<string, unknown>;
      return Response.json({ ok: true });
    }
    if (url.pathname === "/vaults" && req.method === "GET") {
      return Response.json(fx.vaultRows);
    }
    if (url.pathname === "/vaults/vault-1/name" && req.method === "PUT") {
      return fx.renameStatus === 200
        ? Response.json({ ok: true })
        : new Response("boom", { status: fx.renameStatus });
    }
    if (url.pathname === "/vaults/vault-1/trash" && req.method === "GET") {
      return fx.probeStatus === 200
        ? Response.json([])
        : new Response("nope", { status: fx.probeStatus });
    }
    return new Response("not found", { status: 404 });
  });
}

/** Temp dirs + a stub server; configured state when `configured` (default). */
async function setup(configured = true) {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-vault-" }));
  const twinDir = `${root}/twin`;
  const stateDir = `${root}/state`;
  await Deno.mkdir(twinDir);
  const fx: Fixture = {
    vaultRows: [],
    renameStatus: 200,
    probeStatus: 200,
    requests: [],
    verifierBody: null,
  };
  const server = startStubServer(fx);
  const serverUrl = `http://127.0.0.1:${server.port}`;
  if (configured) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const keys = await deriveKeys("test-passphrase", salt, {
      opsLimit: TEST_KDF.ops,
      memLimit: TEST_KDF.mem,
    });
    const settings: PluginSettings = {
      ...DEFAULT_SETTINGS,
      serverUrl,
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
  }
  const tokenFile = `${root}/token.txt`;
  await Deno.writeTextFile(tokenFile, "admin-tok\n");
  return {
    root,
    twinDir,
    stateDir,
    serverUrl,
    fx,
    tokenFile,
    server,
    base: { stateDir, twinDir, verbose: false },
    cleanup: async () => {
      await server.shutdown();
      Deno.removeSync(root, { recursive: true });
    },
  };
}

const savedSettings = async (stateDir: string) =>
  JSON.parse(await Deno.readTextFile(`${stateDir}/settings.json`)) as PluginSettings;

Deno.test("cli-vault - create stores the vault, the strength params and the key cache", async () => {
  const s = await setup(false);
  try {
    const passFile = `${s.root}/pass.txt`;
    await Deno.writeTextFile(passFile, "test-passphrase\n");
    const res = makeIo();
    assertEquals(
      await runCliCommand({
        kind: "create",
        serverUrl: s.serverUrl,
        vaultName: "Fresh Vault",
        strength: "lower",
        adminTokenFile: s.tokenFile,
        passphraseFile: passFile,
        ...s.base,
      }, res.io),
      0,
    );
    assert(res.out.join("").includes("Created vault vault-new"));
    const settings = await savedSettings(s.stateDir);
    assertEquals(settings.vaultId, "vault-new");
    assertEquals(settings.vaultName, "Fresh Vault");
    assertEquals(settings.argon2Params, ENCRYPTION_PARAMS.lower);
    assertEquals(settings.unlockTimeoutHours, 876_000);
    assertEquals(settings.deviceToken, "tok-new");
    // Rule 7: the chosen params travel with the verifier write.
    assertEquals(s.fx.verifierBody?.argon2_ops, ENCRYPTION_PARAMS.lower.ops);
    assertEquals(s.fx.verifierBody?.argon2_mem, ENCRYPTION_PARAMS.lower.mem);
    assert(typeof s.fx.verifierBody?.verifier === "string");
    assert((await Deno.readTextFile(`${s.stateDir}/key-cache.json`)).length > 0);
    assertEquals(s.fx.requests.filter((r) => r === "POST /vaults").length, 1);
    assertEquals(s.fx.requests.includes("POST /vaults/vault-new/devices"), true);
    assertEquals(s.fx.requests.includes("PUT /vaults/vault-new/verifier"), true);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-vault - create defaults to the standard strength params", async () => {
  const s = await setup(false);
  try {
    const passFile = `${s.root}/pass.txt`;
    await Deno.writeTextFile(passFile, "test-passphrase\n");
    assertEquals(
      await runCliCommand({
        kind: "create",
        serverUrl: s.serverUrl,
        vaultName: "Fresh Vault",
        strength: "standard",
        adminTokenFile: s.tokenFile,
        passphraseFile: passFile,
        ...s.base,
      }, makeIo().io),
      0,
    );
    assertEquals((await savedSettings(s.stateDir)).argon2Params, ENCRYPTION_PARAMS.standard);
    assertEquals(s.fx.verifierBody?.argon2_mem, ENCRYPTION_PARAMS.standard.mem);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-vault - create refuses an already configured state dir", async () => {
  const s = await setup();
  try {
    const passFile = `${s.root}/pass.txt`;
    await Deno.writeTextFile(passFile, "test-passphrase\n");
    const res = makeIo();
    assertEquals(
      await runCliCommand({
        kind: "create",
        serverUrl: s.serverUrl,
        vaultName: "Other Vault",
        strength: "standard",
        adminTokenFile: s.tokenFile,
        passphraseFile: passFile,
        ...s.base,
      }, res.io),
      1,
    );
    assert(res.err.join("").includes("already configured"));
    assertEquals(s.fx.requests.filter((r) => r === "POST /vaults").length, 0);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-vault - create without an admin token exits 78 and makes no vault", async () => {
  const s = await setup(false);
  try {
    const passFile = `${s.root}/pass.txt`;
    await Deno.writeTextFile(passFile, "test-passphrase\n");
    const res = makeIo();
    assertEquals(
      await runCliCommand({
        kind: "create",
        serverUrl: s.serverUrl,
        vaultName: "Fresh Vault",
        strength: "standard",
        passphraseFile: passFile,
        ...s.base,
      }, res.io),
      78,
    );
    assert(res.err.join("").includes("admin token"));
    assertEquals(s.fx.requests.filter((r) => r === "POST /vaults").length, 0);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-vault - create rejects a missing, short or mismatched passphrase", async () => {
  const s = await setup(false);
  try {
    // Non-TTY with no passphrase file: 78, no vault.
    const noTerminal = makeIo();
    assertEquals(
      await runCliCommand({
        kind: "create",
        serverUrl: s.serverUrl,
        vaultName: "Fresh Vault",
        strength: "standard",
        adminTokenFile: s.tokenFile,
        ...s.base,
      }, noTerminal.io),
      78,
    );
    assert(noTerminal.err.join("").includes("passphrase"));
    assertEquals(s.fx.requests.filter((r) => r === "POST /vaults").length, 0);

    // Too short: 64.
    const passFile = `${s.root}/pass.txt`;
    await Deno.writeTextFile(passFile, "short\n");
    const short = makeIo();
    assertEquals(
      await runCliCommand({
        kind: "create",
        serverUrl: s.serverUrl,
        vaultName: "Fresh Vault",
        strength: "standard",
        adminTokenFile: s.tokenFile,
        passphraseFile: passFile,
        ...s.base,
      }, short.io),
      64,
    );
    assert(short.err.join("").includes("too short"));
    assertEquals(s.fx.requests.filter((r) => r === "POST /vaults").length, 0);

    // TTY double prompt, mismatched: 64.
    const mismatch = makeIo(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
    assertEquals(
      await runCliCommand({
        kind: "create",
        serverUrl: s.serverUrl,
        vaultName: "Fresh Vault",
        strength: "standard",
        adminTokenFile: s.tokenFile,
        ...s.base,
      }, mismatch.io),
      64,
    );
    assert(mismatch.err.join("").includes("match"));
    assertEquals(s.fx.requests.filter((r) => r === "POST /vaults").length, 0);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-vault - vaults prints TSV rows with ISO created and last_seen", async () => {
  const s = await setup();
  try {
    const created1 = Date.parse("2026-01-02T03:04:05.678Z");
    const created2 = Date.parse("2026-02-03T04:05:06.000Z");
    const seen = nowSec() - 60;
    s.fx.vaultRows = [
      { id: "v1", name: "One", device_count: 2, created_at: created1, last_seen_at: seen },
      { id: "v2", name: "Never\tSeen", device_count: 0, created_at: created2, last_seen_at: 0 },
    ];
    const res = makeIo();
    assertEquals(
      await runCliCommand({ kind: "vaults", adminTokenFile: s.tokenFile, ...s.base }, res.io),
      0,
    );
    const rows = res.out.join("").trimEnd().split("\n");
    assertEquals(rows.length, 2);
    assertEquals(rows[0].split("\t"), [
      "v1",
      "One",
      "2",
      new Date(created1).toISOString(),
      new Date(seen * 1000).toISOString(),
    ]);
    assertEquals(rows[1].split("\t"), [
      "v2",
      "Never Seen",
      "0",
      new Date(created2).toISOString(),
      "-",
    ]);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-vault - vaults is lock-free, works unconfigured with --server, needs a token", async () => {
  const s = await setup();
  try {
    // Empty list: empty stdout.
    const empty = makeIo();
    assertEquals(
      await runCliCommand({ kind: "vaults", adminTokenFile: s.tokenFile, ...s.base }, empty.io),
      0,
    );
    assertEquals(empty.out.join(""), "");

    // Lock-free: works while daemon.lock is held by a watch.
    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const held = makeIo();
      assertEquals(
        await runCliCommand({ kind: "vaults", adminTokenFile: s.tokenFile, ...s.base }, held.io),
        0,
      );
    } finally {
      await host.shutdown();
    }

    // No admin token: 78.
    const noToken = makeIo();
    assertEquals(await runCliCommand({ kind: "vaults", ...s.base }, noToken.io), 78);
    assert(noToken.err.join("").includes("admin token"));

    // Unconfigured without --server: 78; with --server: 0.
    const freshRoot = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-vault-fresh-" }));
    try {
      const fresh = {
        stateDir: `${freshRoot}/state`,
        twinDir: `${freshRoot}/twin`,
        verbose: false,
      };
      assertEquals(await runCliCommand({ kind: "vaults", ...fresh }, makeIo().io), 78);
      const withServer = makeIo();
      assertEquals(
        await runCliCommand(
          { kind: "vaults", serverUrl: s.serverUrl, adminTokenFile: s.tokenFile, ...fresh },
          withServer.io,
        ),
        0,
      );
    } finally {
      Deno.removeSync(freshRoot, { recursive: true });
    }
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-vault - vault rename updates settings only after the server accepted it", async () => {
  const s = await setup();
  try {
    s.fx.renameStatus = 500;
    const failed = makeIo();
    assertEquals(
      await runCliCommand({ kind: "vault-rename", name: "Nope", ...s.base }, failed.io),
      1,
    );
    assertEquals((await savedSettings(s.stateDir)).vaultName, "Test Vault");

    s.fx.renameStatus = 200;
    const ok = makeIo();
    assertEquals(
      await runCliCommand({ kind: "vault-rename", name: "Renamed Vault", ...s.base }, ok.io),
      0,
    );
    assertEquals(ok.out.join(""), "Renamed vault to Renamed Vault\n");
    assertEquals((await savedSettings(s.stateDir)).vaultName, "Renamed Vault");
    assertEquals(s.fx.requests.filter((r) => r === "PUT /vaults/vault-1/name").length, 2);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-vault - vault rename refuses while daemon.lock is held and when unconfigured", async () => {
  const s = await setup();
  try {
    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const held = makeIo();
      assertEquals(
        await runCliCommand({ kind: "vault-rename", name: "X", ...s.base }, held.io),
        1,
      );
      assert(held.err.join("").includes("stop geode sync --watch first"));
    } finally {
      await host.shutdown();
    }
    const freshRoot = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-vault-fresh-" }));
    try {
      assertEquals(
        await runCliCommand({
          kind: "vault-rename",
          name: "X",
          stateDir: `${freshRoot}/state`,
          twinDir: `${freshRoot}/twin`,
          verbose: false,
        }, makeIo().io),
        78,
      );
    } finally {
      Deno.removeSync(freshRoot, { recursive: true });
    }
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-vault - server commits the probed address and keeps the old one on failure", async () => {
  const s = await setup();
  try {
    // A reachable probe commits httpBase(url): the trailing slash goes.
    s.fx.probeStatus = 200;
    const ok = makeIo();
    assertEquals(
      await runCliCommand({ kind: "server", url: `${s.serverUrl}/`, ...s.base }, ok.io),
      0,
    );
    assertEquals((await savedSettings(s.stateDir)).serverUrl, s.serverUrl);
    assert(ok.out.join("").includes(s.serverUrl));

    // A failed probe keeps the old address.
    s.fx.probeStatus = 403;
    const denied = makeIo();
    assertEquals(
      await runCliCommand({ kind: "server", url: s.serverUrl, ...s.base }, denied.io),
      1,
    );
    assert(denied.err.join("").includes("different vault"));
    assertEquals((await savedSettings(s.stateDir)).serverUrl, s.serverUrl);

    // Unreachable: 1, old address kept.
    const down = makeIo();
    assertEquals(
      await runCliCommand({ kind: "server", url: "http://127.0.0.1:1", ...s.base }, down.io),
      1,
    );
    assert(down.err.join("").includes("Couldn't reach"));
    assertEquals((await savedSettings(s.stateDir)).serverUrl, s.serverUrl);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-vault - server and lock exit 78 when unconfigured", async () => {
  const freshRoot = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-vault-fresh-" }));
  try {
    const fresh = {
      stateDir: `${freshRoot}/state`,
      twinDir: `${freshRoot}/twin`,
      verbose: false,
    };
    assertEquals(
      await runCliCommand({ kind: "server", url: "https://x.example", ...fresh }, makeIo().io),
      78,
    );
    assertEquals(await runCliCommand({ kind: "lock", ...fresh }, makeIo().io), 78);
  } finally {
    Deno.removeSync(freshRoot, { recursive: true });
  }
});

Deno.test("cli-vault - lock clears the key cache, warns, and is idempotent", async () => {
  const s = await setup();
  try {
    // Configured but never unlocked: already locked.
    const fresh = makeIo();
    assertEquals(await runCliCommand({ kind: "lock", ...s.base }, fresh.io), 0);
    assertEquals(fresh.out.join(""), "Already locked\n");

    await Deno.writeTextFile(`${s.stateDir}/key-cache.json`, "{}", { mode: 0o600 });
    const locked = makeIo();
    assertEquals(await runCliCommand({ kind: "lock", ...s.base }, locked.io), 0);
    assert(locked.out.join("").includes("Vault locked"));
    assert(locked.out.join("").includes("geode unlock"));
    assertEquals(readOptionalTextSync(`${s.stateDir}/key-cache.json`), null);

    const again = makeIo();
    assertEquals(await runCliCommand({ kind: "lock", ...s.base }, again.io), 0);
    assertEquals(again.out.join(""), "Already locked\n");
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-vault - lock refuses while daemon.lock is held", async () => {
  const s = await setup();
  try {
    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const held = makeIo();
      assertEquals(await runCliCommand({ kind: "lock", ...s.base }, held.io), 1);
      assert(held.err.join("").includes("stop geode sync --watch first"));
    } finally {
      await host.shutdown();
    }
  } finally {
    await s.cleanup();
  }
});
