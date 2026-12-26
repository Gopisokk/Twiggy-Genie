-- CreateTable
CREATE TABLE "provider_quota_states" (
    "key" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "model_id" TEXT NOT NULL,
    "requests_made" INTEGER NOT NULL DEFAULT 0,
    "daily_requests_date" TEXT NOT NULL,
    "daily_requests_count" INTEGER NOT NULL DEFAULT 0,
    "rate_limit_responses" INTEGER NOT NULL DEFAULT 0,
    "daily_quota_exhausted" BOOLEAN NOT NULL DEFAULT false,
    "cooldown_until" TIMESTAMP(3),
    "last_retry_after_seconds" INTEGER,
    "last_reset_source" TEXT,
    "last_success_at" TIMESTAMP(3),
    "last_failure_at" TIMESTAMP(3),
    "last_failure_code" TEXT,
    "estimated_prompt_tokens" INTEGER NOT NULL DEFAULT 0,
    "estimated_completion_tokens" INTEGER NOT NULL DEFAULT 0,
    "health_state" TEXT NOT NULL DEFAULT 'CLOSED',
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
    "disabled_config_reason" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_quota_states_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "provider_failover_events" (
    "id" TEXT NOT NULL,
    "from_provider" TEXT NOT NULL,
    "from_model" TEXT NOT NULL,
    "to_provider" TEXT NOT NULL,
    "to_model" TEXT NOT NULL,
    "reason_kind" TEXT NOT NULL,
    "conversation_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_failover_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tool_execution_records" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "operation_id" TEXT NOT NULL,
    "invocation_key" TEXT NOT NULL,
    "tool_name" TEXT NOT NULL,
    "dish_key" TEXT,
    "args_hash" TEXT NOT NULL,
    "args_json" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "result_json" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tool_execution_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "provider_quota_states_provider_id_idx" ON "provider_quota_states"("provider_id");

-- CreateIndex
CREATE INDEX "provider_quota_states_cooldown_until_idx" ON "provider_quota_states"("cooldown_until");

-- CreateIndex
CREATE INDEX "provider_failover_events_created_at_idx" ON "provider_failover_events"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "tool_execution_records_operation_id_invocation_key_key" ON "tool_execution_records"("operation_id", "invocation_key");

-- CreateIndex
CREATE INDEX "tool_execution_records_user_id_operation_id_idx" ON "tool_execution_records"("user_id", "operation_id");

-- CreateIndex
CREATE INDEX "tool_execution_records_operation_id_tool_name_dish_key_idx" ON "tool_execution_records"("operation_id", "tool_name", "dish_key");

-- CreateIndex
CREATE INDEX "tool_execution_records_expires_at_idx" ON "tool_execution_records"("expires_at");
