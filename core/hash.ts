import { blake3 } from "@noble/hashes/blake3";

const HASH_SLICE_BYTES = 64 * 1024;

const yieldMacrotask = (): Promise<void> =>
  new Promise((resolve) => (typeof window === "undefined" ? self : window).setTimeout(resolve, 0));

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function blake3Hex(data: Uint8Array): string {
  return toHex(blake3(data));
}

export async function blake3HexAsync(data: Uint8Array): Promise<string> {
  const h = blake3.create();
  const multiSlice = data.length > HASH_SLICE_BYTES;
  for (let offset = 0; offset < data.length; offset += HASH_SLICE_BYTES) {
    if (multiSlice) await yieldMacrotask();
    h.update(data.subarray(offset, Math.min(offset + HASH_SLICE_BYTES, data.length)));
  }
  return toHex(h.digest());
}

export function blake3Keyed(key: Uint8Array, data: Uint8Array): Uint8Array {
  const h = blake3.create({ key });
  h.update(data);
  return h.digest();
}

export function blake3KeyedHex(key: Uint8Array, data: Uint8Array): string {
  return toHex(blake3Keyed(key, data));
}

export function hashPathHex(macKey: Uint8Array, path: string): string {
  return blake3KeyedHex(macKey, new TextEncoder().encode(path));
}
