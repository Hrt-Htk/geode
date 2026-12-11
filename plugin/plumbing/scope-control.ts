import { type ConfigCategory, configCategoryScopePrefixes } from "./settings-types.ts";
import {
  catchUpOrDefer,
  dropPendingCatchUp,
  dropPendingEntries,
  type PendingCatchUpSink,
} from "./scope-pending.ts";
import { toggleCategory } from "../ui/config-scope.ts";
import { turnOff, turnOn } from "../ui/folder-scope.ts";

export async function applyFolderToggle(
  sink: PendingCatchUpSink,
  path: string,
  on: boolean,
  notify: (message: string) => void = () => {},
): Promise<boolean> {
  const s = sink.settings;
  const folder = path.endsWith("/") ? path : `${path}/`;
  const next = on
    ? turnOn(s.excludedFolders, s.includedFolders, path)
    : turnOff(s.excludedFolders, s.includedFolders, path);
  if (on) {
    if (!s.pendingCatchUpFolders.includes(folder)) s.pendingCatchUpFolders.push(folder);
    s.excludedFolders = next.excluded;
    s.includedFolders = next.included;
    await catchUpOrDefer(sink, [folder], notify);
    return !s.pendingCatchUpFolders.includes(folder);
  }
  s.excludedFolders = next.excluded;
  s.includedFolders = next.included;
  await dropPendingCatchUp(s, folder, () => Promise.resolve());
  await sink.saveSettings();
  return true;
}

export async function applyCategoryToggle(
  sink: PendingCatchUpSink,
  category: ConfigCategory,
  on: boolean,
  configDir: string,
  notify: (message: string) => void = () => {},
): Promise<boolean> {
  const s = sink.settings;
  const prefixes = configCategoryScopePrefixes(category, configDir);
  const next = toggleCategory(s.configCategories, category, on);
  if (on) {
    for (const p of prefixes) {
      if (!s.pendingCatchUpFolders.includes(p)) s.pendingCatchUpFolders.push(p);
    }
    s.configCategories = next;
    await catchUpOrDefer(sink, prefixes, notify);
    return !prefixes.some((p) => s.pendingCatchUpFolders.includes(p));
  }
  s.configCategories = next;
  await dropPendingEntries(s, prefixes, () => Promise.resolve());
  await sink.saveSettings();
  return true;
}
