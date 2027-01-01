-- Mail before a yearly subscription renews: the end of the period the owners
-- were told about. Nullable without a default: no table rewrite.
ALTER TABLE "billing_subscriptions" ADD COLUMN "renewalReminderFor" TIMESTAMP(3);
