import { assertEquals } from "@std/assert";
import { sha256 } from "@noble/hashes/sha2";
import { toHex } from "../../../core/hash.ts";
import { hashDeviceToken, validateAdminToken } from "../../../server/auth.ts";
import { insertVersion, openDb } from "../../../server/db.ts";
import { resetRateLimits } from "../../../server/rate-limit.ts";
import { vaultRoutes } from "../../../server/routes.ts";
import { trashHead } from "../../../server/trash-db.ts";
import { makeTempDataDir, removeTempDir } from "../../helpers/temp-dir.ts";

// #36: GEODE_ADMIN_TOKEN accepts either a plain token or sha256:<64 lowercase hex>.

function sha256Prefixed(plain: string): string {
  return `sha256:${toHex(sha256(new TextEncoder().encode(plain)))}`;
}

function setupVaultAndDevice(
  db: ReturnType<typeof openDb>,
): { vaultId: string; deviceId: string; token: string } {
  const vaultId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const token = "dev-" + crypto.randomUUID();
  db.run(
    "INSERT INTO vaults(id, name, salt, created_at) VALUES(?,?,?,?)",
    vaultId,
    "test-vault",
    new Uint8Array(16),
    Date.now(),
  );
  db.run(
    "INSERT INTO devices(id, vault_id, name, token) VALUES(?,?,?,?)",
    deviceId,
    vaultId,
    "test-device",
    hashDeviceToken(token),
  );
  return { vaultId, deviceId, token };
}

Deno.test("admin-token-hash - validateAdminToken verifies hashed, plain, and malformed expected values", () => {
  const plain = "my-secret-admin-token";
  const hashed = sha256Prefixed(plain);

  assertEquals(validateAdminToken(plain, hashed), true);
  assertEquals(validateAdminToken("wrong-token", hashed), false);
  assertEquals(validateAdminToken(hashed, hashed), false);
  assertEquals(validateAdminToken(hashed.slice(7), hashed), false);
  assertEquals(validateAdminToken("", hashed), false);

  assertEquals(validateAdminToken(plain, plain), true);
  assertEquals(validateAdminToken("wrong-token", plain), false);

  assertEquals(validateAdminToken(plain, null), false);
  assertEquals(validateAdminToken(plain, "sha256:bad"), false);
  assertEquals(validateAdminToken("sha256:bad", "sha256:bad"), false);
});

Deno.test({
  name:
    "admin-token-hash - hashed admin token authorizes admin routes, /info, x-geode-admin-token, and trash purge",
  async fn() {
    resetRateLimits();
    const dataDir = makeTempDataDir();
    try {
      const db = openDb(dataDir);
      const { vaultId, deviceId, token } = setupVaultAndDevice(db);
      const plain = "secret-admin-token-36";
      const hashed = sha256Prefixed(plain);
      const handler = vaultRoutes(db, hashed, dataDir);

      // Admin route via Authorization: Bearer
      const listOk = await handler(
        new Request("http://localhost/vaults", {
          headers: { authorization: `Bearer ${plain}` },
        }),
      );
      assertEquals(listOk.status, 200);

      const listWrong = await handler(
        new Request("http://localhost/vaults", {
          headers: { authorization: `Bearer wrong` },
        }),
      );
      assertEquals(listWrong.status, 401);

      const listHashItself = await handler(
        new Request("http://localhost/vaults", {
          headers: { authorization: `Bearer ${hashed}` },
        }),
      );
      assertEquals(listHashItself.status, 401);

      // GET /vaults/:id/info (provisioning.ts direct validateAdminToken check)
      const infoOk = await handler(
        new Request(`http://localhost/vaults/${vaultId}/info`, {
          headers: { authorization: `Bearer ${plain}` },
        }),
      );
      assertEquals(infoOk.status, 200);

      const infoWrong = await handler(
        new Request(`http://localhost/vaults/${vaultId}/info`, {
          headers: { authorization: `Bearer wrong` },
        }),
      );
      assertEquals(infoWrong.status, 401);

      // PUT /vaults/:id/auth (requireAdminHeader / x-geode-admin-token)
      const authKey = "a".repeat(64);
      const authWrong = await handler(
        new Request(`http://localhost/vaults/${vaultId}/auth`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "x-geode-admin-token": "wrong",
            "content-type": "application/json",
          },
          body: JSON.stringify({ auth_key: authKey }),
        }),
      );
      assertEquals(authWrong.status, 403);

      const authOk = await handler(
        new Request(`http://localhost/vaults/${vaultId}/auth`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "x-geode-admin-token": plain,
            "content-type": "application/json",
          },
          body: JSON.stringify({ auth_key: authKey }),
        }),
      );
      assertEquals(authOk.status, 200);

      // DELETE /vaults/:id/trash/:pathHash inside retention floor (trash.ts authorizePurge)
      const pathHash = "b".repeat(64);
      insertVersion(db, vaultId, pathHash, 0, new Uint8Array([1]), [], false, deviceId);
      insertVersion(db, vaultId, pathHash, 1, new Uint8Array([1]), [], true, deviceId);
      trashHead(db, vaultId, pathHash, 1, deviceId);

      const purgeOk = await handler(
        new Request(`http://localhost/vaults/${vaultId}/trash/${pathHash}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${plain}` },
        }),
      );
      assertEquals(purgeOk.status, 200);
    } finally {
      resetRateLimits();
      removeTempDir(dataDir);
    }
  },
});

Deno.test({
  name: "admin-token-hash - plain admin token remains accepted unchanged",
  async fn() {
    resetRateLimits();
    const dataDir = makeTempDataDir();
    try {
      const db = openDb(dataDir);
      const plain = "plain-admin-token";
      const handler = vaultRoutes(db, plain, dataDir);

      const ok = await handler(
        new Request("http://localhost/vaults", {
          headers: { authorization: `Bearer ${plain}` },
        }),
      );
      assertEquals(ok.status, 200);

      const bad = await handler(
        new Request("http://localhost/vaults", {
          headers: { authorization: "Bearer wrong" },
        }),
      );
      assertEquals(bad.status, 401);
    } finally {
      resetRateLimits();
      removeTempDir(dataDir);
    }
  },
});
