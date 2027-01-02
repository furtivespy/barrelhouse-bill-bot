import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Collection, MessageFlags, PermissionsBitField } from "discord.js";
import Drop from "../src/commands/slash/drop.js";
import Settings from "../src/commands/slash/settings.js";
import permLevels from "../src/config.permissionLevels.js";
import DropStore from "../src/db/drops.js";
import { routeInteraction } from "../src/handlers/interactionRouter.js";
import { saveImageBuffer } from "../src/util/dropImages.js";
import {
  formatDropManageDenied,
  hasDropManagePermission,
  parseChannelSetting,
  parseRoleSetting,
  resolveConfiguredDropChannel,
  resolveModDrop,
} from "../src/util/dropMod.js";
import { inButtonCustomId } from "../src/util/dropPost.js";
import { wizPublishCustomId } from "../src/util/dropWizard.js";
import {
  dropPostButtons,
  dropPostText,
  dropPostSelectMenus,
  isEphemeralPayload,
  isValidDropV2Payload,
} from "./helpers/dropV2.js";
import { buildLevelCache, permlevel } from "../src/util/permissions.js";
import { DEFAULT_SETTINGS, getSettings, writeSettings } from "../src/util/settings.js";
import { memoryStore } from "./helpers/memoryStore.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64"
);

function silentLogger() {
  return {
    errors: [],
    info() {},
    warn() {},
    debug() {},
    cmd() {},
    ready() {},
    time() {},
    error(err) {
      this.errors.push(err);
    },
  };
}

function createChannel(id, { name = id, guildId = "guild-1", sendable = true } = {}) {
  const sent = [];
  const edits = [];
  const channel = {
    id,
    name,
    guildId,
    sent,
    edits,
    messages: {
      edit: async (messageId, payload) => {
        edits.push({ messageId, payload });
        return { id: messageId, payload };
      },
    },
  };
  if (sendable) {
    channel.send = async (payload) => {
      const msg = { id: `msg-${id}-${sent.length + 1}`, payload };
      sent.push(msg);
      return msg;
    };
  }
  return channel;
}

function createHarness({ roles = [], channels = [], settingsOverrides = {} } = {}) {
  const settingsStore = memoryStore({ default: { ...DEFAULT_SETTINGS } });
  if (Object.keys(settingsOverrides).length) {
    writeSettings(settingsStore, "guild-1", settingsOverrides);
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-mvp-test-"));
  const drops = new DropStore({ dataDir });

  const defaultRoles =
    roles.length > 0
      ? roles
      : [
          { id: "role-mod", name: "Moderator" },
          { id: "role-admin", name: "Administrator" },
          { id: "role-drop-mod", name: "Drop Mods" },
        ];
  const defaultChannels =
    channels.length > 0
      ? channels
      : [
          createChannel("ch-mod", { name: "mod-chat", guildId: "guild-1" }),
          createChannel("ch-drops", { name: "bottle-drops", guildId: "guild-1" }),
        ];

  const channelsCache = new Collection(defaultChannels.map((c) => [c.id, c]));
  const guild = {
    id: "guild-1",
    ownerId: "owner-1",
    roles: {
      cache: new Collection(defaultRoles.map((r) => [r.id, r])),
    },
    channels: {
      cache: channelsCache,
      fetch: async (id) => channelsCache.get(id) || null,
    },
  };

  const client = {
    logger: silentLogger(),
    config: { defaultSettings: DEFAULT_SETTINGS },
    permLevels,
    levelCache: buildLevelCache(permLevels),
    settings: settingsStore,
    drops,
    slash_commands: new Collection(),
    channels: {
      cache: channelsCache,
      fetch: async (id) => channelsCache.get(id) || null,
    },
    permlevel(context) {
      return permlevel(this.permLevels, context);
    },
    getSettings(g) {
      return getSettings(this.settings, this.config.defaultSettings, g);
    },
    writeSettings(id, next) {
      return writeSettings(this.settings, id, next);
    },
  };

  client.slash_commands.set("drop", new Drop(client));
  client.slash_commands.set("settings", new Settings(client));

  function makeMember({ roleIds = [], perms = [] } = {}) {
    return {
      roles: {
        cache: new Collection(
          roleIds.map((id) => {
            const role = guild.roles.cache.get(id) || { id };
            return [id, role];
          })
        ),
      },
      permissions: new PermissionsBitField(perms),
    };
  }

  function makeCommandInteraction({
    commandName,
    subcommand,
    values = {},
    userId = "user-1",
    channelId = "ch-mod",
    roleIds = [],
    perms = [],
  }) {
    const replies = [];
    const editReplies = [];
    const followUps = [];
    const defers = [];
    const dmCalls = [];
    const member = makeMember({ roleIds, perms });
    const interaction = {
      client,
      guildId: guild.id,
      guild,
      channelId,
      channel: channelsCache.get(channelId),
      createdTimestamp: Date.now(),
      user: {
        id: userId,
        send: async () => {
          dmCalls.push("dm");
          throw new Error("DMs are out of scope for MVP");
        },
      },
      member,
      memberPermissions: member.permissions,
      commandName,
      deferred: false,
      replied: false,
      replies,
      editReplies,
      followUps,
      defers,
      dmCalls,
      isCommand: () => true,
      isChatInputCommand: () => true,
      isButton: () => false,
      isAutocomplete: () => false,
      isAnySelectMenu: () => false,
      isModalSubmit: () => false,
      options: {
        getSubcommand: () => subcommand,
        getString: (name) => (name in values ? values[name] : null),
        getInteger: (name) => (name in values ? values[name] : null),
        getUser: (name) => (name in values ? values[name] : null),
      },
      deferReply: async (payload) => {
        defers.push(payload);
        interaction.deferred = true;
      },
      reply: async (payload) => {
        replies.push(payload);
        interaction.replied = true;
      },
      editReply: async (payload) => {
        editReplies.push(payload);
      },
      followUp: async (payload) => {
        followUps.push(payload);
      },
    };
    return interaction;
  }

  function makeButtonInteraction({
    customId,
    userId = "member-1",
    channelId = "ch-drops",
    roleIds = [],
    perms = [],
  }) {
    const replies = [];
    const editReplies = [];
    const defers = [];
    const dmCalls = [];
    const messageEdits = [];
    const member = makeMember({ roleIds, perms });
    const interaction = {
      client,
      guildId: guild.id,
      guild,
      channelId,
      channel: channelsCache.get(channelId),
      createdTimestamp: Date.now(),
      customId,
      user: {
        id: userId,
        send: async () => {
          dmCalls.push("dm");
          throw new Error("DMs are out of scope for MVP");
        },
      },
      member,
      memberPermissions: member.permissions,
      deferred: false,
      replied: false,
      replies,
      editReplies,
      defers,
      dmCalls,
      messageEdits,
      message: {
        edit: async (payload) => {
          messageEdits.push(payload);
        },
      },
      isCommand: () => false,
      isChatInputCommand: () => false,
      isButton: () => true,
      isAutocomplete: () => false,
      isAnySelectMenu: () => false,
      isModalSubmit: () => false,
      deferReply: async (payload) => {
        defers.push(payload);
        interaction.deferred = true;
      },
      reply: async (payload) => {
        replies.push(payload);
        interaction.replied = true;
      },
      editReply: async (payload) => {
        editReplies.push(payload);
      },
    };
    return interaction;
  }

  function seedReadyDraft({
    userId = "mod-1",
    bottle = "Weller 12",
    description = "Single barrel pick.",
    price = null,
    store = "Liquor Barn",
    limit = 2,
    maxPerPerson = 1,
  } = {}) {
    const saved = saveImageBuffer(dataDir, `draft-mvp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, TINY_PNG, "png");
    return drops.saveDraft({
      guildId: guild.id,
      modId: userId,
      step: "preview",
      imagePath: saved.imagePath,
      fields: {
        bottleName: bottle,
        description,
        price,
        location: store,
        bottleLimit: limit,
        maxPerPerson,
        closeTime: null,
        imageName: saved.imageName,
      },
    });
  }

  return {
    client,
    drops,
    guild,
    channels: channelsCache,
    makeCommandInteraction,
    makeButtonInteraction,
    seedReadyDraft,
    close() {
      drops.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

function lastPrivateReply(interaction) {
  return interaction.editReplies.at(-1) || interaction.replies.at(-1);
}

describe("modRole and dropChannel setting helpers", () => {
  test("parses role names, raw role ids, and role mentions", () => {
    expect(parseRoleSetting("Drop Mods")).toEqual({
      raw: "Drop Mods",
      id: null,
      name: "Drop Mods",
    });
    expect(parseRoleSetting("1234567890")).toEqual({
      raw: "1234567890",
      id: "1234567890",
      name: "1234567890",
    });
    expect(parseRoleSetting("<@&9876543210>")).toEqual({
      raw: "<@&9876543210>",
      id: "9876543210",
      name: null,
    });
    expect(parseRoleSetting("  ")).toBeNull();
  });

  test("parses channel names, #names, raw ids, and channel mentions", () => {
    expect(parseChannelSetting("<#555666>")).toEqual({
      raw: "<#555666>",
      id: "555666",
      name: null,
    });
    expect(parseChannelSetting("555666")).toEqual({
      raw: "555666",
      id: "555666",
      name: null,
    });
    expect(parseChannelSetting("#bottle-drops")).toEqual({
      raw: "#bottle-drops",
      id: null,
      name: "bottle-drops",
    });
    expect(parseChannelSetting("bottle-drops")).toEqual({
      raw: "bottle-drops",
      id: null,
      name: "bottle-drops",
    });
    expect(parseChannelSetting("")).toBeNull();
  });

  test("hasDropManagePermission matches only the configured modRole (name, id, or mention)", () => {
    const guild = {
      id: "guild-1",
      roles: {
        cache: new Collection([
          ["111", { id: "111", name: "Drop Mods" }],
          ["222", { id: "222", name: "Administrator" }],
        ]),
      },
    };
    const dropMod = {
      guild,
      member: { roles: { cache: new Collection([["111", { id: "111" }]]) } },
    };
    const adminOnly = {
      guild,
      member: {
        roles: { cache: new Collection([["222", { id: "222" }]]) },
        permissions: new PermissionsBitField([
          PermissionsBitField.Flags.ManageMessages,
          PermissionsBitField.Flags.Administrator,
        ]),
      },
    };

    expect(hasDropManagePermission(dropMod, { modRole: "drop mods" })).toBe(true);
    expect(hasDropManagePermission(dropMod, { modRole: "111" })).toBe(true);
    expect(hasDropManagePermission(dropMod, { modRole: "<@&111>" })).toBe(true);
    expect(hasDropManagePermission(dropMod, { modRole: "Moderator" })).toBe(false);
    expect(hasDropManagePermission(adminOnly, { modRole: "Drop Mods" })).toBe(false);
  });

  test("resolveConfiguredDropChannel rejects cross-guild, DM, and unsendable channels by id and name", async () => {
    const otherGuildChannel = createChannel("222222222", { name: "drops", guildId: "guild-2" });
    const voiceChannel = createChannel("333333333", {
      name: "voice-drops",
      guildId: "guild-1",
      sendable: false,
    });
    const dmChannel = createChannel("444444444", {
      name: "dm-channel",
      guildId: undefined,
      sendable: true,
    });
    delete dmChannel.guildId;
    const validChannel = createChannel("555555555", { name: "good-drops", guildId: "guild-1" });

    const fetchedById = new Map([[dmChannel.id, dmChannel]]);
    const client = {
      channels: {
        cache: new Collection([
          [otherGuildChannel.id, otherGuildChannel],
          [voiceChannel.id, voiceChannel],
          [validChannel.id, validChannel],
        ]),
        fetch: async (id) => fetchedById.get(id) || null,
      },
    };
    const interaction = { guildId: "guild-1", channelId: "111111111", guild: { id: "guild-1" } };

    for (const bad of ["222222222", "<#222222222>", "#drops", "333333333", "#voice-drops", "444444444", "<#444444444>"]) {
      const result = await resolveConfiguredDropChannel(client, interaction, bad);
      expect(result.configured).toBe(true);
      expect(result.channel).toBeNull();
    }

    const ok = await resolveConfiguredDropChannel(client, interaction, "555555555");
    expect(ok.configured).toBe(true);
    expect(ok.channelId).toBe("555555555");
  });

  test("resolveModDrop prefers open drops in defaultChannelId over stale closed drops in current channel", () => {
    const store = new DropStore({ filename: ":memory:" });
    store.createDrop({
      id: "drop-old-closed",
      guildId: "guild-1",
      channelId: "ch-mod",
      bottleName: "Old Closed",
      status: "closed",
      createdBy: "mod-1",
    });
    const openInDefault = store.createDrop({
      id: "drop-open-default",
      guildId: "guild-1",
      channelId: "ch-drops",
      bottleName: "Stagg",
      status: "open",
      createdBy: "mod-1",
    });

    expect(
      resolveModDrop(store, {
        guildId: "guild-1",
        channelId: "ch-mod",
        defaultChannelId: "ch-drops",
      }).id
    ).toBe(openInDefault.id);
    store.close();
  });
});

describe("MVP mod role and drop channel integration", () => {
  test("only the configured modRole can run /drop commands, even without ManageMessages", async () => {
    const harness = createHarness({
      settingsOverrides: { modRole: "Drop Mods" },
    });

    try {
      // Member with ManageMessages + Administrator, but NOT Drop Mods -> denied
      const nonModCreate = harness.makeCommandInteraction({
        commandName: "drop",
        subcommand: "create",
        values: { bottle: "Weller 12" },
        userId: "admin-no-mod",
        roleIds: ["role-admin"],
        perms: [PermissionsBitField.Flags.ManageMessages, PermissionsBitField.Flags.Administrator],
      });
      await routeInteraction(harness.client, nonModCreate);
      const deniedReply = lastPrivateReply(nonModCreate);
      expect(isValidDropV2Payload(deniedReply)).toBe(true);
      expect(isEphemeralPayload(deniedReply)).toBe(true);
      expect(dropPostText(deniedReply)).toContain(formatDropManageDenied("Drop Mods"));
      expect(harness.drops.listDrops({ guildId: "guild-1" })).toHaveLength(0);

      // Member with Drop Mods role and NO Discord permission bits -> allowed to start wizard and publish
      const draft = harness.seedReadyDraft({ userId: "drop-mod-1", bottle: "Weller 12", limit: 2 });
      const modPublish = harness.makeButtonInteraction({
        customId: wizPublishCustomId(draft.id),
        userId: "drop-mod-1",
        channelId: "ch-mod",
        roleIds: ["role-drop-mod"],
        perms: [],
      });
      await routeInteraction(harness.client, modPublish);
      expect(isValidDropV2Payload(lastPrivateReply(modPublish))).toBe(true);
      expect(dropPostText(lastPrivateReply(modPublish))).toContain("Drop posted in <#ch-mod>.");
      expect(harness.drops.listDrops({ guildId: "guild-1" })).toHaveLength(1);
    } finally {
      harness.close();
    }
  });

  test("dropChannel posts /drop create into the configured channel and errors if misconfigured", async () => {
    const harness = createHarness();
    try {
      // Admin configures dropChannel via /settings set using a channel mention
      const numericChannel = createChannel("999000111", { name: "vip-drops", guildId: "guild-1" });
      harness.channels.set(numericChannel.id, numericChannel);

      const setNumeric = harness.makeCommandInteraction({
        commandName: "settings",
        subcommand: "set",
        values: { key: "dropChannel", value: "<#999000111>" },
        userId: "admin-1",
        roleIds: ["role-admin"],
      });
      await routeInteraction(harness.client, setNumeric);
      const setNumericReply = lastPrivateReply(setNumeric);
      expect(isValidDropV2Payload(setNumericReply)).toBe(true);
      expect(isEphemeralPayload(setNumericReply)).toBe(true);
      expect(dropPostText(setNumericReply)).toContain("**`dropChannel`** set to <#999000111>");

      // Mod publishes drop from #mod-chat -> posts to #vip-drops
      const draft1 = harness.seedReadyDraft({
        userId: "mod-1",
        bottle: "EH Taylor Barrel Proof",
        limit: 2,
      });
      const publish1 = harness.makeButtonInteraction({
        customId: wizPublishCustomId(draft1.id),
        channelId: "ch-mod",
        userId: "mod-1",
        roleIds: ["role-mod"],
      });
      await routeInteraction(harness.client, publish1);

      expect(numericChannel.sent).toHaveLength(1);
      expect(harness.channels.get("ch-mod").sent).toHaveLength(0);
      expect(isValidDropV2Payload(lastPrivateReply(publish1))).toBe(true);
      expect(dropPostText(lastPrivateReply(publish1))).toContain("Drop posted in <#999000111>.");
      const [drop] = harness.drops.listDrops({ guildId: "guild-1" });
      expect(drop.channelId).toBe("999000111");

      // Mod runs /drop list from #mod-chat without passing drop -> resolves via dropChannel
      const list = harness.makeCommandInteraction({
        commandName: "drop",
        subcommand: "list",
        channelId: "ch-mod",
        userId: "mod-1",
        roleIds: ["role-mod"],
      });
      await routeInteraction(harness.client, list);
      const listReply = lastPrivateReply(list);
      expect(isValidDropV2Payload(listReply)).toBe(true);
      expect(isEphemeralPayload(listReply)).toBe(true);
      expect(dropPostText(listReply)).toContain("## EH Taylor Barrel Proof");

      // Setting a nonexistent channel fails safely without posting to #mod-chat
      await routeInteraction(
        harness.client,
        harness.makeCommandInteraction({
          commandName: "settings",
          subcommand: "set",
          values: { key: "dropChannel", value: "#does-not-exist" },
          userId: "admin-1",
          roleIds: ["role-admin"],
        })
      );
      const draftBad = harness.seedReadyDraft({ userId: "mod-1", bottle: "Blanton's" });
      const badPublish = harness.makeButtonInteraction({
        customId: wizPublishCustomId(draftBad.id),
        channelId: "ch-mod",
        userId: "mod-1",
        roleIds: ["role-mod"],
      });
      await routeInteraction(harness.client, badPublish);
      expect(lastPrivateReply(badPublish).content).toContain("Could not find the configured drop channel");
      expect(harness.channels.get("ch-mod").sent).toHaveLength(0);

      // Resetting dropChannel restores current-channel posting
      const reset = harness.makeCommandInteraction({
        commandName: "settings",
        subcommand: "reset",
        values: { key: "dropChannel" },
        userId: "admin-1",
        roleIds: ["role-admin"],
      });
      await routeInteraction(harness.client, reset);
      const resetReply = lastPrivateReply(reset);
      expect(isValidDropV2Payload(resetReply)).toBe(true);
      expect(isEphemeralPayload(resetReply)).toBe(true);
      expect(dropPostText(resetReply)).toContain(
        "**`dropChannel`** reset to default _(not set — drops post in the current channel)_"
      );

      const currentChannelPublish = harness.makeButtonInteraction({
        customId: wizPublishCustomId(draftBad.id),
        channelId: "ch-mod",
        userId: "mod-1",
        roleIds: ["role-mod"],
      });
      await routeInteraction(harness.client, currentChannelPublish);
      expect(harness.channels.get("ch-mod").sent).toHaveLength(1);
      expect(isValidDropV2Payload(lastPrivateReply(currentChannelPublish))).toBe(true);
      expect(dropPostText(lastPrivateReply(currentChannelPublish))).toContain(
        "Drop posted in <#ch-mod>."
      );
    } finally {
      harness.close();
    }
  });

  test("end-to-end bottle assignment: first-come order, limit, duplicate blocking, waitlist promotion, ephemeral-only replies", async () => {
    const harness = createHarness({
      settingsOverrides: { modRole: "Drop Mods", dropChannel: "#bottle-drops" },
    });

    try {
      // 1. Mod publishes drop with limit 2 from #mod-chat -> posts to #bottle-drops
      const draft = harness.seedReadyDraft({
        userId: "mod-1",
        bottle: "Blanton's Gold",
        limit: 2,
        price: "$129.99",
      });
      const publish = harness.makeButtonInteraction({
        customId: wizPublishCustomId(draft.id),
        channelId: "ch-mod",
        userId: "mod-1",
        roleIds: ["role-drop-mod"],
      });
      await routeInteraction(harness.client, publish);
      expect(isValidDropV2Payload(lastPrivateReply(publish))).toBe(true);
      expect(dropPostText(lastPrivateReply(publish))).toContain("Drop posted in <#ch-drops>.");
      expect(publish.dmCalls).toEqual([]);

      const [drop] = harness.drops.listDrops({ guildId: "guild-1" });
      const customId = inButtonCustomId(drop.id);

      // 2. Four regular members (no mod role) press In in order
      const presses = [];
      for (const userId of ["user-1", "user-2", "user-3", "user-4"]) {
        const btn = harness.makeButtonInteraction({ customId, userId });
        await routeInteraction(harness.client, btn);
        presses.push(btn);
      }

      expect(presses.every((b) => isValidDropV2Payload(lastPrivateReply(b)))).toBe(true);
      expect(presses.map((b) => dropPostText(lastPrivateReply(b)))).toEqual([
        expect.stringContaining("You're in (#1)"),
        expect.stringContaining("You're in (#2)"),
        expect.stringContaining("Waitlisted (#1)"),
        expect.stringContaining("Waitlisted (#2)"),
      ]);
      // All replies are ephemeral (deferred with Ephemeral flag) and zero DMs sent
      expect(presses.every((b) => b.defers[0]?.flags === MessageFlags.Ephemeral)).toBe(true);
      expect(presses.every((b) => b.dmCalls.length === 0)).toBe(true);

      // 3. Pressing In again while already signed up shows the Change quantity picker without adding a row
      const dupAllocated = harness.makeButtonInteraction({ customId, userId: "user-1" });
      await routeInteraction(harness.client, dupAllocated);
      expect(isValidDropV2Payload(lastPrivateReply(dupAllocated))).toBe(true);
      expect(dropPostText(lastPrivateReply(dupAllocated))).toContain(
        "You're currently in for 1 bottle (#1)."
      );
      expect(dropPostSelectMenus(lastPrivateReply(dupAllocated))).toHaveLength(1);

      const dupWaitlisted = harness.makeButtonInteraction({ customId, userId: "user-3" });
      await routeInteraction(harness.client, dupWaitlisted);
      expect(isValidDropV2Payload(lastPrivateReply(dupWaitlisted))).toBe(true);
      expect(dropPostText(lastPrivateReply(dupWaitlisted))).toContain(
        "You're currently waitlisted for 1 bottle (holding 0, #1)."
      );
      expect(dropPostSelectMenus(lastPrivateReply(dupWaitlisted))).toHaveLength(1);
      expect(harness.drops.listSignups(drop.id)).toHaveLength(4);

      // 4. Mod removes user-1 from #mod-chat -> user-3 moves up from waitlist in first-come order
      const remove = harness.makeCommandInteraction({
        commandName: "drop",
        subcommand: "remove",
        channelId: "ch-mod",
        values: { user: { id: "user-1" } },
        userId: "mod-1",
        roleIds: ["role-drop-mod"],
      });
      await routeInteraction(harness.client, remove);
      const removeReply = lastPrivateReply(remove);
      expect(isValidDropV2Payload(removeReply)).toBe(true);
      expect(dropPostText(removeReply)).toContain(
        "Removed <@user-1> from the list. <@user-3> moved up from the waitlist."
      );
      expect(remove.defers[0]?.flags).toBe(MessageFlags.Ephemeral);
      expect(remove.dmCalls).toEqual([]);

      // 5. Mod closes drop from #mod-chat -> final allocated list in #bottle-drops shows user-2 then user-3
      const close = harness.makeCommandInteraction({
        commandName: "drop",
        subcommand: "close",
        channelId: "ch-mod",
        userId: "mod-1",
        roleIds: ["role-drop-mod"],
      });
      await routeInteraction(harness.client, close);
      const closeReply = lastPrivateReply(close);
      expect(isValidDropV2Payload(closeReply)).toBe(true);
      expect(dropPostText(closeReply)).toContain("Drop locked. Final allocated list posted.");

      const dropChannel = harness.channels.get("ch-drops");
      const finalEdit = dropChannel.edits.at(-1).payload;
      expect(isValidDropV2Payload(finalEdit)).toBe(true);
      expect(dropPostText(finalEdit)).toContain("**Allocated**\n1. <@user-2> ×1\n2. <@user-3> ×1");
      expect(dropPostButtons(finalEdit)[0].disabled).toBe(true);
    } finally {
      harness.close();
    }
  });

  test("when targetChannel.send fails, deferred ephemeral reply is kept instead of deleted", async () => {
    const failingChannel = createChannel("777888999", { name: "locked-drops", guildId: "guild-1" });
    failingChannel.send = async () => {
      throw new Error("Missing Permissions");
    };
    const harness = createHarness({
      channels: [
        createChannel("ch-mod", { name: "mod-chat", guildId: "guild-1" }),
        failingChannel,
      ],
      settingsOverrides: { dropChannel: "777888999" },
    });

    try {
      const draft = harness.seedReadyDraft({ userId: "mod-1", bottle: "Blanton's" });
      const interaction = harness.makeButtonInteraction({
        customId: wizPublishCustomId(draft.id),
        channelId: "ch-mod",
        userId: "mod-1",
        roleIds: ["role-mod"],
      });
      let deleted = 0;
      interaction.deleteReply = async () => {
        deleted += 1;
      };

      await routeInteraction(harness.client, interaction);

      expect(deleted).toBe(0);
      expect(interaction.deferred).toBe(true);
      expect(interaction.editReplies[0].content).toContain("Could not post the drop");
      expect(harness.drops.listDrops({ guildId: "guild-1" })).toHaveLength(0);
      expect(harness.drops.getDraft(draft.id)?.step).toBe("preview");
    } finally {
      harness.close();
    }
  });

  test("/settings reset respects config.defaultSettings when stored default predates dropChannel", async () => {
    const harness = createHarness();
    try {
      // Simulate an upgraded settings.sqlite whose "default" row has no dropChannel key,
      // while config.defaultSettings sets one.
      harness.client.settings.set("default", {
        modRole: "Moderator",
        adminRole: "Administrator",
        systemNotice: "true",
      });
      harness.client.config.defaultSettings = {
        ...DEFAULT_SETTINGS,
        dropChannel: "#bottle-drops",
      };
      harness.client.writeSettings("guild-1", { dropChannel: "#other-drops" });

      const reset = harness.makeCommandInteraction({
        commandName: "settings",
        subcommand: "reset",
        values: { key: "dropChannel" },
        userId: "admin-1",
        roleIds: ["role-admin"],
      });
      await routeInteraction(harness.client, reset);

      const resetReply = lastPrivateReply(reset);
      expect(isValidDropV2Payload(resetReply)).toBe(true);
      expect(isEphemeralPayload(resetReply)).toBe(true);
      expect(dropPostText(resetReply)).toContain(
        "**`dropChannel`** reset to default `#bottle-drops`"
      );
    } finally {
      harness.close();
    }
  });
});
