import { ActivityType, Events } from "discord.js";
import type { Client } from "discord.js";
import type { Event } from "../types/event.js";
import { logger } from "../utils/logger.js";
import { APP_NAME, APP_VERSION } from "../config/constants.js";
import { isDatabaseConnected } from "../database/index.js";
import { sharedDashboardService } from "../services/dashboardService.js";
import { sharedMonitoringScheduler } from "../services/monitoringSchedulerService.js";
import { sharedNotificationDeliveryService } from "../services/notificationDeliveryService.js";

export const readyEvent: Event<Events.ClientReady> = {
  name: Events.ClientReady,
  once: true,
  execute(client: Client<true>) {
    logger.info(
      {
        botTag: client.user.tag,
        guildCount: client.guilds.cache.size,
        version: APP_VERSION,
      },
      `⚡ ${APP_NAME} is online and connected to Discord Gateway!`,
    );

    client.user.setActivity({
      name: "Pterodactyl servers | /about",
      type: ActivityType.Custom,
    });

    sharedDashboardService.setClient(client);
    sharedDashboardService.bindDomainEvents();
    sharedNotificationDeliveryService.setClient(client);
    sharedNotificationDeliveryService.start();

    if (isDatabaseConnected()) {
      void sharedDashboardService
        .recoverDashboardsOnStartup()
        .then((summary) => {
          logger.info(summary, "Completed persistent dashboard startup recovery check");
        })
        .catch((err) => {
          logger.warn({ err }, "Dashboard startup recovery encountered an unexpected error");
        });

      void sharedMonitoringScheduler
        .start()
        .then(() => {
          logger.info(
            sharedMonitoringScheduler.getStats(),
            "Adaptive monitoring scheduler started",
          );
        })
        .catch((err) => {
          logger.warn({ err }, "Failed to start adaptive monitoring scheduler");
        });
    }
  },
};

export default readyEvent;
