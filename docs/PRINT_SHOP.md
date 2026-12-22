**English** · [Deutsch](PRINT_SHOP.de.md) · [Italiano](PRINT_SHOP.it.md)

# Print shop — providers & adapters

As of: 2026-06-04

This document records the real state of the print shop as well as the deliberately deferred points. It replaces the earlier blanket (and misleading) note "12 print providers are NotImplemented".

## Architecture

The print shop cleanly separates Lumio logic from lab-specific integration:

- **Adapter interface** (`apps/api/src/services/print/adapters/base.ts`): every provider implements `validateCredentials`, `fetchCatalog`, `submitOrder`, `getOrderStatus`. Adapters are **stateless** — they get credentials + an order object passed in and have no DB access of their own. The service layer checks access/tenant before an adapter is called.
- **Provider registry** (`apps/api/src/services/print/providers.ts`): the central code definition of all providers (label, market, credential fields, stage, adapter instance). A registry entry does **not** mean the provider is active — that's decided by the super admin.
- **Stages**: `production` (live), `beta` (the API works, not yet released to everyone), `planned` (stub via `NotImplementedAdapter`), `self_print` (special case).
- **Service/order layer**: `shop.ts`, `orders.ts`, `payment.ts`, `stripe-connect.ts`, `credentials.ts`. Routes: `routes/print-shop.ts` (studio) and `routes/print-shop-public.ts` (customer).

## Current provider status

| Provider | Stage | Adapter | Status |
|---|---|---|---|
| Self print (`manual_self_print`) | self_print | `ManualSelfPrintAdapter` | **Fully functional.** Orders are forwarded to the studio with the delivery address. Always available, no super-admin activation needed. |
| Prodigi (`prodigi`) | beta | `ProdigiAdapter` | **Fully implemented** against Print API v4.0 (create order, status/tracking, sandbox toggle). Production-ready, but not yet switched to `production`. |
| Gelato (`gelato`) | beta | `GelatoAdapter` | **Fully implemented** against Order Flow API v4 (create order, status/tracking; no separate sandbox URL). Production-ready, but `beta`. |
| WhiteWall, Saal Digital, CEWE Pro, ProfiLab, myposter, Pixum, Posterlounge, Albelli, Lalalab, MPIX, Bonusprint | planned | `NotImplementedAdapter` | Stub. See "Why the planned labs are blocked". |

Together, Gelato and Prodigi cover the relevant range (prints, posters, canvas, frames, photo books) with dense EU/DE production. For a working print offering these two plus self print are enough.

## Why the `planned` labs are blocked

The German/EU/US consumer labs (WhiteWall, Saal, CEWE, Pixum, myposter, etc.) almost all have **no open self-service ordering API**. A real integration requires:

1. A partner/B2B account at the respective lab (activation, sometimes an NDA).
2. Their actual API docs (usually behind a partner login/NDA).
3. Sandbox credentials for testing.

That's a **business onboarding step, not a pure coding matter**. Building an adapter against guessed endpoints would be worthless code that breaks in production. These providers therefore deliberately stay as stubs until concrete partner access incl. docs is available.

## Activation (SaaS vs. self-hosted)

There are **two levels**:

1. **`print_shop` feature flag** — unlocks the print shop area for a tenant.
2. **Provider activation** — which labs are offered platform-wide.

| | SaaS / multi mode | Self-hosted (single mode) |
|---|---|---|
| Feature flag | Super admin UI, per tenant | `FEATURES_ENABLED=print_shop` in `.env` |
| Providers | Super admin UI (`/super/print-providers`) | `PRINT_PROVIDERS_ENABLED=prodigi,gelato` in `.env` |

Self print (`manual_self_print`) is always available on both paths. A DB
entry set via the super admin UI takes precedence over the env variables —
including for disabling. After changing `.env`: `docker compose up -d api`.
Each studio enters its own lab API credentials under Print shop → Providers.

## Ordered photos

An order is printed from the original of the photo, so a photo in a print order cannot be deleted or rejected. The studio and the duplicates dialog name the affected photos. The Lightroom plug-in says how many photos could not be removed, and on a re-publish which ones were kept. Larger selections are deleted in batches of 500: a batch that contains an ordered photo is not deleted, the batches before it are. Hiding the photo is always possible and does not affect the order. When an ordered photo is re-published from Lightroom, the previous version stays next to the new one. Only photos that are ready and visible in the gallery can be ordered.

## Online payment (Stripe Connect)

Customers can always order by invoice. Online payment is offered as well when
the operator has set up Stripe and the studio has connected its account
(Print shop → Settings). It works with and without `BILLING_ENABLED`. The
money goes directly to the studio's connected account.

1. In the Stripe Dashboard, activate **Connect** for your account.
2. Under Developers → Webhooks, add an endpoint that listens to **events on
   connected accounts** (not "events on your account"):
   - **Endpoint URL:** `https://<your Lumio domain>/api/v1/billing/webhook`
   - **Events:** `payment_intent.succeeded`, `payment_intent.payment_failed`, `account.updated`
3. Set all three values in `.env` and run `docker compose up -d api`
   (a plain `restart` does not read `.env` again):

   ```bash
   STRIPE_SECRET_KEY=sk_...
   STRIPE_PUBLISHABLE_KEY=pk_...
   STRIPE_CONNECT_WEBHOOK_SECRET=whsec_...   # signing secret of this endpoint
   ```

If one of the three is missing, the checkout offers payment by invoice only
and the studio sees a hint in its settings. The endpoint for subscriptions
(`STRIPE_WEBHOOK_SECRET`, see [SAAS_MODE.md](SAAS_MODE.md)) is a second
endpoint with the same URL and its own secret.

**What happens to an order**

- A declined card does not end the order; the customer can try again.
- An online order that stays unpaid for seven days is cancelled, together with
  its open payment at Stripe. The API checks every six hours and also records
  payments whose webhook never arrived.
- Cancelling or manually marking an unpaid online order as paid first cancels
  the open payment. If the customer has paid in the meantime, Lumio refuses.
  If Stripe says that this installation can no longer reach the payment (after
  a switch between test and live keys, or when the studio's account was closed
  or disconnected), or no Stripe key is set, the order can still be closed. The
  order history shows the reason; such a payment has to be checked in the
  Stripe Dashboard.
- An order with an online payment is refunded, not cancelled. It only becomes
  "refunded" when Stripe has confirmed the refund. Money given back another
  way is recorded with "Record refund made outside Lumio".
- Stripe can let a refund fail days after confirming it, for example when the
  customer's bank rejects it. Lumio does not pick that up and the order stays
  "refunded". Stripe informs the owner of the account; pay the money back
  another way.
- If a payment still arrives for an order that is no longer waiting for one,
  the studio gets a mail and can refund it in the order.

**Reconcile with Stripe.** Run this once after updating from a version in
which payments were not recorded, or after a long webhook outage. It checks
all orders with an online payment, including closed ones, and never refunds:

```bash
docker compose exec api npm run print-payments-reconcile
```

## Orders: mails, countries and limits

- **Mail to the buyer.** For an order by invoice it goes out at once. For an
  online order the buyer gets one mail with the order and the payment once it
  is paid, because nobody has checked the address before. Until then the
  confirmation page says that the payment is being confirmed, or that it
  failed. If the studio accepts such an order for payment on delivery, the mail
  goes out then.
- **Trial without a verified card (SaaS mode).** Such a studio cannot send mail
  to people outside the studio, and that includes buyers. Orders and the mails
  to the studio work as usual, but the buyer only sees the confirmation page.
  Installations without billing are not affected.
- **Countries.** A shipping method delivers only to the countries entered in
  it; an empty list means all countries and is the default. The form accepts
  two-letter ISO codes only, so `GB` and not `UK`, and the EU countries one by
  one. Pickup is not affected. The checkout shows when a method does not fit
  the delivery address.
- **Limits.** The checkout accepts 60 attempts per IP address in 10 minutes.
  An order by invoice also sends a mail to an address the visitor typed in, so
  these mails are limited: 100 per gallery and hour, 300 per gallery and day,
  10 per buyer's e-mail address and day. Above that the order is still
  accepted, but the buyer gets the mail only once the order is marked as paid
  or accepted for payment on delivery, and the confirmation page says so. The
  studio gets the mails about such orders bundled, one every ten minutes at
  most, and the API writes a warning to the log
  (`print.checkout_limit.buyer_mail_withheld`). The numbers are in
  `apps/api/src/services/print/checkout-limits.ts`.

## Adding a new provider

1. An entry in the registry (`providers.ts`): `key`, `label`, `market`, `credentialFields`, `categories`, initially `stage: "planned"` with `new NotImplementedAdapter("<key>")`.
2. Implement the adapter under `services/print/adapters/<key>.ts` (template: `prodigi.ts` / `gelato.ts`).
3. In the registry, replace the `NotImplementedAdapter` with the real adapter and set the stage to `beta`.
4. Activation happens per platform via the super admin (`/super/print-providers`); the tenant enters its credentials in the studio.

## Deferred (TODO, deliberately not now)

- **Gelato/Prodigi `beta` → `production`**: after a test with real sandbox/live keys, bump the stage. A pure registry edit.
- **Crop pre-rendering**: a free crop set by the customer (`order.items[].crop`) is currently not passed to the lab (Gelato/Prodigi get the full file, Prodigi uses `sizing: "fillPrintArea"`). Cleaner would be: the worker creates a cropped high-res rendition from the crop and the adapter sends its signed URL. The biggest quality lever.
- **Dynamic catalog import** (`fetchCatalog`): Gelato/Prodigi address products via SKUs/productUids that the photographer currently enters manually as `providerVariantRef`. An automatic import is optional.
- **Further concrete labs**: only once partner API access (account + docs + sandbox key) for a specific lab is available — then build that one adapter specifically.
