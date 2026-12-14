# Phase 19 — session restore: agents resume, pane history

**Read `PHASE-14.md` (decisions) and `HERDR-PARITY.md` (the measure) first.**

Phase 15's owner table left this phase three config rows and the behaviour behind them:
`session.resume_agents_on_restore`, `session.startup_per_agent_delay_ms` and
`experimental.pane_history`, all parsed and doing nothing. Phase 18 already saves what
they need (a pane's agent session and resume command, a workspace's worktree
membership, in the session file's `herdrAgents` section); this phase uses it.

## Score

`node scripts/herdr-parity.mjs`: **396/427 → 399/427**. Config keys 175/205 →
**178/205**; the three rows this phase owns are done.

## What was built

| Slice | What | Commit |
|---|---|---|
| 1 | Agents resume in their restored panes | `57c7a70` |
| 2 | Pane screen history (`experimental.pane_history`) | `89e946f` |

### 1. Agents resume (`herdr-api/agent-resume.ts`)

- **herdr's plan table** (`src/agent_resume.rs` `plan`): `claude --resume <id>`,
  `codex resume <id>`, `copilot --resume=<id>`, `pi --session <path>`,
  `omp --resume=<id>`, `letta --conversation default --agent <id>`, and the rest — one
  resume command per agent, from the session its own integration reported.
  `is_official_agent_source` decides who may name a session; ours for claude and
  opencode (`leap-chorus:<agent>`) count too. A resume command the agent reported
  (`resume_argv`) wins over the session's plan, and is still validated
  (`validate_resume_argv`) before it is typed.
- **At daemon start**, each restored pane whose saved session or resume command yields
  a plan gets that command typed into its new shell — `<command>` then Enter, exactly as
  `agent.start` types one. One session resumes in one pane: a later pane that saved the
  same session is a duplicate and gets nothing (herdr's dedupe key), and its saved
  session is dropped so the file does not keep offering it.
- **`session.startup_per_agent_delay_ms`** (default 100) spaces the resumes; the first
  starts at once, 0 means no spacing. A pane whose saved directory is gone is skipped.
- **`session.resume_agents_on_restore`** (default true, as herdr's) turns it all off.
- A saved agent **name** comes back with the managed launch that resumes its agent —
  herdr restores a name only in that case.

### 2. Pane history

`session-history.json`, beside the session file and private like it
(`daemon/src/runtime.ts`, `snapshot.ts` `bufferAnsiLines`):

- Each pane's screen as ANSI text: scrollback first, then the screen, colours and
  attributes as SGR, rows xterm wrapped joined to the row before, so the text re-wraps
  at whatever width it is replayed into.
- A restored pane is seeded with it **before** its new shell prints anything; a pane
  whose agent is about to resume its own conversation gets none (herdr's rule: the
  resume owns the conversation history).
- `experimental.pane_history` is off by default, as herdr's. Turned off, the file is
  not written and a saved one is removed. Written at most every 5 s (capturing every
  pane's scrollback is not free) and always at shutdown.

## Verification

- `pnpm build` clean; `npx vitest run`: **99 files, 1,733 tests**, on both slices.
- **Restart checks**: `node packages/client/scripts/verify-phase19.mjs` restarts a
  real, built daemon on the same data root. **4 checks, all pass.**

| Check | What it shows |
|---|---|
| `19-1-agents-resume-on-restart` | the claude pane runs the resume command its hook reported (`--resume sess-A --model opus 5`), the codex pane runs herdr's plan for its session (`codex resume thread-B`) 1.51 s later for a 1500 ms delay, `reviewer` is back on its pane, a plain shell is left alone |
| `19-1-resume-off-and-dedupe` | `resume_agents_on_restore = false` types nothing and keeps the saved sessions; a session two panes both reported is resumed in the first pane only |
| `19-2-pane-history-restored` | a shell pane's earlier screen comes back above its new prompt (all 80 lines; the red line is saved as a red SGR escape), in a mode-600 file; the agent pane gets no replayed history |
| `19-2-pane-history-off` | turning the key off stops the replay and removes the file; by default none is written |

The first run of the driver had a false FAIL: the "before" snapshot of the launch log
was taken before the second fake agent had logged its first start, so the restart's
comparison counted it. Fixed by waiting for both launches before the restart; the
product was right all along.

## Divergences (named)

| Divergence | Why |
|---|---|
| Resumes are typed at daemon start, at the pane's headless size. | herdr waits for the client's geometry before starting a resume; our daemon has no client at that moment. A program that reads the terminal size once at startup can render for the wrong size until the first client attaches. |
| Pane history is written at most every 5 s, and always at shutdown. | herdr writes it with every session save; capturing every pane's scrollback on each model change is not free here. A hard crash can lose the last few seconds. |
| Replayed history was checked as text on a restore; the colours were asserted in the saved file, not read back through `pane read`. | The wire snapshot carries styles, the read CLI does not; the seed goes through the same `writeText` path styles arrive by. |
| A restored pane with a saved plain name (not a managed launch) restores no name. | herdr's rule. |
| `leap-chorus:claude` and `leap-chorus:opencode` count as official sources for naming a session to resume. | They are this project's own hooks; herdr has no equivalent. |
| `session-history.json` starts at version 1 with no migration. | No earlier file exists. |

## Phase 19 complete

The three rows are done and the behaviour behind them is real: a restart brings the
agents back into their conversations, spaced, one per session, and a shell pane's
screen history when asked for.

Still parsed only, and who owns each: `update.version_check` (phase 21); the rows with
no owner listed in `PHASE-16.md`. Phase 20 (plugins v1) owns divergences, not rows.
