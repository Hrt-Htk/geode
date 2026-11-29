import { openDb } from "../../../server/db.ts";
import { hashDeviceToken, migrateDeviceTokens, validateToken } from "../../../server/auth.ts";
import { handleCreateDevice, handleCreateVault } from "../../../server/provisioning.ts";
import {
  handleListDevices,
  handleListDeviceStatus,
  handleListVaults,
  handleRevokeDevice,
} from "../../../server/admin-vaults.ts";
import { assertEquals, assertExists } from "@std/assert";
import { makeTempDataDir, removeTempDir } from "../../helpers/temp-dir.ts";

const ADMIN = "test-admin-token";

function makeReq(url: string, method: string, body?: unknown, auth?: string): Request {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { "content-type": "application/json" };
  }
  if (auth) {
    init.headers = { ...init.headers, authorization: `Bearer ${auth}` };
  }
  return new Request(url, init);
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || haystack.length < needle.length) return false;
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

Deno.test({
  name: "device-token-hash - newly created device has no raw token anywhere in DB file bytes",
  async fn() {
    const dataDir = makeTempDataDir();
    const db = openDb(dataDir);
    try {
      const vaultRes = await handleCreateVault(
        db,
        makeReq("http://localhost/vaults", "POST", { name: "vault" }, ADMIN),
        ADMIN,
      );
      const { vault_id: vaultId } = await vaultRes.json() as { vault_id: string };

      const devRes = await handleCreateDevice(
        db,
        vaultId,
        makeReq(
          `http://localhost/vaults/${vaultId}/devices`,
          "POST",
          { device_name: "laptop" },
          ADMIN,
        ),
        ADMIN,
      );
      assertEquals(devRes.status, 201);
      const { device_id: deviceId, token } = await devRes.json() as {
        device_id: string;
        token: string;
      };

      // Lookup by raw token works.
      const info = validateToken(db, token);
      assertEquals(info, { device_id: deviceId, vault_id: vaultId });

      // Flush WAL into the main DB file before inspecting bytes on disk.
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      db.close();

      const rawBytes = new TextEncoder().encode(token);
      for (const name of ["geode.db", "geode.db-wal"]) {
        try {
          const fileBytes = Deno.readFileSync(`${dataDir}/${name}`);
          assertEquals(
            containsBytes(fileBytes, rawBytes),
            false,
            `raw token must not appear in ${name}`,
          );
        } catch (e) {
          if (!(e instanceof Deno.errors.NotFound)) throw e;
        }
      }
    } finally {
      try {
        db.close();
      } catch {
        // already closed
      }
      removeTempDir(dataDir);
    }
  },
});

Deno.test({
  name: "device-token-hash - revoked token is refused",
  async fn() {
    const dataDir = makeTempDataDir();
    const db = openDb(dataDir);
    try {
      const vaultRes = await handleCreateVault(
        db,
        makeReq("http://localhost/vaults", "POST", { name: "vault" }, ADMIN),
        ADMIN,
      );
      const { vault_id: vaultId } = await vaultRes.json() as { vault_id: string };

      const devRes = await handleCreateDevice(
        db,
        vaultId,
        makeReq(
          `http://localhost/vaults/${vaultId}/devices`,
          "POST",
          { device_name: "laptop" },
          ADMIN,
        ),
        ADMIN,
      );
      const { device_id: deviceId, token } = await devRes.json() as {
        device_id: string;
        token: string;
      };

      assertExists(validateToken(db, token));
      const revokeRes = handleRevokeDevice(
        db,
        vaultId,
        deviceId,
        makeReq(
          `http://localhost/vaults/${vaultId}/devices/${deviceId}`,
          "DELETE",
          undefined,
          ADMIN,
        ),
        ADMIN,
      );
      assertEquals(revokeRes.status, 200);
      assertEquals(validateToken(db, token), null);

      // Revoked device stays excluded from every listing.
      const vaultsRes = handleListVaults(
        db,
        makeReq("http://localhost/vaults", "GET", undefined, ADMIN),
        ADMIN,
      );
      const vaults = await vaultsRes.json() as Array<{ id: string; device_count: number }>;
      assertEquals(vaults[0].device_count, 0);

      const devListRes = handleListDevices(
        db,
        vaultId,
        makeReq(`http://localhost/vaults/${vaultId}/devices`, "GET", undefined, ADMIN),
        ADMIN,
      );
      assertEquals(await devListRes.json(), []);

      const dev2Res = await handleCreateDevice(
        db,
        vaultId,
        makeReq(
          `http://localhost/vaults/${vaultId}/devices`,
          "POST",
          { device_name: "phone" },
          ADMIN,
        ),
        ADMIN,
      );
      const { device_id: dev2Id, token: dev2Token } = await dev2Res.json() as {
        device_id: string;
        token: string;
      };
      const statusRes = handleListDeviceStatus(
        db,
        vaultId,
        makeReq(`http://localhost/vaults/${vaultId}/devices/status`, "GET", undefined, dev2Token),
      );
      const status = await statusRes.json() as { devices: Array<{ id: string }> };
      assertEquals(status.devices.map((d) => d.id), [dev2Id]);
    } finally {
      db.close();
      removeTempDir(dataDir);
    }
  },
});

Deno.test({
  name: "device-token-hash - stored hash string is rejected as a bearer token",
  async fn() {
    const dataDir = makeTempDataDir();
    const db = openDb(dataDir);
    try {
      const vaultRes = await handleCreateVault(
        db,
        makeReq("http://localhost/vaults", "POST", { name: "vault" }, ADMIN),
        ADMIN,
      );
      const { vault_id: vaultId } = await vaultRes.json() as { vault_id: string };
      const devRes = await handleCreateDevice(
        db,
        vaultId,
        makeReq(
          `http://localhost/vaults/${vaultId}/devices`,
          "POST",
          { device_name: "laptop" },
          ADMIN,
        ),
        ADMIN,
      );
      const { device_id: deviceId, token } = await devRes.json() as {
        device_id: string;
        token: string;
      };
      const row = db.prepare("SELECT token FROM devices WHERE id = ?").get(deviceId) as {
        token: string;
      };
      assertEquals(row.token.startsWith("sha256:"), true);
      assertEquals(validateToken(db, row.token), null);
      assertExists(validateToken(db, token));
    } finally {
      db.close();
      removeTempDir(dataDir);
    }
  },
});

Deno.test({
  name: "device-token-hash - migration hashes pre-existing plain rows and is idempotent",
  fn() {
    const dataDir = makeTempDataDir();
    const dbPath = `${dataDir}/geode.db`;
    const db = openDb(dataDir);
    try {
      const vaultId = crypto.randomUUID();
      db.run(
        "INSERT INTO vaults(id, name, salt, created_at) VALUES(?,?,?,?)",
        vaultId,
        "legacy-vault",
        new Uint8Array(16),
        Date.now(),
      );
      const plainToken = "legacy-plain-token-abc123";
      const revokedToken = `revoked:${crypto.randomUUID()}`;
      db.run(
        "INSERT INTO devices(id, vault_id, name, token) VALUES(?,?,?,?)",
        "dev-plain",
        vaultId,
        "legacy-laptop",
        plainToken,
      );
      db.run(
        "INSERT INTO devices(id, vault_id, name, token) VALUES(?,?,?,?)",
        "dev-revoked",
        vaultId,
        "old-phone",
        revokedToken,
      );

      // Flush plain row into geode.db (real pre-upgrade on-disk state).
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

      // Before migration, validateToken fails because it hashes the token.
      assertEquals(validateToken(db, plainToken), null);

      const first = migrateDeviceTokens(db, dbPath);
      assertEquals(first, 1);

      // Pre-migration copy written once before hashing.
      assertEquals(Deno.statSync(`${dataDir}/before-migration.sqlite`).isFile, true);

      // Raw token now authenticates; stored token is sha256:<hex>; revoked row unchanged.
      assertEquals(validateToken(db, plainToken), {
        device_id: "dev-plain",
        vault_id: vaultId,
      });
      const storedPlain = db.prepare("SELECT token FROM devices WHERE id = 'dev-plain'").get() as {
        token: string;
      };
      assertEquals(storedPlain.token, hashDeviceToken(plainToken));
      const storedRevoked = db.prepare("SELECT token FROM devices WHERE id = 'dev-revoked'")
        .get() as {
          token: string;
        };
      assertEquals(storedRevoked.token, revokedToken);

      // Idempotent on subsequent starts: 0 rows updated, hash unchanged.
      const second = migrateDeviceTokens(db, dbPath);
      assertEquals(second, 0);
      const afterSecond = db.prepare("SELECT token FROM devices WHERE id = 'dev-plain'").get() as {
        token: string;
      };
      assertEquals(afterSecond.token, storedPlain.token);

      // Raw plain token scrubbed from DB and WAL bytes immediately after migration,
      // even while the server keeps the DB open.
      for (const p of [dbPath, `${dbPath}-wal`]) {
        try {
          assertEquals(
            containsBytes(Deno.readFileSync(p), new TextEncoder().encode(plainToken)),
            false,
          );
        } catch (e) {
          if (!(e instanceof Deno.errors.NotFound)) throw e;
        }
      }
      db.close();
    } finally {
      try {
        db.close();
      } catch {
        // already closed
      }
      removeTempDir(dataDir);
    }
  },
});

Deno.test({
  name: "device-token-hash - interrupted migration completes on next start without double-hashing",
  fn() {
    const dataDir = makeTempDataDir();
    const dbPath = `${dataDir}/geode.db`;
    const db = openDb(dataDir);
    try {
      const vaultId = crypto.randomUUID();
      db.run(
        "INSERT INTO vaults(id, name, salt, created_at) VALUES(?,?,?,?)",
        vaultId,
        "crash-vault",
        new Uint8Array(16),
        Date.now(),
      );

      // Simulate a migration that crashed halfway: dev-1 already hashed, dev-2 still plain,
      // dev-3 revoked, tokens_migrating marker set, and before-migration.sqlite already saved.
      const tok1 = "already-migrated-token-1";
      const tok2 = "remaining-plain-token-2";
      const hash1 = hashDeviceToken(tok1);
      const revoked = `revoked:${crypto.randomUUID()}`;

      db.run(
        "INSERT INTO devices(id, vault_id, name, token) VALUES(?,?,?,?)",
        "dev-1",
        vaultId,
        "first",
        hash1,
      );
      db.run(
        "INSERT INTO devices(id, vault_id, name, token) VALUES(?,?,?,?)",
        "dev-2",
        vaultId,
        "second",
        tok2,
      );
      db.run(
        "INSERT INTO devices(id, vault_id, name, token) VALUES(?,?,?,?)",
        "dev-3",
        vaultId,
        "third",
        revoked,
      );
      db.run("INSERT INTO _meta(key, value) VALUES('tokens_migrating', '1')");
      const sentinel = new TextEncoder().encode("pre-crash-backup");
      Deno.writeFileSync(`${dataDir}/before-migration.sqlite`, sentinel);

      const migrated = migrateDeviceTokens(db, dbPath);
      assertEquals(migrated, 1, "only dev-2 should be hashed");

      assertEquals(validateToken(db, tok1), { device_id: "dev-1", vault_id: vaultId });
      assertEquals(validateToken(db, tok2), { device_id: "dev-2", vault_id: vaultId });
      assertEquals(
        (db.prepare("SELECT token FROM devices WHERE id = 'dev-1'").get() as { token: string })
          .token,
        hash1,
        "dev-1 must not be double-hashed",
      );
      assertEquals(
        (db.prepare("SELECT token FROM devices WHERE id = 'dev-3'").get() as { token: string })
          .token,
        revoked,
      );
      assertEquals(
        db.prepare("SELECT 1 FROM _meta WHERE key = 'tokens_migrating'").get(),
        undefined,
        "migration marker cleared once complete",
      );
      assertEquals(
        Deno.readFileSync(`${dataDir}/before-migration.sqlite`),
        sentinel,
        "pre-crash backup copy must not be overwritten on recovery",
      );
    } finally {
      db.close();
      removeTempDir(dataDir);
    }
  },
});
