import { sha256 } from "@noble/hashes/sha2";
import { toHex } from "../core/hash.ts";
import { copiedBeforeMigration, copyBeforeMigration, type Database } from "./db.ts";
import { log } from "./log.ts";

export type DeviceInfo = { device_id: string; vault_id: string };

const TOKEN_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const TOKEN_MIGRATING_KEY = "tokens_migrating";
const encoder = new TextEncoder();

export function hashDeviceToken(token: string): string {
  return `sha256:${toHex(sha256(encoder.encode(token)))}`;
}

/** Hash any pre-existing plaintext rows in `devices.token` at startup.
 * Safe if interrupted mid-run: each row is updated individually, and rows
 * already matching `sha256:<64 hex>` or `revoked:` are skipped. */
export function migrateDeviceTokens(db: Database, dbPath?: string): number {
  const rows = db.prepare(
    "SELECT id, token FROM devices WHERE token NOT LIKE 'revoked:%'",
  ).all() as Array<{ id: string; token: string }>;
  const pending = rows.filter((r) => !TOKEN_HASH_RE.test(r.token));
  const inProgress = db.prepare("SELECT 1 FROM _meta WHERE key = ?").get(TOKEN_MIGRATING_KEY);
  if (pending.length === 0 && !inProgress) return 0;

  if (!inProgress) {
    if (dbPath && !copiedBeforeMigration(db)) {
      copyBeforeMigration(db, dbPath);
    }
    db.run("INSERT OR REPLACE INTO _meta(key, value) VALUES (?, '1')", TOKEN_MIGRATING_KEY);
  }

  const update = db.prepare("UPDATE devices SET token = ? WHERE id = ?");
  let migrated = 0;
  for (const row of pending) {
    update.run(hashDeviceToken(row.token), row.id);
    migrated++;
  }

  db.exec("VACUUM");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.run("DELETE FROM _meta WHERE key = ?", TOKEN_MIGRATING_KEY);
  if (migrated > 0) log.info("hashed existing device tokens", { count: migrated });
  return migrated;
}
/** No cache: a revoked device must fail on its next request, and a cache hit cost the same
 * primary-key read this join does. */
export function validateToken(db: Database, token: string): DeviceInfo | null {
  try {
    const tokenHash = hashDeviceToken(token);
    // #680: joined to the vault, so a device row that outlived its vault (a manual
    // sqlite delete runs with foreign_keys off, so no cascade) is not a valid token.
    const row = db.prepare(
      "SELECT d.id as device_id, d.vault_id FROM devices d JOIN vaults v ON v.id = d.vault_id WHERE d.token = ? LIMIT 1",
    ).get(tokenHash) as { device_id: string; vault_id: string } | null;
    if (!row) return null;
    return { device_id: row.device_id, vault_id: row.vault_id };
  } catch {
    return null;
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const aBuf = encoder.encode(a);
  const bBuf = encoder.encode(b);
  if (aBuf.length !== bBuf.length) return false;
  let diff = 0;
  for (let i = 0; i < aBuf.length; i++) {
    diff |= aBuf[i] ^ bBuf[i];
  }
  return diff === 0;
}

export function validateAdminToken(token: string, expected: string | null): boolean {
  if (!expected) return false;
  if (expected.startsWith("sha256:")) {
    const digestHex = toHex(sha256(encoder.encode(token)));
    return constantTimeEqual(digestHex, expected.slice(7));
  }
  return constantTimeEqual(token, expected);
}

export function parseBearerHeader(headerValue: string | null): string | null {
  if (!headerValue) return null;
  if (!headerValue.startsWith("Bearer ")) return null;
  return headerValue.slice(7).trim();
}

export function parseSubprotocolBearer(headerValue: string): string | null {
  if (!headerValue.startsWith("bearer.")) return null;
  return headerValue.slice(7);
}

export function touchDeviceLastSeen(db: Database, deviceId: string): void {
  try {
    db.run(
      "UPDATE devices SET last_seen_at = ? WHERE id = ?",
      Math.floor(Date.now() / 1000),
      deviceId,
    );
  } catch {
    // best-effort
  }
}
