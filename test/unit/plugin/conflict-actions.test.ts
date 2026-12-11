// #149: unit tests for shared obsidian-free conflict resolution glue.

import { assertEquals, assertRejects } from "@std/assert";
import { deriveKeys } from "../../../core/crypto.ts";
import { hashPathHex } from "../../../core/hash.ts";
import { resolveConflictRow } from "../../../plugin/plumbing/conflict-actions.ts";
import type { ActivityInput } from "../../../plugin/sync/activity-log.ts";
import type { ConflictRow } from "../../../plugin/sync/conflict-list.ts";
import { keepActions } from "../../../plugin/ui/conflict-review-view.ts";
import { openSessionStateDB } from "../../helpers/state.ts";
import { FakeVault } from "../../two-vault-driver.ts";

const PATH = "notes/plan.md";
const CONFLICT_MINE = "notes/plan (conflict Laptop A 2026-10-12 140205).md";
const CONFLICT_THEIRS = "notes/plan (conflict Laptop B 2026-10-12 140205).md";

function makeRow(conflictPath: string, conflictFileIsMine: boolean): ConflictRow {
  const side = { device: "Laptop", time: 1_700_000_000_000, size: 10 };
  return {
    path: PATH,
    conflictPath,
    type: "note",
    conflictFileIsMine,
    sameContent: false,
    mine: side,
    theirs: side,
  };
}

async function makeDeps(conflictPath: string, originalBody: string | null, conflictBody: string) {
  const vault = new FakeVault();
  if (originalBody !== null) vault.write(PATH, originalBody);
  vault.write(conflictPath, conflictBody);
  const state = openSessionStateDB();
  const keys = await deriveKeys("test", new Uint8Array(16), { opsLimit: 1, memLimit: 8192 });
  for (const [p, body] of [[PATH, originalBody], [conflictPath, conflictBody]] as const) {
    if (body === null) continue;
    state.upsertLocalFile({
      path: p,
      path_hash: hashPathHex(keys.mac_key, p),
      size: body.length,
      mtime: Date.now(),
      plaintext_hash: `ph-${p}`,
      last_seen_version: 1,
      chunk_hashes: [],
      deleted: false,
    });
  }
  let seq = 10;
  const deleted: string[] = [];
  const activities: ActivityInput[] = [];
  const transport = {
    headBlob: () => Promise.resolve(true),
    putBlob: async () => {},
    commit: () => {
      seq++;
      return Promise.resolve({ kind: "ack", seq, version: seq });
    },
  };
  return {
    vault,
    deleted,
    activities,
    deps: {
      vault: { adapter: vault.adapter },
      state,
      keys,
      transport: transport as never,
      onConflict: () => {},
      onConflictFileDeleted: (p: string) => deleted.push(p),
      deviceName: "Laptop A",
      recordActivity: (input: ActivityInput) => activities.push(input),
    },
  };
}

const textOf = (vault: FakeVault, p: string) => new TextDecoder().decode(vault.files.get(p)!);

Deno.test("conflict-actions - remove-conflict re-checks content and records removed conflict", async () => {
  const drifted = await makeDeps(CONFLICT_MINE, "original", "changed");
  await assertRejects(
    () => resolveConflictRow(makeRow(CONFLICT_MINE, true), "remove-conflict", drifted.deps),
    Error,
    "changed",
  );
  assertEquals(drifted.vault.fileExists(CONFLICT_MINE), true);
  assertEquals(drifted.deleted, []);
  assertEquals(drifted.activities, []);

  const matched = await makeDeps(CONFLICT_MINE, "same\n", "same\r\n");
  const kept = await resolveConflictRow(
    { ...makeRow(CONFLICT_MINE, true), sameContent: true },
    "remove-conflict",
    matched.deps,
  );
  assertEquals(kept, null);
  assertEquals(matched.vault.fileExists(CONFLICT_MINE), false);
  assertEquals(textOf(matched.vault, PATH), "same\n");
  assertEquals(matched.deleted, [CONFLICT_MINE]);
  assertEquals(matched.activities, [{ path: PATH, kind: "resolved", label: "removed conflict" }]);
});

Deno.test("conflict-actions - keep-original rejects when original is missing on disk", async () => {
  for (const [conflictPath, isMine] of [[CONFLICT_MINE, true], [CONFLICT_THEIRS, false]] as const) {
    const fx = await makeDeps(conflictPath, null, "conflict body");
    const row = makeRow(conflictPath, isMine);
    await assertRejects(
      () => resolveConflictRow(row, keepActions(row).original, fx.deps),
      Error,
      "keep-conflict",
    );
    assertEquals(fx.vault.fileExists(conflictPath), true);
    assertEquals(fx.deleted, []);
    assertEquals(fx.activities, []);
  }
});

Deno.test("conflict-actions - keep-original and keep-conflict respect conflictFileIsMine inversion and record labels", async () => {
  // conflictFileIsMine = true: keepActions.original is keep-theirs, keepActions.conflict is keep-mine
  const mineOrig = await makeDeps(CONFLICT_MINE, "orig body", "conf body");
  const mineRow = makeRow(CONFLICT_MINE, true);
  await resolveConflictRow(mineRow, keepActions(mineRow).original, mineOrig.deps);
  assertEquals(textOf(mineOrig.vault, PATH), "orig body");
  assertEquals(mineOrig.vault.fileExists(CONFLICT_MINE), false);
  assertEquals(mineOrig.activities, [{ path: PATH, kind: "resolved", label: "kept original" }]);

  const mineConf = await makeDeps(CONFLICT_MINE, "orig body", "conf body");
  await resolveConflictRow(mineRow, keepActions(mineRow).conflict, mineConf.deps);
  assertEquals(textOf(mineConf.vault, PATH), "conf body");
  assertEquals(mineConf.vault.fileExists(CONFLICT_MINE), false);
  assertEquals(mineConf.activities, [{ path: PATH, kind: "resolved", label: "kept conflict" }]);

  // conflictFileIsMine = false: keepActions.original is keep-mine, keepActions.conflict is keep-theirs
  const theirsOrig = await makeDeps(CONFLICT_THEIRS, "orig body", "conf body");
  const theirsRow = makeRow(CONFLICT_THEIRS, false);
  await resolveConflictRow(theirsRow, keepActions(theirsRow).original, theirsOrig.deps);
  assertEquals(textOf(theirsOrig.vault, PATH), "orig body");
  assertEquals(theirsOrig.vault.fileExists(CONFLICT_THEIRS), false);
  assertEquals(theirsOrig.activities, [{ path: PATH, kind: "resolved", label: "kept original" }]);

  const theirsConf = await makeDeps(CONFLICT_THEIRS, "orig body", "conf body");
  await resolveConflictRow(theirsRow, keepActions(theirsRow).conflict, theirsConf.deps);
  assertEquals(textOf(theirsConf.vault, PATH), "conf body");
  assertEquals(theirsConf.vault.fileExists(CONFLICT_THEIRS), false);
  assertEquals(theirsConf.activities, [{ path: PATH, kind: "resolved", label: "kept conflict" }]);
});

Deno.test("conflict-actions - keep-both returns keptPath and records kept both", async () => {
  const fx = await makeDeps(CONFLICT_THEIRS, "orig body", "conf body");
  const keptPath = await resolveConflictRow(
    makeRow(CONFLICT_THEIRS, false),
    "keep-both",
    fx.deps,
  );
  assertEquals(keptPath, "notes/plan (kept conflict).md");
  assertEquals(textOf(fx.vault, PATH), "orig body");
  assertEquals(textOf(fx.vault, "notes/plan (kept conflict).md"), "conf body");
  assertEquals(fx.vault.fileExists(CONFLICT_THEIRS), false);
  assertEquals(fx.deleted, [CONFLICT_THEIRS]);
  assertEquals(fx.activities, [{ path: PATH, kind: "resolved", label: "kept both" }]);
});
