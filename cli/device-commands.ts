// #150: device list, self-rename, and admin-token revoke from the terminal.

import { formatError } from "../plugin/plumbing/log.ts";
import {
  listDeviceStatus,
  renameDeviceSelf,
  revokeDevice,
} from "../plugin/plumbing/provisioning-client.ts";
import { validateDeviceName } from "../plugin/ui/device-name.ts";
import { deviceSyncStatus } from "../plugin/ui/device-status.ts";
import {
  type BaseCmd,
  type CliIo,
  loadConfiguredSettings,
  readAdminToken,
  sanitize,
  withHost,
} from "./runtime.ts";

export type DevicesCmd =
  | (BaseCmd & { kind: "devices" })
  | (BaseCmd & { kind: "devices-rename"; name: string })
  | (BaseCmd & {
    kind: "devices-revoke";
    deviceId: string;
    adminTokenFile?: string;
  });

export function parseDevicesCommand(
  kind: DevicesCmd["kind"],
  rest: string[],
  parsed: Record<string, unknown>,
  base: BaseCmd,
): DevicesCmd | string {
  if (kind === "devices") return { kind, ...base };
  if (kind === "devices-rename") {
    const validated = validateDeviceName(rest[0]);
    if (!validated.ok) return validated.error;
    return { kind, ...base, name: validated.name };
  }
  return {
    kind,
    ...base,
    deviceId: rest[0],
    adminTokenFile: parsed["admin-token-file"] as string | undefined,
  };
}

export async function runDevicesList(
  cmd: DevicesCmd & { kind: "devices" },
  io: CliIo,
): Promise<number> {
  try {
    const settings = loadConfiguredSettings(cmd, io);
    if (typeof settings === "number") return settings;
    const status = await listDeviceStatus(
      settings.serverUrl,
      settings.vaultId,
      settings.deviceToken,
    );
    const lines = status.devices.map((device) => {
      const never = deviceSyncStatus(device.applied_seq, status.head_seq) === "never";
      return [
        device.id,
        sanitize(device.name),
        never ? "-" : new Date(device.last_seen_at * 1000).toISOString(),
        never ? "-" : String(Math.max(0, status.head_seq - device.applied_seq!)),
        device.id === settings.deviceId ? "*" : "-",
      ].join("\t");
    });
    io.stdout(`${lines.join("\n")}\n`);
    return 0;
  } catch (error) {
    io.stderr(`devices failed: ${formatError(error)}\n`);
    return 1;
  }
}

export async function runDevicesRename(
  cmd: DevicesCmd & { kind: "devices-rename" },
  io: CliIo,
): Promise<number> {
  const settings = loadConfiguredSettings(cmd, io);
  if (typeof settings === "number") return settings;
  return await withHost(cmd, io, async (host) => {
    try {
      await renameDeviceSelf(
        host.pluginSettings.serverUrl,
        host.pluginSettings.vaultId,
        host.pluginSettings.deviceToken,
        host.pluginSettings.deviceId,
        cmd.name,
      );
      host.pluginSettings.deviceName = cmd.name;
      await host.saveSettings();
      io.stdout(`Renamed this device to ${cmd.name}\n`);
      return 0;
    } catch (error) {
      io.stderr(`devices rename failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}

export async function runDevicesRevoke(
  cmd: DevicesCmd & { kind: "devices-revoke" },
  io: CliIo,
): Promise<number> {
  try {
    const settings = loadConfiguredSettings(cmd, io);
    if (typeof settings === "number") return settings;
    if (cmd.deviceId === settings.deviceId) {
      io.stderr("cannot revoke this device; run geode leave to remove it\n");
      return 1;
    }
    const status = await listDeviceStatus(
      settings.serverUrl,
      settings.vaultId,
      settings.deviceToken,
    );
    if (!status.devices.some((device) => device.id === cmd.deviceId)) {
      io.stderr(`no device with id ${cmd.deviceId}\n`);
      return 1;
    }
    const adminToken = await readAdminToken(cmd.adminTokenFile, io);
    if (!adminToken) {
      io.stderr("revoke needs the admin token; pass --admin-token-file\n");
      return 78;
    }
    await revokeDevice(settings.serverUrl, adminToken, settings.vaultId, cmd.deviceId);
    io.stdout(`Revoked device ${cmd.deviceId}\n`);
    return 0;
  } catch (error) {
    io.stderr(`devices revoke failed: ${formatError(error)}\n`);
    return 1;
  }
}
