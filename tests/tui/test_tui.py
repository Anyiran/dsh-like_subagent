#!/usr/bin/env python3
"""
Real-terminal (ConPTY) test for the live subagent status widget.

Runs the pi TUI inside a genuine Windows pseudo-console (pywinpty) so
`ctx.mode === "tui"` is actually exercised, drives one delegation that keeps a
child busy for a few seconds, and inspects the rendered screen (pyte) at each
moment.

Safety (the "leave pi intact" requirements):
  - The root process runs with PI_CODING_AGENT_DIR pointing at a throwaway copy,
    so settings/auth/sessions/subagent session files never touch ~/.pi/agent.
  - `--no-session` and `--no-extensions` keep the run isolated; only the plugin
    is loaded explicitly with -e.
  - The real agent directory is fingerprinted before and after and must match.
  - The temp directory is removed in a finally block.

Usage:
  python tests/tui/test_tui.py              # explicit -e load (development)
  python tests/tui/test_tui.py --installed  # discover the installed package
  python tests/tui/test_tui.py --probe      # only dump the first screen and exit
"""

from __future__ import annotations

import hashlib
import json
import os
import queue
import re
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path

try:
    import pyte
    from winpty import PtyProcess
except ImportError as error:  # pragma: no cover - environment guard
    print(f"missing dependency: {error}\ninstall: pip install pywinpty pyte", file=sys.stderr)
    raise SystemExit(2)

ROOT = Path(__file__).resolve().parents[2]
REAL_AGENT_DIR = Path.home() / ".pi" / "agent"
RESULTS = ROOT / "tests" / "results" / "tui"
ROWS, COLS = 42, 150
PI = shutil.which("pi") or "pi"

PROMPT = (
    "Use subagent_run exactly once with one task named slowpoke whose task is exactly: "
    "Use the bash tool to run sleep 6, then reply with exactly DONE. "
    "Set wait to true, then reply with exactly FINISHED."
)


def fingerprint(directory: Path) -> dict:
    """Content hashes plus entry names, to prove the real agent dir is untouched."""
    result: dict = {}
    for name in ("auth.json", "settings.json", "models-store.json"):
        path = directory / name
        result[name] = hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None
    run_history = directory / "run-history.jsonl"
    result["run-history.jsonl"] = (
        hashlib.sha256(run_history.read_bytes()).hexdigest() if run_history.exists() else None
    )
    directories = {}
    for name in ("subagent-sessions", "sessions", "extensions"):
        path = directory / name
        directories[name] = sorted(entry.name for entry in path.iterdir()) if path.is_dir() else None
    result["dirs"] = directories
    return result


def prepare_agent_dir(installed: bool = False) -> Path:
    tmp = Path(tempfile.mkdtemp(prefix="pi-tui-test-"))
    for name in ("auth.json", "models-store.json"):
        source = REAL_AGENT_DIR / name
        if source.exists():
            shutil.copy2(source, tmp / name)
    # pi resolves fd/rg from beside the agent dir too. Without these helpers a new
    # temp home stalls on "Downloading..." and the editor accepts the prompt late.
    bin_dir = REAL_AGENT_DIR / "bin"
    if bin_dir.is_dir():
        shutil.copytree(bin_dir, tmp / "bin")
    if installed:
        # Load the package exactly as a normal session would: copy the real
        # settings (which contain the installed package path).
        shutil.copy2(REAL_AGENT_DIR / "settings.json", tmp / "settings.json")
        return tmp
    settings = {
        "defaultProvider": "deepseek",
        "defaultModel": "deepseek-flash",
        "defaultThinkingLevel": "low",
        "quietStartup": True,
        # Skip the startup art and changelog so the editor is ready immediately.
        "radiusIntroShown": True,
        "lastChangelogVersion": "9999.9.9",
    }
    (tmp / "settings.json").write_text(json.dumps(settings, indent=2), encoding="utf-8")
    return tmp


class Terminal:
    """ConPTY-backed terminal plus a pyte screen for text assertions."""

    def __init__(self, argv: list[str], cwd: Path, env: dict[str, str]) -> None:
        self.screen = pyte.Screen(COLS, ROWS)  # pyte takes (columns, lines)
        self.stream = pyte.ByteStream(self.screen)
        self.queue: queue.Queue[bytes] = queue.Queue()
        self.raw = bytearray()
        self.cells: list[list[dict]] = []
        self.proc = PtyProcess.spawn(argv, cwd=str(cwd), env=env, dimensions=(ROWS, COLS))
        self._stop = False
        self._thread = threading.Thread(target=self._read_loop, daemon=True)
        self._thread.start()

    def _read_loop(self) -> None:
        while not self._stop:
            try:
                data = self.proc.read(8192)
            except EOFError:
                break
            except Exception:
                break
            if not data:
                break
            if isinstance(data, str):
                data = data.encode("utf-8", "replace")
            self.raw.extend(data)
            self.queue.put(data)

    def pump(self) -> None:
        while True:
            try:
                data = self.queue.get_nowait()
            except queue.Empty:
                return
            self.stream.feed(data)

    def text(self) -> str:
        return "\n".join(line.rstrip() for line in self.screen.display)

    def write(self, data: str) -> None:
        self.proc.write(data)

    def alive(self) -> bool:
        return self.proc.isalive()

    def close(self) -> None:
        self._stop = True
        try:
            if self.proc.isalive():
                self.proc.terminate()
        except Exception:
            pass


def wait_for(terminal: Terminal, predicate, timeout: float, interval: float = 0.25) -> tuple[bool, str]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        terminal.pump()
        screen = terminal.text()
        if predicate(screen):
            terminal.cells = cell_rows(terminal.screen)
            return True, screen
        time.sleep(interval)
    terminal.pump()
    return False, terminal.text()


def cell_rows(screen) -> list[list[dict]]:
    """Snapshot the pyte buffer (text + colors) for the demo screenshot renderer."""
    rows = []
    for y in range(screen.lines):
        row = []
        for x in range(screen.columns):
            cell = screen.buffer[y][x]
            row.append(
                {
                    "t": cell.data,
                    "fg": cell.fg,
                    "bg": cell.bg,
                    "b": bool(cell.bold),
                    "r": bool(cell.reverse),
                }
            )
        rows.append(row)
    return rows


def save_cells(name: str, rows: list[list[dict]]) -> Path:
    RESULTS.mkdir(parents=True, exist_ok=True)
    path = RESULTS / name
    path.write_text(json.dumps(rows), encoding="utf-8")
    return path


def save(name: str, content: str) -> Path:
    RESULTS.mkdir(parents=True, exist_ok=True)
    path = RESULTS / name
    path.write_text(content, encoding="utf-8")
    return path


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
    probe = "--probe" in sys.argv
    installed = "--installed" in sys.argv
    before = fingerprint(REAL_AGENT_DIR)
    agent_dir = prepare_agent_dir(installed)
    terminal: Terminal | None = None
    failures: list[str] = []
    observations: dict[str, str] = {}
    try:
        env = {
            **os.environ,
            "PI_CODING_AGENT_DIR": str(agent_dir),
            "PI_SUBAGENT_LIMIT": "4",
            "PI_SUBAGENT_AGENT_SCOPE": "user",
            "NO_COLOR": "",
            "TERM": "xterm-256color",
        }
        argv = [PI, "--no-session"]
        if not installed:
            # Explicit load for development; installed mode discovers the package
            # from the copied settings exactly like a normal session.
            argv += ["--no-extensions", "-e", str(ROOT)]
        argv += ["--model", "deepseek/deepseek-flash"]
        terminal = Terminal(argv, ROOT, env)

        # 1. Wait for the TUI to finish painting: editor frame + model in the footer.
        ready, screen = wait_for(
            terminal,
            lambda s: "deepseek-flash" in s
            and "─" in s
            and "dsh-like_subagent" in s
            and "Startup is still in progress" not in s,
            60,
        )
        observations["startup"] = screen
        save("01-startup.txt", screen)
        if not ready:
            failures.append("TUI did not start")
            return report(failures, observations, before, terminal, agent_dir)
        if probe:
            print(screen)
            return 0

        # 2. Drive one delegation whose child stays busy for ~6s.
        terminal.write(PROMPT.replace("\n", " "))
        time.sleep(0.6)
        terminal.write("\r")

        started, first_screen = wait_for(terminal, lambda s: "subagent_run" in s or "slowpoke" in s, 90)
        if not started:
            failures.append("subagent_run never appeared on screen")
            save("02-no-tool.txt", first_screen)

        # 3. The widget must appear while the child runs.
        appeared, widget_screen = wait_for(
            terminal,
            lambda s: ("subagents" in s and "running" in s and "slowpoke" in s),
            60,
        )
        observations["widget"] = widget_screen
        save("03-widget-visible.txt", widget_screen)
        if not appeared:
            failures.append("status widget did not appear while the child was running")
        else:
            assert_widget_shape(widget_screen, failures)

        # 3b. Activity and elapsed time update while the child runs.
        active, active_screen = wait_for(
            terminal,
            lambda s: "slowpoke" in s and "sleep 6" in s,
            30,
        )
        observations["widget-active"] = active_screen
        save("03b-widget-active.txt", active_screen)
        save_cells("03b-widget-active.json", terminal.cells)
        if not active:
            failures.append("widget never showed the running child's activity (bash sleep 6)")
        else:
            first_elapsed = re.findall(r"\b\d+:\d{2}\b", active_screen)
            time.sleep(2.5)
            terminal.pump()
            terminal.cells = cell_rows(terminal.screen)
            tick_screen = terminal.text()
            observations["widget-tick"] = tick_screen
            save_cells("03c-widget-tick.json", terminal.cells)
            save("03c-widget-tick.txt", tick_screen)
            second_elapsed = re.findall(r"\b\d+:\d{2}\b", tick_screen)
            if not first_elapsed or not second_elapsed:
                failures.append("widget elapsed time missing")
            elif not any(
                int(b.split(":")[0]) * 60 + int(b.split(":")[1]) > int(a.split(":")[0]) * 60 + int(a.split(":")[1])
                for a, b in zip(first_elapsed, second_elapsed)
            ):
                failures.append(f"elapsed time did not advance: {first_elapsed} -> {second_elapsed}")

        # 4. It must disappear once the child has settled.
        gone, final_screen = wait_for(
            terminal,
            lambda s: "FINISHED" in s and "subagents" not in s,
            120,
        )
        observations["final"] = final_screen
        save("04-widget-cleared.txt", final_screen)
        if not gone:
            failures.append("status widget still visible (or run never finished) after the child settled")

        # 5. Quit cleanly through the TUI.
        terminal.write("/quit")
        time.sleep(0.3)
        terminal.write("\r")
        exited, _ = wait_for(terminal, lambda s: not terminal.alive(), 20)
        if not exited and terminal.alive():
            terminal.write("\x03")
            time.sleep(0.5)
            terminal.write("\x03")
            exited, _ = wait_for(terminal, lambda s: not terminal.alive(), 10)
            if not exited:
                failures.append("/quit did not exit the TUI")
    finally:
        if terminal is not None:
            terminal.close()
        after = fingerprint(REAL_AGENT_DIR)
        shutil.rmtree(agent_dir, ignore_errors=True)

    return report(failures, observations, before, terminal, None, after=after)


def assert_widget_shape(screen: str, failures: list[str]) -> None:
    if not re.search(r"subagents\s*·\s*\d+\s*running", screen):
        failures.append("widget header lacks a running count")
    if "slowpoke" not in screen:
        failures.append("widget does not list the running child by name")
    if not re.search(r"\b\d+:\d{2}\b", screen):
        failures.append("widget does not show elapsed time")
    if "spawn" not in screen:
        failures.append("widget does not show the provider")


def report(
    failures: list[str],
    observations: dict[str, str],
    before: dict,
    terminal: Terminal | None,
    agent_dir: Path | None,
    after: dict | None = None,
) -> int:
    if after is not None:
        if before != after:
            failures.append("real agent directory changed during the test")
            for key in sorted(set(before) | set(after)):
                if before.get(key) != after.get(key):
                    print(f"  changed: {key}\n    before={before.get(key)}\n    after ={after.get(key)}")
        else:
            print("real agent directory unchanged (settings, auth, model store, sessions, extensions)")
    print()
    print("=== TUI widget test ===")
    for name in ("startup", "widget", "widget-active", "widget-tick", "final"):
        if name in observations:
            print(f"  captured {name}: {len(observations[name].splitlines())} lines")
    if failures:
        print(f"  RESULT FAIL ({len(failures)} issue(s))")
        for failure in failures:
            print(f"   ! {failure}")
        return 1
    print("  RESULT PASS: widget appeared with running child, then cleared after settle")
    return 0


if __name__ == "__main__":
    sys.exit(main())
