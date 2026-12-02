import { countConflictFiles } from "../sync/conflict-list.ts";

/** Structural slice of GeodePlugin needed to keep the status bar conflict count live. */
export type ConflictCountHost = {
  app: {
    vault: {
      getAllLoadedFiles(): Array<{ path: string }>;
      on(name: "create", cb: () => void): unknown;
      on(name: "delete", cb: () => void): unknown;
      on(name: "rename", cb: () => void): unknown;
    };
    workspace: {
      onLayoutReady(cb: () => void): void;
    };
  };
  statusBar: { updateConflicts: (n: number) => void } | null;
  registerEvent(ref: unknown): unknown;
  register?(cb: () => void): void;
};

/** #432: the conflict badge derives from the conflict files present in the vault
 * (the same list the modal shows), on every device; vault events keep it live as
 * files appear/disappear: a received conflict file, a surfaced one, a
 * resolution, or a manual delete all re-count and re-render the icon, menu
 * label and settings row together. */
export function wireConflictCount(host: ConflictCountHost): void {
  let disposed = false;
  host.register?.(() => {
    disposed = true;
  });
  host.app.workspace.onLayoutReady(() => {
    if (disposed) return;
    const refresh = () =>
      host.statusBar?.updateConflicts(countConflictFiles(host.app.vault.getAllLoadedFiles()));
    host.registerEvent(host.app.vault.on("create", refresh));
    host.registerEvent(host.app.vault.on("delete", refresh));
    host.registerEvent(host.app.vault.on("rename", refresh));
    refresh();
  });
}
