**English** · [Deutsch](SELFHOSTING.de.md) · [Italiano](SELFHOSTING.it.md)

# Production Self-Hosting

You've finished the Quick Start and now want to run Lumio cleanly under your own domain, with HTTPS and backups. This guide takes **15 minutes** and assumes:

- A Linux server with a public IP (Hetzner, Netcup, your own metal – doesn't matter),
  **amd64 or arm64** — both are supported
- A domain (e.g. `gallery.your-studio.com`)
- Docker + Docker Compose v2

Detailed hardware/architecture requirements: [REQUIREMENTS.md](REQUIREMENTS.md).

This guide covers **single studio**. For multi-tenant see [MULTI_TENANT.md](MULTI_TENANT.md).

Running on a **Synology NAS**? See the Synology-specific companion: [SELFHOSTING-SYNOLOGY.md](SELFHOSTING-SYNOLOGY.md).

---

## 1. Set up DNS

At your DNS provider, create an A record (and optionally AAAA for IPv6, then also read [IPv6 visitors](#ipv6-visitors)):

```
gallery.your-studio.com.   A     <server-ip>
```

Keep the TTL low for now (300s); you can raise it later.

Check:

```bash
dig gallery.your-studio.com +short
```

Should return your server IP.

## 2. Open the firewall

On the server (or via the cloud console):

```bash
# UFW as an example
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
```

**Important on Hetzner Cloud**: in addition to the OS firewall there's also the Cloud Firewall in the Hetzner console – open 80 and 443 there too, otherwise nothing gets through.

## 3. Install Lumio

```bash
mkdir -p /opt/docker && cd /opt/docker
git clone https://github.com/markusthiel/lumio.git
cd lumio
cp .env.example .env
```

Generate secure secrets:

```bash
sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')|" .env
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 32 | tr -d '/+=')|" .env
sed -i "s|^SESSION_SECRET=.*|SESSION_SECRET=$(openssl rand -base64 32 | tr -d '/+=')|" .env
sed -i "s|^S3_ACCESS_KEY=.*|S3_ACCESS_KEY=$(openssl rand -hex 12)|" .env
sed -i "s|^S3_SECRET_KEY=.*|S3_SECRET_KEY=$(openssl rand -base64 32 | tr -d '/+=')|" .env
```

## 4. Set the domain in .env

```bash
nano .env
```

Set these values:

```bash
LUMIO_HOST=gallery.your-studio.com
PUBLIC_URL=https://gallery.your-studio.com

# S3 needs its OWN subdomain — a path prefix (…/s3) does NOT work:
# MinIO verifies the AWS V4 signature over the full path incl. bucket,
# so path rewriting breaks every upload. Set BOTH values and add a
# DNS A record for the subdomain pointing to the same server IP:
LUMIO_S3_HOST=s3.your-studio.com
S3_PUBLIC_URL=https://s3.your-studio.com
```

(Without a domain — plain IP testing — leave both S3 values unset: the API
then automatically signs against `http://<host>:9000`; make sure port 9000
is reachable.)

## 5. Start

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

> The images in `docker-compose.prod.yml` point at a private registry that
> is not publicly readable, so `--build` is required: it builds the images
> locally and tags them with those names. A plain `up -d` without `--build`
> fails with a 401 from the registry.

Caddy automatically obtains a Let's Encrypt certificate (takes about 30 seconds). Watch it:

```bash
docker compose logs -f caddy
```

Success looks like this: `certificate obtained successfully ... gallery.your-studio.com`.

## 6. Create an admin user

In single mode Lumio automatically creates a tenant named "My Studio" on first start — that one tenant *is* your studio, and the word "tenant" won't come up again anywhere you work – you don't need a super admin and don't create a tenant manually. Just the first user:

```bash
docker compose exec api npm run create-admin -- \
  --email=you@your-studio.com \
  --password=atleast12chars \
  --name="Your Studio"
```

## 7. Log in

→ `https://gallery.your-studio.com`

On first login create a test gallery, upload an image, share the gallery link, open it from another device. If everything works: you're live.

---

## Enabling optional features (print shop, analytics, …)

Beta/experimental features are behind feature flags and disabled by default.
Self-hosted (no super admin UI) you enable them globally via `.env`:

```bash
FEATURES_ENABLED=print_shop,advanced_analytics
```

Available keys: `print_shop`, `lightroom_plugin`, `advanced_analytics`,
`ai_tagging` (requires the ML worker, `docker-compose.ml.yml`),
`video_streaming_4k`. Restart the API after changing:
`docker compose up -d api`. In multi mode, per-tenant overrides from the
super admin UI take precedence — including for disabling.

Two flags are **on by default** and act as switches to turn something off:
`landing_pages` (see [LANDING_PAGES.md](LANDING_PAGES.md)) and `upload_links`
(public links through which guests upload into a gallery without an account).
In multi mode the operator switches them off per studio in the super admin UI.
With `upload_links` off, every `/u/…` link answers like an unknown link and the
studio no longer offers upload links; existing links are kept and work again
once the flag is back on.

The print shop additionally has **provider-level activation** (normally done
in the super admin UI). Self print always works; for the lab integrations set:

```bash
PRINT_PROVIDERS_ENABLED=prodigi,gelato
```

Each studio then enters its own API credentials under Print shop → Providers.

## Backups

Back up at least two things:

1. **Postgres** – the whole application database (users, galleries, permissions)
2. **S3 bucket** – the actual images/videos

### Nightly Postgres dump

Add to crontab (`crontab -e`):

```cron
0 3 * * * cd /opt/docker/lumio && docker compose exec -T postgres pg_dump -U lumio lumio | gzip > /backup/lumio-$(date +\%Y\%m\%d).sql.gz && find /backup -name "lumio-*.sql.gz" -mtime +14 -delete
```

Keeps 14 days. Then sync off-site (e.g. with `rclone` to a backup provider).

### S3 bucket backup

With MinIO simply rsync the `minio_data` volume. With external S3 (Hetzner, R2, B2) enable versioning + lifecycle – the providers do this in their console.

### Restore test

**Run a restore test on a test VM regularly.** An untested backup is not a backup.

---

## Updates

```bash
cd /opt/docker/lumio
git pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Prisma migrations run automatically on API start. **Take a Postgres dump before every update** – migrations are rarely reversible.

You can see the currently running version with `docker compose logs api | grep "Lumio API ready"`.

---

## Your own external S3 instead of MinIO

MinIO works well for smaller setups (up to ~500 GB). For more volume external S3 pays off:

- **Hetzner Object Storage** – cheap, GDPR, can be in the same datacenter as the server
- **Cloudflare R2** – free egress, good for CDN setups
- **Backblaze B2** – cheapest storage price, slightly higher latency

Setup steps: see [STORAGE.md](STORAGE.md).

**Important with external S3**: set CORS on the bucket! Lumio uploads images directly from the browser to S3 (presigned URLs). Without CORS that fails. Specifically:

```json
{
  "CORSRules": [{
    "AllowedOrigins": ["https://gallery.your-studio.com"],
    "AllowedMethods": ["GET", "PUT", "POST", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }]
}
```

For Hetzner Object Storage additionally set `S3_FORCE_PATH_STYLE=true` and `S3_REGION=fsn1` (or your bucket location).

---

## Behind a proxy or CDN

Rate limits per visitor, the audit log and secure cookies depend on Lumio seeing the real visitor address. It reads it from the `X-Forwarded-For` and `X-Forwarded-Proto` headers that the proxy in front sets, but only from proxies it trusts. Three settings in `.env` control that. Caddy passes on exactly one address, the one it could verify; whatever a visitor writes into the header is dropped.

| Setting | Layer | Default | Meaning |
|---|---|---|---|
| `LUMIO_TRUSTED_PROXIES` | Caddy | `private_ranges` | Addresses or ranges, separated by spaces, whose forwarded headers Caddy accepts |
| `LUMIO_TRUST_DOCKER_GATEWAY` | Caddy | `false` | `true` if a proxy **on the same machine** forwards to Caddy, see below |
| `LUMIO_API_TRUST_PROXY` | API | `true` | `true` (every hop), `false`, a number of hops, or addresses/ranges separated by commas |

Which value fits:

- **Caddy faces the internet directly** (the standard setup): keep the defaults. IPv4 visitors appear with their own address. IPv6 visitors do not, see [IPv6 visitors](#ipv6-visitors).
- **Behind a proxy on another machine in your local network, or in a container on Lumio's Docker network**: keep the defaults, `private_ranges` covers it. To be stricter, set only the proxy's address, e.g. `LUMIO_TRUSTED_PROXIES=192.168.1.10/32`; with `private_ranges`, any device in your local network that reaches Caddy directly counts as a proxy and could state a wrong address. With several such proxies in a row, list the address of each; `private_ranges` only looks one proxy back. List single addresses, never a range such as `172.16.0.0/12` that also contains visitors or a Docker gateway: everything in it could state a wrong address.
- **Behind a proxy on the same machine** (for example Synology DSM, see [SELFHOSTING-SYNOLOGY.md](SELFHOSTING-SYNOLOGY.md), nginx on the host, or a proxy container that forwards to the host's port): needs a change, see [Proxy on the same machine](#proxy-on-the-same-machine).
- **Behind a CDN** (Cloudflare, Bunny …): set the CDN's published IP ranges, e.g. `LUMIO_TRUSTED_PROXIES=173.245.48.0/20 103.21.244.0/22 …`. Without them every visitor appears with the CDN's address and shares one rate limit. With a CDN **and** a proxy of your own, list both. If the CDN reaches your server over IPv6, also enable IPv6 as described below, or remove the AAAA record of the origin.
- **Without the bundled Caddy** (your own proxy talks to the API and the frontend directly): set `LUMIO_API_TRUST_PROXY=1` for exactly one hop, or your proxy's address plus the Docker network's range. The range is needed because the frontend passes the visitor's address on when it renders pages on the server; without it those pages share one rate limit. Do not keep `true` here: it believes the first entry of the header, which a visitor can write.

Behind the bundled Caddy every value of `LUMIO_API_TRUST_PROXY` that trusts Caddy and the frontend gives the same result, because the API only receives one address: `true`, a number of hops, or a list that contains the Docker network's range (plus `fd00::/8` with IPv6 enabled). `false` is for an API without any proxy; behind Caddy all visitors would share one address.

Do not publish the frontend and API ports (3000, 3001). They are bound to `127.0.0.1`; whoever reaches them directly can write any address into the header.

### IPv6 visitors

Lumio's Docker network has no IPv6 by default. If your server is reachable over IPv6 (AAAA record), Docker accepts those connections itself and passes them on from its own gateway address. Lumio then sees that one address for **all** IPv6 visitors: they share one rate limit, and sessions and the audit log show an address like `172.18.0.1`. Lumio does not believe a forwarded address from there, because the visitor could have written it.

To see the real addresses, give the Docker network IPv6 (Docker 27 or newer, on a host with IPv6). Create `docker-compose.override.yml` next to `docker-compose.yml`:

```yaml
networks:
  lumio_net:
    enable_ipv6: true
```

The network has to be recreated, which takes Lumio offline for a moment: `docker compose down`, then `docker compose up -d`. Your data stays (do not add `-v`). If you start Lumio with `-f` options or `COMPOSE_FILE`, add this file there, otherwise Compose ignores it. If another stack uses this network (Umami), stop it first. This is not the default, because it depends on the Docker version and the host, and an update must not recreate your network.

Rate limits count IPv6 visitors per /64 network, not per single address. Docker Desktop (macOS, Windows) hides the address of every visitor, IPv4 included; use a Linux host for a public installation.

### Proxy on the same machine

A proxy that forwards to Caddy's port on the same machine arrives through the same Docker gateway as IPv6 visitors, and Caddy cannot tell the two apart. By default all visitors of such a proxy therefore count under one address. Lumio allows that address more requests in general (3000 instead of 300 per minute), but the strict limits for login, gallery passwords and similar stay shared by everybody. When one is reached, the API log says so once. Which change is right depends on where the proxy runs:

**Directly on the machine** (Synology DSM, nginx or Caddy as a service): set all three lines in `.env`, with your ports, and let the proxy forward to `127.0.0.1` or `localhost`:

```bash
LUMIO_TRUST_DOCKER_GATEWAY=true
CADDY_HTTP_PORT=127.0.0.1:8080
CADDY_HTTPS_PORT=127.0.0.1:8443
```

The `127.0.0.1:` part matters: if Caddy's ports stay reachable over IPv6 while the gateway is trusted, visitors can go around the proxy and choose their address. A firewall such as `ufw` does not replace it, because ports published by Docker bypass its rules.

**In a container** (Traefik, Nginx Proxy Manager, Coolify …): do **not** use the lines above, the container cannot reach `127.0.0.1` of the machine and Lumio would be offline. Attach the proxy to Lumio's network instead and let it forward to `http://lumio_caddy:80`. No setting in `.env` is needed. In the proxy's Compose file:

```yaml
services:
  my-proxy:          # the name of your proxy service
    networks:
      - default
      - lumio_lumio_net
networks:
  lumio_lumio_net:
    external: true
```

The network is called `lumio_lumio_net` if Lumio's folder is named `lumio`; `docker network ls` shows the exact name.

After changing a value, restart with `docker compose up -d` (Caddy and API both read it at start). An invalid `LUMIO_API_TRUST_PROXY` stops the API with a message in its log rather than trusting the wrong thing.

**Check it:** open a gallery from your phone on mobile data (not your Wi-Fi), then

```bash
docker compose logs api --since 2m | grep -o '"remoteAddress":"[^"]*"' | sort | uniq -c
```

Your phone's public address should appear. If you only see a private address (`172.…`, `10.…`, `192.168.…`) or your CDN's, a proxy in between is not trusted yet, or the phone came in over IPv6 (see above).

## Security

- **Never commit `.env`** – it's in `.gitignore`, but check anyway
- **Don't expose the Postgres port externally** – the default is already correct, only reachable internally
- **Storage console (port 9001)** – bound to `127.0.0.1` by default, so it isn't reachable from outside. To open it, use an SSH tunnel (`ssh -L 9001:127.0.0.1:9001 user@your-server`, then http://localhost:9001/rustfs/console/ for RustFS or http://localhost:9001 for MinIO). `MINIO_CONSOLE_BIND_IP` in `.env` changes the address; set it to a private network IP at most, because ports published by Docker bypass `ufw`. The S3 port 9000 stays public on purpose (browser uploads without an S3 subdomain)
- **Encrypt backups** when stored on third-party storage (`gpg`, `restic`, `borg`)
- **SSH key-only login** on the server, no password auth
- **Enable unattended upgrades** for OS patches

---

## Common pitfalls

→ see [TROUBLESHOOTING.md](TROUBLESHOOTING.md)
