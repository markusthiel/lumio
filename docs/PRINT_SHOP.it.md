[English](PRINT_SHOP.md) · [Deutsch](PRINT_SHOP.de.md) · **Italiano**

# Print shop — provider e adapter

Aggiornato al: 2026-06-04

Questo documento registra lo stato reale del print shop nonché i punti deliberatamente rimandati. Sostituisce la precedente nota generica (e fuorviante) "12 print provider sono NotImplemented".

## Architettura

Il print shop separa in modo netto la logica di Lumio dall'integrazione specifica del laboratorio:

- **Interfaccia adapter** (`apps/api/src/services/print/adapters/base.ts`): ogni provider implementa `validateCredentials`, `fetchCatalog`, `submitOrder`, `getOrderStatus`. Gli adapter sono **stateless** — ricevono credenziali + un oggetto ordine passati come parametro e non hanno accesso proprio al DB. Il livello di servizio verifica accesso/tenant prima che un adapter venga chiamato.
- **Registry dei provider** (`apps/api/src/services/print/providers.ts`): la definizione centrale nel codice di tutti i provider (etichetta, mercato, campi credenziali, stage, istanza adapter). Una voce nel registry **non** significa che il provider sia attivo — lo decide il super admin.
- **Stage**: `production` (live), `beta` (l'API funziona, non ancora rilasciata a tutti), `planned` (stub via `NotImplementedAdapter`), `self_print` (caso speciale).
- **Livello service/order**: `shop.ts`, `orders.ts`, `payment.ts`, `stripe-connect.ts`, `credentials.ts`. Route: `routes/print-shop.ts` (studio) e `routes/print-shop-public.ts` (cliente).

## Stato attuale dei provider

| Provider | Stage | Adapter | Stato |
|---|---|---|---|
| Self print (`manual_self_print`) | self_print | `ManualSelfPrintAdapter` | **Pienamente funzionale.** Gli ordini vengono inoltrati allo studio con l'indirizzo di consegna. Sempre disponibile, nessuna attivazione da super admin necessaria. |
| Prodigi (`prodigi`) | beta | `ProdigiAdapter` | **Completamente implementato** contro Print API v4.0 (creazione ordine, stato/tracking, toggle sandbox). Pronto per la produzione, ma non ancora passato a `production`. |
| Gelato (`gelato`) | beta | `GelatoAdapter` | **Completamente implementato** contro Order Flow API v4 (creazione ordine, stato/tracking; nessuna URL sandbox separata). Pronto per la produzione, ma `beta`. |
| WhiteWall, Saal Digital, CEWE Pro, ProfiLab, myposter, Pixum, Posterlounge, Albelli, Lalalab, MPIX, Bonusprint | planned | `NotImplementedAdapter` | Stub. Vedi "Perché i lab planned sono bloccati". |

Insieme, Gelato e Prodigi coprono la gamma rilevante (stampe, poster, tele, cornici, fotolibri) con una produzione densa in ambito EU/DE. Per un'offerta di stampa funzionante questi due più self print sono sufficienti.

## Perché i lab `planned` sono bloccati

I laboratori consumer tedeschi/UE/USA (WhiteWall, Saal, CEWE, Pixum, myposter, ecc.) quasi tutti **non hanno un'API di ordinazione self-service aperta**. Un'integrazione reale richiede:

1. Un account partner/B2B presso il rispettivo laboratorio (attivazione, talvolta un NDA).
2. La loro documentazione API effettiva (di solito dietro un login partner/NDA).
3. Credenziali sandbox per i test.

Questo è un **passaggio di onboarding di business, non una pura questione di coding**. Costruire un adapter contro endpoint indovinati sarebbe codice privo di valore che si rompe in produzione. Questi provider quindi restano deliberatamente come stub finché non è disponibile un accesso partner concreto, documentazione inclusa.

## Attivazione (SaaS vs. self-hosted)

Ci sono **due livelli**:

1. **Feature flag `print_shop`** — sblocca l'area print shop per un tenant.
2. **Attivazione del provider** — quali laboratori vengono offerti a livello di piattaforma.

| | SaaS / multi mode | Self-hosted (single mode) |
|---|---|---|
| Feature flag | UI super admin, per tenant | `FEATURES_ENABLED=print_shop` in `.env` |
| Provider | UI super admin (`/super/print-providers`) | `PRINT_PROVIDERS_ENABLED=prodigi,gelato` in `.env` |

Self print (`manual_self_print`) è sempre disponibile su entrambi i percorsi. Una
voce DB impostata tramite l'UI del super admin ha la precedenza sulle variabili
env — anche per la disattivazione. Dopo aver modificato `.env`: `docker compose up -d api`.
Ogni studio inserisce le proprie credenziali API del laboratorio sotto Print shop → Providers.

## Foto ordinate

Un ordine viene stampato dall'originale della foto, quindi una foto contenuta in un ordine di stampa non può essere eliminata né rifiutata. Lo studio e la finestra dei duplicati indicano le foto interessate. Il plugin di Lightroom indica quante foto non è stato possibile rimuovere e, in caso di ripubblicazione, quali sono state conservate. Le selezioni grandi vengono eliminate a blocchi di 500: un blocco che contiene una foto ordinata non viene eliminato, quelli precedenti sì. Nascondere la foto è sempre possibile e non modifica l'ordine. Se una foto ordinata viene ripubblicata da Lightroom, la versione precedente resta accanto a quella nuova. Si possono ordinare solo le foto elaborate e visibili nella galleria.

## Pagamento online (Stripe Connect)

I clienti possono sempre ordinare con fattura. Il pagamento online viene
proposto in aggiunta quando il gestore ha configurato Stripe e lo studio ha
collegato il proprio account (Print shop → Impostazioni). Funziona con e senza
`BILLING_ENABLED`. Il denaro va direttamente all'account collegato dello
studio.

1. Nella Stripe Dashboard attiva **Connect** per il tuo account.
2. In Developers → Webhooks aggiungi un endpoint che ascolta gli **eventi degli
   account collegati** (non gli "eventi del tuo account"):
   - **Endpoint URL:** `https://<il tuo dominio Lumio>/api/v1/billing/webhook`
   - **Eventi:** `payment_intent.succeeded`, `payment_intent.payment_failed`, `account.updated`
3. Imposta tutti e tre i valori in `.env` ed esegui `docker compose up -d api`
   (un semplice `restart` non rilegge `.env`):

   ```bash
   STRIPE_SECRET_KEY=sk_...
   STRIPE_PUBLISHABLE_KEY=pk_...
   STRIPE_CONNECT_WEBHOOK_SECRET=whsec_...   # signing secret di questo endpoint
   ```

Se manca uno dei tre valori, il checkout propone solo il pagamento con fattura
e lo studio vede un avviso nelle impostazioni. L'endpoint per gli abbonamenti
(`STRIPE_WEBHOOK_SECRET`, vedi [SAAS_MODE.it.md](SAAS_MODE.it.md)) è un secondo
endpoint con lo stesso URL e un proprio secret.

**Cosa succede a un ordine**

- Una carta rifiutata non chiude l'ordine; il cliente può riprovare.
- Un ordine online non pagato per sette giorni viene annullato insieme al
  pagamento aperto su Stripe. L'API controlla ogni sei ore e registra anche i
  pagamenti il cui webhook non è mai arrivato.
- Se annulli un ordine online non pagato o lo segni a mano come pagato, Lumio
  annulla prima il pagamento aperto. Se nel frattempo il cliente ha pagato,
  Lumio rifiuta.
  Se Stripe comunica che questa installazione non può più raggiungere il
  pagamento (dopo un cambio tra chiavi test e live, o quando l'account dello
  studio è stato chiuso o scollegato), oppure se non è impostata alcuna chiave
  Stripe, l'ordine si può comunque chiudere. La cronologia indica il motivo;
  un pagamento del genere va controllato nella Stripe Dashboard.
- Un ordine con pagamento online viene rimborsato, non annullato. Risulta
  rimborsato solo quando Stripe ha confermato. Il denaro restituito in altro
  modo si registra con "Registra rimborso fatto fuori da Lumio".
- Stripe può far fallire un rimborso anche giorni dopo averlo confermato, per
  esempio se la banca del cliente lo rifiuta. Lumio non lo rileva e l'ordine
  resta "rimborsato". Stripe informa il titolare dell'account; restituisci il
  denaro in altro modo.
- Se arriva comunque un pagamento per un ordine che non lo attende più, lo
  studio riceve un'email e può rimborsarlo nell'ordine.

**Riconciliazione con Stripe.** Da eseguire una volta dopo l'aggiornamento da
una versione in cui i pagamenti non venivano registrati, o dopo una lunga
interruzione dei webhook. Controlla tutti gli ordini con pagamento online,
anche quelli chiusi, e non rimborsa mai nulla:

```bash
docker compose exec api npm run print-payments-reconcile
```

## Ordini: email, paesi e limiti

- **Email all'acquirente.** Per un ordine con fattura parte subito. Per un
  ordine online l'acquirente riceve un'unica email con ordine e pagamento non
  appena ha pagato, perché prima nessuno ha verificato l'indirizzo. Fino ad
  allora la pagina di conferma dice che il pagamento è in fase di conferma,
  oppure che non è andato a buon fine. Se lo studio accetta un ordine del genere
  con pagamento alla consegna, l'email parte in quel momento.
- **Prova senza carta verificata (modalità SaaS).** Uno studio del genere non
  può inviare email a persone esterne, quindi nemmeno agli acquirenti. Gli
  ordini e le email allo studio funzionano come sempre, ma l'acquirente vede
  solo la pagina di conferma. Le installazioni senza fatturazione non sono
  interessate.
- **Paesi.** Un metodo di spedizione consegna solo nei paesi indicati; un
  elenco vuoto significa tutti i paesi ed è l'impostazione predefinita. Il
  modulo accetta solo codici ISO di due lettere, quindi `GB` e non `UK`, e i
  paesi UE uno per uno. Il ritiro non è interessato. Il checkout segnala
  quando un metodo non è adatto all'indirizzo di consegna.
- **Limiti.** Il checkout accetta 60 tentativi per indirizzo IP in 10 minuti.
  Un ordine con fattura invia inoltre un'email a un indirizzo digitato dal
  visitatore, perciò queste email sono limitate: 100 per galleria all'ora, 300
  per galleria al giorno, 10 per indirizzo email dell'acquirente al giorno.
  Oltre questi limiti l'ordine viene comunque accettato, ma l'acquirente riceve
  l'email solo quando l'ordine viene segnato come pagato o accettato con
  pagamento alla consegna; la pagina di conferma lo dice. Lo studio riceve le
  email su questi ordini raggruppate, al massimo una ogni dieci minuti, e l'API
  scrive un avviso nel log (`print.checkout_limit.buyer_mail_withheld`). I
  valori si trovano in `apps/api/src/services/print/checkout-limits.ts`.

## Aggiungere un nuovo provider

1. Una voce nel registry (`providers.ts`): `key`, `label`, `market`, `credentialFields`, `categories`, inizialmente `stage: "planned"` con `new NotImplementedAdapter("<key>")`.
2. Implementa l'adapter sotto `services/print/adapters/<key>.ts` (modello: `prodigi.ts` / `gelato.ts`).
3. Nel registry, sostituisci il `NotImplementedAdapter` con l'adapter reale e imposta lo stage su `beta`.
4. L'attivazione avviene per piattaforma tramite il super admin (`/super/print-providers`); il tenant inserisce le proprie credenziali nello studio.

## Rimandato (TODO, deliberatamente non ora)

- **Gelato/Prodigi `beta` → `production`**: dopo un test con chiavi sandbox/live reali, aumentare lo stage. Una pura modifica al registry.
- **Pre-rendering del crop**: un crop libero impostato dal cliente (`order.items[].crop`) attualmente non viene passato al laboratorio (Gelato/Prodigi ricevono il file completo, Prodigi usa `sizing: "fillPrintArea"`). Più pulito sarebbe: il worker crea una rendition high-res ritagliata a partire dal crop e l'adapter invia la sua URL firmata. La leva di qualità più grande.
- **Import dinamico del catalogo** (`fetchCatalog`): Gelato/Prodigi indirizzano i prodotti tramite SKU/productUid che il fotografo attualmente inserisce manualmente come `providerVariantRef`. Un import automatico è opzionale.
- **Ulteriori laboratori concreti**: solo una volta disponibile l'accesso API partner (account + documentazione + chiave sandbox) per un laboratorio specifico — allora si costruisce in modo mirato quel singolo adapter.
