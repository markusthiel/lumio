"""Tests für das Zeichnen der Markierungen ins Mail-Vorschaubild."""
from __future__ import annotations

import io
import os
import sys
import types

from PIL import Image

sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
sys.modules.setdefault("rawpy", types.ModuleType("rawpy"))
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")
os.environ.setdefault("DATABASE_URL", "postgresql://test@localhost/test")

from tasks.render_comment_snapshot import draw_strokes, fit, to_jpeg  # noqa: E402


def _gray(w=400, h=300):
    return Image.new("RGB", (w, h), (128, 128, 128))


def _is_red(px):
    r, g, b = px[:3]
    return r > 180 and g < 120 and b < 120


def test_freehand_is_drawn_where_the_points_are():
    out = draw_strokes(_gray(), [
        {"kind": "freehand", "color": "red", "points": [[0.1, 0.5], [0.9, 0.5]]},
    ])
    assert out.size == (400, 300)
    assert _is_red(out.getpixel((200, 150)))
    # weit weg vom Strich bleibt das Bild unverändert
    assert out.getpixel((200, 20)) == (128, 128, 128)


def test_arrow_has_line_and_head():
    out = draw_strokes(_gray(), [
        {"kind": "arrow", "color": "green", "from": [0.1, 0.5], "to": [0.8, 0.5]},
    ])
    r, g, b = out.getpixel((150, 150))
    assert g > 150 and r < 120
    # Pfeilspitze ist breiter als die Linie
    r, g, b = out.getpixel((308, 154))
    assert g > 120


def test_garbage_strokes_are_ignored():
    out = draw_strokes(_gray(), [
        None,
        {"kind": "freehand", "points": [[0.5, 0.5]]},
        {"kind": "arrow", "from": "x", "to": [0.2, 0.2]},
        {"kind": "freehand", "color": "pink", "points": [["a", 1], [float("nan"), 0]]},
        {"kind": "unknown"},
    ])
    assert out.getpixel((200, 150)) == (128, 128, 128)


def test_out_of_range_points_are_clamped():
    out = draw_strokes(_gray(), [
        {"kind": "freehand", "color": "red", "points": [[-1, 0.5], [2, 0.5]]},
    ])
    assert _is_red(out.getpixel((5, 150)))


def test_fit_and_jpeg():
    img = fit(Image.new("RGB", (4000, 2000)), 1200)
    assert img.size == (1200, 600)
    data = to_jpeg(img)
    assert Image.open(io.BytesIO(data)).format == "JPEG"
