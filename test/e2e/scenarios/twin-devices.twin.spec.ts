// #150: devices list, self-rename and admin revoke from the terminal, against
// real Obsidian while `sync --watch` holds daemon.lock.
import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchTwinPair, waitForTwinFile } from "../fixtures/twin";
import { commitPath, upsertVaultFile } from "../helpers/geode";

const PASSPHRASE = "twin-devices-passphrase";
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DENO_BIN = process.env.DENO_BIN ?? "deno";
const CLI_RUN_ARGS = [
  "run",
  "--allow-net",
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-sys=hostname",
  path.join(process.cwd(), "cli", "main.ts"),
];

const deviceRows = (stdout: string) => stdout.trimEnd().split("\n").map((line) => line.split("\t"));

async function runInStateDir(stateDir: string, twinDir: string, args: string[]): Promise<number> {
  const child = spawn(
    DENO_BIN,
    [...CLI_RUN_ARGS, ...args, "--state-dir", stateDir, "--twin", twinDir],
    { stdio: "ignore" },
  );
  const [code] = await once(child, "close");
  return code ?? 1;
}

test("twin devices: list, revoke proof, refusals and rename under the lock", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin, server } = pair;
  const fresh = await mkdtemp(path.join(tmpdir(), "geode-devices-unconfigured-"));
  try {
    const p1 = "notes/device-one.md";
    await upsertVaultFile(A, p1, "one\n");
    await commitPath(A, p1);
    await waitForTwinFile(twin.twinDir, p1, "one\n");

    // The twin's own row carries the this marker, a recent ISO last_seen and
    // reaches the vault head (the applied-seq report trails the apply by ~2 s).
    const first = await twin.runCli(["devices"]);
    expect(first.code).toBe(0);
    expect(deviceRows(first.stdout).length).toBeGreaterThanOrEqual(2);
    await expect
      .poll(async () => {
        const res = await twin.runCli(["devices"]);
        const row = deviceRows(res.stdout).find((r) => r[4] === "*");
        return row !== undefined && row[3] === "0";
      }, { timeout: 60_000, message: "twin device row reaches lag 0" })
      .toBe(true);
    const listed = await twin.runCli(["devices"]);
    const rows = deviceRows(listed.stdout);
    const selfRow = rows.find((r) => r[4] === "*")!;
    expect(selfRow).toHaveLength(5);
    expect(selfRow[2]).toMatch(ISO_RE);
    const seenAt = Date.parse(selfRow[2]);
    expect(seenAt).toBeGreaterThan(Date.now() - 3_600_000);
    expect(seenAt).toBeLessThanOrEqual(Date.now());
    const selfId = selfRow[0];

    // A freshly minted device lists as never synced.
    const deviceB = await server.mintToken("device-B");
    const withB = await twin.runCli(["devices"]);
    expect(deviceRows(withB.stdout).find((r) => r[0] === deviceB.deviceId)).toEqual([
      deviceB.deviceId,
      "device-B",
      "-",
      "-",
      "-",
    ]);

    // Revoke works while the watch holds daemon.lock, and the server really
    // refuses the revoked device's token afterwards, not just the list entry.
    const revoked = await twin.runCli([
      "devices",
      "revoke",
      deviceB.deviceId,
      "--admin-token-file",
      twin.adminTokenFile,
    ]);
    expect(revoked.code).toBe(0);
    const afterRevoke = await twin.runCli(["devices"]);
    expect(deviceRows(afterRevoke.stdout).some((r) => r[0] === deviceB.deviceId)).toBe(false);
    const refused = await fetch(`${server.url}/vaults/${server.vaultId}/devices/status`, {
      headers: { Authorization: `Bearer ${deviceB.token}` },
    });
    expect(refused.status).toBe(401);

    // This device cannot be revoked, and a known id without the admin token
    // exits 78 revoking nothing.
    expect((await twin.runCli(["devices", "revoke", selfId])).code).toBe(1);
    const stillListed = await twin.runCli(["devices"]);
    expect(deviceRows(stillListed.stdout).some((r) => r[0] === selfId)).toBe(true);
    const other = deviceRows(stillListed.stdout).find((r) => r[0] !== selfId)!;
    expect((await twin.runCli(["devices", "revoke", other[0]])).code).toBe(78);
    const intact = await twin.runCli(["devices"]);
    expect(deviceRows(intact.stdout).some((r) => r[0] === other[0])).toBe(true);

    // Rename needs the lock the watch holds; once free it updates the server
    // and the local settings together.
    expect((await twin.runCli(["devices", "rename", "Desk A"])).code).toBe(1);
    await twin.stopWatch(0);
    expect((await twin.runCli(["devices", "rename", "Desk A"])).code).toBe(0);
    const saved = JSON.parse(
      await readFile(path.join(twin.stateDir, "settings.json"), "utf8"),
    ) as { deviceName: string };
    expect(saved.deviceName).toBe("Desk A");
    const renamed = await twin.runCli(["devices"]);
    expect(deviceRows(renamed.stdout).find((r) => r[0] === selfId)?.[1]).toBe("Desk A");

    // An unconfigured state dir exits 78 for all three.
    for (
      const args of [["devices"], ["devices", "rename", "X"], ["devices", "revoke", "x"]]
    ) {
      expect(await runInStateDir(`${fresh}/state`, `${fresh}/twin`, args)).toBe(78);
    }
  } finally {
    await pair.stop();
    await rm(fresh, { recursive: true, force: true });
  }
});
