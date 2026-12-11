// #154: offline unit tests for the server update commands: `geode update` (read) and
// `geode update run` (trigger + wait), stubbed HTTP, no real server.

import { assert, assertEquals } from "@std/assert";
import { deriveKeys, makeVerifier } from "../../../core/crypto.ts";
import { b64encode } from "../../../core/protocol.ts";
import { compareSemVer } from "../../../core/version.ts";
import { type CliIo, runCliCommand } from "../../../cli/commands.ts";
import { parseCliArgs } from "../../../cli/main.ts";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../../plugin/plumbing/settings-types.ts";
import { SERVER_UPDATE_COMMAND } from "../../../plugin/ui/server-update-logic.ts";
import { serveOnPortZero } from "../../helpers/port.ts";
import pkg from "../../../package.json" with { type: "json" };

const TEST_KDF = { ops: 1, mem: 8192 };
/** A server version the plugin is ahead of: the read path reports an update available. */
const OLD_SERVER = "0.0.1";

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

type Fixture = {
  version: string;
  installed: boolean;
  /** The job's result word, dated at the POST's own epoch; null means none written. */
  resultWord: string | null;
  postStatus: number;
  postEpoch: number;
  posts: number;
};

function startStub(fx: Fixture) {
  return serveOnPortZero((req) => {
    const url = new URL(req.url);
    if (url.pathname === "/update" && req.method === "POST") {
      fx.posts++;
      if (fx.postStatus !== 200) return new Response("denied", { status: fx.postStatus });
      if (req.headers.get("authorization") !== "Bearer admin-tok") {
        return new Response("denied", { status: 401 });
      }
      fx.postEpoch = Math.floor(Date.now() / 1000);
      return Response.json({ epoch: fx.postEpoch });
    }
    if (url.pathname === "/update/status") {
      const result = fx.resultWord === null ? null : { word: fx.resultWord, epoch: fx.postEpoch };
      return Response.json({ installed: fx.installed, result });
    }
    if (url.pathname === "/version") return Response.json({ version: fx.version });
    return new Response("not found", { status: 404 });
  });
}

/** Temp dirs + a configured state pointing at a fresh stub server. */
async function setup(fx: Fixture) {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-update-" }));
  const twinDir = `${root}/twin`;
  const stateDir = `${root}/state`;
  await Deno.mkdir(twinDir);
  const server = startStub(fx);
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
    stateDir,
    twinDir,
    server,
    base: { stateDir, twinDir, verbose: false },
    cleanup: async () => {
      await server.shutdown();
      Deno.removeSync(root, { recursive: true });
    },
  };
}

const fixture = (): Fixture => ({
  version: OLD_SERVER,
  installed: true,
  resultWord: null,
  postStatus: 200,
  postEpoch: 0,
  posts: 0,
});

const tokenFile = (root: string) => {
  const file = `${root}/admin.txt`;
  Deno.writeTextFileSync(file, "admin-tok\n", { mode: 0o600 });
  return file;
};

Deno.test("cli-update - parses update and update run, rejects argv secrets and stray flags", () => {
  const env = { get: () => undefined };
  const update = parseCliArgs(["update", "--state-dir", "/s", "--twin", "/t"], env);
  assertEquals(update, {
    ok: true,
    help: false,
    command: { kind: "update", stateDir: "/s", twinDir: "/t", verbose: false },
  });
  const run = parseCliArgs(
    ["update", "run", "--admin-token-file", "/tok", "--state-dir", "/s", "--twin", "/t"],
    env,
  );
  assertEquals(run, {
    ok: true,
    help: false,
    command: {
      kind: "update-run",
      stateDir: "/s",
      twinDir: "/t",
      verbose: false,
      adminTokenFile: "/tok",
    },
  });
  const argvToken = parseCliArgs(["update", "run", "--admin-token", "x"], env);
  assertEquals(argvToken.ok, false);
  if (!argvToken.ok) {
    assertEquals(argvToken.exitCode, 64);
    assert(argvToken.message.includes("--admin-token is not allowed on argv"));
  }
  const strayFlag = parseCliArgs(["update", "run", "--passphrase-file", "/p"], env);
  assertEquals(strayFlag.ok, false);
  if (!strayFlag.ok) {
    assertEquals(strayFlag.exitCode, 64);
    assert(strayFlag.message.includes("unknown flag for update-run"));
  }
  const strayPos = parseCliArgs(["update", "now"], env);
  assertEquals(strayPos.ok, false);
  if (!strayPos.ok) assertEquals(strayPos.message, "unexpected argument: now");
});

Deno.test("cli-update - unconfigured state dir exits 78 for both commands", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-update-" }));
  try {
    const base = { stateDir: `${root}/state`, twinDir: `${root}/twin`, verbose: false };
    for (
      const cmd of [
        { kind: "update", ...base },
        { kind: "update-run", ...base },
      ] as const
    ) {
      assertEquals(await runCliCommand(cmd, makeIo().io), 78);
    }
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("cli-update - the read prints server, plugin, update_available and job_installed", async () => {
  const fx = fixture();
  const s = await setup(fx);
  try {
    fx.installed = true;
    const res = makeIo();
    assertEquals(await runCliCommand({ kind: "update", ...s.base }, res.io), 0);
    const lines = Object.fromEntries(
      res.out.join("").trimEnd().split("\n").map((l) => l.split(": ")),
    );
    assertEquals(lines.server, OLD_SERVER);
    assertEquals(lines.plugin, pkg.version);
    assertEquals(lines.update_available, compareSemVer(OLD_SERVER, pkg.version) < 0 ? "yes" : "no");
    assertEquals(lines.job_installed, "yes");

    fx.version = pkg.version;
    fx.installed = false;
    const res2 = makeIo();
    assertEquals(await runCliCommand({ kind: "update", ...s.base }, res2.io), 0);
    assert(res2.out.join("").includes("update_available: no"));
    assert(res2.out.join("").includes("job_installed: no"));
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-update - update run without an admin token exits 78 and prints the command", async () => {
  const s = await setup(fixture());
  try {
    const res = makeIo(null, {});
    assertEquals(await runCliCommand({ kind: "update-run", ...s.base }, res.io), 78);
    assert(res.err.join("").includes("admin token"));
    assert(res.err.join("").includes(SERVER_UPDATE_COMMAND));
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-update - update run with no job installed exits 78 and prints the command", async () => {
  const fx = fixture();
  fx.installed = false;
  const s = await setup(fx);
  try {
    const res = makeIo(null, { GEODE_ADMIN_TOKEN: "admin-tok" });
    assertEquals(
      await runCliCommand(
        { kind: "update-run", adminTokenFile: tokenFile(s.root), ...s.base },
        res.io,
      ),
      78,
    );
    assert(res.err.join("").includes("not installed"));
    assert(res.err.join("").includes(SERVER_UPDATE_COMMAND));
    assertEquals(fx.posts, 0, "no request without a job");
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-update - update run exits 0 on updated and prints the outcome line", async () => {
  const fx = fixture();
  fx.resultWord = "updated";
  fx.version = "9.9.9";
  const s = await setup(fx);
  try {
    const res = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "update-run", adminTokenFile: tokenFile(s.root), ...s.base },
        res.io,
      ),
      0,
    );
    assert(res.out.join("").includes("Server updated to 9.9.9."));
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-update - update run exits 1 with the command on a failure word", async () => {
  const fx = fixture();
  fx.resultWord = "pull-failed";
  const s = await setup(fx);
  try {
    const res = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "update-run", adminTokenFile: tokenFile(s.root), ...s.base },
        res.io,
      ),
      1,
    );
    assert(res.err.join("").includes(`The update failed. The server is back on ${OLD_SERVER}.`));
    assert(res.err.join("").includes(SERVER_UPDATE_COMMAND));
  } finally {
    await s.cleanup();
  }
});

Deno.test("cli-update - update run exits 1 on rate-limited and on a refused token", async () => {
  const fx = fixture();
  fx.resultWord = "rate-limited";
  const s = await setup(fx);
  try {
    const res = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "update-run", adminTokenFile: tokenFile(s.root), ...s.base },
        res.io,
      ),
      1,
    );
    assert(res.err.join("").includes("Try again in a few minutes"));

    // A token the server no longer accepts: the POST answers 401, the run ends at 1.
    Deno.writeTextFileSync(`${s.root}/bad.txt`, "wrong-tok\n", { mode: 0o600 });
    const refused = makeIo();
    assertEquals(
      await runCliCommand(
        { kind: "update-run", adminTokenFile: `${s.root}/bad.txt`, ...s.base },
        refused.io,
      ),
      1,
    );
    assert(refused.err.join("").length > 0);
  } finally {
    await s.cleanup();
  }
});
