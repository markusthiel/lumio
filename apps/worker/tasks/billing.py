"""
Lumio Worker — Stripe Webhook Processor

Verarbeitet Stripe-Webhook-Events asynchron. Der API-Endpoint
POST /billing/webhook:
  1. validiert die Stripe-Signatur (sync)
  2. legt einen stripe_webhook_events-Row an
  3. enqueued einen Job in lumio:jobs:stripe_webhook
  4. antwortet sofort 200 OK

Dieser Worker holt die Jobs aus dem Stream, lookups den Row in der DB,
und verarbeitet je nach Event-Type:

  - customer.subscription.created/updated/deleted
      -> billing_subscriptions upsert; an active subscription also lifts
         what billing had restricted (_reactivate)
  - invoice.paid
      -> lifts the restrictions
  - invoice.payment_failed
      -> Subscription auf 'past_due'
  - checkout.session.completed
      -> Initial-Sign-up: Tenant <-> Customer mapping persisten

Print shop events come from the studios' connected accounts and carry the
account id in event["account"]; subscription events come from the platform
itself and carry none. The two groups are kept strictly apart:

  - payment_intent.succeeded / payment_intent.payment_failed
      -> print_orders + print_order_events
  - account.updated
      -> tenant_stripe_connect

On an error the handler's changes are rolled back and the event is stored as
'failed' with its errorMessage. retry_stripe_events sends failed and stuck
events again, a limited number of times.
"""
from __future__ import annotations

import json
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

import psycopg
import structlog

from app import app
from db import get_conn

log = structlog.get_logger(__name__)

# Retries of a failed or stuck event, 5, 20, 45, 80 and 125 minutes after the
# one before. Stripe itself also gives up after three days.
MAX_EVENT_RETRIES = 5
MAX_EVENT_AGE_DAYS = 3


# =============================================================================
# Helpers
# =============================================================================
def _find_plan_by_stripe_price(
    conn: psycopg.Connection, price_id: str
) -> dict[str, Any] | None:
    row = conn.execute(
        'SELECT id, slug, "stripePriceIdMonthly", "stripePriceIdYearly" '
        'FROM billing_plans '
        'WHERE "stripePriceIdMonthly" = %s OR "stripePriceIdYearly" = %s '
        'LIMIT 1',
        (price_id, price_id),
    ).fetchone()
    return dict(row) if row else None


def _find_tenant_by_customer(
    conn: psycopg.Connection, customer_id: str
) -> str | None:
    row = conn.execute(
        'SELECT id FROM tenants WHERE "stripeCustomerId" = %s LIMIT 1',
        (customer_id,),
    ).fetchone()
    return str(row["id"]) if row else None


# Which task rebuilds the previews of a file, by files.kind: the same tasks
# consumer.py starts for the jobs of enqueueRegeneration in the API's
# services/billing-archive.ts. Files the studio has hidden are rebuilt as well
# and stay hidden (db.mark_file_ready).
_RENDITION_TASKS = {
    "video": "tasks.process_video.transcode",
    "raw": "tasks.process_raw.generate_raw_preview",
    "pdf": "tasks.process_pdf.generate_pdf_renditions",
}


def _reactivate(conn: psycopg.Connection, tenant_id: str) -> None:
    """The studio pays again: undoes everything billing did to it while it
    did not, and nothing else. A suspension by a super admin, a pending
    deletion and galleries the studio archived itself stay as they are.
    Same rules as liftBillingRestrictions in the API's
    services/billing-archive.ts. No-op for a studio without restrictions.

    The preview jobs are sent before the commit: if that fails, the archive
    flag stays and the whole step is repeated."""
    row = conn.execute(
        'SELECT "archivedSince" FROM billing_subscriptions '
        'WHERE "tenantId" = %s FOR UPDATE',
        (tenant_id,),
    ).fetchone()
    if not row:
        return
    conn.execute(
        'UPDATE billing_subscriptions '
        'SET "readOnlySince" = NULL, "archivedSince" = NULL, '
        '    "purgeScheduledFor" = NULL, "archiveNoticeMailedAt" = NULL, '
        '    "purgeReminderMailedAt" = NULL, "reclaimGraceAt" = NULL, '
        '    "updatedAt" = NOW() '
        'WHERE "tenantId" = %s '
        '  AND ("readOnlySince" IS NOT NULL OR "archivedSince" IS NOT NULL)',
        (tenant_id,),
    )
    unsuspended = conn.execute(
        "UPDATE tenants SET status = 'active', "
        '"billingSuspendedAt" = NULL, "updatedAt" = NOW() '
        "WHERE id = %s AND status = 'suspended' "
        'AND "billingSuspendedAt" IS NOT NULL RETURNING id',
        (tenant_id,),
    ).fetchall()
    conn.execute(
        'UPDATE tenants SET "stripeCancelFailedAt" = NULL, "stripeCancelError" = NULL '
        "WHERE id = %s AND status = 'active' AND \"stripeCancelFailedAt\" IS NOT NULL",
        (tenant_id,),
    )
    galleries = conn.execute(
        "UPDATE galleries SET status = 'live', "
        '"billingArchivedAt" = NULL, "updatedAt" = NOW() '
        "WHERE \"tenantId\" = %s AND status = 'archived' "
        'AND "billingArchivedAt" IS NOT NULL RETURNING id',
        (tenant_id,),
    ).fetchall()
    files = []
    if row["archivedSince"]:
        files = conn.execute(
            "SELECT f.id, f.kind FROM files f "
            'JOIN galleries g ON g.id = f."galleryId" '
            "WHERE g.\"tenantId\" = %s AND f.status IN ('ready', 'failed', 'hidden')",
            (tenant_id,),
        ).fetchall()
        for file in files:
            app.send_task(
                _RENDITION_TASKS.get(
                    file["kind"], "tasks.process_file.generate_renditions"
                ),
                args=[str(file["id"])],
            )
    if not (unsuspended or galleries or row["archivedSince"]):
        return
    details = {
        "unsuspended": bool(unsuspended),
        "galleriesRestored": len(galleries),
        "filesQueued": len(files),
    }
    conn.execute(
        'INSERT INTO events ("tenantId", "actorType", "actorId", action, '
        '"targetType", "targetId", payload) '
        "VALUES (%s, 'system', 'billing', 'tenant.reactivated_by_billing', "
        "'tenant', %s, %s::jsonb)",
        (tenant_id, tenant_id, json.dumps(details)),
    )
    log.info("billing.tenant_reactivated", tenant_id=tenant_id, **details)


def _sync_subscription(
    conn: psycopg.Connection,
    tenant_id: str,
    sub: dict[str, Any],
) -> None:
    """Aus einem Stripe-Subscription-Object den billing_subscriptions-Row
    upserten. Items werden via price.lookup_key in Plan-Item vs Storage-
    Pack-Item aufgedröselt."""
    items = sub.get("items", {}).get("data", [])
    plan_item = None
    storage_item = None
    for item in items:
        lookup_key = (item.get("price") or {}).get("lookup_key") or ""
        if lookup_key.startswith("plan_"):
            plan_item = item
        elif lookup_key.startswith("storage_pack_"):
            storage_item = item

    if not plan_item:
        keys = [(i.get("price") or {}).get("lookup_key") or "?" for i in items]
        raise RuntimeError(
            f"Subscription {sub['id']} hat kein Plan-Item — lookup_keys: {keys}"
        )

    price_id = plan_item["price"]["id"]
    plan = _find_plan_by_stripe_price(conn, price_id)
    if not plan:
        raise RuntimeError(
            f"Plan für Stripe-Price {price_id} nicht in DB — "
            f"Bootstrap-Script gelaufen?"
        )

    storage_addon_gib = 0
    if storage_item:
        storage_addon_gib = (storage_item.get("quantity") or 0) * 50

    billing_interval = (
        "yearly" if price_id == plan["stripePriceIdYearly"] else "monthly"
    )

    # current_period_start / _end: in Stripe API 2025-08-27+ liegen
    # sie auf den SUBSCRIPTION ITEMS, nicht mehr auf der Subscription
    # selbst. Wir lesen primär vom Plan-Item, mit Fallback auf das
    # Subscription-Object (für ältere API-Versionen oder Edge-Cases).
    # Wenn beides fehlt: NULL — die Subscription ist dann wahrscheinlich
    # gerade erst created und Stripe schickt das Update später nach.
    def _period_ts(key: str) -> int | None:
        v = plan_item.get(key)
        if v:
            return v
        v = sub.get(key)
        if v:
            return v
        # Manchmal liegt's im trial-Window: current_period_end ist dann
        # leer, aber trial_end gibt Auskunft.
        if key == "current_period_end":
            return sub.get("trial_end")
        if key == "current_period_start":
            return sub.get("start_date") or sub.get("created")
        return None

    period_start_ts = _period_ts("current_period_start")
    period_end_ts = _period_ts("current_period_end")
    if not period_start_ts or not period_end_ts:
        raise RuntimeError(
            f"Subscription {sub['id']} hat keine current_period_*-Werte — "
            f"verfügbare Sub-Keys: {sorted(sub.keys())[:20]}, "
            f"Item-Keys: {sorted(plan_item.keys())[:20]}"
        )
    period_start = datetime.fromtimestamp(period_start_ts, tz=UTC)
    period_end = datetime.fromtimestamp(period_end_ts, tz=UTC)
    trial_end = (
        datetime.fromtimestamp(sub["trial_end"], tz=UTC)
        if sub.get("trial_end")
        else None
    )

    storage_item_id = storage_item["id"] if storage_item else None
    cancel_at_period_end = bool(sub.get("cancel_at_period_end"))
    status = sub["status"]

    conn.execute(
        '''
        INSERT INTO billing_subscriptions (
          "tenantId", "planId", status, "billingInterval",
          "stripeSubscriptionId", "stripePlanItemId",
          "stripeStorageAddonItemId", "storageAddonGib",
          "currentPeriodStart", "currentPeriodEnd",
          "cancelAtPeriodEnd", "trialEndsAt", "readOnlySince",
          "createdAt", "updatedAt"
        ) VALUES (
          %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NULL, NOW(), NOW()
        )
        ON CONFLICT ("tenantId") DO UPDATE SET
          "planId" = EXCLUDED."planId",
          status = EXCLUDED.status,
          "billingInterval" = EXCLUDED."billingInterval",
          "stripeSubscriptionId" = EXCLUDED."stripeSubscriptionId",
          "stripePlanItemId" = EXCLUDED."stripePlanItemId",
          "stripeStorageAddonItemId" = EXCLUDED."stripeStorageAddonItemId",
          "storageAddonGib" = EXCLUDED."storageAddonGib",
          "currentPeriodStart" = EXCLUDED."currentPeriodStart",
          "currentPeriodEnd" = EXCLUDED."currentPeriodEnd",
          "cancelAtPeriodEnd" = EXCLUDED."cancelAtPeriodEnd",
          "trialEndsAt" = EXCLUDED."trialEndsAt",
          "updatedAt" = NOW()
        ''',
        (
            tenant_id, plan["id"], status, billing_interval,
            sub["id"], plan_item["id"], storage_item_id,
            storage_addon_gib, period_start, period_end,
            cancel_at_period_end, trial_end,
        ),
    )
    if status in ("active", "trialing"):
        _reactivate(conn, tenant_id)

    log.info(
        "stripe.subscription_synced",
        tenant_id=tenant_id,
        subscription_id=sub["id"],
        status=status,
        plan_slug=plan["slug"],
        billing_interval=billing_interval,
        storage_addon_gib=storage_addon_gib,
    )


# =============================================================================
# Event-Handler
# =============================================================================
def _handle_subscription_event(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    sub = event["data"]["object"]
    customer_id = sub["customer"]
    tenant_id = _find_tenant_by_customer(conn, customer_id)
    if not tenant_id:
        log.warning(
            "stripe.subscription.no_tenant_for_customer",
            customer_id=customer_id,
            subscription_id=sub["id"],
        )
        return None

    if event["type"] == "customer.subscription.deleted":
        conn.execute(
            'UPDATE billing_subscriptions '
            'SET status = %s, "updatedAt" = NOW() '
            'WHERE "tenantId" = %s',
            ("canceled", tenant_id),
        )
        log.info(
            "stripe.subscription_deleted",
            tenant_id=tenant_id,
            subscription_id=sub["id"],
        )
    else:
        _sync_subscription(conn, tenant_id, sub)

    return tenant_id


def _handle_invoice_paid(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    invoice = event["data"]["object"]
    customer_id = invoice.get("customer")
    if not customer_id:
        return None
    tenant_id = _find_tenant_by_customer(conn, customer_id)
    if not tenant_id:
        return None

    paid = conn.execute(
        'SELECT 1 AS found FROM billing_subscriptions '
        'WHERE "tenantId" = %s AND status IN (%s, %s) FOR UPDATE',
        (tenant_id, "past_due", "unpaid"),
    ).fetchone()
    if paid:
        _reactivate(conn, tenant_id)
    log.info(
        "stripe.invoice_paid",
        tenant_id=tenant_id,
        invoice_id=invoice["id"],
        amount_paid=invoice.get("amount_paid"),
    )
    return tenant_id


def _handle_invoice_payment_failed(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    invoice = event["data"]["object"]
    customer_id = invoice.get("customer")
    if not customer_id:
        return None
    tenant_id = _find_tenant_by_customer(conn, customer_id)
    if not tenant_id:
        return None

    conn.execute(
        'UPDATE billing_subscriptions '
        'SET status = %s, "updatedAt" = NOW() '
        'WHERE "tenantId" = %s',
        ("past_due", tenant_id),
    )
    log.warning(
        "stripe.invoice_payment_failed",
        tenant_id=tenant_id,
        invoice_id=invoice["id"],
        amount_due=invoice.get("amount_due"),
    )
    # TODO E-Mail an Owner via mail-service (Sprint 2 Phase 2)
    return tenant_id


def _handle_checkout_completed(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    session = event["data"]["object"]
    customer_id = session.get("customer")
    tenant_id = (session.get("metadata") or {}).get("lumio_tenant_id")

    if not customer_id or not tenant_id:
        log.warning(
            "stripe.checkout.missing_metadata",
            customer_id=customer_id,
            tenant_id=tenant_id,
        )
        return None

    conn.execute(
        'UPDATE tenants SET "stripeCustomerId" = %s '
        'WHERE id = %s AND "stripeCustomerId" IS NULL',
        (customer_id, tenant_id),
    )
    log.info(
        "stripe.checkout_completed",
        tenant_id=tenant_id,
        customer_id=customer_id,
        session_id=session["id"],
    )
    return tenant_id


# =============================================================================
# Print-Shop-Handler
# =============================================================================
def _load_print_order(
    conn: psycopg.Connection, event: dict[str, Any]
) -> dict[str, Any] | None:
    """The order a PaymentIntent event belongs to, locked, or None when the
    event is not about a Lumio order. The metadata only says which order to
    look at; the connected account and the stored PaymentIntent decide
    whether the event may change it."""
    intent = event["data"]["object"]
    order_id = (intent.get("metadata") or {}).get("lumio_order_id")
    if not order_id:
        # The studio's own payments outside Lumio.
        log.info("stripe.print_payment.not_a_lumio_order", intent_id=intent.get("id"))
        return None
    order = conn.execute(
        'SELECT o.id, o.status, o."tenantId", o."stripePaymentIntentId", '
        '       o."stripeChargeId", o."totalCents", o.currency, '
        '       c."stripeConnectedAccountId" '
        'FROM print_orders o '
        'LEFT JOIN tenant_stripe_connect c ON c."tenantId" = o."tenantId" '
        'WHERE o.id = %s FOR UPDATE OF o',
        (order_id,),
    ).fetchone()
    if not order:
        log.warning("stripe.print_payment.order_not_found", order_id=order_id)
        return None
    if event["account"] != order["stripeConnectedAccountId"]:
        raise ValueError(f"account does not match order {order_id}")
    if intent["id"] != order["stripePaymentIntentId"]:
        raise ValueError(f"PaymentIntent does not match order {order_id}")
    return order


def _add_print_order_event(
    conn: psycopg.Connection, order_id: Any, event_type: str, data: dict[str, Any]
) -> None:
    conn.execute(
        'INSERT INTO print_order_events ("printOrderId", "eventType", actor, data) '
        "VALUES (%s, %s, 'system', %s::jsonb)",
        (order_id, event_type, json.dumps(data)),
    )


def _handle_print_payment_succeeded(
    conn: psycopg.Connection,
    event: dict[str, Any],
    after_commit: list[Callable[[], Any]],
) -> str | None:
    """payment_intent.succeeded for a print order.

    A waiting order becomes 'paid'. An order that is no longer waiting keeps
    its status, but the charge is stored and a 'late_payment' event makes the
    money visible, so the studio can refund it. The API has the same rules in
    services/print/payment-reconcile.ts for events that never arrive.

    Mails: the worker has no mail templates. The API's print mail sweeper
    looks for both kinds of orders every 30 seconds.
    """
    order = _load_print_order(conn, event)
    if not order:
        return None
    intent = event["data"]["object"]
    order_id = str(order["id"])
    tenant_id = str(order["tenantId"])
    if (
        intent.get("amount_received") != order["totalCents"]
        or str(intent.get("currency")).upper() != order["currency"].upper()
    ):
        raise ValueError(f"amount or currency does not match order {order_id}")
    charge_id = intent["latest_charge"]
    if order["stripeChargeId"] == charge_id:
        log.info("stripe.print_payment.already_recorded", order_id=order_id)
        return tenant_id

    now = datetime.now(UTC)
    data = {
        "stripePaymentIntentId": intent["id"],
        "chargeId": charge_id,
        "trigger": "webhook",
    }
    if order["status"] == "pending_payment":
        conn.execute(
            "UPDATE print_orders SET status = 'paid', "
            '"paidAt" = %s, "stripeChargeId" = %s, "updatedAt" = %s '
            'WHERE id = %s',
            (now, charge_id, now, order_id),
        )
        _add_print_order_event(conn, order_id, "mark_paid", data)
        # Cropped print files, as transitionOrder() does for a manual mark_paid.
        after_commit.append(
            lambda: app.send_task(
                "tasks.render_print_item.render_order", args=[order_id]
            )
        )
        log.info("stripe.print_payment_succeeded", order_id=order_id, tenant_id=tenant_id)
    else:
        conn.execute(
            'UPDATE print_orders SET "stripeChargeId" = %s, "refundMethod" = NULL, '
            '"paidAt" = COALESCE("paidAt", %s), "updatedAt" = %s '
            'WHERE id = %s',
            (charge_id, now, now, order_id),
        )
        _add_print_order_event(
            conn, order_id, "late_payment", {**data, "orderStatus": order["status"]}
        )
        log.warning(
            "stripe.print_payment.late",
            order_id=order_id,
            tenant_id=tenant_id,
            status=order["status"],
        )
    return tenant_id


def _handle_print_payment_failed(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    """payment_intent.payment_failed: one attempt was declined. The intent
    stays payable and the customer can try again on the same form, so the
    order keeps waiting; given-up orders expire in the API's sweeper."""
    order = _load_print_order(conn, event)
    if not order:
        return None
    if order["status"] == "pending_payment":
        intent = event["data"]["object"]
        error = intent.get("last_payment_error") or {}
        _add_print_order_event(
            conn,
            order["id"],
            "payment_failed",
            {"reason": error.get("decline_code") or error.get("code")},
        )
        log.info("stripe.print_payment_failed", order_id=str(order["id"]))
    return str(order["tenantId"])


def _handle_stripe_account_updated(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    """account.updated fuer einen Connected-Account. Synct
    charges_enabled, payouts_enabled, details_submitted in
    tenant_stripe_connect.
    """
    account = event["data"]["object"]
    account_id = account.get("id")
    if not account_id:
        return None
    if event["account"] != account_id:
        raise ValueError("account does not match the account in the event")

    # Lookup Tenant
    row = conn.execute(
        'SELECT "tenantId", "detailsSubmitted" FROM tenant_stripe_connect '
        'WHERE "stripeConnectedAccountId" = %s',
        (account_id,),
    ).fetchone()
    if not row:
        log.info(
            "stripe.account_updated.unknown_account",
            account_id=account_id,
        )
        return None

    tenant_id = str(row["tenantId"])
    details_submitted = bool(account.get("details_submitted"))
    charges_enabled = bool(account.get("charges_enabled"))
    payouts_enabled = bool(account.get("payouts_enabled"))
    just_onboarded = (not row["detailsSubmitted"]) and details_submitted

    now = datetime.now(UTC)
    conn.execute(
        'UPDATE tenant_stripe_connect '
        'SET "detailsSubmitted" = %s, "chargesEnabled" = %s, '
        '    "payoutsEnabled" = %s, "lastWebhookSyncAt" = %s, '
        '    "onboardedAt" = COALESCE("onboardedAt", %s), '
        '    "updatedAt" = %s '
        'WHERE "stripeConnectedAccountId" = %s',
        (
            details_submitted,
            charges_enabled,
            payouts_enabled,
            now,
            now if just_onboarded else None,
            now,
            account_id,
        ),
    )
    log.info(
        "stripe.account_updated.synced",
        tenant_id=tenant_id,
        account_id=account_id,
        details_submitted=details_submitted,
        charges_enabled=charges_enabled,
        payouts_enabled=payouts_enabled,
    )
    return tenant_id


# =============================================================================
# Main Task
# =============================================================================
def _dispatch_event(
    conn: psycopg.Connection,
    event_type: str,
    event: dict[str, Any],
    after_commit: list[Callable[[], Any]],
) -> str | None:
    """Runs the handler for an event and returns the tenant it belongs to.

    event["account"] is set by Stripe on every event of a connected account.
    Studios control the objects (and their metadata) on their own account, so
    those events only reach the print shop handlers, and the subscription
    handlers only see events of the platform itself."""
    if event.get("account"):
        if event_type == "payment_intent.succeeded":
            return _handle_print_payment_succeeded(conn, event, after_commit)
        if event_type == "payment_intent.payment_failed":
            return _handle_print_payment_failed(conn, event)
        if event_type == "account.updated":
            return _handle_stripe_account_updated(conn, event)
    else:
        if event_type.startswith("customer.subscription."):
            return _handle_subscription_event(conn, event)
        if event_type == "invoice.paid":
            return _handle_invoice_paid(conn, event)
        if event_type == "invoice.payment_failed":
            return _handle_invoice_payment_failed(conn, event)
        if event_type == "checkout.session.completed":
            return _handle_checkout_completed(conn, event)
    # Ignorable: payment_method.attached etc. Trotzdem auf processed
    # setzen damit der Row nicht hängt.
    log.info(
        "stripe.webhook.ignored_event_type",
        event_id=event.get("id"),
        type=event_type,
        connected_account=bool(event.get("account")),
    )
    return None


def _is_superseded(
    conn: psycopg.Connection, event_type: str, event: dict[str, Any]
) -> bool:
    """Whether a newer event about the same state has been applied already.

    Checked for retries only: they run minutes to hours late, and an old
    subscription or account state must not overwrite a newer one. Payments
    are facts, not states, and are never skipped."""
    if event_type.startswith("customer.subscription."):
        path, newer = "{data,object,customer}", ["customer.subscription.%"]
    elif event_type in ("invoice.paid", "invoice.payment_failed"):
        path = "{data,object,customer}"
        newer = ["customer.subscription.%", "invoice.paid", "invoice.payment_failed"]
    elif event_type == "account.updated":
        path, newer = "{account}", ["account.updated"]
    else:
        return False
    subject = (
        event.get("account")
        if event_type == "account.updated"
        else event["data"]["object"].get("customer")
    )
    row = conn.execute(
        """
        SELECT EXISTS (
          SELECT 1 FROM stripe_webhook_events
          WHERE status = 'processed'
            AND "createdAt" > NOW() - make_interval(days => %s)
            AND type LIKE ANY(%s)
            AND payload #>> %s::text[] = %s
            AND (payload->>'created')::bigint > %s
        ) AS superseded
        """,
        (MAX_EVENT_AGE_DAYS + 1, newer, path, subject, event["created"]),
    ).fetchone()
    return bool(row["superseded"])


@app.task(name="tasks.billing.process_stripe_event")
def process_stripe_event(event_id: str) -> dict:
    """Verarbeitet einen Stripe-Webhook-Event. event_id ist die Stripe-
    Event-ID. Wir lookups die zugehörige Row in stripe_webhook_events,
    schalten je nach event.type um, und setzen den Status am Ende auf
    'processed' oder 'failed'."""
    log.info("stripe.webhook.processing", event_id=event_id)
    after_commit: list[Callable[[], Any]] = []

    with get_conn() as conn:
        # Locked, so a retry never runs beside the original job.
        row = conn.execute(
            'SELECT id, type, payload, status, attempts '
            'FROM stripe_webhook_events '
            'WHERE "stripeEventId" = %s FOR UPDATE',
            (event_id,),
        ).fetchone()

        if not row:
            log.error("stripe.webhook.event_not_found", event_id=event_id)
            return {"status": "missing", "event_id": event_id}

        if row["status"] != "received":
            log.info(
                "stripe.webhook.already_processed",
                event_id=event_id,
                status=row["status"],
            )
            return {"status": "skipped", "event_id": event_id}

        payload = row["payload"]
        if isinstance(payload, str):
            payload = json.loads(payload)

        event_type = row["type"]
        tenant_id: str | None = None
        try:
            # Savepoint: an error, also one from the database, undoes only
            # the handler's work, and the outcome can still be stored.
            with conn.transaction():
                if row["attempts"] > 0 and _is_superseded(conn, event_type, payload):
                    log.info(
                        "stripe.webhook.superseded", event_id=event_id, type=event_type
                    )
                else:
                    tenant_id = _dispatch_event(conn, event_type, payload, after_commit)
        except Exception as e:
            err_msg = f"{type(e).__name__}: {e}"
            log.error(
                "stripe.webhook.processing_failed",
                event_id=event_id,
                type=event_type,
                attempts=row["attempts"],
                error=err_msg,
            )
            conn.execute(
                'UPDATE stripe_webhook_events '
                'SET status = %s, "errorMessage" = %s, "processedAt" = NOW() '
                'WHERE id = %s',
                ("failed", err_msg[:1000], row["id"]),
            )
            return {
                "status": "failed",
                "event_id": event_id,
                "type": event_type,
                "error": err_msg,
            }

        conn.execute(
            'UPDATE stripe_webhook_events '
            'SET status = %s, "tenantId" = %s, "errorMessage" = NULL, '
            '"processedAt" = NOW() '
            'WHERE id = %s',
            ("processed", tenant_id, row["id"]),
        )

    for action in after_commit:
        try:
            action()
        except Exception:
            log.exception("stripe.webhook.after_commit_failed", event_id=event_id)
    return {
        "status": "processed",
        "event_id": event_id,
        "type": event_type,
        "tenant_id": tenant_id,
    }


@app.task(name="tasks.billing.retry_stripe_events")
def retry_stripe_events() -> dict[str, int]:
    """Sends events again that failed, or that stayed 'received' because the
    job got lost. Triggered by the consumer once a minute; bounded by
    MAX_EVENT_RETRIES and MAX_EVENT_AGE_DAYS, with growing pauses."""
    with get_conn() as conn:
        rows = conn.execute(
            """
            UPDATE stripe_webhook_events
            SET status = 'received', attempts = attempts + 1, "lastAttemptAt" = NOW()
            WHERE id IN (
              SELECT id FROM stripe_webhook_events
              WHERE status IN ('received', 'failed')
                AND "createdAt" > NOW() - make_interval(days => %s)
                AND attempts < %s
                AND COALESCE("lastAttemptAt", "createdAt")
                    < NOW() - (attempts + 1) * (attempts + 1) * INTERVAL '5 minutes'
              ORDER BY "createdAt"
              LIMIT 100
              FOR UPDATE SKIP LOCKED
            )
            RETURNING "stripeEventId"
            """,
            (MAX_EVENT_AGE_DAYS, MAX_EVENT_RETRIES),
        ).fetchall()
    for row in rows:
        app.send_task(
            "tasks.billing.process_stripe_event", args=[row["stripeEventId"]]
        )
    if rows:
        log.info("stripe.webhook.retry_queued", count=len(rows))
    return {"queued": len(rows)}


# =============================================================================
# Periodische Stubs (Sprint 2 Phase 2)
# =============================================================================
@app.task(name="tasks.billing.update_tenant_usage")
def update_tenant_usage(tenant_id: str | None = None) -> dict:
    """Aggregiert Speicher-Bytes pro Tenant in billing_subscriptions."""
    log.info("billing.update_tenant_usage", tenant_id=tenant_id)
    return {"status": "stub", "tenant_id": tenant_id}


@app.task(name="tasks.billing.enforce_limits")
def enforce_limits() -> dict:
    """Trial-Lifecycle-Job + Storage-Limit-Enforcement.

    Wird stündlich von Celery Beat aufgerufen.

    Logik:
      1. Tenants mit billing_subscriptions.status='trialing' AND
         trialEndsAt < NOW() AND NO stripeSubscriptionId
         -> readOnlySince=NOW() (hart, kein Grace)
         (Wenn stripeSubscriptionId gesetzt ist, hat der User die
          Karte hinterlegt — Stripe macht den Lifecycle dann selbst,
          past_due-Webhook kommt eh.)

      2. Tenants mit readOnlySince < NOW() - 30 days
         -> Galerien archivieren (status='archived', billingArchivedAt)
         (Customer-URLs zeigen dann 'Galerie nicht verfügbar')

      3. Tenants mit readOnlySince < NOW() - 30 days
         -> tenant.status='suspended', billingSuspendedAt
         (Customer-Subdomain antwortet 404, no studio login.)

      4. Studios that pay but still carry restrictions from before
         -> _reactivate

      Steps 2 and 3 skip studios waiting for their deletion: their galleries
      are offline anyway, and the owner may still take the studio back.

    Idempotent. Wird häufig laufen aber tut nur etwas wenn Schwellen
    überschritten sind.
    """
    counts = {"to_readonly": 0, "to_archived": 0, "to_suspended": 0, "reactivated": 0}

    with get_conn() as conn:
        # 1) Trial abgelaufen ohne Subscription → read-only
        result = conn.execute(
            '''
            UPDATE billing_subscriptions
            SET "readOnlySince" = NOW(), "updatedAt" = NOW()
            WHERE status = %s
              AND "trialEndsAt" IS NOT NULL
              AND "trialEndsAt" < NOW()
              AND "stripeSubscriptionId" IS NULL
              AND "readOnlySince" IS NULL
            RETURNING "tenantId"
            ''',
            ("trialing",),
        ).fetchall()
        counts["to_readonly"] = len(result)
        for row in result:
            log.warning(
                "billing.trial_expired_readonly",
                tenant_id=str(row["tenantId"]),
            )

        # 1b) Stripe-Abo beendet (gekündigt/unbezahlt) und Periode vorbei
        #     → read-only. Deckt die Fälle ab, die NICHT über den kartenlosen
        #     Trial laufen: gekündigte Trials MIT Karte, abgewanderte Zahler,
        #     ausgelaufene Zahlungsversuche. Bisher setzte KEIN Webhook-Handler
        #     readOnlySince (deleted/past_due schrieben nur den status),
        #     sodass diese Accounts nie gesperrt/archiviert/suspendiert wurden.
        #     Idempotent + selbstheilend — holt bestehende canceled-Accounts
        #     beim nächsten Lauf nach. comped-Accounts (Gratis-Partner) bleiben
        #     unberührt; wer cancelAtPeriodEnd hat, behält Zugriff bis zum
        #     Periodenende (currentPeriodEnd-Guard).
        result = conn.execute(
            '''
            UPDATE billing_subscriptions
            SET "readOnlySince" = NOW(), "updatedAt" = NOW()
            WHERE status IN (%s, %s)
              AND comped = FALSE
              AND ("currentPeriodEnd" IS NULL OR "currentPeriodEnd" < NOW())
              AND "readOnlySince" IS NULL
            RETURNING "tenantId"
            ''',
            ("canceled", "unpaid"),
        ).fetchall()
        counts["to_readonly"] += len(result)
        for row in result:
            log.warning(
                "billing.subscription_ended_readonly",
                tenant_id=str(row["tenantId"]),
            )

        # 2) + 3) Read-only > 30 days. The subscription rows are locked first,
        # so a payment being recorded right now is waited for and wins.
        due = [
            row["tenantId"]
            for row in conn.execute(
                '''
                SELECT bs."tenantId"
                FROM billing_subscriptions bs
                JOIN tenants t ON t.id = bs."tenantId"
                WHERE bs."readOnlySince" < NOW() - INTERVAL '30 days'
                  AND t.status <> 'pending_deletion'
                FOR UPDATE OF bs
                '''
            ).fetchall()
        ]

        # Wir lockern das auf: nur ACTIVE Galerien (nicht schon archived/draft)
        result = conn.execute(
            '''
            UPDATE galleries
            SET status = 'archived', "billingArchivedAt" = NOW(), "updatedAt" = NOW()
            WHERE "tenantId" = ANY(%s) AND status = 'live'
            RETURNING id
            ''',
            (due,),
        ).fetchall()
        counts["to_archived"] = len(result)

        result = conn.execute(
            '''
            UPDATE tenants
            SET status = 'suspended', "billingSuspendedAt" = NOW(), "updatedAt" = NOW()
            WHERE id = ANY(%s) AND status = 'active'
            RETURNING id
            ''',
            (due,),
        ).fetchall()
        counts["to_suspended"] = len(result)
        for row in result:
            log.warning(
                "billing.tenant_suspended_inactive",
                tenant_id=str(row["id"]),
            )

        # 4) Paying, but still restricted: reactivated before all of this was
        # undone together, or a step of it failed.
        restricted = conn.execute(
            '''
            SELECT bs."tenantId"
            FROM billing_subscriptions bs
            JOIN tenants t ON t.id = bs."tenantId"
            WHERE bs."readOnlySince" IS NULL
              AND bs.status IN ('active', 'trialing')
              AND (bs."archivedSince" IS NOT NULL
                   OR (t.status = 'suspended' AND t."billingSuspendedAt" IS NOT NULL))
            '''
        ).fetchall()
        for row in restricted:
            tenant_id = str(row["tenantId"])
            try:
                with conn.transaction():
                    _reactivate(conn, tenant_id)
                counts["reactivated"] += 1
            except Exception:
                log.exception("billing.reactivation_failed", tenant_id=tenant_id)

    log.info("billing.enforce_limits", **counts)
    return {"status": "ok", **counts}


@app.task(name="tasks.billing.reset_monthly_bandwidth")
def reset_monthly_bandwidth() -> dict:
    log.info("billing.reset_monthly_bandwidth")
    return {"status": "stub"}
