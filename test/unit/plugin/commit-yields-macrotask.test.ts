// #106: large file commits must yield to the event loop before uploading blobs.
import { assert, assertEquals } from "@std/assert";
import { commitFileBytes } from "../../../plugin/sync/commit.ts";
import { deriveKeys } from "../../../core/crypto.ts";
import { openSessionStateDB } from "../../helpers/state.ts";

Deno.test("commit-yields-macrotask - yields a macrotask before first headBlob for a 512 KiB file", async () => {
  const keys = await deriveKeys("test", new Uint8Array(16), { opsLimit: 1, memLimit: 8192 });
  const state = openSessionStateDB();

  const events: string[] = [];
  const transport = {
    headBlob: () => {
      events.push("headBlob");
      return true;
    },
    putBlob: () => {},
    commit: () => ({ kind: "ack" as const, seq: 1, version: 1 }),
  };

  const body = new Uint8Array(512 * 1024);
  const timer = new Promise<void>((resolve) => {
    setTimeout(() => {
      events.push("macrotask");
      resolve();
    }, 0);
  });

  const ok = await commitFileBytes("photo.bin", body, 1, {
    pendingRenameTarget: () => undefined,
    vault: {} as never,
    state,
    keys,
    transport: transport as never,
    deviceName: "Test",
    onConflict: async () => {},
  });

  await timer;
  state.close();

  assertEquals(ok, true);
  const macrotaskIndex = events.indexOf("macrotask");
  const headBlobIndex = events.indexOf("headBlob");
  assert(macrotaskIndex !== -1, "expected scheduled macrotask to run");
  assert(headBlobIndex !== -1, "expected headBlob to be called");
  assert(
    macrotaskIndex < headBlobIndex,
    `expected macrotask before first headBlob, got order: ${events.join(", ")}`,
  );
});
