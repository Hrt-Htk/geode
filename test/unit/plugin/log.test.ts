import {
  clearLog,
  flushLogPersistence,
  getRecentLog,
  log,
  LOG_RETENTION_MS,
  type LogEntry,
  parseLogJsonl,
  setDebugLogging,
  startLogPersistence,
  stopLogPersistence,
  subscribeLog,
} from "../../../plugin/plumbing/log.ts";
import { assertEquals } from "@std/assert";
import { FakeTime } from "@std/testing/time";

Deno.test("plugin log - info entry appears in getRecentLog with fields", () => {
  log.info("m", { a: 1 });
  const entries = getRecentLog();
  const entry = entries[entries.length - 1];
  assertEquals(entry.msg, "m");
  assertEquals(entry.fields.a, 1);
});

Deno.test("plugin log - ring holds more than 200 entries", () => {
  const before = getRecentLog().length;
  for (let i = 0; i < 500; i++) {
    log.info(`ring test ${i}`);
  }
  const after = getRecentLog();
  // With RING_SIZE 2000, adding 500 should increase by exactly 500
  assertEquals(after.length - before, 500);
});

Deno.test("plugin log - subscribeLog fires on emit and unsubscribe stops it", () => {
  let callCount = 0;
  const unsub = subscribeLog(() => callCount++);
  log.info("sub test 1");
  assertEquals(callCount, 1);
  log.info("sub test 2");
  assertEquals(callCount, 2);
  unsub();
  log.info("sub test 3");
  assertEquals(callCount, 2);
});

Deno.test("plugin log - debug gate: disabled drops, enabled delivers", () => {
  setDebugLogging(false);
  const before = getRecentLog().length;
  log.debug("should be dropped");
  assertEquals(getRecentLog().length, before);

  setDebugLogging(true);
  log.debug("should appear");
  const entries = getRecentLog();
  assertEquals(entries[entries.length - 1].msg, "should appear");

  // Reset debug state for subsequent tests
  setDebugLogging(false);
});

Deno.test("plugin log - console sink gated off when debugLogging is false", () => {
  // Save originals and replace with spies
  const origDebug = console.debug;
  const origInfo = console.info;
  const origWarn = console.warn;
  const origError = console.error;
  const calls: { method: string; args: unknown[] }[] = [];

  const spy = (method: string) => (...args: unknown[]) => calls.push({ method, args });

  console.debug = spy("debug");
  console.info = spy("info");
  console.warn = spy("warn");
  console.error = spy("error");

  try {
    setDebugLogging(false);

    log.error("console-test-error");
    log.info("console-test-info");
    log.warn("console-test-warn");

    // Console sink must NOT fire when debugLogging is false
    assertEquals(calls.length, 0, "no console.* calls when debugLogging is false");

    // But ring buffer must still capture everything
    const entries = getRecentLog();
    const msgs = entries.map((e) => e.msg);
    assertEquals(msgs.includes("console-test-error"), true, "error in ring");
    assertEquals(msgs.includes("console-test-info"), true, "info in ring");
    assertEquals(msgs.includes("console-test-warn"), true, "warn in ring");
  } finally {
    console.debug = origDebug;
    console.info = origInfo;
    console.warn = origWarn;
    console.error = origError;
  }
});

Deno.test("plugin log - console sink fires when debugLogging is true", () => {
  const origDebug = console.debug;
  const calls: unknown[][] = [];

  console.debug = (...args: unknown[]) => calls.push(args);

  try {
    setDebugLogging(true);
    log.info("console-enabled-test");

    // info goes to console.debug: the default console stays for errors only.
    assertEquals(calls.length, 1, "console.debug called once");
    assertEquals(typeof calls[0][0], "string");
    assertEquals((calls[0][0] as string).includes("console-enabled-test"), true);
  } finally {
    console.debug = origDebug;
    setDebugLogging(false);
  }
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function decodeJsonl(bytes: Uint8Array): LogEntry[] {
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) return [];
  return text.split("\n").map((line) => JSON.parse(line) as LogEntry);
}

function encodeJsonl(entries: readonly LogEntry[]): Uint8Array {
  return new TextEncoder().encode(entries.map((e) => JSON.stringify(e)).join("\n"));
}

interface PersisterCtx {
  time: FakeTime;
  writes: LogEntry[][];
}

async function withPersister(
  opts: {
    read?: () => Promise<ArrayBuffer | Uint8Array | null>;
    write?: (bytes: Uint8Array) => Promise<void>;
    version?: string;
    autoStart?: boolean;
  },
  fn: (ctx: PersisterCtx) => Promise<void>,
): Promise<void> {
  const time = new FakeTime(1_700_000_000_000);
  const writes: LogEntry[][] = [];
  clearLog();
  try {
    if (opts.autoStart !== false) {
      await startLogPersistence({
        read: opts.read ?? (() => Promise.resolve(null)),
        write: opts.write ?? ((bytes) => {
          writes.push(decodeJsonl(bytes));
          return Promise.resolve();
        }),
        version: opts.version,
      });
    }
    await fn({ time, writes });
  } finally {
    setDebugLogging(false);
    stopLogPersistence();
    clearLog();
    time.restore();
  }
}

Deno.test("plugin log - JSONL round-trip preserves epoch ms ts and adds restart marker", async () => {
  let stored: Uint8Array | null = null;
  await withPersister(
    {
      read: () => Promise.resolve(stored),
      write: (bytes) => {
        stored = new Uint8Array(bytes);
        return Promise.resolve();
      },
      version: "0.20.0",
    },
    async ({ time }) => {
      log.info("first info", { step: 1 });
      log.warn("first warn", { ok: false });
      await time.runMicrotasks();
      stopLogPersistence();
      clearLog();

      assertEquals(stored !== null, true);
      const savedBeforeRestart = decodeJsonl(stored!);
      assertEquals(savedBeforeRestart.length, 2);
      assertEquals(savedBeforeRestart[0].ts, 1_700_000_000_000);
      assertEquals(savedBeforeRestart[0].fields, { step: 1 });

      time.tick(5_000);
      const seenOnRestart: string[] = [];
      const unsub = subscribeLog((e) => seenOnRestart.push(e.msg));
      try {
        await startLogPersistence({
          read: () => Promise.resolve(stored),
          write: (bytes) => {
            stored = new Uint8Array(bytes);
            return Promise.resolve();
          },
          version: "0.20.0",
        });
      } finally {
        unsub();
      }

      // Restoration must not fire subscribers; only the restart marker fires.
      assertEquals(seenOnRestart, ["--- restarted ---"]);

      const restored = getRecentLog();
      assertEquals(restored.map((e) => e.msg), ["first info", "first warn", "--- restarted ---"]);
      assertEquals(restored[0].ts, 1_700_000_000_000);
      assertEquals(restored[2].level, "info");
      assertEquals(restored[2].fields, { version: "0.20.0" });

      const onDiskAfterRestart = decodeJsonl(stored!);
      assertEquals(onDiskAfterRestart.map((e) => e.msg), [
        "first info",
        "first warn",
        "--- restarted ---",
      ]);
    },
  );
});

Deno.test("plugin log - entry logged while startup read is pending lands after restart marker", async () => {
  const gate = deferred();
  const base = 1_700_000_000_000;
  await withPersister({ autoStart: false }, async ({ time, writes }) => {
    const stored = encodeJsonl([
      { ts: base - 1000, level: "info", msg: "restored-1", fields: {} },
    ]);
    const startPromise = startLogPersistence({
      read: async () => {
        await gate.promise;
        return stored;
      },
      write: (bytes) => {
        writes.push(decodeJsonl(bytes));
        return Promise.resolve();
      },
    });

    log.info("logged-while-loading");
    gate.resolve();
    await startPromise;
    await time.runMicrotasks();

    const expected = ["restored-1", "--- restarted ---", "logged-while-loading"];
    assertEquals(getRecentLog().map((e) => e.msg), expected);
    assertEquals(writes.at(-1)?.map((e) => e.msg), expected);
  });
});

Deno.test("plugin log - 2s trailing batch for info/debug, immediate flush on warn/error", async () => {
  await withPersister({}, async ({ time, writes }) => {
    setDebugLogging(true);
    log.debug("d1");
    log.info("i1");
    await time.tickAsync(1999);
    assertEquals(writes.length, 0);

    await time.tickAsync(1);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].map((e) => e.msg), ["d1", "i1"]);

    log.info("lead-up");
    assertEquals(writes.length, 1);
    log.warn("immediate-warn");
    await time.runMicrotasks();
    assertEquals(writes.length, 2);
    assertEquals(writes[1].map((e) => e.msg), ["d1", "i1", "lead-up", "immediate-warn"]);

    log.info("before-error");
    log.error("immediate-error");
    await time.runMicrotasks();
    assertEquals(writes.length, 3);
    assertEquals(writes[2].at(-1)?.msg, "immediate-error");
  });
});

Deno.test("plugin log - single-flight coalescing under warn bursts", async () => {
  const gates: Array<{ promise: Promise<void>; resolve: () => void }> = [];
  await withPersister(
    { autoStart: false },
    async ({ time, writes }) => {
      try {
        await startLogPersistence({
          read: () => Promise.resolve(null),
          write: async (bytes) => {
            const g = deferred();
            gates.push(g);
            writes.push(decodeJsonl(bytes));
            await g.promise;
          },
        });

        log.warn("w1");
        assertEquals(writes.length, 1);
        log.warn("w2");
        log.warn("w3");
        log.info("i4");
        assertEquals(writes.length, 1, "must not start concurrent writes while one is in flight");

        gates[0].resolve();
        await time.runMicrotasks();

        assertEquals(writes.length, 2, "burst coalesced into one follow-up write");
        assertEquals(writes[1].map((e) => e.msg), ["w1", "w2", "w3", "i4"]);
        gates[1].resolve();
        await time.runMicrotasks();
        assertEquals(writes.length, 2);

        // flush() must have cancelled the 2s timer armed by i4 so no 3rd write fires
        await time.tickAsync(3000);
        assertEquals(writes.length, 2, "flush must cancel armed timer before writing");
      } finally {
        for (const g of gates) g.resolve();
      }
    },
  );
});

Deno.test("plugin log - unserializable entry fields skip only that line without blocking others", async () => {
  await withPersister({}, async ({ time, writes }) => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    log.info("good-before");
    log.info("bad-bigint", { n: 1n });
    log.info("bad-circular", circular);
    log.warn("good-after");
    await time.runMicrotasks();

    assertEquals(writes.length, 1);
    assertEquals(writes[0].map((e) => e.msg), ["good-before", "good-after"]);
  });
});

Deno.test("plugin log - 10-minute window counts back from NOW on load and on write", async () => {
  const base = 1_700_000_000_000;
  const payload = encodeJsonl([
    { ts: base - LOG_RETENTION_MS - 1, level: "warn", msg: "too-old", fields: {} },
    { ts: base - LOG_RETENTION_MS + 1000, level: "info", msg: "still-fresh", fields: {} },
  ]);

  await withPersister({ read: () => Promise.resolve(payload) }, async ({ time, writes }) => {
    assertEquals(getRecentLog().map((e) => e.msg), ["still-fresh", "--- restarted ---"]);

    // Advance past 10 minutes from base: old lines drop on write too, even if still in ring
    time.tick(LOG_RETENTION_MS + 1000);
    log.warn("new-now");
    await time.runMicrotasks();
    assertEquals(writes.at(-1)?.map((e) => e.msg), ["new-now"]);

    stopLogPersistence();
    clearLog();

    // Reopening more than 10 min after last saved line restores nothing and emits no marker
    time.tick(LOG_RETENTION_MS + 5000);
    const oldOnly = encodeJsonl([
      { ts: Date.now() - LOG_RETENTION_MS - 100, level: "error", msg: "stale", fields: {} },
    ]);
    await startLogPersistence({
      read: () => Promise.resolve(oldOnly),
      write: (bytes) => {
        writes.push(decodeJsonl(bytes));
        return Promise.resolve();
      },
    });
    assertEquals(getRecentLog(), []);
  });
});

Deno.test("plugin log - skips torn trailing line and caps at RING_SIZE", async () => {
  const base = 1_700_000_000_000;
  const lines: string[] = [];
  for (let i = 0; i < 2050; i++) {
    lines.push(JSON.stringify({ ts: base - 1000 + i, level: "info", msg: `m-${i}`, fields: {} }));
  }
  lines.push('{"ts":1700000000000,"level":"warn","msg":"torn');
  const raw = new TextEncoder().encode(lines.join("\n"));

  await withPersister({ read: () => Promise.resolve(raw) }, ({ writes }) => {
    const ring = getRecentLog();
    assertEquals(ring.length, 2000);
    // 2050 capped to newest 2000 on load (m-50..m-2049), then --- restarted --- evicts m-50
    assertEquals(ring[0].msg, "m-51");
    assertEquals(ring.at(-2)?.msg, "m-2049");
    assertEquals(ring.at(-1)?.msg, "--- restarted ---");
    assertEquals(writes.at(-1)?.length, 2000);
    return Promise.resolve();
  });
});

Deno.test("plugin log - write errors are swallowed silently without recursive log", async () => {
  let fail = true;
  let successes = 0;
  await withPersister(
    {
      write: () => {
        if (fail) return Promise.reject(new Error("disk full"));
        successes++;
        return Promise.resolve();
      },
    },
    async ({ time }) => {
      log.warn("triggers-fail");
      await time.runMicrotasks();
      assertEquals(getRecentLog().map((e) => e.msg), ["triggers-fail"]);

      fail = false;
      log.warn("recovers");
      await time.runMicrotasks();
      assertEquals(successes, 1);
    },
  );
});

Deno.test("plugin log - stopLogPersistence while read is in flight aborts hydration and writes", async () => {
  const gate = deferred();
  await withPersister({ autoStart: false }, async ({ time, writes }) => {
    try {
      const startPromise = startLogPersistence({
        read: async () => {
          await gate.promise;
          return encodeJsonl([
            { ts: Date.now() - 1000, level: "info", msg: "saved", fields: {} },
          ]);
        },
        write: (bytes) => {
          writes.push(decodeJsonl(bytes));
          return Promise.resolve();
        },
      });

      stopLogPersistence();
      gate.resolve();
      await startPromise;

      assertEquals(getRecentLog(), []);
      log.warn("after-stop");
      await time.runMicrotasks();
      assertEquals(writes.length, 0);
    } finally {
      gate.resolve();
    }
  });
});

Deno.test("plugin log - stopLogPersistence, flushLogPersistence, and clearLog lifecycle", async () => {
  await withPersister({}, async ({ time, writes }) => {
    log.info("hide-pending");
    flushLogPersistence();
    await time.runMicrotasks();
    assertEquals(writes.length, 1);

    // No pending batch: flushLogPersistence is a no-op
    flushLogPersistence();
    await time.runMicrotasks();
    assertEquals(writes.length, 1);

    // clearLog cancels pending timer and clears ring
    log.info("cleared-entry");
    clearLog();
    assertEquals(getRecentLog(), []);
    await time.tickAsync(3000);
    assertEquals(writes.length, 1);

    // stopLogPersistence flushes pending info on unload
    log.info("unload-pending");
    await stopLogPersistence();
    assertEquals(writes.length, 2);
    assertEquals(writes[1].map((e) => e.msg), ["unload-pending"]);
  });
});

Deno.test("plugin log - parseLogJsonl parses valid lines and skips blank or torn lines", () => {
  assertEquals(parseLogJsonl(null), []);
  const raw = new TextEncoder().encode([
    "",
    JSON.stringify({ ts: 1000, level: "info", msg: "ok", fields: { a: 1 } }),
    JSON.stringify({ ts: 2000, level: "bogus", msg: "bad-level", fields: {} }),
    '{"ts":3000,"level":"warn","msg":"torn',
    JSON.stringify({ ts: 4000, level: "error", msg: "err", fields: {} }),
  ].join("\n"));
  assertEquals(
    parseLogJsonl(raw).map((e) => e.msg),
    ["ok", "err"],
  );
});

Deno.test("plugin log - early logs emitted while empty read is pending are flushed", async () => {
  const gate = deferred();
  await withPersister({ autoStart: false }, async ({ writes }) => {
    try {
      const startPromise = startLogPersistence({
        read: async () => {
          await gate.promise;
          return null;
        },
        write: (bytes) => {
          writes.push(decodeJsonl(bytes));
          return Promise.resolve();
        },
      });
      log.info("early-before-empty-read");
      gate.resolve();
      await startPromise;
      assertEquals(writes.length, 1);
      assertEquals(writes[0].map((e) => e.msg), ["early-before-empty-read"]);
    } finally {
      gate.resolve();
    }
  });
});

Deno.test("plugin log - stopLogPersistence awaits in-flight and queued writes", async () => {
  const gates: Array<{ promise: Promise<void>; resolve: () => void }> = [];
  await withPersister({ autoStart: false }, async ({ writes }) => {
    try {
      await startLogPersistence({
        read: () => Promise.resolve(null),
        write: async (bytes) => {
          const g = deferred();
          gates.push(g);
          writes.push(decodeJsonl(bytes));
          await g.promise;
        },
      });
      log.warn("first-in-flight");
      log.warn("queued-follow-up");
      assertEquals(writes.length, 1);

      let stopped = false;
      const stopping = stopLogPersistence().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      assertEquals(stopped, false);

      gates[0].resolve();
      while (gates.length < 2) await Promise.resolve();
      assertEquals(stopped, false, "must wait for queued follow-up flush before resolving");

      gates[1].resolve();
      await stopping;
      assertEquals(stopped, true);
      assertEquals(writes.length, 2);
      assertEquals(writes[1].map((e) => e.msg), ["first-in-flight", "queued-follow-up"]);
    } finally {
      for (const g of gates) g.resolve();
    }
  });
});
