// #130: headless CLI command drivers backed by HeadlessHost.

import { formatError } from "../plugin/plumbing/log.ts";
import { saveKeyCache } from "../plugin/plumbing/key-cache.ts";
import { isConfigured } from "../plugin/plumbing/settings-types.ts";
import { leaveVault } from "../plugin/plumbing/vault-lock.ts";
import { joinWithAdminFlow } from "../plugin/sync/flows.ts";
import { rejoinResultText } from "../plugin/ui/setup-wizard-logic.ts";
import { runPause, runResume, runResync } from "./control-commands.ts";
import { runActivity, runHolds, runLogs, runStatus } from "./inspect.ts";
import { type BaseCmd, type CliIo, unlockHeadless, withHost } from "./runtime.ts";
import {
  type HoldsResolveMode,
  runHoldsResolve,
  runSyncOnePass,
  runSyncWatch,
} from "./sync-commands.ts";

const YEAR_HOURS_100 = 876_000;

export type { CliIo, HoldsResolveMode };

export type CliCommand =
  | (BaseCmd & {
    kind: "join";
    serverUrl: string;
    vaultId: string;
    deviceName?: string;
    adminTokenFile?: string;
    passphraseFile?: string;
  })
  | (BaseCmd & { kind: "unlock"; passphraseFile?: string })
  | (BaseCmd & { kind: "leave" })
  | (BaseCmd & { kind: "sync"; watch: boolean; timeoutSec: number; passphraseFile?: string })
  | (BaseCmd & { kind: "pause" })
  | (BaseCmd & { kind: "resume"; passphraseFile?: string })
  | (BaseCmd & { kind: "resync"; passphraseFile?: string })
  | (BaseCmd & { kind: "status" })
  | (BaseCmd & { kind: "activity" })
  | (BaseCmd & { kind: "logs" })
  | (BaseCmd & { kind: "holds" })
  | (BaseCmd & { kind: "holds-resolve"; passphraseFile?: string; mode: HoldsResolveMode });

const readSecretFile = async (p: string) => (await Deno.readTextFile(p)).replace(/\r?\n$/, "");

function runJoin(cmd: Extract<CliCommand, { kind: "join" }>, io: CliIo): Promise<number> {
  return withHost(cmd, io, async (host) => {
    try {
      if (isConfigured(host.pluginSettings) && host.pluginSettings.vaultId !== cmd.vaultId) {
        io.stderr(
          `already configured for vault ${host.pluginSettings.vaultId}; run geode leave first\n`,
        );
        return 1;
      }
      const adminToken = cmd.adminTokenFile
        ? await readSecretFile(cmd.adminTokenFile)
        : (io.env.get("GEODE_ADMIN_TOKEN") || io.promptSecret("Admin token: "));
      const passphrase = cmd.passphraseFile
        ? await readSecretFile(cmd.passphraseFile)
        : io.promptSecret("Passphrase: ");
      if (!adminToken || !passphrase) {
        io.stderr("missing admin token or passphrase\n");
        return 1;
      }
      const deviceName = cmd.deviceName ?? Deno.hostname();
      const { rejoin } = await joinWithAdminFlow(host, {
        serverUrl: cmd.serverUrl,
        adminToken,
        vaultId: cmd.vaultId,
        deviceName,
        passphrase,
      });
      host.pluginSettings.unlockTimeoutHours = YEAR_HOURS_100;
      await host.saveSettings();
      if (host.keys) saveKeyCache((j) => host.app.saveLocalStorage("key-cache", j), host.keys);
      io.stdout(`Joined vault ${cmd.vaultId} as ${deviceName}\n`);
      if (rejoin) io.stdout(`${rejoinResultText(rejoin.count, rejoin.folder)}\n`);
      return 0;
    } catch (error) {
      io.stderr(`join failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

function runUnlock(cmd: Extract<CliCommand, { kind: "unlock" }>, io: CliIo): Promise<number> {
  return withHost(cmd, io, async (host) => {
    try {
      if (!isConfigured(host.pluginSettings)) {
        io.stderr("vault is not configured; run geode join first\n");
        return 78;
      }
      const res = await unlockHeadless(host, cmd.passphraseFile, io.promptSecret);
      if (!res.unlocked) {
        io.stderr(`${res.reason ?? "unlock failed"}\n`);
        return 1;
      }
      io.stdout(res.usedCache ? "Already unlocked (cached keys valid)\n" : "Unlocked\n");
      return 0;
    } catch (error) {
      io.stderr(`unlock failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

function runLeave(cmd: Extract<CliCommand, { kind: "leave" }>, io: CliIo): Promise<number> {
  return withHost(cmd, io, async (host) => {
    try {
      if (!isConfigured(host.pluginSettings)) {
        io.stdout("not joined\n");
        return 0;
      }
      const vaultId = host.pluginSettings.vaultId;
      await leaveVault(host);
      io.stdout(`Left vault ${vaultId} (twin files kept)\n`);
      return 0;
    } catch (error) {
      io.stderr(`leave failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

export function runCliCommand(cmd: CliCommand, io: CliIo): Promise<number> {
  switch (cmd.kind) {
    case "join":
      return runJoin(cmd, io);
    case "unlock":
      return runUnlock(cmd, io);
    case "leave":
      return runLeave(cmd, io);
    case "sync":
      return cmd.watch ? runSyncWatch(cmd, io) : runSyncOnePass(cmd, io);
    case "pause":
      return runPause(cmd, io);
    case "resume":
      return runResume(cmd, io);
    case "resync":
      return runResync(cmd, io);
    case "status":
      return runStatus(cmd, io);
    case "activity":
      return runActivity(cmd.stateDir, io);
    case "logs":
      return Promise.resolve(runLogs(cmd.stateDir, io));
    case "holds":
      return Promise.resolve(runHolds(cmd.stateDir, io));
    case "holds-resolve":
      return runHoldsResolve(cmd, io);
  }
}
