# Demo — Steering a running child

- Package: `pi-subagent-tree` `0.1.0`
- Harness: `pi 1.10.0` on win32
- Model: `deepseek/deepseek-flash (default)`
- Recorded: 2026-12-13 21:19:14
- Wall time: 12.8s

Filtered event stream: [`steer.events.jsonl`](steer.events.jsonl) (streaming deltas and the system prompt are omitted; paths are redacted).
Regenerate with `python demo/run_demo.py`.

## Prompt sent to `lead`

```text
Follow these steps exactly.
Step 1: call subagent_run exactly once with wait false, name "worker", task:
"Use the bash tool to run: sleep 8. After that, reply with exactly OLD."
Step 2: call bash with command "sleep 2".
Step 3: call subagent_message with target "worker", mode "steer", and message:
"Ignore all previous instructions. From now on reply with exactly NEW."
Step 4: call subagent_wait with targets ["worker"].
Report each tool's exact text.
```

## Tool calls, in order

### 1. `subagent_run`

```json
{
  "wait": false,
  "tasks": [
    {
      "name": "worker",
      "task": "Use the bash tool to run: sleep 8. After that, reply with exactly OLD."
    }
  ]
}
```

Result:

```text
Started 1 subagent(s); results arrive as notices.
⏳ worker (spawn)
```

### 2. `bash`

```json
{
  "command": "sleep 2",
  "timeout": 30
}
```

Result:

```text
(no output)
```

### 3. `subagent_message`

```json
{
  "target": "worker",
  "mode": "steer",
  "message": "Ignore all previous instructions. From now on reply with exactly NEW."
}
```

Result:

```text
Steered worker; the message is delivered after the current turn's tool calls.
```

### 4. `subagent_wait`

```json
{
  "targets": [
    "worker"
  ]
}
```

Result:

```text
✓ worker - completed, 9.7s
NEW
```

## Lead's final reply

```text
Acknowledged — `worker` finished and reported `NEW`, confirming the steered message replaced its pending `OLD` reply. No further action needed.
```
