[English](PRINT_SHOP.md) · **Deutsch** · [Italiano](PRINT_SHOP.it.md)

# Print-Shop — Provider & Adapter

Stand: 2026-06-04

Dieses Dokument hält den realen Stand des Print-Shops fest sowie die bewusst
zurückgestellten Punkte. Es ersetzt die früher pauschale (und irreführende)
Notiz „12 Print-Provider sind NotImplemented".

## Architektur

Der Print-Shop trennt sauber zwischen Lumio-Logik und Lab-spezifischer
Anbindung:

- **Adapter-Interface** (`apps/api/src/services/print/adapters/base.ts`):
  Jeder Provider implementiert `validateCredentials`, `fetchCatalog`,
  `submitOrder`, `getOrderStatus`. Adapter sind **stateless** — sie bekommen
  Credentials + Order-Objekt übergeben und haben keinen eigenen DB-Zugriff.
  Der Service-Layer prüft Zugriff/Tenant, bevor ein Adapter aufgerufen wird.
- **Provider-Registry** (`apps/api/src/services/print/providers.ts`): zentrale
  Code-Definition aller Provider (Label, Markt, Credential-Felder, Stage,
  Adapter-Instanz). Ein Registry-Eintrag heißt **nicht**, dass der Provider
  aktiv ist — das entscheidet der Super-Admin.
- **Stages**: `production` (live), `beta` (API funktioniert, noch nicht für
  alle freigegeben), `planned` (Stub via `NotImplementedAdapter`),
  `self_print` (Sonderfall).
- **Service-/Order-Layer**: `shop.ts`, `orders.ts`, `payment.ts`,
  `stripe-connect.ts`, `credentials.ts`. Routen: `routes/print-shop.ts`
  (Studio) und `routes/print-shop-public.ts` (Kunde).

## Aktueller Stand der Provider

| Provider | Stage | Adapter | Status |
|---|---|---|---|
| Selbst drucken (`manual_self_print`) | self_print | `ManualSelfPrintAdapter` | **Voll funktional.** Bestellungen werden mit Lieferadresse an das Studio weitergeleitet. Immer verfügbar, keine Super-Admin-Aktivierung nötig. |
| Prodigi (`prodigi`) | beta | `ProdigiAdapter` | **Vollständig implementiert** gegen Print API v4.0 (Order anlegen, Status/Tracking, Sandbox-Toggle). Produktionsreif, aber noch nicht auf `production` geschaltet. |
| Gelato (`gelato`) | beta | `GelatoAdapter` | **Vollständig implementiert** gegen Order Flow API v4 (Order anlegen, Status/Tracking; keine separate Sandbox-URL). Produktionsreif, aber `beta`. |
| WhiteWall, Saal Digital, CEWE Pro, ProfiLab, myposter, Pixum, Posterlounge, Albelli, Lalalab, MPIX, Bonusprint | planned | `NotImplementedAdapter` | Stub. Siehe „Warum die planned-Labs blockiert sind". |

Gelato und Prodigi decken zusammen das relevante Sortiment ab (Prints, Poster,
Leinwand, Rahmen, Fotobücher) mit dichter EU-/DE-Produktion. Für ein
funktionierendes Print-Angebot reichen diese zwei plus Self-Print.

## Warum die `planned`-Labs blockiert sind

Die deutschen/EU-/US-Consumer-Labs (WhiteWall, Saal, CEWE, Pixum, myposter
usw.) haben fast alle **keine offene Self-Service-Bestell-API**. Eine echte
Anbindung erfordert:

1. Einen Partner-/B2B-Account beim jeweiligen Lab (Freischaltung, teils NDA).
2. Deren tatsächliche API-Doku (meist hinter Partner-Login/NDA).
3. Sandbox-Credentials zum Testen.

Das ist ein **Business-Onboarding-Schritt, kein reines Coding-Thema**. Ein
Adapter gegen geratene Endpoints zu bauen wäre wertloser Code, der in
Produktion bricht. Deshalb bleiben diese Provider bewusst als Stub, bis ein
konkreter Partner-Zugang inkl. Doku vorliegt.

## Aktivierung (SaaS vs. Self-Hosted)

Es gibt **zwei Ebenen**:

1. **Feature-Flag `print_shop`** — schaltet den Print-Shop-Bereich für einen Tenant frei.
2. **Provider-Aktivierung** — welche Labs plattformweit angeboten werden.

| | SaaS / Multi-Mode | Self-Hosted (Single-Mode) |
|---|---|---|
| Feature-Flag | Super-Admin-UI, pro Tenant | `FEATURES_ENABLED=print_shop` in der `.env` |
| Provider | Super-Admin-UI (`/super/print-providers`) | `PRINT_PROVIDERS_ENABLED=prodigi,gelato` in der `.env` |

Self-Print (`manual_self_print`) ist auf beiden Wegen immer verfügbar. Ein
DB-Eintrag aus dem Super-Admin-UI gewinnt gegenüber den Env-Variablen —
auch zum Deaktivieren. Nach `.env`-Änderung: `docker compose up -d api`.
Jedes Studio hinterlegt eigene Lab-API-Zugangsdaten unter
Print-Shop → Provider.

## Bestellte Fotos

Eine Bestellung wird vom Original des Fotos gedruckt. Ein Foto in einer
Druckbestellung lässt sich deshalb weder löschen noch ablehnen. Studio und
Duplikate-Dialog nennen die betroffenen Fotos. Das Lightroom-Plugin meldet, wie
viele Fotos nicht entfernt werden konnten, und beim erneuten Veröffentlichen,
welche erhalten blieben. Große Auswahlen werden in Blöcken zu 500 gelöscht: Ein
Block mit einem bestellten Foto wird nicht gelöscht, die Blöcke davor schon.
Verbergen geht immer und ändert nichts an der Bestellung. Wird ein bestelltes
Foto aus Lightroom erneut veröffentlicht, bleibt die alte Version neben der
neuen stehen. Bestellbar sind nur Fotos, die fertig verarbeitet und in der
Galerie sichtbar sind.

## Online-Zahlung (Stripe Connect)

Bestellungen auf Rechnung sind immer möglich. Online-Zahlung wird zusätzlich
angeboten, wenn der Betreiber Stripe eingerichtet und das Studio sein Konto
verbunden hat (Print-Shop → Einstellungen). Das funktioniert mit und ohne
`BILLING_ENABLED`. Das Geld geht direkt auf das verbundene Konto des Studios.

1. Im Stripe Dashboard **Connect** für dein Konto aktivieren.
2. Unter Developers → Webhooks einen Endpoint anlegen, der auf **Events
   verbundener Konten** hört (nicht auf "Events deines Kontos"):
   - **Endpoint-URL:** `https://<deine Lumio-Domain>/api/v1/billing/webhook`
   - **Events:** `payment_intent.succeeded`, `payment_intent.payment_failed`, `account.updated`
3. Alle drei Werte in die `.env` eintragen und `docker compose up -d api`
   ausführen (ein bloßes `restart` liest die `.env` nicht neu ein):

   ```bash
   STRIPE_SECRET_KEY=sk_...
   STRIPE_PUBLISHABLE_KEY=pk_...
   STRIPE_CONNECT_WEBHOOK_SECRET=whsec_...   # Signing-Secret dieses Endpoints
   ```

Fehlt einer der drei Werte, bietet der Checkout nur die Zahlung auf Rechnung
an, und das Studio sieht einen Hinweis in den Einstellungen. Der Endpoint für
Abos (`STRIPE_WEBHOOK_SECRET`, siehe [SAAS_MODE.de.md](SAAS_MODE.de.md)) ist
ein zweiter Endpoint mit derselben URL und eigenem Secret.

**Was mit einer Bestellung passiert**

- Eine abgelehnte Karte beendet die Bestellung nicht; der Kunde kann es noch
  einmal versuchen.
- Eine Online-Bestellung, die sieben Tage unbezahlt bleibt, wird samt der
  offenen Zahlung bei Stripe storniert. Die API prüft das alle sechs Stunden
  und trägt dabei auch Zahlungen nach, deren Webhook nie ankam.
- Wird eine unbezahlte Online-Bestellung storniert oder von Hand als bezahlt
  markiert, storniert Lumio zuerst die offene Zahlung. Hat der Kunde
  inzwischen bezahlt, lehnt Lumio ab.
  Meldet Stripe, dass diese Installation die Zahlung nicht mehr erreichen kann
  (nach einem Wechsel zwischen Test- und Live-Schlüsseln oder wenn das Konto
  des Studios geschlossen oder getrennt wurde), oder ist kein Stripe-Schlüssel
  gesetzt, lässt sich die Bestellung trotzdem schließen. Der Verlauf nennt den
  Grund; eine solche Zahlung muss im Stripe Dashboard geprüft werden.
- Eine Bestellung mit Online-Zahlung wird erstattet, nicht storniert. Sie gilt
  erst als erstattet, wenn Stripe die Erstattung bestätigt hat. Auf anderem
  Weg zurückgegebenes Geld wird in der Bestellung ausdrücklich als Erstattung
  außerhalb von Lumio erfasst.
- Stripe kann eine Erstattung noch Tage nach der Bestätigung scheitern lassen,
  zum Beispiel wenn die Bank des Kunden sie ablehnt. Lumio bekommt das nicht
  mit, die Bestellung bleibt "erstattet". Stripe informiert den Kontoinhaber;
  das Geld muss dann auf anderem Weg zurückgezahlt werden.
- Kommt doch noch eine Zahlung für eine Bestellung an, die nicht mehr darauf
  wartet, bekommt das Studio eine Mail und kann sie in der Bestellung
  erstatten.

**Abgleich mit Stripe.** Einmal ausführen nach dem Update von einer Version,
in der Zahlungen nicht eingetragen wurden, oder nach einem längeren
Webhook-Ausfall. Der Befehl prüft alle Bestellungen mit Online-Zahlung, auch
abgeschlossene, und erstattet nie etwas:

```bash
docker compose exec api npm run print-payments-reconcile
```

## Bestellungen: Mails, Länder und Grenzen

- **Mail an den Käufer.** Bei einer Bestellung auf Rechnung geht sie sofort
  raus. Bei einer Online-Bestellung bekommt der Käufer eine Mail mit Bestellung
  und Zahlung, sobald bezahlt ist, denn vorher hat niemand die Adresse geprüft.
  Bis dahin steht auf der Bestätigungsseite, dass die Zahlung bestätigt wird
  oder dass sie nicht durchgegangen ist. Nimmt das Studio eine solche
  Bestellung mit Zahlung bei Lieferung an, geht die Mail in diesem Moment raus.
- **Testphase ohne hinterlegte Karte (SaaS-Modus).** Ein solches Studio kann
  keine Mails an Personen außerhalb des Studios schicken, also auch nicht an
  Käufer. Bestellungen und die Mails an das Studio laufen normal, der Käufer
  sieht aber nur die Bestätigungsseite. Installationen ohne Abrechnung sind
  nicht betroffen.
- **Länder.** Eine Versandart liefert nur in die Länder, die bei ihr
  eingetragen sind; eine leere Liste heißt alle Länder und ist die Vorgabe.
  Das Formular nimmt nur ISO-Codes aus zwei Buchstaben an, also `GB` statt
  `UK` und die EU-Länder einzeln. Abholung ist nicht betroffen. Der Checkout
  zeigt, wenn eine Versandart nicht zur Lieferadresse passt.
- **Grenzen.** Der Checkout nimmt 60 Versuche pro IP-Adresse in 10 Minuten an.
  Eine Bestellung auf Rechnung schickt außerdem eine Mail an eine Adresse, die
  der Besucher eingetippt hat. Diese Mails sind begrenzt: 100 pro Galerie und
  Stunde, 300 pro Galerie und Tag, 10 pro E-Mail-Adresse des Käufers und Tag.
  Darüber wird die Bestellung trotzdem angenommen, der Käufer bekommt die Mail
  aber erst, wenn die Bestellung als bezahlt markiert oder mit Zahlung bei
  Lieferung angenommen wird; die Bestätigungsseite sagt das. Das Studio bekommt
  die Mails zu solchen Bestellungen gebündelt, höchstens eine alle zehn Minuten,
  und die API schreibt eine Warnung ins Log
  (`print.checkout_limit.buyer_mail_withheld`). Die Zahlen stehen in
  `apps/api/src/services/print/checkout-limits.ts`.

## Einen neuen Provider hinzufügen

1. Eintrag in der Registry (`providers.ts`): `key`, `label`, `market`,
   `credentialFields`, `categories`, zunächst `stage: "planned"` mit
   `new NotImplementedAdapter("<key>")`.
2. Adapter unter `services/print/adapters/<key>.ts` implementieren (Vorlage:
   `prodigi.ts` / `gelato.ts`).
3. In der Registry den `NotImplementedAdapter` durch den echten Adapter
   ersetzen und Stage auf `beta` setzen.
4. Aktivierung erfolgt pro Plattform durch den Super-Admin
   (`/super/print-providers`); der Tenant hinterlegt seine Credentials im
   Studio.

## Zurückgestellt (TODO, bewusst nicht jetzt)

- **Gelato/Prodigi `beta` → `production`**: nach einem Test mit echten
  Sandbox-/Live-Keys die Stage hochsetzen. Reiner Registry-Edit.
- **Crop-Vorab-Rendering**: ein vom Kunden gesetzter freier Crop
  (`order.items[].crop`) wird derzeit nicht ans Lab übergeben (Gelato/Prodigi
  bekommen die volle Datei, Prodigi nutzt `sizing: "fillPrintArea"`). Sauberer
  wäre: Worker erzeugt aus dem Crop eine zugeschnittene High-Res-Rendition und
  der Adapter schickt deren signierte URL. Größter Qualitäts-Hebel.
- **Dynamischer Katalog-Import** (`fetchCatalog`): Gelato/Prodigi adressieren
  Produkte über SKUs/productUids, die der Fotograf aktuell manuell als
  `providerVariantRef` einträgt. Ein automatischer Import ist optional.
- **Weitere konkrete Labs**: erst wenn Partner-API-Zugang (Account + Doku +
  Sandbox-Key) für ein bestimmtes Lab vorliegt — dann gezielt diesen einen
  Adapter bauen.
