# Phase 16 — herdr's config keys and keymap

**Read `PHASE-14.md` (decisions) and `HERDR-PARITY.md` (the measure) first.**

Two agents share this phase: config keys (this first section) and the keymap (the
second section). `keys.*` rows in `HERDR-PARITY.md`, `keys.preset` and herdr's
`[[keys.command]]` custom commands (which feed `command.invoke`) belong to the keymap
section.

## Config keys

### The shape

- **One schema.** `packages/core/src/config.ts` declares every key once in `FIELDS`:
  `f('<herdr key>', <type>, <path into Config>, { aliases, parsed, apply })`, one per
  line. Validation, defaults, aliases and the parity count all read that one list.
- **herdr names, our names as aliases.** Every herdr key loads under its herdr name.
  Our older kebab-case keys still load (PHASE-14 decision 2): where one means the same
  thing as a herdr key it is an alias of it (`general.shell` → `terminal.default_shell`,
  `ui.sidebar-width` → `ui.sidebar_width`, `general.mouse` → `ui.mouse_capture`,
  `sound.done-path` → `ui.sound.done_path`, `sound.blocked-path` →
  `ui.sound.request_path`, `advanced.scrollback_lines` →
  `advanced.scrollback_limit_bytes`); where it has no herdr counterpart it stays a
  herdr-ts key (listed under "herdr-ts only" in the scoreboard).
- **Location.** `configSearchPaths` (`packages/config-loader/src/loader.ts`) tries, in
  order: `$LEAP_CHORUS_CONFIG`, `$HERDR_CONFIG_PATH`, our XDG / `~/.config` file, the
  data dir, then herdr's `$XDG_CONFIG_HOME/herdr/config.toml` / `~/.config/herdr/config.toml`.
  Ours comes first, so an existing herdr-ts config keeps winning; a herdr user with no
  herdr-ts config gets their herdr file.
- **Diagnostics in herdr's words.** "unknown config key X; ignoring key", "unknown
  config section [X]; ignoring section" (`[toast]` adds "did you mean [ui.toast]?"),
  unknown theme names, `sidebar_min_width` > `sidebar_max_width`, zero headless size,
  `window_title` parse errors, missing or unreadable sound files (relative paths resolve
  against the config file's directory, as herdr's).
- **Parsed only.** A key for a feature herdr-ts does not have yet is parsed and
  validated now and marked `parsed: '<reason>'` (the phase that brings it, where there
  is one). The parity script reports these as *parsed* and does not count them as done.

### Done: what each key does

| Keys | Effect, and where |
|---|---|
| `theme.name` (+ herdr's aliases, 5 new themes: kanagawa, kanagawa-lotus, rose-pine, rose-pine-dawn, vesper), `theme.auto_switch`, `theme.dark_name`, `theme.light_name`, `theme.custom[.light|.dark].{accent,panel_bg,sidebar_bg,active_row_bg,surface0,overlay0,text,subtext0,green,yellow,red}`, `ui.accent` | `core/themes.ts` `resolveConfigTheme`, herdr's order: named theme → custom tokens → legacy `ui.accent` → light/dark custom when auto-switching. The outer terminal's appearance is probed at startup (`CSI ?996n` and OSC 11, `tui/screen.ts`) when `auto_switch` is on; unknown counts as dark, as herdr. Tokens map onto our palette roles (`TOKEN_ROLES`). |
| `terminal.default_shell`, `terminal.shell_mode`, `terminal.new_cwd` | Daemon runtime (`runtime.ts` `applySettings`, `socket.ts`): login shells (`-l`) for `login`, or `auto` on macOS; new workspaces/tabs/splits start in `home`, `current` (daemon cwd), a path (`~` expanded), or follow the focused pane. Applied live on reload. |
| `server.headless_cols`, `server.headless_rows` | Size of panes spawned with no client attached, and the herdr API's layout viewport when there is no terminal to measure (`herdr-api/layout.ts`). Zero falls back to 120x40 with herdr's warning. |
| `advanced.scrollback_limit_bytes` | Converted to rows (bytes / (8 × headless cols)) for xterm's scrollback. |
| `worktrees.directory` | `socket.ts` `worktreeDirectory()`, herdr's `expand_tilde_absolute_path`; read per call, so a reload applies to the next worktree. Closes the phase 15 divergence. |
| `update.channel` | Already read by `herdr channel` (phase 15). |
| `ui.sidebar_width`, `sidebar_min_width`, `sidebar_max_width`, `sidebar_start_collapsed`, `sidebar_collapsed_mode` | Workspace-strip width clamp; launch collapsed to the rail (`compact`) or hidden. New command `client.collapse-sidebar` is herdr's `toggle_sidebar` (collapse to the configured mode / expand). |
| `ui.mouse_capture`, `ui.mouse_scroll_lines` | Mouse capture (alias of `general.mouse`); lines per wheel notch (`general.scroll-step`, when set, still wins). |
| `ui.host_cursor` | `drawn` paints the cursor into its cell and hides the terminal's; `auto` does so only under WSL. |
| `ui.redraw_on_focus_gained` | Focus reporting (mode 1004) is now on; a focus-in forces a full repaint. |
| `ui.confirm_close`, `ui.prompt_new_tab_name`, `ui.prompt_new_workspace_name` | Workspace close asks first (or not); `tab.create` from a key now opens the name prompt; a new `new-workspace` prompt. |
| `ui.pane_borders`, `ui.show_agent_labels_on_pane_borders` | `auto` frames panes only when a tab shows more than one, `always` frames a lone pane too, `off` never; our `ui.pane-borders` keeps choosing glyphs. Unnamed agent panes titled by the agent. |
| `ui.hide_tab_bar_when_single_tab`, `ui.tab_bar_position`, `ui.tab_bar_right`, `ui.tab_bar_right_separator` | Tab row hidden with one tab; above or below the panes; right-side segments `zoom` (ZOOM while zoomed), `hostname`, `datetime` (strftime subset, refreshed each second), `text`, `command` (shell, every `interval_seconds`, killed after `timeout_seconds`, last sanitized line) — `client/src/herdr-ui.ts`. |
| `ui.window_title` | OSC 2 from the template (`{hostname}`, `{workspace}`, `{tab}`, `{pane}`, `{terminal_title}`, `{{`/`}}`), sent when it changes; a `client.window_title.set` title holds until cleared, and clearing restores the template (closes the phase 15 divergence). Empty leaves the terminal's title alone. |
| `ui.agent_panel_sort` | `priority` orders the sidebar's agents card blocked → done → working → idle. |
| `ui.status_indicators` | herdr's `dots` (default) and `symbols` glyph sets. |
| `ui.toast.delivery`, `ui.toast.delay_seconds`, `ui.toast.enabled` (legacy) | Agent "needs attention" / "finished" notifications with herdr's text and context (`workspace · n · tab`), after the delay, re-checked at delivery: `herdr` in-app for a pane in another tab (status line until phase 17's toast surface), `terminal` as OSC 9 / OSC 99 (tmux-wrapped), `system` via terminal-notifier / osascript / notify-send. `off` (the default) sends none. `notification.show` answers `disabled` when delivery is `off`. |
| `ui.sound.enabled`, `ui.sound.path`, `ui.sound.done_path`, `ui.sound.request_path`, `ui.sound.agents.*` (22 agents) | Sounds gated by `enabled` and per-agent `off`; `path` is the fallback file for both kinds; finished-turn sounds are skipped when the user is watching that tab. |
| `experimental.allow_nested` | Launching the TUI inside one of its own panes (`HERDR_ENV=1`) exits 1 with herdr's message unless allowed. |
| `experimental.reveal_hidden_cursor_for_cjk_ime`, `cjk_ime_agents`, `cjk_ime_cursor_shape` | The focused agent pane's hidden cursor is shown at its anchor (top-left when none) with the chosen DECSCUSR shape, filtered by agent as herdr. |

**`server.reload_config`** now answers herdr's statuses (`applied`, `partial`,
`failed`). A file that cannot be read or parsed keeps the current config (herdr's
"keeping current config") instead of falling back to defaults; spawn-time keys
(`[terminal]`, `[server]`, scrollback) are handed to the runtime on every reload and
`config.set`. Client-side keys apply live through `config.changed`, except
`sidebar_start_collapsed`, which herdr also reads at launch only.

### Parsed only (counted, not done)

| Keys | Why |
|---|---|
| `onboarding` | no first-run onboarding flow |
| `theme.custom[.light|.dark].{selection_bg,surface1,surface_dim,overlay1,mauve,blue,teal,peach}` (24) | no herdr-ts surface draws with these tokens |
| `update.version_check` | phase 21 |
| `update.manifest_check` | phase 18 |
| `ui.copy_on_select`, `ui.toast.clipboard.enabled`, `ui.toast.clipboard.position` | phase 17 (no mouse text selection) |
| `ui.pane_scrollbars`, `ui.toast.herdr.position` | phase 17 (no scrollbars, no toast surface) |
| `ui.sidebar.agents.*`, `ui.sidebar.spaces.*` (5) | phase 17 (sidebar rows are not token-composed) |
| `ui.pane_outer_borders`, `ui.pane_gaps` | herdr-ts panes are separate frames; outer borders only gate `pane_borders = "always"` on a lone pane |
| `ui.right_click_passthrough_modifier` | no pane right-click menu; right-click already reaches pane apps |
| `session.resume_agents_on_restore`, `session.startup_per_agent_delay_ms`, `experimental.pane_history` | phase 19 |
| `experimental.switch_ascii_input_source_in_prefix` | needs the macOS input-source API |

Excluded (6): `server.allow_unelevated_clients` (Windows), `terminal.kitty_graphics`,
`experimental.kitty_graphics`, `remote.manage_ssh_config`, `ui.mobile_width_threshold`,
`keys.remote_image_paste`.

### Verification

- `npx tsc -b` clean; `pnpm test` (counts below).
- Tests updated minimally where behaviour changed on purpose: `core/src/config.test.ts`
  (herdr's unknown-section wording), `client/src/chrome.test.ts` (7 glyphs: `symbols`
  set, working `◐`, blocked `×`), `client/test/chrome.test.ts` (prefix `c` now opens
  herdr's new-tab name prompt; the test presses Enter). No tests added.
- Scratch: a herdr-style `config.toml` (theme, `[theme.custom]`, `[terminal]`, sidebar
  min > max, `status_indicators`, a broken `window_title`, `tab_bar_right`,
  `[ui.toast]`, a stray `[toast]`, a missing sound file, `[ui.sound.agents]`, zero
  headless size, `worktrees.directory`, an unknown key) loaded through
  `config-loader` with temp paths: every value landed, and each diagnostic was herdr's
  wording.
- Verified in the app: TUI in a PTY (110x30) with temp HOME and data root and a
  herdr-named config. `shell_mode = "login"` + `default_shell = "/bin/bash"` gave a
  login bash (`shopt -q login_shell` true); `new_cwd = "~/proj"` put the first pane and
  a `tab create` pane in `$HOME/proj`; `window_title = "T:{workspace}/{tab}"` emitted
  OSC 2 `T:workspace 1/1`; `tab_bar_right` drew `HELLO | CMDOUT` (text + command);
  focus reporting (1004) enabled. `server reload-config` answered `partial` with the
  enum diagnostic for a bad `ui.toast.delivery`, then `failed` with "…; keeping current
  config" for a TOML syntax error.

### Divergences (named)

| Divergence | Why |
|---|---|
| Per-key fallback at startup: a bad key falls back alone, with a problem reported. herdr drops the whole file (startup) or keeps the whole section (reload). | Our existing behaviour and tests; strictly more forgiving. |
| Defaults kept where ours differ: `theme.name` empty (our own palette), `ui.sidebar_width` 30. | Existing users' layout. |
| `ui.pane_borders` defaults to `always` (herdr: `auto`, a lone pane unframed). | Split/close buttons live on the frame; a lone pane has always been framed here, and the whole TUI test harness waits for that frame. `auto` works when set. |
| `ui.status_indicators` defaults to `symbols` (herdr: `dots`). | herdr colours dots by state; our sidebar colours the dot by workspace hue, so the shape must carry the state. `dots` works when set. |
| Sound files: herdr accepts only `.mp3`; we accept anything the player plays. | Existing `.wav` configs. |
| `advanced.scrollback_limit_bytes` is a row count derived at 8 bytes/cell × headless width. | xterm bounds scrollback in rows. |
| Unknown outer focus does not suppress notifications or the finished sound; herdr treats unknown as focused. Sounds are not delayed by `delay_seconds` (only notifications are). | Keeps the bell when the terminal never reports focus. |
| `agent_panel_sort = "priority"` ties keep workspace order (herdr: most recent state change); our `done` stands for herdr's unseen idle. | The wire snapshot has no change sequence. |
| `herdr` delivery shows on the status line, not a positioned toast. | Toast surface is phase 17. |
| herdr's config file is read only when no herdr-ts config exists. | Ours wins so existing setups are unchanged. |

### Score

Config keys 5/205 → **100/205** (6 excluded, 44 parsed only). Of the 100, 99 are
non-keybinding keys (of 143 in scope); `keys.prefix` is the one keybinding row counted,
and the other 61 `keys.*` rows are the keymap section's. All surfaces: 226/427 →
**321/427**.

Test suite: `npx vitest run` 99 files, 1695 tests passed. One earlier `pnpm test` run
exited non-zero with no failure printed (no test reported failing); the direct rerun
was green.

## Keymap

### The shape

- **One resolver.** `packages/core/src/keymap.ts` `resolveKeymap(config)` turns `[keys]`
  into chord -> command entries plus herdr's diagnostics, ported from herdr's
  `src/config/keybinds.rs` (`validated_keybinds`, `parse_binding_string`,
  `parse_key_combo`, `reject_binding`, `append_custom_command_bindings`). The client's
  `buildKeymap` installs its entries; `validateConfig` appends its problems; the daemon
  reads its custom-command entries. Memoized per config object.
- **herdr's action table.** `HERDR_KEY_ACTIONS` lists herdr's 62 `keys.*` actions in
  herdr's registration order, each with herdr's default and the herdr-ts command it
  runs (or `null` with the phase that brings its surface). Every herdr key is a
  `FIELDS` row in `config.ts` writing `config.keys.actions[<name>]` as written.
- **herdr's defaults are the default** (PHASE-14 decision 3). `keys.preset = "tmux"`
  (a herdr-ts key) restores the pre-phase-16 table exactly (`TMUX_PREFIX_BINDINGS`,
  the old `DEFAULT_PREFIX_BINDINGS` moved verbatim): `prefix+e` explorer, `%`/`"`
  splits, `H/J/K/L` resize, `C-b C-b` sends the prefix, and no herdr defaults.
- **Two passes, as herdr's.** Fields the user wrote register first, defaults second; a
  default colliding with a user binding is dropped silently; any other collision is
  reported. A herdr action the user sets replaces that action's defaults in either
  preset (under `tmux`, the preset's binding for the same command goes too).
- **Our tables still load.** `[keys.bindings]` / `[keys.direct-bindings]` (chord ->
  command name, our `C-b` notation) are user bindings layered on either preset;
  `"chord" = ""` holds the chord against the preset's default. They are stored as
  written now (the old validate-time merge with the defaults is gone).

### Key notation and validation (herdr's)

- `ctrl+b`, `prefix+shift+n`, `prefix+minus`, `prefix+?`, `prefix+tab`, `f12`, `esc`;
  modifiers `ctrl|control`, `shift`, `alt|option|meta`, `cmd|command|super`; herdr's
  named keys (`space enter esc tab backspace left right up down minus comma period
  slash backslash quote double_quote semicolon colon percent ampersand backtick plus`),
  an uppercase letter as shift + letter, `f1`..`f35`; `+`/`ctrl++` for plus. Our named
  navigation keys (`home end pageup pagedown delete insert`) are accepted too.
- A list binds several keys; `""` or `[]` unbinds. `prefix+1..9` / `alt+1..9` ranges for
  the indexed actions (`switch_tab`, `switch_workspace`, `focus_agent`) and herdr's
  legacy `[keys.indexed] tabs|workspaces|agents = "<modifiers>"` (direct 1..9; a legacy
  entry displaces the modern default, as herdr's `apply_indexed!`).
- `keys.prefix` takes one key or a list, herdr's notation or ours (`C-a`); every listed
  key arms prefix mode; pressing the prefix twice sends it (herdr preset). `keys.zoom`
  loads from herdr's legacy `keys.fullscreen`.
- herdr's diagnostics, word for word: `invalid keybinding: keys.x = "…"; disabling
  binding`, `invalid keybinding: keys.prefix = "…"; ignoring prefix` and `…; using
  fallback ctrl+b`, `range keybinding is only valid for indexed actions`, `indexed
  keybinding must use 1..9`, `invalid indexed keybinding`, `reserved keybinding: … uses
  keys.prefix as the prefix-mode key; …`, `<label>: kept keys.a, disabled keys.b`,
  `unsafe direct keybinding: … would intercept typing; use "prefix+q" …`, `navigate
  keybinding must not include prefix` / `cannot use esc` (navigate keys get their own
  registry with herdr's reserved keys), `empty custom command: keys.command[i].command;
  disabling custom command`, `popup size on non-popup custom command`, and `unknown
  config key keys.command.0.<field>; ignoring key`. Popup `width`/`height` take cells or
  `"1%".."100%"` with herdr's `PopupSize` messages.

### herdr's default keymap here

| herdr key (default) | Runs |
|---|---|
| `help` (`prefix+?`), `settings` (`prefix+s`) | `client.settings`; the dialog opens on its live keys list (herdr's key-help overlay is phase 17) |
| `new_workspace` `prefix+N`, `rename_workspace` `prefix+W`, `close_workspace` `prefix+D` | `workspace.create` / `.rename` / `.close` |
| `detach` `prefix+q`, `reload_config` `prefix+R` | `client.detach`, `client.reload-config` |
| `open_notification_target` `prefix+o` | new `client.open-notification-target`: focuses the pane the last in-app (`ui.toast.delivery = "herdr"`) notification was about |
| `new_tab` `prefix+c`, `rename_tab` `prefix+T`, `previous_tab`/`next_tab` `prefix+p`/`n`, `close_tab` `prefix+X`, `switch_tab` `prefix+1..9` | `tab.create` (name prompt), `tab.rename`, `tab.previous`/`next`, `tab.close`, `tab.switch:N` |
| `rename_pane` `prefix+P`, `edit_scrollback` `prefix+e` | `pane.rename`, `pane.edit-scrollback` (PHASE-14's command, now bound) |
| `focus_pane_*` `prefix+h/j/k/l`, `swap_pane_*` `prefix+H/J/K/L` | `pane.focus-*`, `pane.swap-*` |
| `cycle_pane_next`/`previous` `prefix+tab`/`prefix+shift+tab` | `pane.focus-next`/`previous` (shift+tab binds legacy `CSI Z` and kitty's shift+tab) |
| `split_vertical` `prefix+v`, `split_horizontal` `prefix+minus`, `close_pane` `prefix+x`, `zoom` `prefix+z` | `pane.split-right` / `split-down`, `pane.close`, `pane.zoom` |
| `toggle_sidebar` `prefix+b` | `client.collapse-sidebar` (herdr's collapse to `sidebar_collapsed_mode`) |
| Unset by default, bindable: `previous/next_workspace`, `switch_workspace`, `previous/next_agent`, `focus_agent`, `move_tab_previous/next`, `last_pane`, `clear_pane`, `resize_pane_*` | `workspace.previous`/`next`, `workspace.switch:N`, new `agent.previous`/`next` and `agent.focus:N` (the agents card's order, herdr's `ordered_agent_pane_ids` with `agent_panel_sort`), `tab.move-*` (PHASE-14's, now bindable by herdr name), new `pane.focus-last` (herdr's `previous_pane_id`), new `pane.clear` (herdr's `pane.clear` through our protocol), `pane.resize-*` |
| Phase 17 surfaces: `new_worktree` `prefix+G`, `open_worktree`, `remove_worktree`, `workspace_picker` `prefix+w`, `goto` `prefix+g`, `copy_mode` `prefix+[`, `resize_mode` `prefix+r`, `navigate_*` (`up down h j k l` in navigate mode) | parsed and validated; the prefix keys are consumed and the status line names what is missing (`keys.copy_mode needs copy mode (phase 17)`); navigate keys are checked with navigate mode's rules and bind nothing |

herdr-ts's own commands in the herdr preset (herdr has no action for them): `prefix+f`
search, `prefix+E` explorer, `prefix+S` source control, `prefix+C` Changes, `prefix+Q`
quit, `prefix+PageUp/PageDown/End` scroll. Each keeps its old key where herdr leaves
it free and moves to the shifted letter where herdr took it.

### `[[keys.command]]` and `command.invoke`

`packages/daemon/src/herdr-api/custom-commands.ts`, ported from herdr's
`src/app/custom_commands.rs`:

- **Registry.** The daemon builds herdr's `EndpointCommandRegistry` from the loaded
  config: ids `cmd_<pid>-<nanos>-<n>_<index>`, a fresh namespace per load, so an id
  from before a reload answers `command_not_found` ("custom command manifest is stale;
  reload configuration"). A command whose keys all failed to bind is not registered, as
  herdr's. Our protocol's new `command.manifest` returns herdr's `ClientShellCommand`
  list (plus the config index the client binds by).
- **`command.invoke`** on herdr's socket (and the same handler through our protocol's
  `command.invoke`, which the TUI's key calls): focuses `pane_id`, else `tab_id`, else
  `workspace_id`, with herdr's `pane_not_found` / `tab_not_found` /
  `workspace_not_found` / `command_target_mismatch`; then runs it: `shell` as
  `/bin/sh -lc` detached, in the focused pane's live cwd, with `HERDR_SOCKET_PATH`,
  `HERDR_BIN_PATH`, `HERDR_ACTIVE_WORKSPACE_ID` / `_TAB_ID` / `_PANE_ID` / `_PANE_CWD`;
  `pane` as `/bin/sh -c` in a split beside the focused pane, focused and zoomed;
  `plugin_action` through `plugin.action.invoke`. Failures answer `command_failed`.
- The TUI fetches the manifest once per config, invokes by id with the focused pane, and
  refetches after a stale answer.

### Parity script

`scripts/herdr-parity.mjs` now counts a `keys.*` row done only when its key reaches a
handler: the action's command in `HERDR_KEY_ACTIONS` must have a `case` in the client's
`runCommand` / `runIndexedCommand`, and an action with no command must be marked
`parsed`. The note on each done row names the herdr-ts command it runs.

### Verification

- `pnpm typecheck` clean; `pnpm test` 99 files, 1695 tests, green.
- Tests updated minimally because the default keymap changed on purpose (no tests
  added): `client/test/harness.ts` now always writes its config file with
  `keys.preset = "tmux"` (`withTmuxPreset`, also on `rewriteConfig`), so every PTY test
  (`chrome`, `input`, `multiplexer`, `sidebar`, `explorer`, `search`,
  `source-control`, `diff-overlay`, …) drives the old keys unchanged; it also means a
  harness never reads the developer's own config. `client/src/keymap.test.ts` builds
  its four default-key cases from a `preset = "tmux"` config.
  `core/src/config.test.ts`'s three binding tests add `preset = "tmux"` and read the
  layered result through `bindingEntries` (the user table is no longer merged at
  validation).
- Verified in the app: the real TUI in a PTY (110x30), temp HOME, XDG and data root,
  scratch daemon (`scratchpad/verify-keymap.mjs`):
  - **Default keymap** (empty config): status `Ctrl+B ? · menu for keys`; `C-b %` →
    "no binding for %"; `C-b v` split side by side, `C-b -` stacked, `C-b z` zoom;
    `C-b [` / `w` / `r` → "keys.copy_mode needs copy mode (phase 17)" etc.; `C-b c`
    opened the new-tab prompt; `C-b 1` / `C-b n` moved the focused tab (checked with
    herdr's `tab.list`); `C-b E` opened the explorer; `C-b ?` opened settings on the
    keys list showing herdr's bindings.
  - **tmux preset**: `C-b %` split, `C-b v` → "no binding for v", `C-b e` opened the
    explorer, `C-b 1` → no binding, `C-b c` new-tab prompt.
  - **User override + unbind**: `split_vertical = "prefix+|"` split, `C-b v` unbound;
    `new_tab = ""` left `C-b c` unbound; `fullscreen = "prefix+m"` (legacy alias) zoomed
    and `C-b z` went unbound; `close_pane = ["prefix+x", "alt+w"]` closed a pane on a
    direct `alt+w`; `detach = "q"` refused with herdr's unsafe-direct diagnostic
    (`server.reload_config` answered `partial` with it).
  - **Prefix list + indexed + last pane**: `prefix = ["ctrl+a", "f12"]` — both armed
    prefix mode; `[keys.indexed] tabs = "alt"` → `alt+1` focused tab 1;
    `last_pane = "prefix+semicolon"` returned to the previous pane.
  - **Agents, clear, notification target**: two panes reported as agents via herdr's
    `pane.report_agent`; `alt+n` / `alt+p` cycled them, `alt+2` focused the second;
    `prefix+ctrl+k` (`clear_pane`) removed an echoed marker from the screen; with
    `delivery = "herdr"`, a blocked agent in a background tab showed "claude needs
    attention: workspace 1 · 1 · 1" and `C-b o` focused that pane.
  - **Custom commands**: `[[keys.command]] key = "prefix+u"` (shell) appended
    `w1:p1 w1` (`$HERDR_ACTIVE_PANE_ID $HERDR_ACTIVE_WORKSPACE_ID`) to a file in the temp
    HOME; `command.manifest` listed it with herdr's labels; herdr's socket
    `command.invoke {command_id}` answered `{"type":"ok"}` and appended a second line;
    `pane_id: "w9:p9"` → `pane_not_found`; `type = "pane"` on `prefix+y` showed its
    output in a zoomed split; the empty third entry gave herdr's "empty custom command"
    diagnostic on reload; after the reload the old id answered `command_not_found`.

### Divergences (named)

| Divergence | Why / owner |
|---|---|
| `help` opens the settings dialog on its keys list, not herdr's searchable key-help overlay. | Nearest existing feature; overlay is phase 17. |
| `new_worktree`, `open_worktree`, `remove_worktree`, `workspace_picker`, `goto`, `copy_mode`, `resize_mode`, `navigate_*`: parsed, validated, keys consumed with a status message; no effect. | Their surfaces are phase 17. |
| `popup` custom commands run like `pane` (zoomed split); `pane` commands do not restore the previous focus/zoom when they exit. | Popups and overlay panes are phase 17. |
| `plugin_action` custom commands do not carry a copy-mode selection. | No selection until phase 17. |
| `hyper` is not a modifier here (a binding using it is reported invalid). | Our chord model has no hyper letter; no terminal we target reports it. |
| Shifted digits/symbols: herdr matches `shift+1` against a legacy `!`; we match the chord as decoded. | Our decoder reports the shifted character; `prefix+!` works. |
| `move_tab_previous/next` stop at the ends; herdr's wrap around. | Existing `tab.move-*` behaviour (PHASE-14). |
| `open_notification_target` remembers the last in-app agent notification (until used), not a visible toast. | No toast surface until phase 17. |
| herdr-ts extras on the herdr preset (`prefix+f`, `E`, `S`, `C`, `Q`, PageUp/PageDown/End). | Our own features; on keys herdr leaves free. |
| Keymap diagnostics at startup did not stay visible on the status line in the PTY runs (it showed the key hint); `server reload-config` reports them. herdr logs them. | Observed, not investigated; the status-line path predates phase 16. |

### Score

Config keys 100/205 → **148/205** (6 excluded, 57 parsed only, none missing).
Keybinding rows: 1 → **49** done of 62 in scope; the other 13 are parsed, all phase 17
surfaces. All surfaces: 321/427 → **369/427**.

## Phase 16 complete

Every herdr config key in scope loads under herdr's name with herdr's diagnostics, and
is either done or parsed with a named reason; herdr's keymap is the default with
`keys.preset = "tmux"` restoring the old one; `[[keys.command]]` feeds herdr's
`command.invoke`. Final score: methods 100/100, events 25/26, CLI 96/96, config
148/205 (all **369/427**, from 226/427 at the end of phase 15).

Divergences still open, and the phase that owns each:

| Divergence | Owner |
|---|---|
| Key-help overlay (`help` → settings), navigate mode, workspace picker, Go To, copy mode (`ui.copy_on_select`, clipboard toast), resize mode, worktree dialogs; popups (`popup` custom commands and overlay panes as zoomed splits, no focus restore); toast surface (`ui.toast.herdr.position`, `herdr` delivery and `open_notification_target` on the status line); scrollbars; token-composed sidebar rows | phase 17 |
| `session.resume_agents_on_restore`, `session.startup_per_agent_delay_ms`, `experimental.pane_history` | phase 19 |
| `update.manifest_check` (remote manifest feed) | phase 18 |
| `update.version_check` | phase 21 |
| Accepted as ours, no owner: per-key fallback on a bad config value; `theme.name` / `sidebar_width` / `pane_borders` / `status_indicators` defaults; non-`.mp3` sounds; scrollback in rows; unknown outer focus; priority-sort ties; our config file before herdr's; `onboarding`; 8 theme tokens no surface draws; `pane_outer_borders` / `pane_gaps`; right-click passthrough; macOS input-source switch; no `hyper`; shifted-digit matching; `tab.move-*` without wrap; herdr-ts extras on the herdr preset | none; recorded above |
| Excluded: `server.allow_unelevated_clients`, `terminal.kitty_graphics`, `experimental.kitty_graphics`, `remote.manage_ssh_config`, `ui.mobile_width_threshold`, `keys.remote_image_paste` | PHASE-14 decision 1 |
