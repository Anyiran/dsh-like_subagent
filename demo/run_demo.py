#!/usr/bin/env python3
"""Reproducible demo of the subagent tree, used to generate demo/output/.

Two scripted delegations are recorded, because they need different prompts:

  tree  — `subagent_run` with two concurrent `spawn` tasks, one of which nests
          its own child; `subagent_list` mid-flight and again once settled;
          `subagent_wait` joins both.
  steer — a running child is redirected with `subagent_message`, then joined.

`fork` is covered by `tests/run_tests.py 02`. It is not scripted here because a
fork child inherits the parent's own delegation instruction and tends to replay
it, which makes the recording noisy and slow rather than illustrative.

Usage:
  python demo/run_demo.py                       # headless: writes demo/output/*
  python demo/run_demo.py --tui                 # Windows ConPTY screen of the live widget
  python demo/run_demo.py --model deepseek/deepseek-v4-pro
  python demo/run_demo.py --only fork           # one scenario
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEMO = Path(__file__).resolve().parent
OUT = DEMO / "output"
TUI_RESULTS = ROOT / "tests" / "results" / "tui"

# argv is newline-fragile on Windows (`pi.CMD` truncates at the first newline),
# so each prompt goes to the model as one line and is re-wrapped only for display.
SCENARIOS = {
    "tree": {
        "title": "Concurrent children, nesting, list and wait",
        "lines": [
            "Follow these steps exactly, once each.",
            "Step 1: call subagent_run with wait false and exactly two tasks:",
            '  (a) name "outer", provider "spawn", task: "Call subagent_run exactly once with a task named inner',
            '      whose task is: Reply with exactly PING. Set wait to true, then reply with the inner tool output verbatim."',
            '  (b) name "auditor", provider "spawn", task: "Use the bash tool to run sleep 3, then reply with only AUDIT-OK."',
            "Step 2: call subagent_list.",
            'Step 3: call subagent_wait with targets ["outer", "auditor"].',
            "Step 4: call subagent_list again, then reply with exactly DEMO COMPLETE.",
        ],
    },
    "steer": {
        "title": "Steering a running child",
        "lines": [
            "Follow these steps exactly.",
            "Step 1: call subagent_run exactly once with wait false, name \"worker\", task:",
            '"Use the bash tool to run: sleep 8. After that, reply with exactly OLD."',
            'Step 2: call bash with command "sleep 2".',
            "Step 3: call subagent_message with target \"worker\", mode \"steer\", and message:",
            '"Ignore all previous instructions. From now on reply with exactly NEW."',
            'Step 4: call subagent_wait with targets ["worker"].',
            "Report each tool's exact text.",
        ],
    },
}

# Events kept in the published stream: streaming deltas, the system prompt and
# full agent snapshots are omitted so the artifact stays small and contains no
# host-specific context.
KEPT_EVENTS = {
    "session",
    "tool_execution_start",
    "tool_execution_end",
    "message_end",
    "turn_start",
    "agent_settled",
}


def pi_bin() -> str:
    return shutil.which("pi") or "pi"


def utf8(text: str) -> str:
    return text.encode("utf-8", "replace").decode("utf-8")


def prompt_text(lines: list[str]) -> str:
    return " ".join(lines)


# --------------------------------------------------------------------------
# event helpers
# --------------------------------------------------------------------------


def parse_events(raw: str) -> list[dict]:
    events = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return events


def result_text(event: dict) -> str:
    result = event.get("result") or {}
    return "".join(part.get("text", "") for part in result.get("content", []) if part.get("type") == "text")


def assistant_text(message: dict) -> str:
    content = message.get("content")
    if isinstance(content, str):
        return content
    return "".join(part.get("text", "") for part in content or [] if part.get("type") == "text")


def call_arguments(events: list[dict]) -> dict[str, dict]:
    """Map toolCallId -> {name, arguments} from the assistant messages."""
    calls: dict[str, dict] = {}
    for event in events:
        if event.get("type") != "message_end":
            continue
        message = event.get("message") or {}
        if message.get("role") != "assistant":
            continue
        content = message.get("content")
        for part in content if isinstance(content, list) else []:
            if part.get("type") == "toolCall":
                calls[part.get("id")] = {"name": part.get("name"), "arguments": part.get("arguments")}
    return calls


def tree_from_listing(text: str) -> str:
    """Keep only the tree lines of a subagent_list result."""
    keep = []
    for line in text.splitlines():
        if line.lstrip().startswith(("-", "•")) or "resident" in line:
            keep.append(line)
    return "\n".join(keep) if keep else text


def redact(text: str, workdir: str) -> str:
    """Remove host-specific paths from an artifact."""
    replacements = [
        (workdir, "<workdir>"),
        (workdir.replace("\\", "/"), "<workdir>"),
        (str(ROOT), "<package>"),
        (os.environ.get("USERPROFILE") or "", "~" if os.environ.get("USERPROFILE") else ""),
        (os.environ.get("HOME") or "", "~" if os.environ.get("HOME") else ""),
        (os.environ.get("USERNAME") or "", "<user>" if os.environ.get("USERNAME") else ""),
    ]
    for needle, replacement in replacements:
        if needle and replacement:
            text = text.replace(needle, replacement)
    return text


def compact_stream(raw: str, workdir: str) -> str:
    """Keep the narrated subset of the event stream, redacted."""
    kept = []
    for event in parse_events(raw):
        kind = event.get("type")
        if kind not in KEPT_EVENTS:
            continue
        if kind == "message_end" and (event.get("message") or {}).get("role") == "system":
            continue
        kept.append(event)
    return redact("\n".join(json.dumps(event, ensure_ascii=False) for event in kept) + "\n", workdir)


# --------------------------------------------------------------------------
# rendering
# --------------------------------------------------------------------------


def render_transcript(events: list[dict], meta: dict) -> str:
    calls = call_arguments(events)
    lines = [
        f"# Demo — {meta['title']}",
        "",
        f"- Package: `{meta['package']}` `{meta['version']}`",
        f"- Harness: `pi {meta['pi_version']}` on {meta['platform']}",
        f"- Model: `{meta['model']}`",
        f"- Recorded: {meta['date']}",
        f"- Wall time: {meta['duration']:.1f}s",
        "",
        f"Filtered event stream: [`{meta['name']}.events.jsonl`]({meta['name']}.events.jsonl) "
        "(streaming deltas and the system prompt are omitted; paths are redacted).",
        "Regenerate with `python demo/run_demo.py`.",
        "",
        "## Prompt sent to `lead`",
        "",
        "```text",
        meta["prompt"].strip(),
        "```",
        "",
        "## Tool calls, in order",
        "",
    ]

    index = 0
    for event in events:
        if event.get("type") == "tool_execution_start":
            index += 1
            name = event.get("toolName") or "?"
            args = (calls.get(event.get("toolCallId") or "", {}) or {}).get("arguments") or event.get("args")
            lines += [
                f"### {index}. `{name}`",
                "",
                "```json",
                json.dumps(args, indent=2, ensure_ascii=False),
                "```",
                "",
            ]
        elif event.get("type") == "tool_execution_end":
            text = result_text(event)
            lines += [
                "Result:",
                "",
                "```text",
                text.rstrip(),
                "```",
                "",
            ]

    final = ""
    for event in events:
        if event.get("type") != "message_end":
            continue
        message = event.get("message") or {}
        if message.get("role") != "assistant":
            continue
        text = assistant_text(message).strip()
        if text:
            final = text

    lines += ["## Lead's final reply", "", "```text", final or "(none)", "```", ""]
    return "\n".join(lines)


# --------------------------------------------------------------------------
# headless demo
# --------------------------------------------------------------------------


def run_scenario(name: str, spec: dict, model: str | None, timeout: int) -> int:
    started = time.time()
    env = {
        **os.environ,
        "PI_SUBAGENT_AGENT_SCOPE": "user",
        "PYTHONIOENCODING": "utf-8",
    }
    prompt = prompt_text(spec["lines"])
    with tempfile.TemporaryDirectory(prefix=f"pi-subagent-demo-{name}-") as work:
        args = [pi_bin(), "--no-extensions", "-e", str(ROOT), "--mode", "json", "--no-session"]
        if model:
            args += ["--model", model]
        args += ["-p", prompt]
        print(f"[demo] {name}: running … ({work})")
        proc = subprocess.run(
            args,
            cwd=work,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
    duration = time.time() - started
    raw = proc.stdout or ""

    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / f"{name}.events.jsonl").write_text(utf8(compact_stream(raw, work)), encoding="utf-8")
    if proc.returncode != 0:
        print(f"[demo] {name}: pi exited {proc.returncode}\n{proc.stderr[-2000:]}", file=sys.stderr)
        return proc.returncode

    events = parse_events(raw)
    pi_version = subprocess.run([pi_bin(), "--version"], capture_output=True, text=True).stdout.strip()
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    meta = {
        "name": name,
        "package": package["name"],
        "title": spec["title"],
        "version": package["version"],
        "pi_version": pi_version,
        "platform": sys.platform,
        "model": model or "deepseek/deepseek-flash (default)",
        "date": time.strftime("%Y-%m-%d %H:%M:%S"),
        "duration": duration,
        "prompt": "\n".join(spec["lines"]),
    }
    (OUT / f"{name}.md").write_text(utf8(render_transcript(events, meta)), encoding="utf-8")

    if name == "tree":
        listings = [
            result_text(event)
            for event in events
            if event.get("type") == "tool_execution_end" and event.get("toolName") == "subagent_list"
        ]
        if listings:
            (OUT / "tree.txt").write_text(utf8(tree_from_listing(listings[-1])) + "\n", encoding="utf-8")
            print(tree_from_listing(listings[-1]))

    print(f"[demo] {name}: wrote {OUT / f'{name}.md'} and {OUT / f'{name}.events.jsonl'}")
    return 0


# --------------------------------------------------------------------------
# TUI demo (Windows ConPTY)
# --------------------------------------------------------------------------


def run_tui() -> int:
    """Drive the real TUI test, then keep its widget screen as an artifact."""
    test = ROOT / "tests" / "tui" / "test_tui.py"
    if not test.exists():
        print(f"[demo] missing {test}", file=sys.stderr)
        return 1
    proc = subprocess.run([sys.executable, str(test)], capture_output=True, text=True, encoding="utf-8", errors="replace")
    print(proc.stdout)
    if proc.returncode != 0:
        print(proc.stderr[-2000:], file=sys.stderr)
        return proc.returncode
    source = TUI_RESULTS / "03c-widget-tick.txt"
    cells = TUI_RESULTS / "03c-widget-tick.json"
    if not source.exists() or not cells.exists():
        print(f"[demo] {source} missing; run `python tests/tui/test_tui.py` first", file=sys.stderr)
        return 1
    OUT.mkdir(parents=True, exist_ok=True)
    screen = "\n".join(line.rstrip() for line in source.read_text(encoding="utf-8").splitlines() if line.strip())
    (OUT / "widget.txt").write_text(utf8(screen) + "\n", encoding="utf-8")
    print(f"[demo] wrote {OUT / 'widget.txt'}")

    try:
        from render_shot import render
    except ImportError as error:
        print(f"[demo] screenshot skipped ({error}); install pillow to render it", file=sys.stderr)
        return 0
    print(f"[demo] wrote {render(cells, OUT / 'widget.png')}")
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Record the dsh-like_subagent demo artifacts.")
    parser.add_argument("--tui", action="store_true", help="record the live TUI widget screen (Windows ConPTY)")
    parser.add_argument("--model", help="model override, e.g. deepseek/deepseek-v4-pro")
    parser.add_argument("--only", choices=sorted(SCENARIOS), action="append", help="record only these scenarios")
    parser.add_argument("--timeout", type=int, default=420)
    args = parser.parse_args(argv)

    if args.tui:
        return run_tui()

    names = args.only or list(SCENARIOS)
    for name in names:
        code = run_scenario(name, SCENARIOS[name], args.model, args.timeout)
        if code != 0:
            return code
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
