import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ButtonStyle, MessageFlags, PermissionsBitField } from "discord.js";
import Drop from "../src/commands/slash/drop.js";
import DropStore from "../src/db/drops.js";
import Ready from "../src/events/ready.js";
import { DropCloser, MAX_TIMEOUT_MS } from "../src/util/dropCloser.js";
import { ERROR_ACCENT_COLOR, WARNING_ACCENT_COLOR } from "../src/util/discordV2.js";
import { saveImageBuffer } from "../src/util/dropImages.js";
import {
  DROP_CANCELED_COLOR,
  DROP_EMBED_COLOR,
  DROP_LOCKED_COLOR,
  buildDropSettleResultPayload,
  formatDropSettleReply,
  inButtonCustomId,
} from "../src/util/dropPost.js";
import { wizPublishCustomId } from "../src/util/dropWizard.js";
import {
  dropPostButtons,
  dropPostCollapsibles,
  dropPostContainer,
  dropPostFooter,
  dropPostText,
  isValidDropV2Payload,
} from "./helpers/dropV2.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64"
);

function seedReadyDraft(store, overrides = {}) {
  const saved = saveImageBuffer(store.dataDir, "draft-close-test", TINY_PNG, "png");
  return store.saveDraft({
    guildId: "guild-1",
    modId: "mod-1",
    step: "preview",
    imagePath: saved.imagePath,
    fields: {
      bottleName: "Weller",
      description: "Wheated bourbon.",
      price: "$49.99",
      location: "Liquor Barn",
      bottleLimit: 6,
      maxPerPerson: 1,
      closeTime: "2026-10-24T18:00:00.000Z",
      imageName: saved.imageName,
      ...overrides,
    },
  });
}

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
  };
}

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

function dropClient(store = memoryDrops(), extras = {}) {
  return {
    logger: silentLogger(),
    drops: store,
    ...extras,
  };
}

function seedOpenDrop(store, overrides = {}) {
  const drop = store.createDrop(
    sampleDrop({ id: "drop-1", bottleLimit: 2, messageId: "msg-drop", ...overrides })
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

function createClock(startMs) {
  let now = startMs;
  const timers = new Map();
  let nextId = 1;
  return {
    now: () => now,
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeoutFn(id) {
      timers.delete(id);
    },
    async advance(ms) {
      now += ms;
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= now);
      for (const [id, timer] of due) {
        timers.delete(id);
        await timer.fn();
      }
    },
    get size() {
      return timers.size;
    },
  };
}

function channelClient(store, edits, extras = {}) {
  return dropClient(store, {
    channels: {
      cache: {
        get: (id) =>
          id === "channel-1"
            ? {
                messages: {
                  edit: async (messageId, payload) => {
                    edits.push({ messageId, payload });
                    return payload;
                  },
                },
              }
            : undefined,
      },
    },
    ...extras,
  });
}

describe("drop close/cancel formatting", () => {
  test("settle replies distinguish already-closed from canceled", () => {
    expect(formatDropSettleReply("close", "closed")).toBe("That drop is already locked.");
    expect(formatDropSettleReply("close", "canceled")).toBe("That drop was canceled.");
    expect(formatDropSettleReply("cancel", "canceled")).toBe("That drop is already canceled.");
    expect(formatDropSettleReply("cancel", "closed")).toBe("That drop is already locked.");
  });
});

describe("/drop close and /drop cancel", () => {
  test("close marks the drop closed, disables In, and posts the allocated list", async () => {
    const store = memoryDrops();
    seedOpenDrop(store);
    const command = new Drop(dropClient(store));
    const interaction = commandInteraction({ subcommand: "close" });

    const result = await command.execute(interaction);

    expect(result.drop.status).toBe("closed");
    expect(store.getDrop("drop-1").status).toBe("closed");
    const reply = privatePayload(interaction);
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(dropPostContainer(reply).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(reply)).toContain("## EH Taylor Small Batch");
    expect(dropPostText(reply)).toContain("Drop locked. Final allocated list posted.");
    expect(dropPostFooter(reply)).toBe("Locked");
    expect(interaction.channelEdits).toHaveLength(1);
    expect(interaction.channelEdits[0].messageId).toBe("msg-drop");
    const editPayload = interaction.channelEdits[0].payload;
    expect(isValidDropV2Payload(editPayload)).toBe(true);
    expect(dropPostContainer(editPayload).accent_color).toBe(DROP_LOCKED_COLOR);
    expect(DROP_LOCKED_COLOR).not.toBe(DROP_EMBED_COLOR);
    expect(dropPostFooter(editPayload)).toBe("Locked");
    expect(dropPostText(editPayload)).toContain("**Locked** — Final allocation");
    expect(dropPostText(editPayload)).toContain("**Allocated**\n1. <@user-1>\n2. <@user-2>");
    const button = dropPostButtons(editPayload)[0];
    expect(button.label).toBe("In");
    expect(button.disabled).toBe(true);
    expect(button.style).toBe(ButtonStyle.Success);
    store.close();
  });

  test("locked post moves bottle description into a collapsed section and keeps all member buttons disabled", async () => {
    const store = memoryDrops();
    const drop = seedOpenDrop(store, {
      bottleLimit: 4,
      maxPerPerson: 2,
      description: "Notes of toasted oak, vanilla, and dark cherry.",
    });
    const command = new Drop(dropClient(store));
    const interaction = commandInteraction({ subcommand: "close" });

    await command.execute(interaction);

    const editPayload = interaction.channelEdits[0].payload;
    expect(isValidDropV2Payload(editPayload)).toBe(true);
    expect(dropPostContainer(editPayload).accent_color).toBe(DROP_LOCKED_COLOR);
    const collapsibles = dropPostCollapsibles(editPayload);
    expect(collapsibles).toHaveLength(1);
    expect(collapsibles[0].items[0].label).toBe("Bottle description");
    expect(collapsibles[0].items[0].expanded).toBe(false);
    expect(dropPostText(editPayload)).toContain("Notes of toasted oak, vanilla, and dark cherry.");

    const buttons = dropPostButtons(editPayload);
    expect(buttons.map((b) => b.label)).toEqual(["In", "Change quantity", "Drop out"]);
    expect(buttons.every((b) => b.disabled === true)).toBe(true);
    expect(store.getDrop(drop.id).status).toBe("closed");
    store.close();
  });

  test("cancel marks the drop canceled and updates the post without an allocated list", async () => {
    const store = memoryDrops();
    seedOpenDrop(store);
    const command = new Drop(dropClient(store));
    const interaction = commandInteraction({ subcommand: "cancel" });

    const result = await command.execute(interaction);

    expect(result.drop.status).toBe("canceled");
    const reply = privatePayload(interaction);
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(dropPostContainer(reply).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(reply)).toContain("## EH Taylor Small Batch");
    expect(dropPostText(reply)).toContain("Drop canceled.");
    expect(dropPostFooter(reply)).toBe("Canceled");
    const editPayload = interaction.channelEdits[0].payload;
    expect(isValidDropV2Payload(editPayload)).toBe(true);
    expect(dropPostContainer(editPayload).accent_color).toBe(DROP_CANCELED_COLOR);
    expect(DROP_CANCELED_COLOR).not.toBe(DROP_EMBED_COLOR);
    expect(DROP_CANCELED_COLOR).not.toBe(DROP_LOCKED_COLOR);
    expect(dropPostFooter(editPayload)).toBe("Canceled");
    expect(dropPostText(editPayload)).toContain("**Canceled** — This drop has been canceled.");
    expect(dropPostText(editPayload)).not.toContain("**Allocated**");
    expect(dropPostButtons(editPayload)[0].disabled).toBe(true);
    store.close();
  });

  test("close and cancel are idempotent and refuse the other settled state", async () => {
    const store = memoryDrops();
    seedOpenDrop(store, { id: "drop-1" });
    const command = new Drop(dropClient(store));

    await command.execute(commandInteraction({ subcommand: "close" }));
    const closedAgain = commandInteraction({ subcommand: "close" });
    await command.execute(closedAgain);
    expect(isValidDropV2Payload(privatePayload(closedAgain))).toBe(true);
    expect(dropPostText(privatePayload(closedAgain))).toContain("That drop is already locked.");

    const cancelClosed = commandInteraction({ subcommand: "cancel" });
    await command.execute(cancelClosed);
    expect(isValidDropV2Payload(privatePayload(cancelClosed))).toBe(true);
    expect(dropPostText(privatePayload(cancelClosed))).toContain("That drop is already locked.");

    const other = seedOpenDrop(store, { id: "drop-2", bottleName: "Blanton's", messageId: "msg-2" });
    await command.execute(
      commandInteraction({ subcommand: "cancel", values: { drop: other.id } })
    );
    const cancelAgain = commandInteraction({
      subcommand: "cancel",
      values: { drop: other.id },
    });
    await command.execute(cancelAgain);
    expect(isValidDropV2Payload(privatePayload(cancelAgain))).toBe(true);
    expect(dropPostText(privatePayload(cancelAgain))).toContain("That drop is already canceled.");

    const closeCanceled = commandInteraction({
      subcommand: "close",
      values: { drop: other.id },
    });
    await command.execute(closeCanceled);
    expect(isValidDropV2Payload(privatePayload(closeCanceled))).toBe(true);
    expect(dropPostText(privatePayload(closeCanceled))).toContain("That drop was canceled.");
    store.close();
  });

  test("unschedules a pending auto-close when a drop is closed or canceled by a mod", async () => {
    const store = memoryDrops();
    const drop = seedOpenDrop(store, { closeTime: "2026-10-24T18:00:00.000Z" });
    const unscheduled = [];
    const command = new Drop(
      dropClient(store, {
        dropCloser: {
          unschedule(id) {
            unscheduled.push(id);
          },
        },
      })
    );

    await command.execute(commandInteraction({ subcommand: "close" }));
    expect(unscheduled).toEqual([drop.id]);

    const other = seedOpenDrop(store, {
      id: "drop-2",
      bottleName: "Weller",
      messageId: "msg-2",
      closeTime: "2026-10-24T19:00:00.000Z",
    });
    await command.execute(
      commandInteraction({ subcommand: "cancel", values: { drop: other.id } })
    );
    expect(unscheduled).toEqual([drop.id, other.id]);
    store.close();
  });

  test("closed drop In button still refuses sign-ups", async () => {
    const store = memoryDrops();
    seedOpenDrop(store);
    const command = new Drop(dropClient(store));
    await command.execute(commandInteraction({ subcommand: "close" }));

    const interaction = {
      customId: inButtonCustomId("drop-1"),
      user: { id: "user-9" },
      deferred: false,
      replied: false,
      editReplies: [],
      deferReply: async () => {
        interaction.deferred = true;
      },
      editReply: async (payload) => {
        interaction.editReplies.push(payload);
      },
    };
    await command.button(interaction);

    expect(isValidDropV2Payload(interaction.editReplies[0])).toBe(true);
    expect(dropPostText(interaction.editReplies[0])).toContain("## EH Taylor Small Batch");
    expect(dropPostText(interaction.editReplies[0])).toContain("This drop is locked.");
    expect(store.getSignup("drop-1", "user-9")).toBeUndefined();
    store.close();
  });

  test("canceled drop In button still refuses sign-ups", async () => {
    const store = memoryDrops();
    seedOpenDrop(store);
    const command = new Drop(dropClient(store));
    await command.execute(commandInteraction({ subcommand: "cancel" }));

    const interaction = {
      customId: inButtonCustomId("drop-1"),
      user: { id: "user-9" },
      deferred: false,
      replied: false,
      editReplies: [],
      deferReply: async () => {
        interaction.deferred = true;
      },
      editReply: async (payload) => {
        interaction.editReplies.push(payload);
      },
    };
    await command.button(interaction);

    expect(isValidDropV2Payload(interaction.editReplies[0])).toBe(true);
    expect(dropPostText(interaction.editReplies[0])).toContain("## EH Taylor Small Batch");
    expect(dropPostText(interaction.editReplies[0])).toContain("This drop was canceled.");
    expect(store.listSignups("drop-1").every((row) => row.userId !== "user-9")).toBe(true);
    store.close();
  });

  test("tells the mod when the drop closed but the post could not be updated", async () => {
    const store = memoryDrops();
    seedOpenDrop(store);
    const command = new Drop(dropClient(store));
    const interaction = commandInteraction({
      subcommand: "close",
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

    expect(store.getDrop("drop-1").status).toBe("closed");
    const reply = privatePayload(interaction);
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(dropPostContainer(reply).accent_color).toBe(WARNING_ACCENT_COLOR);
    expect(dropPostContainer(reply).accent_color).not.toBe(DROP_EMBED_COLOR);
    expect(dropPostContainer(reply).accent_color).not.toBe(ERROR_ACCENT_COLOR);
    expect(dropPostText(reply)).toContain(
      "Drop locked, but the post could not be updated. Try /drop close again."
    );
    store.close();
  });

  test("a second close still refreshes the post after a failed first edit", async () => {
    const store = memoryDrops();
    seedOpenDrop(store);
    const command = new Drop(dropClient(store));
    await command.execute(
      commandInteraction({
        subcommand: "close",
        extras: {
          channel: {
            messages: {
              edit: async () => {
                throw new Error("Unknown Message");
              },
            },
          },
        },
      })
    );

    const retry = commandInteraction({ subcommand: "close" });
    await command.execute(retry);

    const retryReply = privatePayload(retry);
    expect(isValidDropV2Payload(retryReply)).toBe(true);
    expect(dropPostContainer(retryReply).accent_color).toBe(DROP_EMBED_COLOR);
    expect(dropPostText(retryReply)).toContain("That drop is already locked.");
    expect(retry.channelEdits).toHaveLength(1);
    expect(isValidDropV2Payload(retry.channelEdits[0].payload)).toBe(true);
    expect(dropPostFooter(retry.channelEdits[0].payload)).toBe("Locked");
    expect(dropPostButtons(retry.channelEdits[0].payload)[0].disabled).toBe(true);
    store.close();
  });

  test("buildDropSettleResultPayload uses warning accent color when post update fails", () => {
    const cancelFailed = buildDropSettleResultPayload({
      drop: { bottleName: "Blanton's", status: "canceled" },
      action: "cancel",
      alreadySettled: false,
      posted: false,
      status: "canceled",
    });
    expect(isValidDropV2Payload(cancelFailed)).toBe(true);
    expect(dropPostContainer(cancelFailed).accent_color).toBe(WARNING_ACCENT_COLOR);
    expect(dropPostText(cancelFailed)).toContain(
      "Drop canceled, but the post could not be updated. Try /drop cancel again."
    );

    const settledFailed = buildDropSettleResultPayload({
      drop: { bottleName: "Blanton's", status: "closed" },
      action: "cancel",
      alreadySettled: true,
      posted: false,
      status: "closed",
    });
    expect(isValidDropV2Payload(settledFailed)).toBe(true);
    expect(dropPostContainer(settledFailed).accent_color).toBe(WARNING_ACCENT_COLOR);
    expect(dropPostText(settledFailed)).toContain(
      "That drop is already locked. The post could not be updated."
    );
  });

  test("In post update re-reads the drop so a close is not overwritten with Open", async () => {
    const store = memoryDrops();
    const drop = seedOpenDrop(store);
    const command = new Drop(dropClient(store));
    const edits = [];

    store.joinSignup(drop.id, "user-9");
    store.setDropStatus(drop.id, "closed");
    await command.updatePostedDrop(
      {
        message: {
          edit: async (payload) => {
            edits.push(payload);
          },
        },
      },
      { ...drop, status: "open" }
    );

    expect(store.getDrop(drop.id).status).toBe("closed");
    expect(isValidDropV2Payload(edits[0])).toBe(true);
    expect(dropPostFooter(edits[0])).toBe("Locked");
    expect(dropPostButtons(edits[0])[0].disabled).toBe(true);
    const text = dropPostText(edits[0]);
    expect(text).toContain("**Allocated**");
    expect(text).toContain("<@user-1>");
    expect(text).toContain("<@user-2>");
    store.close();
  });
});

describe("DropCloser", () => {
  test("closes a drop at its close time and edits the original post", async () => {
    const store = memoryDrops();
    const drop = seedOpenDrop(store, { closeTime: "2026-10-24T18:00:00.000Z" });
    const edits = [];
    const clock = createClock(Date.parse("2026-10-24T17:59:00.000Z"));
    const closer = new DropCloser(channelClient(store, edits), clock);

    closer.schedule(drop);
    expect(store.getDrop(drop.id).status).toBe("open");
    expect(clock.size).toBe(1);

    await clock.advance(60_000);

    expect(store.getDrop(drop.id).status).toBe("closed");
    expect(edits).toHaveLength(1);
    expect(edits[0].messageId).toBe("msg-drop");
    expect(isValidDropV2Payload(edits[0].payload)).toBe(true);
    expect(dropPostContainer(edits[0].payload).accent_color).toBe(DROP_LOCKED_COLOR);
    expect(dropPostFooter(edits[0].payload)).toBe("Locked");
    expect(dropPostText(edits[0].payload)).toContain("**Locked** — Final allocation");
    expect(dropPostText(edits[0].payload)).toContain("**Allocated**\n1. <@user-1>\n2. <@user-2>");
    expect(dropPostButtons(edits[0].payload)[0].disabled).toBe(true);
    expect(clock.size).toBe(0);
    closer.stop();
    store.close();
  });

  test("manual /drop close and DropCloser auto-close (including after restart) produce the exact same V2 payload", async () => {
    const seedIdentical = (store) => {
      const drop = store.createDrop(
        sampleDrop({
          id: "drop-same",
          bottleLimit: 5,
          maxPerPerson: 2,
          description: "Caramel, rye spice, and long finish.",
          price: "$64.99",
          location: "Liquor Barn",
          closeTime: "2026-10-24T18:00:00.000Z",
          messageId: "msg-drop",
        })
      );
      store.joinSignup(drop.id, "user-1", {
        quantity: 2,
        joinedAt: "2026-10-24T12:00:00.000Z",
      });
      store.joinSignup(drop.id, "user-2", {
        quantity: 1,
        joinedAt: "2026-10-24T12:00:01.000Z",
      });
      return drop;
    };

    const manualStore = memoryDrops();
    seedIdentical(manualStore);
    const command = new Drop(dropClient(manualStore));
    const manualIx = commandInteraction({ subcommand: "close" });
    await command.execute(manualIx);

    const autoStore = memoryDrops();
    seedIdentical(autoStore);
    const autoEdits = [];
    const autoClock = createClock(Date.parse("2026-10-24T18:05:00.000Z"));
    const closer = new DropCloser(channelClient(autoStore, autoEdits), autoClock);
    await closer.reschedulePending();

    expect(autoEdits).toHaveLength(1);
    const manualPayload = manualIx.channelEdits[0].payload;
    const autoPayload = autoEdits[0].payload;
    expect(isValidDropV2Payload(manualPayload)).toBe(true);
    expect(isValidDropV2Payload(autoPayload)).toBe(true);
    expect(autoPayload.flags).toBe(manualPayload.flags);
    expect(autoPayload.allowedMentions).toEqual(manualPayload.allowedMentions);
    expect(dropPostContainer(autoPayload)).toEqual(dropPostContainer(manualPayload));

    closer.stop();
    manualStore.close();
    autoStore.close();
  });

  test("closes overdue drops immediately on reschedulePending after a restart", async () => {
    const store = memoryDrops();
    const due = seedOpenDrop(store, {
      id: "due",
      closeTime: "2026-10-24T17:00:00.000Z",
      messageId: "msg-due",
    });
    const later = store.createDrop(
      sampleDrop({
        id: "later",
        bottleName: "Later",
        messageId: "msg-later",
        closeTime: "2026-10-24T19:00:00.000Z",
      })
    );
    store.createDrop(sampleDrop({ id: "open-forever", bottleName: "No timer" }));
    const edits = [];
    const clock = createClock(Date.parse("2026-10-24T18:00:00.000Z"));
    const closer = new DropCloser(channelClient(store, edits), clock);

    const scheduled = await closer.reschedulePending();
    expect(scheduled).toBe(2);
    expect(store.getDrop(due.id).status).toBe("closed");
    expect(store.getDrop(later.id).status).toBe("open");
    expect(edits[0].messageId).toBe("msg-due");
    expect(clock.size).toBe(1);

    await clock.advance(60 * 60 * 1000);
    expect(store.getDrop(later.id).status).toBe("closed");
    closer.stop();
    store.close();
  });

  test("re-arms timers that exceed the runtime timeout limit", async () => {
    const store = memoryDrops();
    const closeTime = "2026-12-01T00:00:00.000Z";
    const drop = seedOpenDrop(store, { closeTime });
    const edits = [];
    const start = Date.parse("2026-10-24T00:00:00.000Z");
    const clock = createClock(start);
    const closer = new DropCloser(channelClient(store, edits), clock);

    closer.schedule(drop);
    expect(clock.size).toBe(1);
    expect(store.getDrop(drop.id).status).toBe("open");

    await clock.advance(MAX_TIMEOUT_MS);
    expect(store.getDrop(drop.id).status).toBe("open");
    expect(clock.size).toBe(1);

    const remaining = Date.parse(closeTime) - (start + MAX_TIMEOUT_MS);
    await clock.advance(remaining);
    expect(store.getDrop(drop.id).status).toBe("closed");
    expect(edits).toHaveLength(1);
    closer.stop();
    store.close();
  });

  test("stop clears pending timers so they do not fire after shutdown", async () => {
    const store = memoryDrops();
    const drop = seedOpenDrop(store, { closeTime: "2026-10-24T18:00:00.000Z" });
    const clock = createClock(Date.parse("2026-10-24T17:00:00.000Z"));
    const closer = new DropCloser(channelClient(store, []), clock);
    closer.schedule(drop);
    expect(clock.size).toBe(1);
    closer.stop();
    expect(clock.size).toBe(0);
    await clock.advance(2 * 60 * 60 * 1000);
    expect(store.getDrop(drop.id).status).toBe("open");
    store.close();
  });

  test("create with a close time schedules the closer", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-close-sched-"));
    const store = new DropStore({ dataDir });
    try {
      const draft = seedReadyDraft(store, { closeTime: "2026-10-24T18:00:00.000Z" });
      const scheduled = [];
      const command = new Drop(
        dropClient(store, {
          dropCloser: {
            async schedule(drop) {
              scheduled.push(drop.id);
            },
          },
        })
      );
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
        editReply: async () => {},
        channel: {
          send: async () => ({ id: "msg-create" }),
        },
      };
      const drop = await command.button(interaction);

      expect(scheduled).toEqual([drop.id]);
      expect(drop.closeTime).toBe("2026-10-24T18:00:00.000Z");
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("create with a past close time closes immediately and edits the post", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-close-past-"));
    const store = new DropStore({ dataDir });
    const edits = [];
    const clock = createClock(Date.parse("2026-10-24T20:00:00.000Z"));
    const client = channelClient(store, edits);
    client.dropCloser = new DropCloser(client, clock);
    try {
      const draft = seedReadyDraft(store, { closeTime: "2026-10-24T18:00:00.000Z" });
      const command = new Drop(client);
      const privates = [];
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
        editReply: async (payload) => privates.push(payload),
        channel: {
          send: async () => ({ id: "msg-create" }),
        },
      };
      const drop = await command.button(interaction);

      expect(drop.status).toBe("closed");
      expect(store.getDrop(drop.id).status).toBe("closed");
      expect(edits[0].messageId).toBe("msg-create");
      expect(isValidDropV2Payload(edits[0].payload)).toBe(true);
      expect(dropPostFooter(edits[0].payload)).toBe("Locked");
      expect(dropPostButtons(edits[0].payload)[0].disabled).toBe(true);
      expect(isValidDropV2Payload(privates[0])).toBe(true);
      expect(dropPostText(privates[0])).toContain("Drop posted in <#channel-1> and locked");
    } finally {
      client.dropCloser.stop();
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("logs when auto-close cannot find a message edit path", async () => {
    const store = memoryDrops();
    const drop = seedOpenDrop(store, { closeTime: "2026-10-24T18:00:00.000Z" });
    const logger = silentLogger();
    const clock = createClock(Date.parse("2026-10-24T18:00:00.000Z"));
    const closer = new DropCloser(dropClient(store, { logger }), clock);
    const result = await closer.closeDueDrop(drop.id);
    expect(store.getDrop(drop.id).status).toBe("closed");
    expect(result.postUpdated).toBe(false);
    expect(String(logger.errors[0]?.message || logger.errors[0])).toMatch(/no message\.edit path/);
    expect(clock.size).toBe(0);
    closer.stop();
    store.close();
  });

  test("logs when auto-close channel fetch throws and still marks the drop closed", async () => {
    const store = memoryDrops();
    const drop = seedOpenDrop(store, { closeTime: "2026-10-24T18:00:00.000Z" });
    const logger = silentLogger();
    const clock = createClock(Date.parse("2026-10-24T18:00:00.000Z"));
    const closer = new DropCloser(
      dropClient(store, {
        logger,
        channels: {
          cache: { get: () => null },
          fetch: async () => {
            throw new Error("Unknown Channel");
          },
        },
      }),
      { ...clock, postRetryMs: 1_000 }
    );
    const result = await closer.closeDueDrop(drop.id);
    expect(store.getDrop(drop.id).status).toBe("closed");
    expect(result.postUpdated).toBe(false);
    expect(String(logger.errors[0]?.message || logger.errors[0])).toMatch(/Unknown Channel/);
    expect(clock.size).toBe(1);
    closer.stop();
    store.close();
  });

  test("already-closed auto-close still tries to refresh the post", async () => {
    const store = memoryDrops();
    const drop = seedOpenDrop(store, { closeTime: "2026-10-24T18:00:00.000Z" });
    store.setDropStatus(drop.id, "closed");
    const edits = [];
    const closer = new DropCloser(channelClient(store, edits));
    await closer.closeDueDrop(drop.id);
    expect(edits).toHaveLength(1);
    expect(isValidDropV2Payload(edits[0].payload)).toBe(true);
    expect(dropPostFooter(edits[0].payload)).toBe("Locked");
    store.close();
  });

  test("reschedulePending closes overdue drops one after another", async () => {
    const store = memoryDrops();
    seedOpenDrop(store, {
      id: "due-1",
      closeTime: "2026-10-24T17:00:00.000Z",
      messageId: "msg-due-1",
    });
    seedOpenDrop(store, {
      id: "due-2",
      bottleName: "Second",
      closeTime: "2026-10-24T17:30:00.000Z",
      messageId: "msg-due-2",
    });
    const order = [];
    const clock = createClock(Date.parse("2026-10-24T18:00:00.000Z"));
    const client = channelClient(store, []);
    client.channels.cache.get = (id) =>
      id === "channel-1"
        ? {
            messages: {
              edit: async (messageId, payload) => {
                order.push(messageId);
                return payload;
              },
            },
          }
        : undefined;
    const closer = new DropCloser(client, clock);
    await closer.reschedulePending();
    expect(store.getDrop("due-1").status).toBe("closed");
    expect(store.getDrop("due-2").status).toBe("closed");
    expect(order).toEqual(["msg-due-1", "msg-due-2"]);
    closer.stop();
    store.close();
  });

  test("retries a thrown auto-close post edit instead of leaving the post Open", async () => {
    const store = memoryDrops();
    const drop = seedOpenDrop(store, { closeTime: "2026-10-24T18:00:00.000Z" });
    const edits = [];
    let attempts = 0;
    const clock = createClock(Date.parse("2026-10-24T18:00:00.000Z"));
    const client = dropClient(store, {
      channels: {
        cache: {
          get: (id) =>
            id === "channel-1"
              ? {
                  messages: {
                    edit: async (messageId, payload) => {
                      attempts += 1;
                      if (attempts === 1) {
                        throw new Error("429: rate limited");
                      }
                      edits.push({ messageId, payload });
                      return payload;
                    },
                  },
                }
              : undefined,
        },
      },
    });
    const closer = new DropCloser(client, { ...clock, postRetryMs: 1_000 });

    const result = await closer.closeDueDrop(drop.id);
    expect(store.getDrop(drop.id).status).toBe("closed");
    expect(result.postUpdated).toBe(false);
    expect(edits).toHaveLength(0);

    await clock.advance(1_000);
    expect(edits).toHaveLength(1);
    expect(isValidDropV2Payload(edits[0].payload)).toBe(true);
    expect(dropPostFooter(edits[0].payload)).toBe("Locked");
    expect(dropPostButtons(edits[0].payload)[0].disabled).toBe(true);
    closer.stop();
    store.close();
  });

  test("reschedulePending retries later if listing pending closes fails", async () => {
    const store = memoryDrops();
    const due = seedOpenDrop(store, { closeTime: "2026-10-24T17:00:00.000Z" });
    const later = store.createDrop(
      sampleDrop({
        id: "later",
        bottleName: "Later",
        messageId: "msg-later",
        closeTime: "2026-10-24T19:00:00.000Z",
      })
    );
    const edits = [];
    const clock = createClock(Date.parse("2026-10-24T18:00:00.000Z"));
    let listCalls = 0;
    const original = store.listPendingCloses.bind(store);
    store.listPendingCloses = () => {
      listCalls += 1;
      if (listCalls === 1) throw new Error("sqlite busy");
      return original();
    };
    const closer = new DropCloser(channelClient(store, edits), {
      ...clock,
      rescheduleRetryMs: 1_000,
    });

    await expect(closer.reschedulePending()).rejects.toThrow("sqlite busy");
    expect(store.getDrop(due.id).status).toBe("open");
    expect(clock.size).toBe(1);

    await clock.advance(1_000);
    expect(store.getDrop(due.id).status).toBe("closed");
    expect(store.getDrop(later.id).status).toBe("open");
    expect(edits[0].messageId).toBe("msg-drop");
    expect(clock.size).toBe(1);
    closer.stop();
    store.close();
  });

  test("create with a past close time repairs the post via the sent message if auto-close edit fails", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-close-repair-"));
    const store = new DropStore({ dataDir });
    const client = dropClient(store);
    const clock = createClock(Date.parse("2026-10-24T20:00:00.000Z"));
    client.dropCloser = new DropCloser(client, clock);
    try {
      const draft = seedReadyDraft(store, { closeTime: "2026-10-24T18:00:00.000Z" });
      const command = new Drop(client);
      const privates = [];
      let postedPayload;
      const posted = {
        id: "msg-create",
        edit: async (payload) => {
          postedPayload = payload;
          return payload;
        },
      };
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
        editReply: async (payload) => privates.push(payload),
        channel: {
          send: async () => posted,
        },
      };

      const drop = await command.button(interaction);

      expect(drop.status).toBe("closed");
      expect(isValidDropV2Payload(postedPayload)).toBe(true);
      expect(dropPostFooter(postedPayload)).toBe("Locked");
      expect(dropPostButtons(postedPayload)[0].disabled).toBe(true);
      expect(isValidDropV2Payload(privates[0])).toBe(true);
      expect(dropPostText(privates[0])).toContain("Drop posted in <#channel-1> and locked");
    } finally {
      client.dropCloser.stop();
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("create with a past close time does not claim the post stayed updated if both edits fail", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-close-both-fail-"));
    const store = new DropStore({ dataDir });
    const client = dropClient(store);
    const clock = createClock(Date.parse("2026-10-24T20:00:00.000Z"));
    client.dropCloser = new DropCloser(client, clock);
    try {
      const draft = seedReadyDraft(store, { closeTime: "2026-10-24T18:00:00.000Z" });
      const command = new Drop(client);
      const privates = [];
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
        editReply: async (payload) => privates.push(payload),
        channel: {
          send: async () => ({
            id: "msg-create",
            edit: async () => {
              throw new Error("Missing Access");
            },
          }),
        },
      };

      const drop = await command.button(interaction);

      expect(drop.status).toBe("closed");
      expect(isValidDropV2Payload(privates[0])).toBe(true);
      expect(dropPostText(privates[0])).not.toContain("Drop posted in <#channel-1> and locked");
      expect(dropPostText(privates[0])).toMatch(/could not be updated/);
    } finally {
      client.dropCloser.stop();
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe("ready reschedules pending closes", () => {
  test("clientReady asks the drop closer to reschedule", async () => {
    const calls = [];
    const client = {
      logger: silentLogger(),
      application: {
        async fetch() {
          return { owner: { id: "boss" } };
        },
      },
      dropCloser: {
        async reschedulePending() {
          calls.push("reschedule");
        },
      },
    };
    const ready = new Ready(client);
    await ready.run();
    expect(calls).toEqual(["reschedule"]);
    expect(client.appInfo).toEqual({ owner: { id: "boss" } });
  });
});
