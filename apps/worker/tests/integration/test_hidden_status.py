"""Processing a hidden file must not make it visible to customers."""
from __future__ import annotations

import uuid

import pytest


@pytest.mark.integration
@pytest.mark.parametrize("before, ready, failed", [
    ("processing", "ready", "failed"),
    ("hidden", "hidden", "hidden"),
])
def test_hidden_file_stays_hidden(db, seed_tenant_and_gallery, before, ready, failed):
    from db import mark_file_failed, mark_file_ready

    file_id = str(uuid.uuid4())

    def status(value=None) -> str:
        if value:
            db.execute("UPDATE files SET status = %s WHERE id = %s", (value, file_id))
        db.commit()
        return db.execute("SELECT status FROM files WHERE id = %s",
                          (file_id,)).fetchone()[0]

    db.execute(
        """
        INSERT INTO files (id, "galleryId", "originalFilename", "storageKey",
                           "mimeType", "sizeBytes", kind, status)
        VALUES (%s, %s, 'x', 'x', 'x', 1, 'image', %s)
        """,
        (file_id, seed_tenant_and_gallery["gallery_id"], before),
    )
    db.commit()

    assert mark_file_ready(file_id, 1, 1) == ready
    assert status() == ready
    status(before)
    assert mark_file_ready(file_id, 1, 1, original_md5="0" * 32) == ready
    assert status() == ready
    # A failed first try must not turn into "ready" on the retry either.
    status(before)
    assert mark_file_failed(file_id, "boom") == failed
    assert status() == failed


@pytest.mark.integration
def test_a_deleted_file_has_no_status(db):
    from db import mark_file_failed, mark_file_ready

    gone = str(uuid.uuid4())
    assert mark_file_ready(gone, 1, 1) is None
    assert mark_file_failed(gone, "boom") is None
