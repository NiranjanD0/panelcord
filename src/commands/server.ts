import { PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import type { Command } from "../types/command.js";
import { serverWorkflowService } from "../services/serverWorkflowService.js";

export const serverCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("server")
    .setDescription("Discover, link, inspect, and manage Pterodactyl servers")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((sub) =>
      sub
        .setName("discover")
        .setDescription("Discover accessible servers from a connected Pterodactyl panel")
        .addStringOption((opt) =>
          opt
            .setName("panel")
            .setDescription("Connected panel to discover servers from")
            .setRequired(false)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("list")
        .setDescription("Display servers linked to this Discord server")
        .addStringOption((opt) =>
          opt
            .setName("panel")
            .setDescription("Filter linked servers by panel name")
            .setRequired(false)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("link")
        .setDescription("Link all or selected servers from a connected Pterodactyl panel")
        .addStringOption((opt) =>
          opt
            .setName("panel")
            .setDescription("Connected panel to link servers from")
            .setRequired(false)
            .setAutocomplete(true),
        )
        .addStringOption((opt) =>
          opt
            .setName("mode")
            .setDescription("Whether to link all servers or select specific servers")
            .setRequired(false)
            .addChoices(
              { name: "Link All Accessible Servers", value: "all" },
              { name: "Select Specific Servers", value: "select" },
            ),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("unlink")
        .setDescription("Remove a linked server mapping from this Discord server")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to unlink")
            .setRequired(false)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("info")
        .setDescription("Display metadata and configured resource limits for a linked server")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to inspect")
            .setRequired(false)
            .setAutocomplete(true),
        ),
    ),
  category: "Pterodactyl",
  execute: async (interaction) => {
    await serverWorkflowService.handleCommand(interaction);
  },
  autocomplete: async (interaction) => {
    await serverWorkflowService.handleAutocomplete(interaction);
  },
};

export default serverCommand;
