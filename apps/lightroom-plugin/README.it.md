[Deutsch](README.md) · **Italiano**

# Lumio Lightroom Classic Plugin

Ponte bidirezionale tra Lightroom Classic e Lumio:

1. **Import selezione** (Lumio → LR): la selezione del cliente di
   una galleria arriva nel catalogo Lightroom come flag Pick, stelle
   e Color Label.
2. **Servizio di pubblicazione** (LR → Lumio): carica le immagini da
   LR direttamente in una galleria Lumio. Una singola raccolta
   pubblicata diventa una **Simple Gallery** (1:1). Un **set di
   raccolte** diventa una **Chapters Gallery** con capitoli — ogni
   raccolta aggiuntiva nel set diventa un capitolo (vedi "Capitoli"
   più sotto). Il contenuto è determinato da drag-and-drop o da
   regole della smart collection.

## Prerequisiti

- Lightroom Classic 9.0 o successivo
- Un'istanza Lumio attiva (self-hosted o hosted)
- Un token API (vedi "Setup")

## Installazione

1. Copia questa cartella — `lumio.lrdevplugin/` — sul disco locale
   (es. in `~/Documents/Lightroom Plugins/`).
2. In Lightroom Classic:
   **File → Gestione plug-in… → Aggiungi**
3. Seleziona la cartella `lumio.lrdevplugin` → **Aggiungi plug-in**.
4. Il plugin appare come "Lumio" nel gestore. Lo stato dovrebbe
   essere "Installato e attivato".

**Nota per macOS:** se il Finder mostra la cartella come "bundle" e
non riesci ad aprirla — rinominala semplicemente da `.lrdevplugin` a
`.lrplugin` (oppure fai clic destro → "Mostra contenuto pacchetto").

## Setup

1. Genera un token API nello studio Lumio:
   **Impostazioni → Token API → Crea token**, ad es. con nome
   "Lightroom @ Studio-Mac". COPIA il token — viene mostrato solo
   una volta.
2. Nel gestore plug-in seleziona il plugin Lumio, nel pannello a
   destra "Connessione Lumio":
   - **Server**: il tuo URL Lumio incluso `https://`, es.
     `https://studio.lumio-cloud.de`
   - **Token API**: incolla il token appena generato
3. Clicca su **Verifica connessione**. Output atteso:
   `✓ Verbunden (API v1)`.

## Utilizzo: Import selezione (pick del cliente verso LR)

1. In Lightroom: **Libreria → Opzioni plug-in → Importa selezione
   Lumio…**
2. Scegli la galleria dalla lista.
3. Seleziona le opzioni:
   - **Imposta i pick come flag Lightroom**: un pick del cliente
     diventa un flag Pick nel catalogo.
   - **Like come valutazione a 1 stella**: un like senza rating
     esplicito diventa 1 stella. Le valutazioni più alte già
     presenti restano invariate.
   - **Applica le valutazioni**: le stelle da 1 a 5 vengono
     riportate direttamente.
   - **Applica i Color Label**: red/yellow/green diventano i
     Red/Yellow/Green di Lightroom.
4. **Ricerca per nome file**: nell'intero catalogo oppure solo
   nella raccolta attiva. Quest'ultima opzione è più veloce con
   cataloghi grandi.
5. **OK** → il plugin trova le corrispondenze dei file in base al
   nome file originale (case-insensitive) e scrive i metadati in
   un'unica transazione, così puoi annullare completamente l'import
   con Cmd/Ctrl-Z.

## Utilizzo: servizio di pubblicazione (immagini LR verso Lumio)

1. In Lightroom, a sinistra sotto "Servizi di pubblicazione" appare
   **Lumio**. Clicca su **Configura** → salva il servizio.
2. **Crea raccolta pubblicata** sotto il servizio Lumio.
3. Nella finestra di dialogo:
   - scegli una **galleria esistente** dalla lista, OPPURE
   - lascia **"— Crea nuova —"**: la nuova galleria prende
     automaticamente il nome della raccolta che stai scrivendo nel
     campo nome di Lightroom — nessun campo titolo separato, il nome
     lo scrivi una volta sola.
   - **Modalità** (selezione/proofing o presentazione).
   - **Metti automaticamente 'live' dopo il caricamento**: se
     attivo, la galleria diventa live subito dopo il primo
     caricamento riuscito — i clienti possono aprire l'URL.
4. **Salva** → la raccolta appare sotto Lumio.
5. Trascina le immagini nella raccolta con drag-and-drop oppure
   tramite smart collection → sotto la raccolta le immagini si
   accumulano come "Pronte per la pubblicazione".
6. Clicca su **Pubblica** → Lightroom renderizza le immagini nel
   formato scelto (di default JPEG sRGB, vedi "Formati e file di
   grandi dimensioni") e le carica su Lumio. Per ogni caricamento
   vengono generate in background le varianti di anteprima, thumbnail
   ed eventualmente watermark.
7. **Mostra in Lumio** (clic destro sulla raccolta) apre la galleria
   nell'area di gestione dello Studio nel browser (non la vista
   pubblica lato cliente).

### Formati e file di grandi dimensioni

Il formato si sceglie, come per ogni export, nelle impostazioni
dell'export di Lightroom (sezione *Impostazioni file*):

| Formato | Note |
|---|---|
| **JPEG** | Predefinito, come sempre. |
| **TIFF**, **PSD**, **PNG** | Vengono caricati così come sono; Lumio ne ricava anteprime e miniature. |
| **DNG** | Caricato come file RAW. Nelle impostazioni DNG non attivare "Incorpora originale": raddoppia la dimensione del file. |

**Spazio colore**: sRGB (predefinito), AdobeRGB o ProPhotoRGB. È
un'unica impostazione per tutti i formati. Lumio converte le anteprime
web in sRGB a partire dal profilo incorporato, quindi appaiono corrette
in ogni caso; il file caricato resta nel profilo che hai scelto.

**File grandi**: fino a 100 MB il file parte in un unico invio. Sopra
questa soglia il plugin lo carica a blocchi da 8 MB (la barra di
avanzamento mostra "parte 3/40"); ogni blocco viene ritentato
automaticamente in caso di errore di rete, e se un link di upload
scade ne viene richiesto uno nuovo. La RAM usata non dipende dalla
dimensione del file. Il plugin non impone un proprio limite: vale
quello per file del tuo Studio (predefinito 10 GB, regolabile nelle
impostazioni dello Studio). Il plugin legge dallo Studio il limite e i
tipi di file ammessi, e rifiuta subito — con un messaggio chiaro, prima
di caricare qualsiasi cosa — un file troppo grande o di un tipo non
ammesso. **Verifica connessione** mostra il limite per file.

### Ripubblicare

Se modifichi un'immagine in LR, puoi impostarla manualmente su
"Ripubblica" (clic destro → "Ripubblica"). Al successivo ciclo di
caricamento, il file vecchio viene eliminato da Lumio e viene
caricato quello nuovo.

Eccezione: se il file vecchio è stato ordinato come stampa, Lumio lo
conserva, perché l'ordine viene stampato da quel file. Il file nuovo viene
aggiunto alla galleria accanto a quello vecchio e il plugin lo segnala.
Puoi nascondere quello vecchio nello Studio.

### Rimuovere le immagini

Rimuovi la foto dalla raccolta oppure elimina la raccolta → Lumio
elimina automaticamente i file corrispondenti. Le foto ordinate vengono
conservate; il plugin indica quante sono.

### Capitoli (Chapters Gallery come set di raccolte)

Invece di una singola raccolta pubblicata, sotto il servizio Lumio
puoi anche creare un **set di raccolte**:

1. Clic destro sul servizio Lumio → **Nuovo set di raccolte…**,
   scegli la galleria come al solito o creane una nuova — il set
   stesso è la "Chapters Gallery". I set annidati sono bloccati.
   La voce generica di Lightroom "Crea raccolta dinamica pubblicata"
   resta visibile nel menu contestuale — Lightroom non offre un modo
   per rimuoverla del tutto, solo per rinominarla, quindi resta
   volutamente con il nome generico invece di un'etichetta "Lumio…"
   fuorviante, per chiarire che non è una funzione di Lumio.
2. Al salvataggio, il plugin crea subito una raccolta chiamata
   **"Default"** nel set. Le immagini che pubblichi lì finiscono
   nell'area senza capitoli della galleria — esattamente come in
   modalità Simple Gallery. Questa raccolta può essere rinominata
   senza perdere il suo ruolo speciale.
3. Ogni raccolta **aggiuntiva** che crei nel set diventa, alla prima
   pubblicazione, un vero **capitolo** su Lumio. Il titolo del
   capitolo segue il nome della raccolta in Lightroom — rinomina la
   raccolta per rinominare il capitolo. (La voce di menu per crearla
   si chiama, genericamente, "Crea raccolta pubblicata…", non
   "Simple Gallery" — questo testo non è personalizzabile in modo
   selettivo dentro un set, vedi il commento su
   `titleForPublishedCollection` nel codice.)
4. Elimina la raccolta → Lightroom chiede cosa fare delle foto già
   pubblicate. **Solo scegliendo "Delete"** (rimuovi le foto dal
   servizio) il capitolo corrispondente viene eliminato anche su
   Lumio — le immagini restano e tornano semplicemente nell'area
   senza capitoli, viene rimossa solo l'associazione al capitolo.
   Scegliendo **"Leave on Service"**, lato Lumio non succede nulla
   (in questo caso Lightroom non richiama alcun hook) — sparisce solo
   la raccolta locale, mentre il capitolo resta su Lumio e va
   eliminato manualmente in Studio se necessario. Eliminare l'intero
   set/la galleria resta un'azione da fare in Lumio Studio.

Le raccolte pubblicate singole già esistenti (**Simple Gallery**)
continuano a funzionare invariate — i capitoli sono facoltativi.

## Logica di aggregazione (import selezione)

Quando più clienti nella galleria fanno selezioni diverse, i valori
vengono aggregati lato server:

| Lumio-Server | Lightroom |
|---|---|
| **picked**: almeno un cliente ha scelto `pick` | Flag Pick |
| **liked**: almeno un cliente ha messo un cuore | Almeno 1 stella |
| **color**: colore più frequente tra tutti i clienti | Color Label |
| **rating**: stelle massime tra tutti i clienti | Rating a stelle |

## Limitazioni note

- **Matching per nome file (import selezione)**: per i file JPEG pubblicati
  con questa versione del plugin, nel JPEG caricato viene incorporato
  anche un hash MD5 del master originale. Questo risolve automaticamente
  le corrispondenze ambigue, e con l'opzione "ritrova i file rinominati
  tramite hash" è possibile ritrovare anche i file rinominati. Per i file
  pubblicati con versioni precedenti (o caricati da browser/upload-link)
  questo hash non esiste — per quelli vale ancora: i file rinominati non
  vengono trovati.
- **Nomi file duplicati**: se il tuo catalogo contiene più foto con lo
  stesso nome file (es. due fotocamere), la corrispondenza è considerata
  ambigua. Senza un hash che la risolva, per questi file non viene
  scritto nulla — meglio saltarli che aggiornare per errore la foto
  sbagliata.
- **Flag Reject**: al momento Lumio conosce solo "pick" e "none",
  non "reject". Per questo, durante l'import nessun flag Reject
  esistente viene sovrascritto.
- **Pubblicazione: solo i render di Lightroom**: carichiamo il file
  esportato (JPEG, TIFF, PSD, PNG o DNG), non il master. Gli originali
  (RAW) restano in locale; le altre voci dell'export di Lightroom
  (JPEG XL, AVIF, "Originale") non sono disponibili.
- **Hash del master solo nei JPEG**: l'hash MD5 per il ritrovamento dei
  file rinominati viene incorporato solo nei JPEG. Per TIFF, PSD, PNG e
  DNG il matching per nome file funziona, il ritrovamento tramite hash
  no.
- **Upload interrotti**: se un upload a blocchi fallisce, il plugin
  rimuove la voce rimasta a metà dalla galleria, ma i blocchi già
  caricati possono restare nello storage S3 finché non vengono ripuliti
  (consigliata una regola di lifecycle `AbortIncompleteMultipartUpload`
  sul bucket).
- **Smart Preview / stack RAW+JPEG**: il matching avviene a livello
  di nome file, la voce principale del catalogo riceve i metadati.

## Struttura delle cartelle del plugin

```
lumio.lrdevplugin/
├── Info.lua                       Manifest (Selection + Publish)
├── PluginManager.lua              UI nel gestore plug-in (Host+Token)
├── ImportSelectionDialog.lua      Dialogo galleria + opzioni (Import)
├── ImportSelectionTask.lua        Logica dell'import
├── LumioPublishService.lua        Publish-Service-Provider (Upload)
├── LumioApi.lua                   Wrapper HTTP con Bearer-Auth
├── JpegXmp.lua                    Incorpora l'hash originale come XMP
├── Json.lua                       Libreria JSON (MIT, rxi/json.lua)
├── Logger.lua                     Wrapper LrLogger
└── icon.png / icon@2x.png         Icona del Publish-Service
```

## Log

I log del plugin si trovano in:
- macOS: `~/Library/Logs/Adobe/Lightroom/LrClassicLogs/Lumio.log` (confermato su LrC 15.5)
- Windows: `%USERPROFILE%\Documents\LrClassicLogs\Lumio.log`
- La posizione dei log di LrLogger è già cambiata tra versioni di LrC in passato — in caso di dubbio controllare entrambi i percorsi.

## Licenza

FSL-1.1-ALv2 (Functional Source License), come il resto di Lumio.
