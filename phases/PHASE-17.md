# Phase 17 — herdr's modes, overlays and selection

**Read `PHASE-14.md` (decisions) and `HERDR-PARITY.md` (the measure) first.**

Phase 16 left 26 config rows parsed-only because their surfaces did not exist: the
modes (navigate, resize, copy), the overlays (key help, Go To, worktree dialogs,
popups, toasts), mouse selection, scrollbars and token-composed sidebar rows. This
phase builds them. Three slices (9, 10, 11) are herdr-ts additions the user asked for
on 2026-12-06: everything reachable by mouse, one-press shortcuts, and setting
shortcuts without editing a file.

## Score

`node scripts/herdr-parity.mjs`: **369/427 → 395/427**. Config keys 148/205 →
**174/205** (6 excluded, 31 parsed only). Methods 100/100, events 25/26, CLI 96/96 are
unchanged. All 26 rows this phase owned are done: 13 `keys.*`, 10 `ui.*`, 3
`theme.custom[.light|.dark].selection_bg`.

## What was built

| Slice | What | Commit |
|---|---|---|
| 1 | Navigate mode (herdr's workspace picker) and resize mode | `dedd702` |
| 2–5 | Key help, Go To, copy mode and clipboard, toasts, mouse selection, pane scrollbars, Ctrl+click links | `c3a4e5e` |
| 6 | Worktree dialogs (new / open / remove), worktree groups in the sidebar | `55f7b19` |
| 9 | Mouse for every feature | `1b0f6c2` |
| 10 | `keys.preset = "simple"`; Settings → `toasts` tab | `83ecd84` |
| 11, 6 (rest), 7, 8 | Settings → shortcuts; dragging sidebar rows; popups and overlay panes; token-composed sidebar rows | `8e7726a` |

Slices 11, 6 (rest), 7 and 8 share one commit. They were finished in one working tree
across the same files (`app.ts`, `chrome.ts`), and splitting them afterwards would
have produced intermediate commits nobody had built or run.

### Modes (slice 1)

- **Navigate** `prefix+w` (`client.workspace-picker`): herdr's workspace picker is a
  mode, not a popup. The cursor sits on the focused workspace in the sidebar (row
  background `selection_bg`); `navigate_workspace_up/down` move it and wrap, Enter
  focuses, `1–9` switch, Tab / Shift+Tab cycle panes and leave, `navigate_pane_*`
  focus panes and stay, Esc or the prefix cancels, and any other key resolves through
  the prefix table, runs and leaves. Navigate keys have their own registry, so the
  mode looks them up there. Status: ` NAVIGATE ` and herdr's hint.
- **Resize** `prefix+r` (`client.resize-mode`): `h/j/k/l` and arrows resize by 0.05;
  Esc, Enter or the binding again leaves. Status: ` RESIZE ` and herdr's hint.

### Key help and Go To (slice 2)

- **Key help** `prefix+?` (`client.key-help`, `client/src/key-help.ts`): 76×22, herdr's
  groups (`global`, `navigation`, `workspaces / tabs`, `panes`, `custom`), `/` to
  filter, scrolling, herdr's footers. `help` no longer opens settings; settings stays
  on `prefix+s`.
- **Go To** `prefix+g` (`client/src/goto.ts`): a centred list of workspace headers and
  one row per pane with herdr's labels and tree glyphs, `/` search (every word, case
  insensitive), status filters `b/w/i/d`, `a` clears, ←/→ jump between workspaces,
  Enter focuses.

### Copy mode, clipboard, selection (slices 3 and 5)

- **Copy mode** `prefix+[` (`client/src/copy-mode.ts`): herdr's motions (`h j k l`,
  arrows, page and half-page, `g`/`G`, `0`/`$`/`^`, `w b e W B E`, `{ }`), `v` / Space
  and `V` selection, `/` `?` search with `n`/`N`, `y` / Enter copies and leaves, Esc
  clears then leaves. It drives the daemon's `pane.copy_motion`, `pane.copy_search` and
  `pane.selection.read`, scrolls through `pane.scroll`, and restores the scroll offset
  it entered with. The selection is drawn with the `selection_bg` token.
- **Clipboard** (`client/src/clipboard.ts`): `pbcopy`, `wl-copy`, `xclip` or `xsel`,
  with OSC 52 as the fallback and under SSH.
- **Mouse selection**: a drag in a pane that has not asked for the mouse selects;
  release copies when `ui.copy_on_select` is on (the default) and otherwise holds the
  selection until Ctrl+C copies it. Double-click selects a word, URL or quoted path.
- **Scrollbars** `ui.pane_scrollbars` (`client/src/pane-scrollbar.ts`): the pane's
  last column, drawn only when there is scrollback; a click jumps and a drag scrolls.
- **Links**: Ctrl+hover underlines, Ctrl+click runs `pane.link.activate` and opens
  http(s) links.

### Toasts (slice 4)

`client/src/toasts.ts`: herdr's card (`● title`, body), one visible at a time with a
queue of 8, coloured by kind, at `ui.toast.herdr.position`. It is skipped when the
target tab is focused; `prefix+o` or a click focuses the target. The clipboard toast
(`● copied to clipboard`, 2 s) follows `ui.toast.clipboard.enabled` and `.position`.
These replace the status-line delivery phase 16 used.

### Worktrees (slice 6)

- **Dialogs** (`client/src/worktree-dialogs.ts`): *New* (`prefix+G`) with herdr's
  generated branch name and path preview, then `worktree.create` and focus; *Open* and
  *Remove* (unbound by default, as herdr's), remove switching to force mode when the
  checkout is dirty. herdr's guard messages are used verbatim.
- **Sidebar groups**: a repository's checkouts sit under it with `├─` / `└─` and a
  `▾` / `▸` toggle.
- **Dragging rows**: a top-level sidebar row can be dragged to reorder workspaces
  (`workspace.move`); a worktree group moves as one block (`workspace.move_block`). A
  `─` line in the accent colour shows where it will land.

### Popups and overlay panes (slice 7)

- **Popup**: one floating terminal that belongs to no tab. The daemon owns its session
  (`SessionRuntime.openPopup` / `closePopup`, `state.popup` in the snapshot); the client
  draws the box over the panes and gives it every key. Size is cells or a percentage,
  half the pane area by default, at least 6×4, centred (`core`'s `popupBox`, herdr's
  `resolve_popup_geometry`). It closes when its process exits or on `popup.close`,
  which is now real (`ok`, then `popup_not_open`); a second popup is refused. `popup`
  custom commands, a plugin's `popup` placement and `pane.edit_scrollback` use it.
- **Overlay panes** (`pane` custom commands, a plugin's `overlay` placement) still open
  as a zoomed split, and now restore the focus and zoom they displaced when they close
  (`SessionRuntime.noteOverlay`).

### Token-composed sidebar rows (slice 8)

`client/src/sidebar-tokens.ts`, ported from herdr's `src/ui/sidebar/tokens.rs`:
`ui.sidebar.spaces.rows`, `ui.sidebar.agents.rows`, `rows_by_agent` and both
`row_gap`s. Built-in tokens by name, `$name` for a custom value, per-token style
(`fg`, `bold`, `dim`) and rules (`equals`, `contains`, `starts_with`, `gt`, `lt`,
`hide`), herdr's separators and shrink-to-fit. A token with no value is dropped, and a
row left empty goes with it. Unknown tokens are refused when the config loads, with
herdr's message.

### herdr-ts additions (slices 9, 10, 11)

- **Mouse for every feature**: `⌕ find` in the sidebar header opens Go To, `? keys` on
  the status bar opens key help, `⌕` on a pane's title opens copy mode with the search
  prompt, the mode pill leaves the mode, and the sidebar `menu` and a workspace's
  right-click menu carry the worktree actions.
- **`keys.preset = "simple"`**: herdr's defaults plus direct `ctrl+alt+r` / `c` / `g` /
  `w` and `alt+1..9`. An Option chord that arrives as a composed character explains how
  to turn on Option-as-Meta for the terminal in use; an agent pane gets a one-time
  notice listing the direct keys and how to release one
  (`[keys.direct-bindings] "<chord>" = ""`).
- **Settings → shortcuts** (`client/src/shortcuts.ts`): pick an action, press the keys.
  The dialog shows what the new binding would take from before anything is written; it
  is saved to `[keys]` through `config.set` and reloaded, and `↺` puts the default back.
- **Settings → toasts**: choose off / in-app card / terminal / system, written to
  `[ui.toast] delivery`.

## Verification

- `pnpm build` and `pnpm typecheck` clean. `npx vitest run`: **99 files, 1,695 tests**
  pass at `8e7726a`. No tests were added; existing expectations were adjusted where the
  UI changed on purpose.
- **Real-app screen checks**: `node packages/client/scripts/verify-phase17.mjs [prefix]`
  runs the built TUI in a PTY with a temporary HOME and data root and saves each screen
  to `phases/verify-17/<name>.txt` with the string it waited for. **33 checks, all
  pass**, rerun last on a clean checkout of `8e7726a` (33/33). Read the capture, not
  only the PASS line: slice 9's first PASS was a false positive, caught by reading the
  screen.
- One check found a real defect. `17-7-popup-close-and-scrollback` passed in one run
  and failed in the next: the popup's process started at the headless size and was
  resized a moment later, and `less` reads the terminal size once at startup, so it
  drew for the wrong height. The client now reports its pane area (`client.viewport`)
  and the daemon starts the popup's process at the size of its box. The check then
  passed three runs in a row.

### Paint cost, A/B

`node bench/dist/render-scale.js --seconds 10`, end of phase 16 (`e14ab5f`) against
`8e7726a`, two alternating runs each on the same machine (Node v22.1.0, darwin/arm64).
Paint p50 in ms:

| Scenario | `e14ab5f` | `8e7726a` |
|---|---|---|
| Single active | 0.60, 0.46 | 0.58, 0.56 |
| Realistic 15 | 0.61, 0.64 | 0.78, 0.75 |
| Stress, visible | 0.55, 0.55 | 0.62, 0.65 |
| Stress, 14 hidden | 0.36, 0.36 | 0.40, 0.41 |

Painting fifteen panes costs about 0.14 ms more per frame (scrollbars and the
sidebar's token rows are drawn every frame). Frame p99 stayed between 3.0 and 7.2 ms
in every run on both sides, against the 16 ms budget. Frame p50 for "Realistic 15" fell
from about 1.95 ms to about 1.03 ms because fetch p50 fell from 1.36 ms to 0.03 ms; the
cause was not investigated.

## Manual checklist

Ten minutes in your own terminal, with the build from this commit and an empty config:

| Keys | You should see |
|---|---|
| `C-b w`, ↓, Enter | ` NAVIGATE ` on the status bar; the next workspace is focused |
| `C-b r`, `l` ×3, Esc | ` RESIZE `; the split's divider moves right |
| `C-b ?`, `/resize` | the keybinds overlay, filtered to the resize rows |
| `C-b g`, type a pane name, Enter | the Go To list; that pane is focused |
| `seq 1 500`, `C-b [`, `/123`, `v`, `w`, `y` | ` COPY `, the match highlighted, `● copied to clipboard`; the text is in the clipboard |
| drag across text in a pane | the selection is drawn; releasing copies it |
| click the top of a pane's scrollbar | the pane jumps to the start of its history |
| `C-b G`, Enter, in a git repository | a new worktree workspace opens, grouped under its repository |
| drag a workspace row in the sidebar | a `─` line follows the pointer; the row moves when released |
| `[[keys.command]]` with `type = "popup"`, then its key | a floating box; it closes when the command exits |
| `C-b e` | the scrollback opens in `$EDITOR` in a popup |
| `herdr notification show "hi"` with `[ui.toast] delivery = "herdr"` | a card in the corner; `C-b o` focuses its target |
| `C-b s` → shortcuts, click `goto`, press `C-b t`, Enter | `goto = "prefix+t"` in the config; `C-b t` opens Go To |

## Divergences (named)

| Divergence | Why |
|---|---|
| Copy-mode columns are string offsets, not cells. | The daemon's copy methods work on text rows (PHASE-15). |
| Copy mode leaves when focus changes. | The mode belongs to one pane's view. |
| Go To has no Machine rows. | Remote machines are phase 6, out of target. |
| Key help adds a herdr-ts group and truncates long rows instead of wrapping them. | Our own commands need a place; the box is herdr's size. |
| `pane.resize`'s sign now follows herdr's. | The mode and the API had to agree. |
| A collapsed worktree group does not roll up its checkouts' status. | Not built. |
| Links open through `$BROWSER` when it is set. | So a check can observe the URL without opening a browser. |
| The verify driver turns on `[ui.toast] delivery = "herdr"`. | Off is herdr's default and ours; the checks need cards. |
| Custom `$tokens` in sidebar rows always resolve as missing; `machine` is always missing. | Pane and workspace metadata tokens are not on the client's snapshot yet. A missing token is dropped, which is herdr's behaviour for one nobody set. |
| A popup's process starts at the client's reported pane area (`client.viewport`). | herdr spawns it inside the client's geometry; our daemon has none of its own. With no client attached it starts at the headless size. |
| The settings dialog has herdr's `toasts` tab, no `indicators` tab, and adds `shortcuts`. | `indicators` has nothing to set here yet. |
| Slices 9, 10 and 11, the `simple` preset, its hints and the "simple keys" help group are herdr-ts's, not herdr's. | Asked for by the user. |
| No per-agent table of chords each agent is known to use. | There is no verified source for one; every agent pane gets the one-time notice instead. |
| Not verified: `wl-copy`, `xclip`, `xsel` (Linux clipboard tools). | This machine is macOS. |

## Phase 17 complete

Every row phase 16 marked "phase 17" is done, and the phase-16 divergences this phase
owned are closed: key help is an overlay, popups are popups, overlay panes restore
focus and zoom, toasts have a surface, and the daemon methods `pane.copy_motion`,
`copy_search`, `selection.read`, `link.activate`, `worktree.create|list` and
`workspace.move_block` are reached from the UI.

Still parsed only, and who owns each:

| Rows | Owner |
|---|---|
| `update.manifest_check` | phase 18 |
| `session.resume_agents_on_restore`, `session.startup_per_agent_delay_ms`, `experimental.pane_history` | phase 19 |
| `update.version_check` | phase 21 |
| `onboarding`; 21 theme tokens no surface draws; `ui.pane_outer_borders`, `ui.pane_gaps`, `ui.right_click_passthrough_modifier`; `experimental.switch_ascii_input_source_in_prefix` | none; recorded in PHASE-16 |
