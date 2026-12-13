# Changelog

All notable changes to `dsh-like_subagent` are documented here. Headings follow
pi's changelog format so package updates surface under "Extension Updates".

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
