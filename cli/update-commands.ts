// #154: server version check and update from the terminal: the lock-free read
// (`geode update`) and the trigger + wait (`geode update run`), sharing the plugin's
// runner (`plugin/plumbing/server-update-run.ts`) and result logic.

import { compareSemVer } from "../core/version.ts";
import { formatError } from "../plugin/plumbing/log.ts";
import { startServerUpdate } from "../plugin/plumbing/server-update-run.ts";
import { fetchServerVersion, fetchUpdateStatus } from "../plugin/plumbing/update-client.ts";
import { SERVER_UPDATE_COMMAND, UPDATE_NO_JOB } from "../plugin/ui/server-update-logic.ts";
import { type BaseCmd, type CliIo, loadConfiguredSettings, readAdminToken } from "./runtime.ts";
import pkg from "../package.json" with { type: "json" };

export type UpdateCmd =
  | (BaseCmd & { kind: "update" })
  | (BaseCmd & { kind: "update-run"; adminTokenFile?: string });

export function parseUpdateCommand(
  kind: UpdateCmd["kind"],
  _rest: string[],
  parsed: Record<string, unknown>,
  base: BaseCmd,
): UpdateCmd | string {
  if (kind === "update") return { kind, ...base };
  return { kind, ...base, adminTokenFile: parsed["admin-token-file"] as string | undefined };
}

export async function runUpdateStatus(
  cmd: Extract<UpdateCmd, { kind: "update" }>,
  io: CliIo,
): Promise<number> {
  try {
    const settings = loadConfiguredSettings(cmd, io);
    if (typeof settings === "number") return settings;
    const version = await fetchServerVersion(settings.serverUrl);
    const status = await fetchUpdateStatus(settings.serverUrl, settings.deviceToken);
    io.stdout(
      [
        `server: ${version}`,
        `plugin: ${pkg.version}`,
        `update_available: ${compareSemVer(version, pkg.version) < 0 ? "yes" : "no"}`,
        `job_installed: ${status.installed ? "yes" : "no"}`,
      ].join("\n") + "\n",
    );
    return 0;
  } catch (error) {
    io.stderr(`update failed: ${formatError(error)}\n`);
    return 1;
  }
}

export async function runUpdateRun(
  cmd: Extract<UpdateCmd, { kind: "update-run" }>,
  io: CliIo,
): Promise<number> {
  const settings = loadConfiguredSettings(cmd, io);
  if (typeof settings === "number") return settings;
  const adminToken = await readAdminToken(cmd.adminTokenFile, io);
  if (!adminToken) {
    io.stderr("update run needs the admin token; pass --admin-token-file\n");
    io.stderr(`${SERVER_UPDATE_COMMAND}\n`);
    return 78;
  }
  try {
    const status = await fetchUpdateStatus(settings.serverUrl, settings.deviceToken);
    if (!status.installed) {
      io.stderr(`${UPDATE_NO_JOB}\n${SERVER_UPDATE_COMMAND}\n`);
      return 78;
    }
  } catch (error) {
    io.stderr(`update run failed: ${formatError(error)}\n`);
    return 1;
  }
  try {
    const handle = await startServerUpdate({
      serverUrl: settings.serverUrl,
      deviceToken: settings.deviceToken,
      adminToken,
    });
    const result = await handle.done;
    if (result === null) {
      io.stderr("update run failed: the run ended without a result\n");
      return 1;
    }
    const { outcome, word } = result;
    if (word === "updated" || word === "up-to-date") {
      io.stdout(`${outcome.text}\n`);
      return 0;
    }
    io.stderr(`${outcome.text}\n`);
    if (outcome.showCommand) io.stderr(`${SERVER_UPDATE_COMMAND}\n`);
    return 1;
  } catch (error) {
    io.stderr(`update run failed: ${formatError(error)}\n`);
    return 1;
  }
}
