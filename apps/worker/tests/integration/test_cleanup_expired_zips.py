"""
Integration tests for tasks.cleanup_storage.cleanup_expired_zips against a
real Postgres and object store.

Expired and invalidated ZIPs were never deleted: the rows stayed, and the
objects of a row that was built again lost their only reference. The object
store sets LastModified itself, so the tests move the task's clock instead.
"""
from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest

pytestmark = pytest.mark.integration

DAY = 24 * 3600


@pytest.fixture()
def zips(db, seed_tenant_and_gallery, s3):
    """add(...) creates a ZIP row with its objects; `objects()` lists the
    names that are left, `rows()` the ids."""
    tenant, gallery = (seed_tenant_and_gallery[k] for k in ("tenant_id", "gallery_id"))
    prefix = f"t/{tenant}/downloads/{gallery}/"

    class Zips:
        def put(self, name: str) -> str:
            s3.put_object(Bucket="lumio-test", Key=prefix + name, Body=b"zip")
            return prefix + name

        def add(self, *, status: str = "ready", expires_in_days: float = 7,
                updated_days_ago: float = 0, name: str | None = None,
                parts: tuple[str, ...] = ()) -> str:
            zip_id = str(uuid.uuid4())
            db.execute(
                'INSERT INTO zip_downloads (id, "galleryId", "fileCount", status, '
                '"storageKey", "partCount", "expiresAt", "updatedAt") VALUES '
                "(%s, %s, 1, %s, %s, %s, (NOW() AT TIME ZONE 'UTC') + %s, "
                "(NOW() AT TIME ZONE 'UTC') - %s)",
                (zip_id, gallery, status, self.put(name) if name else None,
                 len(parts), timedelta(days=expires_in_days),
                 timedelta(days=updated_days_ago)),
            )
            for i, part in enumerate(parts, start=1):
                db.execute(
                    'INSERT INTO zip_download_parts ("zipDownloadId", "partIndex", '
                    '"storageKey", "sizeBytes", "fileCount") VALUES (%s, %s, %s, 3, 1)',
                    (zip_id, i, self.put(part)),
                )
            db.commit()
            return zip_id

        def objects(self) -> list[str]:
            page = s3.list_objects_v2(Bucket="lumio-test", Prefix=prefix)
            return sorted(o["Key"].removeprefix(prefix) for o in page.get("Contents", []))

        def rows(self) -> list[str]:
            db.commit()
            return [str(r[0]) for r in db.execute("SELECT id FROM zip_downloads").fetchall()]

    z = Zips()
    z.gallery_prefix = prefix
    return z


def _sweep(monkeypatch, days_later: float = 0, keep_seconds: int = DAY) -> dict:
    from tasks import cleanup_storage
    now = datetime.now(UTC) + timedelta(days=days_later)
    monkeypatch.setattr(cleanup_storage, "_utcnow", lambda: now)
    return cleanup_storage.cleanup_expired_zips(keep_seconds)


def test_expired_zips_are_deleted_with_objects_and_parts(db, zips, monkeypatch):
    zips.add(expires_in_days=1, name="single.zip")
    zips.add(expires_in_days=1, parts=("p1.zip", "p2.zip"))
    valid = zips.add(expires_in_days=7, name="valid.zip")
    valid_parts = zips.add(expires_in_days=7, parts=("v1.zip", "v2.zip"))

    # Expired, but a link handed out at the end is still valid for a day.
    _sweep(monkeypatch, days_later=1.5)
    assert len(zips.rows()) == 4

    _sweep(monkeypatch, days_later=2.5)
    assert sorted(zips.rows()) == sorted([valid, valid_parts])
    assert zips.objects() == ["v1.zip", "v2.zip", "valid.zip"]
    assert db.execute("SELECT COUNT(*) FROM zip_download_parts").fetchone()[0] == 2


def test_invalidated_zips_are_deleted_before_they_expire(zips, monkeypatch):
    zips.add(status="expired", name="old.zip")
    _sweep(monkeypatch, days_later=0.5)
    assert zips.objects() == ["old.zip"]
    _sweep(monkeypatch, days_later=1.5)
    assert zips.rows() == [] and zips.objects() == []


@pytest.mark.parametrize("status", ["pending", "building", "failed", "ready"])
def test_objects_no_row_refers_to_are_deleted(zips, monkeypatch, status):
    """Left behind when the row was built again, or by a crashed worker.
    A ZIP is handed out for 7 days, and the last link works for one more."""
    row = zips.add(status=status, name="current.zip", expires_in_days=30)
    zips.put("replaced.zip")
    _sweep(monkeypatch, days_later=7.9)
    assert "replaced.zip" in zips.objects()
    _sweep(monkeypatch, days_later=8.1)
    assert zips.rows() == [row]
    assert zips.objects() == ["current.zip"]


def test_objects_of_running_builds_are_kept_whatever_the_job_says(zips, monkeypatch):
    zips.add(status="building")
    zips.put("part-of-running-build.zip")
    _sweep(monkeypatch, days_later=0.05, keep_seconds=0)
    assert zips.objects() == ["part-of-running-build.zip"]


def test_a_longer_link_lifetime_is_respected(zips, monkeypatch):
    zips.add(expires_in_days=1, name="a.zip")
    _sweep(monkeypatch, days_later=4, keep_seconds=5 * DAY)
    assert zips.objects() == ["a.zip"]
    _sweep(monkeypatch, days_later=6.5, keep_seconds=5 * DAY)
    assert zips.objects() == []


def test_row_stays_when_its_object_could_not_be_deleted(zips, monkeypatch, s3):
    row = zips.add(status="expired", name="stuck.zip")

    class Broken:
        def __getattr__(self, name):
            return getattr(s3, name)

        def delete_objects(self, **kwargs):
            return {"Errors": [{"Key": o["Key"], "Code": "InternalError"}
                               for o in kwargs["Delete"]["Objects"]]}

    import storage
    with monkeypatch.context() as m:
        m.setattr(storage, "get_s3_client", lambda: Broken())
        assert _sweep(m, days_later=2)["errors"] == 1
        assert zips.rows() == [row]
    _sweep(monkeypatch, days_later=2)
    assert zips.rows() == [] and zips.objects() == []


def test_a_zip_requested_again_during_the_sweep_survives(db, zips, monkeypatch):
    from tasks import cleanup_storage
    row = zips.add(status="expired", name="old.zip")
    real = cleanup_storage.delete_unreferenced

    def request_again(*args):
        result = real(*args)
        db.execute("UPDATE zip_downloads SET status = 'pending', \"storageKey\" = NULL, "
                   "\"updatedAt\" = NOW() + INTERVAL '2 days' WHERE id = %s", (row,))
        db.commit()
        return result

    monkeypatch.setattr(cleanup_storage, "delete_unreferenced", request_again)
    _sweep(monkeypatch, days_later=2)
    assert zips.rows() == [row]


def test_other_folders_and_galleries_are_not_touched(db, zips, monkeypatch, s3):
    zips.add(status="expired", name="old.zip")
    tenant = zips.gallery_prefix.split("/")[1]
    others = [f"t/{tenant}/downloads/{uuid.uuid4()}/x.zip", f"t/{tenant}/g/1/orig/a.jpg"]
    for key in others:
        s3.put_object(Bucket="lumio-test", Key=key, Body=b"x")
    _sweep(monkeypatch, days_later=3)
    left = s3.list_objects_v2(Bucket="lumio-test", Prefix=f"t/{tenant}/")
    assert sorted(o["Key"] for o in left["Contents"]) == sorted(others)


def test_a_dead_row_waits_for_an_object_that_is_still_too_young(zips, monkeypatch):
    """A worker that died late leaves an object younger than its row. With
    the last row of the gallery gone, nothing would ever look for it."""
    row = zips.add(status="expired", updated_days_ago=2)
    zips.put("late.zip")
    for days in (0, 1.5, 7.9):
        _sweep(monkeypatch, days_later=days)
        assert zips.rows() == [row] and zips.objects() == ["late.zip"]
    _sweep(monkeypatch, days_later=8.1)
    assert zips.rows() == [] and zips.objects() == []


@pytest.mark.parametrize("status", ["pending", "ready"])
def test_a_link_from_before_a_new_build_keeps_working(db, zips, monkeypatch, status):
    """The new build reuses the row, so nothing refers to the old object any
    more. A link to it may have been handed out just before that."""
    row = zips.add(name="old.zip", expires_in_days=6)
    db.execute('UPDATE zip_downloads SET status = %s, "storageKey" = NULL, '
               "\"expiresAt\" = NOW() + INTERVAL '12 days' WHERE id = %s", (status, row))
    db.commit()
    _sweep(monkeypatch, days_later=5)  # object 5 days old, link from today
    assert zips.objects() == ["old.zip"]
    _sweep(monkeypatch, days_later=10, keep_seconds=5 * DAY)
    assert zips.objects() == ["old.zip"]
    _sweep(monkeypatch, days_later=10)
    assert zips.rows() == [row] and zips.objects() == []
