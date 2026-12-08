import { assertEquals } from "@std/assert";
import { createWatcher } from "../../../cli/watcher.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function withTimeout<T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> {
  let id: number;
  const timeout = new Promise<never>((_, reject) => {
    id = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(id));
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

Deno.test("watcher - burst of writes inside window triggers one scan", async () => {
  const twinDir = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-watch-" }));
  let scans = 0;
  const firstDone = deferred();
  const watcher = createWatcher({
    twinDir,
    windowMs: 80,
    scan: () => {
      scans++;
      if (scans === 1) firstDone.resolve();
      return Promise.resolve();
    },
  });
  try {
    await Deno.writeTextFile(`${twinDir}/a.md`, "1");
    await Deno.writeTextFile(`${twinDir}/b.md`, "2");
    await Deno.writeTextFile(`${twinDir}/c.md`, "3");
    await withTimeout(firstDone.promise, "burst scan");
    await sleep(200);
    assertEquals(scans, 1);
  } finally {
    await watcher.stop();
    Deno.removeSync(twinDir, { recursive: true });
  }
});

Deno.test("watcher - overlap coalesces into one rerun with maxConcurrency === 1", async () => {
  const twinDir = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-watch-" }));
  let scans = 0;
  let active = 0;
  let maxConcurrency = 0;
  const entered1 = deferred();
  const gate1 = deferred();
  const entered2 = deferred();
  const gate2 = deferred();
  const done2 = deferred();

  const watcher = createWatcher({
    twinDir,
    windowMs: 50,
    scan: async () => {
      scans++;
      const n = scans;
      active++;
      maxConcurrency = Math.max(maxConcurrency, active);
      try {
        if (n === 1) {
          entered1.resolve();
          await gate1.promise;
        } else if (n === 2) {
          entered2.resolve();
          await gate2.promise;
          done2.resolve();
        }
      } finally {
        active--;
      }
    },
  });

  try {
    await Deno.writeTextFile(`${twinDir}/one.md`, "1");
    await withTimeout(entered1.promise, "first scan start");

    // Write multiple changes while scan 1 is in flight and let the window fire into pendingRerun.
    await Deno.writeTextFile(`${twinDir}/two.md`, "2");
    await Deno.writeTextFile(`${twinDir}/three.md`, "3");
    await sleep(150);
    assertEquals(scans, 1);

    gate1.resolve();
    await withTimeout(entered2.promise, "coalesced rerun start");
    gate2.resolve();
    await withTimeout(done2.promise, "coalesced rerun finish");
    await sleep(150);

    assertEquals(scans, 2);
    assertEquals(maxConcurrency, 1);
  } finally {
    gate1.resolve();
    gate2.resolve();
    await watcher.stop();
    Deno.removeSync(twinDir, { recursive: true });
  }
});

Deno.test("watcher - stop cancels queued pendingRerun and ignores subsequent writes", async () => {
  const twinDir = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-watch-" }));
  let scans = 0;
  const entered1 = deferred();
  const gate1 = deferred();

  const watcher = createWatcher({
    twinDir,
    windowMs: 50,
    scan: async () => {
      scans++;
      if (scans === 1) {
        entered1.resolve();
        await gate1.promise;
      }
    },
  });

  try {
    await Deno.writeTextFile(`${twinDir}/a.md`, "1");
    await withTimeout(entered1.promise, "first scan start");

    // Queue a pending rerun while scan 1 is blocked.
    await Deno.writeTextFile(`${twinDir}/b.md`, "2");
    await sleep(150);

    // Stop before unblocking scan 1: stop() must wait for scan 1 and suppress the rerun.
    const stopping = watcher.stop();
    await sleep(20);
    gate1.resolve();
    await withTimeout(stopping, "watcher.stop()");

    await Deno.writeTextFile(`${twinDir}/c.md`, "3");
    await sleep(150);
    assertEquals(scans, 1);
  } finally {
    gate1.resolve();
    await watcher.stop();
    Deno.removeSync(twinDir, { recursive: true });
  }
});

Deno.test("watcher - stop cancels an open timer before any scan runs", async () => {
  const twinDir = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-watch-" }));
  let scans = 0;
  const watcher = createWatcher({
    twinDir,
    windowMs: 200,
    scan: () => {
      scans++;
      return Promise.resolve();
    },
  });

  try {
    await Deno.writeTextFile(`${twinDir}/a.md`, "1");
    await sleep(20);
    await withTimeout(watcher.stop(), "watcher.stop()");
    await sleep(250);
    assertEquals(scans, 0);
  } finally {
    await watcher.stop();
    Deno.removeSync(twinDir, { recursive: true });
  }
});
