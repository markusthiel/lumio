-- How a refunded print order was refunded ('stripe' or 'external'). Together
-- with stripeChargeId it tells whether online money is still held for an
-- order that was closed. Nullable without default: no table rewrite.
ALTER TABLE "print_orders" ADD COLUMN "refundMethod" TEXT;
