import { assertEquals } from "@std/assert";
import { Transport } from "../../../plugin/sync/transport.ts";
import { PROTOCOL_VERSION } from "../../../core/protocol.ts";

// #107: on a dead connection, `ws.close()` starts a close handshake that never finishes, so
// neither `close` nor `error` fires (Chromium gives up after ~60 s). A commit timeout must
// treat the socket as gone at once: leave `live` and schedule the reconnect, instead of
// reporting live over a socket that cannot carry the retried commit.

const realWebSocket = globalThis.WebSocket;

/** A socket on a dead network: opens, delivers what the test injects, never finishes closing. */
class DeadNetworkWebSocket extends EventTarget {
  static OPEN = 1;
  static instances: DeadNetworkWebSocket[] = [];
  readyState = 0;
  binaryType = "arraybuffer";
  constructor(public url: string, _protocols?: string | string[]) {
    super();
    DeadNetworkWebSocket.instances.push(this);
    setTimeout(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }, 0);
  }
  send(_data: string): void {}
  close(): void {
    this.readyState = 2; // CLOSING, and it stays there
  }
  receive(msg: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(msg) }));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error(`timeout waiting for ${what}`);
}

Deno.test({
  name: "transport-commit-timeout-dead-socket - a commit timeout leaves live and reconnects",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    DeadNetworkWebSocket.instances = [];
    globalThis.WebSocket = DeadNetworkWebSocket as unknown as typeof WebSocket;
    const transport = new Transport();
    (transport as unknown as Record<string, unknown>)._commitTimeoutMs = 50;
    const reconnects: number[] = [];
    transport.addEventListener("reconnect", () => reconnects.push(Date.now()));

    try {
      transport.start("http://127.0.0.1:1", "test-vault", "me", "token", 0, "");
      await waitFor(() => transport.getState() === "connected", 2000, "connected");
      DeadNetworkWebSocket.instances[0].receive({
        type: "server_hello_ack",
        seq: 0,
        protocol_version: PROTOCOL_VERSION,
      });
      assertEquals(transport.getState(), "live");

      const result = await transport.commit({
        path_hash: "photo",
        parent_version: null,
        enc_metadata: "meta",
        chunk_hashes: ["c1"],
        deleted: false,
      });
      assertEquals(result.kind, "error");

      assertEquals(transport.getState(), "disconnected", "dead socket must not stay live");
      assertEquals(reconnects.length, 1, "one reconnect scheduled");
      await waitFor(() => DeadNetworkWebSocket.instances.length === 2, 2000, "new socket");
    } finally {
      transport.stop();
      globalThis.WebSocket = realWebSocket;
    }
  },
});
