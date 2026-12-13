#!/usr/bin/env python3
"""Render a captured Pyte screen (text + colors) to a PNG screenshot.

`tests/tui/test_tui.py` drives the real TUI inside a ConPTY and snapshots the
pyte screen buffer to JSON. This module turns that snapshot into an image so the
docs can show the live subagent widget without a manual screen grab.

Usage:
  python demo/render_shot.py tests/results/tui/03b-widget-active.json demo/output/widget.png
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError as error:  # pragma: no cover - optional demo dependency
    raise SystemExit("Pillow is required: python -m pip install pillow") from error

# Dark terminal palette. `default` is the terminal's own foreground/background.
THEME = {
    "default": ("#d4d4d4", "#1e1e1e"),
    "black": ("#1e1e1e", "#1e1e1e"),
    "red": ("#cd3131", "#1e1e1e"),
    "green": ("#0dbc79", "#1e1e1e"),
    "brown": ("#e5e510", "#1e1e1e"),
    "blue": ("#2472c8", "#1e1e1e"),
    "magenta": ("#bc3fbc", "#1e1e1e"),
    "cyan": ("#11a8cd", "#1e1e1e"),
    "white": ("#e5e5e5", "#1e1e1e"),
    "brightblack": ("#767676", "#1e1e1e"),
    "brightred": ("#f14c4c", "#1e1e1e"),
    "brightgreen": ("#23d18b", "#1e1e1e"),
    "brightbrown": ("#f5f543", "#1e1e1e"),
    "brightblue": ("#3b8eea", "#1e1e1e"),
    "brightmagenta": ("#d670d6", "#1e1e1e"),
    "brightcyan": ("#29b8db", "#1e1e1e"),
    "brightwhite": ("#ffffff", "#1e1e1e"),
}

FONT_CANDIDATES = [
    "C:/Windows/Fonts/consola.ttf",
    "/System/Library/Fonts/Menlo.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
]
BOLD_CANDIDATES = [
    "C:/Windows/Fonts/consolab.ttf",
    "/System/Library/Fonts/Menlo.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
]
SYMBOL_CANDIDATES = [
    "C:/Windows/Fonts/seguisym.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]


def load_font(candidates: list[str], size: int) -> ImageFont.FreeTypeFont:
    for path in candidates:
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    raise SystemExit(f"no monospace font found; tried {candidates}")


def resolve(color: str | None, background: bool) -> str:
    if not color or color == "default":
        return THEME["default"][1 if background else 0]
    if color.startswith("#"):
        return color
    if len(color) == 6 and all(ch in "0123456789abcdefABCDEF" for ch in color):
        return f"#{color}"
    return THEME.get(color, THEME["default"])[1 if background else 0]


def is_braille(char: str) -> bool:
    return 0x2800 <= ord(char) <= 0x28FF


def draw_braille(draw: ImageDraw.ImageDraw, char: str, left: float, top: float, advance: float, height: int, color: str) -> None:
    """Draw a braille spinner cell as dots; monospace fonts often lack these."""
    code = ord(char) - 0x2800
    radius = max(1.0, advance * 0.09)
    x0 = left + advance * 0.5
    y0 = top + height * 0.5
    for index in range(8):
        if not code & (1 << index):
            continue
        column = index // 4
        row = index % 4
        cx = x0 + (column - 0.5) * advance * 0.5
        cy = y0 + (row - 1.5) * height * 0.23
        draw.ellipse([cx - radius, cy - radius, cx + radius, cy + radius], fill=color)


def render(cells_path: Path, out_path: Path, font_size: int = 16, padding: int = 12) -> Path:
    rows = json.loads(cells_path.read_text(encoding="utf-8"))
    if not rows:
        raise SystemExit(f"{cells_path} contains no rows")
    columns = max(len(row) for row in rows)

    font = load_font(FONT_CANDIDATES, font_size)
    bold = load_font(BOLD_CANDIDATES, font_size)
    symbol = load_font(SYMBOL_CANDIDATES, font_size)

    advance = font.getlength("M")
    line_height = round(font_size * 1.36)
    width = round(columns * advance) + padding * 2
    height = len(rows) * line_height + padding * 2

    image = Image.new("RGB", (width, height), THEME["default"][1])
    draw = ImageDraw.Draw(image)

    for y, row in enumerate(rows):
        top = padding + y * line_height
        for x, cell in enumerate(row):
            char = cell.get("t") or " "
            fg = resolve(cell.get("fg"), False)
            bg = resolve(cell.get("bg"), True)
            if cell.get("r"):
                fg, bg = bg, fg
            left = padding + x * advance
            if bg != THEME["default"][1]:
                draw.rectangle([left, top, left + advance, top + line_height], fill=bg)
            if char == " ":
                continue
            if is_braille(char):
                draw_braille(draw, char, left, top, advance, line_height, fg)
                continue
            face = bold if cell.get("b") else font
            # Center narrow/wide fallback glyphs inside the fixed cell grid.
            char_width = face.getlength(char)
            draw.text((left + max(0.0, (advance - char_width) / 2), top), char, font=face, fill=fg)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    image.save(out_path, "PNG")
    return out_path


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print("usage: render_shot.py <cells.json> <out.png>", file=sys.stderr)
        return 2
    path = render(Path(argv[0]), Path(argv[1]))
    print(f"[demo] wrote {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
