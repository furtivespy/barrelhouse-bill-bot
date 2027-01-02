import { describe, expect, test } from "bun:test";
import { Collection, Events, MessageFlags, PermissionsBitField, Routes } from "discord.js";
import { listJsFiles } from "../src/handlers/discover.js";
import EventTypes from "../src/base/EventTypes.js";
import DropStore from "../src/db/drops.js";
import loadEvents from "../src/handlers/events.js";
import {
  loadSlashCommands,
  resolveDevGuildId,
  registerSlashCommands,
} from "../src/handlers/slashcommands.js";
import { inButtonCustomId } from "../src/util/dropPost.js";
import { dropPostText, isEphemeralPayload, isValidDropV2Payload } from "./helpers/dropV2.js";
import path from "path";

function silentLogger() {
  return {
    info() {},
    error() {},
    warn() {},
    debug() {},
    cmd() {},
    ready() {},
    time() {},
    log() {},
  };
}

function fakeClient() {
  const registered = {};
  return {
    logger: silentLogger(),
    slash_commands: new Collection(),
    events: new Collection(),
    config: {},
    registered,
    on(name, handler) {
      registered[name] = { bind: "on", handler };
    },
    once(name, handler) {
      registered[name] = { bind: "once", handler };
    },
  };
}

describe("file discovery", () => {
  test("lists slash command and event files so adding a file is enough", () => {
    const commands = listJsFiles(path.join(import.meta.dir, "../src/commands/slash"));
    const events = listJsFiles(path.join(import.meta.dir, "../src/events"));

    expect(commands.some((file) => file.endsWith("ping.js"))).toBe(true);
    expect(commands.some((file) => file.endsWith("status.js"))).toBe(true);
    expect(commands.some((file) => file.endsWith("settings.js"))).toBe(true);
    expect(commands.some((file) => file.endsWith("drop.js"))).toBe(true);
    expect(events.some((file) => file.endsWith("ready.js"))).toBe(true);
    expect(events.some((file) => file.endsWith("interactionCreate.js"))).toBe(true);
    expect(commands.some((file) => file.endsWith("voiceCreate.js"))).toBe(false);
    expect(events.some((file) => file.endsWith("voiceStateUpdate.js"))).toBe(false);
  });
});

describe("slash command loader", () => {
  test("auto-discovers ping, settings, status, and drop without a Discord token", async () => {
    const logs = [];
    const client = fakeClient();
    client.logger = {
      ...silentLogger(),
      info(content) {
        logs.push(content);
      },
    };

    const commands = await loadSlashCommands(client, { register: false });

    expect(client.slash_commands.get("ping")?.data.name).toBe("ping");
    expect(client.slash_commands.get("status")?.data.name).toBe("status");
    expect(client.slash_commands.get("settings")?.data.name).toBe("settings");
    expect(client.slash_commands.get("settings")?.conf.permLevel).toBe("Administrator");
    expect(client.slash_commands.get("drop")?.data.name).toBe("drop");
    expect(client.slash_commands.get("drop")?.conf.permLevel).toBe("User");
    const names = commands.map((command) => command.data.name).sort();
    expect(names).toEqual(["drop", "ping", "settings", "status"]);
    expect(client.slash_commands.get("voice-create")).toBeUndefined();
    expect(logs.some((line) => String(line).includes("Loading Slash Command: ping."))).toBe(
      true
    );
    expect(
      logs.some((line) => String(line).includes("Loading Slash Command: status."))
    ).toBe(true);
    expect(
      logs.some((line) => String(line).includes("Loading Slash Command: settings."))
    ).toBe(true);
    expect(logs.some((line) => String(line).includes("Loading Slash Command: drop."))).toBe(
      true
    );
  });

  test("resolveDevGuildId prefers env, then config, and has no hardcoded guild", () => {
    expect(resolveDevGuildId({ environment: "production" }, {})).toBeNull();
    expect(resolveDevGuildId({ environment: "development" }, {})).toBeNull();
    expect(
      resolveDevGuildId(
        { environment: "production", devGuildId: "111" },
        { DEV_GUILD_ID: "222" }
      )
    ).toBe("222");
    expect(
      resolveDevGuildId({ environment: "production", devGuildId: "111" }, {})
    ).toBe("111");
    expect(
      resolveDevGuildId({ environment: "development", devGuildId: "   " }, { DEV_GUILD_ID: "" })
    ).toBeNull();
    expect(
      resolveDevGuildId({ environment: "production", devGuildId: "" }, { DEV_GUILD_ID: "" })
    ).toBeNull();
  });
});

describe("event handler", () => {
  test("registers clientReady and interactionCreate without a Discord token", async () => {
    const client = fakeClient();
    await loadEvents(client);

    expect(EventTypes.READY).toBe(Events.ClientReady);
    expect(EventTypes.READY).toBe("clientReady");
    expect(typeof client.registered.clientReady.handler).toBe("function");
    expect(client.registered.clientReady.bind).toBe("once");
    expect(client.registered.ready).toBeUndefined();
    expect(typeof client.registered.interactionCreate.handler).toBe("function");
    expect(client.registered.interactionCreate.bind).toBe("on");
    expect(client.events.get("ready")?.help.eventType).toBe("clientReady");
    expect(client.events.get("interactionCreate")?.help.eventType).toBe(
      "interactionCreate"
    );
    expect(client.events.get("voiceStateUpdate")).toBeUndefined();
    expect(client.registered.voiceStateUpdate).toBeUndefined();
  });

  test("clientReady fetches application into appInfo for Bot Owner checks", async () => {
    const client = fakeClient();
    await loadEvents(client);
    const appInfo = { owner: { id: "boss" } };
    client.application = {
      async fetch() {
        return appInfo;
      },
    };

    await client.registered.clientReady.handler();

    expect(client.appInfo).toBe(appInfo);
  });

  test("clientReady reschedules pending drop closes after a restart", async () => {
    const client = fakeClient();
    const calls = [];
    client.dropCloser = {
      async reschedulePending() {
        calls.push("reschedule");
      },
    };
    await loadEvents(client);
    await client.registered.clientReady.handler();
    expect(calls).toEqual(["reschedule"]);
  });

  test("interactionCreate routes a ping button through the loaded command", async () => {
    const client = fakeClient();
    await loadSlashCommands(client);
    await loadEvents(client);

    const replies = [];
    await client.registered.interactionCreate.handler({
      isCommand: () => false,
      isChatInputCommand: () => false,
      isAutocomplete: () => false,
      isButton: () => true,
      isAnySelectMenu: () => false,
      isModalSubmit: () => false,
      deferred: false,
      replied: false,
      createdTimestamp: Date.now(),
      customId: "ping:again",
      options: { getSubcommand: () => null },
      user: { id: "user-1" },
      reply: async (payload) => {
        replies.push(payload);
      },
    });

    expect(isValidDropV2Payload(replies[0])).toBe(true);
    expect(isEphemeralPayload(replies[0])).toBe(true);
    expect(dropPostText(replies[0])).toContain("Pong again!");
  });

  test("interactionCreate routes a drop In button by customId prefix", async () => {
    const client = fakeClient();
    client.drops = new DropStore({ filename: ":memory:" });
    const drop = client.drops.createDrop({
      guildId: "guild-1",
      channelId: "channel-1",
      bottleName: "Weller Antique",
      bottleLimit: 2,
      createdBy: "mod-1",
    });
    await loadSlashCommands(client);
    await loadEvents(client);

    const replies = [];
    const edits = [];
    await client.registered.interactionCreate.handler({
      isCommand: () => false,
      isChatInputCommand: () => false,
      isAutocomplete: () => false,
      isButton: () => true,
      isAnySelectMenu: () => false,
      isModalSubmit: () => false,
      deferred: false,
      replied: false,
      createdTimestamp: Date.now(),
      customId: inButtonCustomId(drop.id),
      options: { getSubcommand: () => null },
      user: { id: "user-1" },
      reply: async (payload) => {
        replies.push(payload);
      },
      message: {
        edit: async (payload) => {
          edits.push(payload);
        },
      },
    });

    expect(isValidDropV2Payload(replies[0])).toBe(true);
    expect(isEphemeralPayload(replies[0])).toBe(true);
    expect(dropPostText(replies[0])).toContain("## Weller Antique");
    expect(dropPostText(replies[0])).toContain("You're in (#1)");
    expect(isValidDropV2Payload(edits[0])).toBe(true);
    expect(dropPostText(edits[0])).toContain("**Sign-ups:** 1/2 in, 0 waitlisted");
    expect(client.drops.getSignup(drop.id, "user-1").status).toBe("allocated");
    client.drops.close();
  });
});

describe("slash command registration", () => {
  test("registers to a guild when DEV_GUILD_ID is set, otherwise globally", async () => {
    const puts = [];
    const rest = {
      async put(route, payload) {
        puts.push({ route, payload });
      },
    };
    const client = fakeClient();
    client.config = { token: "t", clientId: "client-1", environment: "production" };
    const commands = await loadSlashCommands(client);

    const guild = await registerSlashCommands(client, commands, {
      rest,
      env: { DEV_GUILD_ID: "999" },
    });
    expect(guild).toEqual({
      scope: "guild",
      guildId: "999",
      count: commands.length,
    });

    const global = await registerSlashCommands(client, commands, {
      rest,
      env: {},
    });
    expect(global).toEqual({ scope: "global", count: commands.length });
    expect(puts).toHaveLength(2);
    expect(puts[0].payload.body).toHaveLength(commands.length);
    expect(puts[1].payload.body).toHaveLength(commands.length);
    expect(puts[0].payload.body.map((cmd) => cmd.name)).toEqual(
      expect.arrayContaining(["drop", "ping", "settings", "status"])
    );
  });

  test("empty config.devGuildId registers globally rather than a bogus guild", async () => {
    const puts = [];
    const rest = {
      async put(route, payload) {
        puts.push({ route, payload });
      },
    };
    const client = fakeClient();
    client.config = {
      token: "t",
      clientId: "client-1",
      environment: "development",
      devGuildId: "",
    };
    const commands = await loadSlashCommands(client);

    expect(resolveDevGuildId(client.config, { DEV_GUILD_ID: "" })).toBeNull();

    const result = await registerSlashCommands(client, commands, {
      rest,
      env: { DEV_GUILD_ID: "" },
    });

    expect(result).toEqual({ scope: "global", count: commands.length });
    expect(result.guildId).toBeUndefined();
    expect(puts).toHaveLength(1);
    expect(puts[0].route).toEqual(Routes.applicationCommands("client-1"));
    expect(String(puts[0].route)).not.toMatch(/guilds/);
  });

  test("QA_UNLOCK_ADMIN_COMMANDS=1 registers /settings without Administrator default permissions", async () => {
    const puts = [];
    const rest = {
      async put(route, payload) {
        puts.push({ route, payload });
      },
    };
    const warnings = [];
    const client = fakeClient();
    client.config = { token: "t", clientId: "client-1", environment: "development" };
    client.logger = {
      ...silentLogger(),
      warn(content) {
        warnings.push(content);
      },
    };

    const unlockedCommands = await loadSlashCommands(client, {
      env: { QA_UNLOCK_ADMIN_COMMANDS: "1" },
    });
    expect(client.qaUnlockAdminCommands).toBe(true);
    expect(
      warnings.some((line) => String(line).includes("QA_UNLOCK_ADMIN_COMMANDS"))
    ).toBe(true);

    await registerSlashCommands(client, unlockedCommands, {
      rest,
      env: { QA_UNLOCK_ADMIN_COMMANDS: "1", DEV_GUILD_ID: "999" },
    });

    const unlockedBody = puts[0].payload.body;
    const unlockedSettings = unlockedBody.find((cmd) => cmd.name === "settings");
    const unlockedDrop = unlockedBody.find((cmd) => cmd.name === "drop");
    expect(unlockedSettings.default_member_permissions).toBeNull();
    expect(unlockedDrop.default_member_permissions).toBeUndefined();
    expect(client.slash_commands.get("settings").data.toJSON().default_member_permissions).toBe(
      String(PermissionsBitField.Flags.Administrator)
    );
  });

  test("unset QA_UNLOCK_ADMIN_COMMANDS keeps Administrator on /settings", async () => {
    const puts = [];
    const rest = {
      async put(_route, payload) {
        puts.push(payload);
      },
    };
    const client = fakeClient();
    client.config = { token: "t", clientId: "client-1", environment: "production" };
    const commands = await loadSlashCommands(client, { env: {} });
    expect(client.qaUnlockAdminCommands).toBe(false);

    await registerSlashCommands(client, commands, { rest, env: {} });

    const settings = puts[0].body.find((cmd) => cmd.name === "settings");
    const drop = puts[0].body.find((cmd) => cmd.name === "drop");
    expect(settings.default_member_permissions).toBe(
      String(PermissionsBitField.Flags.Administrator)
    );
    expect(drop.default_member_permissions).toBeUndefined();
  });

  test("warns in development when registering globally because no guild id is set", async () => {
    const warnings = [];
    const client = fakeClient();
    client.config = { token: "t", clientId: "client-1", environment: "development" };
    client.logger = {
      ...silentLogger(),
      warn(content) {
        warnings.push(content);
      },
    };
    const commands = await loadSlashCommands(client);
    const result = await registerSlashCommands(client, commands, {
      rest: { async put() {} },
      env: {},
    });
    expect(result.scope).toBe("global");
    expect(warnings.some((line) => String(line).includes("DEV_GUILD_ID"))).toBe(true);
  });
});
