"""
Integration tests for the watermark: which files get one, and what is
written for multi-page documents. Real Postgres and storage; Celery is not
involved.
"""
from __future__ import annotations

import io
import uuid

import pytest


@pytest.fixture
def add_file(db, seed_tenant_and_gallery, s3):
    """Inserts a file with the given clean renditions: (kind, page, grey)."""
    tenant_id = seed_tenant_and_gallery["tenant_id"]
    gallery_id = seed_tenant_and_gallery["gallery_id"]

    def _add(renditions=(("preview", 0, 90), ("web", 0, 90)), kind="image",
             status="ready") -> str:
        pyvips = pytest.importorskip("pyvips")
        file_id = str(uuid.uuid4())
        db.execute(
            """
            INSERT INTO files (id, "galleryId", "originalFilename", "storageKey",
                               "mimeType", "sizeBytes", kind, status, "updatedAt")
            VALUES (%s, %s, 'x', 'x', 'x', 1, %s, %s, NOW() - interval '1 day')
            """,
            (file_id, gallery_id, kind, status),
        )
        for rkind, page, grey in renditions:
            key = f"t/{tenant_id}/g/{gallery_id}/r/{file_id}/{rkind}_p{page}.webp"
            img = (pyvips.Image.black(600, 400, bands=3) + grey).cast("uchar")
            s3.put_object(Bucket="lumio-test", Key=key,
                          Body=img.copy(interpretation="srgb").webpsave_buffer())
            db.execute(
                """
                INSERT INTO renditions
                    ("fileId", kind, page, "storageKey", format, "sizeBytes")
                VALUES (%s, %s, %s, %s, 'webp', 1)
                """,
                (file_id, rkind, page, key),
            )
        db.commit()
        return file_id

    return _add


def _marked(db, s3, file_id) -> dict[int, tuple[float, float]]:
    """page -> (minimum, deviation) of the stored marked image."""
    import pyvips

    db.commit()  # new snapshot
    out = {}
    for page, key in db.execute(
        'SELECT page, "storageKey" FROM renditions '
        "WHERE \"fileId\" = %s AND kind = 'watermarked' ORDER BY page",
        (file_id,),
    ).fetchall():
        body = s3.get_object(Bucket="lumio-test", Key=key)["Body"].read()
        img = pyvips.Image.new_from_buffer(body, "")
        out[page] = (img.min(), img.deviate())
    return out


@pytest.mark.integration
def test_flag_of_own_gallery_and_of_linking_collection(
    db, add_file, seed_tenant_and_gallery
):
    from db import watermark_wanted

    own = seed_tenant_and_gallery["gallery_id"]
    collection = str(uuid.uuid4())
    db.execute(
        'INSERT INTO galleries (id, "tenantId", slug, title, "watermarkEnabled") '
        "VALUES (%s, %s, 'c', 'C', TRUE)",
        (collection, seed_tenant_and_gallery["tenant_id"]),
    )
    file_id = add_file(renditions=())
    assert watermark_wanted(file_id) is False

    db.execute('INSERT INTO gallery_file_links ("galleryId", "fileId") VALUES (%s, %s)',
               (collection, file_id))
    db.commit()
    assert watermark_wanted(file_id) is True

    db.execute("DELETE FROM gallery_file_links")
    db.execute('UPDATE galleries SET "watermarkEnabled" = TRUE WHERE id = %s', (own,))
    db.commit()
    assert watermark_wanted(file_id) is True


@pytest.mark.integration
def test_every_pdf_page_is_marked_from_its_own_page(db, add_file, s3):
    from tasks.process_watermark import generate_watermark

    # Page 2 has no web version: its preview is what the gallery would show.
    file_id = add_file(kind="pdf", renditions=[
        ("web", 1, 120), ("preview", 1, 120), ("web", 0, 60),
        ("preview", 0, 60), ("preview", 2, 180),
    ])
    assert generate_watermark.apply(args=[file_id]).get()["status"] == "ready"

    marked = _marked(db, s3, file_id)
    assert sorted(marked) == [0, 1, 2]
    for page, grey in ((0, 60), (1, 120), (2, 180)):
        minimum, deviation = marked[page]
        # The pages are 60 levels apart; edges of the mark and WebP move the
        # minimum a little, by how much depends on the libvips version.
        assert abs(minimum - grey) < 25, f"page {page} made from another page"
        assert deviation > 1, f"page {page} carries no mark"


def _logo(mode: str) -> bytes:
    """A logo in the given Pillow mode that differs clearly from grey 90."""
    from PIL import Image

    white = {"1": 1, "L": 255, "LA": (255, 255), "I;16": 65535,
             "RGB": (255, 255, 255), "RGBA": (255, 255, 255, 255),
             "P": 0, "CMYK": (0, 0, 0, 0)}[mode]
    img = Image.new(mode, (300, 200), white)
    if mode == "P":
        img.putpalette([255, 255, 255])
    out = io.BytesIO()
    img.save(out, "JPEG" if mode == "CMYK" else "PNG")
    return out.getvalue()


def _use_logo(db, s3, body: bytes, ext: str = "png") -> None:
    key = f"logo-{uuid.uuid4()}.{ext}"
    s3.put_object(Bucket="lumio-test", Key=key, Body=body)
    db.execute('UPDATE tenants SET "watermarkImageKey" = %s', (key,))
    db.commit()


def _visible_mark(db, s3, file_id, page=0) -> tuple[float, float]:
    """Mean difference to the unmarked grey 90: (centre, corner). The logo
    sits in the centre only, the text pattern covers everything."""
    import pyvips

    db.commit()
    key = db.execute(
        'SELECT "storageKey" FROM renditions WHERE "fileId" = %s '
        "AND kind = 'watermarked' AND page = %s", (file_id, page)).fetchone()[0]
    body = s3.get_object(Bucket="lumio-test", Key=key)["Body"].read()
    diff = (pyvips.Image.new_from_buffer(body, "") - 90).abs()
    return diff.crop(250, 150, 100, 100).avg(), diff.crop(0, 0, 100, 400).max()


@pytest.mark.integration
@pytest.mark.parametrize("mode", ["1", "L", "LA", "I;16", "P", "RGB", "RGBA", "CMYK"])
def test_logo_of_any_colour_type_leaves_a_visible_mark(db, add_file, s3, mode):
    from tasks.process_watermark import generate_watermark

    _use_logo(db, s3, _logo(mode), "jpg" if mode == "CMYK" else "png")
    file_id = add_file(kind="pdf", renditions=[("web", 0, 90), ("web", 1, 90)])
    result = generate_watermark.apply(args=[file_id], throw=False).result
    assert result == {"file_id": file_id, "status": "ready"}
    for page in (0, 1):
        centre, corner = _visible_mark(db, s3, file_id, page)
        assert centre > 30  # white at 35 % on grey 90
        assert corner < 5   # the logo, not the text pattern


@pytest.mark.integration
@pytest.mark.parametrize("broken", ["garbage", "truncated", "transparent"])
def test_unreadable_logo_falls_back_to_the_text(db, add_file, s3, broken):
    import os

    from PIL import Image

    from tasks.process_watermark import generate_watermark

    noise = io.BytesIO()
    Image.frombytes("RGB", (300, 200), os.urandom(180_000)).save(noise, "PNG")
    clear = io.BytesIO()
    Image.new("RGBA", (300, 200), (255, 255, 255, 0)).save(clear, "PNG")
    _use_logo(db, s3, {
        "garbage": b"not an image",
        "truncated": noise.getvalue()[:2000],
        "transparent": clear.getvalue(),
    }[broken])
    file_id = add_file()
    result = generate_watermark.apply(args=[file_id], throw=False).result
    assert result == {"file_id": file_id, "status": "ready"}
    assert _visible_mark(db, s3, file_id)[1] > 15


@pytest.mark.integration
@pytest.mark.parametrize("text", ["   ", " \n\t\n"])
def test_blank_text_falls_back_to_the_studio_name(db, add_file, s3, text):
    from tasks.process_watermark import generate_watermark

    db.execute('UPDATE tenants SET "watermarkText" = %s', (text,))
    file_id = add_file()
    result = generate_watermark.apply(args=[file_id], throw=False).result
    assert result == {"file_id": file_id, "status": "ready"}
    assert _visible_mark(db, s3, file_id)[1] > 15


@pytest.mark.integration
def test_video_poster_is_left_alone(db, add_file, s3):
    from tasks.process_watermark import generate_watermark

    file_id = add_file(kind="video", renditions=[("preview", 0, 90)])
    assert generate_watermark.apply(args=[file_id]).get()["status"] == "unsupported"
    assert _marked(db, s3, file_id) == {}


# --- sweep: ready files whose marked version is missing ---------------------


@pytest.fixture(autouse=True)
def no_broker(monkeypatch):
    import tasks.process_watermark as pw

    monkeypatch.setattr(pw, "sweep_started", lambda: None, raising=False)
    monkeypatch.setattr(pw, "queue_sweep", lambda: None, raising=False)


@pytest.fixture
def watermark_on(db, seed_tenant_and_gallery):
    db.execute('UPDATE galleries SET "watermarkEnabled" = TRUE')
    db.commit()


def _pending(skip_tenants=()) -> list[str]:
    from db import watermark_pending

    rows = watermark_pending(limit=50, max_attempts=5, skip_tenants=skip_tenants)
    return [file_id for file_id, _tenant in rows]


def _attempts(db, file_id, attempts: int, hours_ago: float) -> None:
    db.execute(
        'UPDATE files SET "watermarkAttempts" = %s, '
        "\"watermarkAttemptedAt\" = NOW() - %s * interval '1 hour' WHERE id = %s",
        (attempts, hours_ago, file_id),
    )
    db.commit()


@pytest.mark.integration
def test_pending_finds_incomplete_files_only(db, add_file, watermark_on):
    from db import watermark_pending

    clean = add_file()
    done = add_file(renditions=[("web", 0, 90), ("watermarked", 0, 90)])
    half_pdf = add_file(kind="pdf", renditions=[
        ("web", 0, 90), ("web", 1, 90), ("watermarked", 0, 90)])
    hidden = add_file(status="hidden")
    add_file(kind="video", renditions=[("preview", 0, 90)])
    add_file(status="processing")
    add_file(renditions=())  # nothing to mark
    rejected = add_file()
    fresh = add_file()  # its own job is most likely still queued
    db.execute("UPDATE files SET \"publicVisibility\" = 'rejected' WHERE id = %s",
               (rejected,))
    db.execute('UPDATE files SET "updatedAt" = NOW() WHERE id = %s', (fresh,))
    db.commit()

    found = _pending()
    assert set(found) == {clean, half_pdf, hidden}
    assert done not in found
    assert len(watermark_pending(limit=2, max_attempts=5, skip_tenants=[])) == 2


@pytest.mark.integration
def test_pending_covers_collections_and_skips_the_rest(
    db, add_file, seed_tenant_and_gallery
):
    linked, _unlinked = add_file(), add_file()
    tenant_id = seed_tenant_and_gallery["tenant_id"]
    db.execute(
        'INSERT INTO galleries (id, "tenantId", slug, title, "watermarkEnabled") '
        "VALUES (gen_random_uuid(), %s, 'c', 'C', TRUE)", (tenant_id,))
    db.execute(
        'INSERT INTO gallery_file_links ("galleryId", "fileId") '
        "SELECT id, %s FROM galleries WHERE slug = 'c'", (linked,))
    db.commit()
    assert _pending() == [linked]
    assert _pending(skip_tenants=[tenant_id]) == []

    # The archive job is removing the versions of this studio.
    db.execute('INSERT INTO billing_subscriptions VALUES (%s, NOW())', (tenant_id,))
    db.commit()
    assert _pending() == []


@pytest.mark.integration
def test_pending_waits_longer_after_each_attempt_and_gives_up(
    db, add_file, watermark_on
):
    file_id = add_file()
    for attempts, hours_ago, due in [
        (1, 0.5, False), (1, 1.5, True), (2, 3, False), (2, 5, True),
        (4, 60, False), (4, 70, True), (5, 10_000, False),
    ]:
        _attempts(db, file_id, attempts, hours_ago)
        found = _pending()
        assert (found == [file_id]) is due, (attempts, hours_ago)


@pytest.mark.integration
def test_sweep_marks_the_backlog_and_counts_broken_files(
    db, add_file, watermark_on, s3
):
    from tasks.process_watermark import sweep_watermarks

    good = [add_file() for _ in range(3)]
    _attempts(db, good[0], 1, 5)
    broken = add_file()
    db.execute("UPDATE renditions SET \"storageKey\" = 'missing' WHERE \"fileId\" = %s",
               (broken,))
    db.commit()

    result = sweep_watermarks.apply().get()
    assert (result["marked"], result["failed"]) == (3, 1)
    assert all(list(_marked(db, s3, f)) == [0] for f in good)
    counts = dict(db.execute(
        'SELECT id::text, "watermarkAttempts" FROM files').fetchall())
    assert counts == {broken: 1, **dict.fromkeys(good, 0)}

    # The broken file has to wait now, so the next run has nothing to do.
    assert sweep_watermarks.apply().get()["failed"] == 0


@pytest.mark.integration
def test_only_one_sweep_at_a_time(db, add_file, watermark_on):
    from db import try_lock
    from tasks.process_watermark import SWEEP_LOCK, sweep_watermarks

    add_file()
    with try_lock(SWEEP_LOCK) as locked:
        assert locked
        assert sweep_watermarks.apply().get() == {"status": "already_running"}
    assert sweep_watermarks.apply().get()["marked"] == 1


@pytest.mark.integration
def test_marks_made_with_a_jpeg_logo_are_renewed_once(db, add_file, watermark_on, s3):
    """Marks from before the version was stored: a CMYK logo (only JPEG can
    be CMYK) left the image unmarked. PNG logos and text were fine."""
    from tasks.process_watermark import sweep_watermarks

    file_id = add_file(renditions=[("web", 0, 90), ("watermarked", 0, 90)])
    _use_logo(db, s3, _logo("RGBA"), "png")
    assert _pending() == []

    _use_logo(db, s3, _logo("CMYK"), "jpg")
    assert _pending() == [file_id]
    assert sweep_watermarks.apply().get()["marked"] == 1
    assert _visible_mark(db, s3, file_id)[0] > 30
    assert _pending() == []
