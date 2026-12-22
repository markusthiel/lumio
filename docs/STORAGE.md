**English** · [Deutsch](STORAGE.de.md) · [Italiano](STORAGE.it.md)

# Storage

Lumio uses S3-compatible object storage for all photo and video files. The default setup is **bundled storage in the same Compose stack** (RustFS) – works out of the box, no external account.

As soon as you have scaling or backup requirements, switching to external S3 pays off.

## When to use what

| Setup | When |
|---|---|
| **Bundled storage (default)** | Single studio, <500 GB of data, one server |
| **Hetzner Object Storage** | Server also on Hetzner, GDPR matters, <10 TB |
| **Cloudflare R2** | CDN setup, lots of public traffic, save on egress |
| **Backblaze B2** | Very cheap per TB, large volumes, archival character |
| **Wasabi** | Flat price, predictable costs, no API call limits |
| **AWS S3** | Multi-region, enterprise compliance |

---

## Bundled storage: RustFS or MinIO

Lumio ships its own S3 storage so it runs without an external account. Since v0.89 that is **RustFS**; installations from before v0.89 use **MinIO** and keep doing so until you choose to move.

### Which one am I using?

Look at your `.env`:

```bash
grep COMPOSE_FILE .env
```

- Shows `COMPOSE_FILE=docker-compose.yml:docker-compose.rustfs.yml` → **RustFS**.
- Shows nothing → **MinIO**. Everything keeps working as before; moving is optional.

Either way, the service is called `minio` inside Compose (that keeps `S3_ENDPOINT=http://minio:9000`, Caddy and all commands unchanged). Only the program inside differs.

### Do I have to move?

No. MinIO keeps running from a fixed image the project maintains. MinIO itself is no longer developed as open source, so we recommend moving when convenient. It takes one command and a few minutes of downtime.

### Moving from MinIO to RustFS

Before you start: update Lumio (`git pull`, then your usual `docker compose up -d`) and make a backup (see [Backup](BACKUP.md)).

Then, in the Lumio folder:

```bash
./scripts/migrate-minio-to-rustfs.sh
```

The script:

1. stops API, worker and frontend, so nothing is uploaded during the copy,
2. starts RustFS with a new, empty volume (`rustfs_data`),
3. copies all files from MinIO and checks that number and size match,
4. adds the `COMPOSE_FILE` line to your `.env` (a backup `.env.bak-<date>` is created first),
5. starts Lumio again, now on RustFS.

If anything fails along the way, nothing is switched and Lumio runs on MinIO again after `docker compose up -d`.

Afterwards, open a gallery and upload a test image.

**What is not copied:** only the current files move. Older versions of files and deleted files that could still be recovered through bucket versioning stay in MinIO. If you need to recover something deleted before the move, do it before you move, or keep the old MinIO volume until you're sure.

**Your MinIO data stays untouched** in the volume `<project>_minio_data` (usually `lumio_minio_data`). Once everything works, you can delete it:

```bash
docker volume rm lumio_minio_data
```

**Back to MinIO:** remove the `COMPOSE_FILE` line from `.env`, then `docker compose up -d`. Files uploaded while on RustFS are not in MinIO.

### If you start Compose with your own `-f` files

With `-f` on the command line, Compose ignores `COMPOSE_FILE` in `.env`. Then add `-f docker-compose.rustfs.yml` right after `-f docker-compose.yml`, for example:

```bash
docker compose -f docker-compose.yml -f docker-compose.rustfs.yml -f docker-compose.ml.yml up -d
```

If you forget it, MinIO refuses to start on purpose and its log says what to do. That way new files never end up in the wrong, empty storage.

### Your own folder instead of a Docker volume

RustFS runs as user `10001`, not as root. If you mount a host folder instead of the `rustfs_data` volume, give it to that user once:

```bash
sudo chown -R 10001:10001 /path/to/folder
```

---

## General setup

In `.env`:

```bash
STORAGE_PROVIDER=custom        # for everything except MinIO
S3_ENDPOINT=https://...
S3_REGION=...
S3_BUCKET=lumio-prod
S3_ACCESS_KEY=...
S3_SECRET_KEY=...
S3_FORCE_PATH_STYLE=true       # for all S3-compatibles except AWS itself
S3_PUBLIC_URL=https://...      # same endpoint, unless you put a CDN in front
```

`STORAGE_PROVIDER` can be: `minio`, `s3`, `r2`, `b2`, `wasabi`, `custom`. The provider values are only hints for logging – the actual configuration comes from the `S3_*` variables.

After switching: `docker compose restart api worker`.

**Always set CORS on the bucket too** (see below), otherwise browser uploads fail.

---

## Access security (keep the bucket private)

Lumio's access model relies on the **bucket staying private**. Don't enable public read access — it isn't needed and would undermine the protection:

- **No public ACL.** Lumio never marks uploaded objects public; they inherit the bucket default, which must stay private. A raw object URL without a signature must return `AccessDenied`.
- **Signed, time-limited access.** All delivery (thumbnails, previews, downloads, branding assets) happens via **presigned URLs** that the API issues only inside authorized request handlers; they expire after ~1 hour. Video (HLS) and ZIP downloads are streamed through the API itself, so the browser never reads the bucket directly.
- **Unguessable keys.** Storage keys are UUID-based (`t/<tenant-uuid>/g/<gallery-uuid>/r/<file-uuid>/…`) — they can't be enumerated or guessed.

Inherent limit to be aware of: a presigned URL works for anyone who has it until it expires (that's how presigning works). It exposes a single object for that window, not the gallery — but don't treat a presigned link as something to publish.

Quick check that your bucket is private: an unsigned request to any object URL (even a non-existent key) should return HTTP `403 AccessDenied`. If you get `200` or an XML file listing, the bucket is public — fix that before going live.

## The `incoming/` folder (uploads before they are checked)

Browsers and the Lightroom plug-in upload files up to 100 MB to `incoming/…`, not to the place an original is kept. When such an upload is completed, the API checks the object, copies it inside the bucket to its final key under `t/…` and deletes the one in `incoming/`. An upload address works until it expires (~1 hour), so this is what makes sure that a file cannot be replaced after it was checked or approved. Larger files are uploaded in parts and go to their final key directly: completing a multipart upload ends its upload addresses.

What this means for the bucket:

- **Rights:** an access key limited to a prefix needs `incoming/*` as well as `t/*` (get, put, delete, list). On a versioned bucket it also needs `s3:ListBucketVersions` and `s3:DeleteObjectVersion`, otherwise older versions in `incoming/` stay.
- **Space:** while a file is copied it is stored twice, for a moment. If the copy fails (storage down, missing rights), the API logs `moving an upload to its final key failed` and tries again every few minutes. The same happens if the file was copied but its processing could not be queued (`its processing could not be queued`).
- **Clean-up:** leftovers in `incoming/` are removed by the API every 6 hours. Don't add a lifecycle rule that deletes objects there sooner than after 8 days.
- **Costs:** the copy stays inside the bucket and causes no egress. Providers with a minimum storage duration (e.g. Wasabi, 90 days) bill the deleted object in `incoming/` for that time.
- **Backups** can leave out `incoming/`.

## Header images, logos and slideshow music

They are stored under `t/<studio>/galleries/<gallery>/assets/` and `t/<studio>/pages/<page>/assets/`. When such a file is uploaded, the API deletes the files of the same gallery or page that are older than a day and no longer used, on a versioned bucket including their versions (rights: `s3:ListBucketVersions`, `s3:DeleteObjectVersion`). Unused files may take up at most 100 MB per gallery or page until then, and at most 100 MB can be uploaded to one within an hour.

## Hetzner Object Storage

S3-compatible storage in Falkenstein, Nuremberg or Helsinki. GDPR, German provider.

### Create the bucket

Hetzner Cloud Console → Object Storage → "Create Bucket"
- Location: Falkenstein (or wherever your server is – saves latency and traffic cost)
- Name: `lumio-prod` (or anything)
- Generate credentials, note ACCESS_KEY and SECRET_KEY

### `.env`

```bash
STORAGE_PROVIDER=custom
S3_ENDPOINT=https://fsn1.your-objectstorage.com    # adjust for NBG1/HEL1 accordingly
S3_REGION=fsn1
S3_BUCKET=lumio-prod
S3_ACCESS_KEY=<from console>
S3_SECRET_KEY=<from console>
S3_FORCE_PATH_STYLE=true
S3_PUBLIC_URL=https://fsn1.your-objectstorage.com
```

### CORS

In the Hetzner Cloud Console: Bucket → CORS:
- Allowed Origins: `https://gallery.your-studio.com`
- Methods: `GET, PUT, POST, HEAD`
- Headers: `*`
- Expose: `ETag`

### Pricing

From €6.49/month net for 1 TB storage + 1 TB egress. Additional usage is pay-as-you-go. Traffic between a Hetzner Cloud server and Hetzner Object Storage in the same region: free.

---

## Cloudflare R2

Zero egress fees. Ideal when a lot of public image traffic is expected.

### Create the bucket

Cloudflare Dashboard → R2 → "Create Bucket"
- Bucket name: `lumio-prod`
- Location: Automatic or EU (for GDPR)
- Create an API token: R2 → "Manage R2 API Tokens" → edit rights for the bucket

### `.env`

```bash
STORAGE_PROVIDER=r2
S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
S3_REGION=auto
S3_BUCKET=lumio-prod
S3_ACCESS_KEY=<R2 access key>
S3_SECRET_KEY=<R2 secret key>
S3_FORCE_PATH_STYLE=true
S3_PUBLIC_URL=https://<account-id>.r2.cloudflarestorage.com
```

Optional: for direct image URLs via the Cloudflare CDN, set up a custom domain for R2 and point `S3_PUBLIC_URL` to that domain.

### CORS

In R2 → Bucket → Settings → CORS Policy.

### Pricing

$0.015/GB-month storage, **egress completely free**. Class A operations (writes) $4.50/million.

---

## Backblaze B2

Cheapest price per TB. Combined with Cloudflare as a CDN: free egress.

### Create the bucket

B2 Cloud Storage Dashboard → Create Bucket
- Bucket name: `lumio-prod` (must be globally unique)
- Private
- Create an application key: "Add a New Application Key", restricted to the bucket

### `.env`

```bash
STORAGE_PROVIDER=b2
S3_ENDPOINT=https://s3.<region>.backblazeb2.com    # e.g. eu-central-003
S3_REGION=eu-central-003
S3_BUCKET=lumio-prod
S3_ACCESS_KEY=<keyID>
S3_SECRET_KEY=<applicationKey>
S3_FORCE_PATH_STYLE=true
S3_PUBLIC_URL=https://s3.<region>.backblazeb2.com
```

### CORS

B2 Dashboard → Bucket → CORS Rules.

### Pricing

$6/TB storage. Free egress up to 3x storage size, then $0.01/GB. With a Cloudflare CDN in front: unlimited free.

---

## Wasabi

Flat price, no API call costs. But: 90-day minimum storage per object.

### `.env`

```bash
STORAGE_PROVIDER=wasabi
S3_ENDPOINT=https://s3.<region>.wasabisys.com   # e.g. eu-central-1
S3_REGION=eu-central-1
S3_BUCKET=lumio-prod
S3_ACCESS_KEY=<from Wasabi console>
S3_SECRET_KEY=<from Wasabi console>
S3_FORCE_PATH_STYLE=true
S3_PUBLIC_URL=https://s3.<region>.wasabisys.com
```

---

## AWS S3

When you're in AWS anyway or have compliance requirements.

### `.env`

```bash
STORAGE_PROVIDER=s3
S3_ENDPOINT=https://s3.<region>.amazonaws.com
S3_REGION=eu-central-1     # Frankfurt
S3_BUCKET=lumio-prod
S3_ACCESS_KEY=<IAM access key>
S3_SECRET_KEY=<IAM secret>
S3_FORCE_PATH_STYLE=false     # AWS uses virtual-hosted style
S3_PUBLIC_URL=https://lumio-prod.s3.<region>.amazonaws.com
```

IAM policy for the user: at minimum `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:ListBucket`, `s3:AbortMultipartUpload`, restricted to the bucket.

If the bucket is versioned, also grant `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion`: when a whole studio is deleted, the worker then removes the older versions and delete markers in its folder too. A deleted gallery keeps its older versions, so it stays recoverable through the super-admin recovery of deleted galleries until the bucket's lifecycle rule expires them (see `docs/BACKUP.md`). Without `s3:ListBucketVersions` it logs a warning (`versions_not_purged`) and those versions stay until the bucket's lifecycle rule expires them. With `s3:ListBucketVersions` but without `s3:DeleteObjectVersion` the cleanup job fails after its retries and logs an error. On a bucket that was never versioned no extra rights are needed and nothing is logged.

---

## Migrating from bundled storage to external S3

If you're running the bundled storage live and want to move:

```bash
# The minio_init service has the MinIO client (mc) and is on Lumio's network
docker compose run --rm --entrypoint sh minio_init -c '
  mc alias set src http://minio:9000 <bundled-key> <bundled-secret> &&
  mc alias set dst https://<external-endpoint> <ext-key> <ext-secret> &&
  mc mirror --overwrite src/lumio dst/lumio-prod'
```

This works the same for bundled RustFS and bundled MinIO.

Lumio can keep running during the migration. When done, switch `.env` to the new provider, `docker compose restart api worker`. The bundled storage container can then be stopped.

For large data volumes, prefer `rclone` on the host: parallelizable, resumable.

---

## CORS configuration

Lumio uses presigned URLs. The browser uploads directly to S3. Without CORS the browser blocks it.

Standard CORS rule for all providers:

```json
{
  "CORSRules": [{
    "AllowedOrigins": ["https://your-domain.com"],
    "AllowedMethods": ["GET", "PUT", "POST", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }]
}
```

Multiple origins (production + staging) as an array.

**Studios with their own domain (custom domains):** every domain a studio
works from has to be in `AllowedOrigins`. Otherwise the browser blocks the
upload: files stay at "queued" and then turn "failed", and neither Lumio
nor the storage receives a request. If your studios bring their own domains,
`"AllowedOrigins": ["*"]` is the practical choice: access to the bucket is
protected by the signature of the upload and download URLs (valid for about
an hour), not by CORS, and browsers send no cookies to the storage. Since
v0.96.0 Lumio logs such failures in the API log
(`docker logs lumio_api | grep "upload failed in browser"`), including the
blocked origin.

If the provider has no web UI for it:

```bash
docker run --rm \
  -e AWS_ACCESS_KEY_ID="<key>" \
  -e AWS_SECRET_ACCESS_KEY="<secret>" \
  amazon/aws-cli s3api put-bucket-cors \
  --bucket lumio-prod \
  --endpoint-url https://<endpoint> \
  --region <region> \
  --cors-configuration file:///path/to/cors.json
```
