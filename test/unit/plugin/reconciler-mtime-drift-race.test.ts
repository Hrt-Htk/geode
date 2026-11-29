// #106: reconciler mtime-drift branch must not overwrite an apply/upsert that landed
// while blake3HexAsync yielded.
import { assertEquals } from "@std/assert";
import { blake3Hex } from "../../../core/hash.ts";
import { type ReconcileOp, Reconciler } from "../../../plugin/sync/reconciler.ts";
import { massDeleteGuard } from "../../helpers/bytes.ts";
import { openSessionStateDB } from "../../helpers/state.ts";
import { FakeVault } from "../../two-vault-driver.ts";

Deno.test("reconciler - mtime-drift check preserves a newer apply row that landed during blake3HexAsync", async () => {
  const vault = new FakeVault();
  const state = openSessionStateDB();
  try {
    const path = "photo.bin";
    const v5Bytes = new Uint8Array(128 * 1024 + 1).fill(0x11);
    const v5Hash = blake3Hex(v5Bytes);
    const v6Bytes = new Uint8Array(128 * 1024 + 1).fill(0x22);
    const v6Hash = blake3Hex(v6Bytes);

    vault.writeBinary(path, v5Bytes, { mtime: 2000 });
    state.upsertLocalFile({
      path,
      path_hash: "ph-photo",
      size: v5Bytes.length,
      mtime: 1000,
      plaintext_hash: v5Hash,
      last_seen_version: 5,
      chunk_hashes: ["c5"],
    });

    const origReadBinary = vault.adapter.readBinary.bind(vault.adapter);
    let concurrentApplyTimer: Promise<void> | null = null;
    vault.adapter.readBinary = async (p: string) => {
      const bytes = await origReadBinary(p);
      // Schedule an apply landing right after readBinary resolves, while blake3HexAsync yields.
      concurrentApplyTimer = new Promise<void>((resolve) => {
        setTimeout(() => {
          state.upsertLocalFile({
            path,
            path_hash: "ph-photo",
            size: v6Bytes.length,
            mtime: 3000,
            plaintext_hash: v6Hash,
            last_seen_version: 6,
            chunk_hashes: ["c6"],
          });
          resolve();
        }, 0);
      });
      return bytes;
    };

    const ops: ReconcileOp[] = [];
    const reconciler = new Reconciler(
      vault as never,
      state,
      (batch) => {
        ops.push(...batch);
      },
      (p) => !p.startsWith(".obsidian/") && !p.startsWith("/"),
      false,
      massDeleteGuard(),
      ".obsidian",
    );
    reconciler.start();
    await reconciler.run(true);
    reconciler.stop();
    await concurrentApplyTimer;

    const row = state.getLocalFile(path);
    assertEquals(row?.last_seen_version, 6);
    assertEquals(row?.plaintext_hash, v6Hash);
    assertEquals(row?.mtime, 3000);
    assertEquals(ops, []);
  } finally {
    state.close();
  }
});

Deno.test("reconciler - mtime-drift check still updates mtime when row is unchanged", async () => {
  const vault = new FakeVault();
  const state = openSessionStateDB();
  try {
    const path = "photo.bin";
    const bytes = new Uint8Array(128 * 1024 + 1).fill(0x33);
    const hash = blake3Hex(bytes);

    vault.writeBinary(path, bytes, { mtime: 2000 });
    state.upsertLocalFile({
      path,
      path_hash: "ph-photo",
      size: bytes.length,
      mtime: 1000,
      plaintext_hash: hash,
      last_seen_version: 5,
      chunk_hashes: ["c5"],
    });

    const ops: ReconcileOp[] = [];
    const reconciler = new Reconciler(
      vault as never,
      state,
      (batch) => {
        ops.push(...batch);
      },
      (p) => !p.startsWith(".obsidian/") && !p.startsWith("/"),
      false,
      massDeleteGuard(),
      ".obsidian",
    );
    reconciler.start();
    await reconciler.run(true);
    reconciler.stop();

    const row = state.getLocalFile(path);
    assertEquals(row?.last_seen_version, 5);
    assertEquals(row?.mtime, 2000);
    assertEquals(ops, []);
  } finally {
    state.close();
  }
});
