import { ChannelType, SlashCommandBuilder } from "discord.js";
import type { Command } from "../types/command.js";
import { dashboardWorkflowService } from "../services/dashboardWorkflowService.js";

export const dashboardCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("dashboard")
    .setDescription("Create, view, refresh, configure and remove persistent server dashboards")
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName("setup")
        .setDescription("Create a persistent interactive dashboard for a linked server")
        .addStringOption((opt) =>
          opt
            .setName("name")
            .setDescription("Unique name for this dashboard (e.g. Survival-Panel)")
            .setMaxLength(64)
            .setRequired(true),
        )
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to display on the dashboard")
            .setAutocomplete(true)
            .setRequired(true),
        )
        .addRoleOption((opt) =>
          opt
            .setName("audience_role")
            .setDescription("Discord role authorized to view/access this private dashboard")
            .setRequired(true),
        )
        .addChannelOption((opt) =>
          opt
            .setName("channel")
            .setDescription(
              "Existing private text channel to use (omit to auto-create a private channel)",
            )
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
        )
        .addStringOption((opt) =>
          opt
            .setName("channel_name")
            .setDescription("Channel name when creating a new private dashboard channel")
            .setMaxLength(90),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("allow_server_selection")
            .setDescription("Allow authorized users to switch servers on this dashboard"),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName("list").setDescription("List configured dashboards accessible in this server"),
    )
    .addSubcommand((sub) =>
      sub
        .setName("refresh")
        .setDescription("Manually refresh a dashboard message with live telemetry")
        .addStringOption((opt) =>
          opt
            .setName("dashboard")
            .setDescription("Dashboard name or ID to refresh")
            .setAutocomplete(true)
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("settings")
        .setDescription("View or update settings for a persistent dashboard")
        .addStringOption((opt) =>
          opt
            .setName("dashboard")
            .setDescription("Dashboard name or ID to inspect or update")
            .setAutocomplete(true)
            .setRequired(true),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("allow_server_selection")
            .setDescription("Enable or disable server switching on this dashboard"),
        )
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Reassign the server displayed by this dashboard")
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("remove")
        .setDescription("Remove a persistent dashboard configuration and delete its message")
        .addStringOption((opt) =>
          opt
            .setName("dashboard")
            .setDescription("Dashboard name or ID to remove")
            .setAutocomplete(true)
            .setRequired(true),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("delete_channel")
            .setDescription("Also delete the channel ONLY if PanelCord created it as private"),
        ),
    ),

  async execute(interaction) {
    await dashboardWorkflowService.handleCommand(interaction);
  },

  async autocomplete(interaction) {
    await dashboardWorkflowService.handleAutocomplete(interaction);
  },
};
