---
covers: [cli/*.ts]
---

# CLI (headless twin)

The `cli/` home runs the sync engine (`plugin/session.ts` and friends) against a plain folder,
the vault twin, without Obsidian (epic #1). v1 runs from source with Deno. `cli/` follows the same
size tripwire as `core/` and `plugin/`: at most **500 code lines per file** (review candidate over
300, `scripts/check-loc.ts`).

## DiskVault (`cli/disk-vault.ts`)

`DiskVault` implements the `Vault` shape of `plugin/sync/vault-io.ts` over a folder. It takes a
`twinDir` (the synced folder) and a `stateDir` (sync state, secrets: never inside the twin).

- **Adapter surface:** `readBinary`, `writeBinary`, `remove`, `rename`, `exists`, `stat`,
  `list`, `getAllLoadedFiles()` returning `[]`, `readonly configDir = ".obsidian"`, and no-op
  `on`/`off` event methods so `DiskVault` serves directly as `app.vault` without a wrapper. No
  Obsidian-side write members (`createBinary`, `modifyBinary`, `delete`, `getAbstractFileByPath`):
  writes and removes stay on the single `adapter` path. `adapter.list` powers file enumeration
  through `plugin/sync/enumerate-disk.ts`; there is no in-memory file list.
- **State routing:** `statePath(name)` returns the `"\x00"`-prefixed path the adapter routes to
  `stateDir`. The control-char prefix can never be a legal vault path (`UNPORTABLE_NAME` in
  `plugin/plumbing/settings-types.ts` rejects it), so state files never land in the twin.
- **Confinement:** every path goes through one `resolve()`: it rejects empty paths, `..` segments,
  absolute paths and control characters; resolves the deepest existing ancestor with `Deno.realPath`
  and requires the result to be the twin root or inside it (`root` or `root + "/"` prefix, so a
  sibling folder like `<twin>-evil` fails); and rejects a symlink leaf, so a dangling symlink
  cannot redirect a write outside the twin.
- **mtime:** `writeBinary` sets the file mtime with `Deno.utime` when `opts.mtime` is given and
  `stat` reports `mtime` in integer milliseconds, because the reconciler compares mtimes exactly
  (`plugin/sync/reconciler.ts`, `mtimeMatch`). `stat` returns `null` for a missing path, and
  `exists` is `stat() !== null`: a path under a regular file (ENOTDIR) counts as missing, as
  `plugin/sync/conflict-handler.ts` expects. Writes through such a path still fail.
- **list contract:** `list(dir)` takes a vault-relative directory (`""` is the root) and returns
  vault-relative POSIX paths, skipping symlink entries.

## HeadlessHost (`cli/host.ts`)

`HeadlessHost` implements `SyncSessionHost` (`plugin/session.ts`), `VaultLockHost`
(`plugin/plumbing/vault-lock.ts`), and `FlowHost` (`plugin/sync/flows.ts`) without Obsidian.
UI-only members (`statusBar`, `settingTab`, `activity`) are `null`; `setSyncingProgress` and
`onServerVersion` no-op; `onBlocked`, `onMassDeleteHold`, and `notify` log through
`plugin/plumbing/log.ts`; `isMobile` is `false`; and `manifest.version` comes from `package.json`.
`restartUnlockedSession` routes incomplete rejoins through `beginRejoinRebuild`
(`startRebuildTransport` and `rebuildVault` in `plugin/sync/rebuild-flow.ts`).

- **State directory:** `new HeadlessHost(twinDir, stateDir)` accepts `stateDir` and defaults to
  `defaultStateDir()` (`$XDG_STATE_HOME/geode` or `$HOME/.local/state/geode`). Initialization
  creates `stateDir` with mode `0700` and re-chmods it to `0700` even when it already exists.
- **Files and modes:** host-written files in `stateDir` use mode `0600`:
  - `daemon.lock`: advisory lock file held open for the host's lifetime.
  - `settings.json`: merged onto `DEFAULT_SETTINGS` on load when present; `NotFound` starts from
    defaults, and corrupt JSON throws instead of wiping `deviceToken` or `salt`. `saveSettings()`
    serializes writes and replaces `settings.json` atomically via a `0600` temp-file write and
    rename.
  - `key-cache.json`: local-storage shim for `"key-cache"` (`0600` on write; `null` unlinks it,
    ignoring `NotFound`).
  Engine-written state (`local-files.json`, `sync-cursor.json`, `rekey-cursor.json`,
  `recent-log.jsonl`) routes through `pluginDataPath` / `DiskVault.statePath`; `stateDir` mode
  `0700` blocks outside access.
- **Exclusive lock:** the constructor opens `daemon.lock` and calls `Deno.FsFile.tryLockSync(true)`.
  If `false`, it closes the handle and throws so two hosts never share a `stateDir`. The OS
  releases the lock if the process exits or is killed; `shutdown()` closes the handle without
  unlinking `daemon.lock`.
- **Unattended unlock:** `unlock(passphrasePath?)` tries `tryCachedKeys` first. On cache miss or
  expiry, if `passphrasePath` is given, it reads the passphrase file (trimming one trailing
  newline) and calls `unlockVault`. On an unconfigured host (`salt === ""`), `unlock()` leaves
  `isUnlocked` false without throwing.
- **Shutdown contract:** `HeadlessHost` does not own signal handlers, process exit, or the
  watcher; the CLI entrypoint owns process lifecycle and calls `await host.shutdown()` after
  stopping the watcher. `shutdown()` is memoized (concurrent calls await the same promise) and
  runs in order: mark `shuttingDown` so later restarts no-op, await any in-flight restart (logging
  errors), set `isUnlocked = false`, call `disposeRuntime(this, { clearKeys: true, updateStatus: false })`,
  await any queued `saveSettings()` writes and `awaitStateWrites()`, and close `daemon.lock` in
  `finally`.

## Watcher (`cli/watcher.ts`)

`createWatcher({ twinDir, scan, windowMs = 2_000 })` watches `twinDir` recursively with
`Deno.watchFs` (never `stateDir`) and invokes `scan` (typically `() => host.syncManager?.reconcileNow()`).
It applies no scope filter: the reconciler already filters paths via `isSyncable`.

- **Fixed window:** the first filesystem event opens a `windowMs` timer; subsequent events within
  the window do not extend it.
- **No-overlap:** at most one `scan` runs at a time. If the timer fires while a scan is in flight,
  it sets `pendingRerun` instead of starting a concurrent scan; when the in-flight scan finishes,
  one coalesced rerun starts if `pendingRerun` is set.
- **Stop:** `watcher.stop()` marks the watcher stopped before clearing any pending timer, closing
  the `Deno.watchFs` handle, and awaiting the watch loop and any in-flight scan; once stopped, the
  scan completion path never starts `pendingRerun`.

## Checks covering `cli/`

| Gate | Where |
| --- | --- |
| Types | `deno check server/main.ts core/*.ts cli/*.ts` (`deno.json` task `ci`, `.github/workflows/ci.yml`) |
| deno lint + ESLint | `scripts/standards.ts` (floating promises, function size, complexity, nesting) |
| LOC tripwire | `scripts/check-loc.ts` (`cli: 500`) |
| Duplication | `.jscpd.json` |
| Docs drift | this file's `covers: [cli/*.ts]` |

Tests: `test/unit/cli/disk-vault.test.ts` (CRUD, mtime round trip, list, confinement, state
routing), `test/unit/cli/headless-host.test.ts` (state dir, settings, key cache, unlock, lock,
shutdown), and `test/unit/cli/watcher-doorbell.test.ts` (window coalescing, no-overlap, stop)
against real temp folders.
