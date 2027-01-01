import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { MessageFlags } from "discord.js";
import Drop from "../src/commands/slash/drop.js";
import DropStore, {
  DropNotOpenError,
  DropValidationError,
  QuantityExceedsMaxError,
  SCHEMA_VERSION,
} from "../src/db/drops.js";
import {
  buildModListPayload,
  buildSignupCsv,
  formatModListDescription,
} from "../src/util/dropMod.js";
import {
  buildDropComponents,
  buildStoredDropMessage,
  formatAllocatedList,
  formatJoinReply,
  formatSignupCounts,
  inButtonCustomId,
  outButtonCustomId,
  outCancelCustomId,
  outConfirmCustomId,
  pickSelectCustomId,
  qtyButtonCustomId,
} from "../src/util/dropPost.js";
import {
  dropPostButtons,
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
    bottleName: "Blanton's Single Barrel",
    bottleLimit: 12,
    maxPerPerson: 3,
    createdBy: "mod-1",
    ...overrides,
  };
}

function dropClient(store = memoryDrops(), extras = {}) {
  return {
    logger: silentLogger(),
    drops: store,
    ...extras,
  };
}

function makeInteraction({ customId, userId, values, messageId = "msg-drop", extras = {} }) {
  const replies = [];
  const editReplies = [];
  const followUps = [];
  const defers = [];
  const edits = [];
  const channelEdits = [];
  const interaction = {
    customId,
    values,
    guildId: "guild-1",
    channelId: "channel-1",
    user: { id: userId },
    replies,
    editReplies,
    followUps,
    defers,
    edits,
    channelEdits,
    deferred: false,
    replied: false,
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
    message: {
      id: messageId,
      edit: async (payload) => {
        edits.push(payload);
        return payload;
      },
    },
    channel: {
      messages: {
        edit: async (id, payload) => {
          channelEdits.push({ messageId: id, payload });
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
  return new Promise((resolve, reject) => {
    const sab = new SharedArrayBuffer(4);
    const gate = new Int32Array(sab);
    const workerUrl = new URL("./helpers/quantityWorker.js", import.meta.url);
    const workers = tasks.map(() => new Worker(workerUrl));
    const results = [];
    let ready = 0;

    const timer = setTimeout(() => {
      for (const worker of workers) worker.terminate();
      reject(
        new Error(`quantity workers timed out (${results.length}/${tasks.length} done, ${ready} ready)`)
      );
    }, 20_000);

    const finish = (error, value) => {
      clearTimeout(timer);
      for (const worker of workers) worker.terminate();
      if (error) reject(error);
      else resolve(value);
    };

    for (const [index, worker] of workers.entries()) {
      worker.onmessage = (event) => {
        if (event.data?.type === "ready") {
          ready += 1;
          if (ready === tasks.length) {
            Atomics.store(gate, 0, 1);
            Atomics.notify(gate, 0);
          }
          return;
        }
        if (event.data?.type === "done") {
          results.push(event.data);
          if (results.length === tasks.length) {
            finish(null, results);
          }
        }
      };
      worker.onerror = (error) => finish(error);
      worker.postMessage({ sab, ...tasks[index] });
    }
  });
}

describe("schema v1 to v2 migration", () => {
  test("migrates v1 database idempotently, preserves all rows, and backfills quantities", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-migrate-v2-"));
    try {
      const dbPath = path.join(dataDir, "drops.sqlite");
      const raw = new Database(dbPath, { create: true });
      raw.exec(`
        CREATE TABLE drops (
          id TEXT PRIMARY KEY,
          guild_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          message_id TEXT,
          bottle_name TEXT NOT NULL,
          description TEXT,
          price TEXT,
          location TEXT,
          bottle_limit INTEGER,
          close_time TEXT,
          status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'canceled')),
          created_by TEXT NOT NULL
        );
        CREATE TABLE signups (
          drop_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          joined_at TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('allocated', 'waitlist', 'removed')),
          pickup_status TEXT NOT NULL CHECK (pickup_status IN ('pending', 'picked_up', 'no_show')),
          removed_by TEXT,
          removed_at TEXT,
          PRIMARY KEY (drop_id, user_id),
          FOREIGN KEY (drop_id) REFERENCES drops(id)
        );
        INSERT INTO drops (id, guild_id, channel_id, message_id, bottle_name, bottle_limit, status, created_by)
        VALUES ('legacy-1', 'guild-1', 'ch-1', 'msg-1', 'Legacy Bottle', 2, 'open', 'mod-1');
        INSERT INTO signups (drop_id, user_id, joined_at, status, pickup_status, removed_by, removed_at)
        VALUES
          ('legacy-1', 'u1', '2026-10-24T12:00:00.000Z', 'allocated', 'picked_up', NULL, NULL),
          ('legacy-1', 'u2', '2026-10-24T12:00:01.000Z', 'waitlist', 'pending', NULL, NULL),
          ('legacy-1', 'u3', '2026-10-24T12:00:02.000Z', 'removed', 'pending', 'mod-1', '2026-10-24T12:05:00.000Z');
        PRAGMA user_version = 1;
      `);
      raw.close();

      // First open migrates v1 -> v2
      const store1 = new DropStore({ dataDir });
      expect(store1.db.query("PRAGMA user_version").get().user_version).toBe(SCHEMA_VERSION);
      expect(store1.getDrop("legacy-1").maxPerPerson).toBeNull();
      expect(store1.getSignup("legacy-1", "u1")).toMatchObject({
        status: "allocated",
        requestedQty: 1,
        heldQty: 1,
        pickupStatus: "picked_up",
      });
      expect(store1.getSignup("legacy-1", "u2")).toMatchObject({
        status: "waitlist",
        requestedQty: 1,
        heldQty: 0,
      });
      expect(store1.getSignup("legacy-1", "u3")).toMatchObject({
        status: "removed",
        requestedQty: 1,
        heldQty: 0,
        removedBy: "mod-1",
      });
      expect(store1.listDropEvents("legacy-1")).toEqual([]);
      store1.close();

      // Second open is idempotent and preserves every row
      const store2 = new DropStore({ dataDir });
      expect(store2.db.query("PRAGMA user_version").get().user_version).toBe(SCHEMA_VERSION);
      expect(store2.listSignups("legacy-1")).toHaveLength(3);
      expect(store2.getSignup("legacy-1", "u1").heldQty).toBe(1);
      store2.close();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe("breadth-first allocation, redistribution, and audit trail", () => {
  test("supports partial fills and fills waiting requests breadth-first when bottles free up", () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ bottleLimit: 4, maxPerPerson: 3 }));

    const a = store.joinSignup(drop.id, "user-a", {
      quantity: 3,
      joinedAt: "2026-10-24T12:00:00.000Z",
    });
    const b = store.joinSignup(drop.id, "user-b", {
      quantity: 3,
      joinedAt: "2026-10-24T12:00:01.000Z",
    });
    const c = store.joinSignup(drop.id, "user-c", {
      quantity: 2,
      joinedAt: "2026-10-24T12:00:02.000Z",
    });

    expect(a.signup).toMatchObject({ requestedQty: 3, heldQty: 3, status: "allocated" });
    expect(b.signup).toMatchObject({ requestedQty: 3, heldQty: 1, status: "allocated" });
    expect(c.signup).toMatchObject({ requestedQty: 2, heldQty: 0, status: "waitlist" });

    // A lowers from 3 to 1 -> frees 2 bottles
    // Breadth-first: C has held=0 (gets 1st bottle), then B and C both have held=1 so B (earlier) gets 2nd bottle
    const lowered = store.setSignupQuantity(drop.id, "user-a", 1);
    expect(lowered.changed).toBe(true);
    expect(store.getSignup(drop.id, "user-a")).toMatchObject({ requestedQty: 1, heldQty: 1, status: "allocated" });
    expect(store.getSignup(drop.id, "user-b")).toMatchObject({ requestedQty: 3, heldQty: 2, status: "allocated" });
    expect(store.getSignup(drop.id, "user-c")).toMatchObject({ requestedQty: 2, heldQty: 1, status: "allocated" });

    // Order is unchanged across quantity changes
    expect(store.listSignups(drop.id).map((row) => row.userId)).toEqual(["user-a", "user-b", "user-c"]);

    // Verify drop_events captured every signup, quantity_change, and redistribute
    const events = store.listDropEvents(drop.id);
    expect(events.map((e) => e.kind)).toEqual([
      "signup",
      "signup",
      "signup",
      "quantity_change",
      "redistribute",
    ]);
    store.close();
  });

  test("never takes held bottles away from someone else when another member raises", () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ bottleLimit: 3, maxPerPerson: 3 }));

    store.joinSignup(drop.id, "user-a", { quantity: 1, joinedAt: "2026-10-24T12:00:00.000Z" });
    store.joinSignup(drop.id, "user-b", { quantity: 2, joinedAt: "2026-10-24T12:00:01.000Z" });

    // A raises to 3 while 0 bottles are free: B keeps their 2 bottles!
    const raised = store.setSignupQuantity(drop.id, "user-a", 3);
    expect(raised.signup).toMatchObject({ requestedQty: 3, heldQty: 1, status: "allocated" });
    expect(store.getSignup(drop.id, "user-b")).toMatchObject({ requestedQty: 2, heldQty: 2, status: "allocated" });

    // B drops out -> A gets the 2 freed bottles
    const dropped = store.dropOutSignup(drop.id, "user-b");
    expect(dropped.alreadyRemoved).toBe(false);
    expect(store.getSignup(drop.id, "user-a")).toMatchObject({ requestedQty: 3, heldQty: 3, status: "allocated" });

    // B rejoins -> goes to the back with a new joinedAt and is waitlisted
    const rejoined = store.joinSignup(drop.id, "user-b", {
      quantity: 1,
      joinedAt: "2026-10-24T12:10:00.000Z",
    });
    expect(rejoined.signup).toMatchObject({ requestedQty: 1, heldQty: 0, status: "waitlist" });
    expect(store.listSignups(drop.id).map((r) => r.userId)).toEqual(["user-a", "user-b"]);
    store.close();
  });

  test("preserves pickup status on redistribution and makes duplicate quantity picks idempotent", () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ bottleLimit: 4, maxPerPerson: 3 }));

    store.joinSignup(drop.id, "user-a", { quantity: 2, joinedAt: "2026-10-24T12:00:00.000Z" });
    store.joinSignup(drop.id, "user-b", { quantity: 3, joinedAt: "2026-10-24T12:00:01.000Z" });
    store.setPickupStatus(drop.id, "user-b", "picked_up");

    // Duplicate pick of same quantity is a no-op and logs no event
    const eventsBefore = store.listDropEvents(drop.id).length;
    const same = store.setSignupQuantity(drop.id, "user-a", 2);
    expect(same.changed).toBe(false);
    expect(store.listDropEvents(drop.id)).toHaveLength(eventsBefore);

    // Mod removes user-a -> user-b gets topped up from 2 to 3, pickupStatus stays picked_up
    const removed = store.removeSignup(drop.id, "user-a", { removedBy: "mod-1" });
    expect(removed.redistributed).toHaveLength(1);
    expect(store.getSignup(drop.id, "user-b")).toMatchObject({
      heldQty: 3,
      requestedQty: 3,
      pickupStatus: "picked_up",
    });
    store.close();
  });

  test("refuses requests above maxPerPerson and refuses changes on locked drops", () => {
    const store = memoryDrops();
    const drop = store.createDrop(sampleDrop({ bottleLimit: 6, maxPerPerson: 2 }));

    expect(() => store.joinSignup(drop.id, "user-a", { quantity: 3 })).toThrow(QuantityExceedsMaxError);
    store.joinSignup(drop.id, "user-a", { quantity: 1 });
    expect(() => store.setSignupQuantity(drop.id, "user-a", 3)).toThrow(QuantityExceedsMaxError);

    store.setDropStatus(drop.id, "closed");
    expect(() => store.setSignupQuantity(drop.id, "user-a", 2)).toThrow(DropNotOpenError);
    expect(() => store.dropOutSignup(drop.id, "user-a")).toThrow(DropNotOpenError);
    store.close();
  });

  test("legacy drops (maxPerPerson null) keep exact one-bottle behavior and display", () => {
    const store = memoryDrops();
    const drop = store.createDrop({
      guildId: "guild-1",
      channelId: "channel-1",
      bottleName: "Legacy Drop",
      bottleLimit: 2,
      createdBy: "mod-1",
    });

    expect(drop.maxPerPerson).toBeNull();
    expect(() => store.joinSignup(drop.id, "user-a", { quantity: 2 })).toThrow(QuantityExceedsMaxError);

    const joined = store.joinSignup(drop.id, "user-a");
    expect(joined.signup).toMatchObject({ requestedQty: 1, heldQty: 1, status: "allocated" });
    expect(formatJoinReply(joined)).toBe("You're in (#1)");

    const msg = buildStoredDropMessage(store, drop);
    expect(isValidDropV2Payload(msg)).toBe(true);
    expect(dropPostButtons(msg)).toHaveLength(1);
    expect(dropPostText(msg)).toContain("**Sign-ups:** 1/2 in, 0 waitlisted");
    store.close();
  });
});

describe("display formatting for quantities", () => {
  test("formats live counts, closed allocated list, mod list, and CSV with quantities", () => {
    expect(
      formatSignupCounts({
        allocated: 4,
        allocatedBottles: 9,
        waitlisted: 3,
        bottleLimit: 12,
        maxPerPerson: 2,
      })
    ).toBe("9/12 bottles taken · max 2 per person · 3 waiting");

    const signups = [
      { userId: "sam", status: "allocated", requestedQty: 2, heldQty: 2, pickupStatus: "pending" },
      { userId: "alex", status: "allocated", requestedQty: 3, heldQty: 1, pickupStatus: "picked_up" },
      { userId: "pat", status: "waitlist", requestedQty: 2, heldQty: 0, pickupStatus: "pending" },
    ];

    expect(formatAllocatedList(signups, { showQuantity: true })).toBe("1. <@sam> ×2\n2. <@alex> ×1");
    expect(formatAllocatedList(signups, { showQuantity: false })).toBe("1. <@sam>\n2. <@alex>");

    const modDesc = formatModListDescription(signups, 3, { maxPerPerson: 3 });
    expect(modDesc).toContain("**Allocated** (3/3 bottles)");
    expect(modDesc).toContain("1. <@sam> ×2 — pending");
    expect(modDesc).toContain("2. <@alex> ×1 of 3 — picked up");
    expect(modDesc).toContain("1. <@pat> ×0 of 2");

    const modPayload = buildModListPayload(
      { id: "d1", bottleName: "Weller", bottleLimit: 3, maxPerPerson: 3, status: "open" },
      signups
    );
    expect(isValidDropV2Payload(modPayload)).toBe(true);
    expect(dropPostText(modPayload)).toContain("×1 of 3");

    const csv = buildSignupCsv(signups);
    expect(csv).toContain("requested_qty,held_qty");
    expect(csv).toContain("allocated,1,sam,allocated,2,2,pending,");
    expect(csv).toContain("allocated,2,alex,allocated,3,1,picked_up,");
    expect(csv).toContain("waitlist,1,pat,waitlist,2,0,pending,");
  });

  test("renders In, Change quantity, and Drop out buttons on quantity drops", () => {
    const rows = buildDropComponents("drop-1", { maxPerPerson: 2, disabled: false });
    const buttons = rows[0].toJSON().components;
    expect(buttons.map((b) => b.label)).toEqual(["In", "Change quantity", "Drop out"]);
    expect(buttons.every((b) => !b.disabled)).toBe(true);

    const disabledRows = buildDropComponents("drop-1", { maxPerPerson: 2, disabled: true });
    expect(disabledRows[0].toJSON().components.every((b) => b.disabled)).toBe(true);
  });
});

describe("member button and selectMenu flows", () => {
  test("In opens picker when max > 1, select signs up, Change quantity adjusts, 0 and Drop out confirm", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(
      sampleDrop({ bottleLimit: 4, maxPerPerson: 3, messageId: "msg-drop" })
    );
    const command = new Drop(dropClient(store));

    // Not signed up pressing Change quantity or Drop out gets polite prompt
    const qtyUnjoined = makeInteraction({ customId: qtyButtonCustomId(drop.id), userId: "u1" });
    await command.button(qtyUnjoined);
    expect(isValidDropV2Payload(privatePayload(qtyUnjoined))).toBe(true);
    expect(dropPostText(privatePayload(qtyUnjoined))).toContain("## Blanton's Single Barrel");
    expect(dropPostText(privatePayload(qtyUnjoined))).toContain(
      "You're not signed up for this drop. Press **In** to join."
    );

    const outUnjoined = makeInteraction({ customId: outButtonCustomId(drop.id), userId: "u1" });
    await command.button(outUnjoined);
    expect(isValidDropV2Payload(privatePayload(outUnjoined))).toBe(true);
    expect(dropPostText(privatePayload(outUnjoined))).toContain(
      "You're not signed up for this drop. Press **In** to join."
    );

    // u1 presses In -> gets select menu 1..3 inside a V2 container
    const inPress = makeInteraction({ customId: inButtonCustomId(drop.id), userId: "u1" });
    await command.button(inPress);
    const picker = privatePayload(inPress);
    expect(isValidDropV2Payload(picker)).toBe(true);
    expect(dropPostText(picker)).toContain("## Blanton's Single Barrel");
    const selectJson = dropPostSelectMenus(picker)[0];
    expect(selectJson.custom_id).toBe(pickSelectCustomId(drop.id));
    expect(selectJson.options.map((o) => o.value)).toEqual(["1", "2", "3"]);

    // u1 selects 3 -> signed up for 3 bottles and drop post updated via channel.messages.edit
    const pick3 = makeInteraction({
      customId: pickSelectCustomId(drop.id),
      userId: "u1",
      values: ["3"],
      messageId: "ephemeral-msg-1",
    });
    await command.selectMenu(pick3);
    expect(isValidDropV2Payload(privatePayload(pick3))).toBe(true);
    expect(dropPostText(privatePayload(pick3))).toContain("## Blanton's Single Barrel");
    expect(dropPostText(privatePayload(pick3))).toContain("**Status:** Allocated");
    expect(dropPostText(privatePayload(pick3))).toContain("You're in for 3 bottles (#1).");
    expect(pick3.edits).toHaveLength(0);
    expect(pick3.channelEdits).toHaveLength(1);
    expect(pick3.channelEdits[0].messageId).toBe("msg-drop");

    // u2 selects 3 -> partial fill: 1 of 3, 2 more waitlisted
    const u2Pick = makeInteraction({
      customId: pickSelectCustomId(drop.id),
      userId: "u2",
      values: ["3"],
      messageId: "ephemeral-msg-2",
    });
    await command.selectMenu(u2Pick);
    expect(isValidDropV2Payload(privatePayload(u2Pick))).toBe(true);
    expect(dropPostText(privatePayload(u2Pick))).toContain("**Status:** Partially filled");
    expect(dropPostText(privatePayload(u2Pick))).toContain(
      "You're in for 1 of 3. 2 more are waitlisted."
    );

    // u1 presses Change quantity -> sees status and select with 3 pre-selected + 0 Drop out
    const qtyPress = makeInteraction({ customId: qtyButtonCustomId(drop.id), userId: "u1" });
    await command.button(qtyPress);
    const qtyPayload = privatePayload(qtyPress);
    expect(isValidDropV2Payload(qtyPayload)).toBe(true);
    expect(dropPostText(qtyPayload)).toContain("## Blanton's Single Barrel");
    expect(dropPostText(qtyPayload)).toContain("3 bottles");
    const qtyOptions = dropPostSelectMenus(qtyPayload)[0].options;
    expect(qtyOptions.find((o) => o.value === "3").default).toBe(true);
    expect(qtyOptions.map((o) => o.value)).toEqual(["1", "2", "3", "0"]);

    // Selecting 0 triggers Drop out confirmation
    const pick0 = makeInteraction({
      customId: pickSelectCustomId(drop.id),
      userId: "u1",
      values: ["0"],
      messageId: "ephemeral-msg-3",
    });
    await command.selectMenu(pick0);
    expect(isValidDropV2Payload(privatePayload(pick0))).toBe(true);
    expect(dropPostText(privatePayload(pick0))).toContain("## Blanton's Single Barrel");
    expect(dropPostText(privatePayload(pick0))).toContain("Drop out of this drop?");
    expect(dropPostButtons(privatePayload(pick0)).map((b) => b.label)).toEqual([
      "Confirm",
      "Keep me in",
    ]);

    // Keep me in cancels drop-out
    const cancelOut = makeInteraction({
      customId: outCancelCustomId(drop.id),
      userId: "u1",
      messageId: "ephemeral-msg-4",
    });
    await command.button(cancelOut);
    expect(isValidDropV2Payload(privatePayload(cancelOut))).toBe(true);
    expect(isEphemeralPayload(privatePayload(cancelOut))).toBe(true);
    expect(dropPostText(privatePayload(cancelOut))).toContain("## Blanton's Single Barrel");
    expect(dropPostText(privatePayload(cancelOut))).toContain("Kept your spot in this drop.");
    expect(store.getSignup(drop.id, "u1").status).toBe("allocated");

    // Confirm drops out u1 and redistributes bottles to u2 (now 3 of 3)
    const confirmOut = makeInteraction({
      customId: outConfirmCustomId(drop.id),
      userId: "u1",
      messageId: "ephemeral-msg-5",
    });
    await command.button(confirmOut);
    expect(isValidDropV2Payload(privatePayload(confirmOut))).toBe(true);
    expect(dropPostText(privatePayload(confirmOut))).toContain("## Blanton's Single Barrel");
    expect(dropPostText(privatePayload(confirmOut))).toContain(
      "You've dropped out. Your bottles went back to the drop."
    );
    expect(store.getSignup(drop.id, "u1").status).toBe("removed");
    expect(store.getSignup(drop.id, "u2")).toMatchObject({ requestedQty: 3, heldQty: 3 });

    // Request above max (e.g. max lowered to 2 after picker opened) is refused with current max
    store.updateDrop(drop.id, { maxPerPerson: 2 });
    const stalePick = makeInteraction({
      customId: pickSelectCustomId(drop.id),
      userId: "u3",
      values: ["3"],
      messageId: "ephemeral-msg-6",
    });
    await command.selectMenu(stalePick);
    expect(isValidDropV2Payload(privatePayload(stalePick))).toBe(true);
    expect(dropPostText(privatePayload(stalePick))).toContain("at most 2 bottles");

    // Closed drop refuses Change quantity, Drop out, and selectMenu with "This drop is locked."
    store.setDropStatus(drop.id, "closed");
    const lockedQty = makeInteraction({ customId: qtyButtonCustomId(drop.id), userId: "u2" });
    await command.button(lockedQty);
    expect(isValidDropV2Payload(privatePayload(lockedQty))).toBe(true);
    expect(dropPostText(privatePayload(lockedQty))).toContain("This drop is locked.");

    const lockedSelect = makeInteraction({
      customId: pickSelectCustomId(drop.id),
      userId: "u2",
      values: ["1"],
      messageId: "ephemeral-msg-7",
    });
    await command.selectMenu(lockedSelect);
    expect(isValidDropV2Payload(privatePayload(lockedSelect))).toBe(true);
    expect(dropPostText(privatePayload(lockedSelect))).toContain("This drop is locked.");

    const lockedConfirm = makeInteraction({
      customId: outConfirmCustomId(drop.id),
      userId: "u2",
      messageId: "ephemeral-msg-8",
    });
    await command.button(lockedConfirm);
    expect(isValidDropV2Payload(privatePayload(lockedConfirm))).toBe(true);
    expect(dropPostText(privatePayload(lockedConfirm))).toContain("This drop is locked.");

    store.close();
  });

  test("In skips picker when max_per_person is 1", async () => {
    const store = memoryDrops();
    const drop = store.createDrop(
      sampleDrop({ bottleLimit: 5, maxPerPerson: 1, messageId: "msg-drop" })
    );
    const command = new Drop(dropClient(store));

    const press = makeInteraction({ customId: inButtonCustomId(drop.id), userId: "u1" });
    await command.button(press);
    expect(isValidDropV2Payload(privatePayload(press))).toBe(true);
    expect(dropPostText(privatePayload(press))).toContain("## Blanton's Single Barrel");
    expect(dropPostText(privatePayload(press))).toContain("**Status:** Allocated");
    expect(dropPostText(privatePayload(press))).toContain("You're in (#1)");
    expect(store.getSignup(drop.id, "u1")).toMatchObject({ requestedQty: 1, heldQty: 1 });
    store.close();
  });
});

describe("multi-connection worker concurrency tests", () => {
  test("30 simultaneous sign-ups with mixed quantities on a 12-bottle drop never over-allocate or exceed max", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-qty-30-"));
    const parent = new DropStore({ dataDir });
    const drop = parent.createDrop(sampleDrop({ bottleLimit: 12, maxPerPerson: 3 }));

    try {
      const tasks = Array.from({ length: 30 }, (_, index) => ({
        dataDir,
        dropId: drop.id,
        userId: `user-${index}`,
        action: "join",
        quantity: (index % 3) + 1,
      }));
      const results = await runQuantityWorkers(tasks);
      expect(results).toHaveLength(30);
      expect(results.every((r) => r.ok)).toBe(true);

      const signups = parent.listSignups(drop.id);
      expect(signups).toHaveLength(30);
      const totalHeld = signups.reduce((sum, s) => sum + s.heldQty, 0);
      expect(totalHeld).toBe(12);
      for (const s of signups) {
        expect(s.heldQty).toBeLessThanOrEqual(s.requestedQty);
        expect(s.requestedQty).toBeLessThanOrEqual(3);
        expect(s.status).toBe(s.heldQty >= 1 ? "allocated" : "waitlist");
      }
    } finally {
      parent.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 25_000);

  test("mixed simultaneous raises, lowers, and drop-outs preserve invariants and match serial replay in commit order", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-qty-mixed-"));
    const parent = new DropStore({ dataDir });
    const drop = parent.createDrop(sampleDrop({ bottleLimit: 10, maxPerPerson: 3 }));

    try {
      // Seed 10 users with initial mixed quantities in deterministic order
      const initialQuantities = [2, 2, 2, 2, 2, 1, 2, 3, 1, 2];
      for (let i = 0; i < initialQuantities.length; i += 1) {
        parent.joinSignup(drop.id, `u-${i}`, {
          quantity: initialQuantities[i],
          joinedAt: `2026-10-24T12:00:${String(i).padStart(2, "0")}.000Z`,
        });
      }

      // Run simultaneous lowers, raises, and drop-outs across 10 workers
      const tasks = [
        { dataDir, dropId: drop.id, userId: "u-0", action: "setQuantity", quantity: 1 },
        { dataDir, dropId: drop.id, userId: "u-1", action: "dropOut" },
        { dataDir, dropId: drop.id, userId: "u-2", action: "setQuantity", quantity: 3 },
        { dataDir, dropId: drop.id, userId: "u-3", action: "setQuantity", quantity: 1 },
        { dataDir, dropId: drop.id, userId: "u-4", action: "dropOut" },
        { dataDir, dropId: drop.id, userId: "u-5", action: "setQuantity", quantity: 3 },
        { dataDir, dropId: drop.id, userId: "u-6", action: "setQuantity", quantity: 1 },
        { dataDir, dropId: drop.id, userId: "u-7", action: "setQuantity", quantity: 2 },
        { dataDir, dropId: drop.id, userId: "u-8", action: "setQuantity", quantity: 3 },
        { dataDir, dropId: drop.id, userId: "u-9", action: "setQuantity", quantity: 3 },
      ];
      const results = await runQuantityWorkers(tasks);
      expect(results.every((r) => r.ok)).toBe(true);

      const finalSignups = parent.listSignups(drop.id);
      const totalHeld = finalSignups.reduce((sum, s) => sum + s.heldQty, 0);
      expect(totalHeld).toBeLessThanOrEqual(10);
      for (const s of finalSignups) {
        if (s.status === "removed") {
          expect(s.heldQty).toBe(0);
        } else {
          expect(s.heldQty).toBeLessThanOrEqual(s.requestedQty);
          expect(s.requestedQty).toBeLessThanOrEqual(3);
          expect(s.status).toBe(s.heldQty >= 1 ? "allocated" : "waitlist");
        }
      }

      // Replay the committed events in exact commit order on a fresh store
      const replay = memoryDrops();
      const replayDrop = replay.createDrop(sampleDrop({ bottleLimit: 10, maxPerPerson: 3 }));
      for (let i = 0; i < initialQuantities.length; i += 1) {
        replay.joinSignup(replayDrop.id, `u-${i}`, {
          quantity: initialQuantities[i],
          joinedAt: `2026-10-24T12:00:${String(i).padStart(2, "0")}.000Z`,
        });
      }
      const events = parent.listDropEvents(drop.id);
      for (const ev of events) {
        if (ev.kind === "quantity_change") {
          replay.setSignupQuantity(replayDrop.id, ev.targetUserId, ev.after.requestedQty);
        } else if (ev.kind === "drop_out") {
          replay.dropOutSignup(replayDrop.id, ev.targetUserId);
        }
      }

      const normalize = (rows) =>
        rows.map((r) => ({
          userId: r.userId,
          status: r.status,
          requestedQty: r.requestedQty,
          heldQty: r.heldQty,
        }));
      expect(normalize(finalSignups)).toEqual(normalize(replay.listSignups(replayDrop.id)));
      replay.close();
    } finally {
      parent.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 25_000);

  test("one member's simultaneous duplicate picks produce exactly one change", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-qty-dup-"));
    const parent = new DropStore({ dataDir });
    const drop = parent.createDrop(sampleDrop({ bottleLimit: 6, maxPerPerson: 3 }));

    try {
      parent.joinSignup(drop.id, "same-user", { quantity: 1 });
      const tasks = Array.from({ length: 8 }, () => ({
        dataDir,
        dropId: drop.id,
        userId: "same-user",
        action: "setQuantity",
        quantity: 3,
      }));
      const results = await runQuantityWorkers(tasks);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(results.filter((r) => r.changed)).toHaveLength(1);
      expect(parent.getSignup(drop.id, "same-user")).toMatchObject({
        requestedQty: 3,
        heldQty: 3,
      });
      const qtyEvents = parent
        .listDropEvents(drop.id)
        .filter((e) => e.kind === "quantity_change");
      expect(qtyEvents).toHaveLength(1);
    } finally {
      parent.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 25_000);

  test("quantity changes racing a drop close either commit before close or are refused", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-qty-close-race-"));
    const parent = new DropStore({ dataDir });
    const drop = parent.createDrop(sampleDrop({ bottleLimit: 20, maxPerPerson: 3 }));

    try {
      for (let i = 0; i < 10; i += 1) {
        parent.joinSignup(drop.id, `u-${i}`, { quantity: 1 });
      }

      const tasks = [
        { dataDir, dropId: drop.id, action: "close" },
        ...Array.from({ length: 10 }, (_, i) => ({
          dataDir,
          dropId: drop.id,
          userId: `u-${i}`,
          action: "setQuantity",
          quantity: 3,
        })),
      ];
      const results = await runQuantityWorkers(tasks);
      const closeRes = results.find((r) => r.action === "close");
      expect(closeRes.ok).toBe(true);
      expect(parent.getDrop(drop.id).status).toBe("closed");

      const qtyResults = results.filter((r) => r.action === "setQuantity");
      const succeeded = qtyResults.filter((r) => r.ok);
      const failed = qtyResults.filter((r) => !r.ok);
      for (const f of failed) {
        expect(f.name).toBe("DropNotOpenError");
      }

      // Every succeeded user has requestedQty === 3; every refused user still has requestedQty === 1
      for (const s of succeeded) {
        expect(parent.getSignup(drop.id, s.userId).requestedQty).toBe(3);
      }
      for (const f of failed) {
        expect(parent.getSignup(drop.id, f.userId).requestedQty).toBe(1);
      }
    } finally {
      parent.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 25_000);
});
