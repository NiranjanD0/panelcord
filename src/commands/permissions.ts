import { PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import type { Command } from "../types/command.js";
import { permissionWorkflowService } from "../services/permissionWorkflowService.js";

const LEVEL_CHOICES = [
  { name: "Admin", value: "ADMIN" },
  { name: "Operator", value: "OPERATOR" },
  { name: "Viewer", value: "VIEWER" },
] as const;

export const permissionsCommand: Command = {
  data: new SlashCommandBuilder()
    .setName("permissions")
    .setDescription("Configure and inspect PanelCord role-based access control")
    .setDMPermission(false)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((sub) =>
      sub
        .setName("setup")
        .setDescription("Initialize RBAC roles and disable implicit Manage Server access")
        .addRoleOption((opt) =>
          opt.setName("admin_role").setDescription("Discord role for PanelCord Admins"),
        )
        .addRoleOption((opt) =>
          opt.setName("operator_role").setDescription("Discord role for PanelCord Operators"),
        )
        .addRoleOption((opt) =>
          opt.setName("viewer_role").setDescription("Discord role for PanelCord Viewers"),
        )
        .addBooleanOption((opt) =>
          opt
            .setName("recovery_enabled")
            .setDescription(
              "Allow Discord Administrator emergency lockout recovery (default true)",
            ),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("grant")
        .setDescription("Assign a PanelCord role level or grant a granular permission")
        .addStringOption((opt) =>
          opt
            .setName("level")
            .setDescription("Built-in role level to assign to a role")
            .addChoices(...LEVEL_CHOICES),
        )
        .addStringOption((opt) =>
          opt
            .setName("action")
            .setDescription("Specific permission action to explicitly grant")
            .setAutocomplete(true),
        )
        .addRoleOption((opt) =>
          opt.setName("role").setDescription("Discord role to grant access to"),
        )
        .addUserOption((opt) =>
          opt.setName("user").setDescription("Discord user to grant an explicit action to"),
        )
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Optional linked server scope (guild-wide if omitted)")
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("revoke")
        .setDescription("Revoke a role assignment/override or apply an explicit denial")
        .addStringOption((opt) =>
          opt
            .setName("mode")
            .setDescription("Remove an existing rule or apply an explicit DENY")
            .addChoices(
              { name: "Remove role/override", value: "remove" },
              { name: "Explicitly DENY action", value: "deny" },
            ),
        )
        .addRoleOption((opt) => opt.setName("role").setDescription("Target Discord role"))
        .addUserOption((opt) => opt.setName("user").setDescription("Target Discord user"))
        .addStringOption((opt) =>
          opt
            .setName("action")
            .setDescription("Specific permission action to revoke/deny")
            .setAutocomplete(true),
        )
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Optional linked server scope (guild-wide if omitted)")
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("list")
        .setDescription("List configured PanelCord roles and explicit overrides")
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Optional linked server scope to include")
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("check")
        .setDescription("Inspect effective PanelCord permissions for a member")
        .addUserOption((opt) =>
          opt.setName("user").setDescription("Member to inspect (defaults to you)"),
        )
        .addStringOption((opt) =>
          opt
            .setName("server")
            .setDescription("Optional linked server scope to evaluate")
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("reset")
        .setDescription("Reset all PanelCord role assignments and overrides for this guild")
        .addStringOption((opt) =>
          opt
            .setName("mode")
            .setDescription("Choose whether to keep RBAC initialized or uninitialize completely")
            .addChoices(
              { name: "Keep RBAC initialized (safe)", value: "keep_initialized" },
              { name: "Full uninitialize (Owner/Recovery only)", value: "full_reset" },
            ),
        ),
    ),

  async execute(interaction) {
    await permissionWorkflowService.handleCommand(interaction);
  },

  async autocomplete(interaction) {
    await permissionWorkflowService.handleAutocomplete(interaction);
  },
};
