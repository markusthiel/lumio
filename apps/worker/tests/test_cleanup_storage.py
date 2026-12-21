"""
Tests for tasks.cleanup_storage.cleanup_tenant / cleanup_gallery against an
in-memory S3 fake (no Docker).

- cleanup_tenant removes everything under t/<tenantId>/ — including old
  object versions and delete markers on a versioned bucket, which would
  otherwise keep full copies of every original — and nothing outside it.
- cleanup_gallery removes the gallery's originals/renditions (HLS too),
  its ZIP cache and its gallery assets (t/<t>/galleries/<g>/).
- Ids must be UUIDs: an empty or malformed id would widen the prefix.
- Partial delete errors must fail the task (so Celery retries) instead of
  reporting success while objects remain.
- Neither task deletes anything while the tenant / gallery row still
  exists in the database: the job is queued before the API deletes the
  row, and that delete can fail or be cancelled. The task waits (Celery
  retry with a delay) and gives up without deleting after the last retry.
- cleanup_gallery leaves old versions alone: the super-admin recovery of
  deleted galleries reads them until the bucket's lifecycle expires them.
- On a bucket that was never versioned no version listing is attempted and
  nothing is logged as a warning.
"""
from __future__ import annotations

import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")

from botocore.exceptions import ClientError

import storage
from tasks import cleanup_storage

TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b"
OTHER = "9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b"
GALLERY = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d"


class FakeS3:
    """Tiny versioned bucket: key -> list of versions (oldest first).
    A version is {"VersionId", "marker"}; the latest decides visibility."""

    def __init__(self, *, versioning: bool = True, versions_api: bool = True,
                 fail_keys: set[str] | None = None, page_size: int = 2,
                 deny_list_versions: bool = False,
                 deny_get_versioning: bool = False) -> None:
        self.versioning = versioning
        self.versions_api = versions_api
        self.deny_list_versions = deny_list_versions
        self.deny_get_versioning = deny_get_versioning
        self.version_listings = 0
        self.fail_keys = fail_keys or set()
        self.page_size = page_size
        self.store: dict[str, list[dict]] = {}
        self._n = 0

    def put(self, key: str) -> None:
        self._n += 1
        vid = f"v{self._n}" if self.versioning else "null"
        if not self.versioning:
            self.store[key] = []
        self.store.setdefault(key, []).append({"VersionId": vid, "marker": False})

    def current_keys(self) -> list[str]:
        return sorted(k for k, vs in self.store.items() if vs and not vs[-1]["marker"])

    def all_keys(self) -> list[str]:
        return sorted(k for k, vs in self.store.items() if vs)

    # --- boto3 surface -------------------------------------------------
    def list_objects_v2(self, Bucket, Prefix, MaxKeys=1000, ContinuationToken=None):
        # Like S3, the continuation token marks the last key returned, so
        # deleting listed keys does not shift the next page.
        keys = [k for k in self.current_keys() if k.startswith(Prefix)
                and (ContinuationToken is None or k > ContinuationToken)]
        page = keys[:self.page_size]
        truncated = len(keys) > self.page_size
        out = {"Contents": [{"Key": k} for k in page], "IsTruncated": truncated}
        if truncated:
            out["NextContinuationToken"] = page[-1]
        return out

    def get_bucket_versioning(self, Bucket):
        if not self.versions_api:
            raise ClientError({"Error": {"Code": "NotImplemented"}}, "GetBucketVersioning")
        if self.deny_get_versioning:
            raise ClientError({"Error": {"Code": "AccessDenied"}}, "GetBucketVersioning")
        # A bucket that never had versioning enabled has no Status at all.
        return {"Status": "Enabled"} if self.versioning else {}

    def list_object_versions(self, Bucket, Prefix, MaxKeys=1000,
                             KeyMarker=None, VersionIdMarker=None):
        self.version_listings += 1
        if not self.versions_api:
            raise ClientError({"Error": {"Code": "NotImplemented"}}, "ListObjectVersions")
        if self.deny_list_versions:
            raise ClientError({"Error": {"Code": "AccessDenied"}}, "ListObjectVersions")
        entries = [(k, v) for k in sorted(self.store) if k.startswith(Prefix)
                   and (KeyMarker is None or k > KeyMarker)
                   for v in self.store[k]]
        page = entries[:self.page_size]
        truncated = len(entries) > self.page_size
        out = {
            "Versions": [{"Key": k, "VersionId": v["VersionId"]} for k, v in page if not v["marker"]],
            "DeleteMarkers": [{"Key": k, "VersionId": v["VersionId"]} for k, v in page if v["marker"]],
            "IsTruncated": truncated,
        }
        if truncated:
            out["NextKeyMarker"] = page[-1][0]
            out["NextVersionIdMarker"] = page[-1][1]["VersionId"]
        return out

    def delete_objects(self, Bucket, Delete):
        errors = []
        for obj in Delete["Objects"]:
            key = obj["Key"]
            if key in self.fail_keys:
                errors.append({"Key": key, "Code": "InternalError"})
                continue
            vid = obj.get("VersionId")
            if vid is not None:
                self.store[key] = [v for v in self.store.get(key, []) if v["VersionId"] != vid]
            elif self.versioning:
                self._n += 1
                self.store.setdefault(key, []).append({"VersionId": f"m{self._n}", "marker": True})
            else:
                self.store[key] = []
        return {"Errors": errors} if errors else {}


class FakeDb:
    """Stands in for the existence check: ids of rows that still exist."""

    def __init__(self) -> None:
        self.rows: set[tuple[str, str]] = set()
        self.fail = False

    def row_exists(self, table: str, row_id: str) -> bool:
        if self.fail:
            raise RuntimeError("db down")
        return (table, row_id) in self.rows


@pytest.fixture()
def db(monkeypatch):
    fake = FakeDb()
    monkeypatch.setattr(cleanup_storage, "_row_exists", fake.row_exists)
    return fake


@pytest.fixture()
def s3(monkeypatch, db):
    fake = FakeS3()
    monkeypatch.setattr(storage, "get_s3_client", lambda: fake)
    monkeypatch.setattr(storage, "get_bucket", lambda: "bucket")
    return fake


def _use(monkeypatch, fake: FakeS3) -> FakeS3:
    monkeypatch.setattr(storage, "get_s3_client", lambda: fake)
    monkeypatch.setattr(storage, "get_bucket", lambda: "bucket")
    return fake


class RetryCalled(Exception):
    pass


@pytest.fixture()
def retries(monkeypatch):
    """Records self.retry(...) calls of both tasks instead of retrying."""
    seen: list[dict] = []

    def fake_retry(**kwargs):
        seen.append(kwargs)
        raise RetryCalled()

    for task in (cleanup_storage.cleanup_tenant, cleanup_storage.cleanup_gallery):
        monkeypatch.setattr(task, "retry", fake_retry)
    return seen


def _seed_tenant(fake: FakeS3, tenant: str) -> None:
    for key in [
        f"t/{tenant}/g/{GALLERY}/orig/f1/IMG_1.jpg",
        f"t/{tenant}/g/{GALLERY}/r/f1/thumb.webp",
        f"t/{tenant}/g/{GALLERY}/r/f2/hls/seg_000.ts",
        f"t/{tenant}/downloads/{GALLERY}/all_1.zip",
        f"t/{tenant}/exports/e1/gallery.zip",
        f"t/{tenant}/galleries/{GALLERY}/assets/cover-ab.jpg",
        f"t/{tenant}/brand/b1/logo.png",
        f"t/{tenant}/appearance/login.jpg",
        f"t/{tenant}/pages/p1/assets/hero-cd.jpg",
        f"t/{tenant}/watermark.png",
    ]:
        fake.put(key)


def test_cleanup_tenant_removes_whole_prefix_with_all_versions(s3):
    _seed_tenant(s3, TENANT)
    _seed_tenant(s3, OTHER)
    s3.put(f"t/{TENANT}/g/{GALLERY}/orig/f1/IMG_1.jpg")  # second version
    result = cleanup_storage.cleanup_tenant.run(TENANT)
    assert [k for k in s3.all_keys() if k.startswith(f"t/{TENANT}/")] == []
    assert len(s3.all_keys()) == 10  # the other tenant is untouched
    assert result["errors"] == 0


def test_cleanup_tenant_on_unversioned_store_without_versions_api(monkeypatch, db):
    fake = _use(monkeypatch, FakeS3(versioning=False, versions_api=False))
    _seed_tenant(fake, TENANT)
    cleanup_storage.cleanup_tenant.run(TENANT)
    assert fake.current_keys() == []


def test_cleanup_tenant_is_idempotent(s3):
    _seed_tenant(s3, TENANT)
    cleanup_storage.cleanup_tenant.run(TENANT)
    again = cleanup_storage.cleanup_tenant.run(TENANT)
    assert again["deleted"] == 0
    assert again["errors"] == 0


@pytest.mark.parametrize("bad", ["", " ", "abc", "..", f"{TENANT}/", f"{TENANT}/x", "*", None])
def test_cleanup_tenant_refuses_malformed_ids(s3, bad):
    _seed_tenant(s3, TENANT)
    with pytest.raises(ValueError):
        cleanup_storage.cleanup_tenant.run(bad)
    assert len(s3.all_keys()) == 10


def test_cleanup_tenant_fails_when_objects_could_not_be_deleted(s3):
    _seed_tenant(s3, TENANT)
    s3.fail_keys = {f"t/{TENANT}/watermark.png"}
    with pytest.raises(RuntimeError):
        cleanup_storage.cleanup_tenant.run(TENANT)


def test_cleanup_gallery_removes_assets_zip_cache_and_hls(s3):
    _seed_tenant(s3, TENANT)
    cleanup_storage.cleanup_gallery.run(TENANT, GALLERY)
    left = s3.current_keys()
    assert not [k for k in left if GALLERY in k]
    # studio-wide objects of the tenant stay
    assert f"t/{TENANT}/brand/b1/logo.png" in left
    assert f"t/{TENANT}/exports/e1/gallery.zip" in left


@pytest.mark.parametrize("tenant,gallery", [("", GALLERY), (TENANT, ""), (TENANT, "x/.."), (None, GALLERY)])
def test_cleanup_gallery_refuses_malformed_ids(s3, tenant, gallery):
    _seed_tenant(s3, TENANT)
    with pytest.raises(ValueError):
        cleanup_storage.cleanup_gallery.run(tenant, gallery)
    assert len(s3.current_keys()) == 10


def test_cleanup_gallery_fails_when_objects_could_not_be_deleted(s3):
    _seed_tenant(s3, TENANT)
    s3.fail_keys = {f"t/{TENANT}/galleries/{GALLERY}/assets/cover-ab.jpg"}
    with pytest.raises(RuntimeError):
        cleanup_storage.cleanup_gallery.run(TENANT, GALLERY)


# --- the row must be gone before anything is deleted ---------------------


def test_cleanup_tenant_deletes_nothing_while_the_tenant_row_exists(s3, db, retries):
    _seed_tenant(s3, TENANT)
    db.rows.add(("tenants", TENANT))
    with pytest.raises(RetryCalled):
        cleanup_storage.cleanup_tenant.run(TENANT)
    assert len(s3.all_keys()) == 10
    assert s3.version_listings == 0
    assert retries[0]["countdown"] == cleanup_storage.RETRY_DELAYS_S[0]


def test_cleanup_gallery_deletes_nothing_while_the_gallery_row_exists(s3, db, retries):
    _seed_tenant(s3, TENANT)
    db.rows.add(("galleries", GALLERY))
    with pytest.raises(RetryCalled):
        cleanup_storage.cleanup_gallery.run(TENANT, GALLERY)
    assert len(s3.all_keys()) == 10
    assert retries[0]["countdown"] == cleanup_storage.RETRY_DELAYS_S[0]


def test_retry_delay_grows_with_each_attempt(s3, db, retries):
    db.rows.add(("tenants", TENANT))
    task = cleanup_storage.cleanup_tenant
    task.push_request(retries=3)
    try:
        with pytest.raises(RetryCalled):
            task.run(TENANT)
    finally:
        task.pop_request()
    assert retries[0]["countdown"] == cleanup_storage.RETRY_DELAYS_S[3]


def test_retry_budget_covers_an_hour_of_waiting():
    assert cleanup_storage.cleanup_tenant.max_retries == len(cleanup_storage.RETRY_DELAYS_S)
    assert cleanup_storage.cleanup_gallery.max_retries == len(cleanup_storage.RETRY_DELAYS_S)
    assert sum(cleanup_storage.RETRY_DELAYS_S) >= 3600


@pytest.mark.parametrize("task_name,table,row_id,args", [
    ("cleanup_tenant", "tenants", TENANT, (TENANT,)),
    ("cleanup_gallery", "galleries", GALLERY, (TENANT, GALLERY)),
])
def test_gives_up_without_deleting_when_the_row_survives_the_last_retry(
        s3, db, retries, task_name, table, row_id, args):
    from structlog.testing import capture_logs

    _seed_tenant(s3, TENANT)
    db.rows.add((table, row_id))
    task = getattr(cleanup_storage, task_name)
    task.push_request(retries=task.max_retries)
    try:
        with capture_logs() as logs:
            result = task.run(*args)
    finally:
        task.pop_request()
    assert retries == []
    assert result["skipped"] == "row_still_exists"
    assert len(s3.all_keys()) == 10
    assert any(e["log_level"] == "error" and e["event"].endswith(".row_still_exists")
               for e in logs)


def test_deletes_nothing_when_the_existence_check_fails(s3, db, retries):
    _seed_tenant(s3, TENANT)
    db.fail = True
    with pytest.raises(RetryCalled):
        cleanup_storage.cleanup_tenant.run(TENANT)
    with pytest.raises(RetryCalled):
        cleanup_storage.cleanup_gallery.run(TENANT, GALLERY)
    assert len(s3.all_keys()) == 10


def test_row_exists_queries_the_table_by_id(monkeypatch):
    executed: list[tuple] = []

    class Conn:
        def execute(self, sql, params):
            executed.append((sql, params))

            class Cur:
                def fetchone(self_inner):
                    return {"x": 1} if params == (TENANT,) else None
            return Cur()

    from contextlib import contextmanager

    @contextmanager
    def fake_conn():
        yield Conn()

    monkeypatch.setattr(cleanup_storage, "get_conn", fake_conn)
    assert cleanup_storage._row_exists("tenants", TENANT) is True
    assert cleanup_storage._row_exists("galleries", GALLERY) is False
    assert executed[0] == ("SELECT 1 FROM tenants WHERE id = %s", (TENANT,))
    assert executed[1] == ("SELECT 1 FROM galleries WHERE id = %s", (GALLERY,))
    with pytest.raises(ValueError):
        cleanup_storage._row_exists("users; --", TENANT)


# --- versions ---------------------------------------------------------------


def test_cleanup_gallery_leaves_old_versions_for_the_recovery(s3):
    # The super-admin recovery of deleted galleries (tasks/recover_deleted.py)
    # reads the noncurrent versions under t/<t>/g/<g>/orig/; the bucket's
    # lifecycle rule expires them. A gallery cleanup must keep them.
    _seed_tenant(s3, TENANT)
    s3.put(f"t/{TENANT}/g/{GALLERY}/orig/f1/IMG_1.jpg")  # second version
    before = {k: [v["VersionId"] for v in vs if not v["marker"]] for k, vs in s3.store.items()}
    result = cleanup_storage.cleanup_gallery.run(TENANT, GALLERY)
    assert not [k for k in s3.current_keys() if GALLERY in k and "/exports/" not in k]
    after = {k: [v["VersionId"] for v in vs if not v["marker"]] for k, vs in s3.store.items()}
    assert after == before  # every real version is still there
    orig = s3.store[f"t/{TENANT}/g/{GALLERY}/orig/f1/IMG_1.jpg"]
    assert orig[-1]["marker"] and len(orig) == 3  # 2 versions + delete marker
    assert s3.version_listings == 0
    assert "versions_deleted" not in result


def test_unversioned_bucket_skips_version_listing_without_warning(monkeypatch, db):
    from structlog.testing import capture_logs

    fake = _use(monkeypatch, FakeS3(versioning=False))
    _seed_tenant(fake, TENANT)
    with capture_logs() as logs:
        cleanup_storage.cleanup_tenant.run(TENANT)
        cleanup_storage.cleanup_gallery.run(TENANT, GALLERY)
    assert fake.version_listings == 0
    assert fake.current_keys() == []
    assert not [e for e in logs if e["log_level"] == "warning"]


def test_store_without_versioning_api_is_not_a_warning(monkeypatch, db):
    from structlog.testing import capture_logs

    fake = _use(monkeypatch, FakeS3(versioning=False, versions_api=False))
    _seed_tenant(fake, TENANT)
    with capture_logs() as logs:
        cleanup_storage.cleanup_tenant.run(TENANT)
    assert not [e for e in logs if e["log_level"] == "warning"]


def test_denied_version_listing_on_versioned_bucket_warns(monkeypatch, db):
    from structlog.testing import capture_logs

    fake = _use(monkeypatch, FakeS3(deny_list_versions=True))
    _seed_tenant(fake, TENANT)
    with capture_logs() as logs:
        result = cleanup_storage.cleanup_tenant.run(TENANT)
    assert fake.current_keys() == []  # current objects are gone
    assert result["errors"] == 0
    assert [e for e in logs if e["log_level"] == "warning"
            and e["event"] == "cleanup_tenant.versions_not_purged"]


def test_unknown_versioning_state_still_purges(monkeypatch, db):
    fake = _use(monkeypatch, FakeS3(deny_get_versioning=True))
    _seed_tenant(fake, TENANT)
    cleanup_storage.cleanup_tenant.run(TENANT)
    assert [k for k in fake.all_keys() if k.startswith(f"t/{TENANT}/")] == []


def test_purge_stops_when_the_listing_makes_no_progress(monkeypatch):
    class Lagging(FakeS3):
        def delete_objects(self, Bucket, Delete):
            return {}  # "deleted", but the listing keeps showing them

    fake = _use(monkeypatch, Lagging())
    fake.put(f"t/{TENANT}/a.jpg")
    result = storage.purge_prefix_versions(f"t/{TENANT}/", "enabled")
    assert result["errors"] > 0
    assert fake.version_listings == 2


def test_purge_has_an_iteration_cap(monkeypatch):
    class Endless(FakeS3):
        def list_object_versions(self, **kw):
            self.version_listings += 1
            n = self.version_listings
            return {"Versions": [{"Key": f"t/{TENANT}/k{n}", "VersionId": f"v{n}"}],
                    "DeleteMarkers": []}

        def delete_objects(self, Bucket, Delete):
            return {}

    fake = _use(monkeypatch, Endless())
    monkeypatch.setattr(storage, "_MAX_VERSION_PAGES", 5)
    result = storage.purge_prefix_versions(f"t/{TENANT}/", "enabled")
    assert fake.version_listings == 5
    assert result["errors"] > 0


def test_purge_still_requires_a_trailing_slash():
    with pytest.raises(ValueError):
        storage.purge_prefix_versions(f"t/{TENANT}", "enabled")
