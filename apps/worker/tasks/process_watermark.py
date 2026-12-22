"""
Lumio Worker — process_watermark

Erzeugt die `watermarked`-Rendition eines Files, bei PDFs eine pro Seite.
Wird vom API ausgelöst, wenn eine Galerie auf watermarkEnabled umgeschaltet
wird, oder direkt im Anschluss an process_file/process_raw/process_pdf, wenn
die Galerie (oder eine verknüpfende Sammelgalerie) das schon hat, siehe
watermark_queue.py. Videos bekommen kein Wasserzeichen.

Strategie:
  - Quelle ist die `web`-Rendition (2560px) der Seite, nicht das Original;
    fehlt sie, die `preview` (dieselbe Wahl wie in GET /g/:slug/files).
    Das vermeidet doppeltes Demosaicen/Decodieren.
  - Default: Text-Pattern mit gallery.tenant.name oder
    tenant.watermarkText, diagonal über das ganze Bild.
  - Falls tenant.watermarkImageKey gesetzt: PNG-Overlay zentriert (oder
    gekachelt) mit 30 % Opazität.

Output:
  renditions[kind=watermarked, page=<Seite>, format=webp, q85]
"""
from __future__ import annotations

import tempfile
import time
from pathlib import Path

import psycopg
import structlog
from boto3.exceptions import Boto3Error
from botocore.exceptions import BotoCoreError, ClientError
from celery.exceptions import SoftTimeLimitExceeded

from app import app
from db import (
    clear_watermark_attempts,
    fetch_file,
    get_conn,
    record_watermark_attempt,
    try_lock,
    upsert_rendition,
    watermark_pending,
)
from imaging import open_image, vips
from storage import (
    download_to_file,
    rendition_key,
    upload_file,
)
from watermark_queue import queue_sweep, sweep_started

log = structlog.get_logger(__name__)

# The sweep leaves a file alone after this many attempts without success.
# Switching the watermark off and on again still queues a job for it.
MAX_ATTEMPTS = 5
SWEEP_LOCK = "lumio-watermark-sweep"
# About what one run gets done. The query is slow when most files are marked
# already, so a run should need it only once or twice.
SWEEP_BATCH = 200
# Short: a worker with one slot processes no uploads in the meantime.
SWEEP_BUDGET_S = 60
# Storage or database errors in a row after which a run stops (going on would
# use up the attempts of the whole backlog), and other failures in a row
# after which a run leaves out the studio.
SWEEP_MAX_ERRORS = 3
# Stored with every marked version. Versions without it were made before the
# logo was converted to sRGB; watermark_pending() has some of them renewed.
MARK_METADATA = {"mark": 2}


@app.task(
    name="tasks.process_watermark.generate",
    bind=True,
    max_retries=2,
    default_retry_delay=30,
)
def generate_watermark(self, file_id: str) -> dict:
    log.info("watermark.start", file_id=file_id)

    try:
        # Automatic retries belong to the same attempt.
        status = _mark_file(file_id, count_attempt=self.request.retries == 0)
        return {"file_id": file_id, "status": status}
    except Exception as err:
        log.exception("watermark.failed", file_id=file_id)
        raise self.retry(exc=err)


def _mark_file(file_id: str, count_attempt: bool = True) -> str:
    """Creates the marked version of one file. Returns the outcome; raises if
    marking failed."""
    file_row = fetch_file(file_id)
    if not file_row:
        return "missing"

    # Videos (poster included) are not marked.
    if file_row["kind"] == "video":
        return "unsupported"

    # One clean source image per page (images: only page 0)
    sources = _find_sources(file_id)
    if not sources:
        log.warning("watermark.no_web_rendition", file_id=file_id)
        return "no_web"

    if count_attempt:
        record_watermark_attempt(file_id)

    # Tenant-Config holen
    cfg = _fetch_tenant_watermark(file_row["tenant_id"])
    _process(
        file_row=file_row,
        sources=sources,
        text=(cfg["text"] or "").strip() or cfg["tenant_name"].strip(),
        image_key=cfg["image_key"],
    )
    clear_watermark_attempts(file_id)
    return "ready"


@app.task(name="tasks.process_watermark.sweep")
def sweep_watermarks() -> dict:
    """Marks ready files whose marked version is missing: from before the
    processing tasks queued it themselves, or because a job was lost. Until
    a file is marked, its gallery shows no large image of it.

    Triggered periodically by consumer.py. Works in this one task instead of
    queueing a job per file, so a large backlog takes one worker slot and
    uploads keep the others. When the time budget is used up, the rest
    continues in a new task at the end of the queue."""
    sweep_started()
    with try_lock(SWEEP_LOCK) as locked:
        if not locked:
            return {"status": "already_running"}
        result = _sweep()
    # After the lock is released, or the next task could still find it taken.
    if result.pop("more"):
        queue_sweep()
    if result["marked"] or result["failed"]:
        log.info("watermark.sweep_done", **result)
    return result


def _is_outage(err: Exception) -> bool:
    """Storage or database trouble that has nothing to do with the file. A
    missing object is the file's own problem."""
    if isinstance(err, ClientError):
        return err.response["Error"]["Code"] not in ("404", "NoSuchKey")
    return isinstance(err, (BotoCoreError, Boto3Error, psycopg.Error))


def _sweep() -> dict:
    result = {"marked": 0, "failed": 0, "more": False}
    outages = 0
    # Failures in a row per studio. A studio whose files keep failing (its
    # settings, for example) is left out for this run, the others go on.
    tenant_failures: dict[str, int] = {}
    skip_tenants: set[str] = set()
    end = time.monotonic() + SWEEP_BUDGET_S
    while True:
        rows = watermark_pending(limit=SWEEP_BATCH, max_attempts=MAX_ATTEMPTS,
                                 skip_tenants=sorted(skip_tenants))
        # A PDF is listed twice if one page is missing and another outdated.
        for file_id, tenant_id in dict.fromkeys(rows):
            if tenant_id in skip_tenants:
                continue
            if time.monotonic() >= end:
                result["more"] = True
                return result
            try:
                _mark_file(file_id)
                result["marked"] += 1
                outages = 0
                tenant_failures[tenant_id] = 0
            except SoftTimeLimitExceeded:
                raise
            except Exception as err:
                log.warning("watermark.sweep_file_failed", file_id=file_id,
                            tenant_id=tenant_id, err=str(err))
                result["failed"] += 1
                if _is_outage(err):
                    outages += 1
                    if outages >= SWEEP_MAX_ERRORS:
                        log.warning("watermark.sweep_stopped", errors=outages)
                        return result
                    continue
                failures = tenant_failures.get(tenant_id, 0) + 1
                tenant_failures[tenant_id] = failures
                if failures >= SWEEP_MAX_ERRORS:
                    log.warning("watermark.sweep_tenant_skipped",
                                tenant_id=tenant_id, errors=failures)
                    skip_tenants.add(tenant_id)
        # The list was complete: do not ask again, the query is not free.
        if len(rows) < SWEEP_BATCH:
            return result


def _process(*, file_row: dict, sources: list[tuple[int, str]],
             text: str, image_key: str | None) -> None:
    file_id = file_row["id"]
    with tempfile.TemporaryDirectory(prefix="lumio_wm_") as tmp:
        tmpdir = Path(tmp)
        image_path = _maybe_download_image(image_key, tmpdir) if image_key else None
        for page, source_key in sources:
            _mark_page(
                file_row=file_row, page=page, source_key=source_key,
                text=text, image_path=image_path, tmpdir=tmpdir,
            )
        log.info("watermark.complete", file_id=file_id, pages=len(sources))


def _mark_page(*, file_row: dict, page: int, source_key: str, text: str,
               image_path: Path | None, tmpdir: Path) -> None:
    # One file name per page: libvips caches loads by file name, so a reused
    # name would return the previous page.
    src_path = tmpdir / f"web_{page}.webp"
    download_to_file(source_key, str(src_path))

    img = open_image(src_path, access="sequential")
    # Wir brauchen einen Buffer-Modus für composite — re-load mit
    # `random` Access oder `.copy_memory()`.
    img = img.copy_memory()

    watermarked = _apply_watermark(img=img, text=text, image_path=image_path)

    out_path = tmpdir / f"watermarked_{page}.webp"
    watermarked.write_to_file(f"{out_path}[Q=85,effort=4,strip=true]")

    key = rendition_key(
        file_row["tenant_id"], file_row["gallery_id"], file_row["id"],
        "watermarked", "webp", page=page,
    )
    size_bytes = upload_file(str(out_path), key, "image/webp")
    upsert_rendition(
        file_id=file_row["id"], kind="watermarked",
        storage_key=key, fmt="webp",
        width=watermarked.width, height=watermarked.height,
        size_bytes=size_bytes, page=page, metadata=MARK_METADATA,
    )


def _apply_watermark(*, img, text: str, image_path: Path | None):
    """Komponiert Watermark über das Bild. Bei image_path: PNG-Overlay
    mittig, leicht transparent. Sonst (auch wenn das Logo unbrauchbar ist):
    Text diagonal als wiederholtes Pattern."""
    pyvips = vips()

    # Composite verlangt einen gemeinsamen Farbraum. Die web-Rendition ist
    # i.d.R. srgb, aber Graustufen-/CMYK-Quellen koennen abweichen → hart
    # auf srgb ziehen, sonst scheitert das spaetere composite() mit
    # "no known route from '<x>' to 'srgb'".
    if img.interpretation != "srgb":
        img = img.colourspace("srgb")

    overlay = _load_logo(image_path, img) if image_path else None
    if overlay is not None:
        overlay = _reduce_alpha(overlay, 0.35)

        x = (img.width - overlay.width) // 2
        y = (img.height - overlay.height) // 2
        return img.composite([overlay], "over", x=[x], y=[y])

    # Text-Pattern: ein einzelnes Text-Bild bauen, dann diagonal gekachelt
    # darüberlegen.
    if not text:
        text = "© Lumio"

    # Größe: ca. 4 % der langen Kante
    font_size = max(18, int(max(img.width, img.height) * 0.04))
    # Pango-Markup für Schriftfarbe/Opazität — pyvips/text rendert Alpha
    pango = (
        f'<span foreground="white" font="Sans Bold {font_size}">'
        f'{_escape_pango(text)}'
        '</span>'
    )
    text_img = pyvips.Image.text(
        pango, width=int(font_size * len(text) * 1.6), dpi=72, rgba=True,
    )

    # Pattern: ein Tile bestehend aus [text + Lücke] horizontal und vertikal
    tile_w = text_img.width + font_size * 6
    tile_h = text_img.height + font_size * 4
    # WICHTIG: black() liefert Interpretation "multiband"; composite() mit dem
    # srgb-Text-Bild scheitert dann ("no known route from 'multiband' to
    # 'srgb'"). Daher explizit als srgb (RGB+Alpha) deklarieren.
    tile = pyvips.Image.black(tile_w, tile_h, bands=4).cast("uchar")
    tile = tile.copy(interpretation="srgb")
    # Text in das Tile mittig einbetten
    tile = tile.composite(
        [text_img],
        "over",
        x=[(tile_w - text_img.width) // 2],
        y=[(tile_h - text_img.height) // 2],
    )

    # Tile auf Bildgröße erweitern (kacheln) und rotieren
    pattern = tile.replicate(
        (img.width // tile_w) + 2,
        (img.height // tile_h) + 2,
    )
    # Diagonal-Effekt: 30° rotieren und passend croppen
    pattern = pattern.similarity(angle=-30, background=[0, 0, 0, 0])
    # Auf Bildgröße zentrieren
    cx = (pattern.width - img.width) // 2
    cy = (pattern.height - img.height) // 2
    pattern = pattern.crop(
        max(0, cx), max(0, cy),
        min(img.width, pattern.width),
        min(img.height, pattern.height),
    )
    # Alpha auf ~25 % reduzieren
    pattern = _reduce_alpha(pattern, 0.25)

    return img.composite([pattern], "over")


def _load_logo(path: Path, img):
    """The studio's logo as sRGB with alpha, scaled for `img`, or None if it
    is unusable; the text mark is used then. Decoded completely here: a
    broken file would otherwise only fail while the result is written, or
    leave no mark at all."""
    try:
        logo = open_image(path, access="sequential", fail_on="error")
        # Greyscale, 16-bit and CMYK logos: composite() needs the colour
        # space of the image, and CMYK has a fourth band that is not alpha.
        if logo.interpretation != "srgb":
            logo = logo.colourspace("srgb")
        if not logo.hasalpha():
            logo = logo.bandjoin(255)
        # ~40 % of the image width, never higher than the image
        scale = min(img.width * 0.4 / logo.width, img.height / logo.height)
        logo = logo.resize(scale).copy_memory()
        if logo[3].max() < 1:
            raise ValueError("logo is fully transparent")
        return logo
    except SoftTimeLimitExceeded:
        raise
    except Exception as err:
        log.warning("watermark.logo_unusable", err=str(err))
        return None


def _reduce_alpha(im, factor: float):
    """Multipliziert den Alpha-Kanal eines RGBA-Bildes mit `factor` und
    behaelt die srgb-Interpretation. Nutzt Band-Slicing + Instanz-bandjoin —
    der statische `pyvips.Image.bandjoin([...])`-Aufruf wirft in neueren
    pyvips-Versionen TypeError ("missing argument 'other'")."""
    rgb = im[0:3]
    alpha = im[3] * factor
    return rgb.bandjoin(alpha).copy(interpretation="srgb")


def _escape_pango(s: str) -> str:
    return (s.replace("&", "&amp;")
             .replace("<", "&lt;")
             .replace(">", "&gt;"))


# ---------------------------------------------------------------------------
# Helpers (gehen direkt an die DB, damit Worker autark bleibt)
# ---------------------------------------------------------------------------
def _find_sources(file_id: str) -> list[tuple[int, str]]:
    """(page, storage key) of the clean image per page: web, else preview."""
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT DISTINCT ON (page) page, "storageKey" AS storage_key
            FROM renditions
            WHERE "fileId" = %s AND kind IN ('web', 'preview')
            ORDER BY page, (kind = 'web') DESC
            """,
            (file_id,),
        ).fetchall()
    return [(row["page"], row["storage_key"]) for row in rows]


def _fetch_tenant_watermark(tenant_id: str) -> dict:
    with get_conn() as conn:
        row = conn.execute(
            'SELECT "watermarkImageKey" AS image_key, '
            '"watermarkText" AS text, name AS tenant_name '
            'FROM tenants WHERE id = %s',
            (tenant_id,),
        ).fetchone()
    return row or {"image_key": None, "text": None, "tenant_name": "Lumio"}


def _maybe_download_image(key: str, tmpdir: Path) -> Path | None:
    """Lädt das Watermark-PNG ins lokale Tempdir. Tolerant — bei Fehler None."""
    try:
        local = tmpdir / "watermark.png"
        download_to_file(key, str(local))
        return local
    except Exception as err:
        log.warning("watermark.image_download_failed", err=str(err))
        return None
