# Next session — start here

Written 2026-12-12. Read this, then `PHASE-18.md` and `HERDR-PARITY.md`.

## Where things stand

- **Phase 17 is complete**: `phases/PHASE-17.md`, 395/427.
- **Phase 18 is complete**: `phases/PHASE-18.md`, 396/427. Four slices, each
  committed and pushed: herdr's 24 agents and 22 manifests (`721a91b`), the remote
  manifest feed (`0dfad98`), the agent book surviving a restart (`e02fbad`), herdr's
  integrations for the other fifteen targets (`5044ad3`).
- **Phase 19 is not started.** Two files of groundwork are in the working tree,
  uncommitted and unused: `daemon/src/snapshot.ts` `bufferAnsiLines` and
  `daemon/src/emulator.ts` `ansiLines` (a pane's history as ANSI text, for
  `experimental.pane_history`). They compile. Keep them for phase 19 or drop them
  with `git checkout -- packages/daemon/src/snapshot.ts packages/daemon/src/emulator.ts`.
- **Phases 20 and 21 are not started.**

## Still to do

- **Phase 19 — resume agents on restore.** Phase 18 already saves what is needed (a
  pane's agent session and resume command, in the session file's `herdrAgents`
  section; `AgentBook.restore` returns them per pane). What is left:
  - herdr's plan table (`src/agent_resume.rs` `plan`: `claude --resume <id>`,
    `codex resume <id>`, `pi --session <path>`, …) and `is_official_agent_source`,
    plus our own `leap-chorus:<agent>` source for claude and opencode;
  - at daemon start, for each restored pane with a plan, type the command into the
    pane's shell (`<command>\r`), `session.startup_per_agent_delay_ms` apart, each
    session resumed in one pane only (herdr's dedupe key), a saved name restored
    with the managed launch; gated by `session.resume_agents_on_restore`;
  - `experimental.pane_history`: write `session-history.json` beside the session
    file and seed a restored pane's terminal from it, except where an agent resumes;
  - remove `parsed` from the three rows in `core/src/config.ts`, verify with a
    restart check like `18-3-book-survives-restart`, write `PHASE-19.md`.
- **Phase 20 — plugins v1**: `[[events]]`, `[[startup]]`, `[[link_handlers]]`, pane
  `width` / `height`, action `contexts`, `build`, enablement, offline `plugin link`,
  herdr's install preview text.
- **Phase 21 — background version check** (`update.version_check`). The scheduler is
  there (`daemon/src/background-updates.ts`); it needs the version half and somewhere
  to show the result.

## Decision to confirm with the user

herdr turns `update.manifest_check` and `update.version_check` on by default. Here
both default to **off** (`PHASE-18.md`, divergences). If the user wants herdr's
defaults, it is one line in `DEFAULT_CONFIG` (`packages/core/src/config.ts`).

## How work is verified here (the user asked for proof, not claims)

- `pnpm build`, `npx vitest run` (99 files / 1,733 tests; about 3.5 minutes;
  `multiplexer.test.ts` can flake under load, rerun it alone).
- Real-app checks: `node packages/client/scripts/verify-phase17.mjs [prefix]` (33
  screen checks) and `node packages/client/scripts/verify-phase18.mjs [prefix]` (10
  daemon checks). **Read the capture**, not just PASS.
- One commit per slice, verified before it is pushed. Never stage `IMG_1076.mp4`.
- Memory rules: no new tests (adjusting an existing expectation for an intended change
  is fine); benchmarks need an A/B against the previous commit.

## Open user issues

- Drag-to-copy over Claude Code goes to Claude Code (herdr does the same). Unconfirmed
  which terminal and what was in the pane when it failed for the user.
