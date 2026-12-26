# Geode: Way of the land

Self-hosted, end-to-end encrypted, real-time sync for Obsidian: chunked content-addressed storage,
WebSocket replication, 3-way markdown merge. Read `CLAUDE.local.md` if it exists (maintainer's local
setup, git-ignored).

## Optional local tooling

Setup: `docs/ops/dev-setup.md`, `CONTRIBUTING.md`. Without the maintainer's devices or vault, run the
desktop projects plus the fuzz and two-vault suites, and name the gates you could not run in the PR.

## Layout

- `server/`: Deno relay, SQLite version log + blob store. **It never sees plaintext or paths.**
- `core/`: crypto + chunking, runs on server and client. Dependency-free (stdlib, libsodium, noble-hashes).
- `plugin/`: Obsidian plugin, all business logic (`sync/` core, `plumbing/` infra, `ui/` components).
- `cli/`: headless twin. `db/`: migrations. Docs index: `docs/README.md`; start at
  `docs/architecture/overview.md`.

## Hard rules: never violate these (they bind at every stage)

1. **Don't change FastCDC parameters or the chunking algorithm** (`docs/crypto/encryption-chunking.md`).
   Any change breaks every existing vault.
2. **Don't change deterministic-nonce derivation.** Every existing blob becomes orphaned.
3. **Don't change the wire protocol without bumping `protocol_version`.** Add fields; never rename or remove.
4. **No DIY crypto.** libsodium and `@noble/hashes` only.
5. **Design lean before coding lean.** A plan picks the simplest architecture that meets the issue and
   names the simpler option it rejected and why. One *reason to change* per unit: no abstraction used
   once, no speculative params or config, no guards for cases that can't occur; extract duplication at
   the 3rd use. Don't LOC-game: when a file pushes well past, extract a *responsibility*. Blocking
   limits (`deno task standards`): `server/` ≤300 code lines/file (it is the security boundary),
   `core/`/`plugin/` ≤500 (>300 = review candidate); functions ≤80 lines, complexity ≤15, nesting ≤4.
   No total cap.
6. **`merger.ts` must never `commit()` marker-containing content.** Only `outcome.kind === "clean"`
   commits; marker results become conflict files.
7. **KDF params travel with the vault: never change default argon2/KDF params unless every vault
   stores its own.** They derive `content_key` and the verifier, so a changed default makes a vault
   without stored params undecryptable. Store them server-side and derive with the vault's params; there
   is no legacy fallback.

## Workflow

**1 Pre-flight → 2 Work → 3 Done → 4 Ship**, in order. Process reference: `docs/dev/workflow.md`.

### 1 · Pre-flight

Before any repo change, however small. **If any check fails, STOP and tell the user.** Sole exception:
a change touching **only `AGENTS.md`** may go straight to `main`.

1. `git status` is clean.
2. The branch matches `type/issueN-description` (skill `geode-pr-flow`).
3. An open issue covers the work. If none, ask; when told to create one, file it on the project board.
4. **TDD**: a failing test exists before any logic change. Exceptions: docs, chore, quick UI tweaks.

### 2 · Work

- TypeScript everywhere.
- **No em or en dash in a tracked file**: a plain hyphen, or rewrite the sentence.
- **UI copy**: one line, plain words, no dashes.
- **Join**: a device always joins with the admin token. No pairing codes.
- No `console.log` outside `*/log.ts`: use the structured logger.
- **Comments: default to none**: docs carry the *why*, code the *what*.
- Before editing an area, read the doc whose `covers:` matches it (`deno task docs:drift`) and update it
  in the same PR, or put `docs: unaffected - <reason>` in the PR body.
- After a `server/` or `core/` edit: `deno check server/main.ts core/*.ts`. The plugin's type gate is
  `tsc` inside `deno task standards`; `build:plugin` doesn't type-check.
- Run tests with `deno task test:ci` (bare `deno test` hits known type noise). Test names:
  `test/README.md`.
- **`deno task ci` green before every push**: draft PRs run no CI. Never raise a `standards` baseline: fix
  the code. Don't `deno fmt` files you didn't change.
- Scratch scripts go in `tmp/` (imports from `/tmp` don't resolve).
- Machine-specific values live in `.env.local`; tracked files name the variable, never an IP, hostname,
  serial, vault name or home path. Cite another repo's path as a link, not a code span.
- Tests run on Linux CI: `/` or `@std/path`, never `\`; poll the server DB for version counts, don't rely
  on flush timing.
- **A UI or a client↔server seam gets a real-Obsidian Playwright E2E**: drive the actual flow and assert
  the observable outcome, no simulated client calls or always-happy fakes. Never point a test at the
  prod server.
- Multi-line commit and PR messages go through a file (`git commit -F`, `gh ... --body-file`).
- **Keep the `deno.json` libsodium CJS alias + `libsodium-sumo` direct dep.**
- **Plugin HTTP:** `requestUrl` on desktop (`fetch` is CORS-blocked), `fetch` on mobile (`requestUrl`
  breaks binary POST on Android). Branch on `Platform.isMobile`.
- **Migrations:** forward-only, numbered, never edited after commit.
- **State writes are device-gated**: no temp-file+rename on the state path; it starved the native FS
  bridge. Torn files are tolerated (parse-fail → empty → reconciler rebuilds).
- **UI logic lives in an `obsidian`-free module** (e.g. `plugin/ui/plugin-sync-list.ts`), unit-tested; the
  `obsidian` file stays a thin E2E-verified shell.
- **UI changes**: load skill `geode-ui` first.
- **Review** (skill `geode-review-loop`): a non-trivial change gets a correctness and a Rule 5 lean review
  (diffs ≤ ~100 lines may be reviewed inline), its plan a lean review first. **Never flip a PR
  draft→ready without the review pass.**

### 3 · Done: Definition of done

Run **every gate for the change's class and all classes above it** in the table. Not done until gates
are green and the evidence is **captured, not "pending"**.

| Change class | Triggers | Gates (cumulative) | Skill |
|---|---|---|---|
| **Docs / chore** | `docs/`, config, comments | Build green | - |
| **Logic** | `server/`, `core/`, non-sync `plugin/` | Red test first, `deno check`, tests green, relevant scenario | - |
| **Sync-affecting** | `plugin/sync/*`, `core/` reconciler/merge/apply/commit/chunker | + `test/two-vault-driver.ts` scenarios, **benchmark-vault convergence**, step gates in order (`docs/testing/step-gates.md`), **hybrid (desktop + phone)** | `geode-benchmark-vault`, `geode-fuzz`, `geode-phone-e2e` |
| **Adapter / mobile / state-persistence** | adapter calls, state file writes, mobile paths | + on-device assertions in the same hybrid run | `geode-phone-e2e` |
| **CLI** | `cli/` | + **Twin E2E** (`--project=twin`, plus `twin-sync.hybrid.spec.ts` on device) | `geode-phone-e2e` |
| **UI** | settings, modals, views, status bar, `styles.css` | + **screenshot loop** in real Obsidian; mobile UI on-device | `geode-ui` |

- Convergence means `diff -rq` on disk against a *copy* of the real vaults on a throwaway server, not the
  status-bar counter.
- A screenshot counts once you have read the PNG and checked `getRecentLog`. A green build or testid grep
  is **not** UI verification.
- Every class: name each changed file's single responsibility; one issue → one PR.

### 4 · Ship

- **Commit**: `type(scope): description`; `Closes #N` on the final commit, `Refs #N` before it.
- **PR** (skill `geode-pr-flow`): against `main`, draft while anything is owed. Issues that share files may
  share a PR: a commit and a `Closes` keyword per issue.
- **Merge by hand, only on the maintainer's go**, with CI green. The merge closes the issue: never close
  one yourself.
- Fix or delete a doc the change made stale, in the same PR. Never delete
  `docs/crypto/encryption-chunking.md` or `docs/testing/step-gates.md`.
- After a merge: `deno task after-merge`.
- **Release** (skill `geode-release`): only by hand with `deno task release` (beta) or `deno task promote`
  (final). A tag push reaches users: irreversible. Neither updates a running server.

## Commands & skills

- `deno task build:plugin` → `plugin-dist/` (deploys nothing). `deno task health`: advisory repo report.
- Skills live in `.claude/skills/` (`.agents/skills` links there): `geode-pr-flow`, `geode-release`,
  `geode-review-loop`, `geode-benchmark-vault`, `geode-fuzz`, `geode-phone-e2e`, `geode-ui`,
  `geode-task-breakdown`.
- Personas (`.agents/personas/`) are Paseo/pi agents; without Paseo, use them as review checklists.
