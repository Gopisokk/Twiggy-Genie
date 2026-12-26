-- AlterTable
ALTER TABLE "order_status_events" ADD COLUMN     "seq" SERIAL NOT NULL;

-- AlterTable
ALTER TABLE "user_profiles" ADD COLUMN     "enable_contextual_recommendations" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "enable_weather_recommendations" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "memory_opt_out" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "preferred_language" TEXT NOT NULL DEFAULT 'auto';

-- CreateTable
CREATE TABLE "user_preferences" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "value_json" JSONB NOT NULL,
    "source" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "order_count" INTEGER NOT NULL DEFAULT 0,
    "last_observed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "group_orders" (
    "id" TEXT NOT NULL,
    "organizer_id" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT 'Group Food Order',
    "invitation_token_hash" TEXT NOT NULL,
    "restaurant_id" TEXT,
    "cart_id" TEXT,
    "confirmation_id" TEXT,
    "placed_order_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "version" INTEGER NOT NULL DEFAULT 1,
    "max_participants" INTEGER NOT NULL DEFAULT 20,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "group_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "group_participants" (
    "id" TEXT NOT NULL,
    "group_order_id" TEXT NOT NULL,
    "user_id" TEXT,
    "guest_session_token_hash" TEXT,
    "display_name" TEXT NOT NULL,
    "diet" TEXT NOT NULL DEFAULT 'veg',
    "allergens" TEXT[],
    "role" TEXT NOT NULL DEFAULT 'PARTICIPANT',
    "joined_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "group_participants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "group_cart_items" (
    "id" TEXT NOT NULL,
    "group_order_id" TEXT NOT NULL,
    "participant_id" TEXT NOT NULL,
    "dish_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price_snapshot" INTEGER NOT NULL,
    "is_shared" BOOLEAN NOT NULL DEFAULT false,
    "shared_with_participant_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "idempotency_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "group_cart_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "group_order_events" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "group_order_id" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "group_order_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "user_preferences_user_id_source_idx" ON "user_preferences"("user_id", "source");

-- CreateIndex
CREATE UNIQUE INDEX "user_preferences_user_id_kind_key_key" ON "user_preferences"("user_id", "kind", "key");

-- CreateIndex
CREATE UNIQUE INDEX "group_orders_invitation_token_hash_key" ON "group_orders"("invitation_token_hash");

-- CreateIndex
CREATE INDEX "group_orders_organizer_id_status_idx" ON "group_orders"("organizer_id", "status");

-- CreateIndex
CREATE INDEX "group_orders_expires_at_idx" ON "group_orders"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "group_participants_guest_session_token_hash_key" ON "group_participants"("guest_session_token_hash");

-- CreateIndex
CREATE INDEX "group_participants_group_order_id_idx" ON "group_participants"("group_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "group_participants_group_order_id_user_id_key" ON "group_participants"("group_order_id", "user_id");

-- CreateIndex
CREATE INDEX "group_cart_items_group_order_id_idx" ON "group_cart_items"("group_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "group_cart_items_group_order_id_participant_id_dish_id_is_s_key" ON "group_cart_items"("group_order_id", "participant_id", "dish_id", "is_shared");

-- CreateIndex
CREATE UNIQUE INDEX "group_cart_items_group_order_id_participant_id_idempotency__key" ON "group_cart_items"("group_order_id", "participant_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "group_order_events_group_order_id_seq_idx" ON "group_order_events"("group_order_id", "seq");

-- CreateIndex
CREATE INDEX "order_status_events_seq_idx" ON "order_status_events"("seq");

-- AddForeignKey
ALTER TABLE "user_preferences" ADD CONSTRAINT "user_preferences_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_orders" ADD CONSTRAINT "group_orders_organizer_id_fkey" FOREIGN KEY ("organizer_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_orders" ADD CONSTRAINT "group_orders_restaurant_id_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "restaurants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_participants" ADD CONSTRAINT "group_participants_group_order_id_fkey" FOREIGN KEY ("group_order_id") REFERENCES "group_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_participants" ADD CONSTRAINT "group_participants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_cart_items" ADD CONSTRAINT "group_cart_items_group_order_id_fkey" FOREIGN KEY ("group_order_id") REFERENCES "group_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_cart_items" ADD CONSTRAINT "group_cart_items_participant_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "group_participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_cart_items" ADD CONSTRAINT "group_cart_items_dish_id_fkey" FOREIGN KEY ("dish_id") REFERENCES "dishes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_order_events" ADD CONSTRAINT "group_order_events_group_order_id_fkey" FOREIGN KEY ("group_order_id") REFERENCES "group_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
