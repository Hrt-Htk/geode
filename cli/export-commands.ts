// #151: geode export: lock-free decrypted plaintext copy of the vault heads.

import { formatError } from "../plugin/plumbing/log.ts";
import { exportDecryptedVault } from "../plugin/sync/recovery.ts";
import type { CliCommand } from "./commands.ts";
import { DiskVault } from "./disk-vault.ts";
import { type BaseCmd, type CliIo, resolveReadContext } from "./runtime.ts";

export type ExportCmd = BaseCmd & {
  kind: "export";
  target: string;
  passphraseFile?: string;
};

export function parseExportCommand(
  _kind: CliCommand["kind"],
  rest: string[],
  parsed: Record<string, unknown>,
  base: BaseCmd,
): ExportCmd {
  return {
    kind: "export",
    ...base,
    target: rest[0],
    passphraseFile: parsed["passphrase-file"] as string | undefined,
  };
}

const isMissing = (error: unknown) => error instanceof Deno.errors.NotFound;

type ResolvedPath = { real: string; rest: string[] };

function splitLast(path: string): [string, string] {
  const cut = path.lastIndexOf("/");
  if (cut < 0) return [".", path];
  if (cut === 0) return ["/", path.slice(1)];
  return [path.slice(0, cut), path.slice(cut + 1)];
}

function resolveDeep(path: string): ResolvedPath {
  const rest: string[] = [];
  let current = path;
  for (;;) {
    try {
      return { real: Deno.realPathSync(current), rest };
    } catch (error) {
      if (!isMissing(error)) throw error;
      const [parent, segment] = splitLast(current);
      if (parent === current) throw error;
      rest.unshift(segment);
      current = parent;
    }
  }
}

function fullOf(resolved: ResolvedPath): string {
  if (resolved.rest.length === 0) return resolved.real;
  const base = resolved.real === "/" ? "" : resolved.real;
  return `${base}/${resolved.rest.join("/")}`;
}

function targetRefusal(cmd: ExportCmd): string | null {
  const targetFull = fullOf(resolveDeep(cmd.target));
  for (
    const [label, dir, flag] of [
      ["twin", cmd.twinDir, "--twin"],
      ["state", cmd.stateDir, "--state-dir"],
    ] as const
  ) {
    const parentFull = fullOf(resolveDeep(dir));
    if (targetFull === parentFull || targetFull.startsWith(`${parentFull}/`)) {
      return `export refused: target lies inside the ${label} folder ${dir}; pass ${flag}`;
    }
  }
  let info: Deno.FileInfo;
  try {
    info = Deno.statSync(cmd.target);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (!info.isDirectory) {
    return `export refused: target exists and is not a folder: ${cmd.target}`;
  }
  for (const _entry of Deno.readDirSync(cmd.target)) {
    return `export refused: target folder is not empty: ${cmd.target}`;
  }
  return null;
}

export async function runExport(cmd: ExportCmd, io: CliIo): Promise<number> {
  try {
    const refusal = targetRefusal(cmd);
    if (refusal !== null) {
      io.stderr(`${refusal}\n`);
      return 64;
    }
    const ctx = await resolveReadContext(cmd, io);
    if (typeof ctx === "number") return ctx;
    await Deno.mkdir(cmd.target, { recursive: true });
    // The confined writer: DiskVault rejects "..", absolute names, control characters
    // and symlink escapes, and creates folders as it writes.
    const writer = new DiskVault(cmd.target, cmd.target);
    const prefix = `${cmd.target.replace(/[\\/]+$/, "")}/`;
    const stats = await exportDecryptedVault(cmd.target, {
      transport: ctx.client,
      keys: ctx.keys,
      write: async (destination, bytes) => {
        await writer.adapter.writeBinary(destination.slice(prefix.length), bytes);
      },
    });
    io.stdout(`Exported ${stats.exportedFiles} file(s) to ${cmd.target}\n`);
    return 0;
  } catch (error) {
    io.stderr(`export failed: ${formatError(error)}\n`);
    return 1;
  }
}
