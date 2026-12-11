// #153: unit tests for shared folder and config-category scope toggle + catch-up control.

import { assert, assertEquals } from "@std/assert";
import { applyCategoryToggle, applyFolderToggle } from "../../../plugin/plumbing/scope-control.ts";
import {
  DEFAULT_SETTINGS,
  otherCatchUpEntry,
  type PluginSettings,
} from "../../../plugin/plumbing/settings-types.ts";

function makeSink(overrides: Partial<PluginSettings> = {}) {
  const settings: PluginSettings = {
    ...DEFAULT_SETTINGS,
    excludedFolders: [],
    includedFolders: [],
    configCategories: [...DEFAULT_SETTINGS.configCategories],
    pendingCatchUpFolders: [],
    ...overrides,
  };
  const saves: Array<
    { excluded: string[]; included: string[]; categories: string[]; pending: string[] }
  > = [];
  const caughtUp: string[][] = [];
  let failCatchUp = false;
  return {
    settings,
    saves,
    caughtUp,
    setFailCatchUp: (v: boolean) => {
      failCatchUp = v;
    },
    sink: {
      settings,
      saveSettings: () => {
        saves.push({
          excluded: [...settings.excludedFolders],
          included: [...settings.includedFolders],
          categories: [...settings.configCategories],
          pending: [...settings.pendingCatchUpFolders],
        });
        return Promise.resolve();
      },
      catchUpFolders: (folders: string[]) => {
        caughtUp.push([...folders]);
        if (failCatchUp) return Promise.reject(new Error("network down"));
        return Promise.resolve();
      },
    },
  };
}

Deno.test("scope-control - applyFolderToggle mutates pending before scope synchronously and saves before catch-up", async () => {
  const fx = makeSink({ excludedFolders: ["Projects/"] });
  const notices: string[] = [];

  const done = applyFolderToggle(fx.sink, "Projects", true, (m) => notices.push(m));
  // Synchronous before the first await: UI summaries can re-render immediately.
  assertEquals(fx.settings.pendingCatchUpFolders, ["Projects/"]);
  assertEquals(fx.settings.excludedFolders, []);
  assertEquals(fx.settings.includedFolders, []);

  const ok = await done;
  assertEquals(ok, true);
  assertEquals(notices, []);
  assertEquals(fx.caughtUp, [["Projects/"]]);
  assertEquals(fx.saves.length, 2);
  assertEquals(fx.saves[0].pending, ["Projects/"]);
  assertEquals(fx.saves[0].excluded, []);
  assertEquals(fx.saves[1].pending, []);
  assertEquals(fx.settings.pendingCatchUpFolders, []);
});

Deno.test("scope-control - applyFolderToggle keeps pending and returns false on catch-up failure", async () => {
  const fx = makeSink({ excludedFolders: ["Projects/"] });
  fx.setFailCatchUp(true);
  const notices: string[] = [];

  const ok = await applyFolderToggle(fx.sink, "Projects", true, (m) => notices.push(m));
  assertEquals(ok, false);
  assertEquals(fx.settings.excludedFolders, []);
  assertEquals(fx.settings.pendingCatchUpFolders, ["Projects/"]);
  assertEquals(fx.saves.length, 1);
  assertEquals(notices.length, 1);
});

Deno.test("scope-control - applyFolderToggle handles nested exception and exclude drops pending", async () => {
  const fx = makeSink({ excludedFolders: ["Projects/"] });
  const ok = await applyFolderToggle(fx.sink, "Projects/Geode", true);
  assertEquals(ok, true);
  assertEquals(fx.settings.excludedFolders, ["Projects/"]);
  assertEquals(fx.settings.includedFolders, ["Projects/Geode/"]);

  fx.settings.pendingCatchUpFolders = ["Projects/Geode/", "Other/"];
  const offOk = await applyFolderToggle(fx.sink, "Projects", false);
  assertEquals(offOk, true);
  assertEquals(fx.settings.excludedFolders, ["Projects/"]);
  assertEquals(fx.settings.includedFolders, []);
  assertEquals(fx.settings.pendingCatchUpFolders, ["Other/"]);
  assertEquals(fx.caughtUp.length, 1);
});

Deno.test("scope-control - applyCategoryToggle records pending and catches up on enable", async () => {
  const off = DEFAULT_SETTINGS.configCategories.filter((c) => c !== "hotkeys" && c !== "other");
  const fxOn = makeSink({ syncObsidianConfig: true, configCategories: off });
  const notices: string[] = [];

  const p = applyCategoryToggle(fxOn.sink, "hotkeys", true, ".obsidian", (m) => notices.push(m));
  assert(fxOn.settings.configCategories.includes("hotkeys"));
  assertEquals(fxOn.settings.pendingCatchUpFolders, [".obsidian/hotkeys.json"]);
  assertEquals(await p, true);
  assertEquals(fxOn.caughtUp, [[".obsidian/hotkeys.json"]]);
  assertEquals(fxOn.settings.pendingCatchUpFolders, []);

  fxOn.setFailCatchUp(true);
  assertEquals(
    await applyCategoryToggle(fxOn.sink, "other", true, ".obsidian", (m) => notices.push(m)),
    false,
  );
  assertEquals(fxOn.settings.pendingCatchUpFolders, [otherCatchUpEntry(".obsidian")]);
  assertEquals(notices.length, 1);
});

Deno.test("scope-control - applyCategoryToggle off drops only that category's pending entries", async () => {
  const fx = makeSink({
    syncObsidianConfig: true,
    pendingCatchUpFolders: [".obsidian/hotkeys.json", ".obsidian/snippets/"],
  });
  const ok = await applyCategoryToggle(fx.sink, "hotkeys", false, ".obsidian");
  assertEquals(ok, true);
  assert(!fx.settings.configCategories.includes("hotkeys"));
  assertEquals(fx.settings.pendingCatchUpFolders, [".obsidian/snippets/"]);
  assertEquals(fx.caughtUp, []);
  assertEquals(fx.saves.length, 1);
});
