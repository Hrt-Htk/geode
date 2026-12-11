// #153: sync scope and settings CLI parser and runners.

import { formatError } from "../plugin/plumbing/log.ts";
import { applyCategoryToggle, applyFolderToggle } from "../plugin/plumbing/scope-control.ts";
import type { PendingCatchUpSink } from "../plugin/plumbing/scope-pending.ts";
import {
  ALL_CONFIG_CATEGORIES,
  type ConfigCategory,
  configCategoryScopePrefixes,
  GEODE_PLUGIN_ID,
  isConfigured,
  isRejoinBackupPath,
  type PluginSettings,
} from "../plugin/plumbing/settings-types.ts";
import { toggleCategory } from "../plugin/ui/config-scope.ts";
import { turnOn } from "../plugin/ui/folder-scope.ts";
import { togglePlugin } from "../plugin/ui/plugin-sync-list.ts";
import { wholeAtLeastOne } from "../plugin/ui/settings-tree.ts";
import type { HeadlessHost } from "./host.ts";
import {
  type BaseCmd,
  type CliIo,
  loadConfiguredSettings,
  sanitize,
  withHost,
  withLiveSession,
} from "./runtime.ts";
import { validateVaultPath } from "./trash-parse.ts";

export type ConfigKind =
  | "config"
  | "config-get"
  | "config-set"
  | "config-include"
  | "config-exclude";
export type ScalarKey =
  | "sync-config"
  | "mass-delete-files"
  | "mass-delete-percent"
  | "unlock-timeout";
export type ListKey = "folders" | "categories" | "plugins";
export type ConfigKey = ScalarKey | ListKey;
export type ListScope = "folder" | "category" | "plugin";

export type ConfigCmd =
  | (BaseCmd & { kind: "config" })
  | (BaseCmd & { kind: "config-get"; key: ConfigKey })
  | (BaseCmd & { kind: "config-set"; key: ScalarKey; value: boolean | number })
  | (BaseCmd & { kind: "config-include"; scope: ListScope; item: string; passphraseFile?: string })
  | (BaseCmd & { kind: "config-exclude"; scope: ListScope; item: string });

type ScalarField =
  | "syncObsidianConfig"
  | "massDeleteMinFiles"
  | "massDeleteMinPercent"
  | "unlockTimeoutHours";

type ScalarSpec<F extends ScalarField = ScalarField> = {
  field: F;
  parse: (raw: string) => PluginSettings[F] | null;
  error: string;
};

const LIST_KEYS = new Set<string>(["folders", "categories", "plugins"]);
const LIST_SCOPES = new Set<string>(["folder", "category", "plugin"]);

function parseBool(raw: string): boolean | null {
  if (raw === "true") return true;
  return raw === "false" ? false : null;
}

function parseIntRange(raw: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

const SCALAR_SPECS: { [K in ScalarKey]: ScalarSpec } = {
  "sync-config": {
    field: "syncObsidianConfig",
    parse: parseBool,
    error: "sync-config must be true or false",
  },
  "mass-delete-files": {
    field: "massDeleteMinFiles",
    parse: (raw) => parseIntRange(raw, 1, Number.MAX_SAFE_INTEGER),
    error: "mass-delete-files must be a whole number, 1 or more",
  },
  "mass-delete-percent": {
    field: "massDeleteMinPercent",
    parse: (raw) => parseIntRange(raw, 1, 100),
    error: "mass-delete-percent must be a whole number between 1 and 100",
  },
  "unlock-timeout": {
    field: "unlockTimeoutHours",
    parse: (raw) => {
      const n = parseIntRange(raw, 1, Number.MAX_SAFE_INTEGER);
      return n !== null && wholeAtLeastOne(n) === undefined ? n : null;
    },
    error: "unlock-timeout must be a whole number, 1 or more",
  },
};

function validatePluginId(raw: string): string | null {
  const bad = !raw || raw !== raw.trim() || raw === GEODE_PLUGIN_ID || raw.includes("/") ||
    raw.includes("\\") || raw.includes("..") || /[\p{Cc}]/u.test(raw);
  return bad ? null : raw;
}

function validateFolder(raw: string): string | null {
  const clean = validateVaultPath(raw)?.replace(/\/+$/, "") ?? "";
  const bad = !clean || clean.split("/").includes(".") || isRejoinBackupPath(clean) ||
    clean === ".obsidian" || clean.startsWith(".obsidian/");
  return bad ? null : clean;
}

function validateScopeItem(scope: ListScope, raw: string): string | null {
  if (scope === "category") {
    return ALL_CONFIG_CATEGORIES.includes(raw as ConfigCategory) ? raw : null;
  }
  return scope === "plugin" ? validatePluginId(raw) : validateFolder(raw);
}

function parseSet(rest: string[], base: BaseCmd): ConfigCmd | string {
  if (rest.length !== 2) return "config set requires <key> <value>";
  const [key, raw] = rest;
  if (LIST_KEYS.has(key)) return `${key} is a list key; use geode config include|exclude`;
  if (!(key in SCALAR_SPECS)) return `unknown config key: ${key}`;
  const spec = SCALAR_SPECS[key as ScalarKey];
  const value = spec.parse(raw);
  return value === null
    ? spec.error
    : { kind: "config-set", ...base, key: key as ScalarKey, value };
}

function parseScopeCmd(
  kind: "config-include" | "config-exclude",
  rest: string[],
  parsed: Record<string, unknown>,
  base: BaseCmd,
): ConfigCmd | string {
  if (rest.length !== 2) {
    return `${kind.replace("-", " ")} requires <folder|category|plugin> <item>`;
  }
  const [scope, rawItem] = rest;
  if (!LIST_SCOPES.has(scope)) {
    return `unknown scope: ${scope} (expected folder, category, or plugin)`;
  }
  const item = validateScopeItem(scope as ListScope, rawItem);
  if (item === null) {
    return scope === "plugin" && rawItem === GEODE_PLUGIN_ID
      ? "cannot toggle geode itself"
      : `invalid ${scope}: ${rawItem}`;
  }
  return kind === "config-include"
    ? {
      kind,
      ...base,
      scope: scope as ListScope,
      item,
      passphraseFile: parsed["passphrase-file"] as string | undefined,
    }
    : { kind, ...base, scope: scope as ListScope, item };
}

export function parseConfigCommand(
  kind: ConfigKind,
  rest: string[],
  parsed: Record<string, unknown>,
  base: BaseCmd,
): ConfigCmd | string {
  if (kind === "config") {
    return rest.length > 0 ? `unexpected argument: ${rest[0]}` : { kind, ...base };
  }
  if (kind === "config-get") {
    if (rest.length !== 1) return "config get requires <key>";
    const key = rest[0];
    return key in SCALAR_SPECS || LIST_KEYS.has(key)
      ? { kind, ...base, key: key as ConfigKey }
      : `unknown config key: ${key}`;
  }
  return kind === "config-set" ? parseSet(rest, base) : parseScopeCmd(kind, rest, parsed, base);
}

function formatFoldersSummary(s: PluginSettings): string {
  const parts: string[] = [];
  if (s.excludedFolders.length > 0) parts.push(`excluded ${s.excludedFolders.join(", ")}`);
  if (s.includedFolders.length > 0) parts.push(`included ${s.includedFolders.join(", ")}`);
  return parts.length > 0 ? parts.join("; ") : "all";
}

export function runConfigShow(cmd: ConfigCmd & { kind: "config" }, io: CliIo): Promise<number> {
  const settings = loadConfiguredSettings(cmd, io);
  if (typeof settings === "number") return Promise.resolve(settings);
  const lines = (Object.entries(SCALAR_SPECS) as Array<[ScalarKey, ScalarSpec]>).map(
    ([key, spec]) => `${key}: ${String(settings[spec.field])}`,
  );
  lines.push(
    `folders: ${formatFoldersSummary(settings)}`,
    `categories: ${
      settings.configCategories.length > 0 ? settings.configCategories.join(", ") : "none"
    }`,
    `plugins: ${settings.syncedPlugins.length > 0 ? settings.syncedPlugins.join(", ") : "none"}`,
  );
  if (settings.pendingCatchUpFolders.length > 0) {
    lines.push(`pending_catchup: ${settings.pendingCatchUpFolders.join(", ")}`);
  }
  io.stdout(`${lines.join("\n")}\n`);
  return Promise.resolve(0);
}

export function runConfigGet(cmd: ConfigCmd & { kind: "config-get" }, io: CliIo): Promise<number> {
  const settings = loadConfiguredSettings(cmd, io);
  if (typeof settings === "number") return Promise.resolve(settings);
  if (cmd.key in SCALAR_SPECS) {
    io.stdout(`${String(settings[SCALAR_SPECS[cmd.key as ScalarKey].field])}\n`);
    return Promise.resolve(0);
  }
  if (cmd.key === "folders") {
    const rows = [
      ...settings.excludedFolders.map((f) => `excluded\t${sanitize(f)}`),
      ...settings.includedFolders.map((f) => `included\t${sanitize(f)}`),
    ];
    if (rows.length > 0) io.stdout(`${rows.join("\n")}\n`);
    return Promise.resolve(0);
  }
  const items = cmd.key === "categories" ? settings.configCategories : settings.syncedPlugins;
  if (items.length > 0) io.stdout(`${items.join("\n")}\n`);
  return Promise.resolve(0);
}

export function runConfigSet(cmd: ConfigCmd & { kind: "config-set" }, io: CliIo): Promise<number> {
  const pre = loadConfiguredSettings(cmd, io);
  if (typeof pre === "number") return Promise.resolve(pre);
  return withHost(cmd, io, async (host) => {
    if (!isConfigured(host.pluginSettings)) {
      io.stderr("vault is not configured; run geode join first\n");
      return 78;
    }
    const field = SCALAR_SPECS[cmd.key].field;
    if (field === "syncObsidianConfig") {
      host.pluginSettings.syncObsidianConfig = cmd.value as boolean;
    } else host.pluginSettings[field] = cmd.value as number;
    await host.saveSettings();
    io.stdout(`Set ${cmd.key} to ${String(cmd.value)}\n`);
    return 0;
  });
}

function makeSink(host: HeadlessHost, live: boolean): PendingCatchUpSink {
  return {
    settings: host.pluginSettings,
    saveSettings: () => host.saveSettings(),
    catchUpFolders: live
      ? (folders) => host.syncManager!.catchUpFolders(folders)
      : () => Promise.resolve(),
  };
}

function needsFolderCatchUp(s: PluginSettings, path: string): boolean {
  const folder = `${path}/`;
  const next = turnOn(s.excludedFolders, s.includedFolders, path);
  const changed = next.excluded.length !== s.excludedFolders.length ||
    next.included.length !== s.includedFolders.length ||
    next.excluded.some((e, i) => e !== s.excludedFolders[i]) ||
    next.included.some((e, i) => e !== s.includedFolders[i]);
  return changed || s.pendingCatchUpFolders.some(
    (f) => f === folder || f.startsWith(folder) || folder.startsWith(f),
  );
}

function needsCategoryCatchUp(s: PluginSettings, cat: ConfigCategory): boolean {
  if (!s.syncObsidianConfig) return false;
  if (!s.configCategories.includes(cat)) return true;
  return configCategoryScopePrefixes(cat, ".obsidian").some((p) =>
    s.pendingCatchUpFolders.includes(p)
  );
}

function toggleScope(
  host: HeadlessHost,
  scope: ListScope,
  item: string,
  on: boolean,
  live: boolean,
  notify?: (m: string) => void,
): Promise<boolean> {
  if (scope === "folder") return applyFolderToggle(makeSink(host, live), item, on, notify);
  if (scope === "category" && on && !live) {
    const s = host.pluginSettings;
    s.configCategories = toggleCategory(s.configCategories, item as ConfigCategory, true);
    return host.saveSettings().then(() => true);
  }
  if (scope === "category") {
    return applyCategoryToggle(
      makeSink(host, live),
      item as ConfigCategory,
      on,
      host.app.vault.configDir,
      notify,
    );
  }
  host.pluginSettings.syncedPlugins = togglePlugin(host.pluginSettings.syncedPlugins, item, on);
  return host.saveSettings().then(() => true);
}

function runOfflineScope(
  cmd: ConfigCmd & { kind: "config-include" | "config-exclude" },
  io: CliIo,
  on: boolean,
  label: string,
): Promise<number> {
  return withHost(cmd, io, async (host) => {
    if (!isConfigured(host.pluginSettings)) {
      io.stderr("vault is not configured; run geode join first\n");
      return 78;
    }
    const shouldWrite = !on || cmd.scope === "plugin" ||
      (cmd.scope === "category" &&
        !host.pluginSettings.configCategories.includes(cmd.item as ConfigCategory));
    if (shouldWrite) await toggleScope(host, cmd.scope, cmd.item, on, false);
    io.stdout(`${on ? "Included" : "Excluded"} ${cmd.scope} ${label}\n`);
    return 0;
  });
}

export function runConfigScope(
  cmd: ConfigCmd & { kind: "config-include" | "config-exclude" },
  io: CliIo,
): Promise<number> {
  const pre = loadConfiguredSettings(cmd, io);
  if (typeof pre === "number") return Promise.resolve(pre);
  const on = cmd.kind === "config-include";
  const label = cmd.scope === "folder" ? `${cmd.item}/` : cmd.item;
  const live = on && (
    (cmd.scope === "folder" && needsFolderCatchUp(pre, cmd.item)) ||
    (cmd.scope === "category" && needsCategoryCatchUp(pre, cmd.item as ConfigCategory))
  );
  if (!live) return runOfflineScope(cmd, io, on, label);
  return withLiveSession(cmd, io, "config include", async (host) => {
    try {
      const ok = await toggleScope(
        host,
        cmd.scope,
        cmd.item,
        true,
        true,
        (m) => io.stderr(`${m}\n`),
      );
      if (!ok) {
        io.stderr("catch-up did not finish; the next geode sync will finish it\n");
        return 1;
      }
      io.stdout(`Included ${cmd.scope} ${label}\n`);
      return 0;
    } catch (error) {
      io.stderr(`config include failed: ${formatError(error)}\n`);
      return 1;
    }
  });
}
