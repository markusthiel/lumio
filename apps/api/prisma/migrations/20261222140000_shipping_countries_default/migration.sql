-- The countries of a shipping method had no effect until now, and the form
-- filled in DE, AT, CH. Empty exactly that suggestion (empty = all countries),
-- so that studios that never changed it do not start refusing orders. Every
-- other list was entered by the studio and stays.
UPDATE "shipping_methods"
   SET "countries" = ARRAY[]::TEXT[]
 WHERE "countries" = ARRAY['DE', 'AT', 'CH']::TEXT[];
