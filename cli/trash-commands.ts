// #148: trash list, restore, purge and retention from the terminal.

import { formatError } from "../plugin/plumbing/log.ts";
import { deviceNameMap } from "../plugin/plumbing/provisioning-client.ts";
import {
  listTrash,
  makeTrashApi,
  PurgeAborted,
  purgeAllTrash,
  purgeExpiredTrash,
  purgeTrashEntries,
  restoreTrashAll,
  type TrashEntry,
} from "../plugin/plumbing/trash-client.ts";
import { eraseChain } from "../plugin/sync/history-fetch.ts";
import { deviceNameLabel, retentionLabel } from "../plugin/ui/trash-format.ts";
import {
  type CliIo,
  loadConfiguredSettings,
  readAdminToken,
  resolveReadContext,
  withHost,
} from "./runtime.ts";
import type { TrashCmd } from "./trash-parse.ts";

const sanitize = (s: string) => s.replace(/[\t\r\n]/g, " ");

/** Every named path resolved against the trash list before anything mutates:
 * one unknown path restores or purges nothing. */
function resolveTargets(
  entries: TrashEntry[],
  paths: string[],
): { targets: TrashEntry[]; missing: string[] } {
  const targets: TrashEntry[] = [];
  const missing: string[] = [];
  for (const path of paths) {
    const match = entries.find((e) => (e.path ?? e.path_hash) === path);
    if (match) targets.push(match);
    else missing.push(path);
  }
  return { targets, missing };
}

export async function runTrashList(
  cmd: TrashCmd & { kind: "trash" },
  io: CliIo,
): Promise<number> {
  try {
    const ctx = await resolveReadContext(cmd, io);
    if (typeof ctx === "number") return ctx;
    const trash = makeTrashApi(() => ctx.settings, () => ctx.keys);
    const entries = await trash.list();
    if (entries.length === 0) return 0;
    const names = await deviceNameMap(
      ctx.settings.serverUrl,
      ctx.settings.vaultId,
      ctx.settings.deviceToken,
    );
    const lines = entries.map((e) => {
      const device = e.deleted_by_device === ctx.settings.deviceId
        ? (ctx.settings.deviceName || e.deleted_by_device)
        : deviceNameLabel(e.deleted_by_device, names);
      return [
        sanitize(e.path ?? e.path_hash),
        new Date(e.trashed_at * 1000).toISOString(),
        sanitize(device),
        e.size === undefined ? "-" : e.size,
        retentionLabel(e.trashed_at, trash.retentionDays()),
      ].join("\t");
    });
    io.stdout(`${lines.join("\n")}\n`);
    return 0;
  } catch (error) {
    io.stderr(`trash failed: ${formatError(error)}\n`);
    return 1;
  }
}

export async function runTrashRestore(
  cmd: TrashCmd & { kind: "trash-restore" },
  io: CliIo,
): Promise<number> {
  try {
    if (cmd.all) {
      const settings = loadConfiguredSettings(cmd, io);
      if (typeof settings === "number") return settings;
      const { restored, skipped } = await restoreTrashAll(
        settings.serverUrl,
        settings.vaultId,
        settings.deviceToken,
      );
      io.stdout(`Restored ${restored} file(s)${skipped > 0 ? `, skipped ${skipped}` : ""}\n`);
      return 0;
    }
    const ctx = await resolveReadContext(cmd, io);
    if (typeof ctx === "number") return ctx;
    const trash = makeTrashApi(() => ctx.settings, () => ctx.keys);
    const { targets, missing } = resolveTargets(await trash.list(), cmd.paths);
    if (missing.length > 0) {
      io.stderr(`not in trash: ${missing.join(", ")}\n`);
      return 1;
    }
    for (const e of targets) await trash.restore(e.path_hash);
    io.stdout(`Restored ${targets.length} file(s)\n`);
    return 0;
  } catch (error) {
    io.stderr(`trash restore failed: ${formatError(error)}\n`);
    return 1;
  }
}

export async function runTrashPurge(
  cmd: TrashCmd & { kind: "trash-purge" },
  io: CliIo,
): Promise<number> {
  try {
    if (cmd.expired || cmd.all) {
      const settings = loadConfiguredSettings(cmd, io);
      if (typeof settings === "number") return settings;
      if (cmd.expired) {
        const { purged } = await purgeExpiredTrash(
          settings.serverUrl,
          settings.vaultId,
          settings.deviceToken,
          settings.trashRetentionDays,
        );
        io.stdout(`Purged ${purged} expired file(s)\n`);
        return 0;
      }
      const adminToken = await readAdminToken(cmd.adminTokenFile, io);
      if (!adminToken) {
        io.stderr("purge --all needs the admin token; pass --admin-token-file\n");
        return 78;
      }
      const { purged } = await purgeAllTrash(settings.serverUrl, settings.vaultId, adminToken);
      io.stdout(`Purged ${purged} file(s)\n`);
      return 0;
    }
    const ctx = await resolveReadContext(cmd, io);
    if (typeof ctx === "number") return ctx;
    const trash = makeTrashApi(() => ctx.settings, () => ctx.keys);
    const { targets, missing } = resolveTargets(await trash.list(), cmd.paths);
    if (missing.length > 0) {
      io.stderr(`not in trash: ${missing.join(", ")}\n`);
      return 1;
    }
    await purgeTrashEntries({
      entries: targets,
      serverFloor: trash.serverFloor(),
      eraseChain: (e) =>
        e.version === undefined
          ? Promise.resolve([])
          : eraseChain(ctx.client, ctx.keys, e.path_hash, e.version),
      getAdminToken: () => readAdminToken(cmd.adminTokenFile, io),
      purge: (e, chain, adminToken) => trash.purge(e.path_hash, chain, adminToken),
    });
    io.stdout(`Purged ${targets.length} file(s)\n`);
    return 0;
  } catch (error) {
    if (error instanceof PurgeAborted) {
      io.stderr(
        error.reason === "history"
          ? "could not read the file's history; nothing was purged\n"
          : "purging inside the retention window needs the admin token; pass --admin-token-file\n",
      );
      return error.reason === "history" ? 1 : 78;
    }
    io.stderr(`trash purge failed: ${formatError(error)}\n`);
    return 1;
  }
}

export async function runTrashRetention(
  cmd: TrashCmd & { kind: "trash-retention" },
  io: CliIo,
): Promise<number> {
  const settings = loadConfiguredSettings(cmd, io);
  if (typeof settings === "number") return settings;
  if (cmd.days === undefined) {
    let floor: number | null = null;
    try {
      floor = (await listTrash(settings.serverUrl, settings.vaultId, settings.deviceToken))
        .serverRetentionDays;
    } catch {
      // An unreachable server still leaves the local setting readable.
    }
    io.stdout(
      `retention_days: ${settings.trashRetentionDays}\n` +
        `server_floor_days: ${floor ?? "unavailable"}\n` +
        `effective_days: ${
          floor === null ? "unavailable" : Math.max(settings.trashRetentionDays, floor)
        }\n`,
    );
    return 0;
  }
  const days = cmd.days;
  return withHost(cmd, io, async (host) => {
    host.pluginSettings.trashRetentionDays = days;
    await host.saveSettings();
    io.stdout(`Trash retention set to ${days} day(s)\n`);
    return 0;
  });
}
