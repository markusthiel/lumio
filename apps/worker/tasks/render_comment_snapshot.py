"""Vorschaubild einer Kunden-Markierung für die Kommentar-Mail.

Ablauf:
    Kunde speichert eine Markierung (Comment mit annotation)
    -> API enqueued render_comment_snapshot { commentId }
    -> dieser Task holt das Standbild (Bild: Web-Rendition, Video: Frame
       an der markierten Sekunde per ffmpeg), zeichnet die Striche drauf
       und legt das JPEG für ein paar Minuten in Redis ab
    -> die API wartet kurz darauf und hängt es inline an die Mail an.

Warum Redis statt S3: das Bild wird genau einmal gebraucht (für die eine
Mail). So belegt es keinen Speicher im Kontingent des Studios und muss
nicht aufgeräumt werden. Schlägt etwas fehl, schreiben wir einen leeren
Wert — die API schickt die Mail dann sofort ohne Bild statt zu warten.
"""
from __future__ import annotations

import io
import math
import os
import subprocess
import tempfile
from collections.abc import Iterable
from typing import Any

import redis as redis_lib  # type: ignore
import structlog
from PIL import Image, ImageDraw

# Must stay first: app loads .env before db reads DATABASE_URL at import.
from app import app  # isort: skip
import db
import storage
from ffmpeg_input import MP4_FORMATS, remote_input_args
from isolation import tool_env

log = structlog.get_logger("lumio.render_comment_snapshot")

REDIS_URL = os.environ.get("REDIS_URL", "redis://redis:6379")
# Muss zu apps/api/src/services/comment-snapshot.ts passen.
KEY_PREFIX = "lumio:comment_snapshot:"
TTL_S = 300

MAX_EDGE = 1200      # Kantenlänge des Mail-Bilds
SUPERSAMPLE = 2      # Pillow zeichnet ohne Antialiasing → groß zeichnen, verkleinern
JPEG_QUALITY = 82

COLORS = {
    "red": (239, 68, 68),
    "yellow": (251, 191, 36),
    "green": (34, 197, 94),
}
HALO = (0, 0, 0, 110)


def _redis() -> redis_lib.Redis:
    return redis_lib.from_url(REDIS_URL, decode_responses=False)


# ---------------------------------------------------------------------------
# Zeichnen (pur, ohne I/O — siehe tests/test_comment_snapshot.py)
# ---------------------------------------------------------------------------

def _pt(p: Any, w: int, h: int) -> tuple[float, float] | None:
    try:
        x, y = float(p[0]), float(p[1])
    except (TypeError, ValueError, IndexError):
        return None
    if not (math.isfinite(x) and math.isfinite(y)):
        return None
    x = min(1.0, max(0.0, x))
    y = min(1.0, max(0.0, y))
    return (x * w, y * h)


def _round_caps(draw: ImageDraw.ImageDraw, pts: Iterable[tuple[float, float]],
                width: float, fill) -> None:
    r = width / 2
    for x, y in pts:
        draw.ellipse((x - r, y - r, x + r, y + r), fill=fill)


def _arrow_head(frm: tuple[float, float], to: tuple[float, float],
                size: float) -> list[tuple[float, float]]:
    ang = math.atan2(to[1] - frm[1], to[0] - frm[0])
    spread = math.radians(28)
    return [
        to,
        (to[0] - size * math.cos(ang - spread), to[1] - size * math.sin(ang - spread)),
        (to[0] - size * math.cos(ang + spread), to[1] - size * math.sin(ang + spread)),
    ]


def draw_strokes(base: Image.Image, strokes: list[dict]) -> Image.Image:
    """Zeichnet die normalisierten Striche ([0..1]) auf eine Kopie des Bilds.

    Strichbreite skaliert mit der Bildgröße, damit die Markierung im
    Mail-Bild ähnlich kräftig wirkt wie im Browser.
    """
    w0, h0 = base.size
    w, h = w0 * SUPERSAMPLE, h0 * SUPERSAMPLE
    layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)
    sw = max(4.0, max(w0, h0) / 170) * SUPERSAMPLE
    halo = sw * 1.75

    # Erst alle Halos, dann alle Farben — sonst überdeckt der Halo eines
    # späteren Strichs die Farbe eines früheren.
    for pass_halo in (True, False):
        for s in strokes or []:
            if not isinstance(s, dict):
                continue
            color = COLORS.get(s.get("color"), COLORS["red"]) + (255,)
            fill = HALO if pass_halo else color
            width = halo if pass_halo else sw
            if s.get("kind") == "freehand":
                pts = [q for q in (_pt(p, w, h) for p in s.get("points") or []) if q]
                if len(pts) < 2:
                    continue
                draw.line(pts, fill=fill, width=round(width), joint="curve")
                _round_caps(draw, (pts[0], pts[-1]), width, fill)
            elif s.get("kind") == "arrow":
                a = _pt(s.get("from"), w, h)
                b = _pt(s.get("to"), w, h)
                if not a or not b:
                    continue
                head = sw * 4.8
                # Linie etwas vor der Spitze enden lassen, damit sie nicht
                # durch das Dreieck sticht.
                dist = math.hypot(b[0] - a[0], b[1] - a[1]) or 1.0
                k = max(0.0, (dist - head * 0.6) / dist)
                end = (a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k)
                draw.line([a, end], fill=fill, width=round(width))
                _round_caps(draw, (a,), width, fill)
                tri = _arrow_head(a, b, head + (halo - sw if pass_halo else 0))
                draw.polygon(tri, fill=fill)

    layer = layer.resize((w0, h0), Image.LANCZOS)
    out = base.convert("RGBA")
    out.alpha_composite(layer)
    return out.convert("RGB")


def fit(img: Image.Image, max_edge: int = MAX_EDGE) -> Image.Image:
    img = img.convert("RGB")
    if max(img.size) > max_edge:
        img.thumbnail((max_edge, max_edge), Image.LANCZOS)
    return img


def to_jpeg(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=JPEG_QUALITY, progressive=True)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# Quellen
# ---------------------------------------------------------------------------

def _load_comment(comment_id: str) -> dict | None:
    with db.get_conn() as conn:
        return conn.execute(
            """
            SELECT c.annotation, c."fileId" AS file_id, f.kind
              FROM comments c
              JOIN files f ON f.id = c."fileId"
             WHERE c.id = %s
            """,
            (comment_id,),
        ).fetchone()


def _rendition_key(file_id: str, kinds: list[str]) -> str | None:
    with db.get_conn() as conn:
        rows = conn.execute(
            """
            SELECT kind, "storageKey" AS storage_key FROM renditions
             WHERE "fileId" = %s AND page = 0 AND kind = ANY(%s)
            """,
            (file_id, kinds),
        ).fetchall()
    by_kind = {r["kind"]: r["storage_key"] for r in rows}
    for k in kinds:
        if by_kind.get(k):
            return by_kind[k]
    return None


def _image_frame(file_id: str, tmpdir: str) -> Image.Image | None:
    key = _rendition_key(file_id, ["web", "preview"])
    if not key:
        return None
    path = os.path.join(tmpdir, "src.jpg")
    storage.download_to_file(key, path)
    with Image.open(path) as im:
        im.load()
        return fit(im)


def _video_frame(file_id: str, t: float, tmpdir: str) -> Image.Image | None:
    # Only the web MP4 the worker encoded itself. The original upload is
    # untrusted input: it may be an HLS/concat playlist that makes ffmpeg
    # fetch further URLs, and it is read here over http(s), so it is never
    # handed to ffmpeg. Without a web MP4 the mail goes out without a
    # picture, like for any other render failure.
    key = _rendition_key(file_id, ["video_mp4"])
    if not key:
        return None
    # ffmpeg liest per presigned URL mit Range-Requests — kein Download
    # des ganzen Videos nötig.
    url = storage.get_s3_client().generate_presigned_url(
        "get_object",
        Params={"Bucket": storage.get_bucket(), "Key": key},
        ExpiresIn=600,
    )
    out = os.path.join(tmpdir, "frame.jpg")
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-ss", f"{max(0.0, t):.3f}",
        *remote_input_args(url, formats=MP4_FORMATS),
        "-frames:v", "1",
        "-vf", f"scale='min({MAX_EDGE},iw)':-2",
        "-q:v", "3", out,
    ]
    subprocess.run(cmd, check=True, timeout=60, env=tool_env(),
                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if not os.path.exists(out):
        return None
    with Image.open(out) as im:
        im.load()
        return fit(im)


# ---------------------------------------------------------------------------
# Task
# ---------------------------------------------------------------------------

@app.task(name="tasks.render_comment_snapshot.render", bind=True, max_retries=0)
def render(self, comment_id: str) -> dict:
    r = _redis()
    key = KEY_PREFIX + comment_id
    try:
        row = _load_comment(comment_id)
        ann = row["annotation"] if row else None
        if not row or not isinstance(ann, dict) or not isinstance(ann.get("strokes"), list):
            r.set(key, b"", ex=TTL_S)
            return {"ok": False, "reason": "no_annotation"}

        with tempfile.TemporaryDirectory(prefix="lumio-snap-") as tmpdir:
            if ann.get("version") == 2 and row["kind"] == "video":
                frame = _video_frame(row["file_id"], float(ann.get("t") or 0),
                                     tmpdir)
            else:
                frame = _image_frame(row["file_id"], tmpdir)

        if frame is None:
            r.set(key, b"", ex=TTL_S)
            return {"ok": False, "reason": "no_frame"}

        data = to_jpeg(draw_strokes(frame, ann["strokes"]))
        r.set(key, data, ex=TTL_S)
        log.info("comment_snapshot.ok", commentId=comment_id, bytes=len(data))
        return {"ok": True, "bytes": len(data)}
    except Exception as err:  # Mail soll trotzdem rausgehen
        log.warning("comment_snapshot.failed", commentId=comment_id, err=str(err)[:300])
        try:
            r.set(key, b"", ex=TTL_S)
        except Exception:
            pass
        return {"ok": False, "reason": "error"}
