import { assertEquals } from "@std/assert";
import { type ConflictCountHost, wireConflictCount } from "../../../plugin/ui/conflict-count.ts";
import { FakeVault } from "../../two-vault-driver.ts";

// #116: wireConflictCount defers vault event registration and initial count to
// workspace.onLayoutReady so Obsidian's startup file scan does not recount O(N^2).

function makeHost(onLayoutReady: (cb: () => void) => void) {
  const vault = new FakeVault();
  let recounts = 0;
  const origGetAll = vault.getAllLoadedFiles.bind(vault);
  vault.getAllLoadedFiles = () => {
    recounts++;
    return origGetAll();
  };

  const counts: number[] = [];
  const registered: unknown[] = [];
  const cleanups: Array<() => void> = [];

  const host: ConflictCountHost = {
    app: {
      vault,
      workspace: { onLayoutReady },
    },
    statusBar: {
      updateConflicts: (n: number) => counts.push(n),
    },
    registerEvent: (ref: unknown) => registered.push(ref),
    register: (cb: () => void) => cleanups.push(cb),
  };

  return {
    vault,
    host,
    getRecounts: () => recounts,
    counts,
    registered,
    dispose: () => cleanups.forEach((fn) => fn()),
  };
}

Deno.test("wireConflictCount ignores startup creates before layout ready, counts once at ready, then tracks live events", async () => {
  const readyCallbacks: Array<() => void> = [];
  const { vault, host, getRecounts, counts } = makeHost((cb) => readyCallbacks.push(cb));

  wireConflictCount(host);

  assertEquals(getRecounts(), 0, "no recount immediately in onload before layout ready");
  assertEquals(counts, []);

  // Simulate Obsidian's initial file scan firing create for N files before layout ready.
  for (let i = 0; i < 10; i++) {
    vault.write(`Notes/note-${i}.md`, `content ${i}`);
  }
  vault.write("Notes/a (conflict Laptop 2026-10-12 140205).md", "conflict");

  assertEquals(getRecounts(), 0, "initial create storm before layout ready triggers no recount");
  assertEquals(counts, []);

  // Layout becomes ready: single initial recount runs.
  for (const cb of readyCallbacks) cb();
  assertEquals(getRecounts(), 1, "layout ready triggers exactly one initial count");
  assertEquals(counts, [1]);

  // Subsequent live create/rename/delete events keep the count updated.
  vault.write("Notes/b (conflict Phone 2026-10-12 140205).md", "conflict 2");
  assertEquals(getRecounts(), 2);
  assertEquals(counts, [1, 2]);

  vault.rename(
    "Notes/b (conflict Phone 2026-10-12 140205).md",
    "Notes/b (kept conflict).md",
  );
  assertEquals(getRecounts(), 3);
  assertEquals(counts, [1, 2, 1]);

  await vault.delete("Notes/a (conflict Laptop 2026-10-12 140205).md");
  assertEquals(getRecounts(), 4);
  assertEquals(counts, [1, 2, 1, 0]);
});

Deno.test("wireConflictCount counts immediately when workspace layout is already ready", () => {
  const { vault, host, getRecounts, counts } = makeHost((cb) => cb());
  vault.write("Notes/a (conflict Laptop 2026-10-12 140205).md", "conflict");

  wireConflictCount(host);

  assertEquals(getRecounts(), 1);
  assertEquals(counts, [1]);

  vault.write("Notes/b (conflict Phone 2026-10-12 140205).md", "conflict 2");
  assertEquals(getRecounts(), 2);
  assertEquals(counts, [1, 2]);
});

Deno.test("wireConflictCount skips wiring if plugin unloads before layout ready", () => {
  const readyCallbacks: Array<() => void> = [];
  const { host, getRecounts, counts, registered, dispose } = makeHost((cb) =>
    readyCallbacks.push(cb)
  );

  wireConflictCount(host);
  dispose();
  for (const cb of readyCallbacks) cb();

  assertEquals(getRecounts(), 0);
  assertEquals(counts, []);
  assertEquals(registered.length, 0);
});
