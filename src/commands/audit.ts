import { ChannelType, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import type { Command } from "../types/command.js";
import {
  AUDIT_OUTCOMES,
  MAX_MAX_EVENTS,
  MAX_RETENTION_DAYS,
  MIN_MAX_EVENTS,
  MIN_RETENTION_DAYS,
} from "../services/auditService.js";
import { auditWorkflowService } from "../services/auditWorkflowService.js";

export const auditCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("audit")
    .setDescription("View persistent activity logs and configure guild auditing")
    .setDMPermission(false)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((sub) =>
      sub
        .setName("list")
        .setDescription("View paginated persistent audit events for this server")
        .addUserOption((opt) =>
          opt.setName("user").setDescription("Filter events by acting Discord user"),
        )
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Filter events by linked server")
            .setAutocomplete(true),
        )
        .addStringOption((opt) =>
          opt
            .setName("action")
            .setDescription("Filter events by action name")
            .setAutocomplete(true),
        )
        .addStringOption((opt) =>
          opt
            .setName("outcome")
            .setDescription("Filter events by outcome")
            .addChoices(
              ...AUDIT_OUTCOMES.map((outcome) => ({
                name: outcome,
                value: outcome,
              })),
            ),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("settings")
        .setDescription("View the current audit channel and retention settings"),
    )
    .addSubcommand((sub) =>
      sub
        .setName("channel")
        .setDescription("Configure or disable the Discord channel for audit notifications")
        .addChannelOption((opt) =>
          opt
            .setName("channel")
            .setDescription("Text channel to receive audit embeds (omit to disable)")
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("retention")
        .setDescription("Configure bounded audit log retention policy")
        .addIntegerOption((opt) =>
          opt
            .setName("days")
            .setDescription(
              `Days to retain audit events (${MIN_RETENTION_DAYS}-${MAX_RETENTION_DAYS})`,
            )
            .setMinValue(MIN_RETENTION_DAYS)
            .setMaxValue(MAX_RETENTION_DAYS)
            .setRequired(true),
        )
        .addIntegerOption((opt) =>
          opt
            .setName("max_events")
            .setDescription(
              `Maximum stored events for this guild (${MIN_MAX_EVENTS}-${MAX_MAX_EVENTS})`,
            )
            .setMinValue(MIN_MAX_EVENTS)
            .setMaxValue(MAX_MAX_EVENTS),
        ),
    ),

  async execute(interaction) {
    await auditWorkflowService.handleCommand(interaction);
  },

  async autocomplete(interaction) {
    await auditWorkflowService.handleAutocomplete(interaction);
  },
};
