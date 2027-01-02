import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ComponentType, MessageFlags } from "discord.js";
import Drop from "../src/commands/slash/drop.js";
import DropStore, {
  DropNotOpenError,
  DropValidationError,
  LegacyDropError,
} from "../src/db/drops.js";
import { ERROR_ACCENT_COLOR, WARNING_ACCENT_COLOR } from "../src/util/discordV2.js";
import { DropCloser } from "../src/util/dropCloser.js";
import {
  MAX_MODAL_FIELD_ID,
  buildChangeMaxModal,
  buildMaxChangeResultPayload,
  buildModListPayload,
  formatLastMaxChange,
  formatMaxChangeReply,
  maxButtonCustomId,
  maxModalCustomId,
} from "../src/util/dropMod.js";
import {
  DROP_EMBED_COLOR,
  DROP_LOCKED_COLOR,
  buildDropContainer,
  buildDropEmbed,
  buildStoredDropMessage,
  formatMaxRaiseAnnouncement,
  inButtonCustomId,
  outButtonCustomId,
  pickSelectCustomId,
  qtyButtonCustomId,
} from "../src/util/dropPost.js";
import {
  dropPostButtons,
  dropPostContainer,
  dropPostFooter,
  dropPostText,
  dropPostSelectMenus,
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
    messageId: "msg-drop",
    bottleName: "Weller Antique 107",
    bottleLimit: 6,
    maxPerPerson: 1,
    createdBy: "mod-1",
    ...overrides,
  };
}

function modRoleContext(allowed = true, roleName = "Moderator") {
  return {
    guild: {
      id: "guild-1",
      roles: {
        cache: new Map([
          ["role-mod", { id: "role-mod", name: roleName }],
          ["role-drop", { id: "role-drop", name: "Bourbon Club" }],
        ]),
      },
    },
    member: {
      roles: {
        cache: allowed ? new Map([["role-mod", { id: "role-mod", name: roleName }]]) : new Map(),
      },
    },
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
    getRole: (name) => (name in values ? values[name] : null),
  };
}

function makeInteraction({
  subcommand = null,
  values = {},
  customId = null,
  fields = {},
  userId = "mod-1",
  isMod = true,
  channelSendImpl = null,
  extras = {},
} = {}) {
  const replies = [];
  const editReplies = [];
  const followUps = [];
  const modals = [];
  const channelEdits = [];
  const channelSends = [];

  const interaction = {
    guildId: "guild-1",
    channelId: "channel-1",
    user: { id: userId },
    customId,
    ...modRoleContext(isMod),
    options: optionBag({ subcommand, ...values }),
    fields: {
      getTextInputValue: (id) => fields[id] ?? "",
    },
    replies,
    editReplies,
    followUps,
    modals,
    channelEdits,
    channelSends,
    deferred: false,
    replied: false,
    deferReply: async () => {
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
    showModal: async (modal) => {
      modals.push(modal);
      interaction.replied = true;
    },
    channel: {
      id: "channel-1",
      send: async (payload) => {
        if (channelSendImpl) return channelSendImpl(payload);
        channelSends.push(payload);
        return { id: `msg-sent-${channelSends.length}` };
      },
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

function runQuantityWorkers(tasks) {
  const sab = new SharedArrayBuffer(4);
  const gate = new Int32Array(sab);
  const workerUrl = new URL("./helpers/quantityWorker.js", import.meta.url);

  let readyCount = 0;
  let resolveReady;
  const allReady = new Promise((resolve) => {
    resolveReady = resolve;
  });

  const workers = [];
  const results = tasks.map(
    (task) =>
      new Promise((resolve, reject) => {
        const worker = new Worker(workerUrl.href, { type: "module" });
        workers.push(worker);
        worker.onmessage = (event) => {
          if (event.data?.type === "ready") {
            readyCount += 1;
            if (readyCount === tasks.length) resolveReady();
            return;
          }
          if (event.data?.type === "done") {
            worker.terminate();
            resolve(event.data);
          }
        };
        worker.onerror = (error) => {
          worker.terminate();
          reject(error);
        };
        worker.postMessage({ sab, ...task });
      })
  );

  return allReady.then(() => {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0, tasks.length);
    return Promise.all(results);
  });
}

describe("DropStore.setMaxPerPerson & audit events", () => {
  test("raises and lowers max_per_person, records max_change events, and never reduces held bottles", () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ bottleLimit: 10, maxPerPerson: 3 }));
    store.joinSignup(drop.id, "u-1", { quantity: 3, joinedAt: "2026-10-24T12:00:00.000Z" });
    store.joinSignup(drop.id, "u-2", { quantity: 2, joinedAt: "2026-10-24T12:00:01.000Z" });

    // Lower 3 -> 1: held bottles stay untouched, heldAboveNewMax lists both
    const lowered = store.setMaxPerPerson(drop.id, 1, {
      actorId: "mod-1",
      announced: false,
      at: "2026-10-24T12:30:00.000Z",
    });
    expect(lowered.changed).toBe(true);
    expect(lowered.direction).toBe("lower");
    expect(lowered.previousMax).toBe(3);
    expect(lowered.newMax).toBe(1);
    expect(lowered.heldAboveNewMax.map((r) => [r.userId, r.heldQty])).toEqual([
      ["u-1", 3],
      ["u-2", 2],
    ]);
    expect(store.getSignup(drop.id, "u-1").heldQty).toBe(3);
    expect(store.getSignup(drop.id, "u-2").heldQty).toBe(2);

    // Same value is a no-op and writes no event
    const same = store.setMaxPerPerson(drop.id, 1, { actorId: "mod-1" });
    expect(same.changed).toBe(false);
    expect(same.direction).toBe("none");
    expect(same.eventId).toBeNull();

    // Raise 1 -> 4
    const raised = store.setMaxPerPerson(drop.id, 4, {
      actorId: "mod-2",
      announced: true,
      at: "2026-10-24T13:00:00.000Z",
    });
    expect(raised.changed).toBe(true);
    expect(raised.direction).toBe("raise");
    expect(store.getDrop(drop.id).maxPerPerson).toBe(4);

    // Order is preserved and held bottles did not auto-fill
    expect(store.listSignups(drop.id).map((s) => [s.userId, s.heldQty])).toEqual([
      ["u-1", 3],
      ["u-2", 2],
    ]);

    const latest = store.getLatestMaxChange(drop.id);
    expect(latest).toMatchObject({
      kind: "max_change",
      actorId: "mod-2",
      actorKind: "mod",
      before: { maxPerPerson: 1 },
      after: { maxPerPerson: 4, direction: "raise", announced: true },
    });

    // Lock records a lock event
    store.setDropStatus(drop.id, "closed", { actorId: "mod-1", actorKind: "mod" });
    const events = store.listDropEvents(drop.id);
    expect(events.filter((e) => e.kind === "max_change")).toHaveLength(2);
    const lockEvent = events.find((e) => e.kind === "lock");
    expect(lockEvent).toMatchObject({
      kind: "lock",
      actorId: "mod-1",
      actorKind: "mod",
      before: { status: "open" },
      after: { status: "closed", allocatedBottles: 5, allocatedUsers: 2 },
    });

    store.close();
  });

  test("refuses out-of-range values, legacy drops, and locked/canceled drops", () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ maxPerPerson: 2 }));
    const legacy = store.createDrop(sampleDrop({ id: "legacy-1", maxPerPerson: null }));

    expect(() => store.setMaxPerPerson(drop.id, 0)).toThrow(DropValidationError);
    expect(() => store.setMaxPerPerson(drop.id, 26)).toThrow(DropValidationError);
    expect(() => store.setMaxPerPerson(legacy.id, 2)).toThrow(LegacyDropError);

    store.setDropStatus(drop.id, "closed");
    expect(() => store.setMaxPerPerson(drop.id, 3)).toThrow(DropNotOpenError);

    const canceled = store.createDrop(sampleDrop({ id: "canceled-1", maxPerPerson: 2 }));
    store.setDropStatus(canceled.id, "canceled");
    expect(() => store.setMaxPerPerson(canceled.id, 3)).toThrow(DropNotOpenError);

    store.close();
  });

  test("redistribution after lowering max caps new fills at current max while preserving over-max holdings (F1)", () => {
    const store = memoryDrops();
    // Exact QA F1 repro: limit 4, max 3; A takes 3, B gets 1 of 3, C waitlisted for 3
    const drop = store.createDrop(sampleDrop({ id: "f1-repro", bottleLimit: 4, maxPerPerson: 3 }));
    store.joinSignup(drop.id, "user-a", { quantity: 3, joinedAt: "2026-10-24T12:00:00.000Z" });
    store.joinSignup(drop.id, "user-b", { quantity: 3, joinedAt: "2026-10-24T12:00:01.000Z" });
    store.joinSignup(drop.id, "user-c", { quantity: 3, joinedAt: "2026-10-24T12:00:02.000Z" });

    expect(store.getSignup(drop.id, "user-a").heldQty).toBe(3);
    expect(store.getSignup(drop.id, "user-b").heldQty).toBe(1);
    expect(store.getSignup(drop.id, "user-c").heldQty).toBe(0);

    // Lower max to 1: A keeps 3, B keeps 1, C stays waitlisted
    const lowered = store.setMaxPerPerson(drop.id, 1, { actorId: "mod-1" });
    expect(lowered.heldAboveNewMax.map((r) => [r.userId, r.heldQty])).toEqual([["user-a", 3]]);

    // A lowers quantity to 1 -> frees 2 bottles: C gets 1 (capped at current max 1), B stays at 1 (NOT topped to 2)
    store.setSignupQuantity(drop.id, "user-a", 1);
    expect(store.getSignup(drop.id, "user-a").heldQty).toBe(1);
    expect(store.getSignup(drop.id, "user-b").heldQty).toBe(1);
    expect(store.getSignup(drop.id, "user-c").heldQty).toBe(1);
    expect(store.allocatedBottleCount(drop.id)).toBe(3);

    // Existing over-max holder keeps their bottles when someone else drops out,
    // while waitlisted member is still capped at current max
    const drop2 = store.createDrop(sampleDrop({ id: "f1-dropout", bottleLimit: 5, maxPerPerson: 3 }));
    store.joinSignup(drop2.id, "u-a", { quantity: 3, joinedAt: "2026-10-24T12:00:00.000Z" });
    store.joinSignup(drop2.id, "u-b", { quantity: 3, joinedAt: "2026-10-24T12:00:01.000Z" });
    store.joinSignup(drop2.id, "u-c", { quantity: 3, joinedAt: "2026-10-24T12:00:02.000Z" });
    expect(store.getSignup(drop2.id, "u-a").heldQty).toBe(3);
    expect(store.getSignup(drop2.id, "u-b").heldQty).toBe(2);
    expect(store.getSignup(drop2.id, "u-c").heldQty).toBe(0);

    store.setMaxPerPerson(drop2.id, 1, { actorId: "mod-1" });
    store.dropOutSignup(drop2.id, "u-b");
    expect(store.getSignup(drop2.id, "u-a").heldQty).toBe(3);
    expect(store.getSignup(drop2.id, "u-c").heldQty).toBe(1);
    expect(store.allocatedBottleCount(drop2.id)).toBe(4);

    // Expanding bottleLimit via editDrop (including to unlimited) also respects current max
    store.editDrop(drop2.id, { bottleLimit: 10 }, { actorId: "mod-1" });
    expect(store.getSignup(drop2.id, "u-a").heldQty).toBe(3);
    expect(store.getSignup(drop2.id, "u-c").heldQty).toBe(1);
    store.editDrop(drop2.id, { bottleLimit: null }, { actorId: "mod-1" });
    expect(store.getSignup(drop2.id, "u-a").heldQty).toBe(3);
    expect(store.getSignup(drop2.id, "u-c").heldQty).toBe(1);

    store.close();
  });

  test("lower -> drop out -> raise cycle clamps unfilled requests, avoids silent auto-fill on join, and allows re-requesting up to new max", () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ id: "cycle-repro", bottleLimit: 4, maxPerPerson: 3 }));
    store.joinSignup(drop.id, "user-a", { quantity: 3, joinedAt: "2026-10-24T12:00:00.000Z" });
    store.joinSignup(drop.id, "user-b", { quantity: 3, joinedAt: "2026-10-24T12:00:01.000Z" });

    // Lower max 3 -> 1: A keeps req=3/held=3, B clamps req 3 -> 1 while keeping held=1
    store.setMaxPerPerson(drop.id, 1, { actorId: "mod-1" });
    expect(store.getSignup(drop.id, "user-a")).toMatchObject({ requestedQty: 3, heldQty: 3 });
    expect(store.getSignup(drop.id, "user-b")).toMatchObject({ requestedQty: 1, heldQty: 1 });

    // A drops out -> 3 bottles free; B stays at 1
    store.dropOutSignup(drop.id, "user-a");
    expect(store.getSignup(drop.id, "user-b")).toMatchObject({ requestedQty: 1, heldQty: 1 });

    // Mod raises max 1 -> 3: nobody auto-fills, and C joining for 1 does NOT silently bump B
    store.setMaxPerPerson(drop.id, 3, { actorId: "mod-1" });
    store.joinSignup(drop.id, "user-c", { quantity: 1, joinedAt: "2026-10-24T12:00:02.000Z" });
    expect(store.getSignup(drop.id, "user-b")).toMatchObject({ requestedQty: 1, heldQty: 1 });
    expect(store.getSignup(drop.id, "user-c")).toMatchObject({ requestedQty: 1, heldQty: 1 });

    // B explicitly raises quantity to 3 via Change quantity and gets all 3 bottles
    const raisedB = store.setSignupQuantity(drop.id, "user-b", 3);
    expect(raisedB.changed).toBe(true);
    expect(raisedB.signup).toMatchObject({ requestedQty: 3, heldQty: 3 });
    expect(store.allocatedBottleCount(drop.id)).toBe(4);

    // Defense-in-depth: pre-existing row with unfilled requestedQty and free bottles
    // still fills on setSignupQuantity with same quantity, and joinSignup audits other redistributions
    const dropSeeded = store.createDrop(
      sampleDrop({ id: "seeded-unfilled", bottleLimit: 4, maxPerPerson: 3 })
    );
    store.createSignup({
      dropId: dropSeeded.id,
      userId: "u-seed",
      status: "allocated",
      requestedQty: 3,
      heldQty: 1,
      joinedAt: "2026-10-24T12:00:00.000Z",
    });
    const filledSame = store.setSignupQuantity(dropSeeded.id, "u-seed", 3);
    expect(filledSame.changed).toBe(true);
    expect(filledSame.signup.heldQty).toBe(3);

    const dropSeeded2 = store.createDrop(
      sampleDrop({ id: "seeded-join-audit", bottleLimit: 4, maxPerPerson: 3 })
    );
    store.createSignup({
      dropId: dropSeeded2.id,
      userId: "u-seed",
      status: "allocated",
      requestedQty: 3,
      heldQty: 1,
      joinedAt: "2026-10-24T12:00:00.000Z",
    });
    store.joinSignup(dropSeeded2.id, "u-new", { quantity: 1, joinedAt: "2026-10-24T12:00:01.000Z" });
    const events = store.listDropEvents(dropSeeded2.id);
    expect(events.some((ev) => ev.kind === "redistribute")).toBe(true);

    store.close();
  });
});

describe("/drop max command", () => {
  test("raising max updates the post and posts a public reply with no ping by default", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ bottleLimit: 6, maxPerPerson: 1 }));
    store.joinSignup(drop.id, "u-1", { quantity: 1 });

    const command = new Drop({ logger: silentLogger(), drops: store });
    const interaction = makeInteraction({
      subcommand: "max",
      values: { value: 3 },
    });

    const result = await command.execute(interaction);
    expect(result.changed).toBe(true);
    expect(store.getDrop(drop.id).maxPerPerson).toBe(3);

    // Drop post was updated to show max 3
    expect(interaction.channelEdits).toHaveLength(1);
    expect(isValidDropV2Payload(interaction.channelEdits[0].payload)).toBe(true);
    expect(dropPostText(interaction.channelEdits[0].payload)).toContain("max 3 per person");

    // Public V2 reply to drop post with no ping
    expect(interaction.channelSends).toHaveLength(1);
    const announcement = interaction.channelSends[0];
    expect(isValidDropV2Payload(announcement)).toBe(true);
    expect(dropPostContainer(announcement).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(announcement)).toContain("### Max per person raised to 3");
    expect(dropPostText(announcement)).toContain(
      "Max per person is now 3 for Weller Antique 107. Already in? Press **Change quantity** to ask for more, until the drop is locked."
    );
    expect(announcement.allowedMentions).toEqual({ parse: [] });
    expect(announcement.reply).toEqual({ messageReference: "msg-drop", failIfNotExists: false });

    const reply = privatePayload(interaction);
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(dropPostContainer(reply).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(reply)).toContain("## Weller Antique 107");
    expect(dropPostText(reply)).toContain("raised from 1 to 3");
    expect(dropPostText(reply)).toContain("Announcement posted.");

    store.close();
  });

  test("announce:no skips the public reply and records announced:false", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ maxPerPerson: 1 }));
    const command = new Drop({ logger: silentLogger(), drops: store });
    const interaction = makeInteraction({
      subcommand: "max",
      values: { value: 2, announce: "no" },
    });

    await command.execute(interaction);
    expect(store.getDrop(drop.id).maxPerPerson).toBe(2);
    expect(interaction.channelSends).toHaveLength(0);
    const reply = privatePayload(interaction);
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(dropPostContainer(reply).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(reply)).toContain("Announcement skipped.");
    expect(store.getLatestMaxChange(drop.id).after.announced).toBe(false);

    store.close();
  });

  test("ping option adds a role ping to the raise announcement", async () => {
    const store = memoryDrops();
    store.createDrop(sampleDrop({ maxPerPerson: 1 }));
    const command = new Drop({ logger: silentLogger(), drops: store });
    const interaction = makeInteraction({
      subcommand: "max",
      values: { value: 2, ping: { id: "role-drop", name: "Bourbon Club" } },
    });

    await command.execute(interaction);
    expect(interaction.channelSends).toHaveLength(1);
    const announcement = interaction.channelSends[0];
    expect(isValidDropV2Payload(announcement, { allowedRoleIds: ["role-drop"] })).toBe(true);
    expect(dropPostText(announcement)).toContain("<@&role-drop> Max per person is now 2");
    expect(announcement.allowedMentions).toEqual({ roles: ["role-drop"] });
    expect(announcement.reply).toEqual({ messageReference: "msg-drop", failIfNotExists: false });

    store.close();
  });

  test("failed announcement keeps the max change, tells the mod privately, and updates audit event", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ maxPerPerson: 1 }));
    const logger = silentLogger();
    const command = new Drop({ logger, drops: store });
    const interaction = makeInteraction({
      subcommand: "max",
      values: { value: 2 },
      channelSendImpl: async () => {
        throw new Error("Missing Permissions");
      },
    });

    await command.execute(interaction);
    expect(store.getDrop(drop.id).maxPerPerson).toBe(2);
    const reply = privatePayload(interaction);
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(dropPostContainer(reply).accent_color).toBe(WARNING_ACCENT_COLOR);
    expect(dropPostContainer(reply).accent_color).not.toBe(DROP_EMBED_COLOR);
    expect(dropPostContainer(reply).accent_color).not.toBe(ERROR_ACCENT_COLOR);
    expect(dropPostText(reply)).toContain("announcement post failed");
    expect(store.getLatestMaxChange(drop.id).after.announced).toBe(false);
    expect(logger.errors).toHaveLength(1);

    store.close();
  });

  test("lowering max posts no announcement, keeps held bottles, and lists members holding more", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ bottleLimit: 6, maxPerPerson: 3 }));
    store.joinSignup(drop.id, "u-1", { quantity: 3 });
    store.joinSignup(drop.id, "u-2", { quantity: 1 });

    const command = new Drop({ logger: silentLogger(), drops: store });
    const interaction = makeInteraction({
      subcommand: "max",
      values: { value: 1 },
    });

    await command.execute(interaction);
    expect(store.getDrop(drop.id).maxPerPerson).toBe(1);
    expect(interaction.channelSends).toHaveLength(0);
    expect(store.getSignup(drop.id, "u-1").heldQty).toBe(3);
    const reply = privatePayload(interaction);
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(dropPostContainer(reply).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(reply)).toContain("**Still holding more than 1** (1)");
    expect(dropPostText(reply)).toContain("• <@u-1> (×3)");
    expect(dropPostText(reply)).toContain("Nobody lost held bottles.");
    expect(dropPostText(reply)).not.toContain("<@u-2>");
    const separators = dropPostContainer(reply).components.filter(
      (comp) => comp.type === ComponentType.Separator
    );
    expect(separators).toHaveLength(2);

    // u-1's Change quantity picker now offers only 1 (+ 0 — Drop out)
    const qtyClick = makeInteraction({
      customId: qtyButtonCustomId(drop.id),
      userId: "u-1",
      isMod: false,
    });
    await command.button(qtyClick);
    expect(isValidDropV2Payload(privatePayload(qtyClick))).toBe(true);
    const select = dropPostSelectMenus(privatePayload(qtyClick))[0];
    expect(select.options.map((o) => o.value)).toEqual(["1", "0"]);

    store.close();
  });

  test("same value is a no-op, legacy and locked drops are refused, and non-mods are denied", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ maxPerPerson: 2 }));
    const command = new Drop({ logger: silentLogger(), drops: store });

    const nonMod = makeInteraction({
      subcommand: "max",
      values: { value: 3 },
      userId: "u-1",
      isMod: false,
    });
    await command.execute(nonMod);
    expect(isValidDropV2Payload(privatePayload(nonMod))).toBe(true);
    expect(dropPostText(privatePayload(nonMod))).toMatch(/role can use \/drop/);

    const same = makeInteraction({ subcommand: "max", values: { value: 2 } });
    await command.execute(same);
    expect(isValidDropV2Payload(privatePayload(same))).toBe(true);
    expect(dropPostText(privatePayload(same))).toContain("Max is already 2.");

    store.setDropStatus(drop.id, "closed");
    const locked = makeInteraction({ subcommand: "max", values: { value: 3 } });
    await command.execute(locked);
    expect(isValidDropV2Payload(privatePayload(locked))).toBe(true);
    expect(dropPostContainer(privatePayload(locked)).accent_color).toBe(ERROR_ACCENT_COLOR);
    expect(dropPostText(privatePayload(locked))).toContain("This drop is locked.");

    const legacy = store.createDrop(sampleDrop({ id: "legacy-2", maxPerPerson: null }));
    const legacyCall = makeInteraction({
      subcommand: "max",
      values: { drop: legacy.id, value: 2 },
    });
    await command.execute(legacyCall);
    expect(isValidDropV2Payload(privatePayload(legacyCall))).toBe(true);
    expect(dropPostContainer(privatePayload(legacyCall)).accent_color).toBe(ERROR_ACCENT_COLOR);
    expect(dropPostText(privatePayload(legacyCall))).toMatch(/legacy drop/i);

    store.close();
  });
});

describe("/drop list Change max button, modal, and audit display", () => {
  test("list shows last max change, pagination, and Change max button inside V2 container", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ bottleLimit: 10, maxPerPerson: 1 }));
    for (let i = 1; i <= 6; i += 1) {
      store.joinSignup(drop.id, `u-${i}`, { quantity: 1 });
    }
    store.setMaxPerPerson(drop.id, 2, {
      actorId: "mod-1",
      announced: true,
      at: "2026-10-24T23:42:00.000Z",
    });

    const command = new Drop({ logger: silentLogger(), drops: store });
    const listInteraction = makeInteraction({ subcommand: "list" });
    await command.execute(listInteraction);

    const payload = privatePayload(listInteraction);
    expect(isValidDropV2Payload(payload)).toBe(true);
    expect(isEphemeralPayload(payload)).toBe(true);
    expect(dropPostText(payload)).toContain("Max raised 1 → 2 by <@mod-1> at <t:");
    const buttons = dropPostButtons(payload);
    const changeMaxButton = buttons.find((b) => b.label === "Change max");
    expect(changeMaxButton).toBeDefined();
    expect(changeMaxButton.custom_id).toBe(maxButtonCustomId(drop.id));
    expect(buttons.find((b) => b.label === "Prev")?.disabled).toBe(true);
    expect(buttons.find((b) => b.label === "Next")?.disabled).toBe(false);

    // Clicking Change max opens a label-based modal pre-filled with current max
    const btnInteraction = makeInteraction({ customId: maxButtonCustomId(drop.id) });
    await command.button(btnInteraction);
    expect(btnInteraction.modals).toHaveLength(1);
    const modalJson = btnInteraction.modals[0].toJSON();
    expect(modalJson.custom_id).toBe(maxModalCustomId(drop.id));
    expect(modalJson.components).toHaveLength(1);
    expect(modalJson.components[0].type).toBe(ComponentType.Label);
    expect(modalJson.components[0].label).toBe("New max per person (1-25)");
    expect(modalJson.components[0].description).toMatch(/raising.*announces/i);
    expect(modalJson.components[0].description).toMatch(/lowering.*not take bottles away/i);
    expect(modalJson.components[0].component.type).toBe(ComponentType.TextInput);
    expect(modalJson.components[0].component.custom_id).toBe(MAX_MODAL_FIELD_ID);
    expect(modalJson.components[0].component.value).toBe("2");
    expect(modalJson.components[0].component.label).toBeUndefined();

    // Submitting modal raises max to 3 and announces
    const modalSubmit = makeInteraction({
      customId: maxModalCustomId(drop.id),
      fields: { [MAX_MODAL_FIELD_ID]: "3" },
    });
    await command.modal(modalSubmit);
    expect(store.getDrop(drop.id).maxPerPerson).toBe(3);
    expect(modalSubmit.channelSends).toHaveLength(1);
    expect(isValidDropV2Payload(privatePayload(modalSubmit))).toBe(true);
    expect(dropPostText(privatePayload(modalSubmit))).toContain("raised from 2 to 3");

    // Invalid modal input is refused without mentioning "or omitted"
    const badModal = makeInteraction({
      customId: maxModalCustomId(drop.id),
      fields: { [MAX_MODAL_FIELD_ID]: "99" },
    });
    await command.modal(badModal);
    expect(isValidDropV2Payload(privatePayload(badModal))).toBe(true);
    expect(dropPostText(privatePayload(badModal))).toContain(
      "max_per_person must be an integer between 1 and 25"
    );

    // Once locked, Change max button stops working with "This drop is locked."
    store.setDropStatus(drop.id, "closed");
    const lockedBtn = makeInteraction({ customId: maxButtonCustomId(drop.id) });
    await command.button(lockedBtn);
    expect(isValidDropV2Payload(privatePayload(lockedBtn))).toBe(true);
    expect(isEphemeralPayload(privatePayload(lockedBtn))).toBe(true);
    expect(dropPostText(privatePayload(lockedBtn))).toContain("This drop is locked.");

    store.close();
  });

  test("buildChangeMaxModal uses LabelBuilder and omits value when maxPerPerson is unset", () => {
    const modalJson = buildChangeMaxModal({ id: "drop-99", maxPerPerson: null }).toJSON();
    expect(modalJson.custom_id).toBe(maxModalCustomId("drop-99"));
    expect(modalJson.title).toBe("Change max per person");
    expect(modalJson.components).toHaveLength(1);
    const [label] = modalJson.components;
    expect(label.type).toBe(ComponentType.Label);
    expect(label.label).toBe("New max per person (1-25)");
    expect(label.description).toBe(
      "Raising the max announces it by default. Lowering it does not take bottles away."
    );
    expect(label.description.length).toBeLessThanOrEqual(100);
    expect(label.component.type).toBe(ComponentType.TextInput);
    expect(label.component.custom_id).toBe(MAX_MODAL_FIELD_ID);
    expect(label.component.required).toBe(true);
    expect(label.component.max_length).toBe(2);
    expect(label.component.value).toBeUndefined();
    expect(label.component.label).toBeUndefined();
  });

  test("applyMaxChange records announced:true when a stale snapshot turns into a raise", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ maxPerPerson: 4 }));
    const staleSnapshot = { ...drop };
    // Another mod lowers max to 1 before this mod's submit of 2 runs
    store.setMaxPerPerson(drop.id, 1, { actorId: "mod-other" });

    const command = new Drop({ logger: silentLogger(), drops: store });
    const interaction = makeInteraction({ subcommand: "max", values: { value: 2 } });
    await command.applyMaxChange(interaction, staleSnapshot, 2, { announce: true });

    expect(interaction.channelSends).toHaveLength(1);
    expect(store.getLatestMaxChange(drop.id).after).toEqual({
      maxPerPerson: 2,
      direction: "raise",
      announced: true,
    });
    store.close();
  });

  test("applyMaxChange skips raise announcement and marks announced:false if drop locks during post update", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ maxPerPerson: 1 }));
    const command = new Drop({ logger: silentLogger(), drops: store });
    const interaction = makeInteraction({ subcommand: "max", values: { value: 3 } });
    interaction.channel.messages.edit = async () => {
      // Simulate drop locking concurrently while the post edit was in flight
      store.setDropStatus(drop.id, "closed", { actorId: "mod-2", actorKind: "mod" });
    };

    await command.execute(interaction);

    expect(interaction.channelSends).toHaveLength(0);
    expect(store.getLatestMaxChange(drop.id).after).toEqual({
      maxPerPerson: 3,
      direction: "raise",
      announced: false,
    });
    store.close();
  });

  test("formatMaxChangeReply truncates large over-max holder lists under Discord's 2000-char limit", () => {
    const holders = Array.from({ length: 150 }, (_, i) => ({
      userId: `1000000000000000${String(i).padStart(3, "0")}`,
      heldQty: 3,
    }));
    const reply = formatMaxChangeReply({
      changed: true,
      direction: "lower",
      previousMax: 3,
      newMax: 1,
      drop: { bottleName: "Weller Antique 107" },
      heldAboveNewMax: holders,
    });
    expect(reply.length).toBeLessThanOrEqual(2000);
    expect(reply).toContain("more. Nobody lost held bottles.");
  });

  test("buildMaxChangeResultPayload stays within V2 limits for large over-max lists and warns on post update failure", () => {
    const holders = Array.from({ length: 250 }, (_, i) => ({
      userId: `1000000000000000${String(i).padStart(3, "0")}`,
      heldQty: 3,
    }));
    const payload = buildMaxChangeResultPayload(
      {
        changed: true,
        direction: "lower",
        previousMax: 3,
        newMax: 1,
        drop: { bottleName: "Weller Antique 107" },
        heldAboveNewMax: holders,
      },
      { postUpdated: false }
    );
    expect(isValidDropV2Payload(payload)).toBe(true);
    expect(dropPostContainer(payload).accent_color).toBe(WARNING_ACCENT_COLOR);
    const text = dropPostText(payload);
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text).toContain("The drop post could not be updated.");
    expect(text).toContain("**Still holding more than 1** (250)");
    expect(text).toContain("… and");
    expect(text).toContain("Nobody lost held bottles.");
    // Whole-line truncation never splits a Discord mention mid-tag
    expect(text).not.toMatch(/<@\d*$/);
  });

  test("formatLastMaxChange formats raises and lowers cleanly", () => {
    const line = formatLastMaxChange({
      kind: "max_change",
      actorId: "mod-9",
      at: "2026-10-24T23:42:00.000Z",
      before: { maxPerPerson: 3 },
      after: { maxPerPerson: 2 },
    });
    expect(line).toBe("Max lowered 3 → 2 by <@mod-9> at <t:1792885320:t>");
    expect(formatLastMaxChange(null)).toBeNull();
  });

  test("formatMaxRaiseAnnouncement renders a compact V2 container and sets allowedMentions safely", () => {
    const noPing = formatMaxRaiseAnnouncement({ bottleName: "Blanton's" }, 2);
    expect(isValidDropV2Payload(noPing)).toBe(true);
    expect(noPing.allowedMentions).toEqual({ parse: [] });
    expect(dropPostContainer(noPing).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(noPing)).toContain("### Max per person raised to 2");
    expect(dropPostText(noPing)).toContain("Max per person is now 2 for Blanton's.");

    const withPing = formatMaxRaiseAnnouncement({ bottleName: "Blanton's" }, 2, {
      pingRoleId: "12345",
    });
    expect(isValidDropV2Payload(withPing, { allowedRoleIds: ["12345"] })).toBe(true);
    expect(withPing.allowedMentions).toEqual({ roles: ["12345"] });
    expect(dropPostText(withPing)).toContain("<@&12345> Max per person is now 2 for Blanton's.");
  });
});

describe("Locking wording, leftovers, and auto-close audit", () => {
  test("locked post shows Locked, quantities, and bottles left over when under limit", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ bottleLimit: 5, maxPerPerson: 2 }));
    store.joinSignup(drop.id, "sam", { quantity: 2 });
    store.joinSignup(drop.id, "alex", { quantity: 1 });

    const command = new Drop({ logger: silentLogger(), drops: store });
    const closeCall = makeInteraction({ subcommand: "close" });
    await command.execute(closeCall);

    const closeReply = privatePayload(closeCall);
    expect(isValidDropV2Payload(closeReply)).toBe(true);
    expect(dropPostText(closeReply)).toContain("Drop locked. Final allocated list posted.");
    const closeEdit = closeCall.channelEdits[0].payload;
    expect(isValidDropV2Payload(closeEdit)).toBe(true);
    expect(dropPostContainer(closeEdit).accent_color).toBe(DROP_LOCKED_COLOR);
    expect(dropPostFooter(closeEdit)).toBe("Locked");
    const closeText = dropPostText(closeEdit);
    expect(closeText).toContain("**Locked** — Final allocation");
    expect(closeText).toContain("**Allocated**\n1. <@sam> ×2\n2. <@alex> ×1");
    expect(closeText).toContain("**Bottles left over:** 2 bottles");

    // In, Change quantity, Drop out, Change max, and picker all say "This drop is locked."
    for (const customId of [
      inButtonCustomId(drop.id),
      qtyButtonCustomId(drop.id),
      outButtonCustomId(drop.id),
    ]) {
      const click = makeInteraction({ customId, userId: "sam", isMod: false });
      await command.button(click);
      expect(isValidDropV2Payload(privatePayload(click))).toBe(true);
      expect(dropPostText(privatePayload(click))).toContain("This drop is locked.");
    }
    const pick = makeInteraction({
      customId: pickSelectCustomId(drop.id),
      userId: "sam",
      isMod: false,
      extras: { values: ["1"] },
    });
    await command.selectMenu(pick);
    expect(isValidDropV2Payload(privatePayload(pick))).toBe(true);
    expect(dropPostText(privatePayload(pick))).toContain("This drop is locked.");

    // Full drop omits "Bottles left over"
    const fullEmbed = buildDropEmbed(
      { ...drop, status: "closed", bottleLimit: 3 },
      { allocated: 2, waitlisted: 0, allocatedBottles: 3, bottleLimit: 3, maxPerPerson: 2 },
      { signups: store.listSignups(drop.id) }
    ).toJSON();
    expect(fullEmbed.fields.find((f) => f.name === "Bottles left over")).toBeUndefined();
    const fullContainer = buildDropContainer(
      { ...drop, status: "closed", bottleLimit: 3 },
      { allocated: 2, waitlisted: 0, allocatedBottles: 3, bottleLimit: 3, maxPerPerson: 2 },
      { signups: store.listSignups(drop.id) }
    );
    expect(dropPostText({ components: [fullContainer] })).not.toContain("Bottles left over");

    // buildModListPayload hides Change max once locked
    const modList = buildModListPayload(store.getDrop(drop.id), store.listSignups(drop.id));
    expect(isValidDropV2Payload(modList)).toBe(true);
    expect(dropPostFooter(modList)).toBe("Locked");
    expect(dropPostButtons(modList).some((c) => c.label === "Change max")).toBe(false);

    store.close();
  });

  test("DropCloser auto-close records a system lock event in drop_events", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(
      sampleDrop({ closeTime: "2026-10-24T18:00:00.000Z", bottleLimit: 4, maxPerPerson: 2 })
    );
    store.joinSignup(drop.id, "u-1", { quantity: 2 });

    const edits = [];
    const closer = new DropCloser({
      logger: silentLogger(),
      drops: store,
      channels: {
        cache: {
          get: () => ({
            messages: {
              edit: async (messageId, payload) => {
                edits.push({ messageId, payload });
              },
            },
          }),
        },
      },
    });

    await closer.closeDueDrop(drop.id);
    expect(store.getDrop(drop.id).status).toBe("closed");
    expect(isValidDropV2Payload(edits[0].payload)).toBe(true);
    expect(dropPostFooter(edits[0].payload)).toBe("Locked");
    const lockEvent = store.listDropEvents(drop.id).find((e) => e.kind === "lock");
    expect(lockEvent).toMatchObject({
      kind: "lock",
      actorId: null,
      actorKind: "system",
      before: { status: "open" },
      after: { status: "closed", allocatedBottles: 2, allocatedUsers: 1 },
    });
    closer.stop();
    store.close();
  });
});

describe("FUR-364 multi-connection concurrency tests", () => {
  test("max raise racing with 30 simultaneous quantity changes never exceeds bottleLimit or active max", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-max-raise-race-"));
    const parent = new DropStore({ dataDir });
    const drop = parent.createDrop(sampleDrop({ bottleLimit: 25, maxPerPerson: 1 }));

    try {
      for (let i = 0; i < 30; i += 1) {
        parent.joinSignup(drop.id, `u-${i}`, {
          quantity: 1,
          joinedAt: `2026-10-24T12:00:${String(i).padStart(2, "0")}.000Z`,
        });
      }

      const tasks = [
        { dataDir, dropId: drop.id, action: "setMax", maxPerPerson: 3, actorId: "mod-1" },
        ...Array.from({ length: 30 }, (_, i) => ({
          dataDir,
          dropId: drop.id,
          userId: `u-${i}`,
          action: "setQuantity",
          quantity: i % 2 === 0 ? 3 : 2,
        })),
      ];

      const results = await runQuantityWorkers(tasks);
      const maxResult = results.find((r) => r.action === "setMax");
      expect(maxResult.ok).toBe(true);
      expect(parent.getDrop(drop.id).maxPerPerson).toBe(3);

      // Every failed quantity change must be QuantityExceedsMaxError (raced before raise)
      for (const r of results.filter((x) => x.action === "setQuantity" && !x.ok)) {
        expect(r.name).toBe("QuantityExceedsMaxError");
      }

      const finalSignups = parent.listSignups(drop.id);
      const totalHeld = finalSignups.reduce((sum, s) => sum + s.heldQty, 0);
      expect(totalHeld).toBeLessThanOrEqual(25);

      // Verify in exact commit order that no quantity_change exceeded the max in force when it committed
      let activeMax = 1;
      for (const ev of parent.listDropEvents(drop.id)) {
        if (ev.kind === "max_change") {
          activeMax = ev.after.maxPerPerson;
        } else if (ev.kind === "quantity_change") {
          expect(ev.after.requestedQty).toBeLessThanOrEqual(activeMax);
          expect(ev.after.heldQty).toBeLessThanOrEqual(activeMax);
        }
      }
    } finally {
      parent.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30_000);

  test("max lower racing with raises never reduces held bottles and never lets a new request exceed new max", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-max-lower-race-"));
    const parent = new DropStore({ dataDir });
    const drop = parent.createDrop(sampleDrop({ bottleLimit: 30, maxPerPerson: 3 }));

    try {
      // Seed 12 users holding 2 bottles each (already > new max of 1)
      for (let i = 0; i < 12; i += 1) {
        parent.joinSignup(drop.id, `u-${i}`, {
          quantity: 2,
          joinedAt: `2026-10-24T12:00:${String(i).padStart(2, "0")}.000Z`,
        });
      }

      const tasks = [
        { dataDir, dropId: drop.id, action: "setMax", maxPerPerson: 1, actorId: "mod-1" },
        ...Array.from({ length: 12 }, (_, i) => ({
          dataDir,
          dropId: drop.id,
          userId: `u-${i}`,
          action: "setQuantity",
          quantity: 3,
        })),
      ];

      const results = await runQuantityWorkers(tasks);
      expect(results.find((r) => r.action === "setMax").ok).toBe(true);
      expect(parent.getDrop(drop.id).maxPerPerson).toBe(1);

      // Nobody lost their existing held bottles (>= 2)
      for (const s of parent.listSignups(drop.id)) {
        expect(s.heldQty).toBeGreaterThanOrEqual(2);
      }

      // After the lower commits, no quantity_change could commit with requestedQty > 1
      let activeMax = 3;
      for (const ev of parent.listDropEvents(drop.id)) {
        if (ev.kind === "max_change") {
          activeMax = ev.after.maxPerPerson;
        } else if (ev.kind === "quantity_change") {
          expect(ev.after.requestedQty).toBeLessThanOrEqual(activeMax);
        }
      }

      for (const r of results.filter((x) => x.action === "setQuantity" && !x.ok)) {
        expect(r.name).toBe("QuantityExceedsMaxError");
      }
    } finally {
      parent.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30_000);

  test("lock racing with quantity changes and a max change commits nothing after lock and posted list matches store", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-lock-race-"));
    const parent = new DropStore({ dataDir });
    const drop = parent.createDrop(sampleDrop({ bottleLimit: 20, maxPerPerson: 2 }));

    try {
      for (let i = 0; i < 10; i += 1) {
        parent.joinSignup(drop.id, `u-${i}`, {
          quantity: 1,
          joinedAt: `2026-10-24T12:00:${String(i).padStart(2, "0")}.000Z`,
        });
      }

      const tasks = [
        { dataDir, dropId: drop.id, action: "close", actorId: "mod-1" },
        { dataDir, dropId: drop.id, action: "setMax", maxPerPerson: 3, actorId: "mod-2" },
        ...Array.from({ length: 10 }, (_, i) => ({
          dataDir,
          dropId: drop.id,
          userId: `u-${i}`,
          action: "setQuantity",
          quantity: 2,
        })),
      ];

      const results = await runQuantityWorkers(tasks);
      expect(results.find((r) => r.action === "close").ok).toBe(true);
      expect(parent.getDrop(drop.id).status).toBe("closed");

      // Every failed worker must be DropNotOpenError
      for (const r of results.filter((x) => !x.ok)) {
        expect(r.name).toBe("DropNotOpenError");
      }

      // No max_change or quantity_change event appears after the lock event
      const events = parent.listDropEvents(drop.id);
      const lockIdx = events.findIndex((e) => e.kind === "lock");
      expect(lockIdx).toBeGreaterThanOrEqual(0);
      const afterLock = events.slice(lockIdx + 1);
      expect(afterLock).toEqual([]);

      // Final posted list matches the stored allocation exactly
      const posted = buildStoredDropMessage(parent, parent.getDrop(drop.id));
      expect(isValidDropV2Payload(posted)).toBe(true);
      expect(dropPostFooter(posted)).toBe("Locked");
      const expectedLines = parent
        .listSignups(drop.id, { status: "allocated" })
        .map((row, idx) => `${idx + 1}. <@${row.userId}> ×${row.heldQty}`)
        .join("\n");
      expect(dropPostText(posted)).toContain(`**Allocated**\n${expectedLines}`);
    } finally {
      parent.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30_000);
});
