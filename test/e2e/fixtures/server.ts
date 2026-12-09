import { type ChildProcessByStdio, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { tmpdir } from "node:os";
import type { Readable } from "node:stream";
import { computeAuthKeyHex, computeVerifier } from "../helpers/verifier.ts";

const ROOT_DIR = process.cwd();
const DEFAULT_DENO_BIN = process.env.DENO_BIN ?? "deno";
const SERVER_ENTRY = path.join(ROOT_DIR, "server", "main.ts");
export const DEFAULT_ADMIN_TOKEN = "e2e";

type ServerChild = ChildProcessByStdio<null, Readable, Readable>;

export type ProvisionedDevice = {
  deviceId: string;
  token: string;
};

export type E2EServer = {
  url: string;
  vaultId: string;
  salt: string;
  /** Server data directory (geode.db inside): specs may open it read-only to poll version counts. */
  dataDir: string;
  mintToken: (label: string) => Promise<ProvisionedDevice>;
  /** #675: register the vault's re-key auth hash the way a real create/join does
   * (admin token + the auth key the plugin derives). Fixtures that seed the vault
   * directly must call this or every re-key run stops at "not set up for rekey yet". */
  registerAuthHash: (
    deviceToken: string,
    passphrase: string,
    params: { ops: number; mem: number },
  ) => Promise<void>;
  /** #132: seed the vault's verifier and KDF params so `geode join` derives with them. */
  registerVerifier: (
    deviceToken: string,
    passphrase: string,
    params: { ops: number; mem: number },
  ) => Promise<void>;
  shutdown: () => Promise<void>;
  restart: () => Promise<void>;
  stop: () => Promise<void>;
};

export async function startServer(opts?: {
  denoBin?: string;
  adminToken?: string;
  /** Pass GEODE_ADMIN_TOKEN as sha256:<hex> to the server while keeping plain adminToken for callers. */
  hashAdminToken?: boolean;
  timeoutMs?: number;
  port?: number;
  advertiseHost?: string;
  env?: Record<string, string>;
  /** Use an existing data dir (e.g. a small tmpfs mount) instead of a fresh mkdtemp; not removed on stop. */
  dataDir?: string;
  /** The created vault's name (default `e2e-vault`; the docs screenshots show a demo name). */
  vaultName?: string;
}): Promise<E2EServer> {
  // GEODE_E2E_SERVER_URL points the specs at a server this fixture did not start (a Docker
  // container). Nothing to spawn, nothing to stop, no restart: the run that started it owns it.
  const external = process.env.GEODE_E2E_SERVER_URL;
  if (external) return attachServer(external, opts);

  const denoBin = opts?.denoBin ?? DEFAULT_DENO_BIN;
  const adminToken = opts?.adminToken ?? DEFAULT_ADMIN_TOKEN;
  const serverAdminToken = opts?.hashAdminToken
    ? `sha256:${createHash("sha256").update(adminToken).digest("hex")}`
    : adminToken;
  const timeoutMs = opts?.timeoutMs ?? 30_000;
  const ownsDataDir = !opts?.dataDir;
  const dataDir = opts?.dataDir ?? (await mkdtemp(path.join(tmpdir(), "geode-e2e-server-")));
  const port = opts?.port ?? await getFreePort();
  const url = `http://${opts?.advertiseHost ?? "127.0.0.1"}:${port}`;
  let child = spawnServer(denoBin, dataDir, port, serverAdminToken, opts?.env);
  let running = true;

  try {
    await waitForHttpReady(url, timeoutMs, child, port);
    const vault = await createVault(url, adminToken, opts?.vaultName);
    let stopped = false;

    return {
      url,
      vaultId: vault.vaultId,
      salt: vault.salt,
      dataDir,
      mintToken: (label: string) => createDevice(url, adminToken, vault.vaultId, label),
      registerAuthHash: (deviceToken, passphrase, params) =>
        putAuthHash(url, vault.vaultId, adminToken, deviceToken, passphrase, vault.salt, params),
      registerVerifier: (deviceToken, passphrase, params) =>
        putVerifier(url, vault.vaultId, adminToken, deviceToken, passphrase, vault.salt, params),
      shutdown: async () => {
        if (stopped || !running) return;
        await stopChild(child);
        running = false;
      },
      restart: async () => {
        if (stopped) {
          throw new Error("cannot restart a stopped server");
        }
        if (running) {
          await stopChild(child);
        }
        child = spawnServer(denoBin, dataDir, port, serverAdminToken, opts?.env);
        running = true;
        await waitForHttpReady(url, timeoutMs, child, port);
      },
      stop: async () => {
        if (stopped) return;
        stopped = true;
        if (running) {
          await stopChild(child);
        }
        if (ownsDataDir) {
          await rm(dataDir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await stopChild(child);
    if (ownsDataDir) {
      await rm(dataDir, { recursive: true, force: true });
    }
    throw error;
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** A server this fixture attaches to instead of starting: a Docker container (#37). */
async function attachServer(
  url: string,
  opts: Parameters<typeof startServer>[0] = {},
): Promise<E2EServer> {
  // An option this fixture cannot honor is an error, not something to drop on the floor.
  // An explicit `undefined` is not a request (launchPair passes `env` unconditionally).
  const unsupported = Object.entries(opts)
    .filter(([key, value]) => key !== "vaultName" && value !== undefined)
    .map(([key]) => key);
  if (unsupported.length) {
    throw new Error(`GEODE_E2E_SERVER_URL: the fixture cannot honor ${unsupported.join(", ")}`);
  }
  // Fail closed on anything but loopback: a test never points at a server you care about,
  // and GEODE_E2E_SERVER_URL is one character away from GEODE_SERVER_URL.
  if (!LOOPBACK.has(new URL(url).hostname)) {
    throw new Error(`GEODE_E2E_SERVER_URL must be a loopback address, not ${url}`);
  }
  const adminToken = process.env.GEODE_ADMIN_TOKEN ?? DEFAULT_ADMIN_TOKEN;
  // Specs poll the SQLite DB through dataDir; a container keeps it on a bind mount.
  const dataDir = process.env.GEODE_E2E_DATA_DIR;
  if (!dataDir) {
    throw new Error("GEODE_E2E_SERVER_URL is set: also set GEODE_E2E_DATA_DIR to its data dir");
  }
  const vault = await createVault(url, adminToken, opts.vaultName);
  const notOurs = (what: string) =>
    Promise.reject(
      new Error(`GEODE_E2E_SERVER_URL: the fixture did not start this server to ${what}`),
    );
  return {
    url,
    vaultId: vault.vaultId,
    salt: vault.salt,
    dataDir,
    mintToken: (label) => createDevice(url, adminToken, vault.vaultId, label),
    registerAuthHash: (deviceToken, passphrase, params) =>
      putAuthHash(url, vault.vaultId, adminToken, deviceToken, passphrase, vault.salt, params),
    registerVerifier: (deviceToken, passphrase, params) =>
      putVerifier(url, vault.vaultId, adminToken, deviceToken, passphrase, vault.salt, params),
    // The run that started the container owns it: a spec that needs it down has to start
    // its own, so these reject instead of pretending. launchPair's teardown uses
    // allSettled, so a normal run is unaffected.
    shutdown: () => notOurs("shut it down"),
    restart: () => notOurs("restart it"),
    stop: () => notOurs("stop it"),
  };
}

function spawnServer(
  denoBin: string,
  dataDir: string,
  port: number,
  adminToken: string,
  extraEnv?: Record<string, string>,
): ServerChild {
  const child = spawn(
    denoBin,
    [
      "run",
      "--allow-all",
      SERVER_ENTRY,
      "--data-dir",
      dataDir,
      "--port",
      String(port),
    ],
    {
      cwd: ROOT_DIR,
      stdio: ["ignore", "pipe", "pipe"],
      // Env, not a flag: argv is readable in /proc, and the server takes no
      // --admin-token (#680 L-4).
      env: { ...process.env, ...(extraEnv ?? {}), GEODE_ADMIN_TOKEN: adminToken },
    },
  );

  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  return child;
}

async function stopChild(child: ServerChild): Promise<void> {
  child.kill();
  await Promise.race([
    once(child, "exit"),
    sleep(5_000),
  ]);
}

async function waitForHttpReady(
  url: string,
  timeoutMs: number,
  child: ServerChild,
  port: number,
): Promise<void> {
  // Only trust an HTTP probe once OUR child has printed "geode server started"
  // (emitted right after Deno.serve binds). If the port is already taken by a
  // leaked throwaway server from a killed run, our child exits EADDRINUSE and
  // never prints it: without this marker the probe would hit the foreign
  // server's healthy response, we'd silently attach to it, and shutdown()
  // would become a no-op (#496).
  const startedAt = Date.now();
  let ourServer = false;
  let stdoutBuf = "";
  child.stdout.on("data", (d: Buffer) => {
    stdoutBuf += String(d);
    if (stdoutBuf.includes('"geode server started"')) ourServer = true;
  });
  while (Date.now() - startedAt < timeoutMs) {
    if (child.exitCode !== null) {
      throw new Error(
        `geode server exited early with code ${child.exitCode}: port ${port} already in use (leaked e2e server from a killed run?)`,
      );
    }
    if (ourServer) {
      try {
        const response = await fetch(url);
        if (response.status > 0) return;
      } catch {
        // Server bound but not accepting yet: keep polling.
      }
    }
    await sleep(250);
  }

  throw new Error(`timed out waiting for Geode server at ${url}`);
}

async function createVault(
  url: string,
  adminToken: string,
  name = "e2e-vault",
): Promise<{ vaultId: string; salt: string }> {
  const response = await fetch(`${url}/vaults`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) {
    throw new Error(`create vault failed: ${response.status} ${await response.text()}`);
  }

  const data = await response.json() as { vault_id: string; salt: string };
  return { vaultId: data.vault_id, salt: data.salt };
}

export async function putAuthHash(
  url: string,
  vaultId: string,
  adminToken: string,
  deviceToken: string,
  passphrase: string,
  salt: string,
  params: { ops: number; mem: number },
): Promise<void> {
  const authKey = await computeAuthKeyHex(passphrase, salt, params);
  const res = await fetch(`${url}/vaults/${vaultId}/auth`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${deviceToken}`,
      "x-geode-admin-token": adminToken,
      "content-type": "application/json",
    },
    body: JSON.stringify({ auth_key: authKey }),
  });
  if (!res.ok) {
    throw new Error(`registerAuthHash failed: ${res.status} ${await res.text()}`);
  }
}

export async function putVerifier(
  url: string,
  vaultId: string,
  adminToken: string,
  deviceToken: string,
  passphrase: string,
  salt: string,
  params: { ops: number; mem: number },
): Promise<void> {
  const verifier = await computeVerifier(passphrase, salt, params);
  const res = await fetch(`${url}/vaults/${vaultId}/verifier`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${deviceToken}`,
      "x-geode-admin-token": adminToken,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      verifier,
      argon2_ops: params.ops,
      argon2_mem: params.mem,
    }),
  });
  if (!res.ok) {
    throw new Error(`registerVerifier failed: ${res.status} ${await res.text()}`);
  }
}

async function createDevice(
  url: string,
  adminToken: string,
  vaultId: string,
  label: string,
): Promise<ProvisionedDevice> {
  const response = await fetch(`${url}/vaults/${vaultId}/devices`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ device_name: label }),
  });
  if (!response.ok) {
    throw new Error(`create device failed: ${response.status} ${await response.text()}`);
  }

  const data = await response.json() as { device_id: string; token: string };
  return { deviceId: data.device_id, token: data.token };
}

async function getFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });

  if (!port) {
    throw new Error("failed to allocate a free port");
  }

  return port;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
