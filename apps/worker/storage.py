"""
Lumio Worker — Storage Helper

S3 client and key generation. Mirrors the layout in
apps/api/src/services/storage.ts: the keys MUST match exactly, otherwise
the API cannot find the renditions.
"""
from __future__ import annotations

import os
from functools import lru_cache

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError


@lru_cache(maxsize=1)
def get_s3_client():
    endpoint = os.environ["S3_ENDPOINT"]
    region = os.environ.get("S3_REGION", "us-east-1")
    force_path_style = (
        os.environ.get("S3_FORCE_PATH_STYLE", "true").lower() == "true"
    )

    cfg = Config(
        signature_version="s3v4",
        s3={"addressing_style": "path" if force_path_style else "virtual"},
        retries={"max_attempts": 5, "mode": "adaptive"},
    )

    return boto3.client(
        "s3",
        endpoint_url=endpoint,
        region_name=region,
        aws_access_key_id=os.environ["S3_ACCESS_KEY"],
        aws_secret_access_key=os.environ["S3_SECRET_KEY"],
        config=cfg,
    )


def get_bucket() -> str:
    return os.environ["S3_BUCKET"]


def rendition_key(tenant_id: str, gallery_id: str, file_id: str,
                  kind: str, extension: str, page: int = 0) -> str:
    """Must be identical to the function in apps/api/src/services/storage.ts.

    page > 0 appends a _p<page> suffix (multi-page PDFs). page 0 stays
    unchanged, compatible with existing renditions."""
    page_suffix = f"_p{page}" if page and page > 0 else ""
    return f"t/{tenant_id}/g/{gallery_id}/r/{file_id}/{kind}{page_suffix}.{extension}"


def download_to_file(storage_key: str, dest_path: str) -> str:
    get_s3_client().download_file(get_bucket(), storage_key, dest_path)
    return dest_path


def upload_file(local_path: str, storage_key: str,
                content_type: str | None = None) -> int:
    extra: dict = {}
    if content_type:
        extra["ContentType"] = content_type
    get_s3_client().upload_file(
        local_path, get_bucket(), storage_key, ExtraArgs=extra
    )
    return os.path.getsize(local_path)


def upload_bytes(data: bytes, storage_key: str, content_type: str) -> int:
    get_s3_client().put_object(
        Bucket=get_bucket(),
        Key=storage_key,
        Body=data,
        ContentType=content_type,
    )
    return len(data)


def delete_prefix(prefix: str) -> dict:
    """Deletes ALL current objects under `prefix` in the configured bucket.

    Used by the gallery and tenant cleanup (gallery prefixes such as
    `t/<tenantId>/g/<galleryId>/`, or the tenant prefix `t/<tenantId>/`).
    On a versioned bucket this writes delete markers; old versions stay.

    S3 mechanics:
      - ListObjectsV2 returns at most 1000 keys per page → paginate
      - DeleteObjects takes at most 1000 keys per call → batch

    Defensive:
      - Errors per batch are collected and returned at the end; the loop
        does NOT stop. After a partial failure some objects may remain;
        the caller decides whether to retry.
      - An empty prefix (no objects) simply gives
        { deleted: 0, errors: 0 }, not an error.

    Important: prefix MUST end with '/', otherwise the call would also
    delete neighbouring paths, e.g. prefix='t/abc/g/foo' would match
    't/abc/g/foobar/'. This is enforced strictly.
    """
    if not prefix.endswith("/"):
        raise ValueError(f"prefix must end with '/': {prefix!r}")

    s3 = get_s3_client()
    bucket = get_bucket()
    deleted = 0
    errors = 0
    continuation_token: str | None = None

    while True:
        list_kwargs = {"Bucket": bucket, "Prefix": prefix, "MaxKeys": 1000}
        if continuation_token:
            list_kwargs["ContinuationToken"] = continuation_token
        page = s3.list_objects_v2(**list_kwargs)
        contents = page.get("Contents", []) or []
        if not contents:
            break

        keys = [{"Key": obj["Key"]} for obj in contents]
        resp = s3.delete_objects(
            Bucket=bucket,
            Delete={"Objects": keys, "Quiet": True},
        )
        deleted += len(keys) - len(resp.get("Errors", []) or [])
        errors += len(resp.get("Errors", []) or [])

        if not page.get("IsTruncated"):
            break
        continuation_token = page.get("NextContinuationToken")

    return {"prefix": prefix, "deleted": deleted, "errors": errors}


# Error codes of stores that have no object versioning API at all.
_NO_VERSIONS_API = {"NotImplemented", "NotSupported", "MethodNotAllowed",
                    "XNotImplemented"}

# Upper bound for listing pages in one purge_prefix_versions call (1000
# entries each, i.e. 10 million versions). A run that hits it reports the
# prefix as incomplete and the task retries later.
_MAX_VERSION_PAGES = 10_000


def bucket_versioning_state() -> str:
    """How the configured bucket handles object versions.

    - "enabled" / "suspended": versions may exist and have to be purged.
    - "off": versioning was never enabled on the bucket (GetBucketVersioning
      has no Status), so no old versions or delete markers can exist.
    - "unsupported": the store has no versioning API (e.g. R2); nothing to
      purge either.
    - "unknown": the key may not read the versioning state
      (s3:GetBucketVersioning missing); purging is attempted anyway.
    """
    s3 = get_s3_client()
    try:
        resp = s3.get_bucket_versioning(Bucket=get_bucket())
    except ClientError as err:
        code = err.response.get("Error", {}).get("Code", "")
        if code in _NO_VERSIONS_API:
            return "unsupported"
        if code == "AccessDenied":
            return "unknown"
        raise
    return {"Enabled": "enabled", "Suspended": "suspended"}.get(
        resp.get("Status") or "", "off")


def purge_prefix_versions(prefix: str, versioning: str) -> dict:
    """Permanently removes every object version and delete marker under
    `prefix`.

    On a versioned bucket, delete_prefix only adds delete markers: the
    previous versions (full copies of every original) stay and could be
    restored. A tenant or gallery deletion has to remove them too.

    `versioning` is the result of bucket_versioning_state(). For "off" and
    "unsupported" there is nothing to purge and no listing is made.

    Every listing starts from the beginning of the prefix (no markers):
    whatever was listed is deleted, so the next listing shows what is
    left. The loop ends, reporting the rest as errors, when a page has
    delete errors, when a listing repeats the previous one unchanged (no
    progress, e.g. a lagging listing) or after _MAX_VERSION_PAGES pages.

    Returns {"deleted", "errors", "skipped"}; skipped is None when the
    prefix was purged, "not_versioned" / "no_versioning_api" when there is
    nothing to purge, and "access_denied" when the key may not list
    versions (old versions may then remain).
    """
    if not prefix.endswith("/"):
        raise ValueError(f"prefix must end with '/': {prefix!r}")

    def result(deleted: int, errors: int, skipped: str | None) -> dict:
        return {"prefix": prefix, "deleted": deleted, "errors": errors,
                "skipped": skipped}

    if versioning == "off":
        return result(0, 0, "not_versioned")
    if versioning == "unsupported":
        return result(0, 0, "no_versioning_api")

    s3 = get_s3_client()
    bucket = get_bucket()
    deleted = 0
    errors = 0
    previous: set[tuple[str, str]] | None = None
    for _ in range(_MAX_VERSION_PAGES):
        try:
            page = s3.list_object_versions(Bucket=bucket, Prefix=prefix, MaxKeys=1000)
        except ClientError as err:
            code = err.response.get("Error", {}).get("Code", "")
            if code in _NO_VERSIONS_API:
                return result(deleted, errors, "no_versioning_api")
            if code == "AccessDenied":
                return result(deleted, errors, "access_denied")
            raise
        objs = [
            {"Key": v["Key"], "VersionId": v["VersionId"]}
            for v in (page.get("Versions") or []) + (page.get("DeleteMarkers") or [])
        ]
        if not objs:
            return result(deleted, errors, None)
        listed = {(o["Key"], o["VersionId"]) for o in objs}
        if listed == previous:
            # Everything listed was deleted in the last round, yet the
            # listing shows it again: no progress, try again in a later run.
            return result(deleted, errors + len(objs), None)
        previous = listed
        resp = s3.delete_objects(Bucket=bucket, Delete={"Objects": objs, "Quiet": True})
        page_errors = len(resp.get("Errors", []) or [])
        deleted += len(objs) - page_errors
        errors += page_errors
        if page_errors:
            return result(deleted, errors, None)
    # Cap reached with versions possibly left: report it as incomplete.
    return result(deleted, errors + 1, None)


def delete_object(storage_key: str) -> None:
    """Deletes a single object from the bucket. Unlike delete_prefix it
    takes an exact key (no trailing slash required), for single asset
    files such as branding logos or optimised hero images.

    Swallows 'NoSuchKey' errors (idempotent); calling it twice is
    harmless."""
    s3 = get_s3_client()
    bucket = get_bucket()
    try:
        s3.delete_object(Bucket=bucket, Key=storage_key)
    except Exception:
        # boto3 usually raises nothing on NoSuchKey (S3 is idempotent),
        # but other backends (MinIO in rare edge cases) may. Callers
        # should not need try/except for this.
        pass
