// #150: offline unit tests for the device commands: list TSV, self-rename and
// admin revoke (stubbed HTTP, no real server).

import { assert, assertEquals } from "@std/assert";
import { deriveKeys, makeVerifier } from "../../../core/crypto.ts";
import { b64encode } from "../../../core/protocol.ts";
import { type CliIo, runCliCommand } from "../../../cli/commands.ts";
import { HeadlessHost } from "../../../cli/host.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";
import { serveOnPortZero } from "../../helpers/port.ts";

const TEST_KDF = { ops: 1, mem: 8192 };
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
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

type DeviceRow = { id: string; name: string; last_seen_at: number; applied_seq: number | null };
type Fixture = { devices: DeviceRow[]; headSeq: number; renameStatus: number; requests: string[] };

function startStubServer(fx: Fixture) {
  return serveOnPortZero((req) => {
    const url = new URL(req.url);
    fx.requests.push(`${req.method} ${url.pathname}`);
    if (url.pathname === "/vaults/vault-1/devices/status" && req.method === "GET") {
      return Response.json({ head_seq: fx.headSeq, devices: fx.devices });
    }
    if (/^\/vaults\/vault-1\/devices\/[^/]+\/name$/.test(url.pathname) && req.method === "PUT") {
      return fx.renameStatus === 200
        ? Response.json({ ok: true })
        : new Response("boom", { status: fx.renameStatus });
    }
    if (/^\/vaults\/vault-1\/devices\/[^/]+$/.test(url.pathname) && req.method === "DELETE") {
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  });
}

/** Temp dirs + a configured state pointing at a fresh stub server. */
async function setup() {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-devices-" }));
  const twinDir = `${root}/twin`;
  const stateDir = `${root}/state`;
  await Deno.mkdir(twinDir);
  const fx: Fixture = { devices: [], headSeq: 0, renameStatus: 200, requests: [] };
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
  return {
    root,
    twinDir,
    stateDir,
    fx,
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

Deno.test("cli-devices - list prints TSV rows with this marker, lag, ISO last_seen and sanitized names", async () => {
  const s = await setup();
  try {
    const now = nowSec();
    s.fx.headSeq = 10;
    s.fx.devices = [
      { id: "dev-1", name: "twin-box", last_seen_at: now, applied_seq: 10 },
      { id: "dev-2", name: "Desk A", last_seen_at: now - 120, applied_seq: 7 },
      { id: "dev-3", name: "Never\tSeen", last_seen_at: 0, applied_seq: null },
    ];
    const res = makeIo();
    assertEquals(await runCliCommand({ kind: "devices", ...s.base }, res.io), 0);
    const rows = res.out.join("").trimEnd().split("\n");
    assertEquals(rows.length, 3);
    assertEquals(rows[0].split("\t"), [
      "dev-1",
      "twin-box",
      new Date(now * 1000).toISOString(),
      "0",
      "*",
    ]);
    const behind = rows[1].split("\t");
    assertEquals(behind[0], "dev-2");
    assert(ISO_RE.test(behind[2]));
    assertEquals(behind[3], "3");
    assertEquals(behind[4], "-");
    assertEquals(rows[2].split("\t"), ["dev-3", "Never Seen", "-", "-", "-"]);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-devices - unconfigured state dir exits 78 for list, rename and revoke", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-devices-" }));
  try {
    const base = { stateDir: `${root}/state`, twinDir: `${root}/twin`, verbose: false };
    for (
      const cmd of [
        { kind: "devices", ...base },
        { kind: "devices-rename", name: "X", ...base },
        { kind: "devices-revoke", deviceId: "dev-1", ...base },
      ] as const
    ) {
      assertEquals(await runCliCommand(cmd, makeIo().io), 78);
    }
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("cli-devices - rename updates settings only after the server accepted it", async () => {
  const s = await setup();
  try {
    s.fx.renameStatus = 500;
    const failed = makeIo();
    assertEquals(
      await runCliCommand({ kind: "devices-rename", name: "Nope", ...s.base }, failed.io),
      1,
    );
    assertEquals((await savedSettings(s.stateDir)).deviceName, "twin-box");

    s.fx.renameStatus = 200;
    const res = makeIo();
    assertEquals(
      await runCliCommand({ kind: "devices-rename", name: "Desk A", ...s.base }, res.io),
      0,
    );
    assertEquals(res.out.join(""), "Renamed this device to Desk A\n");
    assertEquals((await savedSettings(s.stateDir)).deviceName, "Desk A");
    assertEquals(s.fx.requests, [
      "PUT /vaults/vault-1/devices/dev-1/name",
      "PUT /vaults/vault-1/devices/dev-1/name",
    ]);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-devices - rename refuses while daemon.lock is held", async () => {
  const s = await setup();
  try {
    const host = new HeadlessHost(s.twinDir, s.stateDir);
    try {
      const held = makeIo();
      assertEquals(
        await runCliCommand({ kind: "devices-rename", name: "X", ...s.base }, held.io),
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

Deno.test("cli-devices - revoke refuses this device and unknown ids before asking for a token", async () => {
  const s = await setup();
  try {
    s.fx.headSeq = 10;
    s.fx.devices = [
      { id: "dev-1", name: "twin-box", last_seen_at: nowSec(), applied_seq: 10 },
      { id: "dev-2", name: "Desk A", last_seen_at: nowSec(), applied_seq: 10 },
    ];
    const self = makeIo();
    assertEquals(
      await runCliCommand({ kind: "devices-revoke", deviceId: "dev-1", ...s.base }, self.io),
      1,
    );
    assert(self.err.join("").includes("geode leave"));
    const unknown = makeIo();
    assertEquals(
      await runCliCommand({ kind: "devices-revoke", deviceId: "dev-9", ...s.base }, unknown.io),
      1,
    );
    assert(unknown.err.join("").includes("dev-9"));
    assertEquals(s.fx.requests.filter((r) => r.startsWith("DELETE")).length, 0);
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-devices - revoke without an admin token exits 78; with one it revokes", async () => {
  const s = await setup();
  try {
    s.fx.headSeq = 10;
    s.fx.devices = [{ id: "dev-2", name: "Desk A", last_seen_at: nowSec(), applied_seq: 10 }];
    const denied = makeIo();
    assertEquals(
      await runCliCommand({ kind: "devices-revoke", deviceId: "dev-2", ...s.base }, denied.io),
      78,
    );
    assert(denied.err.join("").includes("admin token"));
    assertEquals(s.fx.requests.filter((r) => r.startsWith("DELETE")).length, 0);

    const tokenFile = `${s.root}/admin.txt`;
    await Deno.writeTextFile(tokenFile, "admin-tok\n");
    const ok = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "devices-revoke", deviceId: "dev-2", adminTokenFile: tokenFile, ...s.base },
        ok.io,
      ),
      0,
    );
    assertEquals(ok.out.join(""), "Revoked device dev-2\n");
    assertEquals(s.fx.requests.at(-1), "DELETE /vaults/vault-1/devices/dev-2");
  } finally {
    await s.cleanup();
  }
});
