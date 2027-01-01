**English** · [Deutsch](SAAS_MODE.de.md) · [Italiano](SAAS_MODE.it.md)

# SaaS mode

> ⚠️ **License note:** Multi-tenant use for **your own organization or agency** is unrestricted. But running Lumio as a **commercial SaaS for paying third parties** — exactly what this guide enables — is *Competing Use* and is **not** permitted out of the box under the FSL-1.1-ALv2. It needs a commercial license (it's the business model behind the maintainer's own lumio-cloud.de). See [LICENSE](../LICENSE).

Lumio can run not only as a single-studio tool but also as a complete SaaS platform: multiple tenants, Stripe billing, trials, self-signup. This guide describes the setup.

**Prerequisite:** the [production setup](SELFHOSTING.md) is successfully completed, Lumio runs behind your own domain with HTTPS.

---

## Concept

In SaaS mode:

- **DEPLOYMENT_MODE=multi** – one Lumio stack, many tenants
- Each tenant is a standalone studio with its own galleries, users, branding
- Trial period on sign-up (14 days full access)
- Stripe handles subscription management and payment
- The super admin manages the whole platform via `/super`

Plans (current definitions in `apps/api/src/services/plans.ts`):

| Plan | Storage | Price/month | Price/year |
|---|---|---|---|
| Trial | 100 GB | €0 (14 days) | – |
| Start | 150 GB | €9 | €90 (2 months free) |
| Solo | 500 GB | €19 | €190 (2 months free) |
| Studio | 1 TB | €39 | €390 |
| Pro | 3 TB | €89 | €890 |

Plus an optional **storage pack** as an add-on for every plan.

---

## Setup

### 1. Enable multi mode

In `.env`:

```bash
DEPLOYMENT_MODE=multi
LUMIO_HOST=studio.your-saas-domain.com       # login domain for all tenants
BILLING_ENABLED=true
```

Then:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build api worker
```

### 2. Prepare the Stripe account

- Create a Stripe account (or use an existing one)
- Use **test mode** until everything works – toggle the API keys at the top of the dashboard between test/live
- Copy the secret key: Developers → API Keys → Secret key (`sk_test_...` for test, `sk_live_...` for production)

### 3. Stripe in `.env`

```bash
STRIPE_SECRET_KEY=sk_test_...
STRIPE_PUBLISHABLE_KEY=pk_test_...
STRIPE_WEBHOOK_SECRET=                # stays empty for now, comes in step 5
BILLING_CURRENCY=EUR
```

Restart the API:

```bash
docker compose restart api
```

### 4. Create the plans in Stripe

Lumio ships a bootstrap script that creates all products and prices in Stripe and writes the IDs into the Lumio DB:

```bash
docker compose exec api npm run stripe-bootstrap
```

Output should be:
```
[stripe-bootstrap] ✓ Product 'Lumio Solo' synced
[stripe-bootstrap] ✓ Price 'plan_solo_monthly' created (price_xxx)
[stripe-bootstrap] ✓ Price 'plan_solo_yearly' created (price_xxx)
... (for Studio, Pro, storage pack)
```

In the Stripe Dashboard → Products you should now see three Lumio products.

The script is **idempotent** – running it multiple times is safe and only updates what has changed.

**VAT:** by default Stripe adds VAT to the prices. Set `STRIPE_TAX_BEHAVIOR=inclusive` in `.env` if the prices should include it. Stripe cannot change this for existing prices, so the script creates new ones. If you already have customers, move their subscriptions in the same run. The amount, the billing date and trials stay the same, and nothing is charged:

```bash
docker compose exec api npm run stripe-bootstrap -- --migrate --dry-run   # only shows what would happen
docker compose exec api npm run stripe-bootstrap -- --migrate
```

Stripe only calculates VAT once the head office and a tax registration are entered under *Tax* in the Stripe dashboard.

### 5. Set up the webhook

Stripe must inform Lumio when a payment goes through or a subscription is cancelled.

In the Stripe Dashboard → Developers → Webhooks → Add endpoint:

- **Endpoint URL:** `https://studio.your-saas-domain.com/api/v1/billing/webhook`
- **Events:**
  - `customer.subscription.created`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `customer.subscription.trial_will_end`
  - `invoice.paid`
  - `invoice.payment_failed`
  - `checkout.session.completed`

After creating it, copy the "Signing secret" (`whsec_...`) → into `.env`:

```bash
STRIPE_WEBHOOK_SECRET=whsec_...
```

Restart the API:

```bash
docker compose up -d api
```

Test: in the webhook detail in Stripe click "Send test webhook" → the event should appear in the API logs.

This endpoint listens to events on your own account. Online payment in the
print shop needs a second endpoint for connected accounts with its own secret,
see [PRINT_SHOP.md](PRINT_SHOP.md#online-payment-stripe-connect).

### 6. Create a super admin

```bash
docker compose exec api npm run create-super-admin -- \
  --email=ops@your-saas-domain.com \
  --password=atleast12chars \
  --name="Ops"
```

Password: at least 12 characters. Run the same command with an existing e-mail address to change that password; this signs the super admin out everywhere, and so does `--disable-2fa` below.

**Two-factor login (recommended).** Log in at `/super/login`, open *My account* and turn on two-factor login (TOTP, with backup codes). To make it mandatory for every super admin, set `SUPER_ADMIN_REQUIRE_2FA=true` in `.env` and restart the API. A super admin without a second factor then only reaches the setup page until it's done. After five wrong codes, each further attempt has to wait, from 30 seconds up to 15 minutes. If an authenticator and its backup codes are lost:

```bash
docker compose exec api npm run create-super-admin -- \
  --email=ops@your-saas-domain.com --disable-2fa
```

### 7. Test sign-up

On the marketing site (if deployed) go through the sign-up flow. Or directly:

→ `https://studio.your-saas-domain.com/signup`

The trial should start immediately, no Stripe payment needed at trial start.

Super admin area:

→ `https://studio.your-saas-domain.com/super`

Here you see all tenants, subscriptions, MRR.

---

## Going live

Once the test-mode setup runs stably:

1. In Stripe toggle "View test data" at the top left (back to live)
2. Copy the live secret and publishable key
3. In `.env` change `sk_test_...` → `sk_live_...` and `pk_test_...` → `pk_live_...`
4. **Create the webhook again** in live mode (live + test have separate webhooks)
5. Update `STRIPE_WEBHOOK_SECRET` with the new signing secret
6. **Run `stripe-bootstrap` again** – creates the products in live Stripe (test products stay in test mode)
7. Restart the API

---

## Tenant routing

In multi mode an important question arises: how does Lumio know which request belongs to which tenant?

Resolution happens in the API in this order:

1. **Logged-in user** – the session cookie points to the tenant
2. **`X-Lumio-Tenant` header** – for the mobile app and API clients
3. **Custom domain** – `client-photos.com` matched against `tenants.customDomain`
4. **Subdomain** – `studio-mueller.your-domain.com` (needs a wildcard cert, see [WILDCARD.md](WILDCARD.md))

**Recommendation for the start:** all tenants log in via `studio.your-saas-domain.com`. Tenant resolution then runs via the logged-in user. You can enable custom domains and subdomains later – see [MULTI_TENANT.md](MULTI_TENANT.md).

---

## Trial and subscription lifecycle

- **Sign-up** → tenant + user is created, the trial starts (14 days), no payment
- **Trial expires** → the user gets a UI banner, the `trial_will_end` webhook (3 days prior) triggers an email
- **Plan choice** → Stripe Checkout, afterwards the `checkout.session.completed` webhook sets the plan
- **Payment failed** → Stripe sets the subscription to `past_due` and retries. The studio keeps full access for up to 30 days while Stripe retries; what happens afterwards (cancel, `unpaid` or stay `past_due`) is set in the Stripe dashboard; choose cancel or `unpaid`. If the subscription stays `past_due`, the studio becomes read-only after 30 days. The plan can only be changed once the open invoice is paid: until then, choosing a plan opens the invoice.
- **Subscription over** (cancelled, `unpaid`, `paused` or expired) → the studio becomes read-only at the end of its period. If the period was never paid, that is 30 days after Stripe gave up at the latest. The owner can still sign in, choose a plan and delete the studio.
- **30 days read-only** → the galleries go offline and the studio is suspended. Its owner can still sign in, but only to the billing page, to choose a plan and pay or to open the Stripe portal. For suspended and read-only studios and those with a missing payment (`past_due`, `unpaid`) Lumio uses a portal configuration of its own, without plan changes and with cancellation at the end of the period, whatever is set in the Dashboard. Retention rules of the Stripe account can still make an offer when somebody cancels; do not use a 100 % discount there for `past_due` subscriptions, it could release the studio without a payment. A restricted Stripe key needs write access to the customer portal for that. Everything else stays locked, also for admins, members and API tokens. After a suspension by a super admin nobody can sign in.
- **90 days suspended by billing** → the studio is deleted for good. All owners get a mail 30 and 7 days before, with the date and a link to the billing page. If a mail is late or does not reach every owner, the deletion moves back: it is never less than 30 days after the first and 7 days after the second mail. The date is on the studio's page in the super admin. Studios suspended by a super admin and archived studios are never deleted this way.
- **Payment again** → read-only, a suspension by billing and the archive are lifted, the galleries billing took offline come back, and deleted previews are rebuilt. A suspension by a super admin and galleries the studio archived itself stay as they are.
- **Studio deletion by the owner** → the studio goes offline and is deleted after a grace period; until then the owner can cancel the deletion, also while read-only. The read-only period stands still while the deletion is pending. It is only deleted once Stripe has cancelled all subscriptions Lumio sold to it. If that fails, Lumio tries again every six hours and shows the studio and the error on the super admin dashboard.
- **Refund for an early deletion** → if the owner requests the deletion within 14 days after the checkout, Lumio cancels the subscription and refunds its last payment through Stripe right away, storage add-ons included. If the cancellation failed and Stripe charged again after the request, those payments are refunded too. The paid period ends with the refund: an owner who takes the studio back gets it read-only and needs a new plan. The 14 days start when the subscription is created, for a trial at the sign-up. Credit in Stripe from a change to a cheaper plan is taken back with the refund; what was already spent of it is not refunded. Only what has not been refunded yet is paid back, and only once per studio; a later purchase is not refunded automatically. The owners get a mail with the amount. Deletions by a super admin and the purge for non-payment refund nothing; neither does a studio that a super admin archives or suspends before the refund has started.
- **Stripe cannot make the refund** → temporary errors, for example an outage or an expired API key, are retried every six hours and shown like a failed cancellation; until then the studio is not deleted, and the refund stays owed if the owner takes the studio back. The same holds if the Stripe key is missing or belongs to another account: put the old key back, or refund by hand and set `deletionRefundState` of the studio to `settled` in the database. A bank debit that is still processing at the request is refunded once it has arrived. If Stripe refuses for good (disputed or too old payment, payment method without refunds), the deletion goes on without a refund, and a studio that was taken back keeps its paid period; if the owner has bought a new plan by then, decide by hand. The log and the audit log (`tenant.self_deletion_refund_refused`) name the payment: decide by hand. The same entry is written without a payment if Stripe does not know the subscription or no Stripe key is set. Stripe keeps `disputed` on a payment after a won dispute, so such a payment is not refunded either. **Watch for failed refunds in Stripe** (event `refund.failed`): with an empty Stripe balance, a card refund is accepted, stays pending and can fail after 45 days. An API key with restricted permissions needs read access to invoices, payment intents and charges, and write access to refunds. Lumio creates a refund, not a credit note: issue one in Stripe if your accounting needs it.
- **Stripe keeps refusing the cancellation** → open the customer in the Stripe dashboard and cancel the subscription there, or restore the API key of the Stripe account it belongs to. The next attempt then succeeds and the studio is deleted.

**Plan limits.** Active galleries, brandings, team members and watermarks are checked whenever something is added: a new gallery (studio or Lightroom plug-in), a gallery brought back from the archive, an invited team member, a watermark that is switched on. Whatever exists above the limit, for example after a change to a smaller plan, stays as it is. Users that a super admin creates are not limited.

Concrete implementation in `apps/api/src/services/billing.ts` and `apps/api/src/routes/billing.ts`.

---

## Setting up email sending

For trial reminders, payment-failed notifications, gallery invitations, etc. you need SMTP:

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

**Reply-To:** If `SMTP_FROM` is a no-reply address without a mailbox behind it, replies bounce. Set `SMTP_REPLY_TO` to a monitored address (real mailbox or forwarding). Without it, no Reply-To header is set.

**Contact addresses in system emails:** Lumio adapts the wording of its emails to what is actually configured — it never promises a reply channel that does not exist:

| Configuration | What the emails say |
|---|---|
| `SMTP_REPLY_TO` set | "Just reply to this email or write to …" |
| only `SUPPORT_EMAIL` set | "Write to us at …" |
| neither | no contact address at all |

`SUPPORT_EMAIL` falls back to the address from `SMTP_REPLY_TO`, `FEEDBACK_EMAIL` falls back to `SUPPORT_EMAIL`. Both expect a bare address without a display name.

If `SMTP_HOST` stays empty, everything runs in no-op mode – trial emails aren't sent, the rest works normally.

Recommended providers: **Postmark** (transactional, high deliverability), **Mailjet** (EU servers, GDPR), **SES** (cheap, AWS-bound).

---

## Common errors

→ see [TROUBLESHOOTING.md – SaaS mode problems](TROUBLESHOOTING.md#saas-mode-problems)
