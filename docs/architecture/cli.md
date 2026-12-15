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
  `list`, `getAllLoadedFiles()` (via exported `listTwinFilesSync`, skipping symlinks and
  `configDir` while returning `[]` if `twinDir` is absent), `readonly configDir = ".obsidian"`, and
  no-op `on`/`off` event methods so `DiskVault` serves directly as `app.vault` without a wrapper.
  No Obsidian-side write members (`createBinary`, `modifyBinary`, `delete`, `getAbstractFileByPath`):
  writes and removes stay on the single `adapter` path. `adapter.list` powers file enumeration
  through `plugin/sync/enumerate-disk.ts`; `listTwinFilesSync` avoids loading a full file cache
  while keeping `ConflictHandler.getConflictCount` and `geode status` conflict counts accurate.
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
`settingTab` is `null`; `activity` is a real `ActivityRecorder` (`plugin/sync/activity-log.ts`)
loaded from `${stateDir}/activity-log.json` and flushed via `writeActivityFile`; `statusBar`
satisfies `SyncSessionHost["statusBar"]`, `VaultLockHost["statusBar"]`, and
`SyncControlHost["statusBar"]`, persisting minimal live status (`{ state, pending, dropped }`) to
`${stateDir}/status.json` via `writePluginDataFile` coalesced across updates (`updateState`,
`updatePending`, `updateDropped`); `startLogPersistence` (`plugin/plumbing/log.ts`) wires
`${stateDir}/recent-log.jsonl` at construction; `setSyncingProgress` and `onServerVersion` no-op;
`onBlocked`, `onMassDeleteHold`, and `notify` log through `plugin/plumbing/log.ts`; `isMobile` is
`false`; and `manifest.version` comes from `package.json`. `restartUnlockedSession` routes incomplete
rejoins through `beginRejoinRebuild` (`runRejoinRebuild` in `plugin/plumbing/sync-control.ts`,
storing `lastRejoinBackup` on `HeadlessHost`).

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
  Engine- and host-persisted state (`local-files.json`, `sync-cursor.json`, `rekey-cursor.json`,
  `activity-log.json`, `recent-log.jsonl`, and transient `status.json`) routes through
  `pluginDataPath` / `DiskVault.statePath`; `stateDir` mode `0700` blocks outside access.
- **Exclusive lock:** the constructor opens `daemon.lock` and calls `Deno.FsFile.tryLockSync(true)`.
  If `false`, it closes the handle and throws `(stop geode sync --watch first)` so two hosts never
  share a `stateDir`. The OS releases the lock if the process exits or is killed; `shutdown()`
  closes the handle without unlinking `daemon.lock`.
- **Unattended unlock:** `unlock(passphrasePath?)` tries `tryCachedKeys` first. On cache miss or
  expiry, if `passphrasePath` is given, it reads the passphrase file (trimming one trailing
  newline) and calls `unlockVault`. On an unconfigured host (`salt === ""`), `unlock()` leaves
  `isUnlocked` false without throwing.
- **Event hooks:** `new HeadlessHost(twinDir, stateDir, events)` accepts optional `events`
  (`onStop(reason)` for `"mass-delete-hold"`, `"rekey-elsewhere"`, `"blocked"`; `onClean()` from
  `onSyncCycleClean`; `onReconcilerStarted()` from `SyncSessionHost.onReconcilerStarted`).
- **Shutdown contract:** `HeadlessHost` does not own signal handlers, process exit, or the
  watcher; the CLI entrypoint owns process lifecycle and calls `await host.shutdown()` after
  stopping the watcher. `shutdown()` is memoized (concurrent calls await the same promise) and
  runs in order: mark `shuttingDown` and clear pending status writes so later restarts and updates
  no-op, await any in-flight restart (logging errors), set `isUnlocked = false`, call
  `disposeRuntime(this, { clearKeys: true, updateStatus: false })`, flush `activity` if
  `entries.size > 0`, await `logReady` and `await stopLogPersistence()`, await any queued
  `saveSettings()` writes and `awaitStateWrites()`, unlink `status.json` if present, and close
  `daemon.lock` in `finally`.

## Watcher (`cli/watcher.ts`)

`createWatcher({ twinDir, scan, windowMs = 2_000, onError })` watches `twinDir` recursively with
`Deno.watchFs` (never `stateDir`) and invokes `scan` (typically `() => host.syncManager?.reconcileNow()`).
It applies no scope filter: the reconciler already filters paths via `isSyncable`.

- **Fixed window:** the first filesystem event opens a `windowMs` timer; subsequent events within
  the window do not extend it.
- **No-overlap:** at most one `scan` runs at a time. If the timer fires while a scan is in flight,
  it sets `pendingRerun` instead of starting a concurrent scan; when the in-flight scan finishes,
  one coalesced rerun starts if `pendingRerun` is set.
- **Failure & stop:** if `Deno.watchFs` fails or ends prematurely before `stop()`, the watcher logs
  `"watcher failed"` and invokes `onError(error)` so `sync --watch` exits `1`. `watcher.stop()`
  marks the watcher stopped before clearing any pending timer, closing the `Deno.watchFs` handle,
  and awaiting the watch loop and any in-flight scan; once stopped, the scan completion path never
  starts `pendingRerun`.

## CLI commands (`cli/main.ts`, `cli/commands.ts`, `cli/runtime.ts`, `cli/sync-commands.ts`, `cli/control-commands.ts`, `cli/inspect.ts`, `cli/conflicts-commands.ts`, `cli/history-commands.ts`, `cli/trash-commands.ts`, `cli/trash-parse.ts`, `cli/device-commands.ts`, `cli/config-commands.ts`, `cli/export-commands.ts`, `cli/vault-commands.ts`, `cli/update-commands.ts`)

Run via `deno task geode <command> [options]`. Global flags: `--state-dir <dir>` (precedence:
`--state-dir` > `GEODE_STATE_DIR` > `defaultStateDir()`), `--twin <dir>` (precedence: `--twin` >
`GEODE_TWIN_DIR` > `.`), `--verbose` (enables debug logging via `core/log.ts`), `-h`/`--help` (empty
`GEODE_STATE_DIR` / `GEODE_TWIN_DIR` count as unset).
Secrets never go on argv: `--passphrase` and `--admin-token` fail with exit `64`; read from
`--passphrase-file`, `--admin-token-file`, `GEODE_ADMIN_TOKEN` (admin token only), or TTY
`promptSecret`.

New commands: put the family's parser and runner in `cli/<family>-commands.ts` and register them in
`PARSERS` (`cli/main.ts`) and `RUNNERS` (`cli/commands.ts`). Never add branches to `buildCommand`.

| Command | Behavior & reused engine calls | Exit codes |
| --- | --- | --- |
| `join` | `joinWithAdminFlow` (`plugin/sync/flows.ts`), sets `unlockTimeoutHours = 876_000`, persists key cache (`plugin/plumbing/key-cache.ts`) | `0` ok, `64` bad args, `1` error / wrong vault |
| `create` | `createVaultFlow` (`plugin/sync/flows.ts`); `--strength lower\|standard\|higher` maps through `ENCRYPTION_PARAMS` (wizard parity) so the argon2 params are stored per vault (Rule 7); refuses an already configured state dir; sets `unlockTimeoutHours = 876_000`, persists key cache (`plugin/plumbing/key-cache.ts`) | `0` ok, `64` bad args / passphrase, `78` no admin token / no passphrase on non-TTY, `1` already configured / error |
| `unlock` | `host.unlock(file)` or TTY `unlockVault` (`plugin/plumbing/vault-lock.ts`) | `0` ok, `64` bad args, `78` unconfigured, `1` error |
| `leave` | Prints `not joined` (`0`) if unconfigured; else `leaveVault` (keeps twin files) | `0` ok, `64` bad args, `1` error |
| `sync` | Waits for `onReconcilerStarted`, runs `await syncManager.reconcileNow()`, checks `getDroppedCount()` / `getPendingOps()` + live (else waits for next `onClean`), or `--timeout <sec>` (default `120`) | `0` clean, `64` bad args, `78` unconfigured/locked/hold/rekey-elsewhere/blocked/paused/resyncStop, `1` error/rekey-in-progress/timeout |
| `sync --watch` | Daemon mode: WebSocket replication + `createWatcher` doorbell (logs `"watch started"`) until `SIGINT`/`SIGTERM`/`AbortSignal`, stop hook, or watcher `onError` | `0` signal/abort, `64` bad args, `78` stop condition, `1` error / watcher failure |
| `pause` | Calls `pauseSync` (`plugin/plumbing/sync-control.ts`), persists `pauseAt`, prints `Sync paused` or `Already paused` | `0` ok/idempotent, `64` bad args, `78` unconfigured, `1` daemon running / error |
| `resume` | If `rejoinIncomplete`, unlocks and finishes `beginRejoinRebuild` once; else calls `resumeSync` offline without secret and prints remaining hold/resync hints | `0` ok/idempotent, `64` bad args, `78` unconfigured / locked on rejoin, `1` daemon running / rejoin failure |
| `resync` | Unlocks and awaits the session handshake when unlocked into a live session (when `resyncStop` or `pauseAt > 0` is set, no WS session starts, matching the plugin); finishes `beginRejoinRebuild` once if `rejoinIncomplete`, else runs `runResyncFromScratch` (`plugin/plumbing/sync-control.ts`), clearing `resyncStop` and preserving user `pauseAt` | `0` ok, `64` bad args, `78` unconfigured/locked/blocked/rekey-elsewhere/held+paused (`MASS_DELETE_NEEDS_RESUME`), `1` daemon running / rebuild failure |
| `status` | Lock-free read-only probe in `cli/inspect.ts` (`daemon.lock` opened without `create`, `settings.json`, `key-cache.json`, `local-files.json`, `sync-cursor.json`, live `status.json` `{ state, pending, dropped }` when running, `countConflictFiles` over tracked rows, best-effort `fetchServerVersion` + `getServerStorage` printing `unavailable` on timeout/failure) | `0` ok, `64` bad args, `1` corrupt JSON / I/O error |
| `activity` | Lock-free read of `activity-log.json` (`parseActivity`, `buildRows`) with best-effort live `deviceNameMap` lookup; global flags only | `0` ok, `64` bad args, `1` corrupt JSON / I/O error |
| `logs` | Lock-free read of `recent-log.jsonl` (`parseLogJsonl`) formatted via `formatLogExport` (Copy-logs format); global flags only | `0` ok, `64` bad args, `1` I/O error |
| `holds` | Lock-free read of `massDeleteHold` from `settings.json` (`cli/inspect.ts`) | `0` ok, `64` bad args, `1` error |
| `holds resolve` | `--restore-all`, `--delete-all`, or repeatable `--delete <path>` via `SyncManager.resolveMassDeleteHold` | `0` ok, `64` bad args/path, `78` unconfigured/locked/paused, `1` error |
| `conflicts` | Lock-free, keyless 7-column headerless TSV (`conflict_path<TAB>original_path<TAB>identical|different<TAB>original_device<TAB>original_time_iso<TAB>conflict_device<TAB>conflict_time_iso`, `-` when unknown) from tracked non-deleted `local-files.json` rows (`buildConflictRows`, `enrichConflictRow` under 2.5 s timeout, one `deviceNameMap` fetch; empty list makes zero HTTP calls). No `conflicts diff`: run `diff -u` on columns 2 and 1 | `0` ok, `64` bad args, `78` unconfigured, `1` missing conflict file under `--twin` / I/O error |
| `conflicts resolve` | `<conflict-path> <keep-original|keep-conflict|keep-both|remove> [--passphrase-file <f>]`: takes `daemon.lock`, runs a clean one-pass sync (`withSyncedHost`), then delegates to `resolveConflictRow` (`plugin/plumbing/conflict-actions.ts`); refuses `keep-original` when original is missing on disk and re-checks `assertStillSameContent` on `remove` | `0` ok, `64` bad args/path/action, `78` unconfigured/locked/hold/paused/resyncStop/rekey-elsewhere/blocked, `1` daemon.lock held / sync unclean / not an open conflict / missing original / drift / error |
| `history` | Lock-free walk of the whole version chain across renames (`HistoryWalk`, `plugin/sync/history-fetch.ts`); decrypts each row's metadata for size and the historical path, best-effort `deviceNameMap`; prints headerless TSV `seq<TAB>iso_utc<TAB>device<TAB>bytes<TAB>kind<TAB>path`, newest first, `kind` in `save \| deleted \| restored`; tabs/newlines in device/path become spaces | `0` ok, `64` bad args/path, `78` unconfigured/locked, `1` no history / network error |
| `show` | Lock-free: resolves `seq` in the file's full walk, rejects tombstones, writes the exact reconstructed bytes (`reconstructVersion`) through `CliIo.stdoutBytes` (binary-safe, markdown and binaries alike). No built-in diff: compare with `diff -u <(geode show p <old>) <(geode show p <head>)` | `0` ok, `64` bad args/path/seq, `78` unconfigured/locked, `1` not found / tombstone / error |
| `restore` | Takes `daemon.lock` (`withHost` + `prepareSyncHost`), waits for `onReconcilerStarted` (bounded 120 s), then `SyncManager.restoreVersion(record, path)` (`plugin/sync/sync-manager.ts`): follows renames to the current name, commits the current disk content first, writes the restored bytes, and confirms the state row's hash after the commit ack. Prints `Restored seq <seq> of <path>` or `Unchanged: seq <seq> of <path> is already the current content`; `RestoreBusy`/`RestorePaused`/`RestoreUnsynced` map to clear text (`restoreFailureText`) | `0` ok/unchanged, `64` bad args/path/seq, `78` unconfigured/locked/hold/paused/rekey-elsewhere/blocked, `1` daemon running / rekey-in-progress / not found / tombstone / `RestoreBusy`/`RestoreUnsynced` / session-start timeout |
| `trash` | Lock-free list of the server trash (`plugin/plumbing/trash-client.ts`): headerless TSV `path<TAB>deleted_iso_utc<TAB>device<TAB>bytes<TAB>retention`, newest first, empty stdout on an empty trash; `path` falls back to the `path_hash` when the row does not decrypt, `bytes` is `-` without metadata, `retention` is the effective `max(client, server floor)` label | `0` ok, `64` bad args, `78` unconfigured/locked, `1` error |
| `trash restore` | `(<path>... \| --all)`: every path resolved against the trash list before the first restore (one unknown path restores nothing, exit `1`); `--all` is keyless (`restore-all`) and appends `, skipped <M>` when the server skipped moved-on names | `0` ok, `64` bad args, `78` unconfigured/locked, `1` not in trash / error |
| `trash purge` | `(<path>... \| --expired \| --all) [--admin-token-file <f>]`, exactly one mode: paths pre-fetch every erase chain before the first purge and need keys; `--expired`/`--all` are keyless. A row inside the server's retention floor, and `--all`, need the admin token (`--admin-token-file` > `GEODE_ADMIN_TOKEN` > TTY prompt); without one exit `78` and purge nothing | `0` ok, `64` bad args/mode, `78` unconfigured/locked/admin token needed, `1` not in trash / history walk failed / error |
| `trash retention` | `[<days>]`: without days, lock-free print of `retention_days`, `server_floor_days` and `effective_days` (`unavailable` when the server does not answer); with `<days>` (whole, >= 1) sets the local setting under `daemon.lock` | `0` ok, `64` bad args/days, `78` unconfigured, `1` daemon.lock held / error |
| `devices` | Lock-free list of the vault's devices (`listDeviceStatus`, device token, no keys): headerless TSV `id<TAB>name<TAB>last_seen<TAB>lag<TAB>this` in server order; `last_seen` is ISO UTC and `lag` (`head_seq - applied_seq`, clamped at 0) are `-` for a never-synced device (`deviceSyncStatus` classification); `this` is `*` on the configured device; tabs/newlines in the name become spaces | `0` ok, `64` bad args, `78` unconfigured, `1` error |
| `devices rename` | `(<name>)`: name validated with `validateDeviceName` (`plugin/ui/device-name.ts`) at parse time; takes `daemon.lock` (`withHost`), calls `renameDeviceSelf` with this device's token, and updates `settings.deviceName` + `saveSettings()` only after the server accepted the rename | `0` ok, `64` bad args/name, `78` unconfigured, `1` daemon.lock held / server error |
| `devices revoke` | `(<device-id>) [--admin-token-file <f>]`: lock-free; refuses this device's own id (`geode leave` self-revokes) and an id absent from the device list before asking for the admin token; the revoke itself needs the admin token (`--admin-token-file` > `GEODE_ADMIN_TOKEN` > TTY prompt), without one exit `78` and revoke nothing | `0` ok, `64` bad args, `78` unconfigured / admin token needed, `1` own id / unknown id / error |
| `config` | Lock-free `key: value` summary of managed settings (`sync-config`, `mass-delete-files`, `mass-delete-percent`, `unlock-timeout`, `folders`, `categories`, `plugins`; `pending_catchup` only when non-empty). Trash retention stays `geode trash retention`; debug logging uses `--verbose` | `0` ok, `64` bad args, `78` unconfigured, `1` error |
| `config get` | `(<key>)`: lock-free single-key output (scalar value, one item/line for `categories`/`plugins`, headerless TSV `excluded\|included<TAB><folder>` for `folders`) | `0` ok, `64` bad args/key, `78` unconfigured, `1` error |
| `config set` | `(<key> <value>)`: sets `sync-config` (`true`/`false`), `mass-delete-files` (>= 1), `mass-delete-percent` (1..100), or `unlock-timeout` (>= 1) offline under `daemon.lock` | `0` ok, `64` bad args/value, `78` unconfigured, `1` daemon.lock held / error |
| `config include` | `(<folder\|category\|plugin> <item>) [--passphrase-file <f>]`: includes the item under `daemon.lock`; opens a live session (`withLiveSession`, like `restore`) to run `applyFolderToggle` / `applyCategoryToggle` catch-up when bringing an excluded/pending folder or config category (with `sync-config` true) into scope; failed catch-up keeps `pendingCatchUpFolders` and exits `1` (`geode sync` retries); rejects `geode`, `.obsidian`, and `Geode backup` | `0` ok, `64` bad args/item, `78` unconfigured/locked/hold/paused/rekey-elsewhere/blocked, `1` daemon.lock held / catch-up failed / error |
| `config exclude` | `(<folder\|category\|plugin> <item>)`: excludes the item and drops matching `pendingCatchUpFolders` offline under `daemon.lock`; rejects `geode`, `.obsidian`, and `Geode backup` | `0` ok, `64` bad args/item, `78` unconfigured, `1` daemon.lock held / error |
| `export` | Lock-free write of a decrypted plaintext copy of the vault heads to `<target>` via `exportDecryptedVault` (`plugin/sync/recovery.ts`), every destination confined inside `<target>` by `DiskVault`; `<target>` must be absent or an empty folder and not equal to or inside the twin or state folder (real paths), else `64` with nothing created; prints `Exported <N> file(s) to <target>`. The export is plaintext outside the vault: the target folder's own protection is the user's problem | `0` ok, `64` bad args/refused target, `78` unconfigured/locked, `1` write/network failure (the partial folder stays) |
| `vaults` | Lock-free list of the server's vaults (`listVaults`, admin token): headerless TSV `id<TAB>name<TAB>devices<TAB>created_iso_utc<TAB>last_seen_iso_utc`; `--server` or the configured `settings.serverUrl`; empty stdout when there are none; tabs/newlines in the name become spaces | `0` ok, `64` bad args, `78` unconfigured without `--server` / admin token needed, `1` error |
| `vault rename` | `(<name>)`: name validated with `validateVaultName` (`plugin/ui/confirm-copy.ts`) at parse time; takes `daemon.lock` (`withHost`), calls `renameVaultSelf` with this device's token, and updates `settings.vaultName` + `saveSettings()` only after the server accepted the rename | `0` ok, `64` bad args/name, `78` unconfigured, `1` daemon.lock held / server error |
| `server` | `(<url>)`: validates (`validateServerUrl`, `plugin/plumbing/server-address.ts`), probes (`checkServerVault`; a failed probe prints `serverAddressCheckMessage` and keeps the old address), then saves `httpBase(url)` under `daemon.lock`; an `http://` address warns on stderr | `0` ok, `64` bad url, `78` unconfigured, `1` daemon.lock held / probe failure / error |
| `update` | Lock-free read (`fetchServerVersion` + `fetchUpdateStatus`, device token, no keys): `key: value` lines `server` (the version the server runs), `plugin` (the `package.json` version), `update_available` (`yes` when the server is older, `compareSemVer`), `job_installed` (a heartbeat younger than three minutes) | `0` ok, `64` bad args, `78` unconfigured, `1` error |
| `update run` | `[--admin-token-file <f>]`: lock-free; the admin token (`--admin-token-file` > `GEODE_ADMIN_TOKEN` > TTY prompt), without one exit `78` and print `SERVER_UPDATE_COMMAND`; checks the host job first (not installed: exit `78` with the command, no request); then `startServerUpdate` (`plugin/plumbing/server-update-run.ts`, shared with the plugin's `ServerUpdate`) POSTs `/update` and polls the job's state every 2 s until the result or the plugin's deadlines (`NO_RESULT_MS` 150 s, `RUN_LIMIT_MS` 12 min): `updated`/`up-to-date` print the outcome line and exit `0`; a failure word or an expired run print the outcome and `SERVER_UPDATE_COMMAND` and exit `1`; `rate-limited` exits `1` | `0` updated/up-to-date, `64` bad args, `78` unconfigured / no admin token / job not installed, `1` failure word / request or auth failure / rate-limited / deadline |
| `lock` | Takes `daemon.lock`, `lockVault` (`plugin/plumbing/vault-lock.ts`) clears the key cache; prints `Already locked` (`0`) when no cache exists; warns that unattended `sync --watch` restarts need `--passphrase-file` or `geode unlock` | `0` ok/idempotent, `78` unconfigured, `1` daemon.lock held / error |

- **Exit codes:** `0` success/signal, `1` transient/runtime error (network, timeout, dropped commit,
  re-key in progress, reconcile/watcher failure, or `daemon.lock` held), `64` invalid usage (`EX_USAGE`), `78` operator
  action needed (`EX_CONFIG`: unconfigured, locked without secret, mass-delete hold, remote re-key,
  blocked version, `resyncStop`, or `pauseAt > 0`).
- **Daemon-lock policy:** all state-mutating commands (`join`, `create`, `unlock`, `leave`, `sync`,
  `pause`, `resume`, `resync`, `holds resolve`, `conflicts resolve`, `restore`, `trash retention <days>`, `devices rename`,
  `vault rename`, `server`, `lock`, `config set`, `config include`, `config exclude`)
  acquire
  `daemon.lock` via `withHost` (`cli/runtime.ts`); if
  `geode sync --watch` holds the lock, they fail with exit `1` (`stop geode sync --watch first`).
  Stopping `sync --watch` before `pause` prevents `systemd` restart loops via
  `RestartPreventExitStatus=78`.
- **History reads are lock-free:** `history`, `show`, and every `trash` read or write except
  `trash retention <days>` run while `geode sync --watch` is up (and while paused/held):
  `settings.json` plus keys from a read-only `key-cache.json` or derived from
  `--passphrase-file` with a verifier check, then plain `HttpClient` calls. A wrong passphrase or a
  stale verifier (re-keyed elsewhere) exits `78`. A trashed file is its name's head generation, so
  `history <path>` and `show <path> <seq>` read a trashed path like any other: that is how
  `geode trash` previews content (there is no `trash show`).
- **Conflict discovery & tracking lag:** `geode conflicts` reads tracked non-deleted rows from
  `local-files.json` (matching `geode status`) and never walks `--twin`. A conflict surfaced locally
  during `sync --watch` becomes tracked after the ~2 s watcher window plus the 2 s `StateDB` persist
  throttle; a conflict surfaced during one-shot `geode sync` is committed in the same pass via one
  follow-up `reconcileNow()`.
- **`seq` identity:** `history`/`show`/`restore` name a version by its vault-wide monotonic `seq`
  (the same counter the sync cursor uses), stable across renames; the per-path `version` number
  repeats across renames and is never exposed.
- **Retry semantics:** there is no `geode retry` command (`CommitQueue.droppedOps` and
  `Transport.retryNow()` are in-memory only). To retry after a transient failure or dropped commit,
  rerun `geode sync` (one-shot scan with a fresh retry budget) or restart `geode sync --watch`.
- **Log observation in `geode sync`:** `cli/sync-commands.ts` subscribes to `subscribeLog`
  (`plugin/plumbing/log.ts`) and aborts with `1` on `"reconcile failed"` or
  `"commit dropped after retry limit"` instead of waiting for `--timeout`; after `reconcileNow()`
  and on `--timeout`, it checks `syncManager.getDroppedCount()` (catching `CommitFileVanished` drops
  that do not emit the retry-limit log). `preStartStopReason` directs operators to `geode resync` on
  `resyncStop` and `geode resume` on `pauseAt > 0`.
- **`status` snapshot caveat:** `status` never takes `daemon.lock` and never creates `stateDir` or
  `daemon.lock` on an unconfigured host (omitting vault fields when unconfigured, and printing
  `paused`, `resync_stop`, `rejoin_incomplete`, and `version_hint` only when set). Live `state`,
  `pending`, and `dropped` come from `status.json` when `daemon.lock` is held and are ignored when
  stopped (or if `status.json` is missing/corrupt). `conflicts` and `tracked_files` come from the
  tracked rows in `local-files.json` (never a walk of `--twin`, which defaults to the current folder)
  (`plugin/plumbing/state-persistence.ts` throttles row writes). Server version and storage queries
  time out after 2.5 s and report `unavailable` without failing `status`; `status` and `activity`
  then exit at once (`Deno.exit`), so an unanswered request cannot keep the process alive.
- **`.git` inside the twin:** `isSyncable` (`plugin/plumbing/settings-types.ts`) does not exclude
  `.git/`. Do not initialize a git repository inside `twinDir` unless `.git/` is in
  `excludedFolders` or `GIT_DIR` lives outside `twinDir`.

## systemd --user unit

```ini
[Unit]
Description=Geode headless vault twin
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/geode
ExecStart=/usr/bin/env deno task geode sync --watch --twin %h/vault --state-dir %h/.local/state/geode --passphrase-file %h/.config/geode/passphrase
Restart=on-failure
RestartSec=10
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
```

Exit `78` stops restart loops when operator intervention is required (hold, re-key elsewhere, blocked
client version, or missing configuration). Transient failures and `watcher failed` exit `1` so
`systemd` restarts the daemon.

## Checks covering `cli/`

| Gate | Where |
| --- | --- |
| Types | `deno check server/main.ts core/*.ts cli/*.ts` (`deno.json` task `ci`, `.github/workflows/ci.yml`) |
| deno lint + ESLint | `scripts/standards.ts` (floating promises, function size, complexity, nesting) |
| LOC tripwire | `scripts/check-loc.ts` (`cli: 500`) |
| Duplication | `.jscpd.json` |
| Docs drift | this file's `covers: [cli/*.ts]` |

Tests: `test/unit/cli/disk-vault.test.ts`, `test/unit/cli/headless-host.test.ts`,
`test/unit/cli/watcher-doorbell.test.ts`, `test/unit/cli/cli-args.test.ts`,
`test/unit/cli/cli-commands.test.ts`, `test/unit/cli/cli-history.test.ts`,
`test/unit/cli/cli-trash.test.ts`, `test/unit/cli/cli-devices.test.ts`,
`test/unit/cli/cli-conflicts.test.ts`, `test/unit/cli/cli-config.test.ts`, `test/unit/cli/cli-export.test.ts`,
`test/unit/cli/cli-vault.test.ts`, `test/unit/cli/cli-update.test.ts`,
`test/unit/plugin/server-update-run.test.ts`, and
`test/e2e/scenarios/twin-*.twin.spec.ts`.
