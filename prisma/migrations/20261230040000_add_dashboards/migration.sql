-- CreateEnum
CREATE TYPE "DashboardStatus" AS ENUM ('ACTIVE', 'UNAVAILABLE', 'STALE', 'NEEDS_RECOVERY');

-- CreateTable
CREATE TABLE "dashboards" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "channel_id" TEXT NOT NULL,
    "message_id" TEXT,
    "created_channel" BOOLEAN NOT NULL DEFAULT false,
    "server_mapping_id" TEXT,
    "allowed_role_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "allow_server_selection" BOOLEAN NOT NULL DEFAULT false,
    "is_private_channel" BOOLEAN NOT NULL DEFAULT false,
    "status" "DashboardStatus" NOT NULL DEFAULT 'ACTIVE',
    "status_reason" TEXT,
    "last_content_hash" TEXT,
    "last_observed_at" TIMESTAMP(3),
    "last_refreshed_at" TIMESTAMP(3),
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dashboards_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dashboards_guild_id_idx" ON "dashboards"("guild_id");

-- CreateIndex
CREATE INDEX "dashboards_guild_id_server_mapping_id_idx" ON "dashboards"("guild_id", "server_mapping_id");

-- CreateIndex
CREATE INDEX "dashboards_channel_id_idx" ON "dashboards"("channel_id");

-- CreateIndex
CREATE UNIQUE INDEX "dashboards_guild_id_name_key" ON "dashboards"("guild_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "dashboards_channel_id_message_id_key" ON "dashboards"("channel_id", "message_id");

-- AddForeignKey
-- Uses PostgreSQL 15+ column-scoped ON DELETE SET NULL so unlinking a ServerMapping
-- preserves guild_id and the Dashboard record for redaction/recovery rather than failing NOT NULL.
ALTER TABLE "dashboards" ADD CONSTRAINT "dashboards_server_mapping_id_guild_id_fkey"
  FOREIGN KEY ("server_mapping_id", "guild_id")
  REFERENCES "server_mappings"("id", "guild_id")
  ON DELETE SET NULL ("server_mapping_id")
  ON UPDATE CASCADE;
