# Test suite

Two layers, both runnable with one command:

```bash
python tests/run_tests.py            # all scenarios
python tests/run_tests.py 00 04 05   # only matching names
```

Artifacts: `tests/results/<scenario>.phaseN.jsonl` (raw `pi --mode json`
streams) and `tests/work/<scenario>/` (throwaway working directories).

## Layer 3 — real terminal test (`tests/tui/test_tui.py`)

Runs the **actual TUI** inside a Windows ConPTY so `ctx.mode === "tui"` is
exercised, drives one six-second delegation, and reads the rendered screen:

```bash
pip install pywinpty pyte
python tests/tui/test_tui.py              # explicit -e load
python tests/tui/test_tui.py --installed  # discover the installed package
python tests/tui/test_tui.py --probe      # dump the startup screen only
```

It asserts: the widget appears with the running child (`▌ subagents · 1
running`, name, provider, elapsed), activity and elapsed advance
(`bash sleep 6`, `0:00` → `0:02`), and the widget is gone once the child
settles. Screens are saved to `tests/results/tui/`; the tick snapshot is also
written as `03c-widget-tick.json` (pyte buffer with colors) so
`python demo/run_demo.py --tui` can render `demo/output/widget.png`.

Isolation guarantees (protect the installed pi):

- `PI_CODING_AGENT_DIR` points at a throwaway copy; only `auth.json`,
  `models-store.json`, pi's `bin` helper directory, and (when `--installed`)
  the real settings are copied; otherwise settings are minimal.
- `--no-session --no-extensions`, plugin loaded explicitly with `-e`.
- The real `~/.pi/agent` is fingerprinted before/after (settings, auth, model
  store, run history, sessions/subagent-sessions/extensions listings) and the
  test fails if anything changed.
- The temp directory is removed in a `finally` block.

## Layer 1 — deterministic core checks (`tests/core/selfcheck.ts`)

Loaded next to the plugin with `pi -e . -e tests/core/selfcheck.ts -p ""`.
No model call, so it is fast and stable. It asserts the runtime contract that
prompts cannot pin down:

| Check | Contract |
|---|---|
| tools registered | all seven `subagent_*` tools exist in the session |
| provider descriptors | `spawn` does not inherit context; `fork` does and refuses presets |
| delegation guidance | dedicated section installed; one hidden nudge at the threshold; no repeat, no opt-out violation, no nudge after delegation |
| bare provider | registration fails with `UNSUPPORTED_CAPABILITY` |
| external activation | identity, default `agent-N` name, result, `mode: external`, catalog entry persisted in the parent session |
| capacity | root and settled external members are not counted |
| name resolution | full name → id, session id → id, unknown single token passes through, missing slash path → `AGENT_NAME_NOT_FOUND` |
| name rules | `lead`, malformed names, duplicates → `INVALID_NAME` / `NAME_TAKEN` |
| capabilities | unsupported `agentOptions` / `depthLimit` rejected before startup |
| external input | `sendMessage` → `NOT_RESUMABLE` |
| tree authority | messaging `lead` or self → `UNAUTHORIZED`; interrupt of an absent target is a no-op |
| control authority | self/sibling interrupt, close, select-model and self-message are rejected; root close still works |
| subtree interrupt | `scope: tree` disposes the target and its descendants, never a sibling branch |
| descendants | cataloged members listed with their path and mode |
| disposal | member leaves the live tree but stays discoverable |
| status widget | mounts `belowEditor` when a member starts, snapshots the running row, clears when it settles |
| status rendering | running/idle counts, `+N more` overflow, `m:ss` elapsed, empty snapshot renders nothing |
| provider removal | registry clean; new starts fail with `UNKNOWN_PROVIDER` |

## Layer 2 — scenario suite (`tests/run_tests.py`)

Each scenario is a real `pi` run with a scripted prompt; assertions read the
`tool_execution_end` results and the raw event stream.

Each suite run uses a temporary `PI_CODING_AGENT_DIR`: only
`auth.json` and `models-store.json` are copied from the source agent dir, and a
minimal test settings file is written. The user's real `~/.pi/agent` is never
written by this suite (the TUI suite additionally fingerprints it).

| Scenario | Asserts |
|---|---|
| `01-basic-spawn` | child runs, returns output and `completed` |
| `02-fork-inherits-context` | after a completed turn, a `fork` child in the next turn quotes the remembered token; the unfinished delegation turn is not replayed |
| `03-nested-tree-and-paths` | grandchild delegation; `subagent_list` shows `outer/inner` |
| `04-capacity-and-close` | `PI_SUBAGENT_LIMIT=2` → third task `AT_CAPACITY`; `subagent_close` frees the slot |
| `05-steer-running-child` | `steer` reaches a running child and changes its answer (`OLD` → `NEW`) |
| `06-interrupt-then-resume` | interrupt ends the sleep run, list shows `inactive`, message resumes with `RESUMED` |
| `07-depth-limit` | `PI_SUBAGENT_MAX_DEPTH=0` → `MAX_DEPTH_EXCEEDED` |
| `08-name-validation` | malformed name → `INVALID_NAME`; duplicate → `NAME_TAKEN` |
| `09-parent-delivery-notice` | explicit `wait:false, notify:"parent"` → a real `subagent-settled` custom message is consumed by a later parent turn |
| `10-cold-resume` | phase 1 spawns `keeper`; a new process resumes it and recalls `PLUM` |
| `11-select-model` | `subagent_select_model` re-routes a live child to `deepseek-v4-pro` |
| `12-tree-authority` | a nested child messaging `lead` gets `UNAUTHORIZED` |
| `13-agent-preset` | preset system prompt applies (`PRESET-OK`) |
| `14-proactive-delegation` | a neutral review prompt never mentions subagents; after the nudge the model must call `subagent_run` |

Scenarios rely on model instruction-following, so they are integration tests,
not unit tests. Each non-persistent scenario gets one logged retry
(`phase N: retry 1/1 (...)`) instead of a silent pass. `05`/`06` intentionally
include a `sleep 2` step so the child is observably running before steering or
interruption. All runs pass `--no-extensions` so they are independent of the
packages installed in the user's settings.
