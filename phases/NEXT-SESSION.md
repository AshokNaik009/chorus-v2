# Next session — start here

Written 2026-12-12. Read this, then `PHASE-19.md` and `HERDR-PARITY.md`.

## Where things stand

- **Phases 17, 18 and 19 are complete** and pushed: `PHASE-17.md` (395/427),
  `PHASE-18.md` (396/427), `PHASE-19.md` (399/427, commits `57c7a70` and `89e946f`).
- **Phases 20 and 21 are not started.**

## Still to do

- **Phase 21 — background version check** (`update.version_check`). The scheduler is
  there (`daemon/src/background-updates.ts`, the manifest half); it needs the version
  half: fetch a release manifest, compare with this build's version, and show the
  result somewhere (`product_announcement`-style or a status notice). Remove `parsed`
  from the row in `core/src/config.ts`.
- **Phase 20 — plugins v1**. herdr's `src/app/api/plugins/manifest.rs` and the runtime
  around it: `[[events]]` (subscribe to herdr's events), `[[startup]]` (run on daemon
  start), `[[link_handlers]]` (so `pane.link.activate` can be handled), a plugin
  pane's `width`/`height`, an action's `contexts`, `build` steps, enablement
  (`plugin.enable`/`disable` already answer; `plugin list` reports it), offline
  `plugin link`, and herdr's install preview text. Start from the gaps named in
  `packages/daemon/src/herdr-api/plugin-api.ts`.

## Decision to confirm with the user

herdr turns `update.manifest_check` and `update.version_check` on by default. Here
both default to **off** (`PHASE-18.md`, divergences). If the user wants herdr's
defaults, it is one line in `DEFAULT_CONFIG` (`packages/core/src/config.ts`).

## How work is verified here (the user asked for proof, not claims)

- `pnpm build`, `npx vitest run` (99 files / 1,733 tests; about 3.5 minutes;
  `multiplexer.test.ts` can flake under load, rerun it alone).
- Real-app checks: `node packages/client/scripts/verify-phase17.mjs [prefix]` (33
  screen checks), `verify-phase18.mjs` and `verify-phase19.mjs` (daemon checks; the
  shared helpers are `verify-lib.mjs`). **Read the capture**, not just PASS.
- One commit per slice, verified before it is pushed. Never stage `IMG_1076.mp4`.
- Memory rules: no new tests (adjusting an existing expectation for an intended change
  is fine); benchmarks need an A/B against the previous commit.

## Open user issues

- Drag-to-copy over Claude Code goes to Claude Code (herdr does the same). Unconfirmed
  which terminal and what was in the pane when it failed for the user.
