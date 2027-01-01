[English](MULTI_TENANT.md) · **Deutsch** · [Italiano](MULTI_TENANT.it.md)

# Multi-Tenant-Setup

> ⚠️ **Lizenzhinweis:** Lumio multi-tenant für die **eigene Organisation oder eine Agentur** zu betreiben (mehrere selbst betriebene Marken/Kunden) ist uneingeschränkt erlaubt. Lumio als **kommerziellen SaaS-Dienst für Dritte** anzubieten, der mit dem gehosteten Angebot des Herstellers konkurriert, ist *Competing Use* und unter der FSL-1.1-ALv2 **nicht** ohne Weiteres gestattet — dafür ist eine kommerzielle Lizenz nötig. Siehe [LICENSE](../LICENSE).

> **Tenant oder Studio?** Dasselbe. Eine Zeile, zwei Wörter: *Tenant* sagen wir,
> wenn es um Verwaltung und Isolation geht (anlegen, sperren, archivieren,
> abrechnen, routen), *Studio*, wenn es um die Menschen darin geht. Der
> Super-Admin-Bereich spricht deshalb von Tenants, die Studio-Oberfläche nie.

Lumio kann mehrere Tenants (Studios/Foto-Kunden) auf derselben
Installation betreiben. Dieses Dokument beschreibt, wie ein neuer
Tenant erreichbar wird — DB + UI legen ihn an, aber damit die richtige
URL auch beim richtigen Tenant landet, brauchst du eines der drei
Routing-Verfahren unten.

Wenn du gerade SaaS aufbaust und unter 20 Kunden hast, ist **Verfahren B
(Custom-Domains pro Kunde)** der empfohlene Weg. Wildcards lohnen sich
erst, wenn manuelles Caddyfile-Editieren pro Kunde lästig wird.

## Wie die Tenant-Auflösung funktioniert

Wenn ein API-Request reinkommt, läuft die Tenant-Auflösung in dieser
Reihenfolge ab (siehe `apps/api/src/plugins/auth.ts:resolveTenant`):

1. **Eingeloggter User** (Cookie) — die Session weiß welcher Tenant
2. **`X-Lumio-Tenant`-Header** — für die Mobile-App und API-Clients
3. **Subdomain** — `studio-mueller.lumio-cloud.de` matched gegen
   `tenants.slug`, vorausgesetzt `LUMIO_DOMAIN_BASE` ist gesetzt
4. **Custom-Domain** — `studio-mueller.de` matched gegen
   `tenants.customDomain`
5. **Single-Mode-Fallback** — wenn nur ein Tenant existiert, wird der
   genommen

Sobald du den zweiten Tenant anlegst, fällt Schritt 5 weg — du musst
2, 3 oder 4 nutzen.

**Custom-Domains übernehmen nie einen Host, der schon etwas bedeutet.**
Eine Custom-Domain darf unter `LUMIO_DOMAIN_BASE` liegen (siehe „Wenn du
noch keine Custom-Domain hast" unten), aber:

- `<slug>.<base>` gehört immer dem Tenant mit diesem Slug. Eine
  Custom-Domain `mueller.lumio-cloud.de` wirkt nur, solange kein Tenant
  den Slug `mueller` hat, und kein Tenant bekommt diesen Slug, solange
  ein anderer ihn als Custom-Domain nutzt (Sign-up, Super-Admin und
  Studio-Einstellungen melden „bereits vergeben").
- Die Basis-Domain selbst, der Host von `PUBLIC_URL` und die
  Plattform-Subdomains `www`, `studio`, `api`, `admin` und `app` können
  nie Custom-Domain sein, und kein Tenant bekommt einen Slug, dessen
  `<slug>.<base>` einer davon ist (z.B. Slug `portal` bei
  `PUBLIC_URL=https://portal.lumio-cloud.de`).
- Studios können selbst nur Domains außerhalb von `LUMIO_DOMAIN_BASE`
  eintragen; eine Domain darunter setzt der Super-Admin.

Ältere Installationen können noch einen solchen Wert enthalten. Die API
ignoriert ihn (der Slug-Inhaber behält seinen Host, Links nutzen die
eigene Subdomain des Tenants, im Single-Mode `PUBLIC_URL`) und schreibt
im Multi-Mode beim Start eine Warnung mit den Tenant-IDs ins Log. Diese
Domains im Super-Admin leeren oder ändern: Ein gelisteter Eintrag wird
wieder aktiv, wenn das kollidierende Studio später gelöscht oder
umbenannt wird.

**Galerie-Links.** Galerie-Slugs sind pro Studio eindeutig, nicht pro
Installation — zwei Studios können also denselben lesbaren Slug nutzen. Ein
Galerie-Link (`/g/<slug>`) wird gegen das Studio aufgelöst, das die
Tenant-Auflösung liefert. Bei einem anonymen Besucher, also einem Kunden des
Studios, kommt das aus dem Host (Schritte 3 und 4); eine Galerie öffnet sich
also auf der Domain ihres eigenen Studios. Lässt sich kein Studio bestimmen —
etwa bei einer Multi-Tenant-Installation ohne Subdomains oder Custom-Domains
pro Studio —, wird der Slug über alle Studios gesucht, und die Galerie öffnet sich nur,
wenn genau eine ihn hat; sind es mehrere, liefert der Link 404. Slugs sind
heute zufällig, das Thema entsteht also erst, wenn Studios ihren Slug selbst
wählen können und zwei denselben wählen. Eine Single-Studio-Installation sucht
Slugs immer über die ganze Installation.

---

## Verfahren B: Custom-Domains pro Kunde (empfohlen für die ersten Kunden)

Jeder Kunde bekommt seine eigene Domain wie `studio-mueller.de` oder
eine schöne Subdomain wie `mueller.lumio.app`. Pro Domain ein
Caddyfile-Block (am externen Caddy), Cert wird per HTTP-Challenge
automatisch geholt — kein DNS-Plugin nötig, läuft mit dem Stock-Caddy.

### Schritte für einen neuen Kunden

1. **DNS-Eintrag** — Kunde (oder du) zeigt seine Domain auf deine IP:
   ```
   studio-mueller.de    A    <IP des externen Caddy-Hosts>
   ```

2. **Externer Caddy** — Block ergänzen:
   ```caddyfile
   studio-mueller.de {
       reverse_proxy 192.168.178.90:32080
   }
   ```
   Dann `caddy reload` (oder Caddy-Container neu starten). Cert wird
   per HTTP-Challenge automatisch geholt sobald die Domain auflöst.

3. **Im Super-Admin** auf `https://studio.lumio-cloud.de/super/login`:
   - „+ Neuer Tenant"
   - Slug, Name, **Custom-Domain `studio-mueller.de`** eintragen
   - Owner-Name + Owner-E-Mail
   - „Anlegen + Einladen"

4. **Owner** klickt den Setup-Link in der Mail, setzt sein Passwort,
   ist eingeloggt. Ab dem Moment ist `https://studio-mueller.de` sein
   Studio.

Galerie-Links sind unabhängig davon — die nutzen den Galerie-Slug,
nicht den Tenant-Slug, und funktionieren auf der jeweiligen
Tenant-Domain (`studio-mueller.de/g/<gallery-slug>`).

### Wichtig: Interner Caddy hat einen Catch-All

Der interne Caddy (`infra/caddy/Caddyfile`) ist so konfiguriert dass
er einen `http://`-Catch-All-Block enthält, der für **jeden Host**
gilt der nicht spezifischer gematcht wird. Das ist genau das was
Custom-Domains brauchen — sonst würde Caddy für unbekannte Hosts
einen 308 nach `https://` schicken und damit (in Verbindung mit dem
externen Caddy) einen `ERR_TOO_MANY_REDIRECTS` produzieren.

**Du musst am internen Caddy NICHTS pro Kunde anpassen.** Der
Tenant-Auflösungs-Code in `apps/api/src/plugins/auth.ts` matcht
über den Host-Header gegen `tenants.customDomain`. Wenn die Domain
dort eingetragen ist, läuft alles automatisch.

### Ohne externen Proxy: Zertifikate automatisch (On-Demand-TLS)

Steht der Lumio-Caddy selbst im Internet (Port 80/443, kein externer
Proxy davor), kann er Zertifikate für Custom-Domains selbst holen —
ohne Caddyfile-Block pro Kunde. In der `.env`:

```
LUMIO_CUSTOM_DOMAIN_TLS_HOST=https://
```

danach `docker compose up -d caddy` (bzw. dein üblicher Deploy-Befehl).
Ab dann gilt: Kunde setzt den A-Record (oder CNAME), trägt die Domain
im Studio ein, beim ersten Aufruf holt Caddy das Zertifikat (1–2 Minuten).

Caddy fragt vorher die API (`/internal/tls-ask`, nur im Docker-Netz
erreichbar), ob die Domain einem Studio gehört. Fremde Domains, die
jemand auf deine IP zeigen lässt, bekommen kein Zertifikat. Hauptdomain,
Wildcard und Marketing-Sites behalten ihre bisherigen Zertifikate.

**Nicht aktivieren hinter einem externen Reverse-Proxy** — dort macht
der externe Proxy TLS, und der `http://`-Catch-All reicht.

### Wenn du noch keine Custom-Domain hast

Pro Kunde eine schöne Subdomain unter deiner eigenen Marke ist auch
OK — z.B. `mueller.lumio-cloud.de` als „interim" bis der Kunde sich
für eine Custom-Domain entscheidet. Der Super-Admin trägt sie als
Custom-Domain ein; sie darf nicht die Subdomain des Slugs eines anderen
Tenants sein (siehe oben). Jede solche Subdomain ist ein
eigener Caddyfile-Block mit eigenem Cert. Bei 5-10 Kunden völlig
problemlos.

---

## Verfahren A: Wildcard-Subdomain (`*.lumio-cloud.de`)

Sobald du SaaS-mäßig viele Kunden hast und das manuelle Caddyfile-
Editieren pro Kunde nervt, lohnt sich der Sprung auf Wildcards. Dann
ist `<slug>.lumio-cloud.de` automatisch der Studio-URL für jeden
Tenant, ohne Caddy-Reload pro neuem Kunde.

**Aber**: Wildcard-Zertifikate brauchen DNS-Challenge, weil
HTTP-Challenge `*.domain` nicht validieren kann. Du brauchst entweder
ein DNS-Plugin (für United Domains Reselling gibt's
[`KlettIT/caddy-autodns`](https://github.com/KlettIT/caddy-autodns) als
Drittanbieter-Plugin, müsste in den Caddy via xcaddy gebaut werden),
oder du nutzt acme-dns CNAME-Delegation.

Wenn du diesen Weg gehst, sind die Schritte:

1. **DNS** — Wildcard-A-Record `*.lumio-cloud.de` → IP
2. **Vorgeschalteter Caddy** — Wildcard-Block mit DNS-Challenge
3. **Interner Lumio-Caddy** — `LUMIO_WILDCARD_HOST=*.lumio-cloud.de:80`
   in `.env` setzen (Caddyfile-Block ist schon vorbereitet, siehe
   `infra/caddy/Caddyfile`)
4. **API-Env** — `LUMIO_DOMAIN_BASE=lumio-cloud.de`

Heute (Stand des ersten Onboardings) macht das keinen Aufwand-Sinn.
Wenn du soweit bist, schau dir diesen Abschnitt nochmal an oder frag
nach.

---

## Verfahren C: `X-Lumio-Tenant`-Header (für API-Clients)

Wird vor allem von der Mobile-App genutzt. Statt über Domain/Subdomain
spricht der Client direkt mit der API-URL und schickt einen Header mit:

```
GET /api/v1/galleries HTTP/1.1
Host: studio.lumio-cloud.de
X-Lumio-Tenant: studio-mueller
```

Wichtige Sicherheits-Eigenschaft: wenn ein Session-Cookie vorhanden
ist, **gewinnt der Tenant aus der Session**, nicht der Header. Sonst
könnte ein User mit Cookie für Tenant A einfach durch
Header-Manipulation auf Tenant B zugreifen.

Der Header wirkt also nur bei nicht-eingeloggten Requests (Login der
Mobile-App, API-Token-Auth).

---

## Default-Tenant umbenennen

Der erste Tenant, der per `npm run create-admin` angelegt wurde, heißt
slug=`default`. Wenn du eine echte Multi-Tenant-Plattform betreibst,
willst du das umbenennen:

- Super-Admin → Tenants → klick auf den Default-Tenant → Bearbeiten
- Slug ändern (Warnung wird angezeigt)
- Speichern

⚠ Bestehende Subdomain-URLs unter `default.lumio-cloud.de` brechen
sofort (falls Verfahren A aktiv). Galerie-Share-Links sind **nicht**
betroffen — die nutzen den Galerie-Slug, nicht den Tenant-Slug.
Eingeloggte Studio-Sessions des Tenants bleiben bestehen (Cookie
trägt tenantId, nicht slug).

---

## Individuelle Galerie-Slugs und Erratbarkeit

Owner und Admins können den zufälligen Share-Slug einer Galerie
(`/g/<zufällig>`) über den Share-Tab der Galerie durch einen lesbaren
ersetzen (`/g/mueller-hochzeit`). Bevor du das Kunden erzählst, ist
Folgendes wichtig:

Bei einer Galerie mit aktiviertem öffentlichen Zugriff und ohne
Passwort *ist* der Slug der Zugriffsschutz — wer ihn kennt (oder errät),
kommt rein. Der zufällige Standard-Slug ist kryptografisch nicht
erratbar; ein lesbarer, besonders für ein benanntes Ereignis wie eine
Hochzeit, ist es nicht. Das fällt auf einer geteilten/SaaS-Instanz am
meisten ins Gewicht, wo plausibel mehr Leute raten könnten als auf
einem Single-Tenant-Self-Host.

Die Studio-Oberfläche zeigt im Slug-Editor eine Warnung, sobald die
Galerie sowohl öffentlich als auch passwortlos ist. Eine harte
Einschränkung beim Setzen eines individuellen Slugs gibt es trotzdem
nicht — eine saubere URL ist ein legitimer Wunsch, und das ist die
Entscheidung des Studios — aber wer einen eigenen Client gegen die API
baut, sollte denselben Hinweis beibehalten statt ihn wegzulassen.

---

## Landing Pages und die Startseite

Ein Studio kann kuratierte Seiten mit Galerien unter `/p/<slug>` anlegen und eine öffentliche Seite zu seiner **Startseite** machen, die unter `/` statt der Weiterleitung zur Anmeldung gezeigt wird (siehe [LANDING_PAGES.de.md](LANDING_PAGES.de.md)). Beides folgt derselben Tenant-Auflösung wie Galerie-Links:

- **Welches Studio**, bestimmt der Host der Anfrage (Custom-Domain oder Subdomain, Schritte 3 und 4 oben). `studio-a.example.com/` zeigt also die Startseite von Studio A und nie die von Studio B. Ein Seiten-Slug ist pro Studio eindeutig, zwei Studios können also beide `/p/portfolio` haben.
- **Auf der Apex-Domain** (`lumio-cloud.de/`, `studio.lumio-cloud.de/` und die anderen reservierten Hosts) gibt es kein Studio: `/` bleibt die Studio-Auswahl, und es gibt dort keine Seiten.
- **Ein Studio ohne Startseite** oder mit ausgeschaltetem Feature behält die Weiterleitung auf `/login` genau wie bisher.
- **Ein Studio auf einer Custom-Domain** braucht dafür kein `LUMIO_DOMAIN_BASE`: Das Frontend fragt die API für jeden Host, und die API löst die Domain auf.
- **Ohne studiospezifische Hosts** (Multi-Tenant-Installation auf einem einzigen Host) findet die Tenant-Auflösung kein Studio: `/` verhält sich wie bisher, und ein `/p/<slug>`-Link funktioniert nur, wenn genau ein Studio diesen Slug nutzt, wie bei einem Galerie-Link.
- Für das serverseitige Rendern von `/` reicht das Frontend den Host des Besuchers (`X-Forwarded-Host` des Proxys, sonst `Host`) an die API weiter. Node-`fetch` kann diesen Header nicht setzen, deshalb nutzt es `node:http`.

---

## Welches Verfahren wofür

| Wofür                            | Verfahren                            |
|----------------------------------|--------------------------------------|
| Erste 1-20 Kunden, jeder mit eigener Brand-Domain | B (Custom-Domain) |
| 20+ Kunden, willst nicht mehr pro Kunde Caddy editieren | A (Wildcard) |
| Mobile-App                       | C (Header)                           |
| Browser-Studio                   | wird automatisch resolved via Cookie nach erstem Login |
| Customer-Galerie-Links           | funktioniert auf der Domain des Studios, dem die Galerie gehört |

Verfahren sind kombinierbar — ein Tenant kann gleichzeitig eine
Custom-Domain UND eine Wildcard-Subdomain UND Mobile-Header haben.

## Super-Admin

```bash
docker compose exec api npm run create-super-admin -- \
  --email=ops@deine-domain.de \
  --password=mindestens12zeichen \
  --name="Ops"
```

Passwort: mindestens 12 Zeichen. Derselbe Befehl mit einer vorhandenen E-Mail-Adresse ändert deren Passwort; der Super-Admin wird dabei überall abgemeldet, ebenso bei `--disable-2fa` weiter unten.

**Zwei-Faktor-Anmeldung (empfohlen).** Unter `/super/login` anmelden, *Mein Konto* öffnen und die Zwei-Faktor-Anmeldung einschalten (TOTP, mit Backup-Codes). Soll sie für alle Super-Admins Pflicht sein, in der `.env` `SUPER_ADMIN_REQUIRE_2FA=true` setzen und die API neu starten. Ein Super-Admin ohne zweiten Faktor kommt dann nur noch auf die Einrichtungsseite, bis er ihn eingerichtet hat. Nach fünf falschen Codes muss jeder weitere Versuch warten, von 30 Sekunden bis zu 15 Minuten. Authenticator und Backup-Codes verloren:

```bash
docker compose exec api npm run create-super-admin -- \
  --email=ops@deine-domain.de --disable-2fa
```

## E-Mail-Versand

Für Galerie-Einladungen, Passwort-Resets und Benachrichtigungen brauchst du SMTP:

```bash
SMTP_HOST=smtp.deine-mail.de
SMTP_PORT=587
SMTP_SECURE=false                    # STARTTLS, true für SMTPS auf Port 465
SMTP_USER=noreply@deine-domain.de
SMTP_PASSWORD=...
SMTP_FROM="Lumio <noreply@deine-domain.de>"
SMTP_REPLY_TO="Support <support@deine-domain.de>"   # optional, siehe unten
SUPPORT_EMAIL=support@deine-domain.de               # optional, siehe unten
FEEDBACK_EMAIL=feedback@deine-domain.de             # optional, siehe unten
LEAD_ADMIN_EMAIL=ops@deine-domain.de
```

**Reply-To:** Wenn `SMTP_FROM` eine noreply-Adresse ohne Postfach dahinter ist, bouncen Antworten der Empfänger. Setze `SMTP_REPLY_TO` auf eine gelesene Adresse (echtes Postfach oder Weiterleitung). Ohne den Wert wird kein Reply-To-Header gesetzt.

**Kontaktadressen in System-Mails:** Lumio passt den Wortlaut seiner Mails an das an, was tatsächlich konfiguriert ist — es wird nie ein Rückkanal versprochen, den es nicht gibt:

| Konfiguration | Was in den Mails steht |
|---|---|
| `SMTP_REPLY_TO` gesetzt | „Antworte einfach auf diese Mail oder schreib an …" |
| nur `SUPPORT_EMAIL` gesetzt | „Schreib uns an …" |
| keins von beiden | gar keine Kontaktadresse |

`SUPPORT_EMAIL` fällt ohne eigenen Wert auf die Adresse aus `SMTP_REPLY_TO` zurück, `FEEDBACK_EMAIL` auf `SUPPORT_EMAIL`. Beide erwarten eine nackte Adresse ohne Anzeigename.

Wenn `SMTP_HOST` leer bleibt, läuft alles im No-Op-Modus – Mails werden nicht versendet, der Rest funktioniert normal.

Empfohlene Provider: **Postmark** (transactional, hohe Deliverability), **Mailjet** (DE-Server, DSGVO), **SES** (günstig, AWS-Bindung).
