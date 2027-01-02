import { describe, expect, test } from "bun:test";
import {
  ComponentType,
  InteractionContextType,
  PermissionsBitField,
} from "discord.js";
import Drop from "../src/commands/slash/drop.js";
import Ping from "../src/commands/slash/ping.js";
import Settings from "../src/commands/slash/settings.js";
import Status from "../src/commands/slash/status.js";
import {
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  countV2Components,
  countV2TextDisplayChars,
  walkV2Components,
} from "../src/util/discordV2.js";
import { DEFAULT_SETTINGS, getSettings, writeSettings } from "../src/util/settings.js";
import {
  dropPostButtons,
  dropPostContainer,
  dropPostText,
  isEphemeralPayload,
  isValidDropV2Payload,
} from "./helpers/dropV2.js";
import { memoryStore } from "./helpers/memoryStore.js";

function silentLogger() {
  return {
    info() {},
    error() {},
    warn() {},
    debug() {},
    cmd() {},
    ready() {},
    time() {},
  };
}

function avatarClient() {
  return {
    user: {
      displayAvatarURL: () => "https://cdn.example/bot.png",
      tag: "BarrelhouseBill#0000",
    },
    logger: silentLogger(),
  };
}

describe("slash command modules", () => {
  test("load without a Discord token and expose slash metadata", () => {
    const ping = new Ping(avatarClient());
    const status = new Status({ logger: silentLogger() });
    const settings = new Settings({ logger: silentLogger() });
    const drop = new Drop({ logger: silentLogger() });

    expect(ping.data.name).toBe("ping");
    expect(ping.data.description).toBe("Replies with Pong!");
    expect(ping).toBeInstanceOf(Ping);
    expect(ping.conf.permLevel).toBe("User");

    expect(status.data.name).toBe("status");
    expect(status.data.description).toBe(
      "Shows bot uptime, version, and server count"
    );
    expect(status).toBeInstanceOf(Status);
    expect(status.conf.permLevel).toBe("User");

    expect(settings.data.name).toBe("settings");
    expect(settings.conf.permLevel).toBe("Administrator");
    const settingsJson = settings.data.toJSON();
    expect(settingsJson.default_member_permissions).toBe(
      String(PermissionsBitField.Flags.Administrator)
    );
    expect(settingsJson.contexts).toEqual([InteractionContextType.Guild]);
    expect(settingsJson.dm_permission).toBeUndefined();
    expect(settings).toBeInstanceOf(Settings);

    expect(drop.data.name).toBe("drop");
    expect(drop.conf.permLevel).toBe("User");
    expect(drop).toBeInstanceOf(Drop);
    const dropJson = drop.data.toJSON();
    expect(dropJson.options[0].name).toBe("create");
    expect(dropJson.contexts).toEqual([InteractionContextType.Guild]);
    expect(dropJson.dm_permission).toBeUndefined();
  });
});

describe("/ping", () => {
  test("replies with a private V2 container featuring avatar thumbnail, Again button inside, and no console output", async () => {
    const client = avatarClient();
    const ping = new Ping(client);
    const replies = [];
    const logged = [];
    const originalLog = console.log;
    console.log = (...args) => logged.push(args);

    try {
      await ping.execute({
        user: {
          displayAvatarURL: () => "https://cdn.example/user.jpg",
          tag: "Tester#1234",
        },
        client,
        reply: async (payload) => {
          replies.push(payload);
        },
      });
    } finally {
      console.log = originalLog;
    }

    expect(logged).toEqual([]);
    expect(replies).toHaveLength(1);
    const reply = replies[0];
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(isEphemeralPayload(reply)).toBe(true);
    expect(reply.content).toBeUndefined();
    expect(reply.embeds).toBeUndefined();

    const text = dropPostText(reply);
    expect(text).toContain("## Pong!");
    expect(text).not.toContain("EMBED ping Test");
    expect(text).not.toContain("Field 1");
    expect(text).not.toContain("Field 2");

    const container = dropPostContainer(reply);
    const thumbnails = [];
    walkV2Components([container], (comp) => {
      if (comp.type === ComponentType.Thumbnail) {
        thumbnails.push(comp);
      }
    });
    expect(thumbnails).toHaveLength(1);
    expect(thumbnails[0].media.url).toBe("https://cdn.example/bot.png");

    const buttons = dropPostButtons(reply);
    expect(buttons).toHaveLength(1);
    expect(buttons[0].custom_id).toBe(Ping.PING_AGAIN_ID);
    expect(buttons[0].label).toBe("Again");
    expect(Ping.PING_AGAIN_ID.startsWith("ping:")).toBe(true);
  });

  test("falls back cleanly when bot avatar URL is unavailable or non-HTTP", async () => {
    const client = {
      user: { displayAvatarURL: () => "javascript:alert(1)" },
      logger: silentLogger(),
    };
    const ping = new Ping(client);
    const replies = [];

    await ping.execute({
      client,
      reply: async (payload) => replies.push(payload),
    });

    const reply = replies[0];
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(isEphemeralPayload(reply)).toBe(true);
    expect(dropPostText(reply)).toContain("## Pong!");
    const thumbnails = [];
    walkV2Components(reply.components, (comp) => {
      if (comp.type === ComponentType.Thumbnail) {
        thumbnails.push(comp);
      }
    });
    expect(thumbnails).toHaveLength(0);
    expect(dropPostButtons(reply)).toHaveLength(1);
  });

  test("button handler replies with a private V2 container saying Pong again", async () => {
    const ping = new Ping(avatarClient());
    const replies = [];

    await ping.button({
      reply: async (payload) => {
        replies.push(payload);
      },
    });

    expect(replies).toHaveLength(1);
    const reply = replies[0];
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(isEphemeralPayload(reply)).toBe(true);
    expect(reply.content).toBeUndefined();
    expect(reply.embeds).toBeUndefined();
    expect(dropPostText(reply)).toContain("Pong again!");
  });
});

function settingsClient() {
  const store = memoryStore({ default: { ...DEFAULT_SETTINGS } });
  return {
    logger: silentLogger(),
    settings: store,
    getSettings(guild) {
      return getSettings(store, DEFAULT_SETTINGS, guild);
    },
    writeSettings(id, next) {
      return writeSettings(store, id, next);
    },
  };
}

function assertPrivateSettingsV2(payload) {
  expect(isValidDropV2Payload(payload)).toBe(true);
  expect(isEphemeralPayload(payload)).toBe(true);
  expect(payload.content).toBeUndefined();
  expect(payload.embeds).toBeUndefined();
  expect(payload.allowedMentions).toEqual({ parse: [] });
  expect(countV2Components(payload.components)).toBeLessThanOrEqual(MAX_V2_COMPONENTS);
  expect(countV2TextDisplayChars(payload.components)).toBeLessThanOrEqual(MAX_V2_TEXT_CHARS);
}

describe("/settings", () => {
  test("show renders a private V2 container with setting rows, unset dropChannel explanation, and collapsed commands", async () => {
    const client = settingsClient();
    client.writeSettings("guild-1", { modRole: "Mods" });
    const command = new Settings(client);
    const replies = [];

    await command.execute({
      guildId: "guild-1",
      guild: { id: "guild-1" },
      options: { getSubcommand: () => "show", getString: () => null },
      reply: async (payload) => replies.push(payload),
    });

    const reply = replies[0];
    assertPrivateSettingsV2(reply);
    const text = dropPostText(reply);
    expect(text).toContain("## Server Settings");
    expect(text).toContain("**`modRole`** — `Mods`");
    expect(text).toContain("Role allowed to create and manage bottle drops.");
    expect(text).toContain("**`adminRole`** — `Administrator`");
    expect(text).toContain("**`systemNotice`** — `true`");
    expect(text).toContain("**`dropChannel`** — _(not set — drops post in the current channel)_");

    const container = dropPostContainer(reply);
    const collapsibles = [];
    walkV2Components([container], (comp) => {
      if (comp.type === ComponentType.Collapsible) {
        collapsibles.push(comp);
      }
    });
    expect(collapsibles).toHaveLength(1);
    expect(collapsibles[0].items).toHaveLength(1);
    expect(collapsibles[0].items[0].expanded).toBe(false);
    expect(text).toContain("/settings get");
    expect(text).toContain("/settings set");
    expect(text).toContain("/settings reset");
  });

  test("dropChannel renders as a channel mention when stored as a channel ID or mention", async () => {
    const client = settingsClient();
    const command = new Settings(client);
    const replies = [];

    await command.execute({
      guildId: "guild-1",
      guild: { id: "guild-1" },
      options: {
        getSubcommand: () => "set",
        getString: (name) => (name === "key" ? "dropChannel" : "123456789012345678"),
      },
      reply: async (payload) => replies.push(payload),
    });
    await command.execute({
      guildId: "guild-1",
      guild: { id: "guild-1" },
      options: { getSubcommand: () => "show", getString: () => null },
      reply: async (payload) => replies.push(payload),
    });
    await command.execute({
      guildId: "guild-1",
      guild: { id: "guild-1" },
      options: { getSubcommand: () => "get", getString: () => "dropChannel" },
      reply: async (payload) => replies.push(payload),
    });

    expect(client.getSettings({ id: "guild-1" }).dropChannel).toBe("123456789012345678");
    for (const reply of replies) {
      assertPrivateSettingsV2(reply);
      expect(dropPostText(reply)).toContain("<#123456789012345678>");
      expect(dropPostText(reply)).not.toContain("`123456789012345678`");
    }
  });

  test("set writes an override and get reads it back in private V2 containers", async () => {
    const client = settingsClient();
    const command = new Settings(client);
    const replies = [];

    await command.execute({
      guildId: "guild-1",
      guild: { id: "guild-1" },
      options: {
        getSubcommand: () => "set",
        getString: (name) => (name === "key" ? "modRole" : "Cool Mods"),
      },
      reply: async (payload) => replies.push(payload),
    });
    await command.execute({
      guildId: "guild-1",
      guild: { id: "guild-1" },
      options: {
        getSubcommand: () => "get",
        getString: () => "modRole",
      },
      reply: async (payload) => replies.push(payload),
    });

    expect(client.getSettings({ id: "guild-1" }).modRole).toBe("Cool Mods");
    assertPrivateSettingsV2(replies[0]);
    assertPrivateSettingsV2(replies[1]);
    expect(dropPostText(replies[0])).toContain("**`modRole`** set to `Cool Mods`");
    expect(dropPostText(replies[1])).toContain("**`modRole`** is currently `Cool Mods`");
  });

  test("show uses guildId when guild is null", async () => {
    const client = settingsClient();
    client.writeSettings("guild-1", { modRole: "Mods" });
    const command = new Settings(client);
    const replies = [];

    await command.execute({
      guildId: "guild-1",
      guild: null,
      options: { getSubcommand: () => "show", getString: () => null },
      reply: async (payload) => replies.push(payload),
    });

    assertPrivateSettingsV2(replies[0]);
    expect(dropPostText(replies[0])).toContain("**`modRole`** — `Mods`");
  });

  test("set uses guildId when interaction.guild is missing", async () => {
    const client = settingsClient();
    client.writeSettings("guild-1", { modRole: "Night Watch" });
    const command = new Settings(client);
    const replies = [];

    await command.execute({
      guildId: "guild-1",
      guild: null,
      options: {
        getSubcommand: () => "set",
        getString: (name) => (name === "key" ? "modRole" : "Night Watch"),
      },
      reply: async (payload) => replies.push(payload),
    });

    expect(client.getSettings("guild-1").modRole).toBe("Night Watch");
    assertPrivateSettingsV2(replies[0]);
    expect(dropPostText(replies[0])).toContain("**`modRole`** already has that value (`Night Watch`).");

    await command.execute({
      guildId: "guild-1",
      guild: null,
      options: {
        getSubcommand: () => "set",
        getString: (name) => (name === "key" ? "modRole" : "Staff"),
      },
      reply: async (payload) => replies.push(payload),
    });
    expect(client.getSettings("guild-1").modRole).toBe("Staff");
    assertPrivateSettingsV2(replies[1]);
    expect(dropPostText(replies[1])).toContain("**`modRole`** set to `Staff`");
  });

  test("reset restores the default and drops the override", async () => {
    const client = settingsClient();
    client.writeSettings("guild-1", { adminRole: "Admins" });
    const command = new Settings(client);
    const replies = [];

    await command.execute({
      guildId: "guild-1",
      guild: { id: "guild-1" },
      options: {
        getSubcommand: () => "reset",
        getString: () => "adminRole",
      },
      reply: async (payload) => replies.push(payload),
    });

    expect(client.getSettings({ id: "guild-1" }).adminRole).toBe("Administrator");
    expect(client.settings.get("guild-1").adminRole).toBeUndefined();
    assertPrivateSettingsV2(replies[0]);
    expect(dropPostText(replies[0])).toContain("reset to default `Administrator`");
  });

  test("guard and validation replies return private V2 containers", async () => {
    const client = settingsClient();
    const command = new Settings(client);
    const replies = [];

    await command.execute({
      guildId: null,
      guild: null,
      options: { getSubcommand: () => "show", getString: () => null },
      reply: async (payload) => replies.push(payload),
    });
    await command.execute({
      guildId: "guild-1",
      guild: { id: "guild-1" },
      options: { getSubcommand: () => "get", getString: () => "unknownKey" },
      reply: async (payload) => replies.push(payload),
    });
    await command.execute({
      guildId: "guild-1",
      guild: { id: "guild-1" },
      options: { getSubcommand: () => "bogus", getString: () => "modRole" },
      reply: async (payload) => replies.push(payload),
    });

    expect(replies).toHaveLength(3);
    for (const reply of replies) {
      assertPrivateSettingsV2(reply);
    }
    expect(dropPostText(replies[0])).toContain("Use `/settings` in a server.");
    expect(dropPostText(replies[1])).toContain("Unknown setting `unknownKey`");
    expect(dropPostText(replies[2])).toContain("Unknown settings action.");
  });

  test("stays within V2 text and component limits even with oversized setting values", async () => {
    const client = settingsClient();
    const huge = "x".repeat(2500);
    client.writeSettings("guild-1", {
      modRole: huge,
      adminRole: `\`${huge}\``,
      dropChannel: huge,
    });
    const command = new Settings(client);
    const replies = [];

    await command.execute({
      guildId: "guild-1",
      guild: { id: "guild-1" },
      options: { getSubcommand: () => "show", getString: () => null },
      reply: async (payload) => replies.push(payload),
    });
    await command.execute({
      guildId: "guild-1",
      guild: { id: "guild-1" },
      options: { getSubcommand: () => "get", getString: () => "adminRole" },
      reply: async (payload) => replies.push(payload),
    });

    for (const reply of replies) {
      assertPrivateSettingsV2(reply);
    }
  });
});
