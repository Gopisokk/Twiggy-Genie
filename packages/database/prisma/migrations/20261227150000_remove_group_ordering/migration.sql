-- Safely retire Group Ordering tables and archive any isolated GROUP_CHECKOUT carts.
UPDATE "carts"
SET "status" = 'ABANDONED', "updated_at" = CURRENT_TIMESTAMP
WHERE "status" = 'GROUP_CHECKOUT';

DROP TABLE IF EXISTS "group_order_events" CASCADE;
DROP TABLE IF EXISTS "group_cart_items" CASCADE;
DROP TABLE IF EXISTS "group_participants" CASCADE;
DROP TABLE IF EXISTS "group_orders" CASCADE;
