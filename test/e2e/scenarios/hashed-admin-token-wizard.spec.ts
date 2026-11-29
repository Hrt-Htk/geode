import { expect, test } from "@playwright/test";
import { startServer } from "../fixtures/server";
import { launchUnconfigured } from "../fixtures/fresh";
import { focusSetupWizard, waitForPluginLoaded, waitForUnlocked } from "../helpers/geode";

// #36: verify the setup wizard creates a vault, reads /info with the plain admin
// token, and syncs against a server started with GEODE_ADMIN_TOKEN=sha256:<hex>.
const PASSPHRASE = "hashed-admin-passphrase";
const FILE_PATH = "notes/hashed-admin.md";
const CONTENT = "# hashed admin\ncreated via wizard\n";

test("create-vault wizard provisions and syncs against a server with hashed GEODE_ADMIN_TOKEN", async () => {
  test.slow();
  const server = await startServer({ hashAdminToken: true });
  const obs = await launchUnconfigured(server, { keepStartupModal: true });
  try {
    await waitForPluginLoaded(obs);
    await focusSetupWizard(obs);
    const win = obs.win;
    await win.locator('[data-testid="geode-wizard-create"]').click();
    await win.locator('[data-testid="geode-create-server"]').fill(server.url);
    await win.locator('[data-testid="geode-create-admin"]').fill("e2e");
    await win.locator('[data-testid="geode-create-continue"]').click();
    await win.locator('[data-testid="geode-create-vault-name"]').fill("hashed-admin-vault");
    await win.locator('[data-testid="geode-create-passphrase"]').fill(PASSPHRASE);
    await win.locator('[data-testid="geode-create-confirm"]').fill(PASSPHRASE);
    await win.locator('[data-testid="geode-create-submit"]').click();

    await waitForUnlocked(obs);
    await win.locator('[data-testid="geode-done-submit"]').click();

    await obs.eval(`
      const path = ${JSON.stringify(FILE_PATH)};
      const content = ${JSON.stringify(CONTENT)};
      const folder = path.split("/").slice(0, -1).join("/");
      if (folder && !(await app.vault.adapter.exists(folder))) {
        await app.vault.createFolder(folder);
      }
      await app.vault.create(path, content);
      await app.plugins.plugins.geode.syncManager.handlePendingOps([{ path, kind: "commit" }]);
      return true;
    `);

    const creds = await obs.eval<{ vaultId: string; token: string }>(
      `(() => { const s = app.plugins.plugins.geode.pluginSettings; return { vaultId: s.vaultId, token: s.deviceToken }; })()`,
    );
    expect(creds.vaultId).toBeTruthy();
    expect(creds.token).toBeTruthy();

    // Exercises handleGetVaultInfo's direct validateAdminToken check against sha256:<hex>.
    const infoRes = await fetch(`${server.url}/vaults/${creds.vaultId}/info`, {
      headers: { Authorization: "Bearer e2e" },
    });
    expect(infoRes.status).toBe(200);

    await expect
      .poll(async () => {
        const res = await fetch(`${server.url}/vaults/${creds.vaultId}/heads?after_seq=0`, {
          headers: { Authorization: `Bearer ${creds.token}` },
        });
        if (!res.ok) return 0;
        const body = (await res.text()).trim();
        return body ? body.split("\n").length : 0;
      }, { timeout: 60_000 })
      .toBeGreaterThan(0);

    expect(obs.consoleErrors().filter((e) => e.includes("Failed to fetch"))).toEqual([]);
  } finally {
    await obs.close();
    await server.stop();
  }
});
