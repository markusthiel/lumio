[English](FOLDERS.md) · **Deutsch** · [Italiano](FOLDERS.it.md)

# Ordner

Ordner legen einen Baum über deine Galerien, zum Beispiel *Kunde › Land › Stadt*. Sie sind für das Studio da: Kunden sehen sie nicht, und Galerie-Links bleiben gleich. Ausnahme ist ein Ordner, den du einem Kundenkonto zuordnest, siehe [CUSTOMERS.de.md](CUSTOMERS.de.md).

## So funktionieren Ordner

- Ordner gehören zum Studio. Alle im Team sehen denselben Baum.
- Eine Galerie liegt in höchstens einem Ordner. Galerien ohne Ordner bleiben auf oberster Ebene.
- Ordner lassen sich bis zu 20 Ebenen tief verschachteln.
- **Alle Galerien** zeigt weiterhin jede Galerie flach, mit dem Ordnerpfad unter dem Titel. **Ohne Ordner** zeigt die Galerien, die noch nicht einsortiert sind.
- Die Suche läuft immer über alle Ordner.
- Beim Löschen eines Ordners wird keine Galerie gelöscht: Unterordner und Galerien rutschen eine Ebene höher.
- Teammitglieder mit Zugriff nur auf einen Teil der Galerien sehen keine Ordner, deren Galerien ausnahmslos anderen gehören. Leere Ordner sehen alle.
- Owner und Admins können jeden Ordner verschieben und löschen. Andere Teammitglieder nur, wenn sie auf jede Galerie darin und in den Unterordnern Zugriff haben; einen Ordner, der einem Kunden zugeordnet ist, können sie nicht löschen. Umbenennen können alle.

## Im Studio

- **Ordner anlegen:** *Neuer Ordner* über der Galerieliste oder *+ Neuer Ordner* unten im Baum in der Navigation. In einem Ordner legt der Button einen Unterordner an.
- **Galerie einsortieren:** auf einen Ordner in der Navigation oder auf eine Unterordner-Karte ziehen, oder *In Ordner verschieben …* im Menü der Galerie.
- **Ordner umbenennen, verschieben oder löschen:** Ordner öffnen, dann *Ordner bearbeiten*.
- **Neue Galerie in einem Ordner:** Ordner öffnen und *Neue Galerie hier* klicken.

Der Baum erscheint in der Navigation unter *Galerien*, sobald es mindestens einen Ordner gibt. Der Pfeil neben *Galerien* klappt ihn ein. Studios ohne Ordner sehen aus wie bisher.

## Alle Dateien

**Alle Dateien** (Seitenleiste, unter Galerien) listet Dateien über alle Galerien, die du sehen darfst. Gesucht wird in Dateiname und/oder Tag-Namen; `*` ist ein Platzhalter (`4711*air*` findet `4711_air_001.jpg`, mehrere Wörter müssen alle passen). Filtern lässt sich nach Tags (eine Datei braucht alle gewählten Tags; ein Eltern-Tag schließt seine Unter-Tags ein), Upload-Datum, Art und Ordner (Galerien direkt darin); jede Spalte ist sortierbar. Zeilen oder **alle Treffer** auswählen und einen Tag in einem Schritt hinzufügen oder entfernen – galerieübergreifend. Ein Klick auf eine Datei öffnet eine Vollbild-Einzelansicht mit Zoom, Tags und Link zur Galerie. Die ⌘K-Suche verlinkt hierher über *Alle Dateitreffer anzeigen*.

Unter **Einstellungen › Tags** verschiebt **Zusammenführen** alle Galerie- und Datei-Zuordnungen eines Tags auf einen anderen, hängt seine Unter-Tags um, passt Smart Collections an und löscht ihn danach.

API: `GET /files` (`q`, `in=filename|tags|both`, `tags`, `from`, `to`, `kind`, `folder`, `gallery`, `sort`, `dir`, `offset`, `limit` ≤ 200), `GET /files/ids` (gleiche Filter, bis 10 000 IDs), `POST /files/bulk-tags {fileIds, add, remove}`, `POST /tags/:id/merge {into}`.

## Sammelgalerien

Eine **Sammelgalerie** ist eine Galerie, die auf Dateien anderer Galerien verweist, statt eigene zu haben. Es wird nichts kopiert, es entsteht kein zusätzlicher Speicher. In **Alle Dateien** Dateien auswählen und **Neue Sammelgalerie** (oder **Zu Sammelgalerie …**) wählen; die Reihenfolge der Liste bleibt erhalten.

- Sie funktioniert wie jede Galerie: Link, Passwort, Ablauf, Freigabe-Links mit ihren Rechten, Branding, Downloads, Wasserzeichen, Kundenportal, Seiten, Ordner.
- Auswahl und Kommentare der Kunden gehören zur Sammelgalerie und bleiben von der Quellgalerie getrennt.
- In eine Sammelgalerie lässt sich nicht hochladen, Kapitel gibt es dort nicht. **Aus Sammelgalerie entfernen** löst nur den Verweis.
- Wird eine Datei oder Galerie an der Quelle gelöscht, verschwindet sie aus allen Sammelgalerien; das Studio warnt vorher. Die Quelle zeigt an, wo ihre Dateien verwendet werden; Sammelgalerien ohne eigenen Zugriff werden nur gezählt, nicht benannt. Archivieren oder Ablaufen der Quelle wirkt sich nicht auf die Sammelgalerie aus.

API: `POST /galleries {"kind":"collection", …}`, `POST /galleries/:id/links {fileIds}`, `POST /galleries/:id/links/remove {fileIds}`; `POST /files/reorder` und `PUT /files/sort` sortieren auch Sammelgalerien.

## API

Jeder Studio-Endpunkt akzeptiert auch ein API-Token. Du legst es unter **Einstellungen › API-Tokens** an; es hat dieselben Rechte wie dein Studio-Konto. Alle Pfade sind relativ zu `https://<deine-studio-domain>/api/v1`.

| Methode | Pfad | Body | Zweck |
|---|---|---|---|
| `GET` | `/folders` | – | Alle Ordner als flache Liste (`id`, `parentId`, `name`, `galleryCount`, `totalGalleryCount`) |
| `POST` | `/folders` | `{ "name", "parentId"? }` | Ordner anlegen. `parentId` weglassen oder `null` = oberste Ebene |
| `PATCH` | `/folders/:id` | `{ "name"?, "parentId"? }` | Ordner umbenennen und/oder verschieben |
| `DELETE` | `/folders/:id` | – | Ordner löschen; der Inhalt rutscht eine Ebene höher |
| `PUT` | `/folders/assign` | `{ "folderId", "galleryIds": [] }` | Bis zu 1000 Galerien in einen Ordner legen (`folderId: null` = ohne Ordner) |
| `GET` | `/galleries?folder=<id>` | – | Galerien direkt in einem Ordner (`folder=none`: ohne Ordner) |

Gibt es unter demselben Elternordner schon einen Ordner mit gleichem Namen (Groß/Klein egal), kommt `409` mit `error: "folder_name_taken"` und der `folderId` des vorhandenen Ordners zurück. So können Skripte gefahrlos mehrfach laufen. Weitere Fehler: `folder_not_found` (404), `folder_cycle` (Ordner in sich selbst oder darunter verschieben), `folder_too_deep`, `folder_move_forbidden` und `folder_delete_forbidden` (403, der Ordner enthält Galerien ohne Zugriff), `folder_assigned_to_customer` (403, nur Owner und Admins können ihn löschen).

`POST /galleries` und `PATCH /galleries/:id` nehmen ebenfalls `folderId` an.

### Beispiel: *Kunde › Land › Stadt* aufbauen und eine Galerie einsortieren

```bash
BASE=https://studio.example.com/api/v1
AUTH="Authorization: Bearer $LUMIO_TOKEN"

# Ordner anlegen oder den vorhandenen gleichen Namens wiederverwenden.
folder() {  # folder <name> [parentId]
  local parent=${2:+\"$2\"}
  local res=$(curl -s -X POST "$BASE/folders" -H "$AUTH" \
    -H 'Content-Type: application/json' \
    -d "{\"name\":\"$1\",\"parentId\":${parent:-null}}")
  echo "$res" | jq -r '.folder.id // .folderId'
}

kunde=$(folder "Meyer Reisen")
land=$(folder "Frankreich" "$kunde")
stadt=$(folder "Paris" "$land")

# Galerien in den Stadt-Ordner legen.
curl -s -X PUT "$BASE/folders/assign" -H "$AUTH" \
  -H 'Content-Type: application/json' \
  -d "{\"folderId\":\"$stadt\",\"galleryIds\":[\"<galerie-id>\"]}"
```

Galerie-IDs liefert `GET /galleries` (Feld `id`).
