-- CreateTable
CREATE TABLE "guild_monitoring_configs" (
    "guild_id" TEXT NOT NULL,
    "default_enabled" BOOLEAN NOT NULL DEFAULT false,
    "starting_stopping_sec" INTEGER NOT NULL DEFAULT 20,
    "active_running_sec" INTEGER NOT NULL DEFAULT 30,
    "idle_running_sec" INTEGER NOT NULL DEFAULT 60,
    "offline_sec" INTEGER NOT NULL DEFAULT 120,
    "suspended_sec" INTEGER NOT NULL DEFAULT 300,
    "metadata_sec" INTEGER NOT NULL DEFAULT 300,
    "dashboard_edit_sec" INTEGER NOT NULL DEFAULT 45,
    "max_backoff_sec" INTEGER NOT NULL DEFAULT 600,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "guild_monitoring_configs_pkey" PRIMARY KEY ("guild_id"),
    CONSTRAINT "guild_monitoring_configs_bounds_chk" CHECK (
        "starting_stopping_sec" BETWEEN 10 AND 300 AND
        "active_running_sec" BETWEEN 15 AND 600 AND
        "idle_running_sec" BETWEEN 20 AND 1800 AND
        "offline_sec" BETWEEN 30 AND 3600 AND
        "suspended_sec" BETWEEN 60 AND 3600 AND
        "metadata_sec" BETWEEN 60 AND 3600 AND
        "dashboard_edit_sec" BETWEEN 15 AND 600 AND
        "max_backoff_sec" BETWEEN 60 AND 3600
    )
);

-- CreateTable
CREATE TABLE "monitoring_subscriptions" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "server_mapping_id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "active_running_sec" INTEGER,
    "idle_running_sec" INTEGER,
    "offline_sec" INTEGER,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "monitoring_subscriptions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "monitoring_subscriptions_bounds_chk" CHECK (
        ("active_running_sec" IS NULL OR "active_running_sec" BETWEEN 15 AND 600) AND
        ("idle_running_sec" IS NULL OR "idle_running_sec" BETWEEN 20 AND 1800) AND
        ("offline_sec" IS NULL OR "offline_sec" BETWEEN 30 AND 3600)
    )
);

-- CreateTable
CREATE TABLE "alert_configs" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "server_mapping_id" TEXT,
    "scope_key" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "channel_id" TEXT,
    "mention_role_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "notify_starting" BOOLEAN NOT NULL DEFAULT false,
    "notify_running" BOOLEAN NOT NULL DEFAULT true,
    "notify_stopping" BOOLEAN NOT NULL DEFAULT false,
    "notify_offline" BOOLEAN NOT NULL DEFAULT true,
    "notify_unexpected_shutdown" BOOLEAN NOT NULL DEFAULT true,
    "notify_suspended" BOOLEAN NOT NULL DEFAULT true,
    "notify_unreachable" BOOLEAN NOT NULL DEFAULT true,
    "notify_recovered" BOOLEAN NOT NULL DEFAULT true,
    "cpu_alerts_enabled" BOOLEAN NOT NULL DEFAULT true,
    "cpu_warning_percent" INTEGER NOT NULL DEFAULT 80,
    "cpu_critical_percent" INTEGER NOT NULL DEFAULT 95,
    "cpu_warning_raw_percent" INTEGER,
    "cpu_critical_raw_percent" INTEGER,
    "memory_alerts_enabled" BOOLEAN NOT NULL DEFAULT true,
    "memory_warning_percent" INTEGER NOT NULL DEFAULT 80,
    "memory_critical_percent" INTEGER NOT NULL DEFAULT 95,
    "memory_warning_mb" INTEGER,
    "memory_critical_mb" INTEGER,
    "disk_alerts_enabled" BOOLEAN NOT NULL DEFAULT true,
    "disk_warning_percent" INTEGER NOT NULL DEFAULT 85,
    "disk_critical_percent" INTEGER NOT NULL DEFAULT 95,
    "disk_warning_mb" INTEGER,
    "disk_critical_mb" INTEGER,
    "consecutive_samples" INTEGER NOT NULL DEFAULT 2,
    "hysteresis_percent" INTEGER NOT NULL DEFAULT 5,
    "cooldown_seconds" INTEGER NOT NULL DEFAULT 300,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "alert_configs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "alert_configs_scope_chk" CHECK (
        ("server_mapping_id" IS NULL AND "scope_key" = 'guild') OR
        ("server_mapping_id" IS NOT NULL AND "scope_key" = "server_mapping_id")
    ),
    CONSTRAINT "alert_configs_bounds_chk" CHECK (
        "cpu_warning_percent" BETWEEN 1 AND 100 AND
        "cpu_critical_percent" BETWEEN "cpu_warning_percent" AND 100 AND
        "memory_warning_percent" BETWEEN 1 AND 100 AND
        "memory_critical_percent" BETWEEN "memory_warning_percent" AND 100 AND
        "disk_warning_percent" BETWEEN 1 AND 100 AND
        "disk_critical_percent" BETWEEN "disk_warning_percent" AND 100 AND
        "consecutive_samples" BETWEEN 1 AND 20 AND
        "hysteresis_percent" BETWEEN 0 AND 50 AND
        "cooldown_seconds" BETWEEN 30 AND 86400
    )
);

-- CreateTable
CREATE TABLE "alert_states" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "server_mapping_id" TEXT NOT NULL,
    "alert_key" TEXT NOT NULL,
    "last_lifecycle_state" TEXT,
    "last_reachable" BOOLEAN,
    "last_suspended" BOOLEAN,
    "last_accepted_signal" TEXT,
    "last_accepted_at" TIMESTAMP(3),
    "active_severity" TEXT,
    "consecutive_breaches" INTEGER NOT NULL DEFAULT 0,
    "last_observed_value" DOUBLE PRECISION,
    "last_triggered_at" TIMESTAMP(3),
    "last_resolved_at" TIMESTAMP(3),
    "cooldown_until" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "alert_states_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "monitoring_subscriptions_guild_id_idx" ON "monitoring_subscriptions"("guild_id");

-- CreateIndex
CREATE INDEX "monitoring_subscriptions_guild_id_enabled_idx" ON "monitoring_subscriptions"("guild_id", "enabled");

-- CreateIndex
CREATE UNIQUE INDEX "monitoring_subscriptions_guild_id_server_mapping_id_key" ON "monitoring_subscriptions"("guild_id", "server_mapping_id");

-- CreateIndex
CREATE INDEX "alert_configs_guild_id_idx" ON "alert_configs"("guild_id");

-- CreateIndex
CREATE INDEX "alert_configs_guild_id_server_mapping_id_idx" ON "alert_configs"("guild_id", "server_mapping_id");

-- CreateIndex
CREATE UNIQUE INDEX "alert_configs_guild_id_scope_key_key" ON "alert_configs"("guild_id", "scope_key");

-- CreateIndex
CREATE INDEX "alert_states_guild_id_idx" ON "alert_states"("guild_id");

-- CreateIndex
CREATE INDEX "alert_states_guild_id_server_mapping_id_idx" ON "alert_states"("guild_id", "server_mapping_id");

-- CreateIndex
CREATE UNIQUE INDEX "alert_states_guild_id_server_mapping_id_alert_key_key" ON "alert_states"("guild_id", "server_mapping_id", "alert_key");

-- AddForeignKey
ALTER TABLE "monitoring_subscriptions" ADD CONSTRAINT "monitoring_subscriptions_server_mapping_id_guild_id_fkey"
  FOREIGN KEY ("server_mapping_id", "guild_id")
  REFERENCES "server_mappings"("id", "guild_id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_configs" ADD CONSTRAINT "alert_configs_server_mapping_id_guild_id_fkey"
  FOREIGN KEY ("server_mapping_id", "guild_id")
  REFERENCES "server_mappings"("id", "guild_id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_states" ADD CONSTRAINT "alert_states_server_mapping_id_guild_id_fkey"
  FOREIGN KEY ("server_mapping_id", "guild_id")
  REFERENCES "server_mappings"("id", "guild_id")
  ON DELETE CASCADE ON UPDATE CASCADE;
