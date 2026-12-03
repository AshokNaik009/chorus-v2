# Phase 22 — file tree polish

**Read `PHASE-14.md` (decisions) and `PHASE-12.md` (the chrome rules) first.**

## The shape

The file tree is our own explorer (PHASE-14: it ports *ideas* from
`data-goblin/claude-code-filetree`; that mod is not bundled). Every change here is in
`ExplorerPanel` (`packages/client/src/explorer.ts`), which both the sidebar explorer and
the native viewer's per-pane `FileBrowser` draw with, plus the `FileBrowser` controller
and one daemon fs helper. The local `herdr-file-viewer` checkout (`src/tree.rs`) was
read for compaction semantics.

| # | Feature | How |
|---|---|---|
| 1 | Indent guides | One `│ ` per level, under the marker of the folder that owns it. Dim; the guide of the selection's own folder is drawn at full weight (VS Code's active guide). |
| 2 | Git status colours | The name takes the colour of its letter: yellow modified/renamed, green added/untracked, red deleted/conflict, from the agent-state colours so a theme moves both together (PHASE-12: colour is state). Folders take the loudest letter beneath them (`!` > `M` > `D` > `A` > `U`). The right-edge letter and `n·` count stay. **Ignored** entries are dimmed: the daemon's `FsService.list` now runs one `git check-ignore` per listing (in the listed directory, so nested `.gitignore` files apply) and marks `FsEntry.ignored`; children of an ignored folder inherit it client-side. |
| 3 | File-type icons | The existing `[sidebar] icons` themes (`ascii` default, `emoji`, `nerd`) are kept as the config surface; `ascii` remains the plain fallback (no icon column, byte-identical rows). New: the glyph carries a hue per kind (code azure, markup teal, config tan, image pink, media violet, archive orange, binary/lock grey) — kind is identity, and PHASE-12 says hue is identity, which leaves the name free for git state. |
| 4 | Agent activity tint | Activity already lasted 4 s. It now fades in three steps (`ACTIVITY_FADE_MS`): fresh = card-surface fill + bold + hue (write = working colour, read = focus colour), settling = hue only, last = hue dimmed, then gone. `FileBrowser` sets one timer per step (no polling interval). A folded folder with activity beneath it carries the last-step tint. `R`/`W` markers kept. |
| 5 | Compact folders | Single-child folder chains render as one `a/b/c/` row. `TreeRow.chain` lists the folded nodes; the row acts on the deepest. When a folder opens onto exactly one folder, `FileBrowser.list` lists that one too (`ExplorerPanel.compactNext`), so the chain folds as it opens. `select`/`reveal`/`h` (to parent) resolve paths inside a chain; `expandedPaths` walks nodes, so refresh re-lists every link. |
| 6 | Sticky header | When scrolled, the first list line is overlaid with the folder the row beneath belongs to (`v packages/core/src/`), bold on the card surface, keeping the tail of a long path. Clicking it selects that folder. A cursor that would land under it scrolls one row up instead. |

## Verified

- `pnpm typecheck` clean; `pnpm test` **99 files / 1,695 tests passed**, no flakes, no test changed.
- Real TUI in a PTY: a scratch driver (not a test) started a daemon and the built client
  with a temp `HOME`, temp data root and temp `LEAP_CHORUS_CONFIG`, on a temp repo with
  an ignored `dist/` and `*.log`, a `packages/core/src/` chain of 24 files with two
  modified and one deleted, and a staged + an untracked file under `src/`. It opened the
  explorer (`C-b e`), expanded `packages` (folded to `packages/core/src/`), scrolled
  (sticky header appeared), and sent two `agent.report` activity events (read and write),
  capturing at 0.3 s, 1.6 s, 3.0 s and 4.5 s. The xterm cell grid (fg/bg/bold/dim) was
  rendered to HTML and screenshotted with headless Chrome: guides, yellow `mod03/mod05`
  and `packages/`, coloured `src/`, dimmed `debug.log`, the sticky header, and the three
  fade steps then a clean row were all visible. Repeated with `icons = "nerd"` (glyphs
  coloured by kind).

## Divergences, named

- **Compaction is lazy.** A *collapsed* folder is not probed, so `a/b/c` folds in when
  `a` is opened, not before (VS Code and `herdr-file-viewer` probe). Probing every
  visible folder would be a listing per folder per refresh.
- **Ignored detection is skipped for listings over 2,000 entries** (names ride as argv)
  and outside a repository.
- **Deleted files are not drawn as ghost rows**; their colour reaches the parent folder
  only.
- **Sticky header is one row** (the nearest folder), not VS Code's stack of ancestors.
- No config key for compact folders or guides (`ExplorerPanel.compactFolders` is a
  field, default on); adding keys would touch `core/config.ts`, outside this phase's
  agreed scope.
- The `emoji` theme could not be captured end to end: the headless xterm used for the
  screenshot measures emoji as one column, unlike our width table — the pre-existing
  caveat `icons.ts` documents, not a change in this phase.
- `phases/HERDR-PARITY.md` and its script were not rerun: this phase measures no herdr
  surface, and they were reserved for concurrent work.
