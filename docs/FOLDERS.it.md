[English](FOLDERS.md) · [Deutsch](FOLDERS.de.md) · **Italiano**

# Cartelle

Le cartelle mettono un albero sopra le tue gallerie, ad esempio *cliente › paese › città*. Servono allo studio: i clienti non le vedono e i link delle gallerie restano gli stessi. Fa eccezione una cartella che assegni a un account cliente, vedi [CUSTOMERS.it.md](CUSTOMERS.it.md).

## Come funzionano le cartelle

- Le cartelle appartengono allo studio. Tutto il team vede lo stesso albero.
- Una galleria sta in al massimo una cartella. Le gallerie senza cartella restano al livello principale.
- Le cartelle si possono annidare fino a 20 livelli.
- **Tutte le gallerie** elenca ancora ogni galleria, in modo piatto, con il percorso della cartella sotto il titolo. **Senza cartella** mostra le gallerie non ancora archiviate.
- La ricerca copre sempre tutte le cartelle.
- Eliminare una cartella non elimina nessuna galleria: sottocartelle e gallerie salgono di un livello.
- I membri del team con accesso solo ad alcune gallerie non vedono le cartelle le cui gallerie appartengono tutte ad altri. Le cartelle vuote sono visibili a tutti.
- Owner e admin possono spostare ed eliminare qualsiasi cartella. Gli altri membri solo se hanno accesso a ogni galleria al suo interno e nelle sottocartelle; non possono eliminare una cartella assegnata a un cliente. Rinominare è consentito a tutti.

## Nello studio

- **Creare una cartella:** *Nuova cartella* sopra l'elenco delle gallerie, oppure *+ Nuova cartella* in fondo all'albero nella navigazione. Dentro una cartella il pulsante crea una sottocartella.
- **Archiviare una galleria:** trascinala su una cartella nella navigazione o su una scheda di sottocartella, oppure usa *Sposta in cartella …* nel menu della galleria.
- **Rinominare, spostare o eliminare una cartella:** aprila e usa *Modifica cartella*.
- **Nuova galleria in una cartella:** apri la cartella e clicca *Nuova galleria qui*.

L'albero compare nella navigazione sotto *Gallerie* non appena esiste almeno una cartella. La freccia accanto a *Gallerie* lo comprime. Gli studi senza cartelle restano esattamente come prima.

## Tutti i file

**Tutti i file** (barra laterale, sotto Gallerie) elenca i file di tutte le gallerie che puoi vedere. La ricerca agisce sul nome file e/o sui nomi dei tag; `*` è un jolly (`4711*air*` trova `4711_air_001.jpg`, più parole devono corrispondere tutte). Filtri per tag (un file deve avere tutti i tag scelti; un tag padre include i sotto-tag), data di caricamento, tipo e cartella (gallerie direttamente al suo interno); ogni colonna è ordinabile. Seleziona righe o **tutti i risultati** e aggiungi o rimuovi un tag in un solo passaggio, su più gallerie. Un clic su un file apre una vista singola a schermo intero con zoom, tag e link alla galleria. La ricerca ⌘K rimanda qui con *Mostra tutti i file trovati*.

In **Impostazioni › Tag**, **Unisci** sposta tutte le assegnazioni di un tag a gallerie e file su un altro, ne ricollega i sotto-tag, aggiorna le raccolte smart e poi lo elimina.

API: `GET /files` (`q`, `in=filename|tags|both`, `tags`, `from`, `to`, `kind`, `folder`, `gallery`, `sort`, `dir`, `offset`, `limit` ≤ 200), `GET /files/ids` (stessi filtri, fino a 10 000 id), `POST /files/bulk-tags {fileIds, add, remove}`, `POST /tags/:id/merge {into}`.

## Gallerie raccolta

Una **galleria raccolta** è una galleria che rimanda a file di altre gallerie invece di averne di propri. Nulla viene copiato e non si usa spazio in più. In **Tutti i file** seleziona i file e scegli **Nuova galleria raccolta** (o **Aggiungi a galleria raccolta …**); i file mantengono l’ordine dell’elenco.

- Funziona come ogni galleria: link, password, scadenza, link di condivisione con i loro permessi, branding, download, filigrana, portale clienti, pagine, cartelle.
- Selezioni e commenti dei clienti appartengono alla galleria raccolta e restano separati dalla galleria di origine.
- In una galleria raccolta non si possono caricare file e non ci sono capitoli. **Rimuovi dalla galleria raccolta** elimina solo il rimando.
- Se un file o una galleria viene eliminato all’origine, sparisce da tutte le gallerie raccolta; lo studio avvisa prima. L’origine mostra dove vengono usati i suoi file; le gallerie raccolta a cui non hai accesso vengono solo contate, senza titolo. Archiviare o far scadere l’origine non tocca la galleria raccolta.

API: `POST /galleries {"kind":"collection", …}`, `POST /galleries/:id/links {fileIds}`, `POST /galleries/:id/links/remove {fileIds}`; anche `POST /files/reorder` e `PUT /files/sort` ordinano le gallerie raccolta.

## API

Ogni endpoint dello studio accetta anche un token API. Crealo in **Impostazioni › Token API**; ha gli stessi diritti del tuo account studio. Tutti i percorsi sono relativi a `https://<il-tuo-dominio-studio>/api/v1`.

| Metodo | Percorso | Body | Scopo |
|---|---|---|---|
| `GET` | `/folders` | – | Tutte le cartelle come elenco piatto (`id`, `parentId`, `name`, `galleryCount`, `totalGalleryCount`) |
| `POST` | `/folders` | `{ "name", "parentId"? }` | Crea una cartella. `parentId` omesso o `null` = livello principale |
| `PATCH` | `/folders/:id` | `{ "name"?, "parentId"? }` | Rinomina e/o sposta una cartella |
| `DELETE` | `/folders/:id` | – | Elimina una cartella; il contenuto sale di un livello |
| `PUT` | `/folders/assign` | `{ "folderId", "galleryIds": [] }` | Mette fino a 1000 gallerie in una cartella (`folderId: null` = nessuna cartella) |
| `GET` | `/galleries?folder=<id>` | – | Gallerie direttamente in una cartella (`folder=none`: senza cartella) |

Se sotto lo stesso genitore esiste già una cartella con lo stesso nome (senza distinzione tra maiuscole e minuscole), la risposta è `409` con `error: "folder_name_taken"` e il `folderId` della cartella esistente. Così gli script si possono eseguire più volte senza rischi. Altri errori: `folder_not_found` (404), `folder_cycle` (spostare una cartella in sé stessa o sotto di sé), `folder_too_deep`, `folder_move_forbidden` e `folder_delete_forbidden` (403, la cartella contiene gallerie a cui non hai accesso), `folder_assigned_to_customer` (403, solo owner e admin possono eliminarla).

Anche `POST /galleries` e `PATCH /galleries/:id` accettano `folderId`.

### Esempio: costruire *cliente › paese › città* e archiviare una galleria

```bash
BASE=https://studio.example.com/api/v1
AUTH="Authorization: Bearer $LUMIO_TOKEN"

# Crea una cartella o riusa quella esistente con lo stesso nome.
folder() {  # folder <nome> [parentId]
  local parent=${2:+\"$2\"}
  local res=$(curl -s -X POST "$BASE/folders" -H "$AUTH" \
    -H 'Content-Type: application/json' \
    -d "{\"name\":\"$1\",\"parentId\":${parent:-null}}")
  echo "$res" | jq -r '.folder.id // .folderId'
}

cliente=$(folder "Meyer Travel")
paese=$(folder "Francia" "$cliente")
citta=$(folder "Parigi" "$paese")

# Archivia le gallerie nella cartella della città.
curl -s -X PUT "$BASE/folders/assign" -H "$AUTH" \
  -H 'Content-Type: application/json' \
  -d "{\"folderId\":\"$citta\",\"galleryIds\":[\"<id-galleria>\"]}"
```

Gli ID delle gallerie arrivano da `GET /galleries` (campo `id`).
