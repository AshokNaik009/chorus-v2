# Phase 15 — herdr's automation API and CLI

**Read `PHASE-14.md` (decisions) and `HERDR-PARITY.md` (the measure) first.**

## The shape

PHASE-14 decision 2 is drop-in: herdr's own CLI verbs, JSON and variables. Rather
than rename our protocol, the daemon gets a **second front door that speaks herdr's
wire**:

| | Our protocol (`socket.ts`) | herdr's (`herdr-api/`) |
|---|---|---|
| Socket | `daemon/daemon-v1.sock` | `daemon/herdr.sock` (`herdrSocketPath()`) |
| Envelope | handshake, numeric ids, `{type:'req'}` | `{id, method, params}` → `{id, result}` / `{id, error:{code,message}}` |
| Names | camelCase, `p7` | snake_case, public ids `w1:p7`, tagged results `{type:'pane_info', pane}` |
| Used by | the TUI | herdr's CLI (ours or a real `herdr` binary), agent skill, plugins, mods |

Both call the same model functions (`rpc/session-model.ts`), so there is one session.

- **Public ids.** `w<ws>`, `w<ws>:t<tab>`, `w<ws>:p<pane>`: herdr's shape over our
  global ids, mapped back by the part after the colon. Bare ids and 1-based workspace
  positions are accepted, as herdr accepts them. Live daemons use random ids, so a pane
  reads `w-0822e461eb:p-acbd364b6f`; valid and opaque, but longer than herdr's `w1:p1`.
  Shortening is a follow-up (per-workspace numbering, as herdr does).
- **Result tags** follow herdr's handlers (`src/app/api/*.rs`), not the method name:
  `workspace.focus` → `workspace_info`, `tab.move` → `tab_list`, `pane.close` → `ok`.
- **Errors** strip our `leap_chorus_` prefix (`pane_not_found`), unknown methods answer
  `unknown_method`, malformed requests `invalid_request`.
- **Version.** `ping` and `--version` report `0.9.5` / protocol `22`
  (`HERDR_COMPAT_VERSION`), the herdr release implemented, because tools gate on it.
- **Pane env.** Every pane gets `HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `HERDR_BIN_PATH`
  (the `herdr-compat` shim, now also written when the TUI starts), `HERDR_WORKSPACE_ID`,
  `HERDR_TAB_ID`, `HERDR_PANE_ID` (public ids). Unlike our `LEAP_CHORUS_*`, these win
  over caller env, as herdr documents.
- **CLI.** `packages/client/src/herdr-cli.ts`, a table of herdr commands → requests,
  using herdr's projection defaults (`pane split` → `focus:false, right_click:"herdr"`;
  `pane run` → `pane.send_input` + `Enter`) and `--current`/`--pane`/`HERDR_PANE_ID`
  rules. Output as herdr prints it: the envelope on one line, stdout/0 or stderr/1;
  usage errors exit 2. `leap-chorus <herdr verb>` and the shim both use it; our older
  `pane`/`tab`/`agent`/`plugin` verbs remain for what the table does not cover.

## Done (first slice)

Methods on herdr's socket (31): `ping`, `server.stop`, `server.reload_config`,
`workspace.{list,get,create,focus,rename,move,close}`,
`tab.{list,get,create,focus,rename,move,close}`,
`pane.{list,get,current,focus,close,rename,split,zoom,scroll,input.set,send_text,send_keys,send_input,read}`.

CLI (27): `workspace list|create|get|focus|rename|close`, `tab list|create|get|focus|rename|close`,
`pane list|current|get|focus|close|zoom|rename|input|split|read|send-text|send-keys|run`,
`server stop|reload-config`.

Verified end to end on a scratch daemon: the filetree mod's own flow from inside a pane
(`"$HERDR_BIN_PATH" pane split --current --direction right --focus --cwd … --env K=V`,
`.result.pane.pane_id`, `pane run` on it, `--version`), all six variables in the pane,
and the error paths (`pane_not_found` exit 1, usage exit 2, `unknown_method`,
`server_not_running`).

Score after this slice (methods now counted only when herdr's socket answers them):
methods 31/100, events 0/26, CLI 27/96, config 4/205.

Behaviour change: `leap-chorus pane list` / `tab list` print herdr's JSON, not our
camelCase array (decision 2). Two existing tests were updated to read it.

Divergences, named: `pane.read` `recent_unwrapped` reads the same rows as `recent`, and
`format: ansi` answers plain text; `pane.send_input` sends text unbracketed.

## Done (second slice): events and waits

- **Event hub** (`herdr-api/events.ts`). herdr emits an event at each mutation site;
  every mutation of ours goes through `SessionRuntime.dispatch` → `onChange`, so the hub
  diffs each new snapshot with the previous one and names what changed, as herdr's
  `{event: "pane_created", data: {type: "pane_created", …}}`. Bounded at herdr's 512.
  18 of 26 kinds derived; not yet: `layout_updated`, `workspace_reordered`,
  `workspace_metadata_updated`, `pane_moved`, `pane_output_changed`, `worktree_*`.
- **`events.subscribe`** (`herdr-api/streams.ts`). Validates every entry first (one bad
  entry rejects the request and closes the connection), acks `subscription_started`,
  then pushes lines. Lifecycle entries filter the hub; the three per-pane ones
  (`pane.output_matched`, `pane.agent_status_changed`, `pane.scroll_changed`) carry
  herdr's untagged data. `output_matched` fires on the transition into matching;
  `agent_status_changed` with a status filter sends the current state once if it
  already matches, as herdr's `initial_event`. A subscriber whose socket buffer grows
  past the retained history is sent `events_lost` and dropped.
- **Waits.** `events.wait` → `wait_matched` (EventMatch: kind plus equal fields,
  nested ids included), `pane.wait_for_output` → `output_matched` (first matching line,
  substring or regex, checks existing output first), `agent.wait` → `agent_info`
  (default until `idle|done|blocked`; target is a pane id or an agent name, ambiguous
  names refused; `agent_not_running` if the agent or its terminal goes). herdr polls;
  we re-check on model change and on pane output (coalesced to 50 ms). Waits without
  `timeout_ms` wait indefinitely; a caller hanging up cancels its wait.
- **CLI.** `pane wait-output` (`--match|--regex`, `--source`, `--lines`, `--timeout`,
  `--raw`) and `agent wait` (`--until`…, `--timeout`); both block with no client timeout.

Verified on a scratch daemon: a subscription stream across create/split/rename/close
(the expected 10 lines, in order), `wait-output` blocking then matching, timeout exit 1,
`events.wait` matching a rename, `agent wait claude --until idle` released by an
`agent.report`, `agent_not_running` on pane close, a filtered status subscription.

Divergence: `AgentInfo.name` is `null` and `state_labels` empty (no source yet; phase
18); `state_change_seq` is the pane revision.

Score: methods 35/100, events 18/26, CLI 29/96, all 86/427.

## Done (third slice): pane layout methods

Methods (18): `pane.{layout,neighbor,edges,focus_direction,resize,swap,move,process_info,
clear,edit_scrollback,selection.read,copy_motion,copy_search,link.resolve,link.activate}`,
`layout.{export,apply,set_split_ratio}`. Result tags, field omission (`skip_serializing_if`),
reasons (`no_neighbor`, `unchanged`, `same_pane`/`not_found`/`cross_tab`,
`same_tab`/`zoomed_tab`) and error codes (`invalid_pane_swap`, `target_pane_not_found`,
`stale_content`, `stale_target`, `stale_pane_target`, `query_too_large`, `invalid_layout`,
`invalid_target`, `layout_not_found`, `split_not_found`, `invalid_ratio`) follow
`src/app/api/panes.rs`, `layouts.rs` and `plugins/mod.rs`.

- **Geometry** (`herdr-api/layout.ts`). herdr reads the client's `terminal_area`; the
  daemon has none, so a tab's area is rebuilt from its panes' terminal sizes (widths add
  across a left/right split, heights across a top/bottom one), `DEFAULT_VIEWPORT` when a
  pane has no terminal. The geometric methods use the same area, so `pane.neighbor`
  agrees with `pane.layout`'s rects. Split ids are herdr's `split_<i>_root|<path>`.
- **Reused model calls**: `paneFocus`, `paneResize`, `paneSwap`, `paneSplit`, `paneZoom`,
  `paneRename`, `tabCreate`, `tabClose`, `tabFocus`, `layoutSetSplitRatio`,
  `paneEditScrollback`, `paneSelectionRead`, `paneCopyMotion`, `paneLinkActivate`. New:
  `core`'s `pane.move` action (+ `session-model.paneMove`): panes keep their global id, so
  a move is two tree edits; the source tab closes when emptied, the source workspace when
  emptied and left. `Session.clear()` (xterm `clear()`, queued behind pending output,
  bumps `sequence`) backs `pane.clear`.
- `layout.apply` builds the tree as a new tab (root leaf = the tab's pane; each split
  splits the pane its first half grows from, with the second half's first leaf's
  cwd/command/env), labels panes, closes the replaced tab, refocuses when asked or when
  the replaced tab was active; a failure closes the half-built tab. herdr's limits: 24
  panes, depth 16.
- `pane.edit_scrollback` requires the focused pane, then opens `${EDITOR:-vi}` on the
  scrollback in a focused, zoomed split with herdr's shell line (the TUI command's flow,
  now daemon-side); the temp file is removed when the editor exits.
- `pane.copy_search` is herdr's `search_window`: smart case, every match, `current` the
  first after the cursor (last before, backward), wrapping, a window of 1024 around it
  with the exact `total`; `content_revision` required. Selection ends are inclusive, as
  herdr's `Selection::absolute_range`.
- **Events.** `layout_updated` for every new tab and every tab whose tree, ratios or zoom
  changed; `pane_moved` for a pane now in a different tab, with `created_*` / `closed_*`.
  20 of 26 kinds derived.
- **CLI** (7 new rows, herdr's ids): `pane layout|process-info|edges` (`--current` →
  `HERDR_PANE_ID` or nothing), `pane neighbor|resize|swap` and `pane focus --direction`
  (`--current` clears the target, so the server uses the focused pane, as herdr's
  projection does), `pane move <id> --tab … --split …|--new-tab|--new-workspace` (focus
  defaults to true on the CLI, false on the socket, as herdr). herdr has no `layout`
  CLI verbs.

Verified on a scratch daemon (temp data root): a three-pane tab's `pane layout`,
`neighbor`, `edges`; `focus --direction` both ways (one `no_neighbor`); `resize` (amount
clamped to 0.5); `swap` by direction, by name, `same_pane`, `not_found`, `no_neighbor`,
usage exit 2; `pane move` to a new tab, `same_tab`, into a tab with `--target-pane
--ratio`, to a new workspace and back (`closed_workspace_id`), `tab_not_found`; a
subscription receiving `pane_moved` / `layout_updated` / `tab_closed` /
`workspace_closed` in the right places; `layout.export`, `set_split_ratio` (and
`split_not_found`, `invalid_ratio`, `layout_not_found`); `layout.apply` of a 3-pane tree
with labels/cwd/command/env, replacing it (label and focus kept), and its error paths;
`process-info` showing `sleep 30` as the foreground job; `selection.read` (`stale_content`
on an old revision), `copy_motion`, `copy_search` forward/backward/smart-case;
`link.resolve` / `link.activate` (and `stale_content` on a moved viewport);
`pane.clear` emptying the history; `edit_scrollback` refusing an unfocused pane, then
opening vi on the scrollback and removing the file on `:q!`.

Divergences, named:
- Rects are in the reconstructed area, without herdr's pane chrome (borders, gaps).
- `copy_search` and links work per row: a match or URL across a soft wrap is missed.
  Links come from the text (a known scheme), not OSC 8; `link.resolve` returns at most
  one region. Columns are string offsets (differ from cells for wide characters).
- `pane.link.activate` reports `handled: false` always: no plugin `[[link_handlers]]`
  yet (phase 20).
- `copy_motion` uses `core`'s motions, not ghostty's word tables.
- `process_info` asks `ps`; `argv` is the command line split on spaces.
- `pane.edit_scrollback` opens a zoomed split, not an overlay pane (phase 17).
- `pane_moved` / `layout_updated` come after the creates and before the closes of the
  same change; herdr sends the closes first.
- `pane move` keeps the pane's id; the public id changes with the workspace part only,
  and the old public id still resolves (the part after the colon), which is herdr's
  alias behaviour for free.

Not touched: `pane.zoom` still answers our earlier `{zoom: {pane_id, zoomed}}`, not
herdr's `PaneZoomResult` with `layout`; fixed in the fourth slice.

Score after this slice: methods 53/100, events 20/26, CLI 36/96, config 4/205
(all 113/427, from 86).

## Done (fourth slice): agents and reports

Methods (17): `agent.{list,get,read,explain,send_keys,prompt,rename,focus,start}`,
`agent.view.{set,clear}`, `pane.{report_agent,report_agent_session,report_metadata,
release_agent,clear_agent_authority}`, `workspace.report_metadata`. Result tags, field
omission and error codes follow `src/app/api/agents.rs`, `agent_view.rs`, `panes.rs`,
`workspaces.rs` and `src/api/wait.rs` (`prompt_agent`): `agent_not_found`,
`agent_target_ambiguous`, `agent_not_ready`, `agent_blocked`, `empty_agent_prompt`,
`agent_prompt_stalled`, `agent_name_taken`, `invalid_agent_name`, `agent_launch_pending`,
`unsupported_agent_kind`, `invalid_agent_argument`, `invalid_agent_timeout`,
`agent_pane_not_found|busy|unavailable`, `agent_explain_unavailable`, `invalid_agent`,
`invalid_resume_argv`, `resume_not_accepted`, `invalid_metadata_source|ttl|token|request`,
`invalid_state_label`, `metadata_token_limit`, `metadata_sequence_source_limit`,
`invalid_agent_view`, `plugin_not_found`.

- **The agent book** (`herdr-api/agents.ts`). What herdr keeps on its `TerminalState`
  and we had nowhere: agent names, managed launches, per-source display metadata
  (title, display agent, state labels, newest wins, TTL), pane and workspace tokens
  (per-source `seq`, 16 per request, 32 per resource, 32 sequenced sources), the
  reported agent session and resume argv, and the agent view. Keyed by pane, pinned to
  the terminal: a replaced terminal starts empty. `Snapshot` takes it, so `PaneInfo`
  now carries `display_agent`, `state_labels`, `tokens`, `agent_session`, and
  `WorkspaceInfo` `tokens` (omitted when empty, as herdr omits them). It also counts
  status changes: `AgentInfo.state_change_seq` is now herdr's global state-change
  counter (was the pane revision), with `completion_seq` on working → idle.
- **Targets** are herdr's `resolve_agent_target`: a pane hosting an agent or a unique
  live name. `agent.wait` now uses it too: **behaviour change**, a bare agent kind
  (`agent wait claude`) is no longer a target, as in herdr.
- **Reused paths.** `pane.report_agent` goes through `SessionRuntime.noteAgentReport`
  (our `agent.report`), now with herdr's optional `seq` and per-source freshness;
  `release_agent` / `clear_agent_authority` drop the held hook report
  (`releaseAgentReport`) and re-run detection. `agent.read` is `pane.read` (revision 0,
  as herdr); `agent.explain` runs `@leap-chorus/detect`'s `explain` against the pane's
  detection snapshot and answers herdr's JSON (matcher evidence from the manifest rule).
- **Prompt**: text (bracketed when the pane asked), Enter 300 ms later; with `wait`, a
  5 s activity gate (`agent_prompt_stalled`) then the `until` states. **Start**: refuses
  unless the shell owns the foreground (`ps` tpgid), types the quoted argv, and is
  pending until the expected agent is detected idle after the 3 s settle; blocked,
  replaced, exited and the deadline are reconciled as herdr's
  `reconcile_managed_agent_at`.
- **Events.** Name, metadata and token changes push `pane_updated`;
  `workspace.report_metadata` and token expiry push `workspace_metadata_updated` (now
  derived: 21 of 26). `pane.agent_status_changed` carries the reported title, display
  agent and state labels.
- **`pane.zoom`** now answers herdr's `PaneZoomResult` (`changed`, `zoom_changed`,
  `focus_changed`, `reason` `single_pane|already_zoomed|already_unzoomed`, `zoomed`,
  `layout`), focusing the pane first as `apply_pane_zoom` does.
- **CLI** (14 rows): `agent list|get|focus|read|send-keys|rename|prompt|start|explain`,
  `pane report-agent|report-agent-session|release-agent|report-metadata`,
  `workspace report-metadata`. Output as herdr's: reports are quiet on success,
  `agent read` prints the text, `agent explain` prints herdr's summary (`--verbose`,
  `--json`), `agent start` polls `agent.get` every 100 ms until ready (as
  `wait_for_named_agent`), `agent prompt --wait` blocks. `--` gives `resume_argv` /
  agent args; `--until`/`--timeout` without `--wait` is a usage error. herdr has no CLI
  for `agent.view.*` or `pane.clear_agent_authority`, so neither do we.

Verified on a scratch daemon (temp HOME and data root; a re-signed copy of `cat` named
`claude` on the panes' PATH, which our detector reads as an idle claude): `pane zoom`
`single_pane`, `already_unzoomed`, zoom on, `already_zoomed`, toggling from the other
pane (`focus_changed`); `agent list` / `get` by pane and by name, `agent get claude` →
`agent_not_found`; rename (invalid name, `--clear`/name usage exit 2, a non-agent pane,
`agent_name_taken` with herdr's candidate text); `send-keys` (and `invalid_key`
writing nothing), `read`, `prompt` (text then Enter in the pane), `prompt --wait`
→ `agent_prompt_stalled` after 5 s and `timeout` at 2 s, `empty_agent_prompt`;
`explain` text, `-v`, `--json`; `agent start` refusing a taken name, `pi`, a busy pane,
`--timeout 3000`, then succeeding in ~3.3 s with `interactive_ready: true`; a
subscription receiving `pane_updated` and `pane.agent_status_changed` (title, display
agent, labels) on `report-metadata`, a stale `--seq` ignored, the validation errors,
`workspace report-metadata` with `--ttl-ms 1500` showing tokens then a second
`workspace_metadata_updated` without them on expiry; `report-agent` (label normalized,
session id, resume argv, a stale seq ignored, `invalid_agent`, `invalid_resume_argv`,
`resume_not_accepted`), `report-agent-session` (path), `release-agent` clearing the
name and returning the pane to detection, `clear_agent_authority`; `agent.view.set`
/ `clear` (source-guarded) and its errors; `agent wait reviewer`.

Divergences, named:
- The book is not persisted: a daemon restart forgets names, metadata, tokens, resume
  argv (herdr saves names; it also resumes agents, which we do not).
- `agent.start` supports the kinds our detector knows (claude, codex, opencode); the
  other 21 need agent definitions (phase 18). Codex's prompt-ready signal is not read,
  so a codex launch is ready on `idle` only.
- "Is the agent still the foreground process" is our detection poll's verdict, not a
  per-request foreground-job probe; `screen_detection_skipped` is always false (no
  full-lifecycle hook authority); there is no seen state, so `done` remains our
  "agent exited" and `agent.focus` marks nothing seen.
- Hook freshness and authority are one held report per pane (herdr keeps several
  sources); presentation guards (`--agent`, `--applies-to-source`) compare with it.
- Without reported metadata, `title` and `display_agent` keep our fallbacks (label /
  terminal title, agent label); herdr leaves them null.
- The agent view is stored and answered; the TUI's sidebar does not apply it yet.
  Plugin enablement does not exist yet (phase 20), so an installed plugin is enabled.
- `agent explain --file` (local fixture) is refused with a usage error; `agent attach`
  is direct terminal attach, not in this slice.
- Existing rows `pane send-text|send-keys|run|read` still print the envelope; herdr
  prints nothing / the text for them. Left for the CLI slice (item 5).

Score after this slice: methods 70/100, events 21/26, CLI 50/96, config 4/205
(all 145/427, from 113).

## Done (fifth slice): worktrees, session, integrations, plugins

The last 30 methods, so every herdr method now answers. Each module ports its herdr
file; results, error codes and messages are herdr's.

- **Worktrees** (`herdr-api/worktree-api.ts`, herdr's `src/app/api/worktrees.rs` and
  `src/app/worktrees.rs`). `worktree.list|create|open|remove`. herdr's `git_space`
  (the key is the canonical git-common-dir, the repo name is the parent of `.git`,
  and a checkout is linked when its git-dir differs from the common dir). The
  methods also port read vs create source resolution, `linked_worktree_source`, and
  the parent workspace made on demand and marked primary. Branches are generated as
  `worktree/{adj}-{noun}-{hex4}` and paths default to
  `~/.herdr/worktrees/<repo>/<branch-slug>`. Git is called as `show-ref`, then
  `worktree add` with or without `-b`. Remove runs under `LC_ALL=C`, with force
  recovery and `dirty_worktree_requires_force`. After a remove the workspace closes,
  and if it was in front, the group's primary checkout takes focus.
  `worktree_operation_in_progress` refuses concurrent operations on one checkout.
  Membership is herdr's `worktree_space`, kept in the agent book and shown as
  `WorkspaceInfo.worktree`.
- **Session and client shell** (`herdr-api/session-api.ts`).
  - `session.snapshot` returns herdr's `SessionSnapshot`: focus, workspaces, tabs,
    panes, layouts and agents.
  - `workspace.move_block` returns `workspace_list` with herdr's four validation
    errors.
  - `notification.show` uses herdr's sanitizer (80 and 240 characters), a 1 s rate
    limit, and the `no_foreground_client` reason. It reaches the attached TUIs only,
    as a new `client.notification` event: the status line shows it and the sound
    plays.
  - `client.window_title.set|clear` sanitizes like herdr (200 characters, no
    ESC/BEL/ST) and sends `client.window_title`, which the TUI writes as OSC 2.
  - Some methods answer with the error herdr gives when the thing is absent:
    `client_shell.surface.set` → `connection_local_only`, `command.invoke` →
    `command_not_found`, `popup.close` → `popup_not_open`,
    `product_announcement.dismiss` → `stale_announcement`, `release_notes.dismiss` →
    `stale_release_notes`.
  - `server.agent_manifests` and `server.reload_agent_manifests` read the detector's
    manifest registry (bundled or local override, version, warning).
- **Integrations.** `integration.list` covers herdr's 17 targets with
  `not_installed|current|outdated` and a PATH probe. `integration.install|uninstall`
  use the Settings installer and return herdr's messages. `uninstallIntegration` is
  new in `integration/install.ts`: it removes the hook and only our entries from
  `~/.claude/settings.json` / `opencode.json`, leaving everything else as it was.
- **Plugins** (`herdr-api/plugin-api.ts`, herdr's `src/app/api/plugins/`).
  - Plugins are shown in herdr's `InstalledPluginInfo` shape.
  - `plugin.link` requires `min_herdr_version` (`invalid_plugin_min_herdr_version`,
    `plugin_requires_newer_herdr`) and records the linked root, which is never copied
    or deleted.
  - `plugin.unlink` drops the record and keeps the files.
  - `plugin.enable|disable` persist in the registry. A disabled plugin is refused by
    both front doors (`plugin_disabled`) and clears its agent view.
  - `plugin.action.list|invoke` resolve qualified ids and `ambiguous_plugin_action`.
    Invoke returns the running log record and finishes it in the background.
    Commands get herdr's env (`HERDR_PLUGIN_*`, `HERDR_PLUGIN_CONTEXT_JSON` with
    herdr's invocation context, `correlation_id` = the request id). A relative
    program runs from the plugin root.
  - `plugin.log.list` returns the newest 200 entries, limit 50 by default.
  - `plugin.pane.open|focus|close` support split, tab and zoomed placements and
    herdr's placement/size validation. Each open makes a new pane, as in herdr, and
    `focus`/`close` accept only panes a plugin opened.
- **Events.** `worktree_created|opened|removed` are pushed by their handlers.
  `workspace_reordered` replaces the diff's `workspace_moved` for a block move
  (`EventHub.rewriteNext`). `workspace_updated` fires on membership changes. The only
  event still not sent is `pane_output_changed`, which herdr's schema declares but
  herdr never emits.
- **CLI** (18 rows):
  - `worktree list|create|open|remove`: herdr's ids, `focus: false` and
    `force: false` defaults, `--cwd`/`--path` made absolute with `~` expanded, and
    herdr's usage errors.
  - `notification show`.
  - `integration install|uninstall`, which print the messages, and
    `integration status`.
  - `server agent-manifests`, which prints herdr's table or `--json`, and
    `server reload-agent-manifests`.
  - `plugin link|unlink|enable|disable`, `plugin action list`, `plugin log list`,
    `plugin pane focus|close`.

Verified on a scratch daemon (temp HOME and data root, a scratch git repo). Worktrees:
`worktree create --branch topic --focus` (the parent workspace gets its membership and
the new one opens in `~/.herdr/worktrees/repo/topic`), `list`, `open --branch side` on
an existing checkout and then `already_open: true`, `linked_worktree_source` from a
linked workspace, the two usage errors, and `remove` refused as dirty then `--force`
(the parent took focus). A subscription received `workspace_updated`,
`worktree_created`, `worktree_opened` ×2, `workspace_closed`, `worktree_removed` and
`workspace_reordered`. `move_block` reordered the workspaces and returned its three
errors. `session.snapshot` returned all of its fields, and the fixed-error methods
answered with herdr's codes. With a TUI attached in a PTY: `notification show` →
`shown`, then `rate_limited` within 1 s, `no_foreground_client` without a TUI, and
`invalid_params` for an empty title. The status line showed `build failed` /
`line1 line2`, and window title set/clear wrote OSC 2 (`my title`, then empty).
Integrations: `install claude` wrote the hook and merged into a seeded
`settings.json`, `status` showed `claude: current`, and `uninstall` restored the file
to exactly `{"theme":"dark"}`; a second uninstall printed the "no … found" lines.
opencode did the same round trip; `codex` → `integration_install_failed`; `letta` →
usage error. Plugins: `link --disabled`, `plugin_disabled` from both front doors,
`enable`, `action list`, invoke by qualified id (the log went from `running` to
`succeeded` with the env and context in stdout, cwd = plugin root), and `log list`.
`pane.open` split, tab and popup (`ok`) worked, along with the width-only-for-popup
error and the unknown entrypoint. `pane focus|close`, then `plugin_pane_not_found` for
the closed pane and for a non-plugin pane. `unlink` returned `removed: true`, then
`false`, and the files were kept. The min-version errors (missing, 9.0.0) also
answered as expected, and enable/disable state survived a daemon restart.
`server agent-manifests` printed text and `--json`.

Divergences, named:
- Worktree membership lives in the agent book and is not persisted (as the book
  isn't). `worktrees.directory` is not a config key yet, so it is always herdr's
  default. Remove does not stop panes before deleting.
- `notification.show` has no `[ui.toast]` setting (never `disabled`) and no toast
  surface: it goes on the TUI's status line and ignores `position`. Clearing the
  window title writes an empty title rather than restoring `ui.window_title`.
- `command.invoke`: there are no custom commands until phase 16. Popups, the product
  announcement and release notes are phase 17 / not present, so their methods always
  give herdr's "nothing current" error.
- Agent manifests carry no remote fields (no remote feed; phase 18).
- Integrations: claude and opencode only. The other 15 targets answer
  `integration_install_failed` (phase 18). Hooks live under the data root, and
  `integration status` prints `target: state` without herdr's version and path.
- Plugins (v1 is phase 20):
  - `[[events]]`, `[[startup]]`, `[[link_handlers]]`, pane `width`/`height` and
    action `contexts` are not run or kept; ignored keys are reported as `warnings`.
  - `overlay` and `popup` open as a zoomed split, and `popup` answers `ok`.
  - `build` is omitted.
  - No offline `plugin link` (the CLI needs the server).
  - `plugin list`, `plugin action invoke` and `plugin pane open` keep our CLI, which
    answers offline and drives the shim. Their herdr rows are item 5.
- Our `plugin list --json` now reports the stored `enabled` (it was always true).

Score after this slice: methods 100/100, events 25/26, CLI 68/96, config 4/205
(all 197/427, from 145).

## Remaining, in order

2. ~~`pane.{layout,neighbor,…,link.*}`, `layout.*`~~: done (third slice).
3. ~~`agent.*`, `pane.report_*` / `release_agent` / `clear_agent_authority`,
   `workspace.report_metadata`~~: done (fourth slice).
4. ~~`worktree.*`, `workspace.move_block`, `session.snapshot`, `notification.show`,
   `client.window_title.*`, `integration.*`, `plugin.*`, `server.agent_manifests`~~:
   done (fifth slice).
5. The CLI rows for each, `api schema` / `api snapshot`, `status`, `completion`.
6. Short public ids; plugins' `HERDR_PANE_ID` in the public form.
