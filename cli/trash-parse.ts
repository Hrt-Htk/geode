// #148: argument parsing for the trash command family: list, restore, purge, retention.

import { normalizePath } from "../core/normalize.ts";
import type { BaseCmd } from "./runtime.ts";

export type TrashKind = "trash" | "trash-restore" | "trash-purge" | "trash-retention";

export type TrashCmd =
  | (BaseCmd & { kind: "trash"; passphraseFile?: string })
  | (BaseCmd & {
    kind: "trash-restore";
    paths: string[];
    all: boolean;
    passphraseFile?: string;
  })
  | (BaseCmd & {
    kind: "trash-purge";
    paths: string[];
    all: boolean;
    expired: boolean;
    adminTokenFile?: string;
    passphraseFile?: string;
  })
  | (BaseCmd & { kind: "trash-retention"; days?: number });

export function validateVaultPath(raw: string): string | null {
  const path = normalizePath(raw);
  const hasControlChar = [...path].some((c) => c.charCodeAt(0) < 0x20);
  if (path === "" || path.split("/").includes("..") || hasControlChar) return null;
  return path;
}

function parseRetention(rest: string[], base: BaseCmd): TrashCmd | string {
  if (rest.length > 1) return `unexpected argument: ${rest[1]}`;
  if (rest.length === 0) return { kind: "trash-retention", ...base };
  if (!/^\d+$/.test(rest[0])) return `invalid days: ${rest[0]}`;
  const days = Number(rest[0]);
  if (!Number.isSafeInteger(days) || days < 1) return `invalid days: ${rest[0]}`;
  return { kind: "trash-retention", ...base, days };
}

function parseBatch(
  kind: "trash-restore" | "trash-purge",
  rest: string[],
  parsed: Record<string, unknown>,
  base: BaseCmd,
): TrashCmd | string {
  const unique = new Set<string>();
  for (const raw of rest) {
    const path = validateVaultPath(raw);
    if (path === null) return `invalid path: ${raw}`;
    unique.add(path);
  }
  const paths = [...unique];
  const all = parsed["all"] === true;
  if (kind === "trash-restore") {
    if (all && paths.length > 0) return "--all takes no paths";
    if (!all && paths.length === 0) return "trash restore requires <path>... or --all";
    return {
      kind,
      ...base,
      paths,
      all,
      passphraseFile: parsed["passphrase-file"] as string | undefined,
    };
  }
  const expired = parsed["expired"] === true;
  if (Number(paths.length > 0) + Number(all) + Number(expired) !== 1) {
    return "trash purge requires exactly one of <path>..., --expired, or --all";
  }
  return {
    kind,
    ...base,
    paths,
    all,
    expired,
    adminTokenFile: parsed["admin-token-file"] as string | undefined,
    passphraseFile: parsed["passphrase-file"] as string | undefined,
  };
}

export function parseTrashCommand(
  kind: TrashKind,
  rest: string[],
  parsed: Record<string, unknown>,
  base: BaseCmd,
): TrashCmd | string {
  if (kind === "trash") {
    return rest.length > 0
      ? `unexpected argument: ${rest[0]}`
      : { kind, ...base, passphraseFile: parsed["passphrase-file"] as string | undefined };
  }
  if (kind === "trash-retention") return parseRetention(rest, base);
  return parseBatch(kind, rest, parsed, base);
}
