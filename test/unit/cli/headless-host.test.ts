import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { defaultStateDir, HeadlessHost, STATUS_FILE } from "../../../cli/host.ts";
import { deriveKeys, makeVerifier } from "../../../core/crypto.ts";
import { b64encode } from "../../../core/protocol.ts";
import { clearLog, log, RECENT_LOG_FILE } from "../../../plugin/plumbing/log.ts";
import { DEFAULT_SETTINGS } from "../../../plugin/plumbing/settings-types.ts";
import { parseActivity } from "../../../plugin/sync/activity-log.ts";
import pkg from "../../../package.json" with { type: "json" };

const TEST_KDF = { ops: 1, mem: 8192 };

async function makeDirs(): Promise<{ twinDir: string; stateDir: string; cleanup: () => void }> {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: "geode-host-" }));
  const twinDir = `${root}/twin`;
  const stateDir = `${root}/state`;
  await Deno.mkdir(twinDir);
  return {
    twinDir,
    stateDir,
    cleanup: () => Deno.removeSync(root, { recursive: true }),
  };
}

Deno.test("HeadlessHost - defaultStateDir respects XDG_STATE_HOME and HOME", () => {
  const prevXdg = Deno.env.get("XDG_STATE_HOME");
  const prevHome = Deno.env.get("HOME");
  try {
    Deno.env.set("XDG_STATE_HOME", "/tmp/custom-xdg/");
    assertEquals(defaultStateDir(), "/tmp/custom-xdg/geode");
    Deno.env.delete("XDG_STATE_HOME");
    Deno.env.set("HOME", "/tmp/custom-home");
    assertEquals(defaultStateDir(), "/tmp/custom-home/.local/state/geode");
  } finally {
    if (prevXdg === undefined) Deno.env.delete("XDG_STATE_HOME");
    else Deno.env.set("XDG_STATE_HOME", prevXdg);
    if (prevHome === undefined) Deno.env.delete("HOME");
    else Deno.env.set("HOME", prevHome);
  }
});

Deno.test("HeadlessHost - creates stateDir at 0700 and re-chmods existing dir", async () => {
  const d = await makeDirs();
  try {
    const host1 = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      const mode = (await Deno.stat(d.stateDir)).mode! & 0o777;
      assertEquals(mode, 0o700);
    } finally {
      await host1.shutdown();
    }

    await Deno.chmod(d.stateDir, 0o755);
    const host2 = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      const mode = (await Deno.stat(d.stateDir)).mode! & 0o777;
      assertEquals(mode, 0o700);
    } finally {
      await host2.shutdown();
    }
  } finally {
    d.cleanup();
  }
});

Deno.test("HeadlessHost - settings merge onto defaults, round trip at 0600, and corrupt JSON throws", async () => {
  const d = await makeDirs();
  try {
    const host1 = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      assertEquals(host1.pluginSettings, DEFAULT_SETTINGS);
      host1.pluginSettings.vaultId = "vault-1";
      host1.pluginSettings.deviceName = "headless-box";
      await host1.saveSettings();
      const mode = (await Deno.stat(`${d.stateDir}/settings.json`)).mode! & 0o777;
      assertEquals(mode, 0o600);
    } finally {
      await host1.shutdown();
    }

    const host2 = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      assertEquals(host2.pluginSettings.vaultId, "vault-1");
      assertEquals(host2.pluginSettings.deviceName, "headless-box");
      assertEquals(host2.pluginSettings.unlockTimeoutHours, DEFAULT_SETTINGS.unlockTimeoutHours);
    } finally {
      await host2.shutdown();
    }

    await Deno.writeTextFile(`${d.stateDir}/settings.json`, "{corrupt json");
    assertThrows(() => new HeadlessHost(d.twinDir, d.stateDir));

    // Lock was not leaked by the failed constructor: fixing the file allows opening again.
    await Deno.remove(`${d.stateDir}/settings.json`);
    const host3 = new HeadlessHost(d.twinDir, d.stateDir);
    await host3.shutdown();
  } finally {
    d.cleanup();
  }
});

Deno.test("HeadlessHost - routes pluginDataPath to stateDir and exposes DiskVault surface", async () => {
  const d = await makeDirs();
  const host = new HeadlessHost(d.twinDir, d.stateDir);
  try {
    assertEquals(host.manifest.version, pkg.version);
    assertEquals(host.app.vault.configDir, ".obsidian");
    assert(host.activity !== null);
    assert(host.statusBar !== null);
    assertEquals(host.settingTab, null);
    host.app.vault.on("modify", () => {});
    host.app.vault.off("modify", () => {});

    const path = host.pluginDataPath("local-files.json");
    await host.app.vault.adapter.writeBinary(path, new TextEncoder().encode("[]"));
    assertEquals(await Deno.readTextFile(`${d.stateDir}/local-files.json`), "[]");
    let twinCount = 0;
    for await (const _ of Deno.readDir(d.twinDir)) twinCount++;
    assertEquals(twinCount, 0);
  } finally {
    await host.shutdown();
    d.cleanup();
  }
});

Deno.test("HeadlessHost - key-cache shim round trips at 0600, clears on null, and rejects expired cache", async () => {
  const d = await makeDirs();
  try {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const keys = await deriveKeys("secret-pass", salt, {
      opsLimit: TEST_KDF.ops,
      memLimit: TEST_KDF.mem,
    });
    const verifier = b64encode(await makeVerifier(keys));

    const host = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      // Null clear when absent ignores NotFound.
      host.app.saveLocalStorage("key-cache", null);
      assertEquals(host.app.loadLocalStorage("key-cache"), null);

      host.pluginSettings.salt = b64encode(salt);
      host.pluginSettings.verifier = verifier;
      host.pluginSettings.argon2Params = TEST_KDF;
      await host.saveSettings();

      const validPayload = JSON.stringify({
        content_key: b64encode(keys.content_key),
        mac_key: b64encode(keys.mac_key),
        nonce_key: b64encode(keys.nonce_key),
        cached_at: Date.now(),
      });
      host.app.saveLocalStorage("key-cache", validPayload);
      const mode = (await Deno.stat(`${d.stateDir}/key-cache.json`)).mode! & 0o777;
      assertEquals(mode, 0o600);
      assertEquals(host.app.loadLocalStorage("key-cache"), validPayload);

      await host.unlock();
      assert(host.isUnlocked);
      assert(host.keys !== null);
      assert(host.syncManager !== null);
      assertEquals(host.transport?.getState(), "disconnected");

      // No activity-log.json created before any activity is recorded.
      await assertRejects(() => Deno.stat(`${d.stateDir}/activity-log.json`), Deno.errors.NotFound);

      // Clearing with null deletes key-cache.json.
      host.app.saveLocalStorage("key-cache", null);
      assertEquals(host.app.loadLocalStorage("key-cache"), null);
      await assertRejects(() => Deno.stat(`${d.stateDir}/key-cache.json`), Deno.errors.NotFound);
    } finally {
      await host.shutdown();
    }

    // Expired cache fails unlock and removes the stale file.
    const hostExpired = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      const expiredPayload = JSON.stringify({
        content_key: b64encode(keys.content_key),
        mac_key: b64encode(keys.mac_key),
        nonce_key: b64encode(keys.nonce_key),
        cached_at: Date.now() - 48 * 60 * 60 * 1000,
      });
      hostExpired.app.saveLocalStorage("key-cache", expiredPayload);
      await hostExpired.unlock();
      assertEquals(hostExpired.isUnlocked, false);
      assertEquals(hostExpired.keys, null);
      await assertRejects(() => Deno.stat(`${d.stateDir}/key-cache.json`), Deno.errors.NotFound);
    } finally {
      await hostExpired.shutdown();
    }
  } finally {
    d.cleanup();
  }
});

Deno.test("HeadlessHost - unlock with passphrase file trims trailing newline, writes cache, and resumes from cache", async () => {
  const d = await makeDirs();
  try {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const keys = await deriveKeys("my-passphrase", salt, {
      opsLimit: TEST_KDF.ops,
      memLimit: TEST_KDF.mem,
    });
    const verifier = b64encode(await makeVerifier(keys));
    const passFile = `${d.twinDir}/../pass.txt`;
    await Deno.writeTextFile(passFile, "my-passphrase\n");

    const host1 = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      host1.pluginSettings.salt = b64encode(salt);
      host1.pluginSettings.verifier = verifier;
      host1.pluginSettings.argon2Params = TEST_KDF;
      await host1.saveSettings();

      await host1.unlock(passFile);
      assert(host1.isUnlocked);
      assertEquals(host1.keys?.content_key, keys.content_key);
      const cacheMode = (await Deno.stat(`${d.stateDir}/key-cache.json`)).mode! & 0o777;
      assertEquals(cacheMode, 0o600);
    } finally {
      await host1.shutdown();
    }

    // Second host unlocks from cached keys without a passphrase file.
    const host2 = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      await host2.unlock();
      assert(host2.isUnlocked);
      assertEquals(host2.keys?.content_key, keys.content_key);
    } finally {
      await host2.shutdown();
    }
  } finally {
    d.cleanup();
  }
});

Deno.test("HeadlessHost - unlock on unconfigured host stays locked without throwing", async () => {
  const d = await makeDirs();
  const host = new HeadlessHost(d.twinDir, d.stateDir);
  try {
    const passFile = `${d.twinDir}/../pass.txt`;
    await Deno.writeTextFile(passFile, "anything\n");
    await host.unlock();
    assertEquals(host.isUnlocked, false);
    await host.unlock(passFile);
    assertEquals(host.isUnlocked, false);
    assertEquals(host.keys, null);
  } finally {
    await host.shutdown();
    d.cleanup();
  }
});

Deno.test("HeadlessHost - lock rejects second host, releases on shutdown, and frees on killed child", async () => {
  const d = await makeDirs();
  try {
    const host1 = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      assertThrows(() => new HeadlessHost(d.twinDir, d.stateDir));
      const lockMode = (await Deno.stat(`${d.stateDir}/daemon.lock`)).mode! & 0o777;
      assertEquals(lockMode, 0o600);
    } finally {
      await host1.shutdown();
    }

    const host2 = new HeadlessHost(d.twinDir, d.stateDir);
    await host2.shutdown();

    // Child process holds the lock until killed; parent fails while alive and succeeds after SIGKILL.
    const hostUrl = new URL("../../../cli/host.ts", import.meta.url).href;
    const script = [
      `import { HeadlessHost } from ${JSON.stringify(hostUrl)};`,
      `new HeadlessHost(${JSON.stringify(d.twinDir)}, ${JSON.stringify(d.stateDir)});`,
      `console.log("LOCKED");`,
      `setInterval(() => {}, 60000);`,
    ].join("\n");
    const child = new Deno.Command(Deno.execPath(), {
      args: ["eval", script],
      stdin: "null",
      stdout: "piped",
      stderr: "inherit",
    }).spawn();

    const reader = child.stdout.getReader();
    try {
      let buf = "";
      while (!buf.includes("LOCKED")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("child exited before locking");
        buf += new TextDecoder().decode(value);
      }
      assertThrows(() => new HeadlessHost(d.twinDir, d.stateDir));
    } finally {
      await reader.cancel();
      child.kill("SIGKILL");
      await child.status;
    }

    const host3 = new HeadlessHost(d.twinDir, d.stateDir);
    await host3.shutdown();
  } finally {
    d.cleanup();
  }
});

Deno.test("HeadlessHost - shutdown clears keys, stops session, and is idempotent", async () => {
  const d = await makeDirs();
  const host = new HeadlessHost(d.twinDir, d.stateDir);
  try {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const keys = await deriveKeys("pw", salt, {
      opsLimit: TEST_KDF.ops,
      memLimit: TEST_KDF.mem,
    });
    host.pluginSettings.salt = b64encode(salt);
    host.pluginSettings.verifier = b64encode(await makeVerifier(keys));
    host.pluginSettings.argon2Params = TEST_KDF;
    const passFile = `${d.twinDir}/../pass.txt`;
    await Deno.writeTextFile(passFile, "pw\n");
    await host.unlock(passFile);
    assert(host.isUnlocked);

    await host.shutdown();
    assertEquals(host.isUnlocked, false);
    assertEquals(host.keys, null);
    assertEquals(host.syncManager, null);
    assertEquals(host.state, null);
    assertEquals(host.eventHandler, null);

    // Second shutdown is a no-op.
    await host.shutdown();
  } finally {
    await host.shutdown();
    d.cleanup();
  }
});

Deno.test("HeadlessHost - detectRejoin reads state dir and passphrase-changed locks with rekeyElsewhere", async () => {
  const d = await makeDirs();
  const host = new HeadlessHost(d.twinDir, d.stateDir);
  try {
    host.pluginSettings.vaultId = "v1";
    assertEquals(await host.detectRejoin("v1"), false);
    await host.app.vault.adapter.writeBinary(
      host.pluginDataPath("sync-cursor.json"),
      new TextEncoder().encode(JSON.stringify({ last_seen_seq: 5 })),
    );
    assertEquals(await host.detectRejoin("v1"), true);
    assertEquals(await host.detectRejoin("v2"), false);

    const salt = crypto.getRandomValues(new Uint8Array(16));
    const keys = await deriveKeys("pw", salt, {
      opsLimit: TEST_KDF.ops,
      memLimit: TEST_KDF.mem,
    });
    host.pluginSettings.salt = b64encode(salt);
    host.pluginSettings.verifier = b64encode(await makeVerifier(keys));
    host.pluginSettings.argon2Params = TEST_KDF;
    const passFile = `${d.twinDir}/../pass.txt`;
    await Deno.writeTextFile(passFile, "pw\n");
    await host.unlock(passFile);
    assert(host.isUnlocked);

    host.onHelloRekey("passphrase-changed");
    assertEquals(host.rekeyElsewhere, true);
    assertEquals(host.isUnlocked, false);
    assertEquals(host.keys, null);
    await assertRejects(() => Deno.stat(`${d.stateDir}/key-cache.json`), Deno.errors.NotFound);
  } finally {
    await host.shutdown();
    d.cleanup();
  }
});

Deno.test("HeadlessHost - wrong passphrase unlock returns false and stays locked", async () => {
  const d = await makeDirs();
  const host = new HeadlessHost(d.twinDir, d.stateDir);
  try {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const keys = await deriveKeys("right-pw", salt, {
      opsLimit: TEST_KDF.ops,
      memLimit: TEST_KDF.mem,
    });
    host.pluginSettings.salt = b64encode(salt);
    host.pluginSettings.verifier = b64encode(await makeVerifier(keys));
    host.pluginSettings.argon2Params = TEST_KDF;
    const passFile = `${d.twinDir}/../wrong-pass.txt`;
    await Deno.writeTextFile(passFile, "wrong-pw\n");

    const ok = await host.unlock(passFile);
    assertEquals(ok, false);
    assertEquals(host.isUnlocked, false);
    assertEquals(host.keys, null);
  } finally {
    await host.shutdown();
    d.cleanup();
  }
});

Deno.test("HeadlessHost - shutdown awaits pending restart and blocks late restarts", async () => {
  const d = await makeDirs();
  const host = new HeadlessHost(d.twinDir, d.stateDir);
  try {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const keys = await deriveKeys("pw", salt, {
      opsLimit: TEST_KDF.ops,
      memLimit: TEST_KDF.mem,
    });
    host.pluginSettings.salt = b64encode(salt);
    host.pluginSettings.verifier = b64encode(await makeVerifier(keys));
    host.pluginSettings.argon2Params = TEST_KDF;
    const passFile = `${d.twinDir}/../pass.txt`;
    await Deno.writeTextFile(passFile, "pw\n");
    await host.unlock(passFile);

    // Block the next openSessionState readBinary so restartUnlockedSession pauses mid-flight.
    let releaseRead!: () => void;
    const readBlocked = new Promise<void>((resolve) => {
      const origRead = host.app.vault.adapter.readBinary;
      let blockedOnce = false;
      host.app.vault.adapter.readBinary = async (path: string) => {
        if (!blockedOnce && path === host.pluginDataPath("local-files.json")) {
          blockedOnce = true;
          resolve();
          await new Promise<void>((r) => {
            releaseRead = r;
          });
        }
        return await origRead(path);
      };
    });

    host.onHelloRekey("rekey-in-progress");
    host.onHelloRekey("ok");
    await readBlocked;

    let shutdownDone = false;
    const shutting = host.shutdown().then(() => {
      shutdownDone = true;
    });
    const concurrentShutdown = host.shutdown();
    let concurrentDone = false;
    void concurrentShutdown.then(() => {
      concurrentDone = true;
    });

    await Promise.resolve();
    assertEquals(shutdownDone, false);
    assertEquals(concurrentDone, false);

    releaseRead();
    await Promise.all([shutting, concurrentShutdown]);
    assertEquals(host.isUnlocked, false);
    assertEquals(host.keys, null);
    assertEquals(host.syncManager, null);
    assertEquals(host.eventHandler, null);
    assertEquals(host.state, null);

    // A restart triggered after shutdown began is a no-op.
    host.keys = keys;
    await host.restartUnlockedSession();
    assertEquals(host.syncManager, null);
    assertEquals(host.eventHandler, null);
    assertEquals(host.state, null);
  } finally {
    await host.shutdown();
    d.cleanup();
  }
});

Deno.test("HeadlessHost - concurrent saveSettings are serialized at 0600 and awaited by shutdown", async () => {
  const d = await makeDirs();
  const host = new HeadlessHost(d.twinDir, d.stateDir);
  const origWriteTextFile = Deno.writeTextFile;
  try {
    let releaseFirstWrite!: () => void;
    let firstWriteEnteredResolve!: () => void;
    const firstWriteEntered = new Promise<void>((r) => {
      firstWriteEnteredResolve = r;
    });
    let intercepted = false;
    Deno.writeTextFile = async (path, data, options) => {
      const p = String(path);
      if (!intercepted && p.startsWith(`${d.stateDir}/settings.json`)) {
        intercepted = true;
        firstWriteEnteredResolve();
        await new Promise<void>((r) => {
          releaseFirstWrite = r;
        });
      }
      return await origWriteTextFile(path, data, options);
    };

    host.pluginSettings.deviceName = "first";
    const p1 = host.saveSettings();
    await firstWriteEntered;

    host.pluginSettings.deviceName = "second";
    const p2 = host.saveSettings();
    host.onVaultNameResolved("healed-vault");

    let shutdownDone = false;
    const shutting = host.shutdown().then(() => {
      shutdownDone = true;
    });
    await Promise.resolve();
    assertEquals(shutdownDone, false);

    releaseFirstWrite();
    await Promise.all([p1, p2, shutting]);

    const parsed = JSON.parse(await Deno.readTextFile(`${d.stateDir}/settings.json`));
    assertEquals(parsed.deviceName, "second");
    assertEquals(parsed.vaultName, "healed-vault");
    const mode = (await Deno.stat(`${d.stateDir}/settings.json`)).mode! & 0o777;
    assertEquals(mode, 0o600);
    await assertRejects(() => Deno.stat(`${d.stateDir}/settings.json.tmp`), Deno.errors.NotFound);
  } finally {
    Deno.writeTextFile = origWriteTextFile;
    await host.shutdown();
    d.cleanup();
  }
});

Deno.test("HeadlessHost - constructor closes lock file when tryLockSync throws", async () => {
  const d = await makeDirs();
  const origTryLockSync = Deno.FsFile.prototype.tryLockSync;
  Deno.FsFile.prototype.tryLockSync = () => {
    throw new Error("simulated tryLockSync failure");
  };
  try {
    assertThrows(() => new HeadlessHost(d.twinDir, d.stateDir), Error, "simulated tryLockSync");
  } finally {
    Deno.FsFile.prototype.tryLockSync = origTryLockSync;
    d.cleanup();
  }
});

Deno.test("HeadlessHost - beginRejoinRebuild resets stale lastRejoinBackup before running", async () => {
  const d = await makeDirs();
  try {
    const host = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      host.lastRejoinBackup = { count: 2, folder: "Geode backup/old" };
      await assertRejects(() => host.beginRejoinRebuild(), Error);
      assertEquals(host.lastRejoinBackup, null);
    } finally {
      await host.shutdown();
    }
  } finally {
    d.cleanup();
  }
});

Deno.test("HeadlessHost - activity recorder flushes on shutdown, reloads, and respects clear", async () => {
  const d = await makeDirs();
  try {
    const host1 = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      host1.pluginSettings.deviceName = "twin-box";
      host1.pluginSettings.deviceId = "dev-1";
      host1.activity.record({ path: "notes/a.md", kind: "upload" });
    } finally {
      await host1.shutdown();
    }

    const raw = await Deno.readTextFile(`${d.stateDir}/activity-log.json`);
    const entries = parseActivity(raw);
    assertEquals(entries?.map((e) => e.path), ["notes/a.md"]);

    const host2 = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      assertEquals(host2.activity.entries.get("notes/a.md")?.kind, "upload");
      host2.activity.clear();
      await Deno.remove(`${d.stateDir}/activity-log.json`);
    } finally {
      await host2.shutdown();
    }
    await assertRejects(() => Deno.stat(`${d.stateDir}/activity-log.json`), Deno.errors.NotFound);
  } finally {
    d.cleanup();
  }
});

Deno.test("HeadlessHost - log persistence writes recent-log.jsonl, drains on shutdown, and restores on restart", async () => {
  const d = await makeDirs();
  clearLog();
  try {
    const host1 = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      host1.pluginSettings.serverUrl = "http://127.0.0.1:1";
      host1.pluginSettings.vaultId = "v1";
      host1.pluginSettings.deviceToken = "tok";
      log.info("twin-saved-info", { step: 1 });
    } finally {
      await host1.shutdown();
    }

    const firstText = await Deno.readTextFile(`${d.stateDir}/${RECENT_LOG_FILE}`);
    assert(firstText.includes("twin-saved-info"));
    clearLog();

    const host2 = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      host2.pluginSettings.serverUrl = "http://127.0.0.1:1";
      host2.pluginSettings.vaultId = "v1";
      host2.pluginSettings.deviceToken = "tok";
      log.warn("twin-second-warn");
    } finally {
      await host2.shutdown();
    }

    const secondText = await Deno.readTextFile(`${d.stateDir}/${RECENT_LOG_FILE}`);
    assert(secondText.includes("twin-saved-info"));
    assert(secondText.includes("--- restarted ---"));
    assert(secondText.includes("twin-second-warn"));
  } finally {
    clearLog();
    d.cleanup();
  }
});

Deno.test("HeadlessHost - statusBar writes minimal status.json coalesced and removes on shutdown", async () => {
  const d = await makeDirs();
  try {
    const host = new HeadlessHost(d.twinDir, d.stateDir);
    try {
      host.statusBar!.updateState("connecting");
      host.statusBar!.updatePending(4);
      host.statusBar!.updatePending(2);
      host.statusBar!.updateDropped(1);
      host.statusBar!.updateState("live");

      // Wait for coalesced writes to land on disk.
      for (let i = 0; i < 50; i++) {
        try {
          const parsed = JSON.parse(await Deno.readTextFile(`${d.stateDir}/${STATUS_FILE}`));
          if (parsed.state === "live" && parsed.pending === 2 && parsed.dropped === 1) break;
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      const parsed = JSON.parse(await Deno.readTextFile(`${d.stateDir}/${STATUS_FILE}`));
      assertEquals(Object.keys(parsed).sort(), ["dropped", "pending", "state"]);
      assertEquals(parsed, { state: "live", pending: 2, dropped: 1 });
    } finally {
      await host.shutdown();
    }
    await assertRejects(() => Deno.stat(`${d.stateDir}/${STATUS_FILE}`), Deno.errors.NotFound);
  } finally {
    d.cleanup();
  }
});
