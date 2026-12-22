[English](SELFHOSTING.md) · **Deutsch** · [Italiano](SELFHOSTING.it.md)

# Production Self-Hosting

Du hast den Quick-Start durch und willst Lumio jetzt sauber unter deiner eigenen Domain laufen lassen, mit HTTPS und Backups. Dieser Guide nimmt **15 Minuten** und setzt voraus:

- Linux-Server mit öffentlicher IP (Hetzner, Netcup, eigenes Blech – egal),
  **amd64 oder arm64** — beide werden unterstützt
- Eine Domain (z.B. `galerien.dein-studio.de`)
- Docker + Docker Compose v2

Detaillierte Hardware-/Architektur-Voraussetzungen: [REQUIREMENTS.md](REQUIREMENTS.de.md).

Dieser Guide deckt **Single-Studio** ab. Für Multi-Tenant siehe [MULTI_TENANT.md](MULTI_TENANT.de.md).

Betrieb auf einer **Synology-NAS**? Siehe die Synology-Ergänzung: [SELFHOSTING-SYNOLOGY.de.md](SELFHOSTING-SYNOLOGY.de.md).

---

## 1. DNS einrichten

Beim DNS-Anbieter einen A-Record (und ggf. AAAA für IPv6, dann auch [IPv6-Besucher](#ipv6-besucher) lesen) anlegen:

```
galerien.dein-studio.de.   A     <server-ip>
```

TTL erstmal niedrig (300s), kannst du später hochsetzen.

Prüfen:

```bash
dig galerien.dein-studio.de +short
```

Sollte deine Server-IP zurückgeben.

## 2. Firewall öffnen

Auf dem Server (oder per Cloud-Console):

```bash
# UFW als Beispiel
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
```

**Wichtig bei Hetzner Cloud**: zusätzlich zur OS-Firewall gibt es noch die Cloud Firewall in der Hetzner Console – auch dort 80 und 443 freischalten, sonst kommt nichts durch.

## 3. Lumio installieren

```bash
mkdir -p /opt/docker && cd /opt/docker
git clone https://github.com/markusthiel/lumio.git
cd lumio
cp .env.example .env
```

Sichere Secrets generieren:

```bash
sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')|" .env
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 32 | tr -d '/+=')|" .env
sed -i "s|^SESSION_SECRET=.*|SESSION_SECRET=$(openssl rand -base64 32 | tr -d '/+=')|" .env
sed -i "s|^S3_ACCESS_KEY=.*|S3_ACCESS_KEY=$(openssl rand -hex 12)|" .env
sed -i "s|^S3_SECRET_KEY=.*|S3_SECRET_KEY=$(openssl rand -base64 32 | tr -d '/+=')|" .env
```

## 4. Domain in .env eintragen

```bash
nano .env
```

Diese Werte setzen:

```bash
LUMIO_HOST=galerien.dein-studio.de
PUBLIC_URL=https://galerien.dein-studio.de

# S3 braucht eine EIGENE Subdomain — ein Pfad-Präfix (…/s3) funktioniert
# NICHT: MinIO prüft die AWS-V4-Signatur über den vollen Pfad inkl.
# Bucket, Path-Rewriting bricht jeden Upload. Beide Werte setzen und
# einen DNS-A-Record für die Subdomain auf dieselbe Server-IP anlegen:
LUMIO_S3_HOST=s3.dein-studio.de
S3_PUBLIC_URL=https://s3.dein-studio.de
```

(Ohne Domain — reiner IP-Test — beide S3-Werte weglassen: die API
signiert dann automatisch auf `http://<host>:9000`; Port 9000 muss
erreichbar sein.)

## 5. Starten

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

> Die Images in `docker-compose.prod.yml` zeigen auf eine private Registry,
> die nicht öffentlich lesbar ist. Deshalb ist `--build` nötig: damit werden
> die Images lokal gebaut und unter diesen Namen getaggt. Ein `up -d` ohne
> `--build` scheitert mit einem 401 der Registry.

Caddy holt sich automatisch ein Let's-Encrypt-Zertifikat (dauert ca. 30 Sekunden). Beobachten:

```bash
docker compose logs -f caddy
```

Erfolg sieht so aus: `certificate obtained successfully ... galerien.dein-studio.de`.

## 6. Admin-User anlegen

Im Single-Mode legt Lumio beim ersten Start automatisch einen Tenant namens "My Studio" an — dieser eine Tenant *ist* dein Studio, und der Begriff "Tenant" begegnet dir danach nirgends mehr – du brauchst keinen Super-Admin, keinen Tenant manuell erstellen. Nur den ersten User:

```bash
docker compose exec api npm run create-admin -- \
  --email=du@dein-studio.de \
  --password=mindestens12zeichen \
  --name="Dein Studio"
```

## 7. Einloggen

→ `https://galerien.dein-studio.de`

Beim ersten Login Test-Galerie anlegen, ein Bild hochladen, Galerie-Link teilen, von einem anderen Gerät öffnen. Wenn alles funktioniert: läuft.

---

## Optionale Features aktivieren (Print-Shop, Analytics, …)

Beta-/Experimental-Features liegen hinter Feature-Flags und sind
standardmäßig aus. Self-hosted (kein Super-Admin-UI) aktivierst du sie
global über die `.env`:

```bash
FEATURES_ENABLED=print_shop,advanced_analytics
```

Verfügbare Keys: `print_shop`, `lightroom_plugin`, `advanced_analytics`,
`ai_tagging` (braucht den ML-Worker, `docker-compose.ml.yml`),
`video_streaming_4k`. Nach Änderung die API neu starten:
`docker compose up -d api`. Im Multi-Mode gewinnen Per-Tenant-Overrides
aus dem Super-Admin-UI — auch zum Deaktivieren.

Zwei Flags sind **standardmäßig an** und dienen als Schalter zum Abschalten:
`landing_pages` (siehe [LANDING_PAGES.de.md](LANDING_PAGES.de.md)) und
`upload_links` (öffentliche Links, über die Gäste ohne Konto in eine Galerie
hochladen). Im Multi-Mode schaltet der Betreiber sie pro Studio im
Super-Admin-UI ab. Ist `upload_links` aus, antwortet jeder `/u/…`-Link wie ein
unbekannter Link und das Studio bietet keine Upload-Links mehr an; vorhandene
Links bleiben erhalten und funktionieren wieder, sobald das Flag an ist.

Der Print-Shop hat zusätzlich eine **Provider-Ebene** (normalerweise im
Super-Admin-UI geschaltet). Self-Print funktioniert immer; für die
Labor-Anbindungen setzt du:

```bash
PRINT_PROVIDERS_ENABLED=prodigi,gelato
```

Jedes Studio hinterlegt dann eigene API-Zugangsdaten unter
Print-Shop → Provider.

## Backups

Mindestens zwei Sachen sichern:

1. **Postgres** – die ganze Anwendungsdatenbank (User, Galerien, Permissions)
2. **S3-Bucket** – die eigentlichen Bilder/Videos

### Postgres-Dump nightly

In Crontab (`crontab -e`) eintragen:

```cron
0 3 * * * cd /opt/docker/lumio && docker compose exec -T postgres pg_dump -U lumio lumio | gzip > /backup/lumio-$(date +\%Y\%m\%d).sql.gz && find /backup -name "lumio-*.sql.gz" -mtime +14 -delete
```

Speichert 14 Tage. Anschließend nach extern syncen (z.B. mit `rclone` zu einem Backup-Provider).

### S3-Bucket-Backup

Bei MinIO einfach das `minio_data`-Volume rsyncen. Bei externem S3 (Hetzner, R2, B2) Versioning + Lifecycle aktivieren – machen die Provider in der Console.

### Restore-Test

**Mache regelmäßig einen Restore-Test auf einer Test-VM.** Ein nicht-getestetes Backup ist kein Backup.

---

## Updates

```bash
cd /opt/docker/lumio
git pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Prisma-Migrationen laufen automatisch beim API-Start. **Vor jedem Update Postgres-Dump anlegen** – Migrations sind selten reversibel.

Aktuell laufende Version siehst du in `docker compose logs api | grep "Lumio API ready"`.

---

## Eigenes externes S3 statt MinIO

MinIO funktioniert für kleinere Setups (bis ~500 GB) gut. Für mehr Volumen lohnt sich externes S3:

- **Hetzner Object Storage** – günstig, DSGVO, gleicher Datacenter wie der Server möglich
- **Cloudflare R2** – kostenloser Egress, gut für CDN-Setups
- **Backblaze B2** – günstigster Storage-Preis, etwas höhere Latenz

Setup-Schritte: siehe [STORAGE.md](STORAGE.de.md).

**Wichtig bei externem S3**: CORS am Bucket setzen! Lumio uploadet Bilder direkt vom Browser zu S3 (presigned URLs). Ohne CORS scheitert das. Konkret:

```json
{
  "CORSRules": [{
    "AllowedOrigins": ["https://galerien.dein-studio.de"],
    "AllowedMethods": ["GET", "PUT", "POST", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }]
}
```

Bei Hetzner Object Storage zusätzlich `S3_FORCE_PATH_STYLE=true` und `S3_REGION=fsn1` (oder dein Bucket-Standort).

---

## Hinter einem Proxy oder CDN

Rate-Limits pro Besucher, das Audit-Log und sichere Cookies hängen davon ab, dass Lumio die echte Besucher-Adresse sieht. Es liest sie aus den Headern `X-Forwarded-For` und `X-Forwarded-Proto`, die der Proxy davor setzt, aber nur von Proxys, denen es vertraut. Drei Einstellungen in der `.env` steuern das. Caddy reicht genau eine Adresse weiter, nämlich die, die er prüfen konnte; was ein Besucher selbst in den Header schreibt, wird verworfen.

| Einstellung | Ebene | Standard | Bedeutung |
|---|---|---|---|
| `LUMIO_TRUSTED_PROXIES` | Caddy | `private_ranges` | Adressen oder Bereiche, durch Leerzeichen getrennt, deren Weiterleitungs-Header Caddy übernimmt |
| `LUMIO_TRUST_DOCKER_GATEWAY` | Caddy | `false` | `true`, wenn ein Proxy **auf demselben Rechner** an Caddy weiterleitet, siehe unten |
| `LUMIO_API_TRUST_PROXY` | API | `true` | `true` (alle Hops), `false`, eine Anzahl Hops oder Adressen/Bereiche, durch Kommas getrennt |

Welcher Wert passt:

- **Caddy steht direkt im Internet** (der Standardaufbau): Standardwerte lassen. IPv4-Besucher erscheinen mit ihrer eigenen Adresse. IPv6-Besucher nicht, siehe [IPv6-Besucher](#ipv6-besucher).
- **Hinter einem Proxy auf einem anderen Rechner im lokalen Netz oder in einem Container in Lumios Docker-Netz**: Standardwerte lassen, `private_ranges` deckt das ab. Strenger geht es mit nur der Adresse des Proxys, z. B. `LUMIO_TRUSTED_PROXIES=192.168.1.10/32`; mit `private_ranges` gilt jedes Gerät im lokalen Netz, das Caddy direkt erreicht, als Proxy und könnte eine falsche Adresse angeben. Bei mehreren solchen Proxys hintereinander die Adresse jedes einzelnen eintragen; `private_ranges` schaut nur einen Proxy zurück. Einzelne Adressen eintragen, nie einen Bereich wie `172.16.0.0/12`, in dem auch Besucher oder ein Docker-Gateway liegen: Alles darin könnte eine falsche Adresse angeben.
- **Hinter einem Proxy auf demselben Rechner** (z. B. Synology DSM, siehe [SELFHOSTING-SYNOLOGY.de.md](SELFHOSTING-SYNOLOGY.de.md), nginx auf dem Host oder ein Proxy-Container, der an den Port des Hosts weiterleitet): braucht eine Anpassung, siehe [Proxy auf demselben Rechner](#proxy-auf-demselben-rechner).
- **Hinter einem CDN** (Cloudflare, Bunny …): die veröffentlichten IP-Bereiche des CDN eintragen, z. B. `LUMIO_TRUSTED_PROXIES=173.245.48.0/20 103.21.244.0/22 …`. Ohne sie erscheint jeder Besucher mit der Adresse des CDN und alle teilen sich ein Rate-Limit. Mit CDN **und** eigenem Proxy beide eintragen. Erreicht das CDN deinen Server über IPv6, zusätzlich IPv6 wie unten beschrieben einschalten oder den AAAA-Record des Ursprungsservers entfernen.
- **Ohne den mitgelieferten Caddy** (dein eigener Proxy spricht direkt mit API und Frontend): `LUMIO_API_TRUST_PROXY=1` für genau einen Hop setzen, oder die Adresse deines Proxys plus den Bereich des Docker-Netzes. Der Bereich ist nötig, weil das Frontend die Besucher-Adresse weiterreicht, wenn es Seiten auf dem Server rendert; ohne ihn teilen sich diese Seiten ein Rate-Limit. Hier nicht bei `true` bleiben: Das glaubt dem ersten Eintrag des Headers, und den kann ein Besucher selbst schreiben.

Hinter dem mitgelieferten Caddy liefert jeder Wert von `LUMIO_API_TRUST_PROXY`, der Caddy und dem Frontend vertraut, dasselbe Ergebnis, weil die API nur eine Adresse bekommt: `true`, eine Anzahl Hops oder eine Liste, die den Bereich des Docker-Netzes enthält (mit eingeschaltetem IPv6 zusätzlich `fd00::/8`). `false` ist für eine API ganz ohne Proxy; hinter Caddy würden sich alle Besucher eine Adresse teilen.

Die Ports von Frontend und API (3000, 3001) nicht veröffentlichen. Sie sind an `127.0.0.1` gebunden; wer sie direkt erreicht, kann jede Adresse in den Header schreiben.

### IPv6-Besucher

Lumios Docker-Netz hat standardmäßig kein IPv6. Ist dein Server über IPv6 erreichbar (AAAA-Record), nimmt Docker diese Verbindungen selbst an und reicht sie von seiner eigenen Gateway-Adresse weiter. Lumio sieht dann für **alle** IPv6-Besucher diese eine Adresse: Sie teilen sich ein Rate-Limit, und Sitzungen und Audit-Log zeigen eine Adresse wie `172.18.0.1`. Einer von dort weitergeleiteten Adresse glaubt Lumio nicht, denn der Besucher könnte sie selbst geschrieben haben.

Um die echten Adressen zu sehen, gib dem Docker-Netz IPv6 (Docker 27 oder neuer, auf einem Host mit IPv6). Lege neben `docker-compose.yml` die Datei `docker-compose.override.yml` an:

```yaml
networks:
  lumio_net:
    enable_ipv6: true
```

Das Netz muss neu angelegt werden, Lumio ist dabei kurz offline: `docker compose down`, danach `docker compose up -d`. Deine Daten bleiben erhalten (kein `-v` anhängen). Startest du Lumio mit `-f`-Optionen oder `COMPOSE_FILE`, trage die Datei dort mit ein, sonst ignoriert Compose sie. Nutzt ein anderer Stack dieses Netz (Umami), stoppe ihn vorher. Das ist nicht der Standard, weil es von Docker-Version und Host abhängt und ein Update dein Netz nicht neu anlegen darf.

Rate-Limits zählen IPv6-Besucher pro /64-Netz, nicht pro einzelner Adresse. Docker Desktop (macOS, Windows) verbirgt die Adresse jedes Besuchers, auch bei IPv4; für eine öffentliche Installation einen Linux-Host nehmen.

### Proxy auf demselben Rechner

Ein Proxy, der an Caddys Port auf demselben Rechner weiterleitet, kommt über dasselbe Docker-Gateway an wie IPv6-Besucher, und Caddy kann beide nicht unterscheiden. Standardmäßig zählen deshalb alle Besucher eines solchen Proxys unter einer Adresse. Lumio erlaubt dieser Adresse allgemein mehr Anfragen (3000 statt 300 pro Minute), die strengen Grenzen für Login, Galerie-Passwörter und Ähnliches teilen sich aber alle. Wird eine davon erreicht, steht das einmal im API-Log. Welche Anpassung passt, hängt davon ab, wo der Proxy läuft:

**Direkt auf dem Rechner** (Synology DSM, nginx oder Caddy als Dienst): alle drei Zeilen in der `.env` setzen, mit deinen Ports, und den Proxy an `127.0.0.1` oder `localhost` weiterleiten lassen:

```bash
LUMIO_TRUST_DOCKER_GATEWAY=true
CADDY_HTTP_PORT=127.0.0.1:8080
CADDY_HTTPS_PORT=127.0.0.1:8443
```

Der Teil `127.0.0.1:` ist wichtig: Bleiben Caddys Ports über IPv6 erreichbar, während dem Gateway vertraut wird, können Besucher den Proxy umgehen und ihre Adresse selbst wählen. Eine Firewall wie `ufw` ersetzt das nicht, weil von Docker veröffentlichte Ports an ihren Regeln vorbeigehen.

**In einem Container** (Traefik, Nginx Proxy Manager, Coolify …): die Zeilen oben **nicht** verwenden, der Container erreicht `127.0.0.1` des Rechners nicht und Lumio wäre offline. Stattdessen den Proxy an Lumios Netz hängen und an `http://lumio_caddy:80` weiterleiten lassen. In der `.env` ist nichts nötig. In der Compose-Datei des Proxys:

```yaml
services:
  my-proxy:          # Name deines Proxy-Dienstes
    networks:
      - default
      - lumio_lumio_net
networks:
  lumio_lumio_net:
    external: true
```

Das Netz heißt `lumio_lumio_net`, wenn Lumios Ordner `lumio` heißt; `docker network ls` zeigt den genauen Namen.

Nach einer Änderung mit `docker compose up -d` neu starten (Caddy und API lesen den Wert beim Start). Ein ungültiger Wert für `LUMIO_API_TRUST_PROXY` hält die API mit einer Meldung im Log an, statt dem Falschen zu vertrauen.

**Prüfen:** eine Galerie vom Handy im Mobilfunknetz öffnen (nicht im WLAN), dann

```bash
docker compose logs api --since 2m | grep -o '"remoteAddress":"[^"]*"' | sort | uniq -c
```

Die öffentliche Adresse des Handys sollte auftauchen. Siehst du nur private Adressen (`172.…`, `10.…`, `192.168.…`) oder die deines CDN, wird einem Proxy dazwischen noch nicht vertraut, oder das Handy kam über IPv6 (siehe oben).

## Sicherheit

- **`.env` niemals committen** – steht in `.gitignore`, aber check trotzdem
- **Postgres-Port nicht nach außen exponieren** – Default schon korrekt, nur intern erreichbar
- **Speicher-Konsole (Port 9001)** – standardmäßig an `127.0.0.1` gebunden und damit von außen nicht erreichbar. Zum Öffnen einen SSH-Tunnel nutzen (`ssh -L 9001:127.0.0.1:9001 user@dein-server`, dann http://localhost:9001/rustfs/console/ bei RustFS bzw. http://localhost:9001 bei MinIO). `MINIO_CONSOLE_BIND_IP` in der `.env` ändert die Adresse; höchstens auf eine private Netz-IP setzen, denn von Docker veröffentlichte Ports umgehen `ufw`. Der S3-Port 9000 bleibt bewusst öffentlich (Browser-Uploads ohne S3-Subdomain)
- **Backups verschlüsseln** wenn auf fremdem Storage gelagert (`gpg`, `restic`, `borg`)
- **SSH-Key-only Login** auf dem Server, keine Passwort-Auth
- **Unattended-Upgrades** für OS-Patches aktivieren

---

## Häufige Stolperfallen

→ siehe [TROUBLESHOOTING.md](TROUBLESHOOTING.de.md)
