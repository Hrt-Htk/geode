import { App as ObsidianApp, Notice, Setting } from "obsidian";
import type { SettingsRow } from "./settings-legacy.ts";
import { SYNC_CONFIG_ROW } from "./settings-row-names.ts";
import type { PluginSettings } from "../plumbing/settings-types.ts";
import { applyFolderToggle } from "../plumbing/scope-control.ts";
import { ConfigModal } from "./config-modal.ts";
import { configSummary } from "./config-scope.ts";
import { computePluginRows } from "./plugin-sync-list.ts";
import { FoldersModal } from "./folders-modal.ts";
import { buildFolderTree, type FolderNode, folderSummary } from "./folder-scope.ts";

export type ScopeSectionHost = {
  app: ObsidianApp;
  settings: () => PluginSettings;
  selfPluginId: string;
  /** #454: the vault's config dir (vault.configDir), passed to the category scope. */
  configDir: string;
  saveSettings: () => Promise<void>;
  reconcileNow: () => Promise<void>;
  /** #342: fetch server heads for folders just switched back on. */
  catchUpFolders: (folders: string[]) => Promise<void>;
};

/** Sync scope section: folder scope row + config-folder toggle + the
 * "Config to sync" row with its Manage modal (shown only while the toggle is on). */
export class SettingsScopeSection {
  private foldersDesc: HTMLElement | null = null;
  private configDesc: HTMLElement | null = null;

  constructor(private host: ScopeSectionHost) {}

  rows(): SettingsRow[] {
    return [
      { name: "Sync folders", render: (s) => this.renderFoldersRow(s) },
      {
        name: SYNC_CONFIG_ROW,
        desc: createFragment((f) => {
          f.appendText("Include the vault's config folder (");
          f.createEl("code", { text: `${this.host.configDir}/` });
          f.appendText(") in sync.");
        }),
        control: { type: "toggle", key: "syncObsidianConfig" },
      },
      {
        name: "Config to sync",
        visible: () => this.host.settings().syncObsidianConfig,
        render: (s) => this.renderConfigRow(s),
      },
    ];
  }

  /** The "Sync folders" row: one-line summary + [Manage]. The summary updates in
   * place (no tab re-render) when the Manage modal changes the scope. */
  private renderFoldersRow(row: Setting): void {
    row.settingEl.dataset.testid = "geode-settings-folders-row";
    this.foldersDesc = row.descEl;
    this.renderFoldersDesc();
    row.addButton((b) => {
      b.setButtonText("Manage");
      b.buttonEl.dataset.testid = "geode-settings-folders-manage";
      b.onClick(() => {
        new FoldersModal(this.host.app, {
          getScope: () => {
            const s = this.host.settings();
            return { excluded: s.excludedFolders, included: s.includedFolders };
          },
          onToggled: (path, on) => void this.handleFolderToggled(path, on),
        }).open();
      });
    });
  }

  private vaultFolders(): FolderNode[] {
    return buildFolderTree(this.host.app.vault.getAllLoadedFiles().map((f) => f.path));
  }

  private renderFoldersDesc(): void {
    if (!this.foldersDesc) return;
    this.foldersDesc.empty();
    const s = this.host.settings();
    const { off, partials } = folderSummary(
      s.excludedFolders,
      s.includedFolders,
      this.vaultFolders(),
    );
    if (off.length === 0 && partials.length === 0) {
      this.foldersDesc.appendText("All folders sync");
      return;
    }
    const names = [...off, ...partials.map((p) => p.path)];
    this.foldersDesc.appendText(`All folders sync except ${names.length}: `);
    names.forEach((f, i) => {
      if (i) this.foldersDesc!.appendText(", ");
      this.foldersDesc!.createEl("code", { text: f });
    });
    for (const p of partials) {
      this.foldersDesc.appendText("; ");
      this.foldersDesc.createEl("code", { text: p.path });
      this.foldersDesc.appendText(" partly (");
      p.on.forEach((o, i) => {
        if (i) this.foldersDesc!.appendText(", ");
        this.foldersDesc!.createEl("code", { text: o });
      });
      this.foldersDesc.appendText(" only)");
    }
  }

  private async handleFolderToggled(path: string, on: boolean): Promise<void> {
    const done = applyFolderToggle(
      {
        settings: this.host.settings(),
        saveSettings: () => this.host.saveSettings(),
        catchUpFolders: (folders) => this.host.catchUpFolders(folders),
      },
      path,
      on,
      (message) => new Notice(message),
    );
    this.renderFoldersDesc();
    await done;
  }

  private manifests(): Record<string, { id: string; name: string }> {
    return (this.host.app as unknown as {
      plugins?: { manifests?: Record<string, { id: string; name: string }> };
    })
      .plugins?.manifests ?? {};
  }

  /** The "Config to sync" row: one-line summary + [Manage] → ConfigModal. */
  private renderConfigRow(row: Setting): void {
    row.settingEl.dataset.testid = "geode-settings-config-row";
    this.configDesc = row.descEl;
    this.renderConfigDesc();
    row.addButton((b) => {
      b.setButtonText("Manage");
      b.buttonEl.dataset.testid = "geode-settings-config-manage";
      b.onClick(() => {
        new ConfigModal(this.host.app, {
          settings: () => this.host.settings(),
          manifests: this.manifests(),
          selfPluginId: this.host.selfPluginId,
          saveSettings: () => this.host.saveSettings(),
          reconcileNow: () => this.host.reconcileNow(),
          configDir: this.host.configDir,
          catchUpFolders: (folders) => this.host.catchUpFolders(folders),
          onScopeChanged: () => this.renderConfigDesc(),
        }).open();
      });
    });
  }

  private renderConfigDesc(): void {
    if (!this.configDesc) return;
    this.configDesc.empty();
    const s = this.host.settings();
    const rows = computePluginRows(this.manifests(), s.syncedPlugins, this.host.selfPluginId);
    const on = rows.filter((r) => r.checked).length;
    this.configDesc.appendText(configSummary(s.configCategories, on, rows.length));
  }
}
