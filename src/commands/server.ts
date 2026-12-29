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
    )
    .addSubcommand((sub) =>
      sub
        .setName("status")
        .setDescription("Check live power state and operational status for a linked server")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to check status for")
            .setRequired(false)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("resources")
        .setDescription(
          "Inspect CPU, memory, disk, network counters, and uptime for a linked server",
        )
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to inspect resources for")
            .setRequired(false)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("start")
        .setDescription("Start a linked Pterodactyl server")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to start")
            .setRequired(false)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("stop")
        .setDescription("Gracefully stop a linked Pterodactyl server")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to stop")
            .setRequired(false)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("restart")
        .setDescription("Restart a linked Pterodactyl server")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to restart")
            .setRequired(false)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("kill")
        .setDescription("Forcefully terminate a linked Pterodactyl server (requires confirmation)")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to kill")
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
