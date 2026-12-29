import { ChannelType, SlashCommandBuilder } from "discord.js";
import type { Command } from "../types/command.js";
import { alertWorkflowService } from "../services/alertWorkflowService.js";

export const alertsCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("alerts")
    .setDescription("Configure and test lifecycle and resource threshold alerts")
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName("setup")
        .setDescription(
          "Configure alert destination channel, mentions, and lifecycle event toggles",
        )
        .addChannelOption((opt) =>
          opt
            .setName("channel")
            .setDescription("Private text channel to receive alert embeds")
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
        )
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server for override (omit for guild-wide default)")
            .setAutocomplete(true),
        )
        .addRoleOption((opt) =>
          opt
            .setName("mention_role")
            .setDescription("Authorized Discord role to mention on critical alerts"),
        )
        .addBooleanOption((opt) =>
          opt.setName("clear_mentions").setDescription("Clear configured role mentions"),
        )
        .addBooleanOption((opt) =>
          opt.setName("enabled").setDescription("Enable or disable this alert configuration"),
        )
        .addBooleanOption((opt) =>
          opt.setName("notify_unexpected_shutdown").setDescription("Alert on unexpected shutdowns"),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("notify_offline")
            .setDescription("Alert when server goes offline intentionally"),
        )
        .addBooleanOption((opt) =>
          opt.setName("notify_running").setDescription("Alert when server enters running state"),
        )
        .addBooleanOption((opt) =>
          opt.setName("notify_starting").setDescription("Alert when server begins starting"),
        )
        .addBooleanOption((opt) =>
          opt.setName("notify_stopping").setDescription("Alert when server begins stopping"),
        )
        .addBooleanOption((opt) =>
          opt.setName("notify_suspended").setDescription("Alert when server becomes suspended"),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("notify_unreachable")
            .setDescription("Alert when panel or daemon is unreachable"),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("notify_recovered")
            .setDescription("Alert when connectivity or threshold recovers"),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("settings")
        .setDescription("View or configure CPU, memory, disk thresholds, hysteresis and cooldowns")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server (omit for guild-wide default)")
            .setAutocomplete(true),
        )
        .addBooleanOption((opt) =>
          opt.setName("cpu_alerts_enabled").setDescription("Toggle CPU alerts"),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("cpu_warning_percent")
            .setDescription("CPU allocation warning threshold (%)")
            .setMinValue(1)
            .setMaxValue(100),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("cpu_critical_percent")
            .setDescription("CPU allocation critical threshold (%)")
            .setMinValue(1)
            .setMaxValue(100),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("cpu_warning_raw_percent")
            .setDescription("Explicit raw CPU warning % for unlimited CPU servers")
            .setMinValue(1)
            .setMaxValue(10000),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("cpu_critical_raw_percent")
            .setDescription("Explicit raw CPU critical % for unlimited CPU servers")
            .setMinValue(1)
            .setMaxValue(10000),
        )
        .addBooleanOption((opt) =>
          opt.setName("memory_alerts_enabled").setDescription("Toggle memory threshold alerts"),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("memory_warning_percent")
            .setDescription("Memory warning threshold (%)")
            .setMinValue(1)
            .setMaxValue(100),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("memory_critical_percent")
            .setDescription("Memory critical threshold (%)")
            .setMinValue(1)
            .setMaxValue(100),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("memory_warning_mb")
            .setDescription("Explicit MiB memory warning fallback when memory limit is unlimited")
            .setMinValue(1),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("memory_critical_mb")
            .setDescription("Explicit MiB memory critical fallback when memory limit is unlimited")
            .setMinValue(1),
        )
        .addBooleanOption((opt) =>
          opt.setName("disk_alerts_enabled").setDescription("Toggle disk threshold alerts"),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("disk_warning_percent")
            .setDescription("Disk warning threshold (%)")
            .setMinValue(1)
            .setMaxValue(100),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("disk_critical_percent")
            .setDescription("Disk critical threshold (%)")
            .setMinValue(1)
            .setMaxValue(100),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("disk_warning_mb")
            .setDescription("Explicit MiB disk warning fallback when disk limit is unlimited")
            .setMinValue(1),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("disk_critical_mb")
            .setDescription("Explicit MiB disk critical fallback when disk limit is unlimited")
            .setMinValue(1),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("consecutive_samples")
            .setDescription("Consecutive polls required above threshold before firing (1-20)")
            .setMinValue(1)
            .setMaxValue(20),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("hysteresis_percent")
            .setDescription("Recovery hysteresis margin (%) to prevent alert flapping (0-50)")
            .setMinValue(0)
            .setMaxValue(50),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("cooldown_seconds")
            .setDescription("Per-alert cooldown between notifications in seconds (30-86400)")
            .setMinValue(30)
            .setMaxValue(86400),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("enable")
        .setDescription("Enable alerts for a server or guild-wide default")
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
        .setDescription("Disable alerts for a server or guild-wide default")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server (omit for guild-wide default)")
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName("list").setDescription("List configured alert rules accessible in this server"),
    )
    .addSubcommand((sub) =>
      sub
        .setName("test")
        .setDescription("Validate alert channel safety and send a test alert notification")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server override to test (omit to test guild-wide default)")
            .setAutocomplete(true),
        ),
    ),
  async execute(interaction) {
    const subcommand = interaction.options.getSubcommand();
    switch (subcommand) {
      case "setup":
        await alertWorkflowService.handleSetup(interaction);
        return;
      case "settings":
        await alertWorkflowService.handleSettings(interaction);
        return;
      case "enable":
        await alertWorkflowService.handleToggle(interaction, true);
        return;
      case "disable":
        await alertWorkflowService.handleToggle(interaction, false);
        return;
      case "list":
        await alertWorkflowService.handleList(interaction);
        return;
      case "test":
        await alertWorkflowService.handleTest(interaction);
        return;
    }
  },
  async autocomplete(interaction) {
    await alertWorkflowService.handleAutocomplete(interaction);
  },
};

export default alertsCommand;
