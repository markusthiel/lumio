**English** · [Deutsch](TROUBLESHOOTING.de.md) · [Italiano](TROUBLESHOOTING.it.md)

# Troubleshooting

A collection of common self-hosting problems and their solutions.

## Diagnostic tools

Before anything else: look at the logs.

```bash
# Status of all containers
docker compose ps

# Logs of a service (follow live with -f)
docker compose logs api --tail=50 -f
docker compose logs caddy --tail=50 -f
docker compose logs worker --tail=50 -f

# All services at once
docker compose logs --tail=20 -f

# Last 30 seconds of all containers
docker compose logs --since=30s
```

API health check:

```bash
curl -s http://localhost/health
```

---

## Setup problems

### ERR_CONNECTION_REFUSED — nothing answers on port 80

On installations before v0.49.3, Caddy could never start on a fresh clone
(restart loop) for three stacked reasons: an empty `LUMIO_HOST` produced a
site block without a key, the dead default addresses of two blocks collided,
and the acme-dns plugin requires its credentials file at startup even when
the wildcard block is unused. Update to v0.49.3+ (`git pull`,
`docker compose up -d --build`). To confirm this is what you're hitting:

```bash
docker compose ps            # caddy restarting?
docker compose logs caddy --tail=20
```

### Containers won't start

```bash
docker compose ps
```

If a service shows `Restarting` or `Exited`, look at its logs:

```bash
docker compose logs <service-name> --tail=100
```

Common causes:

- **`POSTGRES_PASSWORD` not set** → the Postgres container exits with "POSTGRES_PASSWORD not specified". Check the `.env` file.
- **Port 80 or 443 in use** → another web server is already running. Find it with `ss -tlnp | grep -E ':80|:443'` and stop it, or change `CADDY_HTTP_PORT`/`CADDY_HTTPS_PORT` in `.env`. Running `./scripts/lumio-check-ports.sh` before `docker compose up -d` catches this ahead of time — see [docs/PORT-CHECK.md](PORT-CHECK.md).
- **Disk full** → check `df -h`. Docker images + logs quickly eat several GB.

### Domain unreachable (Connection Refused / Timeout)

Order of checks:

1. **DNS points to the right IP?** `dig your-domain.com +short`
2. **Firewall open?** On Hetzner Cloud: both the OS firewall (`ufw`) and the cloud-console firewall. Both!
3. **Is Caddy running?** `docker compose ps caddy` → must be "running"
4. **Does Caddy bind 80/443?** `docker compose ps caddy` shows ports like `0.0.0.0:80->80/tcp`. If only `127.0.0.1:...` → the Caddy service wasn't started.

Common mistake: `docker compose up -d --build api worker frontend` – this starts **only** the named services, Caddy is missing. Instead just use `docker compose up -d` (all services).

### Caddy doesn't get certificates

```bash
docker compose logs caddy | grep -iE "error|acme"
```

Typical errors:

- **`connection refused` during the ACME challenge** → port 80 not reachable from outside. Check firewall, cloud firewall, wrong DNS IP.
- **`no solvers available for remaining challenges (offered=[dns-01])`** → you're trying to get a wildcard cert (`*.your-domain.com`). Wildcards need the DNS-01 challenge, not HTTP-01. See [MULTI_TENANT.md](MULTI_TENANT.md#wildcard-zertifikate).
- **`too many requests` (rate limit)** → Let's Encrypt allows max. 50 certificates per domain per week. If you test often: switch Caddy to the staging CA.

---

## Upload problems

### "Failed" on image upload

The API is fine, the browser-to-S3 upload fails. The classic **CORS problem**.

Lumio uses presigned URLs – the browser uploads directly to the S3 bucket, not via the API. Without CORS headers on the bucket the browser blocks the PUT request.

**Fix for external S3** (Hetzner, R2, B2, Wasabi):

In the provider's bucket console create a CORS rule:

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

If your storage provider has no web UI for it, via the AWS CLI:

```bash
docker run --rm \
  -e AWS_ACCESS_KEY_ID="<key>" \
  -e AWS_SECRET_ACCESS_KEY="<secret>" \
  amazon/aws-cli s3api put-bucket-cors \
  --bucket lumio-prod \
  --endpoint-url https://<your-s3-endpoint> \
  --region <your-region> \
  --cors-configuration file:///path/to/cors.json
```

**With the bundled storage** (RustFS or MinIO) CORS is set up automatically at start by the `minio_init` service. If uploads still fail, run that setup again and read its log:

```bash
docker compose up minio_init
```

Don't make the bucket public to work around it: Lumio only ever hands out signed, short-lived links.

### "S3 connection refused" / upload init fails

Look at the API logs (`docker compose logs api`). Common causes:

- **`S3_ENDPOINT` wrong** – should be `http://minio:9000` for MinIO or `https://<your-endpoint>` for external S3. **Not** localhost, the container can't reach that.
- **`S3_REGION` wrong** – default is `us-east-1`. For Hetzner it must be `fsn1` (or `nbg1`/`hel1`), otherwise a signature mismatch (403).
- **`S3_FORCE_PATH_STYLE` missing** – for most S3-compatibles (except AWS itself) this must be `true`.
- **Bucket doesn't exist** – some providers don't create it automatically. Create it manually in the provider console.

---

## Login problems

### "JSON.parse: unexpected character" / "Unexpected token '<'" on login

The frontend received HTML instead of JSON from the API. Two common causes:

1. **You're bypassing the proxy.** Lumio must be accessed through Caddy on
   **port 80/443** — it routes `/api/*` to the API. Accessing the frontend port
   (3000) directly, e.g. via SSH tunnel `ssh -L 3000:127.0.0.1:3000 …`, hits
   Next.js without API routes. Tunnel port 80 instead:
   `ssh -L 8080:127.0.0.1:80 your-server` → open `http://localhost:8080`.
   (Since v0.49.1 port 3000 also proxies API calls as a fallback, but on older
   versions this is exactly the symptom.)
2. **The API container is down** — Caddy then answers with an HTML error page.
   Check `docker compose ps` and `docker compose logs api --tail=50`.

Since v0.49.1 the frontend shows a descriptive error message instead of the
raw `JSON.parse` failure.

### Login succeeds but you're immediately logged out (access via server IP)

Before v0.49.2 the session cookie was always set with the `Secure` flag.
Browsers accept that on `http://localhost`, but silently drop it on
`http://<server-ip>` — login returns OK, yet the session never sticks.
Fixed in v0.49.2 (the flag now follows the actual protocol; HTTPS setups
keep `Secure` as before). If the page doesn't load at all via the IP, check:

- **Firewall**: port 80 must be open (Hetzner Cloud Firewall, `ufw status`).
- **Browser HTTPS upgrade**: some browsers (e.g. Brave) force `https://` —
  there's no certificate for a bare IP. Explicitly type `http://<ip>`.

### No login button, blank page

Frontend logs:

```bash
docker compose logs frontend --tail=50
```

If `ECONNREFUSED` to port 3001 → the API is unreachable. Often due to a migration error in Postgres. Check the API logs:

```bash
docker compose logs api | grep -iE "error|migration"
```

### "Invalid credentials" despite correct details

Most common cause: the user was created in a different tenant and you're logging in on the wrong domain.

Not critical in single mode. In multi mode: check the tenant slug in the login URL.

List users:

```bash
docker compose exec api npx prisma studio
```

(Opens a web UI on port 5555 where you can inspect the user table.)

### `create-admin` runs, but login doesn't work

The password must be at least 12 characters long. With shorter passwords the script aborts – but if you call `create-admin` via custom code, a too-short password could slip through and fail at login.

Solution: create the admin again, the script is idempotent (overwrites an existing one).

---

## SaaS mode problems

### `price_not_configured` on sign-up

The Stripe plans haven't been created yet. Once:

```bash
docker compose exec api npm run stripe-bootstrap
```

Prerequisite: `STRIPE_SECRET_KEY` must be set in `.env` (with `sk_test_...` for test mode).

The script is idempotent and can run multiple times. It creates three plans (Solo, Studio, Pro) + a storage pack in Stripe and writes the price IDs into the Lumio DB.

### Stripe webhooks don't arrive

Check in the Stripe Dashboard → Developers → Webhooks:

- Endpoint URL correct: `https://your-domain.com/api/v1/billing/webhook`
- Events subscribed: at least `customer.subscription.*`, `invoice.paid`, `invoice.payment_failed`, `checkout.session.completed`
- Signing secret in `.env` as `STRIPE_WEBHOOK_SECRET`
- Print shop payments: a second endpoint for connected accounts with `STRIPE_CONNECT_WEBHOOK_SECRET`, see [PRINT_SHOP.md](PRINT_SHOP.md#online-payment-stripe-connect)
- Restart the API container after the .env change: `docker compose up -d api`

Test: in the Stripe Dashboard you can trigger test events and see whether Lumio accepts them.

---

## Performance problems

### Upload slow

From the frontend to the API → to S3 storage and back to the browser is a detour. Lumio uses **presigned URLs**: the browser uploads directly to S3, without an API hop.

If that's slow:

- **External S3 instead of MinIO** – MinIO on a small VM saturates the disk quickly
- **Storage in the same datacenter** as the server (e.g. Hetzner Cloud + Hetzner Object Storage in Falkenstein)
- **`UPLOAD_CHUNK_SIZE_MIB`** in `.env` raised from 8 to 16 for large files

### Gallery says "This image is being prepared"

The gallery has the watermark on and the marked version of this image does not exist yet. Until it does, visitors without the download right get no large image. New uploads are marked right after processing; missing ones are searched for every hour and marked one after the other.

If it does not go away, look for `watermark.` in the worker logs (`docker compose logs worker`). A file that cannot be marked is tried 5 times over about 4 days, then left alone. Switching the watermark of the gallery off and on again marks all its files again, using all worker slots.

### Thumbnail generation takes forever

Worker logs:

```bash
docker compose logs worker --tail=50
```

- **High CPU usage?** Scale the workers: `docker compose up -d --scale worker=4`
- **Many large RAW files?** That's inherently CPU-intensive. For GPU acceleration see [GPU.md](GPU.md).
- **AI auto-tagging active?** CLIP runs on the CPU at 1–3 s per image. Here too GPU or more workers help.

---

## Last-resort debugging

When nothing else helps, reset everything (⚠️ **all data gone**):

```bash
docker compose down -v   # -v also deletes volumes!
docker compose up -d --build
```

Or partially – just the DB anew:

```bash
docker compose down
docker volume rm lumio_postgres_data
docker compose up -d
```

And beforehand, clone Lumio anew in a **fresh** directory to be sure there's no local drift in the configs.

---

## Report an issue

If you've found a bug that isn't listed here: open an issue at https://github.com/markusthiel/lumio/issues with:

1. What were you trying to do?
2. What happened?
3. Logs (`docker compose logs --tail=200`)
4. Setup mode (single/multi, MinIO or external S3, Caddy or external proxy)
5. Lumio version (`git rev-parse HEAD`)
