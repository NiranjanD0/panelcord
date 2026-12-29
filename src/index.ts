import process from "node:process";
import { env } from "./config/env.js";
import { logger } from "./utils/logger.js";
import { connectDatabase, disconnectDatabase } from "./database/index.js";
import { ExtendedClient } from "./lib/client.js";
import { loadCommands } from "./lib/commandLoader.js";
import { loadEvents } from "./lib/eventLoader.js";
import { sharedAuditService } from "./services/auditService.js";
import { sharedDashboardService } from "./services/dashboardService.js";
import { sharedMonitoringScheduler } from "./services/monitoringSchedulerService.js";
import { sharedNotificationDeliveryService } from "./services/notificationDeliveryService.js";
import { sharedConsoleService } from "./services/consoleService.js";
import { clearPendingPrivacySyncTimers } from "./events/dashboardPrivacySync.js";

async function main(): Promise<void> {
  logger.info({ nodeEnv: env.NODE_ENV, logLevel: env.LOG_LEVEL }, "Starting PanelCord bot...");

  // Initialize Database Connection
  try {
    await connectDatabase();
  } catch (dbError) {
    logger.warn(
      { error: dbError },
      "Database initialization failed or PostgreSQL is unreachable. Bot will operate in database-degraded mode.",
    );
  }

  // Initialize Discord Client
  const client = new ExtendedClient();
  sharedDashboardService.setClient(client);

  // Wire Discord audit channel resolver for non-blocking audit embed delivery
  sharedAuditService.setChannelResolver(async (guildId, channelId) => {
    const guild =
      client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null));
    if (!guild) return null;
    const channel =
      guild.channels.cache.get(channelId) ??
      (await guild.channels.fetch(channelId).catch(() => null));
    if (
      !channel ||
      !("guildId" in channel) ||
      channel.guildId !== guildId ||
      !channel.isTextBased() ||
      !("send" in channel)
    ) {
      return null;
    }
    return channel;
  });

  // Load Commands and Events
  loadCommands(client);
  loadEvents(client);

  // Graceful Shutdown Handler
  let isShuttingDown = false;
  const handleShutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info({ signal, exitCode }, "Graceful shutdown initiated...");

    // Force process exit if cleanup hangs
    const forceExitTimeout = setTimeout(() => {
      logger.error("Graceful shutdown timed out after 10s. Forcing exit.");
      process.exit(exitCode || 1);
    }, 10000);
    forceExitTimeout.unref();

    try {
      clearPendingPrivacySyncTimers();
      sharedDashboardService.unbindDomainEvents();
      await sharedMonitoringScheduler.stop();
      sharedNotificationDeliveryService.stop();
      sharedConsoleService.stop();
      logger.info("Adaptive monitoring scheduler and notification queue stopped.");
    } catch (schedErr) {
      logger.error({ error: schedErr }, "Error stopping monitoring scheduler during shutdown.");
    }

    try {
      client.destroy();
      logger.info("Discord gateway connection closed.");
    } catch (clientErr) {
      logger.error({ error: clientErr }, "Error destroying Discord client.");
    }

    try {
      await disconnectDatabase();
    } catch (dbErr) {
      logger.error({ error: dbErr }, "Error disconnecting database during shutdown.");
    }

    logger.info({ exitCode }, "PanelCord shutdown complete. Goodbye!");
    process.exit(exitCode);
  };

  process.on("SIGINT", () => void handleShutdown("SIGINT", 0));
  process.on("SIGTERM", () => void handleShutdown("SIGTERM", 0));

  process.on("unhandledRejection", (reason: unknown) => {
    logger.fatal(
      { reason },
      "Unhandled promise rejection detected. Initiating graceful shutdown to prevent unsafe process state...",
    );
    void handleShutdown("unhandledRejection", 1);
  });

  process.on("uncaughtException", (error: Error) => {
    logger.fatal(
      { error },
      "Uncaught exception detected. Initiating graceful shutdown to prevent unsafe process state...",
    );
    void handleShutdown("uncaughtException", 1);
  });

  // Login to Discord Gateway
  try {
    await client.login(env.DISCORD_TOKEN);
  } catch (error) {
    logger.fatal({ error }, "Failed to connect to Discord Gateway. Verify your DISCORD_TOKEN.");
    process.exit(1);
  }
}

main().catch((error) => {
  logger.fatal({ error }, "Fatal startup error.");
  process.exit(1);
});
