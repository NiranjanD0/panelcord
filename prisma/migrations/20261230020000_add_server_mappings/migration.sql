-- CreateIndex
CREATE UNIQUE INDEX "panel_connections_id_guild_id_key" ON "panel_connections"("id", "guild_id");

-- CreateTable
CREATE TABLE "server_mappings" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "panel_connection_id" TEXT NOT NULL,
    "pterodactyl_server_id" TEXT NOT NULL,
    "pterodactyl_uuid" TEXT NOT NULL,
    "server_name" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "server_mappings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "server_mappings_guild_id_idx" ON "server_mappings"("guild_id");

-- CreateIndex
CREATE INDEX "server_mappings_panel_connection_id_idx" ON "server_mappings"("panel_connection_id");

-- CreateIndex
CREATE INDEX "server_mappings_guild_id_server_name_idx" ON "server_mappings"("guild_id", "server_name");

-- CreateIndex
CREATE UNIQUE INDEX "server_mappings_panel_connection_id_pterodactyl_server_id_key" ON "server_mappings"("panel_connection_id", "pterodactyl_server_id");

-- CreateIndex
CREATE UNIQUE INDEX "server_mappings_panel_connection_id_pterodactyl_uuid_key" ON "server_mappings"("panel_connection_id", "pterodactyl_uuid");

-- AddForeignKey
ALTER TABLE "server_mappings" ADD CONSTRAINT "server_mappings_panel_connection_id_guild_id_fkey" FOREIGN KEY ("panel_connection_id", "guild_id") REFERENCES "panel_connections"("id", "guild_id") ON DELETE CASCADE ON UPDATE CASCADE;
