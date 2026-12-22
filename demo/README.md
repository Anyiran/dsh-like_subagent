# Demo recordings

Everything here is produced by running the package, not a mockup:

```bash
python demo/run_demo.py          # record the tree and steer scenarios
python demo/run_demo.py --tui    # record the live widget screenshot (Windows)
python demo/run_demo.py --only tree --model deepseek/deepseek-v4-pro
```

Artifacts are written to [`output/`](output/):

| File | What it shows |
|---|---|
| `widget.png` | The live widget under the editor while one child runs (`bash sleep 6`, elapsed `0:02`). Captured from the real TUI in a Windows ConPTY, rendered by [`render_shot.py`](render_shot.py). |
| `widget.txt` | The same screen as text. |
| `tree.md` | Two concurrent `spawn` tasks, one nesting its own child; `subagent_list` mid-flight and after settlement; `subagent_wait` joining both. |
| `steer.md` | A running child redirected by `subagent_message` (`mode: "steer"`) from an `OLD` reply to `NEW`, then joined. |
| `tree.events.jsonl`, `steer.events.jsonl` | Filtered event stream for each run: streaming deltas and the system prompt are removed and host paths are redacted. |

Requirements:

- `pi` on `PATH`, with a working model (the recordings use `deepseek/deepseek-flash`).
- The TUI screenshot additionally needs `pip install pywinpty pyte pillow`.

Fork is covered by `python tests/run_tests.py 02`, which completes a turn
before forking so the child inherits only completed parent history.

`run_demo.py` also records the package version, `pi --version`, the model and the
wall time into each transcript, so a reader can tell which harness produced it.
The committed recordings were captured at `0.1.0` and keep that header.
