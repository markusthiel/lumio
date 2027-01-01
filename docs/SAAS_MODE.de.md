[English](SAAS_MODE.md) · **Deutsch** · [Italiano](SAAS_MODE.it.md)

# SaaS-Mode

> ⚠️ **Lizenzhinweis:** Multi-Tenant-Nutzung für die **eigene Organisation oder Agentur** ist uneingeschränkt erlaubt. Lumio aber als **kommerziellen SaaS für zahlende Dritte** zu betreiben — genau das, was dieser Guide ermöglicht — ist *Competing Use* und unter der FSL-1.1-ALv2 **nicht** ohne Weiteres gestattet. Dafür ist eine kommerzielle Lizenz nötig (es ist das Geschäftsmodell hinter dem eigenen lumio-cloud.de des Herstellers). Siehe [LICENSE](../LICENSE).

Lumio kann nicht nur als Single-Studio-Tool, sondern auch als komplette SaaS-Plattform laufen: mehrere Tenants, Stripe-Abrechnung, Trials, Self-Signup. Dieser Guide beschreibt das Setup.

**Voraussetzung:** [Production-Setup](SELFHOSTING.de.md) ist erfolgreich abgeschlossen, Lumio läuft hinter eigener Domain mit HTTPS.

---

## Konzept

Im SaaS-Mode:

- **DEPLOYMENT_MODE=multi** – ein Lumio-Stack, viele Tenants
- Jeder Tenant ist ein eigenständiges Studio mit eigenen Galerien, Usern, Branding
- Trial-Period beim Sign-Up (14 Tage Vollzugriff)
- Stripe macht Subscription-Management und Payment
- Super-Admin verwaltet die ganze Plattform über `/super`

Pläne (Stand: aktuelle Definitionen in `apps/api/src/services/plans.ts`):

| Plan | Storage | Preis/Monat | Preis/Jahr |
|---|---|---|---|
| Trial | 100 GB | 0 € (14 Tage) | – |
| Start | 150 GB | 9 € | 90 € (2 Monate gratis) |
| Solo | 500 GB | 19 € | 190 € (2 Monate gratis) |
| Studio | 1 TB | 39 € | 390 € |
| Pro | 3 TB | 89 € | 890 € |

Plus optionaler **Storage Pack** als Add-On für jeden Plan.

---

## Setup

### 1. Multi-Mode aktivieren

In der `.env`:

```bash
DEPLOYMENT_MODE=multi
LUMIO_HOST=studio.deine-saas-domain.de       # Login-Domain für alle Tenants
BILLING_ENABLED=true
```

Dann:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build api worker
```

### 2. Stripe-Account vorbereiten

- Stripe-Account anlegen (oder bestehenden nutzen)
- **Test-Modus** verwenden bis alles läuft – API-Keys oben im Dashboard zwischen Test/Live togglen
- Secret-Key kopieren: Developers → API Keys → Secret key (`sk_test_...` für Test, `sk_live_...` für Production)

### 3. Stripe in `.env`

```bash
STRIPE_SECRET_KEY=sk_test_...
STRIPE_PUBLISHABLE_KEY=pk_test_...
STRIPE_WEBHOOK_SECRET=                # bleibt erstmal leer, kommt in Schritt 5
BILLING_CURRENCY=EUR
```

API neu starten:

```bash
docker compose restart api
```

### 4. Pläne in Stripe anlegen

Lumio liefert ein Bootstrap-Script, das alle Products und Prices in Stripe anlegt und die IDs in die Lumio-DB schreibt:

```bash
docker compose exec api npm run stripe-bootstrap
```

Output sollte sein:
```
[stripe-bootstrap] ✓ Product 'Lumio Solo' synced
[stripe-bootstrap] ✓ Price 'plan_solo_monthly' created (price_xxx)
[stripe-bootstrap] ✓ Price 'plan_solo_yearly' created (price_xxx)
... (für Studio, Pro, Storage Pack)
```

Im Stripe Dashboard → Products solltest du jetzt drei Lumio-Produkte sehen.

Das Script ist **idempotent** – mehrfaches Ausführen ist sicher und aktualisiert nur was sich geändert hat.

**Umsatzsteuer:** Standardmäßig schlägt Stripe die Umsatzsteuer auf die Preise auf. Mit `STRIPE_TAX_BEHAVIOR=inclusive` in der `.env` ist sie im Preis enthalten. Bei bestehenden Preisen lässt Stripe das nicht ändern, deshalb legt das Script neue an. Hast du schon Kunden, ziehe ihre Abos im selben Lauf um. Betrag, Abrechnungstag und Testphasen bleiben, und es wird nichts abgebucht. Der erste Befehl zeigt nur, was passieren würde:

```bash
docker compose exec api npm run stripe-bootstrap -- --migrate --dry-run
docker compose exec api npm run stripe-bootstrap -- --migrate
```

Umsatzsteuer berechnet Stripe erst, wenn im Stripe-Dashboard unter *Tax* der Firmensitz und eine Steuerregistrierung eingetragen sind.

### 5. Webhook einrichten

Stripe muss Lumio informieren wenn ein Payment durchläuft oder eine Subscription gekündigt wird.

Im Stripe Dashboard → Developers → Webhooks → Add endpoint:

- **Endpoint URL:** `https://studio.deine-saas-domain.de/api/v1/billing/webhook`
- **Events:**
  - `customer.subscription.created`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `customer.subscription.trial_will_end`
  - `invoice.paid`
  - `invoice.payment_failed`
  - `checkout.session.completed`

Nach dem Anlegen "Signing secret" kopieren (`whsec_...`) → in `.env`:

```bash
STRIPE_WEBHOOK_SECRET=whsec_...
```

API neu starten:

```bash
docker compose up -d api
```

Test: im Webhook-Detail in Stripe auf "Send test webhook" → in den API-Logs sollte das Event auftauchen.

Dieser Endpoint hört auf Events deines eigenen Kontos. Die Online-Zahlung im
Print-Shop braucht einen zweiten Endpoint für verbundene Konten mit eigenem
Secret, siehe [PRINT_SHOP.de.md](PRINT_SHOP.de.md#online-zahlung-stripe-connect).

### 6. Super-Admin anlegen

```bash
docker compose exec api npm run create-super-admin -- \
  --email=ops@deine-saas-domain.de \
  --password=mindestens12zeichen \
  --name="Ops"
```

Passwort: mindestens 12 Zeichen. Derselbe Befehl mit einer vorhandenen E-Mail-Adresse ändert deren Passwort; der Super-Admin wird dabei überall abgemeldet, ebenso bei `--disable-2fa` weiter unten.

**Zwei-Faktor-Anmeldung (empfohlen).** Unter `/super/login` anmelden, *Mein Konto* öffnen und die Zwei-Faktor-Anmeldung einschalten (TOTP, mit Backup-Codes). Soll sie für alle Super-Admins Pflicht sein, in der `.env` `SUPER_ADMIN_REQUIRE_2FA=true` setzen und die API neu starten. Ein Super-Admin ohne zweiten Faktor kommt dann nur noch auf die Einrichtungsseite, bis er ihn eingerichtet hat. Nach fünf falschen Codes muss jeder weitere Versuch warten, von 30 Sekunden bis zu 15 Minuten. Authenticator und Backup-Codes verloren:

```bash
docker compose exec api npm run create-super-admin -- \
  --email=ops@deine-saas-domain.de --disable-2fa
```

### 7. Sign-Up testen

Auf der Marketing-Site (falls deployed) den Sign-Up-Flow durchlaufen. Oder direkt:

→ `https://studio.deine-saas-domain.de/signup`

Trial sollte sofort starten, kein Stripe-Payment beim Trial-Start nötig.

Super-Admin-Bereich:

→ `https://studio.deine-saas-domain.de/super`

Hier siehst du alle Tenants, Subscriptions, MRR.

---

## Live-Switch

Wenn Test-Mode-Setup stabil läuft:

1. In Stripe oben links auf "View test data" toggeln (zurück zu Live)
2. Live-Secret und Publishable-Key kopieren
3. In `.env` `sk_test_...` → `sk_live_...` und `pk_test_...` → `pk_live_...`
4. **Webhook neu anlegen** im Live-Modus (Live + Test haben getrennte Webhooks)
5. `STRIPE_WEBHOOK_SECRET` mit dem neuen Signing-Secret aktualisieren
6. **`stripe-bootstrap` nochmal laufen lassen** – legt Products in Live-Stripe an (Test-Products bleiben im Test-Mode)
7. API neu starten

---

## Tenant-Routing

Im Multi-Mode kommt eine wichtige Frage: woher weiß Lumio, welcher Request zu welchem Tenant gehört?

Die Auflösung passiert in der API in dieser Reihenfolge:

1. **Eingeloggter User** – Session-Cookie verweist auf Tenant
2. **`X-Lumio-Tenant`-Header** – für Mobile-App und API-Clients
3. **Custom-Domain** – `kunden-fotos.de` matched gegen `tenants.customDomain`
4. **Subdomain** – `studio-mueller.deine-domain.de` (braucht Wildcard-Cert, siehe [WILDCARD.md](WILDCARD.de.md))

**Empfehlung für den Start:** alle Tenants login per `studio.deine-saas-domain.de`. Die Tenant-Auflösung läuft dann über den eingeloggten User. Custom-Domains und Subdomains kannst du später aktivieren – siehe MULTI_TENANT.md.

---

## Trial- und Subscription-Lifecycle

- **Sign-Up** → Tenant + User wird angelegt, Trial startet (14 Tage), keine Zahlung
- **Trial läuft ab** → User bekommt UI-Banner, Webhook `trial_will_end` (3 Tage vorher) löst E-Mail aus
- **Plan-Wahl** → Stripe Checkout, anschließend `checkout.session.completed`-Webhook setzt Plan
- **Payment fehlgeschlagen** → Stripe setzt das Abo auf `past_due` und versucht es erneut. Das Studio behält währenddessen bis zu 30 Tage vollen Zugriff; was danach passiert (kündigen, `unpaid` oder `past_due` belassen), wird im Stripe-Dashboard eingestellt; dort kündigen oder `unpaid` wählen. Bleibt das Abo `past_due`, wird das Studio nach 30 Tagen read-only. Ein Planwechsel ist erst möglich, wenn die offene Rechnung bezahlt ist: Bis dahin führt die Planauswahl zur Rechnung.
- **Abo beendet** (gekündigt, `unpaid`, `paused` oder abgelaufen) → das Studio wird zum Ende seiner Periode read-only. Wurde die Periode nie bezahlt, spätestens 30 Tage nachdem Stripe aufgegeben hat. Der Owner kann sich weiter anmelden, einen Plan wählen und das Studio löschen.
- **30 Tage read-only** → die Galerien gehen offline und das Studio wird gesperrt. Der Owner kann sich weiter anmelden, aber nur auf der Seite „Plan & Speicher“, um einen Plan zu wählen und zu bezahlen oder das Stripe-Portal zu öffnen. Für gesperrte und schreibgeschützte Studios und solche mit fehlender Zahlung (`past_due`, `unpaid`) verwendet Lumio eine eigene Portal-Konfiguration ohne Planwechsel und mit Kündigung zum Ende der Periode, egal was im Dashboard eingestellt ist. Kundenbindungsregeln des Stripe-Kontos können beim Kündigen trotzdem ein Angebot machen; dort keinen Rabatt von 100 % für `past_due`-Abos verwenden, er könnte das Studio ohne Zahlung freigeben. Ein eingeschränkter Stripe-Schlüssel braucht dafür Schreibzugriff auf das Kundenportal. Alles andere bleibt gesperrt, auch für Admins, Mitglieder und API-Tokens. Nach einer Sperre durch den Super-Admin kann sich niemand anmelden.
- **90 Tage durch das Billing gesperrt** → das Studio wird endgültig gelöscht. Alle Owner bekommen 30 und 7 Tage vorher eine Mail mit dem Datum und einem Link zur Billing-Seite. Kommt eine Mail zu spät oder erreicht sie nicht alle Owner, verschiebt sich die Löschung nach hinten: Sie liegt nie weniger als 30 Tage nach der ersten und 7 Tage nach der zweiten Mail. Das Datum steht im Super-Admin auf der Seite des Studios. Vom Super-Admin gesperrte und archivierte Studios werden so nie gelöscht.
- **Erneute Zahlung** → Read-only, eine Sperre durch das Billing und das Archiv werden aufgehoben, die vom Billing offline genommenen Galerien kommen zurück und gelöschte Vorschauen werden neu erzeugt. Eine Sperre durch den Super-Admin und Galerien, die das Studio selbst archiviert hat, bleiben unverändert.
- **Studio-Löschung durch den Owner** → das Studio geht offline und wird nach einer Karenzfrist gelöscht; bis dahin kann der Owner die Löschung zurücknehmen, auch im Read-only-Modus. Die Read-only-Frist steht still, solange die Löschung aussteht. Gelöscht wird erst, wenn Stripe alle von Lumio verkauften Abos des Studios gekündigt hat. Schlägt das fehl, versucht Lumio es alle sechs Stunden erneut und zeigt Studio und Fehler im Super-Admin-Dashboard.
- **Erstattung bei früher Löschung** → fordert der Owner die Löschung innerhalb von 14 Tagen nach dem Checkout an, kündigt Lumio das Abo und erstattet dessen letzte Zahlung sofort über Stripe, einschließlich Speicher-Zusatzpaketen. Ist die Kündigung fehlgeschlagen und hat Stripe nach der Anforderung noch einmal abgebucht, werden auch diese Zahlungen erstattet. Mit der Erstattung endet der bezahlte Zeitraum: Nimmt der Owner die Löschung zurück, ist das Studio read-only und braucht einen neuen Plan. Die 14 Tage beginnen, wenn das Abo angelegt wird, bei einem Trial also mit der Anmeldung. Guthaben in Stripe aus einem Wechsel in einen günstigeren Plan wird mit der Erstattung zurückgenommen; was davon schon verbraucht ist, wird nicht erstattet. Zurückgezahlt wird nur, was noch nicht erstattet ist, und nur einmal pro Studio; ein späterer Kauf wird nicht automatisch erstattet. Die Owner bekommen eine Mail mit dem Betrag. Löschungen durch den Super-Admin und die Löschung wegen Nichtzahlung erstatten nichts, ebenso wenig ein Studio, das der Super-Admin archiviert oder sperrt, bevor die Erstattung begonnen hat.
- **Stripe kann nicht erstatten** → vorübergehende Fehler, zum Beispiel ein Ausfall oder ein abgelaufener API-Schlüssel, werden alle sechs Stunden wiederholt und wie eine fehlgeschlagene Kündigung angezeigt; bis dahin wird das Studio nicht gelöscht, und die Erstattung bleibt auch dann offen, wenn der Owner das Studio zurücknimmt. Dasselbe gilt, wenn der Stripe-Schlüssel fehlt oder zu einem anderen Konto gehört: den alten Schlüssel wieder eintragen, oder von Hand erstatten und in der Datenbank `deletionRefundState` des Studios auf `settled` setzen. Eine Lastschrift, die bei der Anforderung noch läuft, wird erstattet, sobald sie eingegangen ist. Lehnt Stripe endgültig ab (angefochtene oder zu alte Zahlung, Zahlungsart ohne Erstattung), läuft die Löschung ohne Erstattung weiter, und ein zurückgenommenes Studio behält seinen bezahlten Zeitraum; hat der Owner bis dahin einen neuen Plan gekauft, bitte von Hand entscheiden. Log und Audit-Log (`tenant.self_deletion_refund_refused`) nennen die Zahlung: bitte von Hand entscheiden. Derselbe Eintrag entsteht ohne Zahlung, wenn Stripe das Abo nicht kennt oder kein Stripe-Schlüssel gesetzt ist. Auch nach einer gewonnenen Anfechtung bleibt die Zahlung bei Stripe als `disputed` markiert und wird deshalb nicht erstattet. **Fehlgeschlagene Erstattungen in Stripe beobachten** (Event `refund.failed`): Bei leerem Stripe-Guthaben wird eine Kartenerstattung angenommen, bleibt ausstehend und kann nach 45 Tagen scheitern. Ein API-Schlüssel mit eingeschränkten Rechten braucht Lesezugriff auf Rechnungen, Payment Intents und Charges sowie Schreibzugriff auf Erstattungen. Lumio legt eine Erstattung an, keine Gutschrift (Credit Note): bei Bedarf für die Buchhaltung in Stripe ausstellen.
- **Stripe lehnt die Kündigung dauerhaft ab** → den Kunden im Stripe-Dashboard öffnen und das Abo dort kündigen, oder den API-Schlüssel des Stripe-Kontos wiederherstellen, zu dem es gehört. Der nächste Versuch gelingt dann und das Studio wird gelöscht.

**Plan-Grenzen.** Aktive Galerien, Brandings, Teammitglieder und Wasserzeichen werden geprüft, sobald etwas dazukommt: eine neue Galerie (Studio oder Lightroom-Plugin), eine Galerie zurück aus dem Archiv, ein eingeladenes Teammitglied, ein eingeschaltetes Wasserzeichen. Was über der Grenze schon da ist, etwa nach dem Wechsel in einen kleineren Plan, bleibt wie es ist. Benutzer, die ein Super-Admin anlegt, sind nicht begrenzt.

Konkrete Implementierung in `apps/api/src/services/billing.ts` und `apps/api/src/routes/billing.ts`.

---

## E-Mail-Versand einrichten

Für Trial-Reminder, Payment-Failed-Notifications, Galerie-Einladungen usw. brauchst du SMTP:

```bash
SMTP_HOST=smtp.deine-mail.de
SMTP_PORT=587
SMTP_SECURE=false                    # STARTTLS, true für SMTPS auf Port 465
SMTP_USER=noreply@deine-saas-domain.de
SMTP_PASSWORD=...
SMTP_FROM="Lumio <noreply@deine-saas-domain.de>"
SMTP_REPLY_TO="Support <support@deine-saas-domain.de>"   # optional, siehe unten
SUPPORT_EMAIL=support@deine-saas-domain.de               # optional, siehe unten
FEEDBACK_EMAIL=feedback@deine-saas-domain.de             # optional, siehe unten
LEAD_ADMIN_EMAIL=ops@deine-saas-domain.de
```

**Reply-To:** Wenn `SMTP_FROM` eine noreply-Adresse ohne Postfach dahinter ist, bouncen Antworten der Empfänger. Setze `SMTP_REPLY_TO` auf eine gelesene Adresse (echtes Postfach oder Weiterleitung). Ohne den Wert wird kein Reply-To-Header gesetzt.

**Kontaktadressen in System-Mails:** Lumio passt den Wortlaut seiner Mails an das an, was tatsächlich konfiguriert ist — es wird nie ein Rückkanal versprochen, den es nicht gibt:

| Konfiguration | Was in den Mails steht |
|---|---|
| `SMTP_REPLY_TO` gesetzt | „Antworte einfach auf diese Mail oder schreib an …" |
| nur `SUPPORT_EMAIL` gesetzt | „Schreib uns an …" |
| keins von beiden | gar keine Kontaktadresse |

`SUPPORT_EMAIL` fällt ohne eigenen Wert auf die Adresse aus `SMTP_REPLY_TO` zurück, `FEEDBACK_EMAIL` auf `SUPPORT_EMAIL`. Beide erwarten eine nackte Adresse ohne Anzeigename.

Wenn `SMTP_HOST` leer bleibt, läuft alles im No-Op-Modus – Trial-Mails werden nicht versendet, der Rest funktioniert normal.

Empfohlene Provider: **Postmark** (transactional, hohe Deliverability), **Mailjet** (DE-Server, DSGVO), **SES** (günstig, AWS-Bindung).

---

## Häufige Fehler

→ siehe [TROUBLESHOOTING.md – SaaS-Mode-Probleme](TROUBLESHOOTING.de.md#saas-mode-probleme)
