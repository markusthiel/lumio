"""
Integration tests for the ZIP build life cycle (tasks.build_zip) against a
real Postgres and object store.

A ZIP row is reused: when a file is hidden or deleted the API sets the row
to 'expired', and the next request sets it back to 'pending' and queues a
second job. A build that was already running must then never publish its
outdated content, and must not leave its objects behind.

The Celery task runs in-process through apply(), including its retry.
"""
from __future__ import annotations

import io
import uuid
import zipfile

import pytest

pytestmark = pytest.mark.integration


@pytest.fixture()
def gallery(db, seed_tenant_and_gallery, s3):
    """A gallery with two photos and one ZIP row in status 'pending'."""
    ids = dict(seed_tenant_and_gallery)
    ids["files"] = []
    for name in ("a.jpg", "b.jpg"):
        file_id = str(uuid.uuid4())
        key = f"t/{ids['tenant_id']}/g/{ids['gallery_id']}/orig/{file_id}/{name}"
        s3.put_object(Bucket="lumio-test", Key=key, Body=name.encode())
        db.execute(
            'INSERT INTO files (id, "galleryId", "originalFilename", "storageKey", '
            '"mimeType", "sizeBytes", kind, status) '
            "VALUES (%s, %s, %s, %s, 'image/jpeg', 5, 'image', 'ready')",
            (file_id, ids["gallery_id"], name, key),
        )
        ids["files"].append(file_id)
    ids["zip_id"] = str(uuid.uuid4())
    db.execute(
        'INSERT INTO zip_downloads (id, "galleryId", "fileCount", "expiresAt") '
        "VALUES (%s, %s, 0, NOW() + INTERVAL '7 days')",
        (ids["zip_id"], ids["gallery_id"]),
    )
    db.commit()
    return ids


def _row(db, ids) -> dict:
    db.commit()
    cur = db.execute(
        'SELECT status, "storageKey", "partCount" FROM zip_downloads WHERE id = %s',
        (ids["zip_id"],),
    )
    status, key, parts = cur.fetchone()
    return {"status": status, "key": key, "parts": parts}


def _set(db, ids, status: str, **cols) -> None:
    db.execute("UPDATE zip_downloads SET status = %s WHERE id = %s", (status, ids["zip_id"]))
    for name, value in cols.items():
        db.execute(f'UPDATE zip_downloads SET "{name}" = %s WHERE id = %s', (value, ids["zip_id"]))
    db.commit()


def _objects(s3, ids) -> list[str]:
    page = s3.list_objects_v2(
        Bucket="lumio-test", Prefix=f"t/{ids['tenant_id']}/downloads/{ids['gallery_id']}/")
    return [o["Key"] for o in page.get("Contents", [])]


def _names(s3, key: str) -> list[str]:
    body = s3.get_object(Bucket="lumio-test", Key=key)["Body"].read()
    with zipfile.ZipFile(io.BytesIO(body)) as zf:
        return sorted(zf.namelist())


def _build(ids, task_id: str | None = None, cap: int = 1000) -> None:
    from tasks.build_zip import build_zip
    build_zip.apply(
        args=[ids["zip_id"], ids["tenant_id"], ids["gallery_id"], None, "all", "original", cap],
        task_id=task_id or str(uuid.uuid4()),
    )


def _during_build(monkeypatch, action) -> list[int]:
    """Runs `action` once, right after the first archive was uploaded."""
    from tasks import build_zip
    real = build_zip._pack_and_upload
    calls: list[int] = []

    def pack(*args):
        result = real(*args)
        calls.append(1)
        if len(calls) == 1:
            action()
        return result

    monkeypatch.setattr(build_zip, "_pack_and_upload", pack)
    return calls


CAPS = pytest.mark.parametrize("cap", [1000, 5], ids=["single", "multi-part"])


@CAPS
def test_build_publishes_the_zip(db, s3, gallery, cap):
    _build(gallery, cap=cap)
    row = _row(db, gallery)
    assert row["status"] == "ready"
    assert row["parts"] == (0 if cap == 1000 else 2)
    assert len(_objects(s3, gallery)) == (1 if cap == 1000 else 2)


@CAPS
def test_invalidated_while_building_never_becomes_ready(db, s3, gallery, monkeypatch, cap):
    _during_build(monkeypatch, lambda: _set(db, gallery, "expired"))
    _build(gallery, cap=cap)
    assert _row(db, gallery)["status"] == "expired"
    assert _objects(s3, gallery) == []


@CAPS
def test_requested_again_while_building_waits_for_the_new_build(db, s3, gallery, monkeypatch, cap):
    def hide_and_request_again():
        db.execute("UPDATE files SET \"publicVisibility\" = 'rejected' WHERE id = %s",
                   (gallery["files"][0],))
        _set(db, gallery, "expired")
        _set(db, gallery, "pending")

    _during_build(monkeypatch, hide_and_request_again)
    _build(gallery, cap=cap)
    assert _row(db, gallery)["status"] == "pending"
    assert _objects(s3, gallery) == []

    _build(gallery, cap=1000)
    row = _row(db, gallery)
    assert row["status"] == "ready"
    assert _names(s3, row["key"]) == ["b.jpg"]


def test_the_older_of_two_running_builds_loses(db, s3, gallery, monkeypatch):
    def hide_and_build_again():
        db.execute("UPDATE files SET \"publicVisibility\" = 'rejected' WHERE id = %s",
                   (gallery["files"][0],))
        _set(db, gallery, "pending")
        _build(gallery)

    _during_build(monkeypatch, hide_and_build_again)
    _build(gallery)
    row = _row(db, gallery)
    assert row["status"] == "ready"
    assert _names(s3, row["key"]) == ["b.jpg"]
    assert _objects(s3, gallery) == [row["key"]]


def test_a_job_for_an_invalidated_or_finished_row_does_nothing(db, s3, gallery):
    _set(db, gallery, "expired")
    _build(gallery)
    assert _row(db, gallery)["status"] == "expired"

    _set(db, gallery, "pending")
    _build(gallery)
    first = _row(db, gallery)
    _build(gallery)
    assert _row(db, gallery) == first
    assert _objects(s3, gallery) == [first["key"]]


def _fail_first(monkeypatch, then=lambda: None) -> list[int]:
    from tasks import build_zip
    real = build_zip._pack_and_upload
    calls: list[int] = []

    def pack(*args):
        calls.append(1)
        if len(calls) == 1:
            then()
            raise RuntimeError("storage hiccup")
        return real(*args)

    monkeypatch.setattr(build_zip, "_pack_and_upload", pack)
    return calls


def test_celery_retry_after_a_failure_still_works(db, s3, gallery, monkeypatch):
    calls = _fail_first(monkeypatch)
    _build(gallery)
    assert len(calls) == 2
    assert _row(db, gallery)["status"] == "ready"


def test_a_failing_build_leaves_an_invalidated_row_alone(db, gallery, monkeypatch):
    calls = _fail_first(monkeypatch, then=lambda: _set(db, gallery, "expired"))
    _build(gallery)
    assert len(calls) == 1
    assert _row(db, gallery)["status"] == "expired"


def test_a_failing_multi_part_build_removes_its_finished_parts(db, s3, gallery, monkeypatch):
    from tasks import build_zip
    real = build_zip._pack_and_upload
    calls: list[int] = []

    def pack(*args):
        calls.append(1)
        if len(calls) % 2 == 0:
            raise RuntimeError("storage hiccup")
        return real(*args)

    monkeypatch.setattr(build_zip, "_pack_and_upload", pack)
    _build(gallery, cap=5)
    assert _row(db, gallery)["status"] == "failed"
    assert _objects(s3, gallery) == []


@pytest.mark.parametrize("same_task", [True, False])
def test_redelivery_after_a_lost_worker(db, gallery, same_task):
    # The broker hands the same task out again; the row still says building.
    # A different job must not take over a build that is running.
    _set(db, gallery, "building", buildToken="task-1:run-1")
    _build(gallery, task_id="task-1" if same_task else "task-2")
    assert _row(db, gallery)["status"] == ("ready" if same_task else "building")


@pytest.mark.parametrize("status", ["building", "failed"])
def test_build_started_by_an_older_worker_version_can_be_resumed(db, gallery, status):
    _set(db, gallery, status)
    _build(gallery)
    assert _row(db, gallery)["status"] == "ready"


def test_gallery_deleted_while_building_leaves_no_object(db, s3, gallery, monkeypatch):
    def delete_gallery():
        db.execute("DELETE FROM galleries WHERE id = %s", (gallery["gallery_id"],))
        db.commit()

    _during_build(monkeypatch, delete_gallery)
    _build(gallery)
    assert _objects(s3, gallery) == []


class _Outage:
    """Lets the worker's next `failures` database connections fail, after
    `skip` that work."""

    def __init__(self, monkeypatch, failures: int, skip: int = 0) -> None:
        import psycopg

        from tasks import build_zip
        real = build_zip.get_conn
        self.calls = 0

        def get_conn():
            self.calls += 1
            if skip < self.calls <= skip + failures:
                raise psycopg.OperationalError("connection refused")
            return real()

        monkeypatch.setattr(build_zip, "get_conn", get_conn)


def test_a_database_outage_does_not_lose_the_job(db, s3, gallery, monkeypatch):
    _Outage(monkeypatch, failures=3)
    _build(gallery)
    assert _row(db, gallery)["status"] == "ready"


def test_the_job_outlives_a_long_outage(db, s3, gallery, monkeypatch):
    """More failures than the quick retries: neither taking the row nor
    marking it as failed is possible meanwhile."""
    _Outage(monkeypatch, failures=20)
    _build(gallery)
    assert _row(db, gallery)["status"] == "ready"


def test_a_worker_newer_than_the_database_does_not_block_the_zip(db, s3, gallery):
    """Started before the API has added the column: the row must be free for
    a new request, not wait 24 hours."""
    db.execute('ALTER TABLE zip_downloads DROP COLUMN "buildToken"')
    db.commit()
    try:
        _build(gallery)
        assert _row(db, gallery)["status"] == "failed"
    finally:
        db.rollback()
        db.execute('ALTER TABLE zip_downloads ADD COLUMN "buildToken" TEXT')
        db.commit()


def test_an_outage_while_reporting_a_failure_is_survived(db, s3, gallery, monkeypatch):
    """Otherwise the row would stay 'building' with nobody working on it."""
    from tasks import build_zip
    real = build_zip._build
    outage = []

    def broken_once(**kwargs):
        if not outage:
            outage.append(_Outage(monkeypatch, failures=1))
            raise RuntimeError("storage gone")
        return real(**kwargs)

    monkeypatch.setattr(build_zip, "_build", broken_once)
    _build(gallery)
    assert _row(db, gallery)["status"] == "ready"
