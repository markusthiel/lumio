[English](CUSTOMERS.md) · [Deutsch](CUSTOMERS.de.md) · **Italiano**

# Account clienti

Con gli account clienti i tuoi clienti hanno un unico posto per tutto ciò che condividi con loro. Accedono con un link inviato via email, senza password, e vedono le gallerie, le cartelle e le pagine che hai assegnato a loro o alla loro azienda. Le gallerie si aprono senza link e senza password.

Gli account clienti si aggiungono a quanto esiste già. Link alle gallerie, accessi personali e password delle pagine continuano a funzionare esattamente come prima.

## Attivazione

*Studio → Clienti*, attiva **Account clienti**. Per impostazione predefinita è disattivato, quindi `/c` non esiste per gli studi che non lo usano. I clienti li gestiscono owner e admin.

I clienti accedono su `/c` del dominio pubblico del tuo studio: in modalità single l'unico dominio della tua istanza, in modalità SaaS il sottodominio dello studio o il dominio personalizzato. L'indirizzo è indicato nella pagina dei clienti.

**Invio email:** i link di accesso vengono inviati via email. Senza SMTP configurato, invitando un cliente ti viene mostrato il link da inoltrare tu (valido 7 giorni, utilizzabile una volta). In quel caso i clienti non possono richiedere da soli un nuovo link; inviane uno nuovo dalla pagina dei clienti.

## Clienti e aziende

- Un **cliente** è una persona con un indirizzo email, facoltativamente con un nome.
- Un'**azienda** raggruppa più clienti, per esempio *Werk AG* con tre referenti. Ciò che è assegnato all'azienda lo vedono tutti i suoi contatti. I singoli contatti possono ricevere in più qualcosa di proprio.
- Un cliente appartiene a un solo studio. Chi è cliente di due studi ha due account con lo stesso indirizzo email.
- **Disattiva** disconnette subito il cliente ovunque; **Elimina** rimuove l'account, gli accessi e le assegnazioni. Selezioni e commenti restano negli accessi alle gallerie, appartengono allo studio.
- Eliminando un'azienda, i suoi contatti restano come clienti privati.

## Cosa puoi assegnare

Fai clic su **Assegna** accanto a un cliente o a un'azienda.

| Scheda | Cosa riceve il cliente |
|---|---|
| **Gallerie** | Una galleria, con la selezione di un accesso. Scegli un accesso esistente oppure **Nuovo accesso per …** per crearne uno con il nome del cliente o dell'azienda. |
| **Cartelle** | Tutto ciò che si trova in una cartella e nelle sue sottocartelle, anche le gallerie aggiunte in seguito. I permessi (download, selezione, commenti) si scelgono al momento dell'assegnazione. |
| **Pagine** | Una pagina. Una pagina con password si apre senza password per i clienti assegnati che hanno effettuato l'accesso. |

Puoi assegnare anche dall'altro lato: nella scheda **Condividi** di una galleria ogni accesso ha una riga **Clienti** (i clienti il cui indirizzo email è sull'accesso vengono proposti per primi), e l'editor delle pagine ha la sezione **Clienti con accesso**.

### Selezione comune o propria

Selezioni, commenti e "concludi selezione" appartengono a un accesso. Se un accesso è assegnato a un'azienda, tutti i suoi contatti lavorano su una selezione comune, come oggi con un accesso di team. Se ogni contatto deve selezionare da sé, assegna a ciascuno un accesso proprio. Se un cliente ha più accessi alla stessa galleria, il suo prevale su quello dell'azienda, e un accesso assegnato direttamente prevale su uno arrivato tramite una cartella.

### Cartelle

L'assegnazione di una cartella è dinamica: il cliente vede ciò che c'è nella cartella ora e in futuro. La prima volta che apre una galleria da lì, Lumio crea per lui (o per la sua azienda) un accesso con i permessi scelti per la cartella. Da quel momento si comporta come qualsiasi accesso; nella scheda Condividi è contrassegnato con la cartella da cui proviene. Si modifica o si rimuove tramite l'assegnazione della cartella presso il cliente.

Il cliente non vede mai ciò che sta sopra la cartella assegnata. Le cartelle senza gallerie pubblicate vengono nascoste. Se sposti una galleria fuori dalla cartella, il cliente ne perde subito l'accesso; l'accesso e la sua selezione restano nello studio.

Assegnare cartelle spetta a owner e admin. I membri assegnano i clienti alle gallerie a cui hanno accesso.

## Cosa vede il cliente

Dopo l'accesso, `/c` mostra, con il tuo branding:

- **Cartelle** come schede con la copertina della galleria più recente; all'interno, il percorso, le sottocartelle e le gallerie.
- **Gallerie** come schede con copertina, data, numero di foto e lo stato della selezione: *Selezione aperta*, *12 di 48 selezionate* o *Conclusa*.
- **Pagine** come schede con il numero di gallerie.
- Un campo di ricerca a partire da otto elementi.

Una galleria aperta dal portale mostra un link per tornare al punto da cui il cliente è arrivato.

## Accesso e sicurezza

- Il cliente inserisce il suo indirizzo email e riceve un link valido **15 minuti** che funziona **una volta**. Gli inviti dallo studio valgono **7 giorni**.
- Il link apre una pagina con il pulsante **Accedi**; solo il clic lo utilizza. Gli scanner di posta aziendali aprono i link in anticipo e altrimenti li consumerebbero.
- La risposta a una richiesta di link è sempre la stessa, che l'indirizzo abbia un account o no. Le richieste sono limitate per indirizzo IP e per cliente.
- Una sessione dura **30 giorni**. Il cookie del cliente è httpOnly e vale solo sul tuo dominio; una sessione di uno studio non funziona mai sul dominio di un altro.
- Una galleria aperta tramite il portale resta aperta solo finché il cliente ha effettuato l'accesso e ha ancora l'accesso: revocarlo, disattivare il cliente o disconnettersi la chiude alla richiesta successiva.
- Accessi, link non validi e modifiche finiscono nel registro di audit (*Audit*). In modalità SaaS gli accessi falliti dei clienti compaiono anche nella panoramica di sicurezza del super admin.

**Dati memorizzati:** nome, indirizzo email, azienda, ultimo accesso e sessioni (indirizzo IP, browser) fino alla loro scadenza. Per i clienti SaaS ciò è coperto dal contratto di trattamento dei dati.

## Piani (SaaS)

| Piano | Account clienti | Aziende |
|---|---|---|
| Self-hosting | sì | sì |
| Trial | sì | sì |
| Start, Solo | no | no |
| Studio | sì | no |
| Pro | sì | sì |

## API

Tutti gli endpoint accettano un token API (*Impostazioni › Token API*). I percorsi sono relativi a `https://<dominio-del-tuo-studio>/api/v1`.

| Metodo | Percorso | Body | Scopo |
|---|---|---|---|
| `GET` / `PATCH` | `/customers/settings` | `{ "enabled" }` | Leggere o attivare gli account clienti |
| `GET` | `/customers` | – | Aziende, clienti e assegnazioni |
| `POST` | `/customer-orgs` | `{ "name", "note"? }` | Creare un'azienda |
| `PATCH` / `DELETE` | `/customer-orgs/:id` | `{ "name"?, "note"? }` | Modificare o eliminare un'azienda |
| `POST` | `/customers` | `{ "email", "name"?, "orgId"?, "invite"? }` | Creare un cliente, facoltativamente invitarlo subito |
| `PATCH` / `DELETE` | `/customers/:id` | `{ "name"?, "orgId"?, "status"? }` | Modificare, disattivare (`"status": "disabled"`) o eliminare |
| `POST` | `/customers/:id/invite` | – | Inviare un link di accesso (senza SMTP: `{ "sent": false, "url" }`) |
| `GET` | `/customer-grants?galleryId=…` / `?landingPageId=…` | – | Assegnazioni di una galleria o pagina |
| `POST` | `/customer-grants` | vedi sotto | Assegnare |
| `PATCH` | `/customer-grants/:id` | `{ "canDownload"?, "canComment"?, "canSelect"? }` | Permessi di un'assegnazione di cartella (per gli accessi creati da quel momento) |
| `DELETE` | `/customer-grants/:id` | – | Rimuovere un'assegnazione |

`POST /customer-grants` richiede esattamente un soggetto (`customerId` o `orgId`) ed esattamente un obiettivo: `galleryAccessId` (accesso esistente), `galleryId` (nuovo accesso per il cliente), `folderId` (con `canDownload`, `canComment`, `canSelect` facoltativi, tutti `true` per impostazione predefinita) o `landingPageId`. Assegnare due volte la stessa cosa restituisce `409` con `error: "already_granted"`.

### Esempio: una cartella per ogni azienda cliente

```bash
BASE=https://studio.example.com/api/v1
AUTH="Authorization: Bearer $LUMIO_TOKEN"
J='Content-Type: application/json'

org=$(curl -s -X POST "$BASE/customer-orgs" -H "$AUTH" -H "$J" \
  -d '{"name":"Meyer Viaggi"}' | jq -r '.org.id')

curl -s -X POST "$BASE/customers" -H "$AUTH" -H "$J" \
  -d "{\"email\":\"anna@meyer-viaggi.it\",\"name\":\"Anna\",\"orgId\":\"$org\",\"invite\":true}"

# Cartella principale dell'azienda (vedi docs/FOLDERS.it.md), solo visualizzazione e download.
curl -s -X POST "$BASE/customer-grants" -H "$AUTH" -H "$J" \
  -d "{\"orgId\":\"$org\",\"folderId\":\"<id-cartella>\",\"canSelect\":false,\"canComment\":false}"
```
