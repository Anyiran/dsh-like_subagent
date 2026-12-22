# Changelog

All notable changes to `dsh-like_subagent` are documented here. Headings follow
pi's changelog format so package updates surface under "Extension Updates".

## [0.2.0] - 2026-12-22

DSH-parity release: delegation is asynchronous and proactive by default, fork
context is cut at the last completed turn, and control paths are tighter.

### Changed

- `subagent_run` now defaults to asynchronous parent-delivery mode
  (`wait: false`, `notify: "parent"`). It returns when children start and their
  `subagent-settled` notices wake the parent; `wait: true` remains available
  for callers that need results in the same turn. This matches DSH's
  start-and-continue flow instead of a blocking delegation call.
- The default resident-child limit is now 8 (was 4), matching DSH's default
  concurrency. `PI_SUBAGENT_LIMIT` still overrides it.
- Delegation guidance now lives in its own `<delegation>` system-prompt section,
  installed for root and child sessions that can call `subagent_run`. It ports
  DSH's shared guidance: delegate proactively, start independent children
  together, keep working, and end the turn when only results remain. The old
  flat rule wording and `subagent_wait` guidance were shortened to match.

### Added

- A one-shot, hidden `subagent-delegation-nudge` is steered into a run after
  `PI_SUBAGENT_NUDGE_AFTER` tool calls without `subagent_run` (default 4).
  It never fires after delegation, is skipped for an explicit "no subagents"
  request, and can be disabled with `0`.

### Fixed

- `fork` now cuts the inherited transcript after the parent's last completed
  assistant turn, matching DSH's seed through `turn/end`. The current user
  request, the delegation tool call and unfinished tool results are no longer
  copied, so a fork child cannot replay the parent's delegation instruction.
  With no completed parent turn yet, the fork seed is empty.
- `subagent_close` now requires the user, the root, or a creation ancestor.
  Previously any live member could resolve a name and dispose a sibling (or its
  whole branch). Self and sibling close attempts now return `UNAUTHORIZED`.
- Self-directed `subagent_message`, `subagent_interrupt` and
  `subagent_select_model` are rejected. Ancestor authority is now strict, so a
  member cannot act on itself through the ancestor path; root/user authority is
  unchanged.
- `subagent_interrupt` with `scope: "tree"` now walks only the addressed
  target's descendants. It no longer cancels the target's siblings or other
  branches of the root tree.

### Tests

- The deterministic self-check now covers self/sibling control rejection,
  authorized root close, subtree-only tree interrupts, completed-turn-only fork
  seeds, and the proactive-guidance/nudge state machine (20/20 assertions).
- Scenario `02-fork-inherits-context` now first completes a turn in one process
  and forks in a continued turn, proving the child inherits the remembered
  token without replaying the delegation.
- The scenario runner copies only auth/model metadata into a temporary
  `PI_CODING_AGENT_DIR`, so test runs no longer write to the real
  `~/.pi/agent` (matching the TUI test's isolation).
- The cold-resume fixture labels PLUM an explicit test token, avoiding an
  unrelated model refusal triggered by the old "passphrase" wording.
- The TUI test now copies pi's `fd`/`rg` helper binaries into its temporary
  agent dir and waits for startup to finish, so a helper download cannot be
  mistaken for a missing status widget.
- Scenario `09-parent-delivery-notice` now requires a real `subagent-settled`
  custom message and a later parent turn that consumes it; the old raw-string
  assertion could pass from the prompt or schema text alone.
- Scenario `14-proactive-delegation` sends a neutral review prompt that never
  mentions subagents and requires the model to call `subagent_run` (15/15
  scenarios).

## [0.1.1] - 2026-12-13

Documentation-only release: GitHub is the primary install path.

- Install and uninstall now use
  `pi install git:github.com/Anyiran/dsh-like_subagent@v0.1.1`; no npm package is
  published for this repository.
- Release steps tag and push GitHub instead of calling `npm publish`.
- No runtime or tool behavior changed since 0.1.0.

## [0.1.0] - 2026-12-13

Initial public release.

- Subagent tree runtime following the DSH subagent contract: provider registry,
  managed activations, durable parent-owned catalog, and child-before-parent
  teardown.
- Tools: `subagent_run`, `subagent_wait`, `subagent_list`, `subagent_message`,
  `subagent_interrupt`, `subagent_close`, `subagent_select_model`.
- `spawn` (fresh context) and `fork` (parent transcript) providers, plus an
  external-provider seam for out-of-process backends.
- Model-facing names rooted at `lead`, slash-path descendants, and a durable
  catalog that survives restarts (cold resume).
- Same-tree messaging/steering, per-agent and whole-tree interruption, and live
  model re-routing.
- Agent presets from `~/.pi/agent/agents/*.md` and optional project scope.
- TUI status widget under the editor while children are running; `/agents`
  prints the tree, capacity, providers and presets.
- Configuration via `PI_SUBAGENT_LIMIT`, `PI_SUBAGENT_MAX_DEPTH` and
  `PI_SUBAGENT_AGENT_SCOPE`.
- Recorded demos in `demo/`: a tree/steer transcript with its filtered event
  stream, plus a real TUI screenshot of the live widget (`demo/output/widget.png`).
- Chinese documentation: `README.zh-CN.md`.
- `subagent_run` accepts `notify: "silent"` with `wait: false`, so a caller can
  suppress the settled notice and collect results with `subagent_wait` only.
- Documented the supervisor pattern (peer reviewer vs ancestor supervisor) and
  covered the authority boundary with a deterministic self-check: siblings can
  read each other's results but cannot interrupt, close or re-route each other.

### Fixed

- `fork` seeds are trimmed to the parent's last completed turn, so a dangling
  tool call is no longer inherited and replayed by the child.
- `subagent_wait`'s `timeoutMs` deadline keeps the process alive, so a timeout
  rejects instead of the wait ending silently.
