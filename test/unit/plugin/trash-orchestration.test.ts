// #148: the purge orchestration TrashModal and the CLI share: every erase chain
// before the first purge, the admin token only inside the retention floor.

import { assert, assertEquals } from "@std/assert";
import {
  PurgeAborted,
  purgeTrashEntries,
  type TrashEntry,
} from "../../../plugin/plumbing/trash-client.ts";

const DAY = 86400;
const nowSec = () => Math.floor(Date.now() / 1000);

function entry(trashedAt: number, hash: string): TrashEntry {
  return { path_hash: hash, trashed_at: trashedAt, deleted_by_device: "dev-1" };
}

const fresh = (hash: string) => entry(nowSec() - 60, hash);
const pastFloor = (hash: string) => entry(nowSec() - 40 * DAY, hash);

type Call = { entry: TrashEntry; chain: string; token: string | undefined };
type RunOpts = {
  entries: TrashEntry[];
  serverFloor: number | null;
  failChainOn?: string;
  adminToken?: string | null;
  failPurgeOn?: string;
};

async function run(opts: RunOpts, calls: Call[]): Promise<number> {
  let getAdminTokenCalls = 0;
  await purgeTrashEntries({
    entries: opts.entries,
    serverFloor: opts.serverFloor,
    eraseChain: (e) =>
      e.path_hash === opts.failChainOn
        ? Promise.reject(new Error("walk failed"))
        : Promise.resolve([{ path_hash: e.path_hash, up_to: 3 }]),
    getAdminToken: () => {
      getAdminTokenCalls++;
      return Promise.resolve(opts.adminToken ?? null);
    },
    purge: (e, chain, token) => {
      if (e.path_hash === opts.failPurgeOn) throw new Error("purge refused");
      calls.push({ entry: e, chain: chain[0].path_hash, token });
      return Promise.resolve();
    },
  });
  return getAdminTokenCalls;
}

Deno.test("trash-orchestration - a failed history walk aborts before any purge", async () => {
  const calls: Call[] = [];
  let err: unknown;
  await run({
    entries: [fresh("a".repeat(64)), fresh("b".repeat(64))],
    serverFloor: 30,
    failChainOn: "b".repeat(64),
  }, calls)
    .catch((e) => {
      err = e;
    });
  assert(err instanceof PurgeAborted);
  assertEquals(err.reason, "history");
  assertEquals(calls.length, 0);
});

Deno.test("trash-orchestration - past the floor it skips the admin prompt and purges with the device token", async () => {
  const calls: Call[] = [];
  const e = pastFloor("a".repeat(64));
  const asked = await run({ entries: [e], serverFloor: 30 }, calls);
  assertEquals(asked, 0);
  assertEquals(calls, [{ entry: e, chain: e.path_hash, token: undefined }]);
});

Deno.test("trash-orchestration - inside the floor it asks for the admin token and purges with it", async () => {
  const calls: Call[] = [];
  const e = fresh("a".repeat(64));
  const asked = await run({ entries: [e], serverFloor: 30, adminToken: "admin-tok" }, calls);
  assertEquals(asked, 1);
  assertEquals(calls, [{ entry: e, chain: e.path_hash, token: "admin-tok" }]);
});

Deno.test("trash-orchestration - a dismissed admin prompt purges nothing", async () => {
  const calls: Call[] = [];
  let err: unknown;
  await run({ entries: [fresh("a".repeat(64))], serverFloor: 30, adminToken: null }, calls)
    .catch((e) => {
      err = e;
    });
  assert(err instanceof PurgeAborted);
  assertEquals(err.reason, "admin-token");
  assertEquals(calls.length, 0);
});

Deno.test("trash-orchestration - purges sequentially in list order with each entry's own chain", async () => {
  const calls: Call[] = [];
  const entries = [pastFloor("a".repeat(64)), pastFloor("b".repeat(64)), pastFloor("c".repeat(64))];
  await run({ entries, serverFloor: 30 }, calls);
  assertEquals(calls.map((c) => c.entry.path_hash), entries.map((e) => e.path_hash));
  assertEquals(calls.map((c) => c.chain), entries.map((e) => e.path_hash));
});

Deno.test("trash-orchestration - a refused purge propagates after the earlier purges ran", async () => {
  const calls: Call[] = [];
  const entries = [pastFloor("a".repeat(64)), pastFloor("b".repeat(64))];
  let err: unknown;
  await run({ entries, serverFloor: 30, failPurgeOn: entries[1].path_hash }, calls)
    .catch((e) => {
      err = e;
    });
  assertEquals((err as Error).message, "purge refused");
  assertEquals(calls.length, 1);
});
