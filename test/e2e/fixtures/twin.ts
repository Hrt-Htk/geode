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
import { type GeodeSettings, launchObsidian, TEST_ARGON2_PARAMS } from "./obsidian";
import { DEFAULT_ADMIN_TOKEN, type E2EServer, startServer } from "./server";

const DEFAULT_DENO_BIN = process.env.DENO_BIN ?? "deno";
const ROOT_DIR = process.cwd();

type CliChild = ChildProcessByStdio<null, Readable, Readable>;

export type CliResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export type TwinInstance = {
  twinDir: string;
  stateDir: string;
  passphraseFile: string;
  adminTokenFile: string;
  writePassphraseFile: (passphrase: string, name?: string) => Promise<string>;
  startWatch: (opts?: {
    usePassphraseFile?: boolean;
    passphraseFile?: string;
    allowEarlyExit?: boolean;
    timeoutMs?: number;
  }) => Promise<void>;
  stopWatch: (expectedCode?: number, timeoutMs?: number) => Promise<number>;
  waitForWatchExit: (expectedCode?: number, timeoutMs?: number) => Promise<number>;
  runCli: (args: string[], timeoutMs?: number) => Promise<CliResult>;
  stderrLines: () => string[];
  currentWatchLines: () => string[];
  close: () => Promise<void>;
};

export type TwinPair = {
  A: DesktopDevice;
  twin: TwinInstance;
  server: E2EServer;
  stop: () => Promise<void>;
};

export async function launchTwin(opts: {
  server: Pick<E2EServer, "url" | "vaultId">;
  passphrase: string;
  deviceName?: string;
  adminToken?: string;
  watch?: boolean;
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
  let watchExitedCode: number | null = null;

  try {
    await Promise.all([
      mkdir(twinDir, { recursive: true }),
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      writeFile(passphraseFile, `${opts.passphrase}\n`, { mode: 0o600 }),
      writeFile(adminTokenFile, `${opts.adminToken ?? DEFAULT_ADMIN_TOKEN}\n`, { mode: 0o600 }),
    ]);

    const runCli = (args: string[], timeoutMs = 30_000): Promise<CliResult> =>
      runGeodeCli([...args, "--state-dir", stateDir, "--twin", twinDir], timeoutMs);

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
      throw new Error(
        `geode join failed (exit ${joinRes.code}): ${joinRes.stderr || joinRes.stdout}`,
      );
    }

    const startWatch: TwinInstance["startWatch"] = async (watchOpts = {}) => {
      if (watchChild && watchExitedCode === null) {
        throw new Error("twin watch process is already running");
      }
      watchExitedCode = null;
      watchStartIndex = stderrLog.length;
      const args = [
        "task",
        "geode",
        "sync",
        "--watch",
        "--state-dir",
        stateDir,
        "--twin",
        twinDir,
      ];
      if (watchOpts.usePassphraseFile !== false) {
        args.push("--passphrase-file", watchOpts.passphraseFile ?? passphraseFile);
      }

      const child = spawn(DEFAULT_DENO_BIN, args, {
        cwd: ROOT_DIR,
        stdio: ["ignore", "pipe", "pipe"],
      });
      watchChild = child;

      let buf = "";
      let started = false;
      child.stdout.on("data", () => {});
      child.stderr.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line) continue;
          stderrLog.push(line);
          if (isWatchStartedLine(line)) started = true;
        }
      });
      child.on("exit", (code) => {
        if (buf) {
          stderrLog.push(buf);
          if (isWatchStartedLine(buf)) started = true;
          buf = "";
        }
        watchExitedCode = code ?? 1;
      });

      const timeoutMs = watchOpts.timeoutMs ?? 30_000;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (started) return;
        if (watchExitedCode !== null) {
          if (watchOpts.allowEarlyExit) return;
          throw new Error(
            `geode sync --watch exited early (${watchExitedCode}) before watch started:\n${
              stderrLog.slice(-20).join("\n")
            }`,
          );
        }
        await sleep(50);
      }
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
      if (watchExitedCode === null) {
        const exited = await Promise.race([
          once(watchChild, "exit").then(() => true),
          sleep(timeoutMs).then(() => false),
        ]);
        if (!exited) {
          watchChild.kill("SIGKILL");
          throw new Error(
            `timed out after ${timeoutMs}ms waiting for watch exit ${expectedCode}:\n${
              stderrLog.slice(-20).join("\n")
            }`,
          );
        }
      }
      expect(watchExitedCode, `watch stderr:\n${stderrLog.slice(-20).join("\n")}`).toBe(
        expectedCode,
      );
      return watchExitedCode!;
    };

    const stopWatch: TwinInstance["stopWatch"] = async (expectedCode = 0, timeoutMs = 15_000) => {
      if (!watchChild) throw new Error("no twin watch process started");
      if (watchExitedCode === null) {
        watchChild.kill("SIGTERM");
        const exited = await Promise.race([
          once(watchChild, "exit").then(() => true),
          sleep(timeoutMs).then(() => false),
        ]);
        if (!exited) {
          watchChild.kill("SIGKILL");
          await Promise.race([once(watchChild, "exit"), sleep(2_000)]);
          throw new Error(
            `timed out after ${timeoutMs}ms stopping watch with SIGTERM:\n${
              stderrLog.slice(-20).join("\n")
            }`,
          );
        }
      }
      expect(watchExitedCode, `watch stderr:\n${stderrLog.slice(-20).join("\n")}`).toBe(
        expectedCode,
      );
      return watchExitedCode!;
    };

    const instance: TwinInstance = {
      twinDir,
      stateDir,
      passphraseFile,
      adminTokenFile,
      writePassphraseFile: async (passphrase: string, name = "next-pass.txt") => {
        const p = path.join(rootDir, name);
        await writeFile(p, `${passphrase}\n`, { mode: 0o600 });
        return p;
      },
      startWatch,
      stopWatch,
      waitForWatchExit,
      runCli,
      stderrLines: () => [...stderrLog],
      currentWatchLines: () => stderrLog.slice(watchStartIndex),
      close: async () => {
        if (watchChild && watchExitedCode === null) {
          watchChild.kill("SIGTERM");
          const exited = await Promise.race([
            once(watchChild, "exit").then(() => true),
            sleep(5_000).then(() => false),
          ]);
          if (!exited) {
            watchChild.kill("SIGKILL");
            await Promise.race([once(watchChild, "exit"), sleep(2_000)]);
          }
        }
        if (!attached && stderrLog.length > 0) {
          attached = true;
          try {
            await test.info().attach("twin-stderr.log", {
              body: `${stderrLog.join("\n")}\n`,
              contentType: "text/plain",
            });
          } catch {
            // Outside active test info scope.
          }
        }
        await rm(rootDir, { recursive: true, force: true });
      },
    };

    if (opts.watch !== false) {
      await startWatch();
    }
    return instance;
  } catch (error) {
    if (watchChild && watchExitedCode === null) {
      watchChild.kill("SIGKILL");
    }
    await rm(rootDir, { recursive: true, force: true });
    throw error;
  }
}

export async function launchTwinPair(opts: {
  passphrase: string;
  settings?: Partial<
    Omit<GeodeSettings, "serverUrl" | "vaultId" | "deviceId" | "deviceToken" | "salt">
  >;
  serverEnv?: Record<string, string>;
  registerAuth?: boolean;
}): Promise<TwinPair> {
  const server = await startServer({ env: opts.serverEnv });
  const deviceA = await server.mintToken("device-A");
  const params = opts.settings?.argon2Params ?? TEST_ARGON2_PARAMS;
  await server.registerVerifier(deviceA.token, opts.passphrase, params);
  if (opts.registerAuth) {
    await server.registerAuthHash(deviceA.token, opts.passphrase, params);
  }

  let A: DesktopDevice | null = null;
  let twin: TwinInstance | null = null;

  try {
    A = new DesktopDevice(
      await launchObsidian({
        geodeSettings: {
          serverUrl: server.url,
          vaultId: server.vaultId,
          deviceId: deviceA.deviceId,
          deviceToken: deviceA.token,
          salt: server.salt,
          syncObsidianConfig: false,
          ...opts.settings,
        },
        unlockPassphrase: opts.passphrase,
      }),
    );
    await waitForUnlocked(A);
    await waitForStatusBar(A.win, "Geode: synced", 60_000);

    twin = await launchTwin({ server, passphrase: opts.passphrase });
    await waitForTwinLive(twin);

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

export async function waitForTwinLive(twin: TwinInstance, timeoutMs = 30_000): Promise<void> {
  await expect
    .poll(
      () => twin.currentWatchLines().some((l) => l.includes('"sync live"')),
      { timeout: timeoutMs, message: "timed out waiting for twin sync live" },
    )
    .toBe(true);
}

export function twinFileExists(twinDir: string, relPath: string): boolean {
  return existsSync(path.join(twinDir, ...relPath.split("/")));
}

export async function readTwinFile(twinDir: string, relPath: string): Promise<string> {
  return await readFile(path.join(twinDir, ...relPath.split("/")), "utf8");
}

export async function waitForTwinFile(
  twinDir: string,
  relPath: string,
  expected?: string,
  timeoutMs = 30_000,
): Promise<string> {
  const read = async () => {
    if (!twinFileExists(twinDir, relPath)) return null;
    try {
      return await readTwinFile(twinDir, relPath);
    } catch {
      return null;
    }
  };
  if (expected !== undefined) {
    await expect
      .poll(read, { timeout: timeoutMs, message: `twin file "${relPath}" content` })
      .toBe(expected);
  } else {
    await expect
      .poll(read, { timeout: timeoutMs, message: `twin file "${relPath}" present` })
      .not.toBeNull();
  }
  return await readTwinFile(twinDir, relPath);
}

export async function waitForTwinMissing(
  twinDir: string,
  relPath: string,
  timeoutMs = 30_000,
): Promise<void> {
  await expect
    .poll(() => twinFileExists(twinDir, relPath), {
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

function isWatchStartedLine(line: string): boolean {
  if (!line.startsWith("{")) return false;
  try {
    return (JSON.parse(line) as { msg?: string }).msg === "watch started";
  } catch {
    return false;
  }
}

async function runGeodeCli(args: string[], timeoutMs: number): Promise<CliResult> {
  const child = spawn(DEFAULT_DENO_BIN, ["task", "geode", ...args], {
    cwd: ROOT_DIR,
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
    child.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [code] = await once(child, "exit") as [number | null];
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
