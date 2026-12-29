import type { Command } from "../types/command.js";
import { pingCommand } from "./utility/ping.js";
import { aboutCommand } from "./utility/about.js";
import { panelCommand } from "./panel.js";
import { serverCommand } from "./server.js";
import { permissionsCommand } from "./permissions.js";
import { auditCommand } from "./audit.js";
import { dashboardCommand } from "./dashboard.js";
import { monitorCommand } from "./monitor.js";
import { alertsCommand } from "./alerts.js";
import { consoleCommand } from "./console.js";

export const commands: Command[] = [
  pingCommand,
  aboutCommand,
  panelCommand,
  serverCommand,
  permissionsCommand,
  auditCommand,
  dashboardCommand,
  monitorCommand,
  alertsCommand,
  consoleCommand,
];

export {
  pingCommand,
  aboutCommand,
  panelCommand,
  serverCommand,
  permissionsCommand,
  auditCommand,
  dashboardCommand,
  monitorCommand,
  alertsCommand,
  consoleCommand,
};
