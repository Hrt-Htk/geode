import type { VaultKeys } from "../../core/crypto.ts";
import type { ActivityInput } from "../sync/activity-log.ts";
import type { ConflictRow } from "../sync/conflict-list.ts";
import {
  assertStillSameContent,
  executeResolution,
  planResolution,
  type ResolutionAction,
  type ResolveDeps,
} from "../sync/conflict-resolve.ts";
import type { Transport } from "../sync/transport.ts";
import { keepSide, resolutionWords } from "../ui/conflict-review-view.ts";
import type { StateDB } from "./state.ts";

export interface ResolveConflictRowDeps {
  vault: ResolveDeps["vault"];
  state: StateDB;
  keys: VaultKeys;
  transport: Transport;
  onConflict: ResolveDeps["onConflict"];
  onConflictFileDeleted: ResolveDeps["onConflictFileDeleted"];
  deviceName: string;
  recordActivity?: (input: ActivityInput) => void;
}

export async function resolveConflictRow(
  row: ConflictRow,
  action: ResolutionAction,
  deps: ResolveConflictRowDeps,
): Promise<string | null> {
  if (
    (action === "keep-mine" || action === "keep-theirs") &&
    keepSide(row, action) === "original" &&
    !(await deps.vault.adapter.exists(row.path))
  ) {
    throw new Error(
      `original file is missing: ${row.path} (use keep-conflict or keep-both)`,
    );
  }
  if (action === "remove-conflict") {
    await assertStillSameContent(row, (p) => deps.vault.adapter.readBinary(p));
  }
  const keptPath = await executeResolution(planResolution(row, action), deps);
  deps.recordActivity?.({
    path: row.path,
    kind: "resolved",
    label: resolutionWords(row, action),
  });
  return keptPath;
}
