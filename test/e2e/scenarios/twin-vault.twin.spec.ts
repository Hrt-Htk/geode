// #152: vault setup from the terminal: create with strength, list, rename,
// server address change, and lock, against a real server and real Obsidian.
import { expect, test } from "@playwright/test";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchObsidian } from "../fixtures/obsidian";
import { DEFAULT_ADMIN_TOKEN, startServer } from "../fixtures/server";
import { waitForTwinFile, writeTwinFile } from "../fixtures/twin";
import { DesktopDevice } from "../helpers/device-abstraction";
import { readVaultFile } from "../helpers/editor";
import { commitPath, upsertVaultFile, waitForUnlocked } from "../helpers/geode";
import { waitForFileInExplorer, waitForStatusBar } from "../helpers/waits";

const PASSPHRASE = "twin-vault-passphrase";
// The `lower` strength the spec creates with (ENCRYPTION_PARAMS in the wizard).
const LOWER_OPS = 3;
const LOWER_MEM = 64 * 1024 * 1024;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DENO_BIN = process.env.DENO_BIN ?? "deno";
const CLI_RUN_ARGS = [
  "run",
  "--allow-net",
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-sys=hostname",
  path.join(process.cwd(), "cli", "main.ts"),
];

type Settings = {
  vaultId: string;
  vaultName: string;
  serverUrl: string;
  argon2Params: { ops: number; mem: number };
  unlockTimeoutHours: number;
};

async function runCli(
  stateDir: string,
  twinDir: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawn(
    DENO_BIN,
    [...CLI_RUN_ARGS, ...args, "--state-dir", stateDir, "--twin", twinDir],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => {
    stdout += d.toString();
  });
  child.stderr.on("data", (d: Buffer) => {
    stderr += d.toString();
  });
  const [code] = await once(child, "close");
  return { code: code ?? 1, stdout, stderr };
}

function logMsg(line: string): string | null {
  if (!line.startsWith("{")) return null;
  try {
    return (JSON.parse(line) as { msg?: string }).msg ?? null;
  } catch {
    return null;
  }
}

async function startWatch(
  stateDir: string,
  twinDir: string,
  passphraseFile: string,
): Promise<{ stop: () => Promise<void> }> {
  const child: ChildProcess = spawn(
    DENO_BIN,
    [
      ...CLI_RUN_ARGS,
      "sync",
      "--watch",
      "--state-dir",
      stateDir,
      "--twin",
      twinDir,
      "--passphrase-file",
      passphraseFile,
    ],
    { detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const lines: string[] = [];
  let buf = "";
  child.stderr.on("data", (d: Buffer) => {
    buf += d.toString();
    const parts = buf.split("\n");
    buf = parts.pop() ?? "";
    lines.push(...parts);
  });
  child.stdout.on("data", () => {});
  const started = () => lines.some((l) => logMsg(l) === "watch started");
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !started()) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!started()) {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
    await once(child, "close");
    throw new Error(`watch did not start:\n${lines.slice(-10).join("\n")}`);
  }
  return {
    stop: async () => {
      if (!child.pid) return;
      process.kill(-child.pid, "SIGTERM");
      const [code] = await once(child, "close");
      expect(code, `watch stderr:\n${lines.slice(-10).join("\n")}`).toBe(0);
    },
  };
}

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

test("twin vault: create, list, rename, server address and lock", async () => {
  test.slow();
  const server = await startServer();
  const root = await mkdtemp(path.join(tmpdir(), "geode-vault-e2e-"));
  const twinDir = path.join(root, "twin");
  const stateDir = path.join(root, "state");
  const passphraseFile = path.join(root, "pass.txt");
  const adminTokenFile = path.join(root, "token.txt");
  await Promise.all([
    mkdir(twinDir, { recursive: true }),
    mkdir(stateDir, { recursive: true, mode: 0o700 }),
    writeFile(passphraseFile, `${PASSPHRASE}\n`, { mode: 0o600 }),
    writeFile(adminTokenFile, `${DEFAULT_ADMIN_TOKEN}\n`, { mode: 0o600 }),
  ]);
  const readSettings = () =>
    readFile(path.join(stateDir, "settings.json"), "utf8")
      .then((raw) => JSON.parse(raw) as Settings);
  const vaultRow = (stdout: string) => stdout.trimEnd().split("\n").map((l) => l.split("\t"));
  let A: DesktopDevice | null = null;
  let watch: { stop: () => Promise<void> } | null = null;
  try {
    // create: a fresh vault at the chosen strength, keys cached locally.
    const createArgs = [
      "create",
      "--server",
      server.url,
      "--name",
      "Fresh Vault",
      "--strength",
      "lower",
      "--admin-token-file",
      adminTokenFile,
      "--passphrase-file",
      passphraseFile,
    ];
    const created = await runCli(stateDir, twinDir, createArgs);
    expect(created.code, created.stderr).toBe(0);
    const settings = await readSettings();
    expect(settings.vaultName).toBe("Fresh Vault");
    expect(settings.unlockTimeoutHours).toBe(876_000);
    expect((await readFile(path.join(stateDir, "key-cache.json"), "utf8")).length)
      .toBeGreaterThan(0);

    // create refuses an already configured state dir (before the watch takes
    // the lock, so the refusal is the configured check, not the lock).
    const again = await runCli(stateDir, twinDir, createArgs);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already configured");

    // The watch holds daemon.lock: vaults stays lock-free, the lock-taking
    // commands refuse. The listing predates the Obsidian mint: one device.
    watch = await startWatch(stateDir, twinDir, passphraseFile);
    const listed = await runCli(stateDir, twinDir, [
      "vaults",
      "--admin-token-file",
      adminTokenFile,
    ]);
    expect(listed.code).toBe(0);
    const row = vaultRow(listed.stdout).find((r) => r[0] === settings.vaultId);
    expect(row?.[1]).toBe("Fresh Vault");
    expect(row?.[2]).toBe("1");
    expect(row?.[3]).toMatch(ISO_RE);
    expect(row?.[4] === "-" || ISO_RE.test(row?.[4] ?? "")).toBe(true);
    expect((await runCli(stateDir, twinDir, ["vault", "rename", "Renamed Vault"])).code).toBe(1);
    expect((await runCli(stateDir, twinDir, ["lock"])).code).toBe(1);
    expect((await runCli(stateDir, twinDir, ["server", server.url])).code).toBe(1);

    // Rule 7: the server stored the chosen params with the verifier. The device
    // mint reads them back from the vaults table.
    const devRes = await fetch(`${server.url}/vaults/${settings.vaultId}/devices`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${DEFAULT_ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ device_name: "obsidian-A" }),
    });
    const dev = await devRes.json() as {
      device_id: string;
      token: string;
      salt: string;
      verifier: string | null;
      argon2_ops: number | null;
      argon2_mem: number | null;
    };
    expect(dev.argon2_ops).toBe(LOWER_OPS);
    expect(dev.argon2_mem).toBe(LOWER_MEM);
    expect(dev.verifier).toBeTruthy();

    // Real Obsidian joins the created vault; files sync both ways.
    A = new DesktopDevice(
      await launchObsidian({
        geodeSettings: {
          serverUrl: server.url,
          vaultId: settings.vaultId,
          deviceId: dev.device_id,
          deviceToken: dev.token,
          salt: dev.salt,
          verifier: dev.verifier ?? "",
          argon2Params: { ops: LOWER_OPS, mem: LOWER_MEM, parallel: 1 },
          syncObsidianConfig: false,
        },
        unlockPassphrase: PASSPHRASE,
      }),
    );
    await waitForUnlocked(A);
    await waitForStatusBar(A.win, "Geode: synced", 60_000);

    await upsertVaultFile(A, "notes/from-a.md", "from A\n");
    await commitPath(A, "notes/from-a.md");
    await waitForTwinFile(twinDir, "notes/from-a.md", "from A\n", 60_000);
    await writeTwinFile(twinDir, "notes/from-twin.md", "from twin\n");
    await waitForFileInExplorer(A, "notes/from-twin.md", 60_000);
    expect(await readVaultFile(A, "notes/from-twin.md")).toBe("from twin\n");

    // server: a bad URL is a usage error; an unreachable one saves nothing.
    await watch.stop();
    watch = null;
    expect((await runCli(stateDir, twinDir, ["server", "ftp://nope"])).code).toBe(64);
    const unreachable = await runCli(stateDir, twinDir, [
      "server",
      `http://127.0.0.1:${await freePort()}`,
    ]);
    expect(unreachable.code).toBe(1);
    expect(unreachable.stderr).toContain("Couldn't reach");
    expect((await readSettings()).serverUrl).toBe(server.url);

    // A reachable alias commits, and sync continues on it with the cursor intact.
    const alias = `http://127.0.0.2:${new URL(server.url).port}`;
    const committed = await runCli(stateDir, twinDir, ["server", alias]);
    expect(committed.code, committed.stderr).toBe(0);
    expect((await readSettings()).serverUrl).toBe(alias);
    expect((await runCli(stateDir, twinDir, ["sync"])).code).toBe(0);

    watch = await startWatch(stateDir, twinDir, passphraseFile);
    await writeTwinFile(twinDir, "notes/after-address.md", "after address\n");
    await waitForFileInExplorer(A, "notes/after-address.md", 60_000);
    expect(await readVaultFile(A, "notes/after-address.md")).toBe("after address\n");

    // vault rename: the new name lands in settings and in the server list.
    await watch.stop();
    watch = null;
    expect((await runCli(stateDir, twinDir, ["vault", "rename", ""])).code).toBe(64);
    const renamed = await runCli(stateDir, twinDir, ["vault", "rename", "Renamed Vault"]);
    expect(renamed.code, renamed.stderr).toBe(0);
    expect((await readSettings()).vaultName).toBe("Renamed Vault");
    const afterRename = await runCli(stateDir, twinDir, [
      "vaults",
      "--admin-token-file",
      adminTokenFile,
    ]);
    expect(vaultRow(afterRename.stdout).find((r) => r[0] === settings.vaultId)?.[1])
      .toBe("Renamed Vault");

    // lock: refused under the watch, then it clears the key cache; sync stays
    // at 78 until unlock restores it.
    watch = await startWatch(stateDir, twinDir, passphraseFile);
    expect((await runCli(stateDir, twinDir, ["lock"])).code).toBe(1);
    await watch.stop();
    watch = null;
    const locked = await runCli(stateDir, twinDir, ["lock"]);
    expect(locked.code).toBe(0);
    expect(locked.stdout).toContain("Vault locked");
    expect(locked.stdout).toContain("geode unlock");
    const cacheGone = await access(path.join(stateDir, "key-cache.json"))
      .then(() => false, () => true);
    expect(cacheGone).toBe(true);
    expect((await runCli(stateDir, twinDir, ["sync"])).code).toBe(78);
    const lockedAgain = await runCli(stateDir, twinDir, ["lock"]);
    expect(lockedAgain.code).toBe(0);
    expect(lockedAgain.stdout).toContain("Already locked");
    expect((await runCli(stateDir, twinDir, ["unlock", "--passphrase-file", passphraseFile])).code)
      .toBe(0);
    expect((await runCli(stateDir, twinDir, ["sync"])).code).toBe(0);
  } finally {
    if (watch) await watch.stop();
    await Promise.allSettled([A?.close(), server.stop()]);
    await rm(root, { recursive: true, force: true });
  }
});
