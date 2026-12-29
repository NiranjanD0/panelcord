-- CreateEnum
CREATE TYPE "PermissionLevel" AS ENUM ('ADMIN', 'OPERATOR', 'VIEWER');

-- CreateEnum
CREATE TYPE "OverrideTargetType" AS ENUM ('ROLE', 'USER');

-- CreateEnum
CREATE TYPE "PermissionOverrideEffect" AS ENUM ('GRANT', 'DENY');

-- CreateEnum
CREATE TYPE "AuditOutcome" AS ENUM ('PENDING', 'ACCEPTED', 'CONFIRMED', 'REJECTED', 'FAILED', 'UNCERTAIN');

-- CreateTable
CREATE TABLE "guild_permission_configs" (
    "guild_id" TEXT NOT NULL,
    "initialized" BOOLEAN NOT NULL DEFAULT true,
    "initialized_by" TEXT NOT NULL,
    "recovery_enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "guild_permission_configs_pkey" PRIMARY KEY ("guild_id")
);

-- CreateTable
CREATE TABLE "guild_role_assignments" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "role_id" TEXT NOT NULL,
    "level" "PermissionLevel" NOT NULL,
    "server_mapping_id" TEXT,
    "scope_key" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "guild_role_assignments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "guild_role_assignments_scope_check" CHECK (
        ("server_mapping_id" IS NULL AND "scope_key" = 'guild') OR
        ("server_mapping_id" IS NOT NULL AND "scope_key" = "server_mapping_id")
    )
);

-- CreateTable
CREATE TABLE "permission_overrides" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "target_type" "OverrideTargetType" NOT NULL,
    "target_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "effect" "PermissionOverrideEffect" NOT NULL,
    "server_mapping_id" TEXT,
    "scope_key" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "permission_overrides_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "permission_overrides_scope_check" CHECK (
        ("server_mapping_id" IS NULL AND "scope_key" = 'guild') OR
        ("server_mapping_id" IS NOT NULL AND "scope_key" = "server_mapping_id")
    )
);

-- CreateTable
CREATE TABLE "audit_configs" (
    "guild_id" TEXT NOT NULL,
    "channel_id" TEXT,
    "retention_days" INTEGER NOT NULL DEFAULT 30,
    "max_events" INTEGER NOT NULL DEFAULT 5000,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "audit_configs_pkey" PRIMARY KEY ("guild_id"),
    CONSTRAINT "audit_configs_retention_days_check" CHECK ("retention_days" BETWEEN 1 AND 365),
    CONSTRAINT "audit_configs_max_events_check" CHECK ("max_events" BETWEEN 100 AND 50000)
);

-- CreateTable
CREATE TABLE "audit_events" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "outcome" "AuditOutcome" NOT NULL,
    "target_panel_id" TEXT,
    "target_server_id" TEXT,
    "target_user_id" TEXT,
    "target_role_id" TEXT,
    "target_name" TEXT,
    "correlation_id" TEXT,
    "failure_reason" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "server_mappings_id_guild_id_key" ON "server_mappings"("id", "guild_id");

-- CreateIndex
CREATE INDEX "guild_role_assignments_guild_id_idx" ON "guild_role_assignments"("guild_id");

-- CreateIndex
CREATE INDEX "guild_role_assignments_guild_id_server_mapping_id_idx" ON "guild_role_assignments"("guild_id", "server_mapping_id");

-- CreateIndex
CREATE UNIQUE INDEX "guild_role_assignments_guild_id_role_id_scope_key_key" ON "guild_role_assignments"("guild_id", "role_id", "scope_key");

-- CreateIndex
CREATE INDEX "permission_overrides_guild_id_idx" ON "permission_overrides"("guild_id");

-- CreateIndex
CREATE INDEX "permission_overrides_guild_id_target_type_target_id_idx" ON "permission_overrides"("guild_id", "target_type", "target_id");

-- CreateIndex
CREATE INDEX "permission_overrides_guild_id_server_mapping_id_idx" ON "permission_overrides"("guild_id", "server_mapping_id");

-- CreateIndex
CREATE UNIQUE INDEX "permission_overrides_guild_id_target_type_target_id_action_scope_key_key" ON "permission_overrides"("guild_id", "target_type", "target_id", "action", "scope_key");

-- CreateIndex
CREATE INDEX "audit_events_guild_id_created_at_idx" ON "audit_events"("guild_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_events_guild_id_actor_id_idx" ON "audit_events"("guild_id", "actor_id");

-- CreateIndex
CREATE INDEX "audit_events_guild_id_target_server_id_idx" ON "audit_events"("guild_id", "target_server_id");

-- CreateIndex
CREATE INDEX "audit_events_guild_id_action_idx" ON "audit_events"("guild_id", "action");

-- CreateIndex
CREATE INDEX "audit_events_guild_id_outcome_idx" ON "audit_events"("guild_id", "outcome");

-- AddForeignKey
ALTER TABLE "guild_role_assignments" ADD CONSTRAINT "guild_role_assignments_guild_id_fkey" FOREIGN KEY ("guild_id") REFERENCES "guild_permission_configs"("guild_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guild_role_assignments" ADD CONSTRAINT "guild_role_assignments_server_mapping_id_guild_id_fkey" FOREIGN KEY ("server_mapping_id", "guild_id") REFERENCES "server_mappings"("id", "guild_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "permission_overrides" ADD CONSTRAINT "permission_overrides_guild_id_fkey" FOREIGN KEY ("guild_id") REFERENCES "guild_permission_configs"("guild_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "permission_overrides" ADD CONSTRAINT "permission_overrides_server_mapping_id_guild_id_fkey" FOREIGN KEY ("server_mapping_id", "guild_id") REFERENCES "server_mappings"("id", "guild_id") ON DELETE CASCADE ON UPDATE CASCADE;
