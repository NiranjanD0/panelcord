import { SlashCommandBuilder } from "discord.js";
import type { Command } from "../types/command.js";
import { monitoringWorkflowService } from "../services/monitoringWorkflowService.js";
import { MONITORING_BOUNDS } from "../services/monitoringSchedulerService.js";

export const monitorCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("monitor")
    .setDescription("Configure and inspect adaptive Pterodactyl server monitoring")
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName("setup")
        .setDescription("Configure guild-wide monitoring defaults or per-server interval overrides")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server (omit to configure guild-wide monitoring defaults)")
            .setAutocomplete(true),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("default_enabled")
            .setDescription("Enable monitoring automatically for linked servers (guild-wide only)"),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("starting_stopping_sec")
            .setDescription(
              `Poll interval during starting/stopping (${MONITORING_BOUNDS.startingStoppingSec.min}-${MONITORING_BOUNDS.startingStoppingSec.max}s)`,
            )
            .setMinValue(MONITORING_BOUNDS.startingStoppingSec.min)
            .setMaxValue(MONITORING_BOUNDS.startingStoppingSec.max),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("active_running_sec")
            .setDescription(
              `Poll interval when running with recent interactions (${MONITORING_BOUNDS.activeRunningSec.min}-${MONITORING_BOUNDS.activeRunningSec.max}s)`,
            )
            .setMinValue(MONITORING_BOUNDS.activeRunningSec.min)
            .setMaxValue(MONITORING_BOUNDS.activeRunningSec.max),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("idle_running_sec")
            .setDescription(
              `Poll interval when running without recent interactions (${MONITORING_BOUNDS.idleRunningSec.min}-${MONITORING_BOUNDS.idleRunningSec.max}s)`,
            )
            .setMinValue(MONITORING_BOUNDS.idleRunningSec.min)
            .setMaxValue(MONITORING_BOUNDS.idleRunningSec.max),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("offline_sec")
            .setDescription(
              `Poll interval when offline (${MONITORING_BOUNDS.offlineSec.min}-${MONITORING_BOUNDS.offlineSec.max}s)`,
            )
            .setMinValue(MONITORING_BOUNDS.offlineSec.min)
            .setMaxValue(MONITORING_BOUNDS.offlineSec.max),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("suspended_sec")
            .setDescription(
              `Poll interval when suspended (${MONITORING_BOUNDS.suspendedSec.min}-${MONITORING_BOUNDS.suspendedSec.max}s)`,
            )
            .setMinValue(MONITORING_BOUNDS.suspendedSec.min)
            .setMaxValue(MONITORING_BOUNDS.suspendedSec.max),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("metadata_sec")
            .setDescription(
              `Server metadata refresh interval (${MONITORING_BOUNDS.metadataSec.min}-${MONITORING_BOUNDS.metadataSec.max}s)`,
            )
            .setMinValue(MONITORING_BOUNDS.metadataSec.min)
            .setMaxValue(MONITORING_BOUNDS.metadataSec.max),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("dashboard_edit_sec")
            .setDescription(
              `Minimum interval between automatic dashboard edits (${MONITORING_BOUNDS.dashboardEditSec.min}-${MONITORING_BOUNDS.dashboardEditSec.max}s)`,
            )
            .setMinValue(MONITORING_BOUNDS.dashboardEditSec.min)
            .setMaxValue(MONITORING_BOUNDS.dashboardEditSec.max),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("max_backoff_sec")
            .setDescription(
              `Maximum unreachable exponential backoff (${MONITORING_BOUNDS.maxBackoffSec.min}-${MONITORING_BOUNDS.maxBackoffSec.max}s)`,
            )
            .setMinValue(MONITORING_BOUNDS.maxBackoffSec.min)
            .setMaxValue(MONITORING_BOUNDS.maxBackoffSec.max),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("enable")
        .setDescription("Enable background monitoring for a server or guild-wide default")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server (omit for guild-wide default)")
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("disable")
        .setDescription("Disable background monitoring for a server or guild-wide default")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server (omit for guild-wide default)")
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("status")
        .setDescription("Inspect monitoring engine status or cached telemetry health for a server")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to inspect (omit for overall engine status)")
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("settings")
        .setDescription("Display guild default or server-specific monitoring intervals")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to inspect (omit for guild-wide defaults)")
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName("list").setDescription("List monitored servers and current telemetry status"),
    ),
  async execute(interaction) {
    const subcommand = interaction.options.getSubcommand();
    switch (subcommand) {
      case "setup":
        await monitoringWorkflowService.handleSetup(interaction);
        return;
      case "enable":
        await monitoringWorkflowService.handleToggle(interaction, true);
        return;
      case "disable":
        await monitoringWorkflowService.handleToggle(interaction, false);
        return;
      case "status":
        await monitoringWorkflowService.handleStatus(interaction);
        return;
      case "settings":
        await monitoringWorkflowService.handleSettings(interaction);
        return;
      case "list":
        await monitoringWorkflowService.handleList(interaction);
        return;
    }
  },
  async autocomplete(interaction) {
    await monitoringWorkflowService.handleAutocomplete(interaction);
  },
};

export default monitorCommand;
