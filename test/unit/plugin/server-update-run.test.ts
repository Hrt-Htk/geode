// #154: the shared server-update runner (POST + poll + deadlines + outcome), unit-tested
// against a stub server. The plugin and the CLI both drive it; the obsidian files render it.

import { assert, assertEquals, assertRejects } from "@std/assert";
import { startServerUpdate, type UpdateClock } from "../../../plugin/plumbing/server-update-run.ts";
import { NO_RESULT_MS, notRun } from "../../../plugin/ui/server-update-logic.ts";
import { serveOnPortZero } from "../../helpers/port.ts";

type Fixture = {
  installed: boolean;
  /** The job's result word, dated at the POST's own epoch; null means the job wrote none. */
  resultWord: string | null;
  /** null makes GET /version fail (500, terminal): the run waits for a version it cannot name. */
  version: string | null;
  postStatus: number;
  postEpoch: number;
  statusReads: number;
};

function startStub(fx: Fixture) {
  return serveOnPortZero((req) => {
    const url = new URL(req.url);
    if (url.pathname === "/update" && req.method === "POST") {
      if (fx.postStatus !== 200) return new Response("denied", { status: fx.postStatus });
      fx.postEpoch = Math.floor(Date.now() / 1000);
      return Response.json({ epoch: fx.postEpoch });
    }
    if (url.pathname === "/update/status") {
      fx.statusReads++;
      const result = fx.resultWord === null ? null : { word: fx.resultWord, epoch: fx.postEpoch };
      return Response.json({ installed: fx.installed, result });
    }
    if (url.pathname === "/version") {
      if (fx.version === null) return new Response("nope", { status: 500 });
      return Response.json({ version: fx.version });
    }
    return new Response("not found", { status: 404 });
  });
}

const fixture = (): Fixture => ({
  installed: true,
  resultWord: null,
  version: "9.9.9",
  postStatus: 200,
  postEpoch: 0,
  statusReads: 0,
});

/** A clock the test drives: every sleep moves the fake time, so deadlines arrive in
 * milliseconds instead of minutes. The one test seam of the runner. */
function virtualClock(): UpdateClock {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: (ms: number) => {
      t += ms;
      return Promise.resolve();
    },
  };
}

const start = (server: { port: number }, clock?: UpdateClock) =>
  startServerUpdate({
    serverUrl: `http://127.0.0.1:${server.port}`,
    deviceToken: "tok",
    adminToken: "admin",
    clock,
  });

Deno.test("server-update-run - the result word ends the run with the outcome line", async () => {
  const fx = fixture();
  fx.resultWord = "updated";
  const server = startStub(fx);
  try {
    const handle = await start(server, virtualClock());
    const result = await handle.done;
    assert(result !== null, "a finished run resolves, cancel resolves null");
    assertEquals(result.outcome, { text: "Server updated to 9.9.9.", showCommand: false });
    assertEquals(result.word, "updated");
    assertEquals(result.version, "9.9.9");
    assertEquals(result.resultEpoch, fx.postEpoch);
    assertEquals(result.requestEpoch, fx.postEpoch);
  } finally {
    await server.shutdown();
  }
});

Deno.test("server-update-run - a job that wrote no result ends at the no-result deadline", async () => {
  const fx = fixture();
  const server = startStub(fx);
  try {
    const handle = await start(server, virtualClock());
    const result = await handle.done;
    assert(result !== null);
    assertEquals(result.outcome, notRun());
    assertEquals(result.word, undefined);
    // One tick per POLL_MS until NO_RESULT_MS: the deadline, not the run limit.
    assertEquals(fx.statusReads, Math.ceil(NO_RESULT_MS / 2_000));
  } finally {
    await server.shutdown();
  }
});

Deno.test("server-update-run - a running word keeps the run until the run limit", async () => {
  const fx = fixture();
  fx.resultWord = "running";
  const server = startStub(fx);
  try {
    const handle = await start(server, virtualClock());
    const result = await handle.done;
    assert(result !== null);
    assertEquals(result.outcome, notRun());
    assertEquals(result.word, undefined);
    // The result keeps refreshing lastResultAt, so only RUN_LIMIT_MS ends it.
    assert(fx.statusReads > Math.ceil(NO_RESULT_MS / 2_000));
  } finally {
    await server.shutdown();
  }
});

Deno.test("server-update-run - a word without a version waits, the deadline ends the wait", async () => {
  const fx = fixture();
  fx.resultWord = "updated";
  fx.version = null;
  const server = startStub(fx);
  try {
    const handle = await start(server, virtualClock());
    const result = await handle.done;
    assert(result !== null);
    assertEquals(result.outcome, notRun());
  } finally {
    await server.shutdown();
  }
});

Deno.test("server-update-run - every tick reports the job's state and the version", async () => {
  const fx = fixture();
  fx.resultWord = "running";
  const server = startStub(fx);
  try {
    const ticks: { status: unknown; version: unknown }[] = [];
    const handle = await startServerUpdate({
      serverUrl: `http://127.0.0.1:${server.port}`,
      deviceToken: "tok",
      adminToken: "admin",
      clock: virtualClock(),
      onTick: (tick) => ticks.push(tick),
    });
    await handle.done;
    assertEquals(ticks.length, fx.statusReads);
    assert(ticks.length > 0);
    assertEquals(ticks[0].status, {
      installed: true,
      result: { word: "running", epoch: fx.postEpoch },
    });
    assertEquals(ticks[0].version, "9.9.9");
  } finally {
    await server.shutdown();
  }
});

Deno.test("server-update-run - a refused POST rejects before any tick", async () => {
  const fx = fixture();
  fx.postStatus = 500;
  const server = startStub(fx);
  try {
    await assertRejects(
      () => start(server, virtualClock()),
      Error,
    );
    assertEquals(fx.statusReads, 0);
  } finally {
    await server.shutdown();
  }
});

Deno.test("server-update-run - cancel stops the polling and resolves null", async () => {
  const fx = fixture();
  const server = startStub(fx);
  try {
    const handle = await start(server);
    handle.cancel();
    assertEquals(await handle.done, null);
    // Past the first tick's delay: the cancelled run scheduled nothing and read nothing.
    await new Promise((r) => setTimeout(r, 2_500));
    assertEquals(fx.statusReads, 0);
  } finally {
    await server.shutdown();
  }
});
