# Next session — start here

Written 2026-12-12. Read this, then `PHASE-17.md` and `HERDR-PARITY.md`.

## Where things stand

- **Phase 17 is complete** and written up in `phases/PHASE-17.md`: score 395/427, all
  code committed (last commit `8e7726a`), 33 real-app screen checks, vitest 99 files /
  1,695 tests, A/B paint numbers, divergences and a manual checklist.
- **Phase 18 is in progress in the working tree, uncommitted and not yet verified.**
  Nothing below has been through the full test suite. Either finish it or throw it
  away with `git checkout -- packages && git clean -fd packages`; do not commit it as is.

### Phase 18 work in the tree

| Piece | State |
|---|---|
| All 22 of herdr's detection manifests (herdr `e8d7d970`) in `packages/detect/manifests/`, named by manifest id (`agy.toml`, `copilot.toml`); `bundled.ts` regenerated | built once, compiles; unit tests not rerun |
| `detect/src/agents.ts`: herdr's 24 agents (names, executables, package paths), `hookOnly` for omp and mastracode, muse's versioned binary, letta's interactive check | built once; `bundled.test.ts` expectation adjusted |
| `detect/src/manifest-update.ts` (new): herdr's remote manifest feed (catalog, versions, `status.toml`, curl fetch); `registry.ts` gains the cached-remote layer | built once; not run against a server |
| `daemon/src/background-updates.ts` (new): the 30-minute background manifest check, off under a test runner; wired in `socket.ts` | built once |
| `server.agent_manifests` / `agent.explain` remote fields; `herdr server update-agent-manifests` fetches for real | built once |
| `update.manifest_check` no longer `parsed`; **`[update]` defaults changed to `false`** (herdr's are `true`) | a decision to confirm with the user, see below |
| Agent book: `serialize` / `restore`, session and resume tracking, codex's prompt-ready signal (`herdr-api/agents.ts`, `agent-api.ts`) | **edited after the last build; does not compile yet** (`context.persist` is not defined, the runtime has no persisted sections, `server.ts` is not wired) |
| `daemon/src/snapshot.ts` `bufferAnsiLines`, `emulator.ts` `ansiLines` (for phase 19's pane history) | edited after the last build |

### Still to do

- **Phase 18**: finish agent-book persistence (runtime persisted sections,
  `HerdrContext.persist`, wire `server.ts`); integrations for herdr's other 15 targets
  (herdr's assets can ship as they are: they talk to `$HERDR_SOCKET_PATH`, which we
  answer; the install logic in herdr's `src/integration/targets.rs` and
  `config_edit.rs` needs porting); verify; write `PHASE-18.md`.
- **Phase 19**: resume agents on restore (herdr's `src/agent_resume.rs` plan table,
  typed into the restored pane's shell, `startup_per_agent_delay_ms` apart, deduped),
  `experimental.pane_history` (`session-history.json`).
- **Phase 20**: plugins v1 (`[[events]]`, `[[startup]]`, `[[link_handlers]]`, pane
  size, action contexts, build, enablement, offline `plugin link`, install preview).
- **Phase 21**: background version check (`update.version_check`).

## Decision to confirm with the user

herdr turns `update.manifest_check` and `update.version_check` on by default. The tree
currently turns both **off** by default, for two reasons: each is a recurring network
request the user did not make (the manifest check fetches herdr.dev's catalog from a
product that is not herdr), and a fetched rule runs under JavaScript's backtracking
regex engine in the process that owns every PTY, where herdr's Rust engine is linear
time. Setting either key to `true` turns it on. If the user wants herdr's defaults,
it is one line in `DEFAULT_CONFIG` (`packages/core/src/config.ts`).

## How work is verified here (the user asked for proof, not claims)

- `pnpm build`, `pnpm typecheck`, `npx vitest run` (99 files / 1,695 tests at
  `8e7726a`; about 3.5 minutes; `multiplexer.test.ts` can flake under load, rerun it
  alone).
- Real-app screen checks: `node packages/client/scripts/verify-phase17.mjs [prefix]`
  (33 checks). **Read the capture**, not just PASS.
- Never stage `IMG_1076.mp4`.
- Memory rules: no new tests (adjusting an existing expectation for an intended change
  is fine); benchmarks need an A/B against the previous commit.

## Open user issues

- Drag-to-copy over Claude Code goes to Claude Code (herdr does the same). Unconfirmed
  which terminal and what was in the pane when it failed for the user.
