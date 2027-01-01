[English](SAAS_MODE.md) · [Deutsch](SAAS_MODE.de.md) · **Italiano**

# Modalità SaaS

> ⚠️ **Nota sulla licenza:** L'uso multi-tenant per la **tua organizzazione o
> agenzia** è senza restrizioni. Ma far girare Lumio come **SaaS commerciale
> per terzi paganti** — esattamente ciò che questa guida rende possibile —
> è *Competing Use* e **non** è consentito di default secondo la
> FSL-1.1-ALv2. Serve una licenza commerciale (è il modello di business
> dietro lumio-cloud.de, gestito dallo stesso maintainer). Vedi
> [LICENSE](../LICENSE).

Lumio può funzionare non solo come strumento per un singolo studio, ma anche
come piattaforma SaaS completa: tenant multipli, fatturazione Stripe,
periodi di prova, registrazione autonoma. Questa guida descrive la
configurazione.

**Prerequisito:** il [setup di produzione](SELFHOSTING.it.md) è completato
con successo, Lumio gira sotto il tuo dominio con HTTPS.

---

## Concetto

In modalità SaaS:

- **DEPLOYMENT_MODE=multi** – uno stack Lumio, tanti tenant
- Ogni tenant è uno studio autonomo con proprie gallerie, utenti, branding
- Periodo di prova alla registrazione (14 giorni di accesso completo)
- Stripe si occupa della gestione degli abbonamenti e dei pagamenti
- Il super admin gestisce l'intera piattaforma tramite `/super`

Piani (definizioni aggiornate in `apps/api/src/services/plans.ts`):

| Piano | Archiviazione | Prezzo/mese | Prezzo/anno |
|---|---|---|---|
| Trial | 100 GB | €0 (14 giorni) | – |
| Start | 150 GB | €9 | €90 (2 mesi gratis) |
| Solo | 500 GB | €19 | €190 (2 mesi gratis) |
| Studio | 1 TB | €39 | €390 |
| Pro | 3 TB | €89 | €890 |

Più un **pacchetto di archiviazione** opzionale come componente aggiuntivo
per ogni piano.

---

## Configurazione

### 1. Attiva la modalità multi

In `.env`:

```bash
DEPLOYMENT_MODE=multi
LUMIO_HOST=studio.your-saas-domain.com       # login domain for all tenants
BILLING_ENABLED=true
```

Poi:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build api worker
```

### 2. Prepara l'account Stripe

- Crea un account Stripe (o usane uno esistente)
- Usa la **modalità test** finché tutto non funziona – attiva/disattiva le
  API key in alto nella dashboard tra test/live
- Copia la secret key: Developers → API Keys → Secret key (`sk_test_...` per
  test, `sk_live_...` per produzione)

### 3. Stripe in `.env`

```bash
STRIPE_SECRET_KEY=sk_test_...
STRIPE_PUBLISHABLE_KEY=pk_test_...
STRIPE_WEBHOOK_SECRET=                # stays empty for now, comes in step 5
BILLING_CURRENCY=EUR
```

Riavvia l'API:

```bash
docker compose restart api
```

### 4. Crea i piani in Stripe

Lumio include uno script di bootstrap che crea tutti i prodotti e i prezzi
in Stripe e scrive gli ID nel DB di Lumio:

```bash
docker compose exec api npm run stripe-bootstrap
```

L'output dovrebbe essere:
```
[stripe-bootstrap] ✓ Product 'Lumio Solo' synced
[stripe-bootstrap] ✓ Price 'plan_solo_monthly' created (price_xxx)
[stripe-bootstrap] ✓ Price 'plan_solo_yearly' created (price_xxx)
... (for Studio, Pro, storage pack)
```

Nella Stripe Dashboard → Products dovresti ora vedere tre prodotti Lumio.

Lo script è **idempotente** – eseguirlo più volte è sicuro e aggiorna solo
ciò che è cambiato.

**IVA:** per impostazione predefinita Stripe aggiunge l'IVA ai prezzi. Con `STRIPE_TAX_BEHAVIOR=inclusive` nel file `.env` l'IVA è inclusa nel prezzo. Stripe non permette di cambiarlo per i prezzi esistenti, quindi lo script ne crea di nuovi. Se hai già dei clienti, sposta i loro abbonamenti nella stessa esecuzione. Importo, giorno di fatturazione e periodi di prova restano uguali e non viene addebitato nulla. Il primo comando mostra solo cosa succederebbe:

```bash
docker compose exec api npm run stripe-bootstrap -- --migrate --dry-run
docker compose exec api npm run stripe-bootstrap -- --migrate
```

Stripe calcola l'IVA solo quando nella dashboard di Stripe, alla voce *Tax*, sono inserite la sede e una registrazione fiscale.

### 5. Configura il webhook

Stripe deve informare Lumio quando un pagamento va a buon fine o un
abbonamento viene annullato.

Nella Stripe Dashboard → Developers → Webhooks → Add endpoint:

- **Endpoint URL:** `https://studio.your-saas-domain.com/api/v1/billing/webhook`
- **Eventi:**
  - `customer.subscription.created`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `customer.subscription.trial_will_end`
  - `invoice.paid`
  - `invoice.payment_failed`
  - `checkout.session.completed`

Dopo averlo creato, copia il "Signing secret" (`whsec_...`) → in `.env`:

```bash
STRIPE_WEBHOOK_SECRET=whsec_...
```

Riavvia l'API:

```bash
docker compose up -d api
```

Test: nel dettaglio del webhook in Stripe clicca "Send test webhook" →
l'evento dovrebbe comparire nei log dell'API.

Questo endpoint ascolta gli eventi del tuo account. Il pagamento online nel
print shop richiede un secondo endpoint per gli account collegati con un
proprio secret, vedi
[PRINT_SHOP.it.md](PRINT_SHOP.it.md#pagamento-online-stripe-connect).

### 6. Crea un super admin

```bash
docker compose exec api npm run create-super-admin -- \
  --email=ops@your-saas-domain.com \
  --password=atleast12chars \
  --name="Ops"
```

Password: almeno 12 caratteri. Lo stesso comando con un indirizzo e-mail esistente ne cambia la password; il super admin viene disconnesso ovunque, come anche con `--disable-2fa` più sotto.

**Accesso a due fattori (consigliato).** Accedi su `/super/login`, apri *Il mio account* e attiva l'accesso a due fattori (TOTP, con codici di backup). Per renderlo obbligatorio per tutti i super-admin, imposta `SUPER_ADMIN_REQUIRE_2FA=true` nel `.env` e riavvia l'API. Un super-admin senza secondo fattore vede allora solo la pagina di configurazione, finché non l'ha impostato. Dopo cinque codici errati ogni ulteriore tentativo deve attendere, da 30 secondi fino a 15 minuti. Se hai perso l'app di autenticazione e i codici di backup:

```bash
docker compose exec api npm run create-super-admin -- \
  --email=ops@tuo-dominio-saas.it --disable-2fa
```

### 7. Testa la registrazione

Sul sito marketing (se deployato) percorri il flusso di registrazione.
Oppure direttamente:

→ `https://studio.your-saas-domain.com/signup`

Il periodo di prova dovrebbe iniziare subito, senza bisogno di pagamento
Stripe all'avvio del periodo di prova.

Area super admin:

→ `https://studio.your-saas-domain.com/super`

Qui vedi tutti i tenant, gli abbonamenti, l'MRR.

---

## Andare in produzione

Una volta che il setup in modalità test gira stabilmente:

1. In Stripe disattiva "View test data" in alto a sinistra (torna a live)
2. Copia la secret key e la publishable key live
3. In `.env` cambia `sk_test_...` → `sk_live_...` e `pk_test_...` →
   `pk_live_...`
4. **Crea di nuovo il webhook** in modalità live (live e test hanno webhook
   separati)
5. Aggiorna `STRIPE_WEBHOOK_SECRET` con il nuovo signing secret
6. **Esegui di nuovo `stripe-bootstrap`** – crea i prodotti nello Stripe live
   (i prodotti di test restano in modalità test)
7. Riavvia l'API

---

## Routing dei tenant

In modalità multi si pone una domanda importante: come fa Lumio a sapere a
quale tenant appartiene una richiesta?

La risoluzione avviene nell'API in questo ordine:

1. **Utente autenticato** – il cookie di sessione indica il tenant
2. **Header `X-Lumio-Tenant`** – per l'app mobile e i client API
3. **Dominio personalizzato** – `client-photos.com` confrontato con
   `tenants.customDomain`
4. **Sottodominio** – `studio-mueller.your-domain.com` (serve un certificato
   wildcard, vedi [WILDCARD.md](WILDCARD.it.md))

**Consiglio per iniziare:** tutti i tenant accedono tramite
`studio.your-saas-domain.com`. La risoluzione del tenant avviene quindi
tramite l'utente autenticato. Puoi attivare domini personalizzati e
sottodomini più avanti – vedi [MULTI_TENANT.md](MULTI_TENANT.it.md).

---

## Ciclo di vita della prova e dell'abbonamento

- **Registrazione** → vengono creati tenant e utente, la prova ha inizio
  (14 giorni), nessun pagamento
- **La prova scade** → l'utente riceve un banner nell'interfaccia, il
  webhook `trial_will_end` (3 giorni prima) attiva un'email
- **Scelta del piano** → Stripe Checkout, poi il webhook
  `checkout.session.completed` imposta il piano
- **Pagamento fallito** → Stripe imposta l'abbonamento su `past_due` e
  riprova. Nel frattempo lo studio mantiene l'accesso completo per un massimo
  di 30 giorni; cosa succede dopo (annullare, `unpaid` o lasciare `past_due`) si imposta nella dashboard
  di Stripe; scegliere l'annullamento o `unpaid`. Se l'abbonamento resta
  `past_due`, lo studio passa in sola lettura dopo 30 giorni. Il piano si può
  cambiare solo dopo aver pagato la fattura aperta: fino ad allora, la scelta
  di un piano apre la fattura.
- **Abbonamento terminato** (annullato, `unpaid`, `paused` o scaduto) → lo
  studio passa in sola lettura alla fine del periodo. Se il periodo non è mai
  stato pagato, al più tardi 30 giorni dopo che Stripe ha rinunciato. Il
  proprietario può ancora accedere, scegliere un piano ed eliminare lo
  studio.
- **30 giorni in sola lettura** → le gallerie vanno offline e lo studio viene
  sospeso. Il proprietario può ancora accedere, ma solo alla pagina
  dell'abbonamento, per scegliere un piano e pagare o aprire il portale
  Stripe. Per gli studi sospesi, per quelli in sola lettura e per quelli con un
  pagamento mancante (`past_due`, `unpaid`) Lumio usa una propria configurazione del
  portale, senza cambio di piano e con disdetta alla fine del periodo,
  qualunque cosa sia impostata nella Dashboard. Le regole di fidelizzazione
  dell'account Stripe possono comunque fare un'offerta a chi disdice; non usare
  lì uno sconto del 100 % per gli abbonamenti `past_due`, potrebbe riattivare
  lo studio senza un pagamento. Una chiave Stripe con restrizioni deve avere per questo
  accesso in scrittura al portale clienti. Tutto il resto rimane bloccato, anche per admin, membri e token
  API. Dopo una sospensione da parte di un super admin nessuno può accedere.
- **90 giorni di sospensione da parte della fatturazione** → lo studio viene
  eliminato definitivamente. Tutti i proprietari ricevono un'email 30 e 7
  giorni prima, con la data e un link alla pagina di fatturazione. Se un'email
  arriva in ritardo o non raggiunge tutti i proprietari, l'eliminazione viene
  rinviata: non avviene mai meno di 30 giorni dopo la prima e 7 giorni dopo la
  seconda email. La data è indicata nella pagina dello studio nel super admin.
  Gli studi sospesi da un super admin e quelli archiviati non vengono mai
  eliminati in questo modo.
- **Nuovo pagamento** → vengono rimossi la sola lettura, una sospensione da
  parte della fatturazione e l'archivio; le gallerie messe offline dalla
  fatturazione tornano online e le anteprime eliminate vengono rigenerate.
  Una sospensione da parte del super admin e le gallerie archiviate dallo
  studio stesso restano invariate.
- **Eliminazione dello studio da parte del proprietario** → lo studio va
  offline e viene eliminato dopo un periodo di grazia; fino ad allora il
  proprietario può annullare l'eliminazione, anche in sola lettura. Il periodo
  di sola lettura resta fermo mentre l'eliminazione è in sospeso. Lo studio
  viene eliminato solo quando Stripe ha annullato tutti gli abbonamenti che
  Lumio gli ha venduto. Se non riesce, Lumio riprova ogni sei ore e mostra lo
  studio e l'errore nella dashboard del super admin.
- **Rimborso per un'eliminazione anticipata** → se il proprietario richiede
  l'eliminazione entro 14 giorni dal checkout, Lumio annulla l'abbonamento e ne
  rimborsa subito tramite Stripe l'ultimo pagamento, compresi i pacchetti di
  spazio aggiuntivi. Se l'annullamento non è riuscito e Stripe ha addebitato
  ancora dopo la richiesta, vengono rimborsati anche quei pagamenti. Con il
  rimborso termina il periodo pagato: se il proprietario annulla
  l'eliminazione, lo studio è in sola lettura e serve un nuovo piano. I 14
  giorni partono dalla creazione dell'abbonamento, per una prova quindi dalla
  registrazione. Il credito in Stripe derivante dal passaggio a un piano più
  economico viene ritirato con il rimborso; la parte già usata non viene
  rimborsata. Viene restituito solo quanto non è già stato rimborsato, e una
  sola volta per studio; un acquisto successivo non viene rimborsato
  automaticamente. I proprietari ricevono un'email con l'importo. Le
  eliminazioni da parte del super admin e quella per mancato pagamento non
  rimborsano nulla, e nemmeno uno studio che il super admin archivia o sospende
  prima che il rimborso sia iniziato.
- **Stripe non può rimborsare** → gli errori temporanei, per esempio
  un'interruzione o una chiave API scaduta, vengono ritentati ogni sei ore e
  mostrati come un annullamento non riuscito; fino ad allora lo studio non
  viene eliminato, e il rimborso resta dovuto anche se il proprietario annulla
  l'eliminazione. Lo stesso vale se la chiave Stripe manca o appartiene a un
  altro account: reinserire la vecchia chiave, oppure rimborsare a mano e
  impostare nel database `deletionRefundState` dello studio su `settled`. Un
  addebito bancario ancora in corso al momento della richiesta viene rimborsato
  quando è arrivato. Se Stripe rifiuta definitivamente (pagamento contestato o
  troppo vecchio, metodo di pagamento senza rimborsi), l'eliminazione prosegue
  senza rimborso, e uno studio la cui eliminazione è stata annullata mantiene
  il periodo pagato; se nel frattempo il proprietario ha acquistato un nuovo
  piano, decidere a mano. Il log e il registro di audit
  (`tenant.self_deletion_refund_refused`) indicano il pagamento: decidere a
  mano. La stessa voce viene scritta senza pagamento se Stripe non conosce
  l'abbonamento o se non è impostata una chiave Stripe. Anche dopo una
  contestazione vinta Stripe lascia il pagamento contrassegnato come
  `disputed`, quindi non viene rimborsato. **Controllare in Stripe i rimborsi
  non riusciti** (evento `refund.failed`): con un saldo Stripe vuoto, il
  rimborso su carta viene accettato, resta in sospeso e può fallire dopo 45
  giorni. Una chiave API con permessi limitati richiede la lettura di fatture,
  payment intent e charge e la scrittura dei rimborsi. Lumio crea un rimborso,
  non una nota di credito: se serve per la contabilità, emetterla in Stripe.
- **Stripe rifiuta sempre l'annullamento** → aprire il cliente nella dashboard
  di Stripe e annullare lì l'abbonamento, oppure ripristinare la chiave API
  dell'account Stripe a cui appartiene. Il tentativo successivo va a buon fine
  e lo studio viene eliminato.

**Limiti del piano.** Gallerie attive, branding, membri del team e filigrane
vengono controllati ogni volta che si aggiunge qualcosa: una nuova galleria
(studio o plug-in Lightroom), una galleria ripristinata dall'archivio, un membro
del team invitato, una filigrana attivata. Ciò che già supera il limite, per
esempio dopo il passaggio a un piano più piccolo, resta com'è. Gli utenti creati
da un super admin non sono soggetti al limite.

Implementazione concreta in `apps/api/src/services/billing.ts` e
`apps/api/src/routes/billing.ts`.

---

## Configurare l'invio email

Per i promemoria di prova, le notifiche di pagamento fallito, gli inviti
alle gallerie, ecc. ti serve SMTP:

```bash
SMTP_HOST=smtp.your-mail.com
SMTP_PORT=587
SMTP_SECURE=false                    # STARTTLS, true for SMTPS on port 465
SMTP_USER=noreply@your-saas-domain.com
SMTP_PASSWORD=...
SMTP_FROM="Lumio <noreply@your-saas-domain.com>"
SMTP_REPLY_TO="Support <support@your-saas-domain.com>"   # optional, see below
SUPPORT_EMAIL=support@your-saas-domain.com               # optional, see below
FEEDBACK_EMAIL=feedback@your-saas-domain.com             # optional, see below
LEAD_ADMIN_EMAIL=ops@your-saas-domain.com
```

**Reply-To:** Se `SMTP_FROM` è un indirizzo no-reply senza una casella di
posta dietro, le risposte rimbalzano. Imposta `SMTP_REPLY_TO` su un
indirizzo monitorato (casella reale o inoltro). Senza, non viene impostato
alcun header Reply-To.

**Indirizzi di contatto nelle email di sistema:** Lumio adatta il testo
delle sue email a ciò che è effettivamente configurato — non promette mai un
canale di risposta che non esiste:

| Configurazione | Cosa dicono le email |
|---|---|
| `SMTP_REPLY_TO` impostato | "Rispondi pure a questa email oppure scrivi a …" |
| solo `SUPPORT_EMAIL` impostato | "Scrivici a …" |
| nessuno dei due | nessun indirizzo di contatto |

`SUPPORT_EMAIL` ricade sull'indirizzo di `SMTP_REPLY_TO` se non impostato,
`FEEDBACK_EMAIL` ricade su `SUPPORT_EMAIL`. Entrambi si aspettano un
indirizzo nudo senza nome visualizzato.

Se `SMTP_HOST` resta vuoto, tutto gira in modalità no-op – le email di prova
non vengono inviate, il resto funziona normalmente.

Provider consigliati: **Postmark** (transazionale, alta deliverability),
**Mailjet** (server UE, GDPR), **SES** (economico, legato ad AWS).

---

## Errori comuni

→ vedi [TROUBLESHOOTING.md – problemi in modalità SaaS](TROUBLESHOOTING.it.md#problemi-in-modalità-saas)
