**Deutsch** · [Italiano](README.it.md)

# Lumio Lightroom Classic Plugin

Bidirektionale Brücke zwischen Lightroom Classic und Lumio:

1. **Selection-Import** (Lumio → LR): Kunden-Auswahl aus einer Galerie
   landet als Pick-Flag, Sterne und Color-Label im Lightroom-Katalog.
2. **Publish-Service** (LR → Lumio): Bilder aus LR direkt in eine
   Lumio-Galerie hochladen. Eine einzelne Veröffentlichte Sammlung
   ergibt eine **Simple Gallery** (1:1). Ein **Sammlungs-Set** ergibt
   eine **Chapters Gallery** mit Kapiteln — jede zusätzliche Sammlung im
   Set wird ein Kapitel (siehe „Kapitel" weiter unten). Drag-and-Drop
   oder Smart-Collection-Regeln bestimmen den Inhalt.

## Voraussetzungen

- Lightroom Classic 9.0 oder neuer
- Eine laufende Lumio-Instanz (Self-Host oder Hosted)
- Ein API-Token (siehe „Setup")

## Installation

1. Diesen Ordner — `lumio.lrdevplugin/` — auf die lokale Platte legen
   (z.B. nach `~/Documents/Lightroom Plugins/`).
2. In Lightroom Classic:
   **Datei → Zusatzmodul-Manager… → Hinzufügen**
3. Den Ordner `lumio.lrdevplugin` auswählen → **Plug-in hinzufügen**.
4. Das Plugin erscheint als „Lumio" im Manager. Status sollte
   „Installiert und aktiviert" sein.

**macOS-Hinweis:** Wenn Finder den Ordner als „Bundle" anzeigt und du
ihn nicht öffnen kannst — einfach von `.lrdevplugin` auf `.lrplugin`
umbenennen (oder per Rechtsklick → „Paketinhalt zeigen").

## Setup

1. Im Lumio-Studio einen API-Token erzeugen:
   **Einstellungen → API-Tokens → Token erstellen**, z.B. mit Name
   „Lightroom @ Studio-Mac". Den Token KOPIEREN — er wird nur einmal
   angezeigt.
2. Im Zusatzmodul-Manager das Lumio-Plugin auswählen, im rechten
   Bereich „Lumio Verbindung":
   - **Server**: deine Lumio-URL inklusive `https://`, z.B.
     `https://studio.lumio-cloud.de`
   - **API-Token**: den eben erzeugten Token einfügen
3. **Verbindung testen** klicken. Erwartete Ausgabe:
   `✓ Verbunden (API v1)`.

## Benutzung: Selection-Import (Kunden-Picks nach LR)

1. In Lightroom: **Bibliothek → Zusatzmoduloptionen → Lumio-Auswahl
   importieren…**
2. Galerie aus der Liste wählen.
3. Optionen anhaken:
   - **Picks als Lightroom-Flag setzen**: ein Kunden-Pick wird ein
     Pick-Flag im Katalog.
   - **Likes als 1-Stern-Bewertung**: Like ohne explizites Rating wird
     1 Stern. Bestehende höhere Bewertungen bleiben.
   - **Bewertungen übernehmen**: 1–5 Sterne werden direkt gespiegelt.
   - **Color-Labels übernehmen**: red/yellow/green werden zu
     Lightrooms Red/Yellow/Green.
4. **Suche nach Dateinamen**: entweder im gesamten Katalog oder nur in
   der aktiven Sammlung. Letzteres ist schneller bei großen Katalogen.
5. **OK** → das Plugin matched die Files anhand des Original-Dateinamens
   (case-insensitive) und schreibt die Metadaten in einer einzigen
   Transaktion, sodass du den Import mit Cmd/Strg-Z komplett rückgängig
   machen kannst.

## Benutzung: Publish-Service (LR-Bilder zu Lumio)

1. In Lightroom links unter „Veröffentlichungsdienste" erscheint
   **Lumio**. Klick auf **Einrichten** → Service speichern.
2. **Veröffentlichte Sammlung erstellen** unter dem Lumio-Service.
3. Im Dialog:
   - **Vorhandene Galerie** aus der Liste wählen, ODER
   - **„— Neu anlegen —"** lassen: die neue Galerie bekommt automatisch
     den Namen der Sammlung, den du gerade im Namensfeld von Lightroom
     eingibst — kein separates Titelfeld, du gibst den Namen nur
     einmal ein.
   - **Modus** (Auswahl/Proofing oder Präsentation).
   - **Nach Upload automatisch auf 'live' schalten**: wenn an, wird
     die Galerie nach dem ersten erfolgreichen Upload sofort live —
     Kunden können die URL aufrufen.
4. **Speichern** → die Sammlung erscheint unter Lumio.
5. Bilder per Drag-and-Drop oder Smart-Collection in die Sammlung
   ziehen → unter der Sammlung sammeln sich die Bilder als „Bereit
   zu veröffentlichen".
6. **Veröffentlichen** klicken → Lightroom rendert die Bilder im
   gewählten Format (Standard: JPEG sRGB, siehe „Formate und große
   Dateien"), lädt sie zu Lumio hoch. Pro Upload werden im Hintergrund
   Vorschau-, Thumbnail- und ggf. Watermark-Varianten erzeugt.
7. **In Lumio anzeigen** (Rechtsklick auf Sammlung) öffnet die Galerie
   im Studio-Verwaltungsbereich im Browser (nicht die öffentliche
   Kunden-Ansicht).

### Formate und große Dateien

Das Format wählst du wie bei jedem Export in den Lightroom-
Export-Einstellungen (Bereich *Dateieinstellungen*):

| Format | Hinweis |
|---|---|
| **JPEG** | Standard, wie bisher. |
| **TIFF**, **PSD**, **PNG** | Werden unverändert hochgeladen; Lumio erzeugt daraus Vorschauen und Thumbnails. |
| **DNG** | Wird als RAW-Datei hochgeladen. In den DNG-Einstellungen „Originaldatei einbetten" nicht aktivieren — das verdoppelt die Dateigröße. |

**Farbraum**: sRGB (Standard), AdobeRGB oder ProPhotoRGB. Das ist eine
gemeinsame Einstellung für alle Formate. Lumio rechnet die Web-Vorschauen
anhand des eingebetteten Profils nach sRGB um, sie sehen also in jedem
Fall richtig aus; die hochgeladene Datei bleibt im gewählten Profil.

**Große Dateien**: Bis 100 MB geht die Datei in einem Stück hoch. Darüber
lädt das Plugin sie in Blöcken zu je 8 MB hoch (der Fortschrittsbalken
zeigt „part 3/40"); jeder Block wird bei einem Netzwerkfehler automatisch
wiederholt, und läuft ein Upload-Link ab, wird ein neuer angefordert. Der
Speicherbedarf hängt nicht von der Dateigröße ab. Das Plugin setzt kein
eigenes Limit: Es gilt das Pro-Datei-Limit deines Studios (Standard 10 GB,
in den Studio-Einstellungen änderbar). Das Plugin liest Limit und erlaubte
Dateitypen vom Studio und lehnt eine zu große oder nicht erlaubte Datei
sofort — mit klarer Meldung, bevor etwas hochgeladen wird — ab.
**Verbindung testen** zeigt das Pro-Datei-Limit an.

### Re-Publish

Wenn du in LR ein Bild bearbeitest, kannst du es manuell auf
„Erneut veröffentlichen" setzen (Rechtsklick → „Erneut veröffentlichen").
Beim nächsten Upload-Lauf wird das alte File in Lumio gelöscht und das
neue hochgeladen.

Ausnahme: Wurde das alte File als Abzug bestellt, behält Lumio es, weil die
Bestellung davon gedruckt wird. Das neue File kommt daneben in die Galerie,
und das Plugin weist darauf hin. Das alte kannst du im Studio verbergen.

### Bilder entfernen

Photo aus der Sammlung entfernen oder Sammlung löschen → Lumio
löscht die entsprechenden Files automatisch. Bestellte Fotos bleiben
erhalten; das Plugin meldet, wie viele es sind.

### Kapitel (Chapters Gallery als Sammlungs-Set)

Statt einer einzelnen Veröffentlichten Sammlung kannst du unter dem
Lumio-Service auch ein **Sammlungs-Set** anlegen:

1. Rechtsklick auf den Lumio-Service → **Neues Sammlungs-Set…**,
   Galerie wie gewohnt wählen oder neu anlegen — das Set selbst ist
   die „Chapters Gallery". Verschachtelte Sets sind blockiert. Der
   generische Lightroom-Eintrag „Veröffentlichte intelligente Sammlung
   erstellen" bleibt im Rechtsklick-Menü sichtbar — Lightroom bietet
   dafür keine Möglichkeit, ihn vollständig zu entfernen, nur ihn
   umzubenennen; er heißt daher bewusst nicht „Lumio …", damit klar
   ist, dass er keine Lumio-Funktion ist.
2. Beim Speichern legt das Plugin sofort eine Sammlung namens
   **„Default"** im Set an. Bilder, die du dort veröffentlichst,
   landen im normalen, kapitellosen Bereich der Galerie — genau wie
   im Simple-Gallery-Modus. Diese Sammlung kann umbenannt werden,
   ohne ihre Sonderrolle zu verlieren.
3. Jede **zusätzliche** Sammlung, die du im Set anlegst, wird beim
   ersten Veröffentlichen zu einem echten **Kapitel** auf Lumio. Der
   Kapitel-Titel folgt dem Namen der Sammlung in Lightroom — die
   Sammlung umbenennen, um das Kapitel umzubenennen. (Der Menüeintrag
   zum Anlegen heißt in Lightroom generisch „Veröffentlichte Sammlung
   erstellen…", nicht „Simple Gallery" — dieser Text ist im
   Set nicht separat anpassbar, siehe Kommentar bei
   `titleForPublishedCollection` im Code.)
4. Sammlung löschen → Lightroom fragt dabei, was mit den bereits
   veröffentlichten Fotos passieren soll. **Nur bei „Delete"** (Fotos
   vom Dienst entfernen) wird das zugehörige Kapitel auf Lumio
   ebenfalls gelöscht — die Bilder selbst bleiben dabei erhalten und
   fallen nur in den kapitellosen Bereich zurück, gelöscht wird nur
   die Kapitel-Zuordnung. Bei **„Leave on Service"** passiert auf
   Lumio-Seite nichts (Lightroom ruft in diesem Fall keinen Hook auf)
   — nur die lokale Sammlung verschwindet, das Kapitel bleibt auf
   Lumio bestehen und muss bei Bedarf manuell im Studio gelöscht
   werden. Das ganze Set bzw. die Galerie zu löschen bleibt weiterhin
   eine Aktion im Lumio Studio.

Bestehende einzelne Veröffentlichte Sammlungen (**Simple Gallery**)
funktionieren unverändert weiter — Kapitel sind rein optional.

## Aggregations-Logik (Selection-Import)

Wenn mehrere Kunden in der Galerie verschiedene Auswahlen treffen,
werden die Werte serverseitig zusammengefasst:

| Lumio-Server | Lightroom |
|---|---|
| **picked**: irgendein Kunde hat `pick` gewählt | Pick-Flag |
| **liked**: irgendein Kunde hat ein Herz vergeben | Mindestens 1 Stern |
| **color**: häufigste Farbe über alle Kunden | Color-Label |
| **rating**: maximale Sterne über alle Kunden | Sterne-Rating |

## Bekannte Einschränkungen

- **Filename-Matching (Selection-Import)**: Für JPEG-Files, die mit dieser
  Plugin-Version veröffentlicht wurden, wird zusätzlich ein MD5-Hash des
  Original-Masters im hochgeladenen JPEG hinterlegt. Damit werden
  mehrdeutige Treffer automatisch aufgelöst, und mit der Option
  „Umbenannte Dateien per Hash wiederfinden" lassen sich auch umbenannte Files wiederfinden.
  Für älter veröffentlichte Files (oder Uploads über Browser/Upload-Link)
  gibt es diesen Hash nicht — dort gilt weiterhin: umbenannte Files werden
  nicht gefunden.
- **Doppelte Filenames**: Wenn dein Katalog mehrere Photos mit demselben
  Dateinamen enthält (z.B. zwei Kameras), gilt der Treffer als mehrdeutig.
  Ohne auflösbaren Hash wird für diese Files nichts geschrieben — lieber
  überspringen als versehentlich das falsche Photo aktualisieren.
- **Reject-Flag**: Lumio kennt aktuell nur „pick" und „none", kein
  „reject". Daher wird beim Import kein bestehender Reject-Flag
  überschrieben.
- **Publish: nur Lightroom-Renders**: Wir laden die exportierte Datei
  (JPEG, TIFF, PSD, PNG oder DNG) hoch, nicht das Master. Originale
  (RAW) bleiben lokal; die übrigen Lightroom-Exportformate (JPEG XL,
  AVIF, „Original") stehen nicht zur Verfügung.
- **Master-Hash nur in JPEGs**: Der MD5-Hash für die Wiedererkennung
  umbenannter Dateien wird nur in JPEGs eingebettet. Bei TIFF, PSD, PNG
  und DNG funktioniert das Matching per Dateiname, das Wiederfinden per
  Hash nicht.
- **Abgebrochene Uploads**: Scheitert ein Block-Upload, entfernt das
  Plugin den halbfertigen Eintrag aus der Galerie, bereits hochgeladene
  Blöcke können aber im S3-Speicher liegen bleiben, bis sie aufgeräumt
  werden (empfohlen: eine Lifecycle-Regel `AbortIncompleteMultipartUpload`
  am Bucket).
- **Smart-Previews / RAW+JPEG-Stacks**: Wir matchen auf Dateinamens-
  Ebene, der primäre Catalog-Eintrag bekommt die Metadaten.

## Plugin-Ordnerstruktur

```
lumio.lrdevplugin/
├── Info.lua                       Manifest (Selection + Publish)
├── PluginManager.lua              UI im Zusatzmodul-Manager (Host+Token)
├── ImportSelectionDialog.lua      Galerie- + Optionen-Dialog (Import)
├── ImportSelectionTask.lua        Eigentliche Import-Logik
├── LumioPublishService.lua        Publish-Service-Provider (Upload)
├── LumioApi.lua                   HTTP-Wrapper mit Bearer-Auth
├── JpegXmp.lua                    Bettet Original-Hash als XMP ein
├── Json.lua                       JSON-Lib (MIT, rxi/json.lua)
├── Logger.lua                     LrLogger-Wrapper
└── icon.png / icon@2x.png         Publish-Service-Icon
```

## Logs

Plugin-Logs liegen unter:
- macOS: `~/Library/Logs/Adobe/Lightroom/LrClassicLogs/Lumio.log` (bestätigt auf LrC 15.5)
- Windows: `%USERPROFILE%\Documents\LrClassicLogs\Lumio.log`
- Der Speicherort von LrLogger hat sich in der Vergangenheit schon zwischen LrC-Versionen verschoben — im Zweifel beide Pfade prüfen.

## Lizenz

FSL-1.1-ALv2 (Functional Source License), wie der Rest von Lumio.
