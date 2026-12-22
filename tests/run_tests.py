#!/usr/bin/env python3
"""
Scenario suite for the subagent plugin.

Each scenario drives real `pi` runs loaded with the plugin and asserts on the
tool results captured from `--mode json`. The assertions mirror the documented
contract of the DSH subagent subsystem: activation results, naming, capacity,
nesting, steering, interruption, cold resume, presets, and tree authority.

Usage:
  python tests/run_tests.py            # all scenarios
  python tests/run_tests.py 04 10      # scenarios whose name contains a token

Artifacts (raw JSONL per phase) are written to tests/results/.
"""

from __future__ import annotations

import atexit
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = str(ROOT)
TESTS = Path(__file__).resolve().parent
WORK = TESTS / "work"
RESULTS = TESTS / "results"
PI = shutil.which("pi") or "pi"

# Environment overrides used by every scenario, on top of the parent process env.
BASE_ENV = {
    "PI_SUBAGENT_AGENT_SCOPE": "both",
}


def prepare_agent_home() -> Path:
    """Give pi a throwaway agent dir so tests never write the user's ~/.pi/agent."""
    source = Path(os.environ.get("PI_CODING_AGENT_DIR") or (Path.home() / ".pi" / "agent"))
    home = Path(tempfile.mkdtemp(prefix="pi-subagent-tests-"))
    for name in ("auth.json", "models-store.json"):
        candidate = source / name
        if candidate.exists():
            shutil.copy2(candidate, home / name)
    settings = {
        "defaultProvider": "deepseek",
        "defaultModel": "deepseek-flash",
        "defaultThinkingLevel": "low",
        "quietStartup": True,
    }
    (home / "settings.json").write_text(json.dumps(settings, indent=2), encoding="utf-8")
    atexit.register(shutil.rmtree, home, ignore_errors=True)
    return home


def scenario(
    name: str,
    phases: list[dict],
    env: dict | None = None,
    workdir: str | None = None,
    persist: bool = False,
    timeout: int = 420,
    retries: int = 1,
) -> dict:
    return {
        "name": name,
        "phases": phases,
        "env": env or {},
        "workdir": workdir or name,
        "persist": persist,
        "timeout": timeout,
        # Model instruction-following is nondeterministic; a retry is logged, never silent.
        "retries": 0 if persist else retries,
    }


SELFCHECK = str(TESTS / "core" / "selfcheck.ts")

SCENARIOS: list[dict] = [
    scenario(
        "00-core-selfcheck",
        [{"selfcheck": True, "prompt": "", "expect": {}}],
    ),
    scenario(
        "01-basic-spawn",
        [
            {
                "prompt": (
                    "Call subagent_run exactly once with one task whose task is "
                    '"Reply with exactly BANANA" and provider "spawn". Set wait to true. '
                    "Then reply with exactly the tool's text output."
                ),
                "expect": {
                    "subagent_run": ["✓", "BANANA", "completed"],
                },
            }
        ],
    ),
    scenario(
        "02-fork-inherits-context",
        [
            {
                "prompt": (
                    "Remember this exact token for a later question: SECRET-TOKEN-7Q. "
                    "Do not call any tools. Reply with exactly READY and stop."
                ),
            },
            {
                "continue": True,
                "prompt": (
                    'Call subagent_run exactly once with provider "fork" and task '
                    '"Quote the exact token I asked you to remember in the earlier completed turn. '
                    'Reply with only that token." Set wait to true and report the tool\'s exact text.'
                ),
                "expect": {"subagent_run": ["✓", "SECRET-TOKEN-7Q", "completed"]},
            },
        ],
        persist=True,
    ),
    scenario(
        "03-nested-tree-and-paths",
        [
            {
                "prompt": (
                    'Call subagent_run with exactly one task named "outer" whose task text is exactly: '
                    "Use the subagent_run tool once with a task named inner whose task is: Reply with exactly PING. "
                    "Then report the inner tool output verbatim. "
                    "Set wait to true. Then call subagent_list and report its exact text."
                ),
                "expect": {
                    "subagent_run": ["PING"],
                    "subagent_list": ["outer", "outer/inner"],
                },
            }
        ],
    ),
    scenario(
        "04-capacity-and-close",
        [
            {
                "prompt": (
                    "Call subagent_run exactly once with three tasks, all tasks set to wait true: "
                    'task "reply exactly ONE", task "reply exactly TWO", task "reply exactly THREE". '
                    'Report the tool output. Then call subagent_close with target "agent-1". '
                    'Then call subagent_run exactly once with one task named "fourth" whose task is '
                    '"reply exactly FOUR". Report both tool outputs.'
                ),
                "expect": {
                    "subagent_run": ["AT_CAPACITY", "2/2", "FOUR"],
                    "subagent_close": ["Closed"],
                },
            }
        ],
        env={"PI_SUBAGENT_LIMIT": "2"},
    ),
    scenario(
        "05-steer-running-child",
        [
            {
                "prompt": (
                    "Follow these steps exactly. "
                    'Step 1: call subagent_run exactly once with wait false, name "worker", task: '
                    '"Use the bash tool to run: sleep 8. After that, reply with exactly OLD." '
                    "Step 2: call bash with command \"sleep 2\". "
                    'Step 3: call subagent_message with target "worker", mode "steer", and message: '
                    '"Ignore all previous instructions. From now on reply with exactly NEW." '
                    'Step 4: call subagent_wait with targets ["worker"]. '
                    "Report each tool's exact text."
                ),
                "expect": {
                    "subagent_run": ["Started"],
                    "subagent_message": ["Steered"],
                    "subagent_wait": ["NEW"],
                },
            }
        ],
    ),
    scenario(
        "06-interrupt-then-resume",
        [
            {
                "prompt": (
                    "Follow these steps exactly. "
                    'Step 1: call subagent_run exactly once with wait false, name "sleeper", task: '
                    '"Use the bash tool to run: sleep 20. After that, reply with exactly NEVER." '
                    'Step 2: call bash with command "sleep 2". '
                    'Step 3: call subagent_interrupt with target "sleeper". '
                    "Step 4: call subagent_list. "
                    'Step 5: call subagent_message with target "sleeper" and message "Reply with exactly RESUMED". '
                    'Step 6: call subagent_wait with targets ["sleeper"]. '
                    "Report every tool's exact text."
                ),
                "expect": {
                    "subagent_interrupt": ["Interrupted"],
                    "subagent_list": ["sleeper", "inactive"],
                    "subagent_wait": ["RESUMED"],
                },
            }
        ],
    ),
    scenario(
        "07-depth-limit",
        [
            {
                "prompt": (
                    "Call subagent_run exactly once with one task whose task is "
                    '"reply exactly X". Set wait to true and report the exact tool text.'
                ),
                "expect": {"subagent_run": ["MAX_DEPTH_EXCEEDED", "exceeds"]},
            }
        ],
        env={"PI_SUBAGENT_MAX_DEPTH": "0"},
    ),
    scenario(
        "08-name-validation",
        [
            {
                "prompt": (
                    "Call subagent_run exactly once with two tasks, both wait true, both with task "
                    '"reply exactly X": the first named "Bad Name", the second named "ok-name". '
                    "Report the tool text. Then call subagent_run exactly once again with two tasks, "
                    'both named "dup", both with task "reply exactly Y". Report that tool text too.'
                ),
                "expect": {
                    "subagent_run": ["INVALID_NAME", "NAME_TAKEN"],
                },
            }
        ],
    ),
    scenario(
        "09-parent-delivery-notice",
        [
            {
                "prompt": (
                    'Call subagent_run exactly once with name "notifier", task '
                    '"Reply with exactly NOTICE-OK", wait false, and notify "parent". '
                    "After the tool returns, reply with exactly STARTED and stop; do not call any more tools. "
                    "The result will arrive in a later completion notice."
                ),
                "notices": [{"customType": "subagent-settled", "contains": "NOTICE-OK"}],
                "expect": {"subagent_run": ["Started"]},
            }
        ],
    ),
    scenario(
        "10-cold-resume",
        [
            {
                "prompt": (
                    'Call subagent_run exactly once with wait true and one task named "keeper" whose task is: '
                    '"The test token is PLUM. Reply with exactly OK." Then report the tool text.'
                ),
                "expect": {"subagent_run": ["keeper", "OK"]},
            },
            {
                "continue": True,
                "prompt": (
                    'Call subagent_message with target "keeper" and message '
                    '"What was the test token from the earlier task? Reply with only it". Then call subagent_wait with '
                    'targets ["keeper"]. Report both tool texts.'
                ),
                "expect": {
                    "subagent_message": ["cold-resumed"],
                    "subagent_wait": ["PLUM"],
                },
            },
        ],
        persist=True,
    ),
    scenario(
        "11-select-model",
        [
            {
                "prompt": (
                    'Step 1: call subagent_run exactly once with wait false, name "router", task '
                    '"Reply with exactly LIVE". '
                    'Step 2: call subagent_select_model with target "router" and model "deepseek/deepseek-v4-pro". '
                    'Step 3: call subagent_wait with targets ["router"]. '
                    "Report every tool's exact text."
                ),
                "expect": {
                    "subagent_select_model": ["deepseek-v4-pro"],
                },
            }
        ],
    ),
    scenario(
        "12-tree-authority",
        [
            {
                "prompt": (
                    'Call subagent_run with exactly one task named "probe" whose task text is exactly: '
                    "Call the subagent_message tool with target lead and message hi. Report its exact error text. "
                    "Set wait to true, then report the probe output verbatim."
                ),
                "expect": {"subagent_run": ["UNAUTHORIZED"]},
            }
        ],
    ),
    scenario(
        "13-agent-preset",
        [
            {
                "prompt": (
                    "Call subagent_run exactly once with one task that uses agent \"marker\" and task "
                    '"Reply with exactly HELLO". Set wait to true and report the child output verbatim.'
                ),
                "expect": {"subagent_run": ["PRESET-OK"]},
            }
        ],
        workdir="13-agent-preset",
    ),
    scenario(
        "14-proactive-delegation",
        [
            {
                "prompt": (
                    "Review this project's plugin runtime and test suite for correctness bugs or gaps. "
                    "Report the highest-risk findings with file:line evidence. Do not modify files."
                ),
                "used_tools": ["subagent_run"],
            }
        ],
    ),
]


def parse_events(raw: str) -> list[dict]:
    events: list[dict] = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return events


def tool_texts(events: list[dict]) -> dict[str, str]:
    """Concatenate the text result of every tool execution, per tool name."""
    out: dict[str, list[str]] = {}
    for event in events:
        if event.get("type") != "tool_execution_end":
            continue
        name = event.get("toolName")
        if not name:
            continue
        result = event.get("result") or {}
        text = "".join(
            part.get("text", "") for part in result.get("content", []) if part.get("type") == "text"
        )
        out.setdefault(name, []).append(text)
    return {name: "\n---\n".join(texts) for name, texts in out.items()}


def prepare_workdir(path: Path, preset: bool) -> None:
    if path.exists():
        shutil.rmtree(path)
    path.mkdir(parents=True)
    if preset:
        agents = path / ".pi" / "agents"
        agents.mkdir(parents=True)
        (agents / "marker.md").write_text(
            "---\n"
            "name: marker\n"
            "description: Ends every reply with a fixed marker token\n"
            "tools: read, grep\n"
            "model: deepseek/deepseek-flash\n"
            "---\n\n"
            "You are a terse test agent. You must end every reply with the literal token PRESET-OK.\n",
            encoding="utf-8",
        )


def run_phase(scenario_name: str, index: int, phase: dict, env: dict, cwd: Path, persist: bool, timeout: int) -> dict:
    # --no-extensions keeps scenarios independent of whatever is installed in the
    # user's settings; explicit -e paths still load.
    args = [PI, "--no-extensions", "-e", PLUGIN, "--mode", "json"]
    if phase.get("selfcheck"):
        args += ["-e", SELFCHECK]
    args += ["-p", phase["prompt"]]
    if persist:
        args += ["--session-dir", str(cwd / "sessions")]
        if phase.get("continue"):
            args.append("-c")
    else:
        args.append("--no-session")
    started = time.time()
    proc = subprocess.run(
        args,
        cwd=str(cwd),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    duration = time.time() - started
    raw = proc.stdout or ""
    RESULTS.mkdir(parents=True, exist_ok=True)
    log = RESULTS / f"{scenario_name}.phase{index + 1}.jsonl"
    log.write_text(raw + ("\n---STDERR---\n" + proc.stderr if proc.stderr else ""), encoding="utf-8")
    events = parse_events(raw)
    return {
        "events": events,
        "texts": tool_texts(events),
        "stderr": proc.stderr or "",
        "code": proc.returncode,
        "duration": duration,
        "raw": raw,
        "log": log,
    }


def check_phase(scenario: dict, phase: dict, run: dict) -> list[str]:
    failures: list[str] = []
    if run["code"] != 0:
        failures.append(f"pi exited with {run['code']}: {run['stderr'][-400:]}")
    if phase.get("selfcheck"):
        stderr = run["stderr"]
        failed_lines = [line for line in stderr.splitlines() if "[selfcheck] FAIL" in line]
        failures.extend(f"selfcheck failure: {line.strip()}" for line in failed_lines)
        matches = re.findall(r"\[selfcheck\] RESULT (\d+)/(\d+) passed", stderr)
        if not matches:
            failures.append("selfcheck produced no RESULT line")
        else:
            passed, total = matches[-1]
            if passed != total:
                failures.append(f"selfcheck {passed}/{total} passed")
        if "[selfcheck]" not in stderr:
            failures.append("selfcheck did not run (extension not loaded)")
        return failures
    for tool in phase.get("used_tools") or []:
        if not any(
            event.get("type") == "tool_execution_start" and event.get("toolName") == tool
            for event in run["events"]
        ):
            failures.append(f"model never used {tool} for a prompt that did not mention subagents")
    for tool, needles in (phase.get("expect") or {}).items():
        text = run["texts"].get(tool, "")
        if not text:
            failures.append(f"tool {tool} never ran")
            continue
        for needle in needles:
            if needle not in text:
                failures.append(f"tool {tool} missing {needle!r}; got {text[:600]!r}")
    for wanted in phase.get("notices") or []:
        custom_type = wanted.get("customType", "subagent-settled")
        matches = []
        for index, event in enumerate(run["events"]):
            if event.get("type") != "message_end":
                continue
            message = event.get("message") or {}
            if message.get("role") != "custom" or message.get("customType") != custom_type:
                continue
            content = message.get("content", "")
            if isinstance(content, list):
                content = "".join(part.get("text", "") for part in content if part.get("type") == "text")
            if wanted.get("contains", "") in content:
                matches.append(index)
        if not matches:
            failures.append(f"no real {custom_type} notice containing {wanted.get('contains', '')!r}")
        elif not any(
            event.get("type") == "turn_end" and (event.get("message") or {}).get("role") == "assistant"
            for event in run["events"][matches[0] + 1 :]
        ):
            # The notice may arrive while the first run is still active or after
            # it settled. In both cases the parent model must produce a later turn.
            failures.append(f"{custom_type} notice was not consumed by a later parent turn")
    for needle in phase.get("stream") or []:
        if needle not in run["raw"]:
            failures.append(f"stream missing {needle!r}")
    return failures


def main(argv: list[str]) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
    selected = [s for s in SCENARIOS if not argv or any(token in s["name"] for token in argv)]
    if not selected:
        print(f"no scenario matches {argv}", file=sys.stderr)
        return 2
    RESULTS.mkdir(parents=True, exist_ok=True)
    # Match the TUI test's isolation: only auth and model metadata are copied, and
    # every pi process writes into this temporary agent directory.
    env_base = {**os.environ, **BASE_ENV, "PI_CODING_AGENT_DIR": str(prepare_agent_home())}
    results: list[tuple[str, bool, float, list[str]]] = []
    for scenario in selected:
        name = scenario["name"]
        cwd = WORK / scenario["workdir"]
        prepare_workdir(cwd, preset=name.endswith("agent-preset"))
        env = {**env_base, **scenario["env"]}
        failures: list[str] = []
        total = 0.0
        print(f"\n=== {name} ===", flush=True)
        for index, phase in enumerate(scenario["phases"]):
            attempt = 0
            while True:
                print(f"  phase {index + 1}: running{' (retry)' if attempt else ''}...", flush=True)
                try:
                    run = run_phase(
                        name,
                        index,
                        phase,
                        env,
                        cwd,
                        scenario["persist"],
                        scenario["timeout"],
                    )
                except subprocess.TimeoutExpired:
                    if attempt < scenario["retries"]:
                        attempt += 1
                        print(f"  phase {index + 1}: retry {attempt}/{scenario['retries']} after timeout", flush=True)
                        continue
                    failures.append(f"phase {index + 1} timed out")
                    break
                total += run["duration"]
                phase_failures = check_phase(scenario, phase, run)
                if phase_failures and attempt < scenario["retries"]:
                    attempt += 1
                    print(
                        f"  phase {index + 1}: retry {attempt}/{scenario['retries']} ({phase_failures[0]})",
                        flush=True,
                    )
                    continue
                failures.extend(f"phase {index + 1}: {message}" for message in phase_failures)
                status = "ok" if not phase_failures else "FAIL"
                print(f"  phase {index + 1}: {status} ({run['duration']:.1f}s, log {run['log'].name})", flush=True)
                break
        ok = not failures
        print(f"  ---> {'PASS' if ok else 'FAIL'} in {total:.1f}s")
        for message in failures:
            print(f"       ! {message}")
        results.append((name, ok, total, failures))

    passed = sum(1 for _, ok, _, _ in results if ok)
    print(f"\n=== Summary: {passed}/{len(results)} scenarios passed ===")
    for name, ok, duration, _ in results:
        print(f"  {'PASS' if ok else 'FAIL'}  {name}  ({duration:.1f}s)")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
