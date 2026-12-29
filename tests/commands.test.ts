import { describe, expect, it } from "vitest";
import {
  commands,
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
} from "../src/commands/index.js";

describe("Slash Commands", () => {
  it("registers ping, about, panel, server, permissions, audit, dashboard, monitor, alerts, and console commands", () => {
    expect(commands).toContain(pingCommand);
    expect(commands).toContain(aboutCommand);
    expect(commands).toContain(panelCommand);
    expect(commands).toContain(serverCommand);
    expect(commands).toContain(permissionsCommand);
    expect(commands).toContain(auditCommand);
    expect(commands).toContain(dashboardCommand);
    expect(commands).toContain(monitorCommand);
    expect(commands).toContain(alertsCommand);
    expect(commands).toContain(consoleCommand);
  });

  it("ensures permissions, audit, dashboard, monitor, alerts, and console commands expose expected subcommands", () => {
    const permSubs = permissionsCommand.data.toJSON().options?.map((o) => o.name) ?? [];
    expect(permSubs).toEqual(
      expect.arrayContaining(["setup", "grant", "revoke", "list", "check", "reset"]),
    );
    const auditSubs = auditCommand.data.toJSON().options?.map((o) => o.name) ?? [];
    expect(auditSubs).toEqual(expect.arrayContaining(["list", "settings", "channel", "retention"]));
    const dashSubs = dashboardCommand.data.toJSON().options?.map((o) => o.name) ?? [];
    expect(dashSubs).toEqual(
      expect.arrayContaining(["setup", "list", "refresh", "settings", "remove"]),
    );
    const monSubs = monitorCommand.data.toJSON().options?.map((o) => o.name) ?? [];
    expect(monSubs).toEqual(
      expect.arrayContaining(["setup", "enable", "disable", "status", "settings", "list"]),
    );
    const alertSubs = alertsCommand.data.toJSON().options?.map((o) => o.name) ?? [];
    expect(alertSubs).toEqual(
      expect.arrayContaining(["setup", "list", "settings", "enable", "disable", "test"]),
    );
    const consoleSubs = consoleCommand.data.toJSON().options?.map((o) => o.name) ?? [];
    expect(consoleSubs).toEqual(expect.arrayContaining(["command", "logs"]));
  });

  it("ensures ping command structure is valid", () => {
    expect(pingCommand.data.name).toBe("ping");
    expect(typeof pingCommand.data.description).toBe("string");
    expect(typeof pingCommand.execute).toBe("function");
  });

  it("ensures about command structure is valid", () => {
    expect(aboutCommand.data.name).toBe("about");
    expect(typeof aboutCommand.data.description).toBe("string");
    expect(typeof aboutCommand.execute).toBe("function");
  });

  it("ensures panel command structure is valid with subcommands", () => {
    expect(panelCommand.data.name).toBe("panel");
    expect(typeof panelCommand.data.description).toBe("string");
    expect(typeof panelCommand.execute).toBe("function");
    expect(typeof panelCommand.autocomplete).toBe("function");

    const json = panelCommand.data.toJSON();
    const subcommands = json.options?.map((opt) => opt.name) ?? [];
    expect(subcommands).toContain("connect");
    expect(subcommands).toContain("disconnect");
    expect(subcommands).toContain("list");
    expect(subcommands).toContain("status");
    expect(subcommands).toContain("settings");
  });

  it("ensures server command structure is valid with subcommands", () => {
    expect(serverCommand.data.name).toBe("server");
    expect(typeof serverCommand.data.description).toBe("string");
    expect(typeof serverCommand.execute).toBe("function");
    expect(typeof serverCommand.autocomplete).toBe("function");

    const json = serverCommand.data.toJSON();
    const subcommands = json.options?.map((opt) => opt.name) ?? [];
    expect(subcommands).toContain("discover");
    expect(subcommands).toContain("list");
    expect(subcommands).toContain("link");
    expect(subcommands).toContain("unlink");
    expect(subcommands).toContain("info");
    expect(subcommands).toContain("status");
    expect(subcommands).toContain("resources");
    expect(subcommands).toContain("start");
    expect(subcommands).toContain("stop");
    expect(subcommands).toContain("restart");
    expect(subcommands).toContain("kill");
  });
});
