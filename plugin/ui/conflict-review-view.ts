// #435: the Conflicts review screen's view model, obsidian-free: the compact
// row's two lines, the Original / Conflict key (which file each color names,
// with a date and a time), the keep action each button maps to on this device,
// and the version comparison. A conflict file holds the losing edit that was set
// aside, so on the device it was created on the keep mapping inverts; the list
// and review windows stay thin shells.

import type { ConflictRow, ConflictSide } from "../sync/conflict-list.ts";
import type { ResolutionAction } from "../sync/conflict-resolve.ts";
import { timeLabel } from "./history-periods.ts";
import { alignLines } from "./line-diff.ts";
import { formatDay } from "./mass-delete-review.ts";

export const REVIEW_BUTTON = "Review";
export const OPEN_BOTH_LINK = "Open both";
export const BACK_BUTTON = "Back";
export const KEEP_ORIGINAL_BUTTON = "Keep original";
export const KEEP_CONFLICT_BUTTON = "Keep conflict";
export const KEEP_BOTH_BUTTON = "Keep both";
export const REMOVE_CONFLICT_BUTTON = "Remove conflict";
/** Both sides hold the same content: nothing to compare, nothing to choose. */
export const IDENTICAL_TEXT = "Both versions are the same.";

/** The two files a row can keep; the confirm and the notice repeat the button's words. */
export type ConflictFileSide = "original" | "conflict";

/** What a resolution did, in the words of the button that ran it. */
export type ResolutionOutcome = ConflictFileSide | "both" | "remove-conflict";

const RESOLUTION_WORDS: Record<ResolutionOutcome, string> = {
  original: "kept original",
  conflict: "kept conflict",
  both: "kept both",
  "remove-conflict": "removed conflict",
};

/** Which file a keep action keeps, named as the button names it. */
export function keepSide(
  row: Pick<ConflictRow, "conflictFileIsMine">,
  action: ResolutionAction,
): ConflictFileSide {
  return keepActions(row).original === action ? "original" : "conflict";
}

/** What the pressed action did, in the words of the button that ran it. */
function resolutionOutcome(
  row: Pick<ConflictRow, "conflictFileIsMine">,
  action: ResolutionAction,
): ResolutionOutcome {
  if (action === "keep-both") return "both";
  if (action === "remove-conflict") return "remove-conflict";
  return keepSide(row, action);
}

/** The activity line's words, lowercase after the dot. */
export function resolutionWords(
  row: Pick<ConflictRow, "conflictFileIsMine">,
  action: ResolutionAction,
): string {
  return RESOLUTION_WORDS[resolutionOutcome(row, action)];
}

/** The notice: the same words, one sentence. */
export function resolutionNotice(
  row: Pick<ConflictRow, "conflictFileIsMine">,
  action: ResolutionAction,
): string {
  const words = resolutionWords(row, action);
  return `${words[0].toUpperCase()}${words.slice(1)}.`;
}

const ORIGINAL_LABEL = "Original";
const CONFLICT_LABEL = "Conflict";
export const NO_DATE = "No date";
export const LOADING_TEXT = "Loading…";
export const READ_FAILED = "Couldn't read this note.";
export const CONFLICT_GONE = "This conflict is no longer here.";

/** "Plan.md": the row's first line, the part that was cut off. */
export function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** "Notes/": the row's second line; "" for a file at the vault root. */
export function folderLine(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut + 1);
}

/** "Review · Plan.md": the review window's title. */
export function reviewTitle(path: string): string {
  return `${REVIEW_BUTTON} · ${fileName(path)}`;
}

/** "21 Oct 2026, 14:05": never a bare clock time, so a stale conflict can be dated. */
export function dateStamp(at: number): string {
  return `${formatDay(at)}, ${timeLabel(at)}`;
}

export type VersionKey = {
  label: string;
  path: string;
  name: string;
  device: string;
  /** Date and time, or NO_DATE. */
  when: string;
  loading?: boolean;
};

/** The two versions by file: the original (the normal named file, the version
 * the server holds) and the conflict file (the edit that was set aside). */
export function versionSides(
  row: Pick<ConflictRow, "conflictFileIsMine" | "mine" | "theirs">,
): { original: ConflictSide; conflict: ConflictSide } {
  return row.conflictFileIsMine
    ? { original: row.theirs, conflict: row.mine }
    : { original: row.mine, conflict: row.theirs };
}

/** The header key: the two colored names, each with its device, date and time. */
export function reviewKeys(
  row: ConflictRow,
): { original: VersionKey; conflict: VersionKey } {
  const { original, conflict } = versionSides(row);
  const key = (label: string, path: string, side: ConflictSide): VersionKey => ({
    label,
    path,
    name: fileName(path),
    device: side.device,
    when: side.time === null ? NO_DATE : dateStamp(side.time),
    ...(side.loading ? { loading: true } : {}),
  });
  return {
    original: key(ORIGINAL_LABEL, row.path, original),
    conflict: key(CONFLICT_LABEL, row.conflictPath, conflict),
  };
}

/** Generation-guarded loader for the conflicts list: disk rows show at once, an
 * older reload finishing last never overwrites a newer one, and only non-note
 * rows enrich their cards in the background. */
export class ConflictListLoader {
  rows: ConflictRow[] | null = null;
  private gen = 0;
  private disposed = false;

  constructor(
    private loadRows: () => Promise<ConflictRow[]>,
    private enrichRow: (row: ConflictRow) => Promise<ConflictRow>,
    private onUpdate: () => void,
  ) {}

  dispose(): void {
    this.disposed = true;
    this.gen++;
  }

  async reload(): Promise<void> {
    const gen = ++this.gen;
    const rows = await this.loadRows();
    if (this.disposed || gen !== this.gen) return;
    this.rows = rows;
    this.onUpdate();
    for (const row of rows) {
      if (row.type === "note") continue;
      if (!row.mine.loading && !row.theirs.loading) continue;
      void this.enrichOne(gen, row);
    }
  }

  private async enrichOne(gen: number, row: ConflictRow): Promise<void> {
    const next = await this.enrichRow(row);
    if (this.disposed || gen !== this.gen || !this.rows) return;
    this.rows = this.rows.map((r) => (r.conflictPath === row.conflictPath ? next : r));
    this.onUpdate();
  }
}

/** Which resolution each button runs: keep original keeps row.path's content,
 * keep conflict keeps row.conflictPath's: the mine/theirs pair inverts on the
 * device the conflict file was created on. Confirmed against planResolution. */
export function keepActions(
  row: Pick<ConflictRow, "conflictFileIsMine">,
): { original: ResolutionAction; conflict: ResolutionAction } {
  return row.conflictFileIsMine
    ? { original: "keep-theirs", conflict: "keep-mine" }
    : { original: "keep-mine", conflict: "keep-theirs" };
}

export type ComparedLine = { kind: "same" | "original" | "conflict"; text: string };

/** Lines in both versions stay plain; a line only one version has takes that
 * version's tag, so a spot both changed arrives as the two stacked variants. */
export function comparedLines(originalText: string, conflictText: string): ComparedLine[] {
  return alignLines(originalText, conflictText).map(({ kind, text }) => ({
    kind: kind === "before" ? "original" : kind === "after" ? "conflict" : "same",
    text,
  }));
}
