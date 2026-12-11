import { expect, test } from "@playwright/test";
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { DesktopDevice } from "../helpers/device-abstraction";
import { waitForUnlocked } from "../helpers/geode";
import { waitForStatusBar } from "../helpers/waits";
import { launchObsidian, TEST_ARGON2_PARAMS } from "./obsidian";
import { DEFAULT_ADMIN_TOKEN, type E2EServer, startServer } from "./server";

const DEFAULT_DENO_BIN = process.env.DENO_BIN ?? "deno";
const ROOT_DIR = process.cwd();
const CLI_RUN_ARGS = [
  "run",
  "--allow-net",
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-sys=hostname",
  path.join(ROOT_DIR, "cli", "main.ts"),
];

type CliChild = ChildProcessByStdio<null, Readable, Readable>;

export type TwinInstance = {
  twinDir: string;
  stateDir: string;
  passphraseFile: string;
  adminTokenFile: string;
  logMark: () => number;
  waitForScanAfterApply: (
    sinceIndex: number,
    applyMsg: "applied" | "apply deleted",
    timeoutMs?: number,
  ) => Promise<void>;
  startWatch: (opts?: {
    usePassphraseFile?: boolean;
    allowEarlyExit?: boolean;
    timeoutMs?: number;
  }) => Promise<void>;
  stopWatch: (expectedCode?: number, timeoutMs?: number) => Promise<number>;
  waitForWatchExit: (expectedCode?: number, timeoutMs?: number) => Promise<number>;
  runCli: (args: string[], timeoutMs?: number) => Promise<{ code: number; stdout: string }>;
  close: () => Promise<void>;
};

export async function launchTwin(opts: {
  server: Pick<E2EServer, "url" | "vaultId">;
  passphrase: string;
  deviceName?: string;
  adminToken?: string;
}): Promise<TwinInstance> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "geode-e2e-twin-"));
  const twinDir = path.join(rootDir, "twin");
  const stateDir = path.join(rootDir, "state");
  const passphraseFile = path.join(rootDir, "pass.txt");
  const adminTokenFile = path.join(rootDir, "token.txt");
  const stderrLog: string[] = [];
  let watchStartIndex = 0;
  let attached = false;
  let watchChild: CliChild | null = null;
  let watchClosedCode: number | null = null;

  const attachStderr = async () => {
    if (attached || stderrLog.length === 0) return;
    attached = true;
    try {
      await test.info().attach("twin-stderr.log", {
        body: `${stderrLog.join("\n")}\n`,
        contentType: "text/plain",
      });
    } catch {
      // Outside active test info scope.
    }
  };

  const killWatch = async (timeoutMs: number): Promise<boolean> => {
    if (!watchChild || watchClosedCode !== null) return true;
    signalGroup(watchChild, "SIGTERM");
    const closed = await Promise.race([
      once(watchChild, "close").then(() => true),
      sleep(timeoutMs).then(() => false),
    ]);
    if (!closed) {
      signalGroup(watchChild, "SIGKILL");
      await once(watchChild, "close");
      return false;
    }
    return true;
  };

  try {
    await Promise.all([
      mkdir(twinDir, { recursive: true }),
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      writeFile(passphraseFile, `${opts.passphrase}\n`, { mode: 0o600 }),
      writeFile(adminTokenFile, `${opts.adminToken ?? DEFAULT_ADMIN_TOKEN}\n`, { mode: 0o600 }),
    ]);

    const runCli = async (args: string[], timeoutMs = 30_000) => {
      const res = await runGeodeCli(
        [...args, "--state-dir", stateDir, "--twin", twinDir],
        timeoutMs,
      );
      if (res.stderr) stderrLog.push(res.stderr.trimEnd());
      return { code: res.code, stdout: res.stdout };
    };

    const joinRes = await runCli([
      "join",
      "--server",
      opts.server.url,
      "--vault",
      opts.server.vaultId,
      "--device",
      opts.deviceName ?? "twin",
      "--admin-token-file",
      adminTokenFile,
      "--passphrase-file",
      passphraseFile,
    ]);
    if (joinRes.code !== 0) {
      throw new Error(`geode join failed (exit ${joinRes.code}): ${joinRes.stdout}`);
    }

    const startWatch: TwinInstance["startWatch"] = async (watchOpts = {}) => {
      if (watchChild && watchClosedCode === null) {
        throw new Error("twin watch process is already running");
      }
      watchClosedCode = null;
      watchStartIndex = stderrLog.length;
      const args = [
        ...CLI_RUN_ARGS,
        "sync",
        "--watch",
        "--state-dir",
        stateDir,
        "--twin",
        twinDir,
      ];
      if (watchOpts.usePassphraseFile !== false) {
        args.push("--passphrase-file", passphraseFile);
      }

      const child = spawn(DEFAULT_DENO_BIN, args, {
        cwd: ROOT_DIR,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      watchChild = child;

      let buf = "";
      let started = false;
      const pushStderrLine = (line: string) => {
        if (!line) return;
        stderrLog.push(line);
        if (logMsg(line) === "watch started") started = true;
      };

      child.stdout.on("data", () => {});
      child.stderr.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) pushStderrLine(line);
      });
      child.on("close", (code) => {
        pushStderrLine(buf);
        buf = "";
        watchClosedCode = code ?? 1;
      });

      const timeoutMs = watchOpts.timeoutMs ?? 30_000;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (started) return;
        if (watchClosedCode !== null) {
          if (watchOpts.allowEarlyExit) return;
          throw new Error(
            `geode sync --watch closed early (${watchClosedCode}) before watch started:\n${
              stderrLog.slice(-20).join("\n")
            }`,
          );
        }
        await sleep(50);
      }
      await killWatch(5_000);
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for "watch started":\n${
          stderrLog.slice(-20).join("\n")
        }`,
      );
    };

    const waitForWatchExit: TwinInstance["waitForWatchExit"] = async (
      expectedCode = 78,
      timeoutMs = 60_000,
    ) => {
      if (!watchChild) throw new Error("no twin watch process started");
      if (watchClosedCode === null) {
        const closed = await Promise.race([
          once(watchChild, "close").then(() => true),
          sleep(timeoutMs).then(() => false),
        ]);
        if (!closed) {
          await killWatch(5_000);
          throw new Error(
            `timed out after ${timeoutMs}ms waiting for watch exit ${expectedCode}:\n${
              stderrLog.slice(-20).join("\n")
            }`,
          );
        }
      }
      expect(watchClosedCode, `watch stderr:\n${stderrLog.slice(-20).join("\n")}`).toBe(
        expectedCode,
      );
      return watchClosedCode!;
    };

    const stopWatch: TwinInstance["stopWatch"] = async (expectedCode = 0, timeoutMs = 15_000) => {
      if (!watchChild) throw new Error("no twin watch process started");
      const graceful = await killWatch(timeoutMs);
      if (!graceful) {
        throw new Error(
          `timed out after ${timeoutMs}ms stopping watch with SIGTERM:\n${
            stderrLog.slice(-20).join("\n")
          }`,
        );
      }
      expect(watchClosedCode, `watch stderr:\n${stderrLog.slice(-20).join("\n")}`).toBe(
        expectedCode,
      );
      return watchClosedCode!;
    };

    await startWatch();
    await expect
      .poll(
        () => stderrLog.slice(watchStartIndex).some((l) => logMsg(l) === "sync live"),
        { timeout: 30_000, message: "timed out waiting for twin sync live" },
      )
      .toBe(true);

    return {
      twinDir,
      stateDir,
      passphraseFile,
      adminTokenFile,
      logMark: () => stderrLog.length,
      waitForScanAfterApply: async (sinceIndex, applyMsg, timeoutMs = 30_000) => {
        await expect
          .poll(
            () => {
              const slice = stderrLog.slice(sinceIndex);
              const appliedAt = slice.findIndex((l) => logMsg(l) === applyMsg);
              if (appliedAt < 0) return false;
              return slice.slice(appliedAt + 1).some((l) =>
                logMsg(l) === "handleReconcilerOps started"
              );
            },
            {
              timeout: timeoutMs,
              message: `timed out waiting for post-${applyMsg} reconcile scan`,
            },
          )
          .toBe(true);
      },
      startWatch,
      stopWatch,
      waitForWatchExit,
      runCli,
      close: async () => {
        await killWatch(5_000);
        await attachStderr();
        await rm(rootDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await killWatch(5_000);
    await attachStderr();
    await rm(rootDir, { recursive: true, force: true });
    throw error;
  }
}

export async function launchTwinPair(opts: {
  passphrase: string;
  registerAuth?: boolean;
}): Promise<{
  A: DesktopDevice;
  twin: TwinInstance;
  server: E2EServer;
  stop: () => Promise<void>;
}> {
  const server = await startServer();
  let A: DesktopDevice | null = null;
  let twin: TwinInstance | null = null;

  try {
    const deviceA = await server.mintToken("device-A");
    await server.registerVerifier(deviceA.token, opts.passphrase, TEST_ARGON2_PARAMS);
    if (opts.registerAuth) {
      await server.registerAuthHash(deviceA.token, opts.passphrase, TEST_ARGON2_PARAMS);
    }

    A = new DesktopDevice(
      await launchObsidian({
        geodeSettings: {
          serverUrl: server.url,
          vaultId: server.vaultId,
          deviceId: deviceA.deviceId,
          deviceToken: deviceA.token,
          salt: server.salt,
          syncObsidianConfig: false,
        },
        unlockPassphrase: opts.passphrase,
      }),
    );
    await waitForUnlocked(A);
    await waitForStatusBar(A.win, "Geode: synced", 60_000);

    twin = await launchTwin({ server, passphrase: opts.passphrase });

    return {
      A,
      twin,
      server,
      stop: async () => {
        await Promise.allSettled([twin?.close(), A?.close(), server.stop()]);
      },
    };
  } catch (error) {
    await Promise.allSettled([twin?.close(), A?.close(), server.stop()]);
    throw error;
  }
}

export async function readTwinFile(twinDir: string, relPath: string): Promise<string> {
  return await readFile(path.join(twinDir, ...relPath.split("/")), "utf8");
}

export async function waitForTwinFile(
  twinDir: string,
  relPath: string,
  expected: string,
  timeoutMs = 30_000,
): Promise<string> {
  await expect
    .poll(
      async () => {
        const full = path.join(twinDir, ...relPath.split("/"));
        if (!existsSync(full)) return null;
        try {
          return await readFile(full, "utf8");
        } catch {
          return null;
        }
      },
      { timeout: timeoutMs, message: `twin file "${relPath}" content` },
    )
    .toBe(expected);
  return await readTwinFile(twinDir, relPath);
}

export async function waitForTwinMissing(
  twinDir: string,
  relPath: string,
  timeoutMs = 30_000,
): Promise<void> {
  await expect
    .poll(() => existsSync(path.join(twinDir, ...relPath.split("/"))), {
      timeout: timeoutMs,
      message: `twin file "${relPath}" missing`,
    })
    .toBe(false);
}

export async function writeTwinFile(
  twinDir: string,
  relPath: string,
  content: string,
): Promise<void> {
  const full = path.join(twinDir, ...relPath.split("/"));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
}

function logMsg(line: string): string | null {
  if (!line.startsWith("{")) return null;
  try {
    return (JSON.parse(line) as { msg?: string }).msg ?? null;
  } catch {
    return null;
  }
}

function signalGroup(child: CliChild, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function runGeodeCli(
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawn(DEFAULT_DENO_BIN, [...CLI_RUN_ARGS, ...args], {
    cwd: ROOT_DIR,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => {
    stdout += d.toString();
  });
  child.stderr.on("data", (d: Buffer) => {
    stderr += d.toString();
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    signalGroup(child, "SIGKILL");
  }, timeoutMs);
  try {
    const [code] = await once(child, "close") as [number | null];
    if (timedOut) {
      throw new Error(`geode ${args[0]} timed out after ${timeoutMs}ms:\n${stderr}`);
    }
    return { code: code ?? 1, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
