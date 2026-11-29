// #106: suppressSelfWrite must be armed inside recordedWrite's write callback (after
// plaintextHashOf and beginWrite) so a multi-second hash never expires the 3 s TTL.
import { assert, assertEquals } from "@std/assert";
import { chunk } from "../../../core/chunker.ts";
import { deriveKeys, encryptChunk, encryptMetadata } from "../../../core/crypto.ts";
import { blake3Hex, hashPathHex } from "../../../core/hash.ts";
import { b64encode, type ServerVersion } from "../../../core/protocol.ts";
import { type ApplyDeps, applyVersion } from "../../../plugin/sync/apply.ts";
import { openSessionStateDB } from "../../helpers/state.ts";
import { FakeVault } from "../../two-vault-driver.ts";

Deno.test("apply - arms suppressSelfWrite after expected hash and beginWrite, before vault write", async () => {
  const keys = await deriveKeys("test", new Uint8Array(16), { opsLimit: 1, memLimit: 8192 });
  const vault = new FakeVault();
  const state = openSessionStateDB();
  try {
    const events: string[] = [];
    const origBeginWrite = state.beginWrite.bind(state);
    state.beginWrite = (entry) => {
      events.push("beginWrite");
      return origBeginWrite(entry);
    };
    const origCreateBinary = vault.createBinary.bind(vault);
    vault.createBinary = (path: string, data: ArrayBuffer, opts?: { mtime?: number }) => {
      events.push("vaultWrite");
      return origCreateBinary(path, data, opts);
    };

    const path = "photo.bin";
    const body = new Uint8Array(128 * 1024 + 7).fill(0x42);
    const plaintextHash = blake3Hex(body);
    const pathHash = hashPathHex(keys.mac_key, path);

    const blobMap = new Map<string, Uint8Array>();
    const chunkHashes: string[] = [];
    for (const part of chunk(body)) {
      const hash = blake3Hex(part);
      chunkHashes.push(hash);
      blobMap.set(hash, await encryptChunk(part, keys, hash));
    }
    const encMetadata = b64encode(
      await encryptMetadata(
        {
          path,
          mtime: 1234,
          size: body.length,
          mime: "application/octet-stream",
          plaintext_hash: plaintextHash,
        },
        keys,
        pathHash,
      ),
    );

    const deps: ApplyDeps = {
      vault: vault as never,
      state,
      keys,
      getBlob: (hash) => {
        const enc = blobMap.get(hash);
        if (!enc) throw new Error(`missing blob ${hash}`);
        return Promise.resolve(enc);
      },
      hasLocalEdits: () => false,
      onConflict: () => {},
      markLocalEdit: () => {},
      myDeviceId: "device-a",
      deviceName: "Laptop",
      suppressSelfWrite: () => {
        events.push("suppressSelfWrite");
      },
      pendingRenameTarget: () => undefined,
    };

    const msg: ServerVersion = {
      type: "server_version",
      seq: 1,
      path_hash: pathHash,
      version: 1,
      enc_metadata: encMetadata,
      chunk_hashes: chunkHashes,
      deleted: false,
      device_id: "device-b",
    };

    await applyVersion(msg, deps);

    assertEquals(events, ["beginWrite", "suppressSelfWrite", "vaultWrite"]);
    assert(
      events.indexOf("beginWrite") < events.indexOf("suppressSelfWrite"),
      `expected beginWrite before suppressSelfWrite, got: ${events.join(", ")}`,
    );
  } finally {
    state.close();
  }
});
