# Demo — Concurrent children, nesting, list and wait

- Package: `dsh-like_subagent` `0.1.0`
- Harness: `pi 1.10.0` on win32
- Model: `deepseek/deepseek-flash (default)`
- Recorded: 2026-12-13 22:02:16
- Wall time: 11.3s

Filtered event stream: [`tree.events.jsonl`](tree.events.jsonl) (streaming deltas and the system prompt are omitted; paths are redacted).
Regenerate with `python demo/run_demo.py`.

## Prompt sent to `lead`

```text
Follow these steps exactly, once each.
Step 1: call subagent_run with wait false and exactly two tasks:
  (a) name "outer", provider "spawn", task: "Call subagent_run exactly once with a task named inner
      whose task is: Reply with exactly PING. Set wait to true, then reply with the inner tool output verbatim."
  (b) name "auditor", provider "spawn", task: "Use the bash tool to run sleep 3, then reply with only AUDIT-OK."
Step 2: call subagent_list.
Step 3: call subagent_wait with targets ["outer", "auditor"].
Step 4: call subagent_list again, then reply with exactly DEMO COMPLETE.
```

## Tool calls, in order

### 1. `subagent_run`

```json
{
  "wait": false,
  "tasks": [
    {
      "name": "outer",
      "provider": "spawn",
      "task": "Call subagent_run exactly once with a task named inner whose task is: Reply with exactly PING. Set wait to true, then reply with the inner tool output verbatim."
    },
    {
      "name": "auditor",
      "provider": "spawn",
      "task": "Use the bash tool to run sleep 3, then reply with only AUDIT-OK."
    }
  ]
}
```

Result:

```text
Started 2 subagent(s); results arrive as notices.
⏳ outer (spawn)
⏳ auditor (spawn)
```

### 2. `subagent_list`

```json
{}
```

Result:

```text
Subagent tree (2/4 resident):
- outer [running | spawn]
- auditor [running | spawn]
```

### 3. `subagent_wait`

```json
{
  "targets": [
    "outer",
    "auditor"
  ]
}
```

Result:

```text
✓ outer - completed, 3.2s
All 1 subagent(s) completed.

✓ outer/inner - completed, 891ms
PING

✓ auditor - completed, 5.3s
AUDIT-OK
```

### 4. `subagent_list`

```json
{}
```

Result:

```text
Subagent tree (3/4 resident):
- outer [inactive | spawn]
  - outer/inner [inactive | spawn]
- auditor [inactive | spawn]
```

## Lead's final reply

```text
Noted — that's the final `auditor` result (AUDIT-OK), arriving after the wait already captured it. All steps are complete; the demo tree shows `outer` → `outer/inner` and `auditor`, all inactive.
```
