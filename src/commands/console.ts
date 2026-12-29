import { SlashCommandBuilder } from "discord.js";
import type { Command } from "../types/command.js";
import { consoleWorkflowService } from "../services/consoleWorkflowService.js";
import { DEFAULT_CONSOLE_LOG_LINES, MAX_CONSOLE_LOG_LINES } from "../services/consoleFormatting.js";
import { MAX_CONSOLE_COMMAND_LENGTH } from "../services/pterodactyl/types/index.js";

export const consoleCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("console")
    .setDescription("Execute a console command or view bounded recent console logs")
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName("command")
        .setDescription("Send a single console command to an authorized running server")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to send the command to")
            .setAutocomplete(true)
            .setRequired(true),
        )
        .addStringOption((opt) =>
          opt
            .setName("command")
            .setDescription("Console command string to submit to the server")
            .setMinLength(1)
            .setMaxLength(MAX_CONSOLE_COMMAND_LENGTH)
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("logs")
        .setDescription("Fetch sanitized recent console logs from a running server")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Linked server to retrieve recent logs from")
            .setAutocomplete(true)
            .setRequired(true),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("lines")
            .setDescription(
              `Number of recent lines to display (default ${DEFAULT_CONSOLE_LOG_LINES}, max ${MAX_CONSOLE_LOG_LINES})`,
            )
            .setMinValue(1)
            .setMaxValue(MAX_CONSOLE_LOG_LINES),
        ),
    ),
  async execute(interaction) {
    const subcommand = interaction.options.getSubcommand();
    switch (subcommand) {
      case "command":
        await consoleWorkflowService.handleCommand(interaction);
        return;
      case "logs":
        await consoleWorkflowService.handleLogs(interaction);
        return;
    }
  },
  async autocomplete(interaction) {
    await consoleWorkflowService.handleAutocomplete(interaction);
  },
};

export default consoleCommand;
