// #130: headless CLI command drivers backed by HeadlessHost.

import { formatError } from "../plugin/plumbing/log.ts";
import { saveKeyCache } from "../plugin/plumbing/key-cache.ts";
import { isConfigured } from "../plugin/plumbing/settings-types.ts";
import { leaveVault } from "../plugin/plumbing/vault-lock.ts";
import { joinWithAdminFlow } from "../plugin/sync/flows.ts";
import { rejoinResultText } from "../plugin/ui/setup-wizard-logic.ts";
import { type ConflictsCmd, runConflictsList, runConflictsResolve } from "./conflicts-commands.ts";
import { runPause, runResume, runResync } from "./control-commands.ts";
import {
  type HistoryCmd,
  runHistory,
  runRestore,
  runShow,
  type SeqCmd,
} from "./history-commands.ts";
import {
  type DevicesCmd,
  runDevicesList,
  runDevicesRename,
  runDevicesRevoke,
} from "./device-commands.ts";
import { type ExportCmd, runExport } from "./export-commands.ts";
import {
  type ConfigCmd,
  runConfigGet,
  runConfigScope,
  runConfigSet,
  runConfigShow,
} from "./config-commands.ts";
import { runActivity, runHolds, runLogs, runStatus } from "./inspect.ts";
import { readSecretFile } from "./host.ts";
import {
  type BaseCmd,
  type CliIo,
  readAdminToken,
  unlockHeadless,
  withHost,
  YEAR_HOURS_100,
} from "./runtime.ts";
import {
  runTrashList,
  runTrashPurge,
  runTrashRestore,
  runTrashRetention,
} from "./trash-commands.ts";
import { runUpdateRun, runUpdateStatus, type UpdateCmd } from "./update-commands.ts";
import type { TrashCmd } from "./trash-parse.ts";
import {
  runCreate,
  runLock,
  runServer,
  runVaultRename,
  runVaultsList,
  type VaultCmd,
} from "./vault-commands.ts";
import {
  type HoldsResolveMode,
  runHoldsResolve,
  runSyncOnePass,
  runSyncWatch,
} from "./sync-commands.ts";

export type { CliIo, HoldsResolveMode };

export type CliCommand =
  | HistoryCmd
  | SeqCmd
  | ExportCmd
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
  | (BaseCmd & { kind: "holds-resolve"; passphraseFile?: string; mode: HoldsResolveMode })
  | TrashCmd
  | DevicesCmd
  | VaultCmd
  | ConfigCmd
  | ConflictsCmd
  | UpdateCmd;

function runJoin(cmd: Extract<CliCommand, { kind: "join" }>, io: CliIo): Promise<number> {
  return withHost(cmd, io, async (host) => {
    try {
      if (isConfigured(host.pluginSettings) && host.pluginSettings.vaultId !== cmd.vaultId) {
        io.stderr(
          `already configured for vault ${host.pluginSettings.vaultId}; run geode leave first\n`,
        );
        return 1;
      }
      const adminToken = await readAdminToken(cmd.adminTokenFile, io);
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

type RunnerOf<K extends CliCommand["kind"]> = (
  cmd: Extract<CliCommand, { kind: K }>,
  io: CliIo,
) => Promise<number>;

const RUNNERS: { [K in CliCommand["kind"]]: RunnerOf<K> } = {
  join: runJoin,
  unlock: runUnlock,
  leave: runLeave,
  sync: (cmd, io) => cmd.watch ? runSyncWatch(cmd, io) : runSyncOnePass(cmd, io),
  pause: runPause,
  resume: runResume,
  resync: runResync,
  status: runStatus,
  activity: (cmd, io) => runActivity(cmd.stateDir, io),
  logs: (cmd, io) => Promise.resolve(runLogs(cmd.stateDir, io)),
  holds: (cmd, io) => Promise.resolve(runHolds(cmd.stateDir, io)),
  "holds-resolve": runHoldsResolve,
  conflicts: runConflictsList,
  "conflicts-resolve": runConflictsResolve,
  history: runHistory,
  show: runShow,
  restore: runRestore,
  export: runExport,
  trash: runTrashList,
  "trash-restore": runTrashRestore,
  "trash-purge": runTrashPurge,
  "trash-retention": runTrashRetention,
  devices: runDevicesList,
  "devices-rename": runDevicesRename,
  "devices-revoke": runDevicesRevoke,
  create: runCreate,
  vaults: runVaultsList,
  "vault-rename": runVaultRename,
  server: runServer,
  lock: runLock,
  config: runConfigShow,
  "config-get": runConfigGet,
  "config-set": runConfigSet,
  "config-include": runConfigScope,
  "config-exclude": runConfigScope,
  update: runUpdateStatus,
  "update-run": runUpdateRun,
};

export function runCliCommand(cmd: CliCommand, io: CliIo): Promise<number> {
  const runner = RUNNERS[cmd.kind] as (cmd: CliCommand, io: CliIo) => Promise<number>;
  return runner(cmd, io);
}
