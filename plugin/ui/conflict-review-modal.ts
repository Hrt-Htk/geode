// #435: one conflict, reviewed on its own: the two versions compared line by
// line (shared lines plain, each version's own lines in its color with a margin
// bar), the two names as the color key with their device, date and time, and the
// keep actions plus Back to the list. Notes only: the list keeps binaries with
// their thumbnails. A conflict file deleted on another device leaves nothing to
// compare or keep, so the window says so and offers only Back.

import { App, Modal, setIcon } from "obsidian";
import type { ConflictRow } from "../sync/conflict-list.ts";
import type { ResolutionAction } from "../sync/conflict-resolve.ts";
import {
  BACK_BUTTON,
  type ComparedLine,
  comparedLines,
  CONFLICT_GONE,
  IDENTICAL_TEXT,
  KEEP_BOTH_BUTTON,
  KEEP_CONFLICT_BUTTON,
  KEEP_ORIGINAL_BUTTON,
  keepActions,
  LOADING_TEXT,
  READ_FAILED,
  REMOVE_CONFLICT_BUTTON,
  reviewKeys,
  reviewTitle,
} from "./conflict-review-view.ts";

export type ConflictReviewDeps = {
  row: ConflictRow;
  /** Resolves server-side device and time metadata for this row. */
  enrichRow: (row: ConflictRow) => Promise<ConflictRow>;
  /** The list's confirm, resolve and reload flow; true once it is resolved. */
  resolve: (row: ConflictRow, action: ResolutionAction) => Promise<boolean>;
};

/** Inline Obsidian-native spinner + "Loading…" label for pending side metadata. */
export function renderConflictLoading(parent: HTMLElement): void {
  const wrap = parent.createSpan({ cls: "geode-conflict-loading" });
  wrap.dataset.testid = "geode-conflict-loading";
  setIcon(wrap.createSpan({ cls: "geode-conflict-loading-icon" }), "loader-circle");
  wrap.createSpan({ text: LOADING_TEXT });
}

export class ConflictReviewModal extends Modal {
  private row: ConflictRow;
  private lines: ComparedLine[] | null = null;
  /** The conflict file is gone, so there is no version to keep. */
  private gone = false;
  private failed = false;
  private busy = false;
  private disposed = false;
  private keysEl!: HTMLElement;
  private bodyEl!: HTMLElement;
  private actionsEl!: HTMLElement;

  constructor(app: App, private deps: ConflictReviewDeps) {
    super(app);
    this.row = deps.row;
    this.modalEl.addClass("geode-conflict-review-modal");
    // Identical sides are a statement plus one action: the window fits its
    // content instead of filling the screen with empty space (#68).
    if (this.row.sameContent) this.modalEl.addClass("mod-identical");
  }

  onOpen(): void {
    this.setTitle(reviewTitle(this.row.path));
    this.render();
    void this.load();
    if (this.row.mine.loading || this.row.theirs.loading) {
      void this.loadMeta();
    }
  }

  onClose(): void {
    this.disposed = true;
    this.contentEl.empty();
  }

  /** The two files are read apart: a missing conflict file means the conflict
   * resolved itself elsewhere, an unreadable original only costs the comparison.
   * Identical sides need neither: there is nothing to compare. */
  private async load(): Promise<void> {
    const { path, conflictPath } = this.row;
    const [original, conflict] = await Promise.allSettled([
      this.app.vault.adapter.read(path),
      this.app.vault.adapter.read(conflictPath),
    ]);
    if (this.disposed) return;
    if (conflict.status === "rejected") this.gone = true;
    else if (original.status === "rejected") this.failed = true;
    else if (!this.row.sameContent) {
      this.lines = comparedLines(original.value, conflict.value);
    }
    this.renderBody();
    this.renderActions();
  }

  private async loadMeta(): Promise<void> {
    const next = await this.deps.enrichRow(this.row);
    if (this.disposed) return;
    this.row = next;
    this.renderKeys();
    this.renderActions();
  }

  private render(): void {
    const c = this.contentEl;
    c.empty();
    this.keysEl = c.createDiv({ cls: "geode-conflict-key" });
    this.bodyEl = c.createDiv({ cls: "geode-conflict-review-body" });
    this.actionsEl = c.createDiv({ cls: "geode-conflict-review-actions" });
    this.renderKeys();
    this.renderBody();
    this.renderActions();
  }

  private renderKeys(): void {
    const box = this.keysEl;
    box.empty();
    const { original, conflict } = reviewKeys(this.row);
    for (const [side, key] of [["original", original], ["conflict", conflict]] as const) {
      const col = box.createDiv({ cls: `geode-conflict-key-item mod-${side}` });
      col.dataset.testid = `geode-conflict-key-${side}`;
      col.createDiv({ cls: "geode-conflict-key-label", text: key.label });
      col.createDiv({
        cls: "geode-conflict-key-name",
        text: key.name,
        attr: { title: key.path },
      });
      const meta = col.createDiv({ cls: "geode-conflict-key-meta" });
      if (key.loading) renderConflictLoading(meta);
      else meta.setText(`${key.device} · ${key.when}`);
    }
  }

  private renderBody(): void {
    const body = this.bodyEl;
    body.empty();
    if (this.gone) {
      const note = body.createDiv({ cls: "geode-conflict-note", text: CONFLICT_GONE });
      note.dataset.testid = "geode-conflict-gone";
      return;
    }
    if (this.row.sameContent) {
      const same = body.createDiv({ cls: "geode-conflict-same" });
      same.dataset.testid = "geode-conflict-same";
      setIcon(same.createDiv({ cls: "geode-conflict-same-icon" }), "check");
      same.createDiv({ text: IDENTICAL_TEXT });
      return;
    }
    if (!this.lines) {
      body.createDiv({
        cls: "geode-conflict-note",
        text: this.failed ? READ_FAILED : LOADING_TEXT,
      });
      return;
    }
    const diff = body.createDiv({ cls: "geode-conflict-diff" });
    diff.dataset.testid = "geode-conflict-diff";
    for (const line of this.lines) {
      const el = diff.createDiv({
        cls: `geode-conflict-diff-line mod-${line.kind}`,
        text: line.text,
      });
      el.dataset.testid = "geode-conflict-diff-line";
      el.setAttr("data-kind", line.kind);
    }
  }

  private renderActions(): void {
    const actions = this.actionsEl;
    actions.empty();
    if (!this.gone) {
      if (this.row.sameContent) {
        this.button(
          actions,
          REMOVE_CONFLICT_BUTTON,
          "geode-conflict-remove-conflict",
          () => this.keep("remove-conflict"),
          "mod-cta",
        );
      } else {
        const keep = keepActions(this.row);
        const buttons: Array<[string, string, ResolutionAction]> = [
          [KEEP_ORIGINAL_BUTTON, "geode-conflict-keep-original", keep.original],
          [KEEP_CONFLICT_BUTTON, "geode-conflict-keep-conflict", keep.conflict],
          [KEEP_BOTH_BUTTON, "geode-conflict-keep-both", "keep-both"],
        ];
        for (const [text, testid, action] of buttons) {
          this.button(actions, text, testid, () => this.keep(action));
        }
      }
    }
    this.button(
      actions,
      BACK_BUTTON,
      "geode-conflict-back",
      () => this.close(),
      "geode-conflict-back",
    );
  }

  private button(
    parent: HTMLElement,
    text: string,
    testid: string,
    run: () => void | Promise<void>,
    cls?: string,
  ): void {
    const el = parent.createEl("button", { text, cls });
    el.dataset.testid = testid;
    el.onClickEvent(() => void run());
  }

  /** A confirmed keep leaves the review, a cancelled or failed one stays open;
   * one resolution at a time, so a second click before it settles is ignored. */
  private async keep(action: ResolutionAction): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      if (await this.deps.resolve(this.row, action)) this.close();
    } finally {
      this.busy = false;
    }
  }
}
