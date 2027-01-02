import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ComponentType, MessageFlags, PermissionsBitField } from "discord.js";
import Drop from "../src/commands/slash/drop.js";
import DropStore from "../src/db/drops.js";
import {
  DROP_MANAGE_DENIED,
  SIGNUP_CSV_HEADERS,
  buildDropManageDeniedPayload,
  buildExportResultPayload,
  buildModListPayload,
  buildPickupResultPayload,
  buildRemoveResultPayload,
  buildSignupCsv,
  csvFilename,
  dropAutocompleteChoices,
  escapeCsvField,
  formatPickupReply,
  formatRemoveReply,
  hasDropManagePermission,
  listPageButtonCustomId,
  parseListPageButtonCustomId,
  parsePickupButtonCustomId,
  pickupButtonCustomId,
  resolveModDrop,
  rosterSections,
} from "../src/util/dropMod.js";
import { WARNING_ACCENT_COLOR, walkV2Components } from "../src/util/discordV2.js";
import { DROP_EMBED_COLOR, inButtonCustomId } from "../src/util/dropPost.js";
import {
  dropPostButtons,
  dropPostContainer,
  dropPostFooter,
  dropPostText,
  isEphemeralPayload,
  isValidDropV2Payload,
} from "./helpers/dropV2.js";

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

function memoryDrops() {
  return new DropStore({ filename: ":memory:" });
}

function sampleDrop(overrides = {}) {
  return {
    guildId: "guild-1",
    channelId: "channel-1",
    bottleName: "EH Taylor Small Batch",
    createdBy: "mod-1",
    ...overrides,
  };
}

function dropClient(store = memoryDrops()) {
  return {
    logger: silentLogger(),
    drops: store,
  };
}

function managePerms(allowed = true) {
  return {
    has: (flag) =>
      allowed &&
      (flag === PermissionsBitField.Flags.ManageMessages || flag === "ManageMessages"),
  };
}

function optionBag(values = {}) {
  return {
    getSubcommand: (required) => {
      if (values.subcommand == null && required) {
        throw new Error("missing subcommand");
      }
      return values.subcommand ?? null;
    },
    getString: (name) => (name in values ? values[name] : null),
    getInteger: (name) => (name in values ? values[name] : null),
    getUser: (name) => (name in values ? values[name] : null),
    getFocused: (full) =>
      values.focused ?? (full ? { name: "drop", value: values.drop ?? "" } : values.drop ?? ""),
  };
}

function modRoleContext(allowed = true, roleName = "Moderator", roleId = "role-mod") {
  return {
    guild: {
      id: "guild-1",
      roles: {
        cache: new Map([[roleId, { id: roleId, name: roleName }]]),
      },
    },
    member: {
      roles: {
        cache: allowed ? new Map([[roleId, { id: roleId, name: roleName }]]) : new Map(),
      },
    },
  };
}

function commandInteraction({ subcommand, extras = {}, values = {} }) {
  const replies = [];
  const editReplies = [];
  const followUps = [];
  const defers = [];
  const channelEdits = [];
  const interaction = {
    guildId: "guild-1",
    channelId: "channel-1",
    user: { id: "mod-1" },
    ...modRoleContext(true),
    options: optionBag({ subcommand, ...values }),
    replies,
    editReplies,
    followUps,
    defers,
    channelEdits,
    deferred: false,
    replied: false,
    deferReply: async (payload) => {
      defers.push(payload);
      interaction.deferred = true;
    },
    editReply: async (payload) => {
      editReplies.push(payload);
    },
    followUp: async (payload) => {
      followUps.push(payload);
    },
    reply: async (payload) => {
      replies.push(payload);
      interaction.replied = true;
    },
    channel: {
      messages: {
        edit: async (messageId, payload) => {
          channelEdits.push({ messageId, payload });
          return payload;
        },
      },
    },
    ...extras,
  };
  return interaction;
}

function privatePayload(interaction) {
  return interaction.editReplies[0] || interaction.followUps[0] || interaction.replies[0];
}

function seedLimitedDrop(store) {
  const drop = store.createDrop(
    sampleDrop({ id: "drop-1", bottleLimit: 2, messageId: "msg-drop" })
  );
  store.createSignup({
    dropId: drop.id,
    userId: "user-1",
    status: "allocated",
    joinedAt: "2026-10-24T12:00:00.000Z",
  });
  store.createSignup({
    dropId: drop.id,
    userId: "user-2",
    status: "allocated",
    joinedAt: "2026-10-24T12:00:01.000Z",
  });
  store.createSignup({
    dropId: drop.id,
    userId: "user-3",
    status: "waitlist",
    joinedAt: "2026-10-24T12:00:02.000Z",
  });
  return drop;
}

function waitForWorkers(workers, gate, expected) {
  return new Promise((resolve, reject) => {
    const results = [];
    let ready = 0;
    const timer = setTimeout(() => {
      reject(new Error(`workers timed out (${results.length}/${expected} done, ${ready} ready)`));
    }, 15_000);

    const finish = (error, value) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };

    for (const worker of workers) {
      worker.onmessage = (event) => {
        if (event.data?.type === "ready") {
          ready += 1;
          if (ready === expected) {
            Atomics.store(gate, 0, 1);
            Atomics.notify(gate, 0);
          }
          return;
        }
        if (event.data?.type === "done") {
          results.push(event.data);
          if (results.length === expected) {
            finish(null, results);
          }
        }
      };
      worker.onerror = (error) => finish(error);
    }
  });
}

describe("mod list formatting and CSV", () => {
  test("lists allocated people first, then the waitlist, in joined-at order", () => {
    const signups = [
      {
        userId: "late-wait",
        status: "waitlist",
        pickupStatus: "pending",
        joinedAt: "2026-10-24T12:00:03.000Z",
      },
      {
        userId: "second-in",
        status: "allocated",
        pickupStatus: "picked_up",
        joinedAt: "2026-10-24T12:00:01.000Z",
      },
      {
        userId: "first-in",
        status: "allocated",
        pickupStatus: "pending",
        joinedAt: "2026-10-24T12:00:00.000Z",
      },
      {
        userId: "early-wait",
        status: "waitlist",
        pickupStatus: "pending",
        joinedAt: "2026-10-24T12:00:02.000Z",
      },
      {
        userId: "gone",
        status: "removed",
        pickupStatus: "pending",
        removedBy: "mod-1",
        removedAt: "2026-10-24T13:00:00.000Z",
      },
    ];
    const ordered = [
      ...signups.filter((row) => row.status === "allocated").sort((a, b) => a.joinedAt.localeCompare(b.joinedAt)),
      ...signups.filter((row) => row.status === "waitlist").sort((a, b) => a.joinedAt.localeCompare(b.joinedAt)),
      ...signups.filter((row) => row.status === "removed"),
    ];

    const payload = buildModListPayload(
      { id: "drop-1", bottleName: "Weller", bottleLimit: 2, status: "open" },
      ordered
    );
    expect(isValidDropV2Payload(payload)).toBe(true);
    const text = dropPostText(payload);
    expect(text).toContain("**Allocated** (2/2)");
    expect(text).toContain("1. <@first-in> — pending");
    expect(text).toContain("2. <@second-in> — picked up");
    expect(text).toContain("**Waitlist** (2)");
    expect(text).toContain("1. <@early-wait>");
    expect(text).toContain("2. <@late-wait>");
    expect(text).not.toContain("gone");
    expect(text.indexOf("first-in")).toBeLessThan(text.indexOf("second-in"));
    expect(text.indexOf("Allocated")).toBeLessThan(text.indexOf("Waitlist"));
    expect(text.indexOf("early-wait")).toBeLessThan(text.indexOf("late-wait"));

    const roster = rosterSections(ordered);
    expect(roster.allocated.map((row) => row.userId)).toEqual(["first-in", "second-in"]);
    expect(roster.waitlist.map((row) => row.userId)).toEqual(["early-wait", "late-wait"]);
  });

  test("escapes CSV fields and includes position, status, pickup, and removal audit", () => {
    expect(escapeCsvField(null)).toBe("");
    expect(escapeCsvField("plain")).toBe("plain");
    expect(escapeCsvField("has,comma")).toBe('"has,comma"');
    expect(escapeCsvField('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvField("line\nbreak")).toBe('"line\nbreak"');
    expect(escapeCsvField("line\r\nbreak")).toBe('"line\r\nbreak"');

    const csv = buildSignupCsv([
      {
        userId: 'user,"1"',
        status: "allocated",
        pickupStatus: "picked_up",
        joinedAt: "2026-10-24T12:00:00.000Z",
      },
      {
        userId: "user-2",
        status: "waitlist",
        pickupStatus: "pending",
        joinedAt: "2026-10-24T12:00:01.000Z",
      },
      {
        userId: "user-3",
        status: "removed",
        pickupStatus: "no_show",
        joinedAt: "2026-10-24T11:00:00.000Z",
        removedBy: "mod-2",
        removedAt: "2026-10-24T13:00:00.000Z",
      },
    ]);

    expect(csv.startsWith(`${SIGNUP_CSV_HEADERS.join(",")}\r\n`)).toBe(true);
    expect(csv).toContain(
      'allocated,1,"user,""1""",allocated,1,1,picked_up,2026-10-24T12:00:00.000Z,,'
    );
    expect(csv).toContain("waitlist,1,user-2,waitlist,1,0,pending,2026-10-24T12:00:01.000Z,,");
    expect(csv).toContain(
      "removed,1,user-3,removed,1,0,no_show,2026-10-24T11:00:00.000Z,mod-2,2026-10-24T13:00:00.000Z"
    );
    expect(csv.endsWith("\r\n")).toBe(true);
    expect(csvFilename({ bottleName: "EH Taylor / Small Batch" })).toBe("eh-taylor-small-batch.csv");
  });

  test("builds V2 list with SectionBuilder pickup buttons and parses custom ids", () => {
    const payload = buildModListPayload(
      { id: "drop-1", bottleName: "Weller", bottleLimit: 2, status: "open" },
      [
        { userId: "user-1", status: "allocated", pickupStatus: "pending" },
        { userId: "user-2", status: "allocated", pickupStatus: "pending" },
        { userId: "user-3", status: "waitlist", pickupStatus: "pending" },
      ]
    );
    expect(isValidDropV2Payload(payload)).toBe(true);
    expect(dropPostText(payload)).toContain("## Weller");
    expect(dropPostText(payload)).toContain("1. <@user-1> — pending");
    expect(dropPostText(payload)).toContain("2. <@user-2> — pending");
    expect(dropPostText(payload)).toContain("1. <@user-3>");

    const sections = [];
    walkV2Components(payload.components, (comp) => {
      if (comp.type === ComponentType.Section) sections.push(comp);
    });
    expect(sections).toHaveLength(2);
    expect(sections[0].accessory.label).toBe("Picked up #1");
    expect(sections[0].accessory.custom_id).toBe(
      pickupButtonCustomId("drop-1", "user-1", "picked_up")
    );

    const buttons = dropPostButtons(payload);
    expect(buttons.map((b) => b.label)).toEqual([
      "Picked up #1",
      "Picked up #2",
      "No-show #1",
      "No-show #2",
    ]);
    expect(parsePickupButtonCustomId(sections[0].accessory.custom_id)).toEqual({
      dropId: "drop-1",
      userId: "user-1",
      pickupStatus: "picked_up",
    });
    expect(
      parsePickupButtonCustomId(pickupButtonCustomId("drop-1", "user-1", "no_show", 2))
    ).toEqual({
      dropId: "drop-1",
      userId: "user-1",
      pickupStatus: "no_show",
      page: 2,
    });
    expect(parsePickupButtonCustomId("drop:in:drop-1")).toBeNull();
    expect(parseListPageButtonCustomId(listPageButtonCustomId("drop-1", "next", 2))).toEqual({
      dropId: "drop-1",
      direction: "next",
      page: 2,
    });
    expect(parseListPageButtonCustomId("drop:list-page:drop-1:sideways:2")).toBeNull();
    expect(parseListPageButtonCustomId("drop:list-page:drop-1:next:0")).toBeNull();
  });

  test("paginates large drops within V2 limits, collapses long waitlists, and hides Change max when closed", () => {
    const signups = [];
    for (let i = 1; i <= 12; i += 1) {
      signups.push({
        userId: `alloc-${i}`,
        status: "allocated",
        requestedQty: 3,
        heldQty: i === 2 ? 1 : 2,
        pickupStatus: i === 1 ? "picked_up" : i === 3 ? "no_show" : "pending",
      });
    }
    for (let i = 1; i <= 8; i += 1) {
      signups.push({
        userId: `wait-${i}`,
        status: "waitlist",
        requestedQty: 2,
        heldQty: 0,
        pickupStatus: "pending",
      });
    }

    const lastMaxChange = {
      kind: "max_change",
      actorId: "mod-1",
      at: "2026-10-24T23:42:00.000Z",
      before: { maxPerPerson: 2 },
      after: { maxPerPerson: 3 },
    };
    const drop = {
      id: "drop-big",
      bottleName: "George T. Stagg",
      bottleLimit: 24,
      maxPerPerson: 3,
      status: "open",
    };

    const page1 = buildModListPayload(drop, signups, { lastMaxChange, page: 1 });
    expect(isValidDropV2Payload(page1)).toBe(true);
    const p1Text = dropPostText(page1);
    expect(p1Text).toContain("## George T. Stagg");
    expect(p1Text).toContain("2. <@alloc-2> ×1 of 3 — pending");
    expect(p1Text).toContain("Page 1/3");
    expect(p1Text).toContain("Max raised 2 → 3 by <@mod-1>");

    const collapsibles = [];
    walkV2Components(page1.components, (comp) => {
      if (comp.type === ComponentType.Collapsible) collapsibles.push(comp);
    });
    expect(collapsibles).toHaveLength(1);
    expect(collapsibles[0].items[0].label).toBe("Waitlist (8)");
    expect(collapsibles[0].items[0].expanded).toBe(false);

    const p1Buttons = dropPostButtons(page1);
    expect(p1Buttons.find((b) => b.label === "Picked up #1")?.disabled).toBe(true);
    expect(p1Buttons.find((b) => b.label === "No-show #1")?.disabled).toBe(false);
    expect(p1Buttons.find((b) => b.label === "No-show #3")?.disabled).toBe(true);
    expect(p1Buttons.find((b) => b.label === "Prev")?.disabled).toBe(true);
    expect(p1Buttons.find((b) => b.label === "Next")?.disabled).toBe(false);
    expect(p1Buttons.some((b) => b.label === "Change max")).toBe(true);

    const page2 = buildModListPayload(drop, signups, { lastMaxChange, page: 2 });
    expect(isValidDropV2Payload(page2)).toBe(true);
    expect(dropPostText(page2)).toContain("6. <@alloc-6> ×2 of 3 — pending");
    expect(dropPostText(page2)).toContain("10. <@alloc-10> ×2 of 3 — pending");
    const p2Buttons = dropPostButtons(page2);
    expect(p2Buttons.find((b) => b.label === "Prev")?.disabled).toBe(false);
    expect(p2Buttons.find((b) => b.label === "Next")?.disabled).toBe(false);
    expect(p2Buttons.find((b) => b.label === "Picked up #6")?.custom_id).toBe(
      pickupButtonCustomId("drop-big", "alloc-6", "picked_up", 2)
    );

    const page3 = buildModListPayload(drop, signups, { lastMaxChange, page: 3 });
    expect(isValidDropV2Payload(page3)).toBe(true);
    expect(dropPostText(page3)).toContain("11. <@alloc-11>");
    expect(dropPostText(page3)).toContain("12. <@alloc-12>");
    const p3Buttons = dropPostButtons(page3);
    expect(p3Buttons.find((b) => b.label === "Prev")?.disabled).toBe(false);
    expect(p3Buttons.find((b) => b.label === "Next")?.disabled).toBe(true);

    // Huge waitlist stays within V2 text and component limits without splitting mentions
    const hugeSignups = [
      ...signups.slice(0, 6),
      ...Array.from({ length: 250 }, (_, i) => ({
        userId: `100000000000000${String(i).padStart(4, "0")}`,
        status: "waitlist",
        requestedQty: 2,
        heldQty: 0,
        pickupStatus: "pending",
      })),
    ];
    const hugePayload = buildModListPayload(drop, hugeSignups, { lastMaxChange, page: 1 });
    expect(isValidDropV2Payload(hugePayload)).toBe(true);
    expect(dropPostText(hugePayload).length).toBeLessThanOrEqual(4000);
    expect(dropPostText(hugePayload)).toContain("… and");
    expect(dropPostText(hugePayload)).toContain("/drop export");

    // Canceled drop hides Change max
    const canceledPayload = buildModListPayload({ ...drop, status: "canceled" }, signups);
    expect(isValidDropV2Payload(canceledPayload)).toBe(true);
    expect(dropPostFooter(canceledPayload)).toContain("Canceled");
    expect(dropPostButtons(canceledPayload).some((b) => b.label === "Change max")).toBe(false);
  });

  test("resolves the channel drop and denies a drop from another guild", () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ id: "drop-1" }));
    store.createDrop(sampleDrop({ id: "drop-2", guildId: "guild-2", bottleName: "Other" }));

    expect(resolveModDrop(store, { guildId: "guild-1", channelId: "channel-1" }).id).toBe(drop.id);
    expect(
      resolveModDrop(store, {
        guildId: "guild-1",
        channelId: "channel-1",
        dropRef: "EH Taylor Small Batch",
      }).id
    ).toBe(drop.id);
    expect(() =>
      resolveModDrop(store, { guildId: "guild-1", channelId: "channel-1", dropRef: "drop-2" })
    ).toThrow(/not in this server/);
    store.close();
  });
});

describe("/drop list, remove, pickup, export", () => {
  test("exposes the mod subcommands without ManageMessages default permissions", () => {
    const command = new Drop({ logger: silentLogger() });
    const json = command.data.toJSON();
    expect(json.default_member_permissions).toBeUndefined();
    expect(json.options.map((option) => option.name)).toEqual([
      "create",
      "edit",
      "max",
      "close",
      "cancel",
      "list",
      "remove",
      "pickup",
      "export",
    ]);
    expect(json.options.find((option) => option.name === "remove").options.map((option) => option.name)).toEqual(
      ["user", "drop"]
    );
    expect(
      json.options.find((option) => option.name === "pickup").options.map((option) => option.name)
    ).toEqual(["user", "status", "drop"]);
  });

  test("lists allocated then waitlist as an ephemeral V2 container with pickup buttons", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));
    const interaction = commandInteraction({ subcommand: "list" });

    await command.execute(interaction);

    const payload = privatePayload(interaction);
    expect(isValidDropV2Payload(payload)).toBe(true);
    expect(isEphemeralPayload(payload)).toBe(true);
    const text = dropPostText(payload);
    expect(text).toContain("## EH Taylor Small Batch");
    expect(text).toContain("1. <@user-1> — pending");
    expect(text).toContain("2. <@user-2> — pending");
    expect(text).toContain("1. <@user-3>");
    expect(text.indexOf("user-1")).toBeLessThan(text.indexOf("user-3"));
    expect(dropPostButtons(payload).map((b) => b.label)).toEqual([
      "Picked up #1",
      "Picked up #2",
      "No-show #1",
      "No-show #2",
    ]);
    store.close();
  });

  test("denies create/close/cancel/list/remove/pickup/export without the configured modRole", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));
    const replies = [];

    for (const subcommand of [
      "create",
      "edit",
      "max",
      "close",
      "cancel",
      "list",
      "remove",
      "pickup",
      "export",
    ]) {
      const interaction = commandInteraction({
        subcommand,
        values: {
          bottle: "Blanton's",
          user: { id: "user-1" },
          status: "picked_up",
        },
        extras: { ...modRoleContext(false), memberPermissions: managePerms(true) },
      });
      await command.execute(interaction);
      replies.push(privatePayload(interaction));
    }

    expect(replies.every((payload) => isValidDropV2Payload(payload))).toBe(true);
    expect(replies.every((payload) => isEphemeralPayload(payload))).toBe(true);
    expect(replies.every((payload) => dropPostText(payload).includes(DROP_MANAGE_DENIED))).toBe(
      true
    );
    expect(store.getSignup("drop-1", "user-1").status).toBe("allocated");
    store.close();
  });

  test("buildDropManageDeniedPayload renders role mention, role name, and unconfigured hint as V2", () => {
    const byName = buildDropManageDeniedPayload("Drop Mods");
    expect(isValidDropV2Payload(byName)).toBe(true);
    expect(dropPostText(byName)).toContain(
      "Only members with the `Drop Mods` role can use /drop commands."
    );

    const byId = buildDropManageDeniedPayload("<@&987654321>");
    expect(isValidDropV2Payload(byId)).toBe(true);
    expect(dropPostText(byId)).toContain(
      "Only members with the <@&987654321> role can use /drop commands."
    );

    const unconfigured = buildDropManageDeniedPayload("");
    expect(isValidDropV2Payload(unconfigured)).toBe(true);
    expect(dropPostText(unconfigured)).toContain("No mod role is configured for /drop commands.");
    expect(dropPostText(unconfigured)).toContain(
      "-# Ask an admin to set `modRole` with `/settings set`."
    );
  });

  test("drop command errors with next-step hints render as private V2 containers", async () => {
    const store = memoryDrops();
    const command = new Drop(dropClient(store));
    const interaction = commandInteraction({ subcommand: "list" });

    await command.execute(interaction);

    const payload = privatePayload(interaction);
    expect(isValidDropV2Payload(payload)).toBe(true);
    expect(isEphemeralPayload(payload)).toBe(true);
    expect(dropPostText(payload)).toContain("No drop found in this channel.");
    expect(dropPostText(payload)).toContain(
      "-# Create one with /drop create or pass the drop option."
    );
    store.close();
  });

  test("remove without a bottle records the mod and does not promote", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));
    const interaction = commandInteraction({
      subcommand: "remove",
      values: { user: { id: "user-3" } },
    });

    const result = await command.execute(interaction);

    expect(result.promoted).toBeNull();
    expect(result.signup).toMatchObject({
      userId: "user-3",
      status: "removed",
      removedBy: "mod-1",
    });
    expect(result.signup.removedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const reply = privatePayload(interaction);
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(dropPostContainer(reply).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(reply)).toContain("## EH Taylor Small Batch");
    expect(dropPostText(reply)).toContain("Removed <@user-3> from the list.");
    expect(store.listSignups("drop-1", { status: "allocated" })).toHaveLength(2);
    store.close();
  });

  test("remove with a bottle promotes the next waitlist person and audits the mod", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));
    const interaction = commandInteraction({
      subcommand: "remove",
      values: { user: { id: "user-1" } },
    });

    const result = await command.execute(interaction);

    expect(result.promoted.userId).toBe("user-3");
    expect(result.signup).toMatchObject({
      userId: "user-1",
      status: "removed",
      removedBy: "mod-1",
    });
    expect(store.getSignup("drop-1", "user-3").status).toBe("allocated");
    const reply = privatePayload(interaction);
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(dropPostContainer(reply).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(reply)).toContain(
      "Removed <@user-1> from the list. <@user-3> moved up from the waitlist."
    );
    expect(interaction.channelEdits[0].messageId).toBe("msg-drop");
    store.close();
  });

  test("remove warns with warning accent color when the public post fails to update", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));
    const interaction = commandInteraction({
      subcommand: "remove",
      values: { user: { id: "user-1" } },
      extras: {
        channel: {
          messages: {
            edit: async () => {
              throw new Error("Missing Permissions");
            },
          },
        },
      },
    });

    await command.execute(interaction);

    expect(store.getSignup("drop-1", "user-1").status).toBe("removed");
    const reply = privatePayload(interaction);
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(dropPostContainer(reply).accent_color).toBe(WARNING_ACCENT_COLOR);
    expect(dropPostText(reply)).toContain(
      "Removed <@user-1> from the list. <@user-3> moved up from the waitlist."
    );
    expect(dropPostText(reply)).toContain("The drop post could not be updated.");
    store.close();
  });

  test("remove of an unknown user stays private and changes nothing", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));
    const interaction = commandInteraction({
      subcommand: "remove",
      values: { user: { id: "stranger" } },
    });

    await command.execute(interaction);

    expect(isValidDropV2Payload(privatePayload(interaction))).toBe(true);
    expect(dropPostText(privatePayload(interaction))).toContain("That person is not on this drop.");
    expect(store.listSignups("drop-1")).toHaveLength(3);
    store.close();
  });

  test("pressing In after /drop remove re-signs as a fresh join", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));
    const remove = commandInteraction({
      subcommand: "remove",
      values: { user: { id: "user-1" } },
    });
    await command.execute(remove);

    expect(store.getSignup("drop-1", "user-1")).toMatchObject({
      status: "removed",
      removedBy: "mod-1",
    });
    expect(store.getSignup("drop-1", "user-3").status).toBe("allocated");

    const editReplies = [];
    const defers = [];
    const interaction = {
      customId: inButtonCustomId("drop-1"),
      guildId: "guild-1",
      user: { id: "user-1" },
      memberPermissions: managePerms(false),
      deferred: false,
      replied: false,
      deferReply: async (payload) => {
        defers.push(payload);
        interaction.deferred = true;
      },
      editReply: async (payload) => editReplies.push(payload),
      message: { edit: async () => {} },
    };
    const result = await command.button(interaction);

    expect(defers[0]).toEqual({ flags: MessageFlags.Ephemeral });
    expect(isValidDropV2Payload(editReplies[0])).toBe(true);
    expect(dropPostText(editReplies[0])).toContain("Waitlisted (#1)");
    expect(dropPostText(editReplies[0])).not.toContain(
      "You're not currently signed up for this drop."
    );
    expect(result.created).toBe(true);
    expect(store.getSignup("drop-1", "user-1")).toMatchObject({
      status: "waitlist",
      pickupStatus: "pending",
      removedBy: null,
      removedAt: null,
    });
    expect(store.listSignups("drop-1")).toHaveLength(3);
    store.close();
  });

  test("pickup subcommand marks picked up and no-show", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));

    const picked = commandInteraction({
      subcommand: "pickup",
      values: { user: { id: "user-1" }, status: "picked_up" },
    });
    await command.execute(picked);
    expect(picked.defers[0]).toEqual({ flags: MessageFlags.Ephemeral });
    expect(store.getSignup("drop-1", "user-1").pickupStatus).toBe("picked_up");
    const pickedReply = privatePayload(picked);
    expect(isValidDropV2Payload(pickedReply)).toBe(true);
    expect(dropPostContainer(pickedReply).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(pickedReply)).toContain("Marked <@user-1> as picked up.");

    const noShow = commandInteraction({
      subcommand: "pickup",
      values: { user: { id: "user-2" }, status: "no_show" },
    });
    await command.execute(noShow);
    expect(store.getSignup("drop-1", "user-2").pickupStatus).toBe("no_show");
    const noShowReply = privatePayload(noShow);
    expect(isValidDropV2Payload(noShowReply)).toBe(true);
    expect(dropPostContainer(noShowReply).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(noShowReply)).toContain("Marked <@user-2> as a no-show.");

    const waitlisted = commandInteraction({
      subcommand: "pickup",
      values: { user: { id: "user-3" }, status: "picked_up" },
    });
    await command.execute(waitlisted);
    expect(isValidDropV2Payload(privatePayload(waitlisted))).toBe(true);
    expect(dropPostText(privatePayload(waitlisted))).toMatch(/only allocated/i);
    store.close();
  });

  test("pickup buttons on the list mark status and refresh the V2 roster in place", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));
    const interaction = {
      customId: pickupButtonCustomId("drop-1", "user-2", "picked_up"),
      guildId: "guild-1",
      user: { id: "mod-1" },
      ...modRoleContext(true),
      deferred: false,
      replied: false,
      deferUpdates: 0,
      editReplies: [],
      deferUpdate: async () => {
        interaction.deferUpdates += 1;
        interaction.deferred = true;
      },
      editReply: async (payload) => {
        interaction.editReplies.push(payload);
      },
      update: async () => {
        throw new Error("should use deferUpdate + editReply when deferUpdate is available");
      },
    };

    await command.button(interaction);

    expect(store.getSignup("drop-1", "user-2").pickupStatus).toBe("picked_up");
    expect(interaction.deferUpdates).toBe(1);
    expect(interaction.editReplies).toHaveLength(1);
    const updated = interaction.editReplies[0];
    expect(isValidDropV2Payload(updated)).toBe(true);
    expect(dropPostText(updated)).toContain("Marked <@user-2> as picked up.");
    expect(dropPostText(updated)).toContain("<@user-2> — picked up");
    expect(dropPostButtons(updated).find((b) => b.label === "Picked up #2")?.disabled).toBe(true);
    expect(dropPostButtons(updated).find((b) => b.label === "No-show #2")?.disabled).toBe(false);
    store.close();
  });

  test("pagination buttons refresh in place, preserve page on pickup, and recheck modRole", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(
      sampleDrop({ id: "drop-page", bottleLimit: 10, maxPerPerson: 2 })
    );
    for (let i = 1; i <= 7; i += 1) {
      store.joinSignup(drop.id, `u-${i}`, {
        quantity: 1,
        joinedAt: `2026-10-24T12:00:0${i}.000Z`,
      });
    }
    const command = new Drop(dropClient(store));

    // Page 2 via Next button
    const nextInteraction = {
      customId: listPageButtonCustomId(drop.id, "next", 2),
      guildId: "guild-1",
      user: { id: "mod-1" },
      ...modRoleContext(true),
      deferred: false,
      replied: false,
      deferUpdates: 0,
      editReplies: [],
      deferUpdate: async () => {
        nextInteraction.deferUpdates += 1;
        nextInteraction.deferred = true;
      },
      editReply: async (payload) => {
        nextInteraction.editReplies.push(payload);
      },
    };
    await command.button(nextInteraction);
    expect(nextInteraction.deferUpdates).toBe(1);
    const page2Payload = nextInteraction.editReplies[0];
    expect(isValidDropV2Payload(page2Payload)).toBe(true);
    expect(dropPostText(page2Payload)).toContain("6. <@u-6> ×1 — pending");
    expect(dropPostText(page2Payload)).toContain("7. <@u-7> ×1 — pending");
    expect(dropPostButtons(page2Payload).find((b) => b.label === "Prev")?.disabled).toBe(false);
    expect(dropPostButtons(page2Payload).find((b) => b.label === "Next")?.disabled).toBe(true);

    // Clicking Picked up #6 stays on page 2
    const pick6Id = dropPostButtons(page2Payload).find((b) => b.label === "Picked up #6").custom_id;
    const pick6Interaction = {
      customId: pick6Id,
      guildId: "guild-1",
      user: { id: "mod-1" },
      ...modRoleContext(true),
      deferred: false,
      replied: false,
      editReplies: [],
      deferUpdate: async () => {
        pick6Interaction.deferred = true;
      },
      editReply: async (payload) => {
        pick6Interaction.editReplies.push(payload);
      },
    };
    await command.button(pick6Interaction);
    expect(store.getSignup(drop.id, "u-6").pickupStatus).toBe("picked_up");
    expect(dropPostText(pick6Interaction.editReplies[0])).toContain("Page 2/2");
    expect(dropPostText(pick6Interaction.editReplies[0])).toContain("6. <@u-6> ×1 — picked up");

    // Non-mod is denied on page change
    const deniedReplies = [];
    await command.button({
      customId: listPageButtonCustomId(drop.id, "prev", 1),
      guildId: "guild-1",
      user: { id: "user-9" },
      ...modRoleContext(false),
      memberPermissions: managePerms(true),
      reply: async (payload) => deniedReplies.push(payload),
    });
    expect(isValidDropV2Payload(deniedReplies[0])).toBe(true);
    expect(isEphemeralPayload(deniedReplies[0])).toBe(true);
    expect(dropPostText(deniedReplies[0])).toContain(DROP_MANAGE_DENIED);

    // Cross-guild page button is rejected
    const wrongGuildFollowUps = [];
    const wrongGuild = {
      customId: listPageButtonCustomId(drop.id, "next", 2),
      guildId: "guild-2",
      user: { id: "mod-1" },
      ...modRoleContext(true),
      deferred: false,
      replied: false,
      deferUpdate: async () => {
        wrongGuild.deferred = true;
      },
      followUp: async (payload) => wrongGuildFollowUps.push(payload),
    };
    await command.button(wrongGuild);
    expect(isValidDropV2Payload(wrongGuildFollowUps[0])).toBe(true);
    expect(isEphemeralPayload(wrongGuildFollowUps[0])).toBe(true);
    expect(dropPostText(wrongGuildFollowUps[0])).toContain("That drop is not in this server.");

    store.close();
  });

  test("pickup buttons reject a drop from another guild", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));
    const interaction = {
      customId: pickupButtonCustomId("drop-1", "user-1", "picked_up"),
      guildId: "guild-2",
      user: { id: "mod-1" },
      ...modRoleContext(true),
      deferred: false,
      replied: false,
      defers: [],
      editReplies: [],
      followUps: [],
      deferUpdate: async () => {
        interaction.defers.push("deferUpdate");
        interaction.deferred = true;
      },
      editReply: async (payload) => {
        interaction.editReplies.push(payload);
      },
      followUp: async (payload) => {
        interaction.followUps.push(payload);
      },
    };

    await command.button(interaction);

    expect(interaction.defers).toEqual(["deferUpdate"]);
    expect(isValidDropV2Payload(interaction.followUps[0])).toBe(true);
    expect(isEphemeralPayload(interaction.followUps[0])).toBe(true);
    expect(dropPostText(interaction.followUps[0])).toContain("That drop is not in this server.");
    expect(store.getSignup("drop-1", "user-1").pickupStatus).toBe("pending");
    store.close();
  });

  test("pickup command and buttons ack before setPickupStatus", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));
    const originalSet = store.setPickupStatus.bind(store);

    const slashOrder = [];
    const slash = commandInteraction({
      subcommand: "pickup",
      values: { user: { id: "user-1" }, status: "picked_up" },
    });
    const originalSlashDefer = slash.deferReply;
    slash.deferReply = async (payload) => {
      slashOrder.push("defer");
      return originalSlashDefer(payload);
    };
    store.setPickupStatus = (...args) => {
      slashOrder.push(slash.deferred ? "set-after-ack" : "set-before-ack");
      return originalSet(...args);
    };
    await command.execute(slash);
    expect(slashOrder).toEqual(["defer", "set-after-ack"]);
    expect(slash.defers[0]).toEqual({ flags: MessageFlags.Ephemeral });

    const buttonOrder = [];
    store.setPickupStatus = (...args) => {
      buttonOrder.push(button.deferred ? "set-after-ack" : "set-before-ack");
      return originalSet(...args);
    };
    const button = {
      customId: pickupButtonCustomId("drop-1", "user-2", "no_show"),
      guildId: "guild-1",
      user: { id: "mod-1" },
      ...modRoleContext(true),
      deferred: false,
      replied: false,
      defers: [],
      editReplies: [],
      deferUpdate: async () => {
        buttonOrder.push("deferUpdate");
        button.defers.push("deferUpdate");
        button.deferred = true;
      },
      editReply: async (payload) => {
        button.editReplies.push(payload);
      },
    };
    await command.button(button);
    expect(buttonOrder).toEqual(["deferUpdate", "set-after-ack"]);
    expect(button.defers).toEqual(["deferUpdate"]);
    expect(store.getSignup("drop-1", "user-2").pickupStatus).toBe("no_show");
    store.close();
  });

  test("pickup buttons are denied without the configured modRole", async () => {
    const store = memoryDrops();
    seedLimitedDrop(store);
    const command = new Drop(dropClient(store));
    const replies = [];
    await command.button({
      customId: pickupButtonCustomId("drop-1", "user-1", "no_show"),
      guildId: "guild-1",
      user: { id: "user-9" },
      ...modRoleContext(false),
      memberPermissions: managePerms(true),
      reply: async (payload) => replies.push(payload),
    });

    expect(isValidDropV2Payload(replies[0])).toBe(true);
    expect(isEphemeralPayload(replies[0])).toBe(true);
    expect(dropPostText(replies[0])).toContain(DROP_MANAGE_DENIED);
    expect(store.getSignup("drop-1", "user-1").pickupStatus).toBe("pending");
    store.close();
  });

  test("export attaches a CSV of everyone including removed rows", async () => {
    const store = memoryDrops();
    const drop = seedLimitedDrop(store);
    store.removeSignup(drop.id, "user-1", {
      removedBy: "mod-1",
      removedAt: "2026-10-24T13:00:00.000Z",
    });
    const command = new Drop(dropClient(store));
    const interaction = commandInteraction({ subcommand: "export" });

    await command.execute(interaction);

    const payload = privatePayload(interaction);
    expect(isValidDropV2Payload(payload)).toBe(true);
    expect(isEphemeralPayload(payload)).toBe(true);
    expect(dropPostContainer(payload).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(payload)).toContain("## EH Taylor Small Batch");
    expect(dropPostText(payload)).toContain("2 allocated · 0 waitlisted · 1 removed");
    const fileComponents = [];
    walkV2Components(payload.components, (comp) => {
      if (comp.type === ComponentType.File) fileComponents.push(comp);
    });
    expect(fileComponents).toHaveLength(1);
    expect(fileComponents[0].file?.url).toBe("attachment://eh-taylor-small-batch.csv");
    expect(payload.files).toHaveLength(1);
    expect(payload.files[0].name).toBe("eh-taylor-small-batch.csv");
    const csv = Buffer.from(payload.files[0].attachment).toString("utf8");
    expect(csv).toContain(
      "section,position,user_id,status,requested_qty,held_qty,pickup_status,joined_at,removed_by,removed_at"
    );
    expect(csv).toContain("allocated,1,user-2,allocated,1,1,pending,");
    expect(csv).toContain("allocated,2,user-3,allocated,1,1,pending,");
    expect(csv).toContain(
      "removed,1,user-1,removed,1,0,pending,2026-10-24T12:00:00.000Z,mod-1,2026-10-24T13:00:00.000Z"
    );
    expect(csv).not.toContain("waitlist,");
    store.close();
  });

  test("V2 moderator result helpers respect limits and warning accent colors", () => {
    const removeWarn = buildRemoveResultPayload(
      {
        alreadyRemoved: false,
        drop: { bottleName: "Weller 12", status: "open" },
        signup: { userId: "user-1" },
        promoted: { userId: "user-2" },
      },
      { postUpdated: false }
    );
    expect(isValidDropV2Payload(removeWarn)).toBe(true);
    expect(dropPostContainer(removeWarn).accent_color).toBe(WARNING_ACCENT_COLOR);
    expect(dropPostText(removeWarn)).toContain("The drop post could not be updated.");

    const pickupOk = buildPickupResultPayload(
      { bottleName: "Weller 12", status: "closed" },
      { userId: "user-1", pickupStatus: "pending" }
    );
    expect(isValidDropV2Payload(pickupOk)).toBe(true);
    expect(dropPostContainer(pickupOk).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(pickupOk)).toContain("Marked <@user-1> as pending.");
    expect(dropPostFooter(pickupOk)).toBe("Locked");

    const exportPayload = buildExportResultPayload(
      { bottleName: "Weller 12", status: "open" },
      [{ userId: "user-1", status: "allocated", requestedQty: 2, heldQty: 2, pickupStatus: "pending" }]
    );
    expect(isValidDropV2Payload(exportPayload)).toBe(true);
    expect(exportPayload.files).toHaveLength(1);
    expect(exportPayload.files[0].name).toBe("weller-12.csv");
  });

  test("In presses still work without Manage Messages", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ bottleLimit: 2, messageId: "msg-drop" }));
    const command = new Drop(dropClient(store));
    const editReplies = [];
    const interaction = {
      customId: `drop:in:${drop.id}`,
      user: { id: "user-9" },
      memberPermissions: managePerms(false),
      deferred: false,
      replied: false,
      deferReply: async () => {
        interaction.deferred = true;
      },
      editReply: async (payload) => editReplies.push(payload),
      message: { edit: async () => {} },
    };
    await command.button(interaction);

    expect(isValidDropV2Payload(editReplies[0])).toBe(true);
    expect(dropPostText(editReplies[0])).toContain("You're in (#1)");
    expect(store.getSignup(drop.id, "user-9").status).toBe("allocated");
    store.close();
  });

  test("autocompletes guild drops by bottle name for mods and returns empty for non-mods", async () => {
    const store = memoryDrops();
    store.createDrop(sampleDrop({ id: "drop-a", bottleName: "Weller Antique" }));
    store.createDrop(sampleDrop({ id: "drop-b", bottleName: "Eagle Rare" }));
    const command = new Drop(dropClient(store));
    const responses = [];
    await command.autocomplete({
      guildId: "guild-1",
      ...modRoleContext(true),
      options: optionBag({ focused: { name: "drop", value: "well" } }),
      respond: async (choices) => responses.push(choices),
    });
    await command.autocomplete({
      guildId: "guild-1",
      ...modRoleContext(false),
      options: optionBag({ focused: { name: "drop", value: "well" } }),
      respond: async (choices) => responses.push(choices),
    });

    expect(responses[0]).toEqual([{ name: "Weller Antique (open)", value: "drop-a" }]);
    expect(responses[1]).toEqual([]);
    expect(dropAutocompleteChoices(store.listDrops({ guildId: "guild-1" }), "rare")).toEqual([
      { name: "Eagle Rare (open)", value: "drop-b" },
    ]);
    store.close();
  });
});

describe("removeSignup races", () => {
  test("simultaneous allocated removals promote distinct waitlist people", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-remove-race-"));
    const parent = new DropStore({ dataDir });
    const drop = parent.createDrop(sampleDrop({ bottleLimit: 2 }));
    parent.createSignup({
      dropId: drop.id,
      userId: "in-1",
      status: "allocated",
      joinedAt: "2026-10-24T12:00:00.000Z",
    });
    parent.createSignup({
      dropId: drop.id,
      userId: "in-2",
      status: "allocated",
      joinedAt: "2026-10-24T12:00:01.000Z",
    });
    parent.createSignup({
      dropId: drop.id,
      userId: "wait-1",
      status: "waitlist",
      joinedAt: "2026-10-24T12:00:02.000Z",
    });
    parent.createSignup({
      dropId: drop.id,
      userId: "wait-2",
      status: "waitlist",
      joinedAt: "2026-10-24T12:00:03.000Z",
    });

    const sab = new SharedArrayBuffer(4);
    const gate = new Int32Array(sab);
    const workerUrl = new URL("./helpers/removeSignupWorker.js", import.meta.url);
    const targets = ["in-1", "in-2"];
    const workers = targets.map(() => new Worker(workerUrl));
    const finished = waitForWorkers(workers, gate, targets.length);
    for (const [index, worker] of workers.entries()) {
      worker.postMessage({
        sab,
        dataDir,
        dropId: drop.id,
        userId: targets[index],
        removedBy: "mod-1",
      });
    }

    try {
      const results = await finished;
      expect(results.every((row) => row.ok)).toBe(true);
      expect(results.filter((row) => row.alreadyRemoved)).toHaveLength(0);
      expect(new Set(results.map((row) => row.promotedUserId)).size).toBe(2);
      expect(new Set(results.map((row) => row.promotedUserId))).toEqual(new Set(["wait-1", "wait-2"]));

      const signups = parent.listSignups(drop.id);
      expect(signups.filter((row) => row.status === "allocated").map((row) => row.userId).sort()).toEqual([
        "wait-1",
        "wait-2",
      ]);
      expect(signups.filter((row) => row.status === "removed")).toHaveLength(2);
      expect(signups.filter((row) => row.status === "waitlist")).toHaveLength(0);
    } finally {
      for (const worker of workers) {
        worker.terminate();
      }
      parent.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 20_000);
});

describe("reply copy", () => {
  test("formats remove and pickup confirmations", () => {
    expect(
      formatRemoveReply({
        alreadyRemoved: false,
        signup: { userId: "user-1" },
        promoted: { userId: "user-2" },
      })
    ).toBe("Removed <@user-1> from the list. <@user-2> moved up from the waitlist.");
    expect(
      formatRemoveReply({
        alreadyRemoved: true,
        signup: { userId: "user-1" },
      })
    ).toBe("<@user-1> is already off the list.");
    expect(formatPickupReply({ userId: "user-1", pickupStatus: "picked_up" })).toBe(
      "Marked <@user-1> as picked up."
    );
    expect(formatPickupReply({ userId: "user-1", pickupStatus: "no_show" })).toBe(
      "Marked <@user-1> as a no-show."
    );
    expect(hasDropManagePermission(modRoleContext(true))).toBe(true);
    expect(hasDropManagePermission(modRoleContext(false))).toBe(false);
    expect(hasDropManagePermission({ memberPermissions: managePerms(true) })).toBe(false);
    expect(hasDropManagePermission({})).toBe(false);
  });
});
