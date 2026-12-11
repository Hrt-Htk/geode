// #154: server version check and update from the terminal, against a throwaway server whose
// host job is the test writing the job's own files (the same fake as server-update.spec.ts):
// never a production server, no real host update.
import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_ADMIN_TOKEN, startServer } from "../fixtures/server";
import { statusDir, writeHeartbeat, writeResult } from "../helpers/update-status";
import { SERVER_UPDATE_COMMAND } from "../../../plugin/ui/server-update-logic.ts";
import packageJson from "../../../package.json" with { type: "json" };

const PASSPHRASE = "twin-update-passphrase";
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

/** One configured twin on the throwaway server: create is the setup, update never syncs. */
async function setupTwin(root: string, serverUrl: string) {
  const twinDir = path.join(root, "twin");
  const stateDir = path.join(root, "state");
  const passphraseFile = path.join(root, "pass.txt");
  await Promise.all([
    mkdir(twinDir, { recursive: true }),
    mkdir(stateDir, { recursive: true, mode: 0o700 }),
    writeFile(passphraseFile, `${PASSPHRASE}\n`, { mode: 0o600 }),
  ]);
  const created = await runCli(stateDir, twinDir, [
    "create",
    "--server",
    serverUrl,
    "--name",
    "Update Twin",
    "--strength",
    "lower",
    "--admin-token-file",
    path.join(root, "admin.txt"),
    "--passphrase-file",
    passphraseFile,
  ]);
  expect(created.code, created.stderr).toBe(0);
  return { twinDir, stateDir };
}

test("twin update: the read reports versions, and update run waits for the job's result", async () => {
  test.slow();
  const dir = statusDir();
  writeHeartbeat(dir);
  const server = await startServer({ env: { GEODE_UPDATE_STATUS_DIR: dir } });
  const root = await mkdtemp(path.join(tmpdir(), "geode-twin-update-"));
  const adminTokenFile = path.join(root, "admin.txt");
  await writeFile(adminTokenFile, `${DEFAULT_ADMIN_TOKEN}\n`, { mode: 0o600 });
  const requestFile = path.join(server.dataDir, "update-request");
  try {
    const { twinDir, stateDir } = await setupTwin(root, server.url);
    const runCliAt = (args: string[]) => runCli(stateDir, twinDir, args);

    // The read: lock-free key: value lines, the throwaway server on the repo version.
    const upd = await runCliAt(["update"]);
    expect(upd.code, upd.stderr).toBe(0);
    const lines = Object.fromEntries(
      upd.stdout.trimEnd().split("\n").map((l) => l.split(": ")),
    );
    expect(lines.server).toBe(packageJson.version);
    expect(lines.plugin).toBe(packageJson.version);
    expect(lines.update_available).toBe("no");
    expect(lines.job_installed).toBe("yes");

    // One run ending on `word`: the spec waits for the server to record the POST (the
    // update-request file) before writing the job's result, so the result is always fresh.
    const runAndWait = async (
      word: string,
    ): Promise<{ code: number; stdout: string; stderr: string }> => {
      await rm(requestFile, { force: true });
      const child = spawn(
        DENO_BIN,
        [
          ...CLI_RUN_ARGS,
          "update",
          "run",
          "--admin-token-file",
          adminTokenFile,
          "--state-dir",
          stateDir,
          "--twin",
          twinDir,
        ],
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
      const posted = await (async () => {
        for (let i = 0; i < 100; i++) {
          if (await access(requestFile).then(() => true, () => false)) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return false;
      })();
      expect(posted, "the CLI left the update request").toBe(true);
      writeResult(dir, word);
      const [code] = await once(child, "close");
      return { code: code ?? 1, stdout, stderr };
    };

    // updated: exit 0, the outcome line names the version the server runs now.
    const updated = await runAndWait("updated");
    expect(updated.code, updated.stderr).toBe(0);
    expect(updated.stdout).toContain(`Server updated to ${packageJson.version}.`);

    // pull-failed: exit 1, the failure line and the manual command.
    const failed = await runAndWait("pull-failed");
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain(
      `The update failed. The server is back on ${packageJson.version}.`,
    );
    expect(failed.stderr).toContain(SERVER_UPDATE_COMMAND);

    // A token the server rejects: the POST answers 401, the run ends at 1.
    await writeFile(path.join(root, "bad.txt"), "wrong-token\n", { mode: 0o600 });
    const refused = await runCli(stateDir, twinDir, [
      "update",
      "run",
      "--admin-token-file",
      path.join(root, "bad.txt"),
    ]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("update run failed");

    // No job: a stale heartbeat reads not installed, exit 78 with the command, no request.
    writeHeartbeat(dir, 240);
    await rm(requestFile, { force: true });
    const noJob = await runCliAt(["update", "run", "--admin-token-file", adminTokenFile]);
    expect(noJob.code).toBe(78);
    expect(noJob.stderr).toContain("not installed");
    expect(noJob.stderr).toContain(SERVER_UPDATE_COMMAND);
    expect(await access(requestFile).then(() => true, () => false)).toBe(false);
  } finally {
    await server.stop().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});
