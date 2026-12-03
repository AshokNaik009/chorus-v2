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

## Remaining, in order

2. `pane.{layout,neighbor,edges,focus_direction,resize,swap,move,process_info,clear,
   edit_scrollback,selection.read,copy_motion,copy_search,link.*}`, `layout.*`.
3. `agent.*` (list, get, read, explain, send_keys, prompt, rename, focus, start, view),
   `pane.report_*` / `release_agent` / `clear_agent_authority`, `workspace.report_metadata`.
4. `worktree.*`, `workspace.move_block`, `session.snapshot`, `notification.show`,
   `client.window_title.*`, `integration.*`, `plugin.*`, `server.agent_manifests`.
5. The CLI rows for each, `api schema` / `api snapshot`, `status`, `completion`.
6. Short public ids; plugins' `HERDR_PANE_ID` in the public form.
