import { blake3Hex, blake3HexAsync, blake3Keyed, blake3KeyedHex } from "../../../core/hash.ts";
import { assertEquals, assertNotEquals } from "@std/assert";

Deno.test({
  name: "hash - blake3Hex matches known vector for empty input",
  fn() {
    const hash = blake3Hex(new Uint8Array(0));
    assertEquals(hash, "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262");
    assertEquals(hash.length, 64);
  },
});

Deno.test({
  name: "hash - blake3Hex matches known vector for 'hello'",
  fn() {
    const data = new TextEncoder().encode("hello");
    const hash = blake3Hex(data);
    assertEquals(hash, "ea8f163db38682925e4491c5e58d4bb3506ef8c14eb78a86e908c5624a67200f");
    assertEquals(hash.length, 64);
  },
});

Deno.test({
  name: "hash - blake3KeyedHex differs from unkeyed",
  fn() {
    const data = new TextEncoder().encode("test");
    const unkeyed = blake3Hex(data);
    const key = new Uint8Array(32).fill(0x42);
    const keyed = blake3KeyedHex(key, data);
    assertNotEquals(keyed, unkeyed);
  },
});

Deno.test({
  name: "hash - blake3KeyedHex with different keys produces different outputs",
  fn() {
    const data = new TextEncoder().encode("keyed test");
    const keyA = new Uint8Array(32).fill(0xaa);
    const keyB = new Uint8Array(32).fill(0xbb);
    const outA = blake3KeyedHex(keyA, data);
    const outB = blake3KeyedHex(keyB, data);
    assertNotEquals(outA, outB);
  },
});

Deno.test({
  name: "hash - blake3Keyed returns 32 bytes",
  fn() {
    const data = new TextEncoder().encode("test");
    const key = new Uint8Array(32).fill(0x42);
    const result = blake3Keyed(key, data);
    assertEquals(result.length, 32);
  },
});

const SLICE_BYTES = 64 * 1024;

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 65536) {
    crypto.getRandomValues(out.subarray(i, Math.min(i + 65536, length)));
  }
  return out;
}

Deno.test({
  name: "hash - blake3HexAsync equals blake3Hex across slice boundaries",
  async fn() {
    const cases = [
      new Uint8Array(0),
      new Uint8Array([0x61]),
      new Uint8Array(SLICE_BYTES).fill(0x5a),
      new Uint8Array(SLICE_BYTES + 1).fill(0x3c),
      randomBytes(512 * 1024 + 13),
    ];
    for (const data of cases) {
      assertEquals(await blake3HexAsync(data), blake3Hex(data));
    }
  },
});

Deno.test({
  name: "hash - blake3HexAsync yields a macrotask before every slice when input > 64 KiB",
  async fn() {
    for (const size of [SLICE_BYTES + 1, 512 * 1024]) {
      const data = new Uint8Array(size);
      const expected = blake3Hex(data);
      const events: string[] = [];
      const timers: Promise<void>[] = [];
      const origSubarray = data.subarray.bind(data);
      data.subarray = (...args: [number?, number?]) => {
        const offset = args[0] ?? 0;
        events.push(`slice:${offset}`);
        if (offset === 0) {
          timers.push(
            new Promise<void>((resolve) => {
              setTimeout(() => {
                events.push("macrotask:between");
                resolve();
              }, 0);
            }),
          );
        }
        return origSubarray(...args);
      };
      timers.push(
        new Promise<void>((resolve) => {
          setTimeout(() => {
            events.push("macrotask:before");
            resolve();
          }, 0);
        }),
      );
      const digest = await blake3HexAsync(data);
      await Promise.all(timers);
      assertEquals(digest, expected);
      assertEquals(events[0], "macrotask:before");
      assertEquals(events[1], "slice:0");
      assertEquals(events[2], "macrotask:between");
      assertEquals(events[3], `slice:${SLICE_BYTES}`);
    }
  },
});

Deno.test({
  name: "hash - blake3HexAsync does not yield for an input of at most one slice",
  async fn() {
    for (const size of [0, SLICE_BYTES]) {
      const data = new Uint8Array(size);
      let macrotaskRan = false;
      const timer = new Promise<void>((resolve) => {
        setTimeout(() => {
          macrotaskRan = true;
          resolve();
        }, 0);
      });
      const digest = await blake3HexAsync(data);
      assertEquals(macrotaskRan, false);
      assertEquals(digest, blake3Hex(data));
      await timer;
    }
  },
});
