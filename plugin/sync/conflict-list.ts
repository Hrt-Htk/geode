// #432: the conflicts list model, obsidian-free: original-path recovery from
// the generated conflict name, type detection, kept-copy naming, path search,
// row labels. The conflict file is attributed to its creator (the device that
// made the losing edit: from the name when present, else the server head's
// device, else "Another device"); the original to the device and time of the
// version the server holds. Keep mine / Keep theirs then map to the right side
// on BOTH the creating and the receiving device (on the receiver they invert).

import { blake3Hex } from "../../core/hash.ts";
import { normalizeForHash } from "../../core/normalize.ts";
import {
  conflictDeviceLabel,
  conflictDeviceName,
  isConflictPath,
  originalPathOf,
  splitExt,
} from "./conflicts.ts";
import type { ActivityEntry } from "./activity-log.ts";
import { isRejoinBackupPath } from "../plumbing/settings-types.ts";
import type { StateDB } from "../plumbing/state.ts";
import type { Transport } from "./transport.ts";

export type ConflictType = "note" | "image" | "pdf" | "other";

type FileStat = { size: number; mtime: number };

export interface ConflictSide {
  device: string;
  /** ms epoch; null when unknown. */
  time: number | null;
  /** bytes; shown for binary rows only. */
  size: number | null;
  /** True while the server lookup for this side's device and time is pending. */
  loading?: boolean;
}

export interface ConflictRow {
  /** The original file path. */
  path: string;
  /** The generated conflict file. */
  conflictPath: string;
  type: ConflictType;
  /** The conflict file holds this device's own version (else it arrived from another device). */
  conflictFileIsMine: boolean;
  /** Both sides hold the same content, so there is nothing to choose between them. */
  sameContent: boolean;
  mine: ConflictSide;
  theirs: ConflictSide;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]);
const REMOTE_FALLBACK = "Another device";

export function conflictType(path: string): ConflictType {
  const ext = splitExt(path).ext.toLowerCase();
  if (ext === ".md") return "note";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (ext === ".pdf") return "pdf";
  return "other";
}

export function typeLabel(type: ConflictType): string {
  switch (type) {
    case "note":
      return "NOTE";
    case "image":
      return "IMAGE";
    case "pdf":
      return "PDF";
    default:
      return "FILE";
  }
}

/** Keep both renames the conflict file beside the original: "a.md" → "a (kept conflict).md". */
export function keptConflictPath(originalPath: string): string {
  const { stem, ext } = splitExt(originalPath);
  return `${stem} (kept conflict)${ext}`;
}

/** How many open conflict files are in the vault (the same list the modal
 * shows), on any device. The single source of truth for the conflict badge. */
export function countConflictFiles(files: Array<{ path: string }>): number {
  let n = 0;
  for (const file of files) {
    // #701: a conflict copy the rejoin set aside in the backup folder is history, not
    // an open conflict: the folder never syncs and nothing acts on it.
    if (isRejoinBackupPath(file.path)) continue;
    if (isConflictPath(file.path) && originalPathOf(file.path) !== null) n++;
  }
  return n;
}

export function filterConflictRows(rows: ConflictRow[], query: string): ConflictRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((r) => r.path.toLowerCase().includes(q));
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface LocalConflictRowsDeps {
  /** All user files (notes + attachments), as the debug pane's scan uses. */
  files: () => Array<{ path: string }>;
  stat: (path: string) => Promise<FileStat>;
  /** The file's bytes, for the same-content check. */
  read: (path: string) => Promise<Uint8Array>;
  /** This device's display name. */
  deviceName: string;
}

export interface ConflictEnrichDeps {
  state: StateDB;
  transport: Transport;
  /** This device's display name. */
  deviceName: string;
  /** This device's id, for old-format conflict files without an embedded name. */
  deviceId: string;
  /** The #431 activity index: the original path's conflict entry names the remote side. */
  activity: Map<string, ActivityEntry>;
  /** Resolves the deviceId→name map; null on failure. */
  remoteNames: () => Promise<Map<string, string> | null>;
}

/** Whether the conflict file holds this device's own content (mine) vs another
 * device's (theirs). The embedded device name is authoritative; old-format
 * files without one fall back to the server head's device id. */
export function conflictFileIsMine(
  conflictPath: string,
  deviceName: string,
  creatorDeviceId: string | null,
  ownDeviceId: string,
): boolean {
  const fromName = conflictDeviceName(conflictPath);
  if (fromName !== null) return fromName === conflictDeviceLabel(deviceName);
  return creatorDeviceId !== null && creatorDeviceId === ownDeviceId;
}

/** One row per open conflict file found on disk, built without waiting on the server. */
export async function buildConflictRows(deps: LocalConflictRowsDeps): Promise<ConflictRow[]> {
  const rows: ConflictRow[] = [];
  for (const file of deps.files()) {
    if (isRejoinBackupPath(file.path)) continue; // #701: set aside, never an open conflict
    if (!isConflictPath(file.path)) continue;
    const path = originalPathOf(file.path);
    if (!path) continue;
    const fromName = conflictDeviceName(file.path);
    const type = conflictType(path);
    const [originalStat, conflictStat, sameContent] = await Promise.all([
      statOrNull(deps.stat, path),
      statOrNull(deps.stat, file.path),
      type === "note" ? sameContentHolds(deps.read, path, file.path) : false,
    ]);
    const isMine = fromName !== null ? fromName === conflictDeviceLabel(deps.deviceName) : false;
    const conflictCard = side(fromName ?? REMOTE_FALLBACK, conflictStat, fromName === null);
    const originalCard = side(REMOTE_FALLBACK, originalStat, true);
    rows.push({
      path,
      conflictPath: file.path,
      type,
      conflictFileIsMine: isMine,
      sameContent,
      mine: isMine ? conflictCard : originalCard,
      theirs: isMine ? originalCard : conflictCard,
    });
  }
  rows.sort((a, b) => a.path.localeCompare(b.path));
  return rows;
}

function resolveCreator(
  fromName: string | null,
  result: ServerHeadResult | null,
  names: Map<string, string> | null,
): { id: string | null; name: string } {
  if (fromName !== null) return { id: null, name: fromName };
  const id = result?.kind === "ok" ? result.head?.deviceId ?? null : null;
  return { id, name: (id ? names?.get(id) : undefined) ?? REMOTE_FALLBACK };
}

/** Resolve server-side device names and head write times for one conflict row.
 * Failures and timeouts fall back to "Another device" and clear loading. */
export async function enrichConflictRow(
  row: ConflictRow,
  deps: ConflictEnrichDeps,
): Promise<ConflictRow> {
  const fromName = conflictDeviceName(row.conflictPath);
  const [originalResult, creatorResult, names] = await Promise.all([
    serverHead(deps, row.path),
    fromName === null ? serverHead(deps, row.conflictPath) : Promise.resolve(null),
    deps.remoteNames().catch(() => null),
  ]);
  const creator = resolveCreator(fromName, creatorResult, names);
  const isMine = conflictFileIsMine(row.conflictPath, deps.deviceName, creator.id, deps.deviceId);
  const prevOrig = row.conflictFileIsMine ? row.theirs : row.mine;
  const prevConf = row.conflictFileIsMine ? row.mine : row.theirs;
  const conflictCard: ConflictSide = {
    device: creator.name,
    time: prevConf.time,
    size: prevConf.size,
  };
  const origHeadTime = originalResult.kind === "ok" ? originalResult.head?.time : undefined;
  const originalCard: ConflictSide = {
    device: originalDeviceName(deps, names, row.path, originalResult, isMine),
    time: origHeadTime ?? prevOrig.time,
    size: prevOrig.size,
  };
  return {
    ...row,
    conflictFileIsMine: isMine,
    mine: isMine ? conflictCard : originalCard,
    theirs: isMine ? originalCard : conflictCard,
  };
}

/** Whether both files hold the same bytes, hashed as the commit path hashes them
 * (markdown line endings normalized). An unreadable side is never assumed equal.
 * The original's path normalizes both: an old-format conflict name may lack the
 * extension. */
export async function sameContentHolds(
  read: (path: string) => Promise<Uint8Array>,
  path: string,
  conflictPath: string,
): Promise<boolean> {
  try {
    const [original, conflict] = await Promise.all([read(path), read(conflictPath)]);
    return blake3Hex(normalizeForHash(path, original)) ===
      blake3Hex(normalizeForHash(path, conflict));
  } catch {
    return false;
  }
}

type ServerHeadResult =
  | { kind: "ok"; head: { deviceId: string; time: number } | null }
  | { kind: "failed" };

/** A failed stat is not fatal: the row keeps its label, with an unknown size. */
function statOrNull(
  stat: (path: string) => Promise<FileStat>,
  path: string,
): Promise<FileStat | null> {
  return stat(path).catch(() => null);
}

function side(
  device: string,
  stat: FileStat | null,
  loading?: boolean,
): ConflictSide {
  return {
    device,
    time: stat?.mtime ?? null,
    size: stat?.size ?? null,
    ...(loading ? { loading: true } : {}),
  };
}

/** The device that wrote the version the original holds: the head version's
 * device (our own display name for our own write), or, without a head, this
 * device's copy or the conflict's other side; server failure falls back to "Another device". */
function originalDeviceName(
  deps: ConflictEnrichDeps,
  names: Map<string, string> | null,
  path: string,
  result: ServerHeadResult,
  conflictFileIsMine: boolean,
): string {
  if (result.kind === "failed") return REMOTE_FALLBACK;
  if (!result.head) {
    return conflictFileIsMine ? otherDeviceName(deps, names, path) : ownName(deps);
  }
  if (result.head.deviceId === deps.deviceId) return ownName(deps);
  return names?.get(result.head.deviceId) ?? REMOTE_FALLBACK;
}

function ownName(deps: Pick<ConflictEnrichDeps, "deviceName">): string {
  return deps.deviceName.trim() || "This device";
}

/** The last named remote side of a path, from the activity log. */
function otherDeviceName(
  deps: ConflictEnrichDeps,
  names: Map<string, string> | null,
  path: string,
): string {
  const entry = deps.activity.get(path);
  const deviceId = entry?.kind === "conflict" ? entry.deviceId : null;
  return (deviceId ? names?.get(deviceId) : undefined) ?? REMOTE_FALLBACK;
}

/** The device and write time of the version at `path` this device last saw. */
async function serverHead(deps: ConflictEnrichDeps, path: string): Promise<ServerHeadResult> {
  const row = deps.state.getLocalFile(path);
  if (!row || row.deleted) return { kind: "ok", head: null };
  try {
    const chain = await deps.transport.getVersionChain(row.path_hash, row.last_seen_version);
    const head = chain[0];
    return { kind: "ok", head: head ? { deviceId: head.device_id, time: head.created_at } : null };
  } catch {
    return { kind: "failed" };
  }
}
