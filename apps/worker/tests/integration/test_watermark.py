"""
Integration tests for the watermark: which files get one, and what is
written for multi-page documents. Real Postgres and storage; Celery is not
involved.
"""
from __future__ import annotations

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
        assert abs(minimum - grey) < 12, f"page {page} made from another page"
        assert deviation > 1, f"page {page} carries no mark"


@pytest.mark.integration
def test_video_poster_is_left_alone(db, add_file, s3):
    from tasks.process_watermark import generate_watermark

    file_id = add_file(kind="video", renditions=[("preview", 0, 90)])
    assert generate_watermark.apply(args=[file_id]).get()["status"] == "unsupported"
    assert _marked(db, s3, file_id) == {}
