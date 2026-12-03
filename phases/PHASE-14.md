# Phase 14 — Measure against herdr, wire what is already built

**Read `../PLAN.md` and `HERDR-PARITY.md` first.**

## Why

`PARITY.md` scored herdr-ts against the herdr-sidebar plugin, so "done" there said
nothing about herdr itself. From this phase the target is herdr at `e8d7d970`
(2026-11-20) and the measure is generated, not hand-kept.

Scope for phases 14–22, decided 2026-12-03: everything except Windows, kitty graphics,
live handoff, wire format, remote (phase 6) and the mobile layout. The file tree stays
our own explorer (phase 22 ports ideas from `data-goblin/claude-code-filetree`; the mod
itself is not bundled).

## Done

- `scripts/herdr-parity.mjs` generates `HERDR-PARITY.md` from herdr's
  `docs/next/api/herdr-api.schema.json`, `docs/next/website/src/data/config-reference.json`
  and the bash blocks of `cli-reference.mdx`. Rerun it after every phase.
- `PLAN.md` re-pinned to herdr `e8d7d970`.
- Baseline confirmed: `tsc -b` clean; 99 test files, 1695 tests pass.
- Baseline score: methods 40/100, events 0/26, CLI 16/96, config 4/205 (60/427).
- New bindable commands for daemon methods no client code called:
  `tab.move-previous` / `tab.move-next` (`tab.move`), `workspace.move-previous` /
  `workspace.move-next` (`workspace.move`), `pane.edit-scrollback`
  (`pane.edit_scrollback`, then `${EDITOR:-vi}` in a focused, zoomed split with herdr's
  own shell line; the temp file is removed when the editor exits). No default keys:
  the default keymap is decision 3, still open (`prefix+e` is our explorer).

## Moved, with the UI they need

| Daemon method, unwired | Goes to |
|---|---|
| `pane.copy_motion`, `pane.copy_search`, `pane.selection.read` | phase 17, copy mode |
| `pane.link.activate` | phase 17, with copy mode's link targets and phase 20 `[[link_handlers]]` |
| `worktree.create`, `worktree.list` | phase 17, worktree dialogs (`keys.new_worktree`) |
| `workspace.move_block` | phase 17, dragging a worktree group in the sidebar |
| `pane.input.set` | phase 15, `pane input` CLI |
| `pane.edit-scrollback` in an overlay rather than a split | phase 17, popups |

## Decisions (user, 2026-12-03)

1. **Exclusions** as listed above.
2. **Drop-in.** Match herdr exactly: CLI verbs, snake_case JSON in `{result:…}` /
   `{error:{code,message}}`, `HERDR_*` variables in panes, herdr's config key names.
   Our kebab-case keys keep loading as aliases. Phase 15 builds the CLI and API on
   this; phase 16 the config.
3. **Keymap.** herdr's defaults ship as the default; `keys.preset = "tmux"` restores
   today's bindings. Phase 16; until then nothing is rebound.
