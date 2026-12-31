import { describe, expect, test } from "bun:test";
import { Collection, MessageFlags } from "discord.js";
import permLevels from "../src/config.permissionLevels.js";
import {
  BUTTON_ERROR,
  COMMAND_ERROR,
  MODAL_ERROR,
  SELECT_ERROR,
  commandNameFromCustomId,
  findCommandByCustomId,
  routeInteraction,
} from "../src/handlers/interactionRouter.js";
import { buildLevelCache, permlevel } from "../src/util/permissions.js";
import { DEFAULT_SETTINGS } from "../src/util/settings.js";
import {
  dropPostText,
  isEphemeralPayload,
  isValidDropV2Payload,
} from "./helpers/dropV2.js";

function silentLogger() {
  const timing = [];
  const errors = [];
  return {
    timing,
    errors,
    info() {},
    warn() {},
    debug() {},
    cmd() {},
    ready() {},
    time(line) {
      timing.push(line);
    },
    error(err) {
      errors.push(err);
    },
  };
}

function baseInteraction(overrides = {}) {
  return {
    isCommand: () => false,
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    isButton: () => false,
    isAnySelectMenu: () => false,
    isModalSubmit: () => false,
    deferred: false,
    replied: false,
    createdTimestamp: Date.now() - 12,
    commandName: undefined,
    customId: undefined,
    options: { getSubcommand: () => null },
    user: { id: "user-1" },
    guildId: "guild-1",
    reply: async () => {},
    deferReply: async () => {},
    editReply: async () => {},
    ...overrides,
  };
}

function clientWithCommands(commands, logger = silentLogger(), extras = {}) {
  const collection = new Collection();
  for (const [name, command] of Object.entries(commands)) {
    collection.set(name, command);
  }
  return { slash_commands: collection, logger, ...extras };
}

function permissionClient(commands, logger = silentLogger(), guildStore = {}) {
  const levelCache = buildLevelCache(permLevels);
  return clientWithCommands(commands, logger, {
    permLevels,
    levelCache,
    permlevel(context) {
      return permlevel(permLevels, context);
    },
    getSettings(guild) {
      const id = guild?.id ?? guild;
      return { ...DEFAULT_SETTINGS, ...(guildStore[id] || {}) };
    },
  });
}

function memberWithRoles(roleIds = []) {
  return {
    roles: {
      cache: { has: (id) => roleIds.includes(id) },
      has: (id) => roleIds.includes(id),
    },
  };
}

function guildWithRoles(roles = [{ id: "role-mod", name: "Moderator" }]) {
  return {
    id: "guild-1",
    ownerId: "owner-1",
    roles: {
      cache: {
        find: (predicate) => roles.find(predicate),
      },
    },
  };
}

describe("customId prefix routing", () => {
  test("uses the segment before the first colon as the command name", () => {
    expect(commandNameFromCustomId("ping:again")).toBe("ping");
    expect(commandNameFromCustomId("drop:in:123")).toBe("drop");
    expect(commandNameFromCustomId("settings")).toBe("settings");
  });

  test("finds the owning command by customId prefix", () => {
    const commands = new Collection();
    const ping = { name: "ping" };
    const drop = { name: "drop" };
    commands.set("ping", ping);
    commands.set("drop", drop);

    expect(findCommandByCustomId(commands, "ping:again")).toBe(ping);
    expect(findCommandByCustomId(commands, "drop:in")).toBe(drop);
    expect(findCommandByCustomId(commands, "unknown:x")).toBeNull();
  });
});

describe("interaction router", () => {
  test("routes slash commands and logs handler timing", async () => {
    const executed = [];
    const logger = silentLogger();
    const client = clientWithCommands(
      {
        ping: {
          async execute(interaction) {
            executed.push(interaction.commandName);
          },
        },
      },
      logger
    );

    const result = await routeInteraction(
      client,
      baseInteraction({
        isCommand: () => true,
        commandName: "ping",
      })
    );

    expect(result.handled).toBe(true);
    expect(executed).toEqual(["ping"]);
    expect(logger.timing[0]).toMatch(/^Slash \/ping \| inbound \d+ms \| handler \d+ms$/);
  });

  test("routes autocomplete to the command", async () => {
    const seen = [];
    const client = clientWithCommands({
      ping: {
        async autocomplete(interaction) {
          seen.push(interaction.commandName);
        },
      },
    });

    await routeInteraction(
      client,
      baseInteraction({
        isAutocomplete: () => true,
        commandName: "ping",
      })
    );

    expect(seen).toEqual(["ping"]);
  });

  test("routes buttons, select menus, and modals by customId prefix", async () => {
    const seen = [];
    const client = clientWithCommands({
      ping: {
        async button(interaction) {
          seen.push(`button:${interaction.customId}`);
        },
        async selectMenu(interaction) {
          seen.push(`select:${interaction.customId}`);
        },
        async modal(interaction) {
          seen.push(`modal:${interaction.customId}`);
        },
      },
    });

    await routeInteraction(
      client,
      baseInteraction({
        isButton: () => true,
        customId: "ping:again",
      })
    );
    await routeInteraction(
      client,
      baseInteraction({
        isAnySelectMenu: () => true,
        customId: "ping:choice",
      })
    );
    await routeInteraction(
      client,
      baseInteraction({
        isModalSubmit: () => true,
        customId: "ping:modal",
      })
    );

    expect(seen).toEqual([
      "button:ping:again",
      "select:ping:choice",
      "modal:ping:modal",
    ]);
  });

  test("ignores unknown commands and customIds", async () => {
    const client = clientWithCommands({});
    const missed = await routeInteraction(
      client,
      baseInteraction({ isCommand: () => true, commandName: "nope" })
    );
    const unknownButton = await routeInteraction(
      client,
      baseInteraction({ isButton: () => true, customId: "nope:x" })
    );

    expect(missed.handled).toBe(false);
    expect(unknownButton.handled).toBe(false);
  });

  test("replies ephemerally when a slash command throws", async () => {
    const replies = [];
    const client = clientWithCommands({
      ping: {
        async execute() {
          throw new Error("boom");
        },
      },
    });

    const result = await routeInteraction(
      client,
      baseInteraction({
        isCommand: () => true,
        commandName: "ping",
        reply: async (payload) => {
          replies.push(payload);
        },
      })
    );

    expect(result.handled).toBe(true);
    expect(result.error.message).toBe("boom");
    expect(replies).toHaveLength(1);
    expect(isValidDropV2Payload(replies[0])).toBe(true);
    expect(isEphemeralPayload(replies[0])).toBe(true);
    expect(dropPostText(replies[0])).toContain(COMMAND_ERROR);
    expect(dropPostText(replies[0])).not.toContain("boom");
  });

  test("uses editReply with a V2 payload when a button error happens after defer", async () => {
    const edits = [];
    const client = clientWithCommands({
      ping: {
        async button() {
          throw new Error("click failed");
        },
      },
    });

    await routeInteraction(
      client,
      baseInteraction({
        isButton: () => true,
        customId: "ping:again",
        deferred: true,
        editReply: async (payload) => {
          edits.push(payload);
        },
      })
    );

    expect(edits).toHaveLength(1);
    expect(isValidDropV2Payload(edits[0])).toBe(true);
    expect(isEphemeralPayload(edits[0])).toBe(false);
    expect(dropPostText(edits[0])).toContain(BUTTON_ERROR);
    expect(dropPostText(edits[0])).not.toContain("click failed");
  });

  test("replaces an existing V2 response with a valid V2 error payload when a handler throws after reply", async () => {
    const replies = [];
    const edits = [];
    const client = clientWithCommands({
      ping: {
        async execute(interaction) {
          interaction.replied = true;
          replies.push({ flags: MessageFlags.IsComponentsV2, components: [] });
          throw new Error("post-reply secret stack");
        },
      },
    });

    await routeInteraction(
      client,
      baseInteraction({
        isCommand: () => true,
        commandName: "ping",
        editReply: async (payload) => {
          edits.push(payload);
        },
      })
    );

    expect(replies).toHaveLength(1);
    expect(edits).toHaveLength(1);
    expect(isValidDropV2Payload(edits[0])).toBe(true);
    expect(isEphemeralPayload(edits[0])).toBe(false);
    expect(edits[0].attachments).toEqual([]);
    expect(dropPostText(edits[0])).toContain(COMMAND_ERROR);
    expect(dropPostText(edits[0])).not.toContain("post-reply secret stack");
  });

  test("falls back to an ephemeral V2 followUp if editReply fails on a deferred interaction", async () => {
    const followUps = [];
    const client = clientWithCommands({
      ping: {
        async button() {
          throw new Error("after defer failure");
        },
      },
    });

    await routeInteraction(
      client,
      baseInteraction({
        isButton: () => true,
        customId: "ping:again",
        deferred: true,
        replied: false,
        editReply: async () => {
          throw new Error("deferred editReply failed");
        },
        followUp: async (payload) => {
          followUps.push(payload);
        },
      })
    );

    expect(followUps).toHaveLength(1);
    expect(isValidDropV2Payload(followUps[0])).toBe(true);
    expect(isEphemeralPayload(followUps[0])).toBe(true);
    expect(dropPostText(followUps[0])).toContain(BUTTON_ERROR);
    expect(dropPostText(followUps[0])).not.toContain("after defer failure");
  });

  test("falls back to an ephemeral V2 followUp if editReply fails on an already-replied interaction", async () => {
    const followUps = [];
    const client = clientWithCommands({
      ping: {
        async button(interaction) {
          interaction.replied = true;
          throw new Error("after legacy reply");
        },
      },
    });

    await routeInteraction(
      client,
      baseInteraction({
        isButton: () => true,
        customId: "ping:again",
        editReply: async () => {
          throw new Error("cannot convert legacy message");
        },
        followUp: async (payload) => {
          followUps.push(payload);
        },
      })
    );

    expect(followUps).toHaveLength(1);
    expect(isValidDropV2Payload(followUps[0])).toBe(true);
    expect(isEphemeralPayload(followUps[0])).toBe(true);
    expect(dropPostText(followUps[0])).toContain(BUTTON_ERROR);
    expect(dropPostText(followUps[0])).not.toContain("after legacy reply");
  });

  test("keeps autocomplete errors and permission denials silent", async () => {
    const deniedResponses = [];
    const deniedReplies = [];
    const permClient = permissionClient({
      lock: {
        conf: { permLevel: "Moderator" },
        async autocomplete() {},
      },
    });

    const denied = await routeInteraction(
      permClient,
      baseInteraction({
        isAutocomplete: () => true,
        commandName: "lock",
        guild: guildWithRoles(),
        member: memberWithRoles(),
        respond: async (choices) => deniedResponses.push(choices),
        reply: async (payload) => deniedReplies.push(payload),
      })
    );

    expect(denied.denied).toBe(true);
    expect(deniedResponses).toEqual([[]]);
    expect(deniedReplies).toEqual([]);

    const errorResponses = [];
    const errorReplies = [];
    const errClient = clientWithCommands({
      ping: {
        async autocomplete() {
          throw new Error("db internals leaked");
        },
      },
    });

    const errored = await routeInteraction(
      errClient,
      baseInteraction({
        isAutocomplete: () => true,
        commandName: "ping",
        responded: false,
        respond: async (choices) => errorResponses.push(choices),
        reply: async (payload) => errorReplies.push(payload),
      })
    );

    expect(errored.handled).toBe(true);
    expect(errorResponses).toEqual([[]]);
    expect(errorReplies).toEqual([]);
  });

  test("uses the matching ephemeral V2 error copy for selects and modals", async () => {
    const replies = [];
    const client = clientWithCommands({
      ping: {
        async selectMenu() {
          throw new Error("select failed");
        },
        async modal() {
          throw new Error("modal failed");
        },
      },
    });

    await routeInteraction(
      client,
      baseInteraction({
        isAnySelectMenu: () => true,
        customId: "ping:choice",
        reply: async (payload) => replies.push(payload),
      })
    );
    await routeInteraction(
      client,
      baseInteraction({
        isModalSubmit: () => true,
        customId: "ping:modal",
        reply: async (payload) => replies.push(payload),
      })
    );

    expect(isValidDropV2Payload(replies[0])).toBe(true);
    expect(isEphemeralPayload(replies[0])).toBe(true);
    expect(dropPostText(replies[0])).toContain(SELECT_ERROR);
    expect(dropPostText(replies[0])).not.toContain("select failed");

    expect(isValidDropV2Payload(replies[1])).toBe(true);
    expect(isEphemeralPayload(replies[1])).toBe(true);
    expect(dropPostText(replies[1])).toContain(MODAL_ERROR);
    expect(dropPostText(replies[1])).not.toContain("modal failed");
  });

  test("denies a non-mod running a Moderator command", async () => {
    const executed = [];
    const replies = [];
    const client = permissionClient({
      lock: {
        conf: { permLevel: "Moderator" },
        async execute() {
          executed.push("ran");
        },
      },
    });

    const result = await routeInteraction(
      client,
      baseInteraction({
        isCommand: () => true,
        commandName: "lock",
        guild: guildWithRoles(),
        member: memberWithRoles(),
        user: { id: "user-1" },
        reply: async (payload) => replies.push(payload),
      })
    );

    expect(result.denied).toBe(true);
    expect(executed).toEqual([]);
    expect(isValidDropV2Payload(replies[0])).toBe(true);
    expect(isEphemeralPayload(replies[0])).toBe(true);
    expect(dropPostText(replies[0])).toContain("permission");
  });

  test("allows a mod to run a Moderator command", async () => {
    const executed = [];
    const client = permissionClient({
      lock: {
        conf: { permLevel: "Moderator" },
        async execute() {
          executed.push("ran");
        },
      },
    });

    const result = await routeInteraction(
      client,
      baseInteraction({
        isCommand: () => true,
        commandName: "lock",
        guild: guildWithRoles(),
        member: memberWithRoles(["role-mod"]),
        user: { id: "user-1" },
      })
    );

    expect(result.denied).toBeUndefined();
    expect(result.handled).toBe(true);
    expect(executed).toEqual(["ran"]);
  });

  test("acks denied slash interactions when systemNotice is false", async () => {
    const replies = [];
    const defers = [];
    const deletes = [];
    const client = permissionClient({
      lock: {
        conf: { permLevel: "Moderator" },
        async execute() {},
      },
    });
    client.getSettings = () => ({ ...DEFAULT_SETTINGS, systemNotice: false });

    const result = await routeInteraction(
      client,
      baseInteraction({
        isCommand: () => true,
        commandName: "lock",
        guild: guildWithRoles(),
        member: memberWithRoles(),
        reply: async (payload) => replies.push(payload),
        deferReply: async (payload) => defers.push(payload),
        deleteReply: async () => {
          deletes.push("deleted");
        },
      })
    );

    expect(result.denied).toBe(true);
    expect(replies).toEqual([]);
    expect(defers).toEqual([{ flags: MessageFlags.Ephemeral }]);
    expect(deletes).toEqual(["deleted"]);
  });

  test("loads guild settings from guildId when interaction.guild is missing", async () => {
    const seen = [];
    const client = permissionClient(
      {
        ping: {
          conf: { permLevel: "User" },
          async execute(interaction) {
            seen.push(interaction.settings.modRole);
          },
        },
      },
      silentLogger(),
      { "guild-1": { modRole: "Night Watch" } }
    );

    await routeInteraction(
      client,
      baseInteraction({
        isCommand: () => true,
        commandName: "ping",
        guild: null,
        guildId: "guild-1",
      })
    );

    expect(seen).toEqual(["Night Watch"]);
  });

  test("QA unlock lets a non-admin run an Administrator command", async () => {
    const executed = [];
    const client = permissionClient({
      settings: {
        conf: { permLevel: "Administrator" },
        async execute() {
          executed.push("ran");
        },
      },
    });
    client.qaUnlockAdminCommands = true;

    const result = await routeInteraction(
      client,
      baseInteraction({
        isCommand: () => true,
        commandName: "settings",
        guild: guildWithRoles(),
        member: memberWithRoles(),
        user: { id: "user-1" },
      })
    );

    expect(result.denied).toBeUndefined();
    expect(result.handled).toBe(true);
    expect(executed).toEqual(["ran"]);
  });

  test("unset QA unlock still denies a non-admin Administrator command", async () => {
    const executed = [];
    const replies = [];
    const client = permissionClient({
      settings: {
        conf: { permLevel: "Administrator" },
        async execute() {
          executed.push("ran");
        },
      },
    });
    client.qaUnlockAdminCommands = false;

    const result = await routeInteraction(
      client,
      baseInteraction({
        isCommand: () => true,
        commandName: "settings",
        guild: guildWithRoles(),
        member: memberWithRoles(),
        user: { id: "user-1" },
        reply: async (payload) => replies.push(payload),
      })
    );

    expect(result.denied).toBe(true);
    expect(executed).toEqual([]);
    expect(isValidDropV2Payload(replies[0])).toBe(true);
    expect(isEphemeralPayload(replies[0])).toBe(true);
    expect(dropPostText(replies[0])).toContain("permission");
  });

  test("QA unlock does not skip Moderator checks", async () => {
    const executed = [];
    const replies = [];
    const client = permissionClient({
      lock: {
        conf: { permLevel: "Moderator" },
        async execute() {
          executed.push("ran");
        },
      },
    });
    client.qaUnlockAdminCommands = true;

    const result = await routeInteraction(
      client,
      baseInteraction({
        isCommand: () => true,
        commandName: "lock",
        guild: guildWithRoles(),
        member: memberWithRoles(),
        user: { id: "user-1" },
        reply: async (payload) => replies.push(payload),
      })
    );

    expect(result.denied).toBe(true);
    expect(executed).toEqual([]);
    expect(isValidDropV2Payload(replies[0])).toBe(true);
    expect(isEphemeralPayload(replies[0])).toBe(true);
    expect(dropPostText(replies[0])).toContain("permission");
  });

  test("allows a mod whose roles arrived as a snowflake array", async () => {
    const executed = [];
    const client = permissionClient({
      lock: {
        conf: { permLevel: "Moderator" },
        async execute() {
          executed.push("ran");
        },
      },
    });

    const result = await routeInteraction(
      client,
      baseInteraction({
        isCommand: () => true,
        commandName: "lock",
        guild: guildWithRoles(),
        member: { roles: ["role-mod"] },
        user: { id: "user-1" },
      })
    );

    expect(result.denied).toBeUndefined();
    expect(executed).toEqual(["ran"]);
  });
});
