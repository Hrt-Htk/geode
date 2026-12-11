// #130: unit tests for CLI argument parsing and exit-64 validation.

import { assert, assertEquals } from "@std/assert";
import { defaultStateDir } from "../../../cli/host.ts";
import { parseCliArgs } from "../../../cli/main.ts";

function makeEnv(vars: Record<string, string | undefined> = {}) {
  return {
    get: (key: string) => vars[key],
  };
}

Deno.test("cli-args - dispatches join with --flag=value and env precedence", () => {
  const res = parseCliArgs(
    [
      "join",
      "--server=https://sync.example.com",
      "--vault",
      "v-123",
      "--device=twin-box",
      "--admin-token-file",
      "/tmp/tok",
      "--passphrase-file=/tmp/pass",
      "--state-dir=/tmp/cli-state",
      "--twin",
      "/tmp/cli-twin",
      "--verbose",
    ],
    makeEnv({
      GEODE_STATE_DIR: "/tmp/env-state",
      GEODE_TWIN_DIR: "/tmp/env-twin",
    }),
  );
  assertEquals(res, {
    ok: true,
    help: false,
    command: {
      kind: "join",
      serverUrl: "https://sync.example.com",
      vaultId: "v-123",
      deviceName: "twin-box",
      adminTokenFile: "/tmp/tok",
      passphraseFile: "/tmp/pass",
      stateDir: "/tmp/cli-state",
      twinDir: "/tmp/cli-twin",
      verbose: true,
    },
  });
});

Deno.test("cli-args - stateDir and twinDir fall back to GEODE env then defaults", () => {
  const fromEnv = parseCliArgs(
    ["status"],
    makeEnv({ GEODE_STATE_DIR: "/tmp/env-state", GEODE_TWIN_DIR: "/tmp/env-twin" }),
  );
  assertEquals(fromEnv.ok, true);
  if (fromEnv.ok && !fromEnv.help) {
    assertEquals(fromEnv.command.stateDir, "/tmp/env-state");
    assertEquals(fromEnv.command.twinDir, "/tmp/env-twin");
  }

  const fromEmptyEnv = parseCliArgs(
    ["status"],
    makeEnv({ GEODE_STATE_DIR: "", GEODE_TWIN_DIR: "" }),
  );
  assertEquals(fromEmptyEnv.ok, true);
  if (fromEmptyEnv.ok && !fromEmptyEnv.help) {
    assertEquals(fromEmptyEnv.command.stateDir, defaultStateDir());
    assertEquals(fromEmptyEnv.command.twinDir, ".");
  }

  const fromDefault = parseCliArgs(["status"], makeEnv({}));
  assertEquals(fromDefault.ok, true);
  if (fromDefault.ok && !fromDefault.help) {
    assertEquals(fromDefault.command.stateDir, defaultStateDir());
    assertEquals(fromDefault.command.twinDir, ".");
  }
});

Deno.test("cli-args - rejects --passphrase and --admin-token on argv with 64", () => {
  for (
    const argv of [
      ["sync", "--passphrase", "secret"],
      ["sync", "--passphrase=secret"],
      ["join", "--server", "https://x", "--vault", "v", "--admin-token", "tok"],
      ["join", "--server", "https://x", "--vault", "v", "--admin-token=tok"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - rejects unknown flags, bad commands, and extra positionals with 64", () => {
  for (
    const argv of [
      [],
      ["unknown-cmd"],
      ["status", "--watch"],
      ["status", "--bogus=1"],
      ["leave", "--server", "https://x"],
      ["unlock", "extra"],
      ["holds", "bogus"],
      ["holds", "resolve", "extra"],
      ["join", "--server", "https://x"],
      ["join", "--vault", "v"],
      ["sync", "--timeout", "0"],
      ["sync", "--timeout", "abc"],
      ["status", "--state-dir"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - validates holds resolve modes and repeatable --delete", () => {
  const missingMode = parseCliArgs(["holds", "resolve"], makeEnv());
  assertEquals(missingMode.ok, false);
  if (!missingMode.ok) assertEquals(missingMode.exitCode, 64);

  const conflict = parseCliArgs(["holds", "resolve", "--restore-all", "--delete-all"], makeEnv());
  assertEquals(conflict.ok, false);
  if (!conflict.ok) assertEquals(conflict.exitCode, 64);

  const conflictDel = parseCliArgs(
    ["holds", "resolve", "--restore-all", "--delete", "a.md"],
    makeEnv(),
  );
  assertEquals(conflictDel.ok, false);
  if (!conflictDel.ok) assertEquals(conflictDel.exitCode, 64);

  const delMulti = parseCliArgs(
    ["holds", "resolve", "--delete", "a.md", "--delete=b/c.md", "--passphrase-file", "/tmp/p"],
    makeEnv(),
  );
  assertEquals(delMulti, {
    ok: true,
    help: false,
    command: {
      kind: "holds-resolve",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      passphraseFile: "/tmp/p",
      mode: { kind: "delete", paths: ["a.md", "b/c.md"] },
    },
  });

  const restore = parseCliArgs(["holds", "resolve", "--restore-all"], makeEnv());
  assertEquals(restore.ok, true);
  if (restore.ok && !restore.help) {
    assertEquals(restore.command.kind, "holds-resolve");
    if (restore.command.kind === "holds-resolve") {
      assertEquals(restore.command.mode, { kind: "restore-all" });
    }
  }
});

Deno.test("cli-args - sync defaults and --help handling", () => {
  const sync = parseCliArgs(["sync", "--watch"], makeEnv());
  assertEquals(sync.ok, true);
  if (sync.ok && !sync.help) {
    assertEquals(sync.command.kind, "sync");
    if (sync.command.kind === "sync") {
      assertEquals(sync.command.watch, true);
      assertEquals(sync.command.timeoutSec, 120);
    }
  }

  const help = parseCliArgs(["--help"], makeEnv());
  assertEquals(help, { ok: true, help: true });

  const subHelp = parseCliArgs(["sync", "-h"], makeEnv());
  assertEquals(subHelp, { ok: true, help: true });
});

Deno.test("cli-args - parses pause, resume, resync and rejects retry or invalid flags with 64", () => {
  const pause = parseCliArgs(["pause"], makeEnv());
  assertEquals(pause, {
    ok: true,
    help: false,
    command: { kind: "pause", stateDir: defaultStateDir(), twinDir: ".", verbose: false },
  });

  const resume = parseCliArgs(["resume", "--passphrase-file", "/tmp/p"], makeEnv());
  assertEquals(resume, {
    ok: true,
    help: false,
    command: {
      kind: "resume",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      passphraseFile: "/tmp/p",
    },
  });

  const resync = parseCliArgs(["resync", "--passphrase-file=/tmp/p"], makeEnv());
  assertEquals(resync, {
    ok: true,
    help: false,
    command: {
      kind: "resync",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      passphraseFile: "/tmp/p",
    },
  });

  for (
    const argv of [
      ["retry"],
      ["pause", "--passphrase-file", "/tmp/p"],
      ["pause", "extra"],
      ["resume", "extra"],
      ["resync", "extra"],
      ["resume", "--passphrase", "secret"],
      ["resync", "--passphrase=secret"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - parses history, show, and restore with path and seq positionals", () => {
  const history = parseCliArgs(["history", "notes/a.md"], makeEnv());
  assertEquals(history, {
    ok: true,
    help: false,
    command: {
      kind: "history",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      path: "notes/a.md",
      passphraseFile: undefined,
    },
  });

  const show = parseCliArgs(
    ["show", "notes/a.md", "42", "--passphrase-file", "/tmp/p"],
    makeEnv(),
  );
  assertEquals(show, {
    ok: true,
    help: false,
    command: {
      kind: "show",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      path: "notes/a.md",
      seq: 42,
      passphraseFile: "/tmp/p",
    },
  });

  const restore = parseCliArgs(["restore", "notes/b.md", "7"], makeEnv());
  assertEquals(restore, {
    ok: true,
    help: false,
    command: {
      kind: "restore",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      path: "notes/b.md",
      seq: 7,
      passphraseFile: undefined,
    },
  });
});

Deno.test("cli-args - keeps numeric-looking path positionals as strings and accepts only plain-digit seq", () => {
  const zeroPadded = parseCliArgs(["history", "007"], makeEnv());
  assertEquals(zeroPadded, {
    ok: true,
    help: false,
    command: {
      kind: "history",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      path: "007",
      passphraseFile: undefined,
    },
  });

  for (const path of ["1e3", "0x10", "07.5"]) {
    const res = parseCliArgs(["history", path], makeEnv());
    assertEquals(res.ok, true);
    if (res.ok && !res.help && res.command.kind === "history") {
      assertEquals(res.command.path, path);
    }
  }

  for (
    const argv of [
      ["show", "notes/a.md", "1e2"],
      ["restore", "notes/a.md", "0x10"],
      ["restore", "notes/a.md", "7.0"],
      ["restore", "notes/a.md", "+7"],
      ["restore", "notes/a.md", "0"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - rejects bad history, show, and restore usage with 64", () => {
  for (
    const argv of [
      ["history"],
      ["history", "a.md", "extra"],
      ["show"],
      ["show", "a.md"],
      ["restore"],
      ["restore", "a.md"],
      ["restore", "a.md", "0"],
      ["restore", "a.md", "-1"],
      ["restore", "a.md", "abc"],
      ["restore", "a.md", "1.5"],
      ["history", "../escape.md"],
      ["history", "notes/../a.md"],
      ["history", "notes/\u0000a.md"],
      ["show", "notes/a.md", "3", "--diff"],
      ["restore", "notes/a.md", "3", "--diff"],
      ["history", "notes/a.md", "--watch"],
      ["restore", "notes/a.md", "3", "--passphrase", "secret"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - parses activity and logs with global flags only and rejects extra flags/args with 64", () => {
  const activity = parseCliArgs(
    ["activity", "--state-dir", "/tmp/s", "--twin", "/tmp/t"],
    makeEnv(),
  );
  assertEquals(activity, {
    ok: true,
    help: false,
    command: { kind: "activity", stateDir: "/tmp/s", twinDir: "/tmp/t", verbose: false },
  });

  const logs = parseCliArgs(["logs", "--verbose"], makeEnv());
  assertEquals(logs, {
    ok: true,
    help: false,
    command: { kind: "logs", stateDir: defaultStateDir(), twinDir: ".", verbose: true },
  });

  for (
    const argv of [
      ["activity", "--filter", "conflict"],
      ["activity", "--query", "foo"],
      ["activity", "--limit", "10"],
      ["activity", "extra"],
      ["logs", "--level", "warn"],
      ["logs", "--limit", "10"],
      ["logs", "extra"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - parses trash list, restore, purge and retention", () => {
  const list = parseCliArgs(["trash", "--passphrase-file", "/tmp/p"], makeEnv());
  assertEquals(list, {
    ok: true,
    help: false,
    command: {
      kind: "trash",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      passphraseFile: "/tmp/p",
    },
  });

  const restore = parseCliArgs(["trash", "restore", "notes/a.md", "notes/b.md"], makeEnv());
  assertEquals(restore, {
    ok: true,
    help: false,
    command: {
      kind: "trash-restore",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      paths: ["notes/a.md", "notes/b.md"],
      all: false,
      passphraseFile: undefined,
    },
  });

  const purge = parseCliArgs(
    ["trash", "purge", "--all", "--admin-token-file", "/tmp/t"],
    makeEnv(),
  );
  assertEquals(purge, {
    ok: true,
    help: false,
    command: {
      kind: "trash-purge",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      paths: [],
      all: true,
      expired: false,
      adminTokenFile: "/tmp/t",
      passphraseFile: undefined,
    },
  });

  const retention = parseCliArgs(["trash", "retention", "45"], makeEnv());
  assertEquals(retention, {
    ok: true,
    help: false,
    command: {
      kind: "trash-retention",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      days: 45,
    },
  });
});

Deno.test("cli-args - a trash path named twice is targeted once", () => {
  for (const sub of ["restore", "purge"]) {
    const res = parseCliArgs(["trash", sub, "a.md", "/a.md", "b.md", "a.md"], makeEnv());
    assert(res.ok && !res.help && "paths" in res.command);
    assertEquals(res.command.paths, ["a.md", "b.md"]);
  }
});

Deno.test("cli-args - parses export with the target positional and rejects bad export usage with 64", () => {
  const plain = parseCliArgs(["export", "out"], makeEnv());
  assertEquals(plain, {
    ok: true,
    help: false,
    command: {
      kind: "export",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      target: "out",
      passphraseFile: undefined,
    },
  });

  const withPass = parseCliArgs(
    ["export", "/tmp/out", "--passphrase-file", "/tmp/p"],
    makeEnv(),
  );
  assertEquals(withPass, {
    ok: true,
    help: false,
    command: {
      kind: "export",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
      target: "/tmp/out",
      passphraseFile: "/tmp/p",
    },
  });

  for (
    const argv of [
      ["export"],
      ["export", "a", "b"],
      ["export", "out", "--watch"],
      ["export", "out", "--passphrase", "secret"],
      ["export", "out", "--out", "x"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - rejects malformed trash usage with 64", () => {
  for (
    const argv of [
      ["trash", "show"],
      ["trash", "extra"],
      ["trash", "--expired"],
      ["trash", "restore"],
      ["trash", "restore", "--all", "a.md"],
      ["trash", "restore", "../a.md"],
      ["trash", "restore", "--admin-token-file", "/t"],
      ["trash", "purge"],
      ["trash", "purge", "--expired", "--all"],
      ["trash", "purge", "a.md", "--all"],
      ["trash", "purge", "--admin-token", "tok"],
      ["trash", "retention", "0"],
      ["trash", "retention", "abc"],
      ["trash", "retention", "1", "2"],
      ["trash", "retention", "--admin-token-file", "/t"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - parses the devices family and rejects bad names, ids and flags with 64", () => {
  const list = parseCliArgs(["devices"], makeEnv());
  assertEquals(list, {
    ok: true,
    help: false,
    command: { kind: "devices", stateDir: defaultStateDir(), twinDir: ".", verbose: false },
  });

  const rename = parseCliArgs(["devices", "rename", "  Desk A  "], makeEnv());
  assertEquals(rename.ok, true);
  if (rename.ok && !rename.help) {
    assertEquals(rename.command, {
      kind: "devices-rename",
      name: "Desk A",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
    });
  }

  const revoke = parseCliArgs(
    ["devices", "revoke", "dev-2", "--admin-token-file", "/tmp/t"],
    makeEnv(),
  );
  assertEquals(revoke.ok, true);
  if (revoke.ok && !revoke.help) {
    assertEquals(revoke.command, {
      kind: "devices-revoke",
      deviceId: "dev-2",
      adminTokenFile: "/tmp/t",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
    });
  }

  for (
    const argv of [
      ["devices", "rename"],
      ["devices", "rename", ""],
      ["devices", "rename", "x".repeat(65)],
      ["devices", "rename", "a", "b"],
      ["devices", "revoke"],
      ["devices", "revoke", "id", "extra"],
      ["devices", "bogus"],
      ["devices", "--admin-token-file", "/tmp/t"],
      ["devices", "rename", "--admin-token-file", "/tmp/t"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - parses create with name, device, strength and secret files", () => {
  const res = parseCliArgs(
    [
      "create",
      "--server=https://sync.example.com",
      "--name",
      "Fresh Vault",
      "--device",
      "twin-box",
      "--strength",
      "lower",
      "--admin-token-file",
      "/tmp/t",
      "--passphrase-file=/tmp/p",
    ],
    makeEnv(),
  );
  assertEquals(res, {
    ok: true,
    help: false,
    command: {
      kind: "create",
      serverUrl: "https://sync.example.com",
      vaultName: "Fresh Vault",
      deviceName: "twin-box",
      strength: "lower",
      adminTokenFile: "/tmp/t",
      passphraseFile: "/tmp/p",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
    },
  });

  const bare = parseCliArgs(["create", "--server", "https://x", "--name", "V"], makeEnv());
  assertEquals(bare.ok, true);
  if (bare.ok && !bare.help && bare.command.kind === "create") {
    assertEquals(bare.command.strength, "standard");
    assertEquals(bare.command.deviceName, undefined);
    assertEquals(bare.command.adminTokenFile, undefined);
    assertEquals(bare.command.passphraseFile, undefined);
  }
});

Deno.test("cli-args - rejects bad create usage with 64", () => {
  for (
    const argv of [
      ["create"],
      ["create", "--server", "https://x"],
      ["create", "--name", "V"],
      ["create", "--server", "https://x", "--name", ""],
      ["create", "--server", "https://x", "--name", "x".repeat(65)],
      ["create", "--server", "https://x", "--name", "V", "--device", "x".repeat(65)],
      ["create", "--server", "https://x", "--name", "V", "--strength", "max"],
      ["create", "--server", "https://x", "--name", "V", "extra"],
      ["create", "--server", "https://x", "--name", "V", "--passphrase", "secret"],
      ["create", "--server", "https://x", "--name", "V", "--vault", "v"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - parses vaults, vault rename, server and lock", () => {
  const list = parseCliArgs(
    ["vaults", "--server", "https://x", "--admin-token-file", "/tmp/t"],
    makeEnv(),
  );
  assertEquals(list.ok, true);
  if (list.ok && !list.help && list.command.kind === "vaults") {
    assertEquals(list.command.serverUrl, "https://x");
    assertEquals(list.command.adminTokenFile, "/tmp/t");
  }

  const plain = parseCliArgs(["vaults"], makeEnv());
  assertEquals(plain.ok, true);
  if (plain.ok && !plain.help && plain.command.kind === "vaults") {
    assertEquals(plain.command.serverUrl, undefined);
    assertEquals(plain.command.adminTokenFile, undefined);
  }

  const rename = parseCliArgs(["vault", "rename", "  Renamed Vault  "], makeEnv());
  assertEquals(rename.ok, true);
  if (rename.ok && !rename.help && rename.command.kind === "vault-rename") {
    assertEquals(rename.command.name, "Renamed Vault");
  }

  const server = parseCliArgs(["server", "https://sync.example.com"], makeEnv());
  assertEquals(server.ok, true);
  if (server.ok && !server.help && server.command.kind === "server") {
    assertEquals(server.command.url, "https://sync.example.com");
  }

  const lock = parseCliArgs(["lock"], makeEnv());
  assertEquals(lock, {
    ok: true,
    help: false,
    command: { kind: "lock", stateDir: defaultStateDir(), twinDir: ".", verbose: false },
  });
});

Deno.test("cli-args - rejects bad vaults, vault, server and lock usage with 64", () => {
  for (
    const argv of [
      ["vaults", "extra"],
      ["vaults", "rename", "X"],
      ["vaults", "--passphrase-file", "/tmp/p"],
      ["vaults", "--admin-token", "tok"],
      ["vault"],
      ["vault", "bogus"],
      ["vault", "rename"],
      ["vault", "rename", ""],
      ["vault", "rename", "x".repeat(65)],
      ["vault", "rename", "a", "b"],
      ["server"],
      ["server", "a", "b"],
      ["server", "ftp://x"],
      ["server", ""],
      ["server", "https://x", "--passphrase-file", "/tmp/p"],
      ["lock", "extra"],
      ["lock", "--passphrase-file", "/tmp/p"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - parses the config family (show, get, set, include, exclude)", () => {
  const show = parseCliArgs(["config"], makeEnv());
  assertEquals(show, {
    ok: true,
    help: false,
    command: { kind: "config", stateDir: defaultStateDir(), twinDir: ".", verbose: false },
  });

  for (
    const key of [
      "sync-config",
      "mass-delete-files",
      "mass-delete-percent",
      "unlock-timeout",
      "folders",
      "categories",
      "plugins",
    ]
  ) {
    const res = parseCliArgs(["config", "get", key], makeEnv());
    assertEquals(res, {
      ok: true,
      help: false,
      command: {
        kind: "config-get",
        key: key as never,
        stateDir: defaultStateDir(),
        twinDir: ".",
        verbose: false,
      },
    });
  }

  assertEquals(parseCliArgs(["config", "set", "sync-config", "true"], makeEnv()), {
    ok: true,
    help: false,
    command: {
      kind: "config-set",
      key: "sync-config",
      value: true,
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
    },
  });
  assertEquals(parseCliArgs(["config", "set", "mass-delete-files", "5"], makeEnv()), {
    ok: true,
    help: false,
    command: {
      kind: "config-set",
      key: "mass-delete-files",
      value: 5,
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
    },
  });
  assertEquals(parseCliArgs(["config", "set", "mass-delete-percent", "100"], makeEnv()), {
    ok: true,
    help: false,
    command: {
      kind: "config-set",
      key: "mass-delete-percent",
      value: 100,
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
    },
  });
  assertEquals(parseCliArgs(["config", "set", "unlock-timeout", "48"], makeEnv()), {
    ok: true,
    help: false,
    command: {
      kind: "config-set",
      key: "unlock-timeout",
      value: 48,
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
    },
  });

  assertEquals(
    parseCliArgs(
      ["config", "include", "folder", "/Projects/Active/", "--passphrase-file", "/tmp/p"],
      makeEnv(),
    ),
    {
      ok: true,
      help: false,
      command: {
        kind: "config-include",
        scope: "folder",
        item: "Projects/Active",
        passphraseFile: "/tmp/p",
        stateDir: defaultStateDir(),
        twinDir: ".",
        verbose: false,
      },
    },
  );
  assertEquals(parseCliArgs(["config", "exclude", "category", "hotkeys"], makeEnv()), {
    ok: true,
    help: false,
    command: {
      kind: "config-exclude",
      scope: "category",
      item: "hotkeys",
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
    },
  });
  assertEquals(parseCliArgs(["config", "include", "plugin", "dataview"], makeEnv()), {
    ok: true,
    help: false,
    command: {
      kind: "config-include",
      scope: "plugin",
      item: "dataview",
      passphraseFile: undefined,
      stateDir: defaultStateDir(),
      twinDir: ".",
      verbose: false,
    },
  });
});

Deno.test("cli-args - rejects invalid config keys, bounds, scopes and flags with 64", () => {
  for (
    const argv of [
      ["config", "bogus"],
      ["config", "get"],
      ["config", "get", "trash-retention"],
      ["config", "get", "debug-logging"],
      ["config", "get", "unknown"],
      ["config", "get", "folders", "extra"],
      ["config", "get", "folders", "--passphrase-file", "/tmp/p"],
      ["config", "set", "sync-config"],
      ["config", "set", "sync-config", "yes"],
      ["config", "set", "sync-config", "1"],
      ["config", "set", "debug-logging", "true"],
      ["config", "set", "trash-retention", "7"],
      ["config", "set", "folders", "Projects"],
      ["config", "set", "mass-delete-files", "0"],
      ["config", "set", "mass-delete-files", "-1"],
      ["config", "set", "mass-delete-files", "1.5"],
      ["config", "set", "mass-delete-percent", "0"],
      ["config", "set", "mass-delete-percent", "101"],
      ["config", "set", "unlock-timeout", "0"],
      ["config", "set", "unlock-timeout", "1e2"],
      ["config", "set", "unlock-timeout", "10", "--passphrase-file", "/tmp/p"],
      ["config", "include"],
      ["config", "include", "folder"],
      ["config", "include", "folders", "Projects"],
      ["config", "exclude", "categories", "hotkeys"],
      ["config", "include", "plugins", "dataview"],
      ["config", "include", "category", "bogus"],
      ["config", "include", "plugin", "geode"],
      ["config", "exclude", "plugin", "geode"],
      ["config", "include", "plugin", "a/b"],
      ["config", "include", "plugin", ".."],
      ["config", "include", "plugin", "bad\nname"],
      ["config", "include", "folder", ""],
      ["config", "include", "folder", "/"],
      ["config", "include", "folder", "../escape"],
      ["config", "include", "folder", "Geode backup"],
      ["config", "include", "folder", "Geode backup/sub"],
      ["config", "include", "folder", ".obsidian"],
      ["config", "include", "folder", ".obsidian/snippets"],
      ["config", "exclude", "folder", "Projects", "--passphrase-file", "/tmp/p"],
      ["config", "include", "folder", "Projects", "--passphrase", "secret"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});

Deno.test("cli-args - parses conflicts and conflicts resolve <path> <action>", () => {
  const list = parseCliArgs(["conflicts", "--twin", "/tmp/t"], makeEnv());
  assertEquals(list, {
    ok: true,
    help: false,
    command: { kind: "conflicts", stateDir: defaultStateDir(), twinDir: "/tmp/t", verbose: false },
  });

  for (const action of ["keep-original", "keep-conflict", "keep-both", "remove"] as const) {
    const res = parseCliArgs(
      [
        "conflicts",
        "resolve",
        "notes/a (conflict Laptop 2026-10-12 140205).md",
        action,
        "--passphrase-file",
        "/tmp/p",
      ],
      makeEnv(),
    );
    assertEquals(res, {
      ok: true,
      help: false,
      command: {
        kind: "conflicts-resolve",
        stateDir: defaultStateDir(),
        twinDir: ".",
        verbose: false,
        conflictPath: "notes/a (conflict Laptop 2026-10-12 140205).md",
        action,
        passphraseFile: "/tmp/p",
      },
    });
  }
});

Deno.test("cli-args - rejects malformed conflicts usage with 64", () => {
  for (
    const argv of [
      ["conflicts", "extra"],
      ["conflicts", "--passphrase-file", "/tmp/p"],
      ["conflicts", "--all"],
      ["conflicts", "resolve"],
      ["conflicts", "resolve", "a.md"],
      ["conflicts", "resolve", "a.md", "keep-original", "extra"],
      ["conflicts", "resolve", "a.md", "bogus"],
      ["conflicts", "resolve", "a.md", "--keep-original"],
      ["conflicts", "resolve", "../escape.md", "keep-original"],
      ["conflicts", "resolve", "a.md", "keep-original", "--passphrase", "secret"],
    ]
  ) {
    const res = parseCliArgs(argv, makeEnv());
    assertEquals(res.ok, false, `expected failure for ${JSON.stringify(argv)}`);
    if (!res.ok) assertEquals(res.exitCode, 64);
  }
});
