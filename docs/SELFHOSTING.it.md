[English](SELFHOSTING.md) · [Deutsch](SELFHOSTING.de.md) · **Italiano**

# Production Self-Hosting

Hai finito la Quick Start e ora vuoi far girare Lumio in modo pulito sotto
il tuo dominio, con HTTPS e backup. Questa guida richiede **15 minuti** e
presuppone:

- Un server Linux con IP pubblico (Hetzner, Netcup, hardware tuo – non
  importa), **amd64 o arm64** — entrambi supportati
- Un dominio (es. `gallery.your-studio.com`)
- Docker + Docker Compose v2

Requisiti dettagliati hardware/architettura: [REQUIREMENTS.md](REQUIREMENTS.it.md).

Questa guida copre lo **studio singolo**. Per il multi-tenant vedi
[MULTI_TENANT.md](MULTI_TENANT.it.md).

In esecuzione su un **NAS Synology**? Vedi il complemento specifico per
Synology: [SELFHOSTING-SYNOLOGY.md](SELFHOSTING-SYNOLOGY.it.md).

---

## 1. Configura il DNS

Presso il tuo provider DNS, crea un record A (e opzionalmente AAAA per
IPv6, in tal caso leggi anche [Visitatori IPv6](#visitatori-ipv6)):

```
gallery.your-studio.com.   A     <server-ip>
```

Tieni il TTL basso per ora (300s); puoi alzarlo più avanti.

Verifica:

```bash
dig gallery.your-studio.com +short
```

Dovrebbe restituire l'IP del tuo server.

## 2. Apri il firewall

Sul server (o tramite la console cloud):

```bash
# UFW as an example
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
```

**Importante su Hetzner Cloud**: oltre al firewall del sistema operativo
c'è anche il Cloud Firewall nella console Hetzner – apri 80 e 443 anche lì,
altrimenti non passa nulla.

## 3. Installa Lumio

```bash
mkdir -p /opt/docker && cd /opt/docker
git clone https://github.com/markusthiel/lumio.git
cd lumio
cp .env.example .env
```

Genera secrets sicuri:

```bash
sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')|" .env
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 32 | tr -d '/+=')|" .env
sed -i "s|^SESSION_SECRET=.*|SESSION_SECRET=$(openssl rand -base64 32 | tr -d '/+=')|" .env
sed -i "s|^S3_ACCESS_KEY=.*|S3_ACCESS_KEY=$(openssl rand -hex 12)|" .env
sed -i "s|^S3_SECRET_KEY=.*|S3_SECRET_KEY=$(openssl rand -base64 32 | tr -d '/+=')|" .env
```

## 4. Imposta il dominio in .env

```bash
nano .env
```

Imposta questi valori:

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

(Senza un dominio — solo test via IP — lascia entrambi i valori S3 non
impostati: l'API allora firma automaticamente contro `http://<host>:9000`;
assicurati che la porta 9000 sia raggiungibile.)

## 5. Avvia

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

> Le immagini in `docker-compose.prod.yml` puntano a un registry privato che
> non è leggibile pubblicamente, quindi `--build` è necessario: costruisce le
> immagini localmente e le etichetta con quei nomi. Un `up -d` senza `--build`
> fallisce con un 401 del registry.

Caddy ottiene automaticamente un certificato Let's Encrypt (richiede circa
30 secondi). Osservalo:

```bash
docker compose logs -f caddy
```

Il successo si presenta così: `certificate obtained successfully ...
gallery.your-studio.com`.

## 6. Crea un utente admin

In modalità single Lumio crea automaticamente un tenant chiamato "My
Studio" al primo avvio – non ti serve un super admin e non devi creare un
tenant manualmente. Quell'unico tenant *è* il tuo studio, e la parola
"tenant" non ricomparirà da nessuna parte in cui lavori. Solo il primo
utente:

```bash
docker compose exec api npm run create-admin -- \
  --email=you@your-studio.com \
  --password=atleast12chars \
  --name="Your Studio"
```

## 7. Accedi

→ `https://gallery.your-studio.com`

Al primo login crea una galleria di prova, carica un'immagine, condividi il
link della galleria, aprilo da un altro dispositivo. Se tutto funziona: sei
live.

---

## Attivare funzionalità opzionali (print shop, analytics, …)

Le funzionalità beta/sperimentali sono dietro feature flag e disattivate di
default. In self-hosting (senza UI super admin) le attivi globalmente
tramite `.env`:

```bash
FEATURES_ENABLED=print_shop,advanced_analytics
```

Chiavi disponibili: `print_shop`, `lightroom_plugin`, `advanced_analytics`,
`ai_tagging` (richiede il worker ML, `docker-compose.ml.yml`),
`video_streaming_4k`. Riavvia l'API dopo la modifica:
`docker compose up -d api`. In modalità multi, gli override per tenant
dalla UI super admin hanno la precedenza — anche per disattivare.

Due flag sono **attivi per impostazione predefinita** e servono da interruttori
per spegnere qualcosa: `landing_pages` (vedi [LANDING_PAGES.it.md](LANDING_PAGES.it.md))
e `upload_links` (link pubblici con cui gli ospiti caricano in una galleria
senza account). In modalità multi il gestore li disattiva per studio nella UI
super admin. Con `upload_links` spento, ogni link `/u/…` risponde come un link
sconosciuto e lo studio non offre più link di caricamento; i link esistenti
restano e tornano a funzionare quando il flag viene riattivato.

Il print shop ha inoltre un'**attivazione a livello di provider**
(normalmente fatta nella UI super admin). La stampa in proprio funziona
sempre; per le integrazioni con i laboratori imposta:

```bash
PRINT_PROVIDERS_ENABLED=prodigi,gelato
```

Ogni studio inserisce poi le proprie credenziali API sotto Print shop →
Providers.

## Backup

Fai il backup di almeno due cose:

1. **Postgres** – l'intero database dell'applicazione (utenti, gallerie,
   permessi)
2. **Bucket S3** – le immagini/video veri e propri

### Dump notturno di Postgres

Aggiungi a crontab (`crontab -e`):

```cron
0 3 * * * cd /opt/docker/lumio && docker compose exec -T postgres pg_dump -U lumio lumio | gzip > /backup/lumio-$(date +\%Y\%m\%d).sql.gz && find /backup -name "lumio-*.sql.gz" -mtime +14 -delete
```

Mantiene 14 giorni. Poi sincronizza fuori sede (es. con `rclone` verso un
provider di backup).

### Backup del bucket S3

Con MinIO basta fare rsync del volume `minio_data`. Con S3 esterno
(Hetzner, R2, B2) attiva versioning + lifecycle – i provider lo fanno dalla
loro console.

### Test di restore

**Esegui regolarmente un test di restore su una VM di prova.** Un backup
non testato non è un backup.

---

## Aggiornamenti

```bash
cd /opt/docker/lumio
git pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Le migrazioni Prisma vengono eseguite automaticamente all'avvio dell'API.
**Fai un dump di Postgres prima di ogni aggiornamento** – le migrazioni
raramente sono reversibili.

Puoi vedere la versione attualmente in esecuzione con
`docker compose logs api | grep "Lumio API ready"`.

---

## Il tuo S3 esterno al posto di MinIO

MinIO funziona bene per setup più piccoli (fino a ~500 GB). Per volumi
maggiori conviene un S3 esterno:

- **Hetzner Object Storage** – economico, GDPR, può stare nello stesso
  datacenter del server
- **Cloudflare R2** – egress gratuito, ottimo per setup CDN
- **Backblaze B2** – prezzo di archiviazione più economico, latenza
  leggermente più alta

Passaggi di configurazione: vedi [STORAGE.md](STORAGE.it.md).

**Importante con S3 esterno**: imposta il CORS sul bucket! Lumio carica le
immagini direttamente dal browser a S3 (URL presigned). Senza CORS
fallisce. Nello specifico:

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

Per Hetzner Object Storage imposta inoltre `S3_FORCE_PATH_STYLE=true` e
`S3_REGION=fsn1` (o la posizione del tuo bucket).

---

## Dietro un proxy o una CDN

I limiti di richieste per visitatore, il registro di audit e i cookie sicuri dipendono dal fatto che Lumio veda il vero indirizzo del visitatore. Lo legge dalle intestazioni `X-Forwarded-For` e `X-Forwarded-Proto` impostate dal proxy davanti, ma solo dai proxy di cui si fida. Tre impostazioni nel `.env` lo controllano. Caddy inoltra un solo indirizzo, quello che ha potuto verificare; ciò che un visitatore scrive da sé nell'intestazione viene scartato.

| Impostazione | Livello | Predefinito | Significato |
|---|---|---|---|
| `LUMIO_TRUSTED_PROXIES` | Caddy | `private_ranges` | Indirizzi o intervalli, separati da spazi, di cui Caddy accetta le intestazioni inoltrate |
| `LUMIO_TRUST_DOCKER_GATEWAY` | Caddy | `false` | `true` se un proxy **sulla stessa macchina** inoltra a Caddy, vedi sotto |
| `LUMIO_API_TRUST_PROXY` | API | `true` | `true` (tutti i passaggi), `false`, un numero di passaggi o indirizzi/intervalli separati da virgole |

Quale valore scegliere:

- **Caddy è esposto direttamente a internet** (configurazione standard): lascia i valori predefiniti. I visitatori IPv4 appaiono con il proprio indirizzo. Quelli IPv6 no, vedi [Visitatori IPv6](#visitatori-ipv6).
- **Dietro un proxy su un'altra macchina della rete locale o in un container nella rete Docker di Lumio**: lascia i valori predefiniti, `private_ranges` lo copre. Per essere più restrittivo, indica solo l'indirizzo del proxy, ad es. `LUMIO_TRUSTED_PROXIES=192.168.1.10/32`; con `private_ranges` ogni dispositivo della rete locale che raggiunge Caddy direttamente vale come proxy e potrebbe indicare un indirizzo falso. Con più proxy di questo tipo in fila, indica l'indirizzo di ciascuno; `private_ranges` risale di un solo proxy. Indica singoli indirizzi, mai un intervallo come `172.16.0.0/12` che contiene anche visitatori o un gateway Docker: tutto ciò che vi rientra potrebbe indicare un indirizzo falso.
- **Dietro un proxy sulla stessa macchina** (per esempio Synology DSM, vedi [SELFHOSTING-SYNOLOGY.it.md](SELFHOSTING-SYNOLOGY.it.md), nginx sull'host o un container proxy che inoltra alla porta dell'host): richiede una modifica, vedi [Proxy sulla stessa macchina](#proxy-sulla-stessa-macchina).
- **Dietro una CDN** (Cloudflare, Bunny …): inserisci gli intervalli IP pubblicati dalla CDN, ad es. `LUMIO_TRUSTED_PROXIES=173.245.48.0/20 103.21.244.0/22 …`. Senza di essi ogni visitatore appare con l'indirizzo della CDN e tutti condividono un unico limite. Con una CDN **e** un proxy tuo, indica entrambi. Se la CDN raggiunge il tuo server via IPv6, attiva anche IPv6 come descritto sotto, oppure rimuovi il record AAAA del server di origine.
- **Senza il Caddy incluso** (il tuo proxy parla direttamente con l'API e il frontend): imposta `LUMIO_API_TRUST_PROXY=1` per esattamente un passaggio, oppure l'indirizzo del tuo proxy più l'intervallo della rete Docker. L'intervallo serve perché il frontend inoltra l'indirizzo del visitatore quando genera le pagine sul server; senza, quelle pagine condividono un unico limite. Non lasciare `true` in questo caso: si fida della prima voce dell'intestazione, che un visitatore può scrivere da sé.

Dietro il Caddy incluso, ogni valore di `LUMIO_API_TRUST_PROXY` che si fida di Caddy e del frontend dà lo stesso risultato, perché l'API riceve un solo indirizzo: `true`, un numero di passaggi o un elenco che contiene l'intervallo della rete Docker (con IPv6 attivo anche `fd00::/8`). `false` è per un'API senza alcun proxy; dietro Caddy tutti i visitatori condividerebbero un indirizzo.

Non pubblicare le porte del frontend e dell'API (3000, 3001). Sono associate a `127.0.0.1`; chi le raggiunge direttamente può scrivere qualsiasi indirizzo nell'intestazione.

### Visitatori IPv6

La rete Docker di Lumio non ha IPv6 per impostazione predefinita. Se il tuo server è raggiungibile via IPv6 (record AAAA), Docker accetta da sé queste connessioni e le inoltra dal proprio indirizzo di gateway. Lumio vede quindi quell'unico indirizzo per **tutti** i visitatori IPv6: condividono un unico limite, e le sessioni e il registro di audit mostrano un indirizzo come `172.18.0.1`. Lumio non si fida di un indirizzo inoltrato da lì, perché potrebbe averlo scritto il visitatore.

Per vedere gli indirizzi reali, attiva IPv6 nella rete Docker (Docker 27 o successivo, su un host con IPv6). Crea `docker-compose.override.yml` accanto a `docker-compose.yml`:

```yaml
networks:
  lumio_net:
    enable_ipv6: true
```

La rete va ricreata, e Lumio resta offline per un momento: `docker compose down`, poi `docker compose up -d`. I dati restano (non aggiungere `-v`). Se avvii Lumio con opzioni `-f` o `COMPOSE_FILE`, aggiungi lì questo file, altrimenti Compose lo ignora. Se un altro stack usa questa rete (Umami), fermalo prima. Non è l'impostazione predefinita, perché dipende dalla versione di Docker e dall'host, e un aggiornamento non deve ricreare la tua rete.

I limiti contano i visitatori IPv6 per rete /64, non per singolo indirizzo. Docker Desktop (macOS, Windows) nasconde l'indirizzo di ogni visitatore, anche IPv4; per un'installazione pubblica usa un host Linux.

### Proxy sulla stessa macchina

Un proxy che inoltra alla porta di Caddy sulla stessa macchina arriva dallo stesso gateway Docker dei visitatori IPv6, e Caddy non può distinguerli. Per impostazione predefinita tutti i visitatori di un tale proxy contano quindi sotto un solo indirizzo. Lumio concede a quell'indirizzo più richieste in generale (3000 invece di 300 al minuto), ma i limiti severi per login, password delle gallerie e simili restano condivisi da tutti. Quando se ne raggiunge uno, il log dell'API lo segnala una volta. La modifica giusta dipende da dove gira il proxy:

**Direttamente sulla macchina** (Synology DSM, nginx o Caddy come servizio): imposta tutte e tre le righe nel `.env`, con le tue porte, e fai inoltrare il proxy a `127.0.0.1` o `localhost`:

```bash
LUMIO_TRUST_DOCKER_GATEWAY=true
CADDY_HTTP_PORT=127.0.0.1:8080
CADDY_HTTPS_PORT=127.0.0.1:8443
```

La parte `127.0.0.1:` è importante: se le porte di Caddy restano raggiungibili via IPv6 mentre ci si fida del gateway, i visitatori possono aggirare il proxy e scegliere il proprio indirizzo. Un firewall come `ufw` non la sostituisce, perché le porte pubblicate da Docker ne aggirano le regole.

**In un container** (Traefik, Nginx Proxy Manager, Coolify …): **non** usare le righe sopra, il container non raggiunge `127.0.0.1` della macchina e Lumio sarebbe offline. Collega invece il proxy alla rete di Lumio e fallo inoltrare a `http://lumio_caddy:80`. Nel `.env` non serve nulla. Nel file Compose del proxy:

```yaml
services:
  my-proxy:          # il nome del tuo servizio proxy
    networks:
      - default
      - lumio_lumio_net
networks:
  lumio_lumio_net:
    external: true
```

La rete si chiama `lumio_lumio_net` se la cartella di Lumio si chiama `lumio`; `docker network ls` mostra il nome esatto.

Dopo una modifica riavvia con `docker compose up -d` (Caddy e API leggono il valore all'avvio). Un valore non valido per `LUMIO_API_TRUST_PROXY` ferma l'API con un messaggio nel log, invece di fidarsi della cosa sbagliata.

**Verifica:** apri una galleria dal telefono con la rete mobile (non dal Wi-Fi), poi

```bash
docker compose logs api --since 2m | grep -o '"remoteAddress":"[^"]*"' | sort | uniq -c
```

Dovrebbe comparire l'indirizzo pubblico del telefono. Se vedi solo indirizzi privati (`172.…`, `10.…`, `192.168.…`) o quello della tua CDN, un proxy intermedio non è ancora considerato attendibile, oppure il telefono è arrivato via IPv6 (vedi sopra).

## Sicurezza

- **Non fare mai commit di `.env`** – è in `.gitignore`, ma controlla
  comunque
- **Non esporre la porta Postgres verso l'esterno** – il default è già
  corretto, raggiungibile solo internamente
- **Console dello storage (porta 9001)** – di default è in ascolto solo su
  `127.0.0.1` e quindi non è raggiungibile dall'esterno. Per aprirla usa un
  tunnel SSH (`ssh -L 9001:127.0.0.1:9001 user@tuo-server`, poi
  http://localhost:9001/rustfs/console/ con RustFS oppure
  http://localhost:9001 con MinIO). `MINIO_CONSOLE_BIND_IP` nel file `.env`
  cambia l'indirizzo; impostalo al massimo su un IP di rete privata, perché
  le porte pubblicate da Docker aggirano `ufw`. La porta S3
  9000 resta pubblica di proposito (upload dal browser senza sottodominio S3)
- **Cripta i backup** quando sono archiviati su storage di terze parti
  (`gpg`, `restic`, `borg`)
- **Login SSH solo con chiave** sul server, nessuna autenticazione via
  password
- **Attiva gli unattended upgrades** per le patch del sistema operativo

---

## Insidie comuni

→ vedi [TROUBLESHOOTING.md](TROUBLESHOOTING.it.md)
