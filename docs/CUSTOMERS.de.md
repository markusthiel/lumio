[English](CUSTOMERS.md) · **Deutsch** · [Italiano](CUSTOMERS.it.md)

# Kundenkonten

Mit Kundenkonten haben deine Kunden einen Ort für alles, was du mit ihnen teilst. Sie melden sich mit einem Link per E-Mail an, ohne Passwort, und sehen die Galerien, Ordner und Seiten, die du ihnen oder ihrer Firma zugeordnet hast. Galerien öffnen sich ohne Link und ohne Passwort.

Kundenkonten kommen dazu, sie ersetzen nichts. Galerie-Links, persönliche Zugänge und Seiten-Passwörter funktionieren genau wie bisher.

## Einschalten

*Studio → Kunden*, Schalter **Kundenkonten** einschalten. Standardmäßig ist er aus, `/c` gibt es also bei Studios nicht, die es nicht nutzen. Kunden verwalten Owner und Admins.

Kunden melden sich unter `/c` auf der öffentlichen Domain deines Studios an: im Single-Mode die eine Domain deiner Instanz, im SaaS-Modus deine Studio-Subdomain oder eigene Domain. Die Adresse steht auf der Kundenseite.

**Mailversand:** Anmelde-Links gehen per E-Mail raus. Ohne eingerichtetes SMTP zeigt dir „Einladen“ den Link zum Weitergeben an (7 Tage gültig, einmal benutzbar). Kunden können sich dann nicht selbst einen neuen Link schicken; du schickst ihnen einen neuen von der Kundenseite aus.

## Kunden und Firmen

- Ein **Kunde** ist eine Person mit E-Mail-Adresse, optional mit Namen.
- Eine **Firma** fasst mehrere Kunden zusammen, zum Beispiel *Werk AG* mit drei Ansprechpartnern. Was der Firma zugeordnet ist, sehen alle ihre Kontakte. Einzelne Kontakte können zusätzlich Eigenes bekommen.
- Ein Kunde gehört zu genau einem Studio. Wer bei zwei Studios Kunde ist, hat zwei Konten mit derselben E-Mail-Adresse.
- **Deaktivieren** meldet einen Kunden sofort überall ab; **Löschen** entfernt Konto, Anmeldungen und Zuordnungen. Auswahl und Kommentare bleiben an den Galerie-Zugängen, sie gehören dem Studio.
- Wird eine Firma gelöscht, bleiben ihre Kontakte als Einzelkunden erhalten.

## Was du zuordnen kannst

Klicke an einem Kunden oder einer Firma auf **Zuordnen**.

| Reiter | Was der Kunde bekommt |
|---|---|
| **Galerien** | Eine Galerie, mit der Auswahl eines Zugangs. Wähle einen vorhandenen Zugang oder **Neuer Zugang für …**, um einen nach Kunde bzw. Firma benannten anzulegen. |
| **Ordner** | Alles in einem Ordner und allen Unterordnern, auch Galerien, die später dazukommen. Die Rechte (Download, Auswahl, Kommentare) wählst du beim Zuordnen. |
| **Seiten** | Eine Seite. Eine Seite mit Passwort öffnet sich für angemeldete, zugeordnete Kunden ohne Passwort. |

Zuordnen geht auch von der anderen Seite: Im Reiter **Teilen** einer Galerie hat jeder Zugang eine Zeile **Kunden** (Kunden, deren E-Mail am Zugang steht, werden zuerst vorgeschlagen), und im Seiten-Editor gibt es den Abschnitt **Kunden mit Zugriff**.

### Gemeinsame oder eigene Auswahl

Auswahl, Kommentare und „Auswahl abschließen“ hängen an einem Zugang. Ist ein Zugang einer Firma zugeordnet, arbeiten alle ihre Kontakte an einer gemeinsamen Auswahl, wie heute bei einem Team-Zugang. Soll jeder Kontakt selbst auswählen, bekommt jeder einen eigenen Zugang. Hat ein Kunde mehrere Zugänge zur selben Galerie, schlägt sein eigener den der Firma, und ein direkt zugeordneter Zugang schlägt einen, der über einen Ordner kam.

### Ordner

Eine Ordner-Zuordnung ist dynamisch: Der Kunde sieht, was jetzt und später im Ordner liegt. Öffnet er eine Galerie daraus zum ersten Mal, legt Lumio für ihn (oder seine Firma) einen Zugang mit den Rechten der Ordner-Zuordnung an. Ab dann verhält er sich wie jeder Zugang; im Reiter Teilen ist er mit dem Ordner markiert, aus dem er kommt. Ändern oder entfernen lässt er sich über die Ordner-Zuordnung am Kunden.

Was über dem zugeordneten Ordner liegt, sieht der Kunde nie. Ordner ohne veröffentlichte Galerie werden ausgeblendet. Verschiebst du eine Galerie aus dem Ordner heraus, verliert der Kunde sofort den Zugriff; Zugang und Auswahl bleiben im Studio.

Ordner zuordnen dürfen Owner und Admins. Members ordnen Kunden den Galerien zu, auf die sie selbst Zugriff haben.

## Was der Kunde sieht

Nach der Anmeldung zeigt `/c` in deinem Branding:

- **Ordner** als Karten mit dem Cover der neuesten Galerie; darin Brotkrumen, Unterordner und Galerien.
- **Galerien** als Karten mit Cover, Datum, Anzahl Bilder und dem Stand der Auswahl: *Auswahl offen*, *12 von 48 ausgewählt* oder *Abgeschlossen*.
- **Seiten** als Karten mit der Anzahl Galerien.
- Ab acht Einträgen ein Suchfeld.

Eine Galerie, die über das Portal geöffnet wurde, zeigt einen Link zurück dorthin, wo der Kunde herkam.

## Anmeldung und Sicherheit

- Der Kunde gibt seine E-Mail-Adresse ein und bekommt einen Link, der **15 Minuten** gilt und **einmal** funktioniert. Einladungen aus dem Studio gelten **7 Tage**.
- Der Link öffnet eine Seite mit dem Button **Anmelden**; erst der Klick löst ihn ein. Mail-Scanner in Firmen rufen Links vorab auf und würden sie sonst verbrauchen.
- Die Antwort auf eine Link-Anfrage ist immer gleich, ob es ein Konto gibt oder nicht. Anfragen sind pro IP-Adresse und pro Kunde begrenzt.
- Eine Sitzung gilt **30 Tage**. Das Kunden-Cookie ist httpOnly und gilt nur auf deiner Domain; eine Sitzung eines Studios funktioniert nie auf der Domain eines anderen.
- Eine über das Portal geöffnete Galerie bleibt nur offen, solange der Kunde angemeldet ist und den Zugang noch hat: Entziehen, Deaktivieren oder Abmelden schließt sie beim nächsten Aufruf.
- Anmeldungen, ungültige Links und Änderungen landen im Audit-Log (*Audit*). Im SaaS-Modus erscheinen fehlgeschlagene Kunden-Anmeldungen auch in der Sicherheitsübersicht des Super-Admins.

**Gespeicherte Daten:** Name, E-Mail-Adresse, Firma, letzte Anmeldung und Sitzungen (IP-Adresse, Browser) bis zu ihrem Ablauf. Für SaaS-Kunden ist das vom Auftragsverarbeitungsvertrag abgedeckt.

## Pläne (SaaS)

| Plan | Kundenkonten | Firmen |
|---|---|---|
| Self-Hosting | ja | ja |
| Trial | ja | ja |
| Start, Solo | nein | nein |
| Studio | ja | nein |
| Pro | ja | ja |

## API

Alle Endpunkte akzeptieren einen API-Token (*Einstellungen › API-Tokens*). Pfade relativ zu `https://<deine-studio-domain>/api/v1`.

| Methode | Pfad | Body | Zweck |
|---|---|---|---|
| `GET` / `PATCH` | `/customers/settings` | `{ "enabled" }` | Kundenkonten lesen oder schalten |
| `GET` | `/customers` | – | Firmen, Kunden und Zuordnungen |
| `POST` | `/customer-orgs` | `{ "name", "note"? }` | Firma anlegen |
| `PATCH` / `DELETE` | `/customer-orgs/:id` | `{ "name"?, "note"? }` | Firma ändern oder löschen |
| `POST` | `/customers` | `{ "email", "name"?, "orgId"?, "invite"? }` | Kunde anlegen, optional gleich einladen |
| `PATCH` / `DELETE` | `/customers/:id` | `{ "name"?, "orgId"?, "status"? }` | Ändern, deaktivieren (`"status": "disabled"`) oder löschen |
| `POST` | `/customers/:id/invite` | – | Anmelde-Link schicken (ohne SMTP: `{ "sent": false, "url" }`) |
| `GET` | `/customer-grants?galleryId=…` / `?landingPageId=…` | – | Zuordnungen einer Galerie oder Seite |
| `POST` | `/customer-grants` | siehe unten | Zuordnen |
| `PATCH` | `/customer-grants/:id` | `{ "canDownload"?, "canComment"?, "canSelect"? }` | Rechte einer Ordner-Zuordnung (für ab dann angelegte Zugänge) |
| `DELETE` | `/customer-grants/:id` | – | Zuordnung entfernen |

`POST /customer-grants` erwartet genau ein Subjekt (`customerId` oder `orgId`) und genau ein Ziel: `galleryAccessId` (vorhandener Zugang), `galleryId` (neuer Zugang für den Kunden), `folderId` (mit optional `canDownload`, `canComment`, `canSelect`, alle standardmäßig `true`) oder `landingPageId`. Dieselbe Zuordnung ein zweites Mal ergibt `409` mit `error: "already_granted"`.

### Beispiel: ein Ordner pro Kundenfirma

```bash
BASE=https://studio.example.com/api/v1
AUTH="Authorization: Bearer $LUMIO_TOKEN"
J='Content-Type: application/json'

org=$(curl -s -X POST "$BASE/customer-orgs" -H "$AUTH" -H "$J" \
  -d '{"name":"Meyer Reisen"}' | jq -r '.org.id')

curl -s -X POST "$BASE/customers" -H "$AUTH" -H "$J" \
  -d "{\"email\":\"anna@meyer-reisen.de\",\"name\":\"Anna\",\"orgId\":\"$org\",\"invite\":true}"

# Oberster Ordner der Firma (siehe docs/FOLDERS.de.md), nur ansehen und laden.
curl -s -X POST "$BASE/customer-grants" -H "$AUTH" -H "$J" \
  -d "{\"orgId\":\"$org\",\"folderId\":\"<ordner-id>\",\"canSelect\":false,\"canComment\":false}"
```
