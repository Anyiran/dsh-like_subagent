# Subagent subsystem for pi

[简体中文](README.zh-CN.md)

A subagent plugin built on the principles of the DSH
[subagent subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/subagent.zh.md):
a provider registry, managed **activations**, a durable parent-owned **catalog**,
model-facing **names** rooted at `lead`, same-tree messaging, interruption,
model re-routing, and child-before-parent teardown.

GitHub is the primary install source; tags pin an exact revision.

```bash
# Install for every session
pi install git:github.com/Anyiran/dsh-like_subagent@v0.2.0

# Load for one invocation only (do not combine with the installed package)
pi -e git:github.com/Anyiran/dsh-like_subagent@v0.2.0
```

The package manifest is the `pi.extensions` entry in `package.json`, which points
at `./index.ts`. `pi install` records the declaration in
`~/.pi/agent/settings.json` under `packages`. No npm release is published; use
the git source or a local checkout.

Uninstall / rollback:

```bash
pi remove git:github.com/Anyiran/dsh-like_subagent@v0.2.0
# or restore the pre-install settings backup
cp ~/.pi/agent/settings.json.bak-pre-subagent ~/.pi/agent/settings.json
```

### Develop against the local checkout

```bash
pi install /absolute/path/to/dsh-like_subagent   # settings points at this directory
pi -e /absolute/path/to/dsh-like_subagent        # one invocation, no settings change
```

Local packages are loaded in place without copying, so edits apply on the next
start or `/reload`. Avoid declaring both the local path and the npm source: pi
treats them as different identities and would load the tree twice.

> Pi packages run arbitrary extension code. Review the source before installing
> one you did not write.

## Demo

Real recordings, not mockups: the scripts in [`demo/`](demo/) drive `pi` with
this package loaded and write the artifacts to
[`demo/output/`](demo/output/).

![Live subagent widget](demo/output/widget.png)

The widget under the editor while a child runs — captured from the real TUI
inside a Windows ConPTY and rendered by `demo/render_shot.py`.

Concurrent children with nesting, `subagent_list` and `subagent_wait`
([full transcript](demo/output/tree.md)):

```text
Subagent tree (3/4 resident):
- outer [inactive | spawn]
  - outer/inner [inactive | spawn | ping]
- auditor [inactive | spawn]

✓ outer - completed, 2.0s
PING

✓ auditor - completed, 4.2s
AUDIT-OK
```

Steering a running child with `subagent_message`
([full transcript](demo/output/steer.md)): the worker is told to drop its `OLD`
reply and finishes with `NEW`.

Each recording ships a transcript and a filtered event stream
(`*.events.jsonl`; streaming deltas and the system prompt are removed, paths are
redacted). Record your own:

```bash
python demo/run_demo.py         # tree + steer
python demo/run_demo.py --tui   # widget screenshot (needs pip install pywinpty pyte pillow)
```

Every in-process child loads this same extension bound to its own identity, so
nested delegation shares one runtime and one tree.

## Tools

| Tool | Purpose |
|---|---|
| `subagent_run` | Delegate 1-8 tasks. `provider: spawn` (fresh context) or `fork` (the parent's completed turns, not the current unfinished turn). By default it returns immediately and reports each child with a `subagent-settled` notice; pass `wait: true` to block in this turn. `notify: "silent"` is only for calls you will collect with `subagent_wait`. |
| `subagent_wait` | Join running members (or named targets) and read their results. |
| `subagent_list` | Inspect the tree: name/path, depth, status, provider, model. |
| `subagent_message` | Steer a running child, start a turn for an idle one, or cold-resume a closed one. |
| `subagent_interrupt` | Cancel a member's current execution. `scope: agent` (default) interrupts only it; `tree` also interrupts its descendants, never siblings. The activation and its inbox survive. |
| `subagent_close` | Release an authorized member and its descendants, freeing capacity. The durable session stays cold-resumable. |
| `subagent_select_model` | Re-route a live child to another model / reasoning effort. |

`/agents` prints the tree, capacity, providers and discovered agent presets.

### Proactive delegation

This port aims for the DSH working style, not a rarely used optional tool. Every
session that can call `subagent_run` gets a dedicated `<delegation>` system-prompt
section. It tells the model to delegate non-trivial work without being asked to,
start independent children in one assistant message, keep useful work going while
they run, and end its turn rather than calling `subagent_wait` or polling when
only their results remain. The asynchronous default (`wait: false`,
`notify: "parent"`) supports that loop: a `subagent-settled` custom message
wakes the parent for a new turn.

If the model still explores inline without delegating, the runtime steers one
hidden `subagent-delegation-nudge` reminder into the current run after
`PI_SUBAGENT_NUDGE_AFTER` tool calls with no `subagent_run` (default 4; set 0
to disable). A prompt that explicitly asks not to use subagents opts out, and the
model may ignore the reminder for a task that is already complete.

### Live status widget (TUI)

While at least one child is running, a widget below the editor lists the active
members; it disappears as soon as the last one settles (idle residents do not
keep it alive):

```
▌ subagents · 2 running · 1 idle
  ● outer/inner · spawn · 0:12 · bash rg "retry" src/
  ● agent-2 · spawn · 0:03 · ✍ checking the retry path…
```

Each row shows the member's path, provider, elapsed time and current activity —
the last tool call (with its most useful argument) or a tail of streamed text.
Rows are capped at six, with `… +N more running · /agents shows the full tree`.
Elapsed time and activity refresh twice a second.

Widgets are component factories, so this is TUI-only; RPC mode accepts string
widgets only and should use `/agents` (documented gap).

## Supervisor pattern

A subagent can review its siblings but cannot control them, so pick the shape
that matches the job.

**Peer review (read-only).** Start the workers and a reviewer together. The
reviewer joins their results, verifies them against the source, and reports a
verdict; the lead decides what to do next.

```text
lead -> worker-a, worker-b, reviewer
reviewer: subagent_list -> subagent_wait(["worker-a","worker-b"]) -> verify
reviewer: "SUPERVISOR VERDICT: PASS|FAIL"
```

A member may read and message any other member of its tree (except itself and
`lead`), but `subagent_interrupt`, `subagent_close` and
`subagent_select_model` are limited to the user, the root, and the target's
creation ancestors. A sibling reviewer therefore reports; it never enforces.
A `scope: tree` interrupt stays inside the addressed target's branch.

**Ancestor supervisor (closes the loop).** Start a single supervisor and let it
spawn the workers itself. As their creation ancestor it can wait, interrupt,
retry and close them, and the lead only deals with the supervisor.

Caveats:

- A `spawn` reviewer sees sibling outputs, not the tasks that produced them.
  Put the acceptance criteria in its task, or let the supervisor write the tasks.
- A reviewer occupies a resident slot (`PI_SUBAGENT_LIMIT`, default 8).
- `subagent_wait` blocks per target; pass `timeoutMs` so a reviewer cannot hang.

## Contract mapping

| DSH concept | Implementation |
|---|---|
| `SubagentProvider` | `src/providers.ts`: `spawn` and `fork`. `fork` cuts the parent transcript after its last completed assistant turn, as DSH's seed through `turn/end`. `prepareContinuable()` selects local execution; an external provider implements `start()` instead. |
| Shared delegation guidance | `src/guidance.ts` renders a dedicated `<delegation>` section for root and child sessions, and steers one hidden nudge when inline exploration continues without `subagent_run`. |
| `SubagentCapabilities` | Validated in `SubagentRuntime.validateRequest` before any child is prepared (`agentOptions`, `agentPreset`, `depthLimit`; `outputSchema` is declared unsupported). |
| `SubagentActivation` | `startActivation()` reserves identity, capacity and name, publishes the child, records the catalog entry, and returns `{ childId, name, result, dispose() }`. |
| `SubagentResult` | `{ output, diagnostic?, stopReason, durationMs }`. `stopReason` maps pi's turn-end vocabulary to `completed / aborted / error / max-tokens / refusal`. |
| Durable catalog | A `subagent-catalog` custom entry is appended to the **parent's** session; child transcripts live in `~/.pi/agent/subagent-sessions/<rootSessionId>/`. Both survive restarts. |
| Names | Root is `lead`; descendants are slash paths (`outer/inner`), defaulting to the first free `agent-N`. `resolveName` never grants authority. |
| `sendMessage` | `src/runtime.ts`: steer while streaming, a new turn when idle, cold resume when the member is only cataloged. External executions reject input. |
| `interrupt` / `drainDescendants` | `interruptOne` waits briefly for prompt preflight, then aborts. `disposeMember` tears descendants down child-first. |
| `listDescendants` | Stable pre-order over live members plus persisted catalogs; unreadable catalogs hide only their branch. |
| Parent delivery | `delivery: "parent"` sends a `subagent-settled` custom message to the parent with `triggerTurn`, exactly as a runtime notice rather than child-authored text. |

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PI_SUBAGENT_LIMIT` | `8` | Maximum resident children per tree (running + idle). |
| `PI_SUBAGENT_MAX_DEPTH` | unset | Default absolute delegation-depth cap. |
| `PI_SUBAGENT_AGENT_SCOPE` | `user` | Preset discovery: `user`, `project`, or `both`. |
| `PI_SUBAGENT_NUDGE_AFTER` | `4` | Tool calls without `subagent_run` before one proactive reminder; `0` disables. |

Project presets (`.pi/agents/*.md`) are repo-controlled prompts. Only enable
`project`/`both` in repositories you trust.

## Agent presets

Markdown with YAML frontmatter, discovered in `~/.pi/agent/agents/*.md` and,
with project scope, the nearest `.pi/agents/`:

```markdown
---
name: scout
description: Fast codebase reconnaissance
tools: read, grep, find, ls, bash
model: deepseek/deepseek-flash
---

You are a recon specialist. Return compressed, file-and-line accurate findings.
```

Presets require `spawn` (a `fork` child inherits the parent's composition).
The preset's system prompt, tool allowlist and model are applied at creation;
children always keep the subagent tools so delegation can nest.

## Design notes

- **Identity is the session id.** The child's `SessionManager` is created with the
  reserved id, so catalog entries, session files and names all agree.
- **Cancellation is canonical.** The tool's abort signal cancels the child, and
  `subagent_interrupt` cancels an accepted run without discarding the activation.
- **Teardown is child-first.** `disposeMember` recursively disposes descendants,
  then aborts and releases the session; `session_shutdown` drains the whole tree.
- **External backends fit the same seam.** Implement `SubagentProvider.start()`
  returning `{ id, result, dispose() }`; such members are leaves that reject
  further input and appear with `mode: external`.

## Known gaps

- `outputSchema` / structured results are declared unsupported (capability flag).
- `subagent_wait` has no default deadline. Pass `timeoutMs` when a tree could
  stall, for example on a backend that never settles.
- No remote/RPC faces (`prompt`, `interruptByUser`, `selectModelByUser`) and no
  browser projection; `list_agents` reads the runtime and parent catalogs only.
- Interrupting a child that is still in prompt preflight waits up to two seconds
  for the run to become observable.

## Tests

```bash
python tests/run_tests.py           # 15 scenarios, live model
python tests/run_tests.py 00 04 05  # subset
```

- `tests/core/selfcheck.ts` — deterministic core checks (no model calls):
  provider descriptors, completed-turn fork seed cutting, capability rejection, name
  rules/resolution, catalog persistence, external input rejection, tree and
  control authority (self/siblings rejected; a tree interrupt cannot cross into
  a sibling branch), disposal, provider removal.
- `tests/run_tests.py` — scripted `pi` runs asserting on tool results and the
  event stream: spawn, fork, nesting, capacity + close, steering, interrupt +
  resume, depth limit, name validation, parent delivery, cold resume,
  model re-routing, `lead` protection, presets.

```bash
pip install pywinpty pyte
python tests/tui/test_tui.py        # real TUI in a ConPTY, verifies the widget
```

Both suites run with an isolated `PI_CODING_AGENT_DIR`; the scenario runner
copies only auth/model metadata into a temporary agent home. The TUI test also
asserts the real `~/.pi/agent` is byte-identical afterwards. It snapshots the
pyte screen buffer (text + colors) so `python demo/run_demo.py --tui` can
render `demo/output/widget.png`.

See [tests/README.md](tests/README.md) for the scenario matrix. Latest runs:
**15/15 scenarios passed**, core self-check **20/20** assertions, and the
real-terminal widget test **PASS**.

## Development

```bash
npm install          # typescript + the pi host packages, for type checking only
npm run typecheck
```

The host packages (`@earendil-works/pi-*`, `typebox`) are declared in
`peerDependencies` with `"*"`, because pi supplies its own copies at runtime
and the extension must share them. They are also pinned in `devDependencies` so
the checkout type-checks without a global install; bump those pins when you
adopt a newer pi release. `tsconfig.json` relies on normal `node_modules`
resolution and contains no machine-specific paths.

### Release

```bash
npm run typecheck
python tests/run_tests.py    # 15 scenarios, live model
npm pack --dry-run           # confirm the tarball contains only runtime files
git tag -a vX.Y.Z -m "dsh-like_subagent X.Y.Z" && git push origin vX.Y.Z
```

A GitHub release is the install unit. Publishing to npm is optional and not
configured for this repository; if you add it later, run `npm publish` after the
typecheck and mention `--provenance` when publishing from CI.

`files` in `package.json` keeps tests, `tsconfig.json` and local artifacts out
of the tarball; `demo/` (scripts, transcripts and the widget screenshot) is
included, so the published package carries its own demo. Bump `version` and add
a `## [x.y.z]` entry to [CHANGELOG.md](CHANGELOG.md) in the same commit, then tag
`vX.Y.Z`.
