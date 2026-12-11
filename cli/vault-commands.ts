// #152: vault setup commands from the terminal: create, list, self-rename,
// server address change, and lock (clear the key cache).

import { formatError } from "../plugin/plumbing/log.ts";
import { saveKeyCache } from "../plugin/plumbing/key-cache.ts";
import {
  checkServerVault,
  listVaults,
  renameVaultSelf,
} from "../plugin/plumbing/provisioning-client.ts";
import { httpBase } from "../plugin/plumbing/scheme.ts";
import {
  serverAddressCheckMessage,
  serverAddressError,
  validateServerUrl,
} from "../plugin/plumbing/server-address.ts";
import { isConfigured } from "../plugin/plumbing/settings-types.ts";
import { lockVault } from "../plugin/plumbing/vault-lock.ts";
import { createVaultFlow } from "../plugin/sync/flows.ts";
import { validateVaultName } from "../plugin/ui/confirm-copy.ts";
import { validateDeviceName } from "../plugin/ui/device-name.ts";
import {
  ENCRYPTION_PARAMS,
  type EncryptionLevel,
  validateCreateForm,
} from "../plugin/ui/setup-wizard-logic.ts";
import {
  type BaseCmd,
  type CliIo,
  loadConfiguredSettings,
  readAdminToken,
  sanitize,
  withHost,
  YEAR_HOURS_100,
} from "./runtime.ts";
import { loadSettings, readSecretFile } from "./host.ts";

export type VaultCmd =
  | (BaseCmd & {
    kind: "create";
    serverUrl: string;
    vaultName: string;
    deviceName?: string;
    strength: EncryptionLevel;
    adminTokenFile?: string;
    passphraseFile?: string;
  })
  | (BaseCmd & { kind: "vaults"; serverUrl?: string; adminTokenFile?: string })
  | (BaseCmd & { kind: "vault-rename"; name: string })
  | (BaseCmd & { kind: "server"; url: string })
  | (BaseCmd & { kind: "lock" });

export function parseVaultCommand(
  kind: VaultCmd["kind"],
  rest: string[],
  parsed: Record<string, unknown>,
  base: BaseCmd,
): VaultCmd | string {
  if (kind === "lock") return { kind, ...base };
  if (kind === "vault-rename") {
    const name = validateVaultName(rest[0]);
    return name.ok ? { kind, ...base, name: name.name } : name.error;
  }
  if (kind === "server") {
    const issue = validateServerUrl(rest[0]);
    return issue === "ok" ? { kind, ...base, url: rest[0] } : serverAddressError(issue);
  }
  if (kind === "vaults") {
    return {
      kind,
      ...base,
      serverUrl: parsed.server as string | undefined,
      adminTokenFile: parsed["admin-token-file"] as string | undefined,
    };
  }
  if (typeof parsed.server !== "string") return "create requires --server";
  if (typeof parsed.name !== "string") return "create requires --name";
  const vaultName = validateVaultName(parsed.name);
  if (!vaultName.ok) return vaultName.error;
  if (parsed.device !== undefined) {
    const device = validateDeviceName(parsed.device as string);
    if (!device.ok) return device.error;
  }
  const strength = (parsed.strength as string | undefined) ?? "standard";
  if (!Object.hasOwn(ENCRYPTION_PARAMS, strength)) return `invalid --strength: ${strength}`;
  return {
    kind,
    ...base,
    serverUrl: parsed.server,
    vaultName: vaultName.name,
    deviceName: parsed.device as string | undefined,
    strength: strength as EncryptionLevel,
    adminTokenFile: parsed["admin-token-file"] as string | undefined,
    passphraseFile: parsed["passphrase-file"] as string | undefined,
  };
}

export function runCreate(
  cmd: Extract<VaultCmd, { kind: "create" }>,
  io: CliIo,
): Promise<number> {
  return withHost(cmd, io, async (host) => {
    try {
      if (isConfigured(host.pluginSettings)) {
        io.stderr(
          `already configured for vault ${host.pluginSettings.vaultId}; run geode leave first\n`,
        );
        return 1;
      }
      const adminToken = await readAdminToken(cmd.adminTokenFile, io);
      if (!adminToken) {
        io.stderr("create needs the admin token; pass --admin-token-file\n");
        return 78;
      }
      let passphrase: string;
      let confirm: string;
      if (cmd.passphraseFile) {
        passphrase = await readSecretFile(cmd.passphraseFile);
        confirm = passphrase;
      } else {
        passphrase = io.promptSecret("Passphrase: ") ?? "";
        confirm = io.promptSecret("Confirm passphrase: ") ?? "";
        if (passphrase === "" && confirm === "") {
          io.stderr("create needs a passphrase; pass --passphrase-file or run in a terminal\n");
          return 78;
        }
      }
      const formError = validateCreateForm({ vaultName: cmd.vaultName, passphrase, confirm });
      if (formError) {
        io.stderr(`${formError}\n`);
        return 64;
      }
      const deviceName = cmd.deviceName ?? Deno.hostname();
      await createVaultFlow(host, {
        serverUrl: cmd.serverUrl,
        adminToken,
        vaultName: cmd.vaultName,
        deviceName,
        passphrase,
        argon2Params: ENCRYPTION_PARAMS[cmd.strength],
      });
      host.pluginSettings.vaultName = cmd.vaultName;
      host.pluginSettings.unlockTimeoutHours = YEAR_HOURS_100;
      await host.saveSettings();
      if (host.keys) saveKeyCache((j) => host.app.saveLocalStorage("key-cache", j), host.keys);
      io.stdout(`Created vault ${host.pluginSettings.vaultId} as ${deviceName}\n`);
      return 0;
    } catch (error) {
      io.stderr(`create failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

export async function runVaultsList(
  cmd: Extract<VaultCmd, { kind: "vaults" }>,
  io: CliIo,
): Promise<number> {
  try {
    let serverUrl = cmd.serverUrl;
    if (serverUrl === undefined) {
      const dir = cmd.stateDir.replace(/\/+$/, "") || "/";
      const settings = loadSettings(`${dir}/settings.json`);
      if (!isConfigured(settings)) {
        io.stderr("vaults needs --server or a configured vault; run geode join first\n");
        return 78;
      }
      serverUrl = settings.serverUrl;
    }
    const adminToken = await readAdminToken(cmd.adminTokenFile, io);
    if (!adminToken) {
      io.stderr("vaults needs the admin token; pass --admin-token-file\n");
      return 78;
    }
    const vaults = await listVaults(serverUrl, adminToken);
    const rows = vaults.map((v) =>
      [
        v.id,
        sanitize(v.name),
        String(v.device_count),
        new Date(v.created_at).toISOString(),
        v.last_seen_at > 0 ? new Date(v.last_seen_at * 1000).toISOString() : "-",
      ].join("\t")
    );
    io.stdout(rows.length > 0 ? `${rows.join("\n")}\n` : "");
    return 0;
  } catch (error) {
    io.stderr(`vaults failed: ${formatError(error)}\n`);
    return 1;
  }
}

export async function runVaultRename(
  cmd: Extract<VaultCmd, { kind: "vault-rename" }>,
  io: CliIo,
): Promise<number> {
  const settings = loadConfiguredSettings(cmd, io);
  if (typeof settings === "number") return settings;
  return await withHost(cmd, io, async (host) => {
    try {
      await renameVaultSelf(
        host.pluginSettings.serverUrl,
        host.pluginSettings.vaultId,
        host.pluginSettings.deviceToken,
        cmd.name,
      );
      host.pluginSettings.vaultName = cmd.name;
      await host.saveSettings();
      io.stdout(`Renamed vault to ${cmd.name}\n`);
      return 0;
    } catch (error) {
      io.stderr(`vault rename failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

export async function runServer(
  cmd: Extract<VaultCmd, { kind: "server" }>,
  io: CliIo,
): Promise<number> {
  const settings = loadConfiguredSettings(cmd, io);
  if (typeof settings === "number") return settings;
  return await withHost(cmd, io, async (host) => {
    try {
      const check = await checkServerVault(
        cmd.url,
        host.pluginSettings.vaultId,
        host.pluginSettings.deviceToken,
      );
      if (check !== "ok") {
        io.stderr(`${serverAddressCheckMessage(check, cmd.url)}\n`);
        return 1;
      }
      const base = httpBase(cmd.url);
      host.pluginSettings.serverUrl = base;
      await host.saveSettings();
      if (cmd.url.trim().toLowerCase().startsWith("http://")) {
        io.stderr("warning: use https:// unless the server is on your local network\n");
      }
      io.stdout(`Server address set to ${base}\n`);
      return 0;
    } catch (error) {
      io.stderr(`server failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

export async function runLock(
  cmd: Extract<VaultCmd, { kind: "lock" }>,
  io: CliIo,
): Promise<number> {
  const settings = loadConfiguredSettings(cmd, io);
  if (typeof settings === "number") return settings;
  return await withHost(cmd, io, (host) => {
    let code = 0;
    try {
      if (host.app.loadLocalStorage("key-cache") === null) {
        io.stdout("Already locked\n");
      } else {
        lockVault(host);
        io.stdout(
          "Vault locked (key cache cleared). Unattended sync and watch will need --passphrase-file or geode unlock.\n",
        );
      }
    } catch (error) {
      io.stderr(`lock failed: ${formatError(error)}\n`);
      code = 1;
    }
    return Promise.resolve(code);
  });
}
