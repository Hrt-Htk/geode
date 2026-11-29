import { assertEquals } from "@std/assert";
import type { ConflictRow } from "../../../plugin/sync/conflict-list.ts";
import { planResolution } from "../../../plugin/sync/conflict-resolve.ts";
import {
  BACK_BUTTON,
  comparedLines,
  CONFLICT_GONE,
  ConflictListLoader,
  dateStamp,
  fileName,
  folderLine,
  IDENTICAL_TEXT,
  KEEP_BOTH_BUTTON,
  KEEP_CONFLICT_BUTTON,
  KEEP_ORIGINAL_BUTTON,
  keepActions,
  NO_DATE,
  OPEN_BOTH_LINK,
  READ_FAILED,
  REMOVE_CONFLICT_BUTTON,
  resolutionNotice,
  resolutionWords,
  REVIEW_BUTTON,
  reviewKeys,
  reviewTitle,
} from "../../../plugin/ui/conflict-review-view.ts";

// #435: the Conflicts review screen's view model is obsidian-free: the row's
// two lines, the Original / Conflict key with a date and a time, which keep
// action each button maps to on either device, and the source tagged comparison.

const PATH = "Notes/Plan.md";
const CONFLICT_PATH = "Notes/Plan (conflict Laptop B 2026-10-21 1405).md";

// The creating device: the conflict file holds this device's own edit.
const CREATING: ConflictRow = {
  path: PATH,
  conflictPath: CONFLICT_PATH,
  type: "note",
  conflictFileIsMine: true,
  sameContent: false,
  mine: { device: "Laptop B", time: new Date(2026, 9, 21, 14, 7).getTime(), size: 40 },
  theirs: { device: "Laptop A", time: new Date(2026, 9, 21, 14, 5).getTime(), size: 38 },
};

// The receiving device: the conflict file arrived from another device.
const RECEIVING: ConflictRow = {
  ...CREATING,
  conflictFileIsMine: false,
  mine: { device: "Laptop A", time: new Date(2026, 9, 21, 14, 5).getTime(), size: 38 },
  theirs: { device: "Laptop B", time: new Date(2026, 9, 21, 14, 7).getTime(), size: 40 },
};

Deno.test("conflict-review-view - the row names the file over its folder", () => {
  assertEquals(fileName(PATH), "Plan.md");
  assertEquals(fileName("Plan.md"), "Plan.md");
  assertEquals(folderLine(PATH), "Notes/");
  assertEquals(folderLine("a/b/Plan.md"), "a/b/");
  assertEquals(folderLine("Plan.md"), "");
});

Deno.test("conflict-review-view - the title names the reviewed file", () => {
  assertEquals(reviewTitle(PATH), "Review · Plan.md");
});

Deno.test("conflict-review-view - dateStamp carries the date and the time", () => {
  assertEquals(dateStamp(new Date(2026, 9, 21, 14, 5).getTime()), "21 Oct 2026, 14:05");
  assertEquals(dateStamp(new Date(2026, 2, 5, 9, 7).getTime()), "5 Mar 2026, 09:07");
});

Deno.test("conflict-review-view - a version with no known time is never a bare clock time", () => {
  const row: ConflictRow = {
    ...CREATING,
    mine: { ...CREATING.mine, time: null },
  };
  assertEquals(reviewKeys(row).conflict.when, NO_DATE);
});

Deno.test("conflict-review-view - the key names each file with its device, date and time on both devices", () => {
  for (const row of [CREATING, RECEIVING]) {
    const { original, conflict } = reviewKeys(row);
    assertEquals(original, {
      label: "Original",
      path: PATH,
      name: "Plan.md",
      device: "Laptop A",
      when: "21 Oct 2026, 14:05",
    });
    assertEquals(conflict, {
      label: "Conflict",
      path: CONFLICT_PATH,
      name: "Plan (conflict Laptop B 2026-10-21 1405).md",
      device: "Laptop B",
      when: "21 Oct 2026, 14:07",
    });
  }
});

Deno.test("conflict-review-view - keep original keeps row.path, keep conflict keeps row.conflictPath", () => {
  assertEquals(keepActions(CREATING), { original: "keep-theirs", conflict: "keep-mine" });
  assertEquals(keepActions(RECEIVING), { original: "keep-mine", conflict: "keep-theirs" });
});

Deno.test("conflict-review-view - the keep mapping matches the planner on both devices", () => {
  for (const row of [CREATING, RECEIVING]) {
    const actions = keepActions(row);
    // Keep original writes nothing: only the set aside file goes.
    assertEquals(planResolution(row, actions.original), { delete: row.conflictPath });
    // Keep conflict puts the set aside edit under the original name.
    assertEquals(planResolution(row, actions.conflict), {
      write: { path: row.path, source: row.conflictPath },
      delete: row.conflictPath,
    });
  }
});

Deno.test("conflict-review-view - comparedLines colors each version's own lines, shared lines stay plain", () => {
  const original = "# Plan\nfirst\nshared\nlast";
  const conflict = "# Plan\nsecond\nshared\nlast";
  assertEquals(comparedLines(original, conflict), [
    { kind: "same", text: "# Plan" },
    { kind: "original", text: "first" },
    { kind: "conflict", text: "second" },
    { kind: "same", text: "shared" },
    { kind: "same", text: "last" },
  ]);
});

Deno.test("conflict-review-view - comparedLines stacks both variants where both sides changed", () => {
  const original = "a\nmine\nb";
  const conflict = "a\nmine\ntheirs";
  assertEquals(comparedLines(original, conflict), [
    { kind: "same", text: "a" },
    { kind: "same", text: "mine" },
    { kind: "original", text: "b" },
    { kind: "conflict", text: "theirs" },
  ]);
});

Deno.test("conflict-review-view - comparedLines adds no + or minus prefixes and keeps identical texts plain", () => {
  const lines = comparedLines("# A\nbody", "# A\nan extra paragraph");
  assertEquals(lines, [
    { kind: "same", text: "# A" },
    { kind: "original", text: "body" },
    { kind: "conflict", text: "an extra paragraph" },
  ]);
  assertEquals(comparedLines("# A\nbody", "# A\nbody"), [
    { kind: "same", text: "# A" },
    { kind: "same", text: "body" },
  ]);
  for (const line of lines) {
    assertEquals(/^[+−-]/.test(line.text), false, line.text);
  }
});

Deno.test("conflict-review-view - a resolution says what it did in the button's own words", () => {
  assertEquals(IDENTICAL_TEXT, "Both versions are the same.");
  assertEquals(REMOVE_CONFLICT_BUTTON, "Remove conflict");
  // The notice (one sentence) and the activity line (lowercase after the dot)
  // name the file each keep action keeps.
  for (const row of [CREATING, RECEIVING]) {
    const keep = keepActions(row);
    assertEquals([resolutionNotice(row, keep.original), resolutionNotice(row, keep.conflict)], [
      "Kept original.",
      "Kept conflict.",
    ]);
    assertEquals([resolutionWords(row, keep.original), resolutionWords(row, keep.conflict)], [
      "kept original",
      "kept conflict",
    ]);
  }
  assertEquals(resolutionNotice(CREATING, "keep-both"), "Kept both.");
  assertEquals(resolutionWords(CREATING, "keep-both"), "kept both");
  assertEquals(resolutionNotice(RECEIVING, "remove-conflict"), "Removed conflict.");
  assertEquals(resolutionWords(RECEIVING, "remove-conflict"), "removed conflict");
});

Deno.test("conflict-review-view - user copy carries no hyphens or dashes", () => {
  const outcomes = ["keep-mine", "keep-theirs", "keep-both", "remove-conflict"] as const;
  const resolutions = [CREATING, RECEIVING].flatMap((row) =>
    outcomes.flatMap((action) => [resolutionNotice(row, action), resolutionWords(row, action)])
  );
  const copy = [
    REVIEW_BUTTON,
    OPEN_BOTH_LINK,
    BACK_BUTTON,
    KEEP_ORIGINAL_BUTTON,
    KEEP_CONFLICT_BUTTON,
    KEEP_BOTH_BUTTON,
    REMOVE_CONFLICT_BUTTON,
    IDENTICAL_TEXT,
    ...resolutions,
    CONFLICT_GONE,
    NO_DATE,
    READ_FAILED,
    reviewTitle("Notes/Plan.md"),
  ];
  for (const text of copy) assertEquals(/[\u2013\u2014-]/.test(text), false, text);
});

Deno.test("conflict-review-view - reviewKeys exposes loading state on pending sides", () => {
  const pending: ConflictRow = {
    ...CREATING,
    theirs: { ...CREATING.theirs, loading: true },
  };
  const keys = reviewKeys(pending);
  assertEquals(keys.original.loading, true);
  assertEquals(keys.conflict.loading, undefined);
});

Deno.test("ConflictListLoader - an older reload finishing last does not overwrite a newer reload", async () => {
  let resolveFirst!: (rows: ConflictRow[]) => void;
  let resolveSecond!: (rows: ConflictRow[]) => void;
  let call = 0;
  let updates = 0;
  const loader = new ConflictListLoader(
    () =>
      new Promise<ConflictRow[]>((resolve) => {
        call++;
        if (call === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      }),
    (r) => Promise.resolve(r),
    () => {
      updates++;
    },
  );
  assertEquals(loader.rows, null);

  const first = loader.reload();
  const second = loader.reload();
  resolveSecond([RECEIVING]);
  await second;
  assertEquals(loader.rows, [RECEIVING]);

  resolveFirst([CREATING]);
  await first;
  assertEquals(loader.rows, [RECEIVING]);
  assertEquals(updates, 1);
});

Deno.test("ConflictListLoader - stale binary enrichment from an earlier reload does not overwrite a newer reload", async () => {
  const binaryRow: ConflictRow = {
    path: "Attachments/photo.png",
    conflictPath: "Attachments/photo (conflict Laptop B 2026-10-21 1405).png",
    type: "image",
    conflictFileIsMine: false,
    sameContent: false,
    mine: { device: "Another device", time: 1_000, size: 10, loading: true },
    theirs: { device: "Laptop B", time: 2_000, size: 10 },
  };
  let resolveEnrich!: (row: ConflictRow) => void;
  let round = 0;
  const loader = new ConflictListLoader(
    () => Promise.resolve(round++ === 0 ? [binaryRow] : []),
    () =>
      new Promise<ConflictRow>((resolve) => {
        resolveEnrich = resolve;
      }),
    () => {},
  );

  await loader.reload();
  assertEquals(loader.rows?.length, 1);

  await loader.reload();
  assertEquals(loader.rows?.length, 0);

  resolveEnrich({ ...binaryRow, mine: { device: "Laptop A", time: 555, size: 10 } });
  await Promise.resolve();
  assertEquals(loader.rows?.length, 0);
});
