---
covers: [cli/*.ts]
---

# CLI (headless twin)

The `cli/` home runs the sync engine (`plugin/session.ts` and friends) against a plain folder,
the vault twin, without Obsidian (epic #1). v1 runs from source with Deno; standalone binaries
and the daemon host land in later issues. `cli/` follows the same size tripwire as `core/` and
`plugin/`: at most **500 code lines per file** (review candidate over 300, `scripts/check-loc.ts`).

## DiskVault (`cli/disk-vault.ts`)

`DiskVault` implements the `Vault` shape of `plugin/sync/vault-io.ts` over a folder. It takes a
`twinDir` (the synced folder) and a `stateDir` (sync state, secrets: never inside the twin).

- **Adapter surface:** `readBinary`, `writeBinary`, `remove`, `rename`, `exists`, `stat`,
  `list`, and `getAllLoadedFiles()` returning `[]`. No Obsidian-side members
  (`createBinary`, `modifyBinary`, `delete`, `getAbstractFileByPath`): writes and removes stay
  on the single `adapter` path. `adapter.list` powers file enumeration through
  `plugin/sync/enumerate-disk.ts`; there is no in-memory file list.
- **State routing:** `statePath(name)` returns the `"\x00"`-prefixed path the adapter routes to
  `stateDir`. The control-char prefix can never be a legal vault path (`UNPORTABLE_NAME` in
  `plugin/plumbing/settings-types.ts` rejects it), so state files never land in the twin.
- **Confinement:** every path goes through one `resolve()`: it rejects empty paths, `..` segments,
  absolute paths and control characters; resolves the deepest existing ancestor with `Deno.realPath` and
  requires the result to be the twin root or inside it (`root` or `root + "/"` prefix, so a
  sibling folder like `<twin>-evil` fails); and rejects a symlink leaf, so a dangling symlink
  cannot redirect a write outside the twin.
- **mtime:** `writeBinary` sets the file mtime with `Deno.utime` when `opts.mtime` is given and
  `stat` reports `mtime` in integer milliseconds, because the reconciler compares mtimes exactly
  (`plugin/sync/reconciler.ts`, `mtimeMatch`). `stat` returns `null` for a missing path, and
  `exists` is `stat() !== null`: a path under a regular file (ENOTDIR) counts as missing, as
  `plugin/sync/conflict-handler.ts` expects. Writes through such a path still fail.
- **list contract:** `list(dir)` takes a vault-relative directory (`""` is the root) and returns
  vault-relative POSIX paths, skipping symlink entries.

## Checks covering `cli/`

| Gate | Where |
| --- | --- |
| Types | `deno check server/main.ts core/*.ts cli/*.ts` (`deno.json` task `ci`, `.github/workflows/ci.yml`) |
| deno lint + ESLint | `scripts/standards.ts` (floating promises, function size, complexity, nesting) |
| LOC tripwire | `scripts/check-loc.ts` (`cli: 500`) |
| Duplication | `.jscpd.json` |
| Docs drift | this file's `covers: [cli/*.ts]` |

Tests: `test/unit/cli/disk-vault.test.ts` (CRUD, mtime round trip, list, confinement, state
routing) against real temp folders.