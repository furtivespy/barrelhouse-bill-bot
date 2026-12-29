import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ButtonStyle,
  ComponentType,
  InteractionContextType,
  MessageFlags,
  PermissionsBitField,
} from "discord.js";
import Drop from "../src/commands/slash/drop.js";
import DropStore from "../src/db/drops.js";
import {
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  countV2Components,
  countV2TextDisplayChars,
  hasComponentsV2Flag,
} from "../src/util/discordV2.js";
import { saveImageBuffer } from "../src/util/dropImages.js";
import {
  ALLOCATED_FIELD_LIMIT,
  ALLOCATED_TRUNCATION,
  DROP_COMMAND_NAME,
  DROP_EMBED_COLOR,
  IN_BUTTON_PREFIX,
  DropCreateValidationError,
  buildDropComponents,
  buildDropContainer,
  buildDropEmbed,
  buildDropMessage,
  countSignups,
  formatAllocatedList,
  formatDropStatus,
  formatSignupCounts,
  inButtonCustomId,
  parseCloseTime,
  parseDropCreateInput,
  parseInButtonCustomId,
  readCreateOptions,
  signupCountsForDrop,
} from "../src/util/dropPost.js";
import { wizPublishCustomId } from "../src/util/dropWizard.js";
import {
  dropPostButtons,
  dropPostContainer,
  dropPostFooter,
  dropPostMediaUrls,
  dropPostText,
  isEphemeralPayload,
  isValidDropV2Payload,
} from "./helpers/dropV2.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64"
);

function seedReadyDraft(store, overrides = {}) {
  const saved = saveImageBuffer(store.dataDir, "draft-create-test", TINY_PNG, "png");
  return store.saveDraft({
    guildId: "guild-1",
    modId: "mod-1",
    step: "preview",
    imagePath: saved.imagePath,
    fields: {
      bottleName: "EH Taylor Small Batch",
      description: "Cherry and oak.",
      price: "$59.99",
      location: "Liquor Barn",
      bottleLimit: 12,
      maxPerPerson: 1,
      closeTime: "2026-10-24T18:00:00.000Z",
      imageName: saved.imageName,
      ...overrides,
    },
  });
}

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

function memoryDrops() {
  return new DropStore({ filename: ":memory:" });
}

function dropClient(store = memoryDrops(), config = {}) {
  return {
    logger: silentLogger(),
    drops: store,
    config,
  };
}

function optionBag(values = {}) {
  return {
    getSubcommand: (required) => {
      if (values.subcommand == null && required) {
        throw new Error("missing subcommand");
      }
      return values.subcommand ?? "create";
    },
    getString: (name) => (name in values ? values[name] : null),
    getInteger: (name) => (name in values ? values[name] : null),
  };
}

function sampleParsed(overrides = {}) {
  return {
    bottleName: "EH Taylor Small Batch",
    description: null,
    price: null,
    location: null,
    bottleLimit: null,
    maxPerPerson: 1,
    closeTime: null,
    ...overrides,
  };
}

describe("drop create option parsing", () => {
  test("requires a non-empty bottle name and trims fields", () => {
    expect(parseDropCreateInput({ bottle: "  Weller Antique  " })).toEqual(
      sampleParsed({ bottleName: "Weller Antique" })
    );
    expect(() => parseDropCreateInput({})).toThrow(DropCreateValidationError);
    expect(() => parseDropCreateInput({ bottle: "   " })).toThrow(/bottle is required/);
    expect(() => parseDropCreateInput({ bottle: 12 })).toThrow(/bottle must be a string/);
  });

  test("maps optional price, store, description, and limit onto store fields", () => {
    expect(
      parseDropCreateInput({
        bottle: "Blanton's",
        price: " $59.99 ",
        store: " Liquor Barn New Circle ",
        description: " Cherry, oak, and a little rye spice. ",
        limit: 12,
      })
    ).toEqual({
      bottleName: "Blanton's",
      description: "Cherry, oak, and a little rye spice.",
      price: "$59.99",
      location: "Liquor Barn New Circle",
      bottleLimit: 12,
      maxPerPerson: 1,
      closeTime: null,
    });
  });

  test("treats omitted or blank optional fields as unlimited / unset", () => {
    expect(
      parseDropCreateInput({
        bottle: "Eagle Rare",
        price: "",
        store: "  ",
        description: null,
        limit: null,
        closeTime: "",
      })
    ).toEqual(sampleParsed({ bottleName: "Eagle Rare" }));
  });

  test("rejects a non-positive or non-integer limit", () => {
    expect(() => parseDropCreateInput({ bottle: "X", limit: 0 })).toThrow(
      /limit must be a positive integer/
    );
    expect(() => parseDropCreateInput({ bottle: "X", limit: -2 })).toThrow(
      DropCreateValidationError
    );
    expect(() => parseDropCreateInput({ bottle: "X", limit: 1.5 })).toThrow(
      DropCreateValidationError
    );
    expect(() => parseDropCreateInput({ bottle: "X", limit: true })).toThrow(
      DropCreateValidationError
    );
    expect(() => parseDropCreateInput({ bottle: "X", limit: "1e2" })).toThrow(
      DropCreateValidationError
    );
    expect(parseDropCreateInput({ bottle: "X", limit: "6" }).bottleLimit).toBe(6);
  });

  test("interprets offset-less close times in the bot timezone, not the host TZ", () => {
    const spaceForm = parseDropCreateInput({
      bottle: "X",
      closeTime: "2026-10-24 18:00",
    }).closeTime;
    const tForm = parseDropCreateInput({
      bottle: "X",
      closeTime: "2026-10-24T18:00",
    }).closeTime;

    expect(spaceForm).toBe("2026-10-24T22:00:00.000Z");
    expect(tForm).toBe(spaceForm);
    expect(
      parseDropCreateInput({
        bottle: "X",
        closeTime: "2026-01-15T18:00",
      }).closeTime
    ).toBe("2026-01-15T23:00:00.000Z");
    expect(
      parseDropCreateInput(
        { bottle: "X", closeTime: "2026-10-24T18:00" },
        { timeZone: "UTC" }
      ).closeTime
    ).toBe("2026-10-24T18:00:00.000Z");
  });

  test("honors explicit Z and offsets and rejects invalid close times", () => {
    expect(
      parseDropCreateInput({
        bottle: "X",
        closeTime: "2026-10-24T18:00:00.000Z",
      }).closeTime
    ).toBe("2026-10-24T18:00:00.000Z");
    expect(
      parseDropCreateInput({
        bottle: "X",
        closeTime: "2026-10-24T18:00:00-04:00",
      }).closeTime
    ).toBe("2026-10-24T22:00:00.000Z");
    expect(parseCloseTime("2026-10-24T18:00:00+0500")).toBe("2026-10-24T13:00:00.000Z");
    expect(() => parseDropCreateInput({ bottle: "X", closeTime: true })).toThrow(
      /close time must be a valid date/
    );
    expect(() => parseDropCreateInput({ bottle: "X", closeTime: "tonight" })).toThrow(
      /ISO 8601/
    );
    expect(() => parseDropCreateInput({ bottle: "X", closeTime: "2026" })).toThrow(
      DropCreateValidationError
    );
    expect(() => parseDropCreateInput({ bottle: "X", closeTime: "2026-10-24" })).toThrow(
      /ISO 8601/
    );
    expect(() => parseDropCreateInput({ bottle: "X", closeTime: "2026-02-30T18:00" })).toThrow(
      /close time must be a valid date/
    );
    expect(() => parseDropCreateInput({ bottle: "X", closeTime: "2026-10-24T24:00" })).toThrow(
      /close time must be a valid date/
    );
  });

  test("reads Discord slash options including close_time", () => {
    expect(
      readCreateOptions({
        options: optionBag({
          bottle: "Weller",
          price: "$40",
          store: "Party Mart",
          limit: 4,
          close_time: "2026-10-24T18:00:00Z",
          description: "Caramel.",
        }),
      })
    ).toEqual({
      bottle: "Weller",
      price: "$40",
      store: "Party Mart",
      limit: 4,
      maxPerPerson: null,
      closeTime: "2026-10-24T18:00:00Z",
      description: "Caramel.",
    });
  });
});

describe("drop embed and In button rendering", () => {
  test("formats live counts from store allocated/waitlist totals", () => {
    expect(
      formatSignupCounts({ allocated: 7, waitlisted: 3, bottleLimit: 12 })
    ).toBe("7/12 in, 3 waitlisted");
    expect(formatSignupCounts({ allocated: 0, waitlisted: 0, bottleLimit: 12 })).toBe(
      "0/12 in, 0 waitlisted"
    );
    expect(formatSignupCounts({ allocated: 4, waitlisted: 0, bottleLimit: null })).toBe(
      "4 in, 0 waitlisted"
    );

    const counts = countSignups([
      { status: "allocated" },
      { status: "allocated" },
      { status: "waitlist" },
      { status: "removed" },
    ]);
    expect(counts).toEqual({
      allocated: 2,
      waitlisted: 1,
      allocatedBottles: 2,
      requestedBottles: 3,
      waitingBottles: 1,
    });
    expect(formatSignupCounts({ ...counts, bottleLimit: 2 })).toBe("2/2 in, 1 waitlisted");
  });

  test("reads live counts from the drop store and ignores removed rows", () => {
    const store = memoryDrops();
    const drop = store.createDrop({
      guildId: "guild-1",
      channelId: "channel-1",
      bottleName: "EH Taylor Small Batch",
      bottleLimit: 12,
      createdBy: "mod-1",
    });
    store.createSignup({ dropId: drop.id, userId: "u1", status: "allocated" });
    store.createSignup({ dropId: drop.id, userId: "u2", status: "allocated" });
    store.createSignup({ dropId: drop.id, userId: "u3", status: "waitlist" });
    store.createSignup({
      dropId: drop.id,
      userId: "u4",
      status: "removed",
      removedBy: "mod-1",
    });

    expect(signupCountsForDrop(store, drop)).toEqual({
      allocated: 2,
      waitlisted: 1,
      bottleLimit: 12,
    });
    store.close();
  });

  test("builds an embed with bottle details and a single In button", () => {
    const drop = {
      id: "drop-1",
      bottleName: "EH Taylor Small Batch",
      description: "Cherry, oak, and a little rye spice.",
      price: "$59.99",
      location: "Liquor Barn New Circle",
      bottleLimit: 12,
      closeTime: "2026-10-24T18:00:00.000Z",
      status: "open",
    };
    const embed = buildDropEmbed(drop, {
      allocated: 7,
      waitlisted: 3,
      bottleLimit: 12,
    }).toJSON();

    expect(embed.title).toBe("EH Taylor Small Batch");
    expect(embed.description).toBe("Cherry, oak, and a little rye spice.");
    expect(embed.color).toBe(DROP_EMBED_COLOR);
    expect(embed.footer.text).toBe("Open");
    expect(embed.fields).toEqual(
      expect.arrayContaining([
        { name: "Price", value: "$59.99", inline: true },
        { name: "Pickup location", value: "Liquor Barn New Circle", inline: true },
        { name: "Limit", value: "12", inline: true },
        { name: "Closes", value: "<t:1792864800:f> (<t:1792864800:R>)", inline: true },
        { name: "Sign-ups", value: "7/12 in, 3 waitlisted", inline: false },
      ])
    );

    const row = buildDropComponents(drop.id)[0].toJSON();
    expect(row.components).toHaveLength(1);
    expect(row.components[0].label).toBe("In");
    expect(row.components[0].custom_id).toBe("drop:in:drop-1");
    expect(row.components[0].style).toBe(ButtonStyle.Success);
    expect(row.components[0].disabled).toBeFalsy();
    expect(inButtonCustomId(drop.id).startsWith("drop:")).toBe(true);
    expect(inButtonCustomId(drop.id).startsWith(IN_BUTTON_PREFIX)).toBe(true);
    expect(parseInButtonCustomId("drop:in:drop-1")).toBe("drop-1");
    expect(buildDropMessage(drop, { allocated: 0, waitlisted: 0 }).components).toHaveLength(1);
  });

  test("omits empty optional embed fields and still shows the live count", () => {
    const embed = buildDropEmbed(
      {
        id: "drop-2",
        bottleName: "Eagle Rare",
        description: null,
        price: null,
        location: null,
        bottleLimit: null,
        closeTime: null,
        status: "open",
      },
      { allocated: 0, waitlisted: 0 }
    ).toJSON();

    expect(embed.description).toBeUndefined();
    expect(embed.fields).toEqual([
      { name: "Sign-ups", value: "0 in, 0 waitlisted", inline: false },
    ]);
  });

  test("closed posts show Locked, the allocated list, and a disabled In button", () => {
    const drop = {
      id: "drop-closed",
      bottleName: "EH Taylor Small Batch",
      description: null,
      price: null,
      location: null,
      bottleLimit: 2,
      closeTime: null,
      status: "closed",
    };
    const signups = [
      { userId: "user-1", status: "allocated" },
      { userId: "user-2", status: "allocated" },
      { userId: "user-3", status: "waitlist" },
    ];
    const payload = buildDropMessage(
      drop,
      { allocated: 2, waitlisted: 1, bottleLimit: 2 },
      { signups }
    );
    expect(isValidDropV2Payload(payload)).toBe(true);
    expect(formatDropStatus("closed")).toBe("Locked");
    expect(dropPostFooter(payload)).toBe("Locked");
    const text = dropPostText(payload);
    expect(text).toContain("2/2 in, 1 waitlisted");
    expect(text).toContain("**Allocated**\n1. <@user-1>\n2. <@user-2>");
    const buttons = dropPostButtons(payload);
    expect(buttons).toHaveLength(1);
    expect(buttons[0].disabled).toBe(true);
    expect(formatAllocatedList(signups)).toBe("1. <@user-1>\n2. <@user-2>");
  });

  test("canceled posts show Canceled and a disabled In button without an allocated list", () => {
    const payload = buildDropMessage(
      {
        id: "drop-canceled",
        bottleName: "Eagle Rare",
        status: "canceled",
      },
      { allocated: 1, waitlisted: 0 }
    );
    expect(isValidDropV2Payload(payload)).toBe(true);
    expect(formatDropStatus("canceled")).toBe("Canceled");
    expect(dropPostFooter(payload)).toBe("Canceled");
    expect(dropPostText(payload)).not.toContain("**Allocated**");
    expect(dropPostButtons(payload)[0].disabled).toBe(true);
  });

  test("Components V2 drop container renders bourbon-gold accent, gallery image, details, description, buttons, and respects Discord limits", () => {
    const drop = {
      id: "drop-v2",
      bottleName: "Blanton's Gold",
      description: "Rich caramel, vanilla, and baking spice.",
      price: "$129.99",
      location: "Liquor Barn New Circle",
      bottleLimit: 12,
      maxPerPerson: 2,
      closeTime: "2026-10-24T18:00:00.000Z",
      imageName: "blantons.png",
      status: "open",
    };
    const payload = buildDropMessage(drop, {
      allocated: 3,
      allocatedBottles: 5,
      waitlisted: 1,
      bottleLimit: 12,
      maxPerPerson: 2,
    });

    expect(hasComponentsV2Flag(payload)).toBe(true);
    expect(payload.content).toBeUndefined();
    expect(payload.embeds).toBeUndefined();
    expect(isValidDropV2Payload(payload)).toBe(true);

    const container = dropPostContainer(payload);
    expect(container.type).toBe(ComponentType.Container);
    expect(container.accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostMediaUrls(payload)).toEqual(["attachment://blantons.png"]);

    const text = dropPostText(payload);
    expect(text).toContain("## Blanton's Gold");
    expect(text).toContain("**Price:** $129.99");
    expect(text).toContain("**Pickup:** Liquor Barn New Circle");
    expect(text).toContain("**Bottles:** 12");
    expect(text).toContain("**Max/person:** 2");
    expect(text).toContain("**Closes:** <t:1792864800:f> (<t:1792864800:R>)");
    expect(text).toContain("**Sign-ups:** 5/12 bottles taken · max 2 per person · 1 waiting");
    expect(text).toContain("Rich caramel, vanilla, and baking spice.");
    expect(dropPostFooter(payload)).toBe("Open");

    const buttons = dropPostButtons(payload);
    expect(buttons.map((b) => b.label)).toEqual(["In", "Change quantity", "Drop out"]);
    expect(buttons.map((b) => b.custom_id)).toEqual([
      "drop:in:drop-v2",
      "drop:qty:drop-v2",
      "drop:out:drop-v2",
    ]);

    // Huge description is truncated so total TextDisplay chars stay within 4,000
    const hugeContainer = buildDropContainer(
      { ...drop, description: "x".repeat(5000), status: "closed" },
      { allocated: 1, allocatedBottles: 1, waitlisted: 0, bottleLimit: 12, maxPerPerson: 2 },
      {
        signups: Array.from({ length: 80 }, (_, i) => ({
          userId: `user-${String(i).padStart(18, "0")}`,
          status: "allocated",
          heldQty: 1,
        })),
      }
    );
    expect(countV2Components([hugeContainer])).toBeLessThanOrEqual(MAX_V2_COMPONENTS);
    expect(countV2TextDisplayChars([hugeContainer])).toBeLessThanOrEqual(MAX_V2_TEXT_CHARS);

    // Suppresses mentions in V2 TextDisplay blocks
    expect(payload.allowedMentions).toEqual({ parse: [] });

    // Whitespace-only bottleName/description/price/location never produce empty TextDisplay or blank alt text
    const blankFieldsPayload = buildDropMessage(
      {
        id: "drop-blank",
        bottleName: "   ",
        description: "   \n  ",
        price: "  ",
        location: "\t",
        imageName: "bottle.png",
        status: "open",
      },
      { allocated: 0, waitlisted: 0 }
    );
    expect(isValidDropV2Payload(blankFieldsPayload)).toBe(true);
    expect(dropPostText(blankFieldsPayload)).toContain("## Bottle Drop");
    const galleryComp = dropPostContainer(blankFieldsPayload).components.find(
      (c) => c.type === ComponentType.MediaGallery
    );
    expect(galleryComp.items[0].description).toBeUndefined();

    // Missing on-disk image with includeImage: true omits MediaGallery rather than emitting a broken attachment://
    const missingImgPayload = buildDropMessage(
      {
        id: "drop-missing-img",
        bottleName: "Weller",
        imagePath: "drop-images/does-not-exist.png",
        imageName: "does-not-exist.png",
        status: "open",
      },
      { allocated: 0, waitlisted: 0 },
      { dataDir: os.tmpdir(), includeImage: true }
    );
    expect(isValidDropV2Payload(missingImgPayload)).toBe(true);
    expect(missingImgPayload.files).toBeUndefined();
    expect(dropPostMediaUrls(missingImgPayload)).toEqual([]);
  });

  test("allocated list truncates on a whole mention, not mid-tag", () => {
    const signups = Array.from({ length: 80 }, (_, i) => ({
      userId: `user-${String(i).padStart(18, "0")}`,
      status: "allocated",
    }));
    const text = formatAllocatedList(signups);
    expect(text.length).toBeLessThanOrEqual(ALLOCATED_FIELD_LIMIT);
    expect(text.endsWith(ALLOCATED_TRUNCATION)).toBe(true);
    const body = text.slice(0, -ALLOCATED_TRUNCATION.length);
    expect(body.endsWith(">")).toBe(true);
    expect((body.match(/<@/g) || []).length).toBe((body.match(/>/g) || []).length);
    expect(body).not.toMatch(/<@[^>]*$/);
  });
});

function modRoleContext(allowed = true, roleName = "Moderator") {
  return {
    guild: {
      id: "guild-1",
      roles: {
        cache: new Map([["role-mod", { id: "role-mod", name: roleName }]]),
      },
    },
    member: {
      roles: {
        cache: allowed ? new Map([["role-mod", { id: "role-mod", name: roleName }]]) : new Map(),
      },
    },
  };
}

describe("/drop create", () => {
  test("exposes slash metadata, create options, and no ManageMessages default", () => {
    const command = new Drop({ logger: silentLogger() });
    const json = command.data.toJSON();

    expect(command.data.name).toBe(DROP_COMMAND_NAME);
    expect(command.conf.permLevel).toBe("User");
    expect(json.default_member_permissions).toBeUndefined();
    expect(json.contexts).toEqual([InteractionContextType.Guild]);
    expect(json.dm_permission).toBeUndefined();

    const create = json.options.find((option) => option.name === "create");
    expect(create).toBeDefined();
    expect(create.options.map((option) => option.name)).toEqual([
      "bottle",
      "price",
      "store",
      "limit",
      "max_per_person",
      "close_time",
      "description",
    ]);
    expect(create.options.find((option) => option.name === "bottle").required).toBe(false);
    expect(create.options.find((option) => option.name === "price").required).toBe(false);
  });

  test("opens wizard on /drop create and publishes via Publish with picture and message id", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-create-pub-"));
    const store = new DropStore({ dataDir });
    try {
      const command = new Drop(dropClient(store));
      const modals = [];

      const draft = await command.execute({
        guildId: "guild-1",
        channelId: "channel-9",
        user: { id: "mod-1" },
        ...modRoleContext(true),
        options: optionBag({
          bottle: "EH Taylor Small Batch",
          price: "$59.99",
          store: "Liquor Barn",
          limit: 12,
          close_time: "2026-10-24T18:00:00Z",
          description: "Cherry and oak.",
        }),
        showModal: async (modal) => modals.push(modal),
      });

      // Nothing posted publicly yet; wizard opened Picture modal directly
      expect(store.listDrops()).toEqual([]);
      expect(modals).toHaveLength(1);
      expect(modals[0].toJSON().custom_id).toContain("drop:wiz:modal:picture:");

      // Attach draft image and publish
      const savedImg = saveImageBuffer(dataDir, `draft-${draft.id}`, TINY_PNG, "png");
      store.updateDraft(draft.id, {
        step: "preview",
        imagePath: savedImg.imagePath,
        fields: { ...draft.fields, imageName: savedImg.imageName },
      });

      const sent = [];
      const privates = [];
      const publishInteraction = {
        customId: wizPublishCustomId(draft.id),
        guildId: "guild-1",
        channelId: "channel-9",
        user: { id: "mod-1" },
        ...modRoleContext(true),
        deferred: false,
        replied: false,
        deferReply: async () => {
          publishInteraction.deferred = true;
        },
        editReply: async (payload) => privates.push(payload),
        channel: {
          send: async (payload) => {
            sent.push(payload);
            return { id: "msg-42" };
          },
        },
      };

      const drop = await command.button(publishInteraction);

      expect(drop).toMatchObject({
        guildId: "guild-1",
        channelId: "channel-9",
        messageId: "msg-42",
        bottleName: "EH Taylor Small Batch",
        description: "Cherry and oak.",
        price: "$59.99",
        location: "Liquor Barn",
        bottleLimit: 12,
        maxPerPerson: 1,
        createdBy: "mod-1",
        status: "open",
      });
      expect(store.getDrop(drop.id).messageId).toBe("msg-42");
      expect(sent).toHaveLength(1);
      expect(sent[0].files).toHaveLength(1);
      expect(isValidDropV2Payload(sent[0])).toBe(true);
      expect(dropPostMediaUrls(sent[0])).toEqual([`attachment://${drop.imageName}`]);
      const sentText = dropPostText(sent[0]);
      expect(sentText).toContain("## EH Taylor Small Batch");
      expect(sentText).toContain("**Pickup:** Liquor Barn");
      expect(sentText).toContain("**Bottles:** 12");
      expect(sentText).toContain("**Max/person:** 1");
      expect(sentText).toContain("0/12 bottles taken · max 1 per person · 0 waiting");
      const button = dropPostButtons(sent[0])[0];
      expect(button.label).toBe("In");
      expect(button.custom_id).toBe(inButtonCustomId(drop.id));
      expect(isValidDropV2Payload(privates[0])).toBe(true);
      expect(dropPostText(privates[0])).toContain("Drop posted in <#channel-9>.");
      expect(dropPostButtons(privates[0])).toEqual([
        expect.objectContaining({
          label: "View drop post",
          style: ButtonStyle.Link,
          url: "https://discord.com/channels/guild-1/channel-9/msg-42",
        }),
      ]);
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("replies ephemerally when command is used outside a guild or prefill option is invalid", async () => {
    const command = new Drop(dropClient());
    const replies = [];

    await command.execute({
      guildId: null,
      channelId: null,
      user: { id: "mod-1" },
      options: optionBag({ bottle: "X" }),
      reply: async (payload) => replies.push(payload),
    });
    await command.execute({
      guildId: "guild-1",
      channelId: "channel-1",
      user: { id: "mod-1" },
      ...modRoleContext(true),
      options: optionBag({ close_time: "not-a-date" }),
      reply: async (payload) => replies.push(payload),
    });

    expect(replies[0]).toEqual({
      content: "Use /drop in a server channel.",
      flags: MessageFlags.Ephemeral,
    });
    expect(replies[1].content).toMatch(/close time must be an ISO 8601 date/);
    expect(replies[1].flags).toBe(MessageFlags.Ephemeral);
    expect(command.client.drops.listDrops()).toEqual([]);
    command.client.drops.close();
  });

  test("posts via channel.send on Publish, persists the message id, and acks with a link", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-create-send-"));
    const store = new DropStore({ dataDir });
    try {
      const draft = seedReadyDraft(store, { bottleName: "Weller Antique", bottleLimit: 6 });
      const command = new Drop(dropClient(store));
      const sent = [];
      const privates = [];
      const interaction = {
        customId: wizPublishCustomId(draft.id),
        guildId: "guild-1",
        channelId: "channel-9",
        user: { id: "mod-1" },
        ...modRoleContext(true),
        deferred: false,
        replied: false,
        deferReply: async () => {
          interaction.deferred = true;
        },
        editReply: async (payload) => privates.push(payload),
        channel: {
          send: async (payload) => {
            sent.push(payload);
            return { id: "msg-send-7" };
          },
        },
      };

      const drop = await command.button(interaction);

      expect(drop.messageId).toBe("msg-send-7");
      expect(store.getDrop(drop.id).messageId).toBe("msg-send-7");
      expect(sent).toHaveLength(1);
      expect(isValidDropV2Payload(sent[0])).toBe(true);
      expect(dropPostText(sent[0])).toContain("## Weller Antique");
      expect(isValidDropV2Payload(privates[0])).toBe(true);
      expect(dropPostText(privates[0])).toContain("Drop posted in <#channel-9>.");
      expect(dropPostButtons(privates[0])).toEqual([
        expect.objectContaining({
          label: "View drop post",
          style: ButtonStyle.Link,
          url: "https://discord.com/channels/guild-1/channel-9/msg-send-7",
        }),
      ]);
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("keeps draft and does not persist a drop when channel.send fails on Publish", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-create-send-fail-"));
    const store = new DropStore({ dataDir });
    try {
      const draft = seedReadyDraft(store, { bottleName: "EH Taylor" });
      const command = new Drop(dropClient(store));
      const replies = [];
      const interaction = {
        customId: wizPublishCustomId(draft.id),
        guildId: "guild-1",
        channelId: "channel-1",
        user: { id: "mod-1" },
        ...modRoleContext(true),
        deferred: false,
        replied: false,
        deferReply: async () => {
          interaction.deferred = true;
        },
        editReply: async (payload) => replies.push(payload),
        channel: {
          send: async () => {
            throw new Error("Missing Access");
          },
        },
      };

      await command.button(interaction);

      expect(store.listDrops()).toEqual([]);
      expect(store.getDraft(draft.id)?.step).toBe("preview");
      expect(replies[0].content).toContain("Could not post the drop");
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("deletes the channel message and keeps draft when persist fails after channel.send", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-create-persist-fail-"));
    const store = new DropStore({ dataDir });
    try {
      const draft = seedReadyDraft(store, { bottleName: "Weller" });
      const deleted = [];
      const replies = [];
      store.finalizePublishedDraft = () => {
        throw new Error("disk full");
      };
      const command = new Drop(dropClient(store));
      const interaction = {
        customId: wizPublishCustomId(draft.id),
        guildId: "guild-1",
        channelId: "channel-1",
        user: { id: "mod-1" },
        ...modRoleContext(true),
        deferred: false,
        replied: false,
        deferReply: async () => {
          interaction.deferred = true;
        },
        editReply: async (payload) => replies.push(payload),
        channel: {
          send: async () => ({
            id: "msg-send-fail",
            delete: async () => deleted.push("message"),
          }),
        },
      };

      await command.button(interaction);

      expect(deleted).toEqual(["message"]);
      expect(store.getDraft(draft.id)?.step).toBe("preview");
      expect(replies[0].content).toContain("Could not save the drop");
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("replies ephemerally when createdBy is missing", async () => {
    const store = memoryDrops();
    const command = new Drop(dropClient(store));
    const replies = [];

    await command.execute({
      guildId: "guild-1",
      channelId: "channel-1",
      user: {},
      ...modRoleContext(true),
      options: optionBag({ bottle: "X" }),
      reply: async (payload) => replies.push(payload),
    });

    expect(replies[0]).toEqual({
      content: "Could not determine who created this drop.",
      flags: MessageFlags.Ephemeral,
    });
    expect(store.listDrops()).toEqual([]);
    store.close();
  });

  test("uses the configured bot timezone when pre-filling a drop draft", async () => {
    const store = memoryDrops();
    const command = new Drop(dropClient(store, { timezone: "UTC" }));
    const draft = await command.execute({
      guildId: "guild-1",
      channelId: "channel-1",
      user: { id: "mod-1" },
      ...modRoleContext(true),
      options: optionBag({
        bottle: "X",
        close_time: "2026-10-24T18:00",
      }),
      showModal: async () => {},
    });

    expect(draft.fields.closeTime).toBe("2026-10-24T18:00:00.000Z");
    store.close();
  });

  test("In button customId still routes through the drop command prefix", async () => {
    const store = memoryDrops();
    const drop = store.createDrop({
      guildId: "guild-1",
      channelId: "channel-1",
      bottleName: "Eagle Rare",
      createdBy: "mod-1",
    });
    const command = new Drop(dropClient(store));
    const replies = [];
    await command.button({
      customId: inButtonCustomId(drop.id),
      user: { id: "user-1" },
      reply: async (payload) => replies.push(payload),
    });
    expect(isValidDropV2Payload(replies[0])).toBe(true);
    expect(isEphemeralPayload(replies[0])).toBe(true);
    expect(dropPostText(replies[0])).toContain("## Eagle Rare");
    expect(dropPostText(replies[0])).toContain("You're in (#1)");
    expect(inButtonCustomId(drop.id).startsWith("drop:")).toBe(true);
    store.close();
  });
});
