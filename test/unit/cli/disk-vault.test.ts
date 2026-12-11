import { DiskVault, listTwinFilesSync } from "../../../cli/disk-vault.ts";
import { atomicWriteBinary } from "../../../plugin/plumbing/atomic-write.ts";
import { ConflictHandler } from "../../../plugin/sync/conflict-handler.ts";
import { countConflictFiles } from "../../../plugin/sync/conflict-list.ts";
import { enumerateDisk } from "../../../plugin/sync/enumerate-disk.ts";
import { Transport } from "../../../plugin/sync/transport.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function makeDirs(): Promise<{ twinDir: string; stateDir: string; cleanup: () => void }> {
  const twinDir = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-twin-" }));
  const stateDir = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-state-" }));
  return {
    twinDir,
    stateDir,
    cleanup: () => {
      Deno.removeSync(twinDir, { recursive: true });
      Deno.removeSync(stateDir, { recursive: true });
    },
  };
}

Deno.test("DiskVault - write and read round trip", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    const bytes = enc.encode("# hello");
    await v.adapter.writeBinary("notes/a.md", bytes);
    assertEquals(dec.decode(await v.adapter.readBinary("notes/a.md")), "# hello");
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - mtime round trips at exact milliseconds", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    const mtime = 1733999999123;
    await v.adapter.writeBinary("a.md", enc.encode("x"), { mtime });
    const stat = await v.adapter.stat("a.md");
    assertEquals(stat?.mtime, mtime);
    assertEquals(stat?.size, 1);
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - stat returns null for a missing path", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    assertEquals(await v.adapter.stat("gone.md"), null);
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - exists is true for files and folders, false for missing", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    await v.adapter.writeBinary("notes/a.md", enc.encode("x"));
    assert(await v.adapter.exists("notes/a.md"));
    assert(await v.adapter.exists("notes"));
    assert(!await v.adapter.exists("nope"));
    assert(!await v.adapter.exists("notes/nope.md"));
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - remove deletes the file", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    await v.adapter.writeBinary("a.md", enc.encode("x"));
    await v.adapter.remove("a.md");
    assert(!await v.adapter.exists("a.md"));
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - rename moves the bytes", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    await v.adapter.writeBinary("old.md", enc.encode("body"));
    await v.adapter.writeBinary("new/deep/.keep", enc.encode(""));
    await v.adapter.rename("old.md", "new/deep/new.md");
    assert(!await v.adapter.exists("old.md"));
    assertEquals(dec.decode(await v.adapter.readBinary("new/deep/new.md")), "body");
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - list drives enumerateDisk to the full file set", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    await v.adapter.writeBinary("d.md", enc.encode("d"));
    await v.adapter.writeBinary("a/b/c.md", enc.encode("c"));
    await v.adapter.writeBinary("sub/e/f.md", enc.encode("f"));
    const root = await v.adapter.list("");
    assertEquals({ files: root.files, folders: root.folders.sort() }, {
      files: ["d.md"],
      folders: ["a", "sub"],
    });
    assertEquals(await v.adapter.list("sub"), { files: [], folders: ["sub/e"] });
    const found = new Set<string>();
    await enumerateDisk(v, "", found, {});
    assertEquals(
      [...found].sort(),
      ["a/b/c.md", "d.md", "sub/e/f.md"].sort(),
    );
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - list skips symlink entries", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    await v.adapter.writeBinary("real.md", enc.encode("r"));
    await Deno.symlink("real.md", `${d.twinDir}/link.md`);
    const found = new Set<string>();
    await enumerateDisk(v, "", found, {});
    assertEquals([...found], ["real.md"]);
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - getAllLoadedFiles lists twin files, skips symlinks and .obsidian, and drives ConflictHandler.getConflictCount", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    await v.adapter.writeBinary("a.md", enc.encode("x"));
    await v.adapter.writeBinary("sub/b.md", enc.encode("y"));
    const conflictPath = "sub/b (conflict Phone 2026-01-01 120000).md";
    await v.adapter.writeBinary(conflictPath, enc.encode("conflict"));
    await v.adapter.writeBinary(".obsidian/plugins/geode/data.json", enc.encode("{}"));
    await Deno.symlink(
      "a.md",
      `${d.twinDir}/link (conflict Phone 2026-01-01 120000).md`,
    );

    const files = v.getAllLoadedFiles().map((f) => f.path).sort();
    assertEquals(files, ["a.md", conflictPath, "sub/b.md"]);
    assertEquals(countConflictFiles(v.getAllLoadedFiles()), 1);

    const handler = new ConflictHandler({
      vault: v as unknown as ConstructorParameters<typeof ConflictHandler>[0]["vault"],
      vaultId: "v1",
      getDeviceName: () => "twin",
      deviceId: "d1",
      transport: new Transport(),
      getState: () => null,
      getKeys: () => null,
      onStatusUpdate: null,
      versionCache: new Map(),
      localEditPaths: new Set(),
      suppressSelfWrite: () => {},
      pendingRenameTarget: () => undefined,
      files: () => v.getAllLoadedFiles(),
    });
    assertEquals(handler.getConflictCount(), 1);
    await v.adapter.remove(conflictPath);
    assertEquals(handler.getConflictCount(), 0);
    assertEquals(listTwinFilesSync(`${d.twinDir}/missing`), []);
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - statePath writes land in the state dir, never in the twin", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    const name = v.statePath("local-files.json");
    await v.adapter.writeBinary(name, enc.encode("{}"));
    assertEquals(await Deno.readTextFile(`${d.stateDir}/local-files.json`), "{}");
    assertEquals(dec.decode(await v.adapter.readBinary(name)), "{}");
    assert(!await v.adapter.exists("local-files.json"));
    let twinEntries = 0;
    for await (const _ of Deno.readDir(d.twinDir)) twinEntries++;
    assertEquals(twinEntries, 0);
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - rejects traversal, absolute paths and control chars", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    await assertRejects(() => v.adapter.readBinary("../x"));
    await assertRejects(() => v.adapter.readBinary("a/../../x"));
    await assertRejects(() => v.adapter.readBinary("/abs/path"));
    await assertRejects(() => v.adapter.writeBinary("a\x00b", enc.encode("x")));
    await assertRejects(() => v.adapter.writeBinary("a\nb", enc.encode("x")));
    await assertRejects(() => v.adapter.stat("../x"));
    await assertRejects(() => v.adapter.remove("/abs/path"));
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - a symlink out of the twin fails reads and writes", async () => {
  const d = await makeDirs();
  try {
    const outside = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-out-" }));
    await Deno.writeTextFile(`${outside}/secret.md`, "secret");
    await Deno.symlink(`${outside}/secret.md`, `${d.twinDir}/link.md`);
    const v = new DiskVault(d.twinDir, d.stateDir);
    await assertRejects(() => v.adapter.readBinary("link.md"));
    await assertRejects(() => v.adapter.writeBinary("link.md", enc.encode("x")));
    assertEquals(await Deno.readTextFile(`${outside}/secret.md`), "secret");
    Deno.removeSync(outside, { recursive: true });
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - a dangling symlink cannot redirect a write outside the twin", async () => {
  const d = await makeDirs();
  try {
    const outside = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-out-" }));
    await Deno.symlink(`${outside}/created.md`, `${d.twinDir}/dangle.md`);
    const v = new DiskVault(d.twinDir, d.stateDir);
    await assertRejects(() => v.adapter.writeBinary("dangle.md", enc.encode("x")));
    assertThrows(() => Deno.statSync(`${outside}/created.md`), Deno.errors.NotFound);
    Deno.removeSync(outside, { recursive: true });
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - rejects empty twin and state paths", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    await assertRejects(() => v.adapter.remove(""));
    await assertRejects(() => v.adapter.writeBinary("", enc.encode("x")));
    await assertRejects(() => v.adapter.remove(v.statePath("")));
    await assertRejects(() => v.adapter.writeBinary(v.statePath(""), enc.encode("x")));
    assert(await Deno.stat(d.twinDir));
    assert(await Deno.stat(d.stateDir));
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - NotADirectory counts as missing for stat and exists", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    await v.adapter.writeBinary("reg.md", enc.encode("x"));
    assertEquals(await v.adapter.stat("reg.md/child.md"), null);
    assert(!await v.adapter.exists("reg.md/child.md"));
    await assertRejects(() => v.adapter.writeBinary("reg.md/child.md", enc.encode("x")));
    assertThrows(() => Deno.statSync(`${d.twinDir}/reg.md/child.md`), Deno.errors.NotADirectory);
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - statePath rejects traversal and control chars", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    await assertRejects(() => v.adapter.remove(v.statePath("../x")));
    await assertRejects(() => v.adapter.writeBinary(v.statePath("a\nb"), enc.encode("x")));
    await assertRejects(() => v.adapter.stat(v.statePath("/abs")));
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - an atomic state write lands in the state dir only", async () => {
  const d = await makeDirs();
  try {
    const v = new DiskVault(d.twinDir, d.stateDir);
    await atomicWriteBinary(v.adapter, v.statePath("s.json"), enc.encode("{}"));
    assertEquals(await Deno.readTextFile(`${d.stateDir}/s.json`), "{}");
    assertThrows(() => Deno.statSync(`${d.stateDir}/s.json.tmp`), Deno.errors.NotFound);
    let twinEntries = 0;
    for await (const _ of Deno.readDir(d.twinDir)) twinEntries++;
    assertEquals(twinEntries, 0);
  } finally {
    d.cleanup();
  }
});

Deno.test("DiskVault - a symlink to a sibling of the twin is rejected", async () => {
  const d = await makeDirs();
  try {
    const sibling = `${d.twinDir}-evil`;
    await Deno.mkdir(sibling);
    await Deno.symlink(sibling, `${d.twinDir}/link`);
    const v = new DiskVault(d.twinDir, d.stateDir);
    await assertRejects(() => v.adapter.writeBinary("link/x.md", enc.encode("x")));
    assertThrows(() => Deno.statSync(`${sibling}/x.md`), Deno.errors.NotFound);
    Deno.removeSync(sibling, { recursive: true });
  } finally {
    d.cleanup();
  }
});
