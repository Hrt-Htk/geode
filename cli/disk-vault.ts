import type { Vault } from "../plugin/sync/vault-io.ts";

const STATE_PREFIX = "\x00";

type TwinAdapter = {
  readBinary(path: string): Promise<Uint8Array>;
  writeBinary(path: string, data: Uint8Array, opts?: { mtime?: number }): Promise<void>;
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<{ size: number; mtime: number } | null>;
  list(dir: string): Promise<{ files: string[]; folders: string[] }>;
};

export function listTwinFilesSync(
  twinDir: string,
  configDir = ".obsidian",
): Array<{ path: string }> {
  const out: Array<{ path: string }> = [];
  const walk = (absDir: string, prefix: string): void => {
    let entries: Iterable<Deno.DirEntry>;
    try {
      entries = Deno.readDirSync(absDir);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymlink) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory) {
        if (rel !== configDir) walk(`${absDir}/${entry.name}`, rel);
      } else if (entry.isFile) {
        out.push({ path: rel });
      }
    }
  };
  walk(twinDir, "");
  return out;
}

export class DiskVault implements Vault {
  readonly configDir = ".obsidian";
  private readonly twinRoot: string;

  constructor(
    private readonly twinDir: string,
    private readonly stateDir: string,
  ) {
    this.twinRoot = Deno.realPathSync(twinDir);
  }

  readonly adapter: TwinAdapter = {
    readBinary: (path) => this.read(path),
    writeBinary: (path, data, opts) => this.write(path, data, opts?.mtime),
    remove: (path) => this.removeFile(path),
    rename: (from, to) => this.move(from, to),
    exists: async (path) => (await this.stat(path)) !== null,
    stat: (path) => this.stat(path),
    list: (dir) => this.list(dir),
  };

  getAllLoadedFiles(): Array<{ path: string }> {
    return listTwinFilesSync(this.twinDir, this.configDir);
  }

  on(_name: string, _callback: (...args: unknown[]) => void): void {}

  off(_name: string, _callback: (...args: unknown[]) => void): void {}

  statePath(name: string): string {
    return STATE_PREFIX + name;
  }

  private async read(path: string): Promise<Uint8Array> {
    return await Deno.readFile(this.resolve(path));
  }

  private async removeFile(path: string): Promise<void> {
    await Deno.remove(this.resolve(path));
  }

  private async move(from: string, to: string): Promise<void> {
    await Deno.rename(this.resolve(from), this.resolve(to));
  }

  private async write(path: string, data: Uint8Array, mtime?: number): Promise<void> {
    const full = this.resolve(path);
    await Deno.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await Deno.writeFile(full, data);
    if (mtime !== undefined) await Deno.utime(full, new Date(mtime), new Date(mtime));
  }

  private async stat(path: string): Promise<{ size: number; mtime: number } | null> {
    try {
      const info = await Deno.stat(this.resolve(path));
      return { size: info.size, mtime: info.mtime?.getTime() ?? 0 };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  private async list(dir: string): Promise<{ files: string[]; folders: string[] }> {
    const full = dir === "" ? this.twinDir : this.resolve(dir);
    const files: string[] = [];
    const folders: string[] = [];
    for await (const entry of Deno.readDir(full)) {
      if (entry.isSymlink) continue;
      const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory) folders.push(rel);
      else files.push(rel);
    }
    return { files, folders };
  }

  private resolve(rel: string): string {
    if (rel.startsWith(STATE_PREFIX)) {
      const name = rel.slice(STATE_PREFIX.length);
      this.checkRel(name);
      return `${this.stateDir}/${name}`;
    }
    this.checkRel(rel);
    const full = `${this.twinDir}/${rel}`;
    let ancestor = full;
    for (;;) {
      try {
        Deno.lstatSync(ancestor);
        break;
      } catch (error) {
        if (!isMissing(error)) throw error;
        const parent = ancestor.slice(0, ancestor.lastIndexOf("/"));
        if (parent.length <= this.twinDir.length) {
          ancestor = this.twinDir;
          break;
        }
        ancestor = parent;
      }
    }
    const real = Deno.realPathSync(ancestor);
    if (real !== this.twinRoot && !real.startsWith(`${this.twinRoot}/`)) {
      throw new Error(`DiskVault: path escapes the twin: ${rel}`);
    }
    try {
      if (Deno.lstatSync(full).isSymlink) {
        throw new Error(`DiskVault: symlink is out of scope: ${rel}`);
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return full;
  }

  private checkRel(rel: string): void {
    if (
      !rel || rel.startsWith("/") || rel.split("/").includes("..") ||
      [...rel].some((c) => c <= "\u001f")
    ) {
      throw new Error(`DiskVault: unsafe path: ${JSON.stringify(rel)}`);
    }
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound || error instanceof Deno.errors.NotADirectory;
}
