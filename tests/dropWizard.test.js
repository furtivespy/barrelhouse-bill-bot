import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MessageFlags } from "discord.js";
import Drop from "../src/commands/slash/drop.js";
import DropStore, {
  DRAFT_TTL_MS,
  DropLimitBelowHeldError,
  SCHEMA_VERSION,
} from "../src/db/drops.js";
import {
  DropImageError,
  MAX_IMAGE_BYTES,
  buildDropImageAttachment,
  detectImageExtension,
  downloadAndValidateImage,
  resolveStoredImagePath,
  saveImageBuffer,
} from "../src/util/dropImages.js";
import { buildDropEmbed } from "../src/util/dropPost.js";
import {
  buildWizardStepPayload,
  editModalCustomId,
  editOpenStepCustomId,
  wizBackCustomId,
  wizCancelCustomId,
  wizEditSelectCustomId,
  wizModalCustomId,
  wizOpenStepCustomId,
  wizPublishCustomId,
  wizRestartCustomId,
  wizResumeCustomId,
} from "../src/util/dropWizard.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64"
);
const TINY_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const TINY_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");
const TINY_WEBP = Buffer.from("RIFF\x12\x00\x00\x00WEBP\x56\x50\x38\x20", "binary");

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

function makeInteraction({
  customId,
  userId = "mod-1",
  mod = true,
  fields = {},
  uploadedFiles = {},
  values = [],
  subcommand = "create",
  options = {},
  sent = [],
  channelEdits = [],
} = {}) {
  const replies = [];
  const editReplies = [];
  const updates = [];
  const modals = [];
  const interaction = {
    customId,
    values,
    guildId: "guild-1",
    channelId: "ch-1",
    user: { id: userId },
    ...modRoleContext(mod),
    deferred: false,
    replied: false,
    replies,
    editReplies,
    updates,
    modals,
    options: {
      getSubcommand: () => subcommand,
      getString: (name) => (name in options ? options[name] : null),
      getInteger: (name) => (name in options ? options[name] : null),
    },
    fields: {
      getTextInputValue: (name) => fields[name] ?? "",
      getUploadedFiles: (name) => uploadedFiles[name] ?? null,
    },
    showModal: async (modal) => {
      interaction.replied = true;
      modals.push(modal);
    },
    deferReply: async () => {
      interaction.deferred = true;
    },
    reply: async (payload) => {
      interaction.replied = true;
      replies.push(payload);
    },
    editReply: async (payload) => {
      editReplies.push(payload);
    },
    update: async (payload) => {
      interaction.replied = true;
      updates.push(payload);
    },
    channel: {
      send: async (payload) => {
        const msg = { id: `msg-${sent.length + 1}`, payload };
        sent.push(msg);
        return msg;
      },
      messages: {
        edit: async (messageId, payload) => {
          channelEdits.push({ messageId, payload });
          return { id: messageId, payload };
        },
      },
    },
  };
  return interaction;
}

function lastReply(interaction) {
  return interaction.editReplies.at(-1) || interaction.updates.at(-1) || interaction.replies.at(-1);
}

function runWorkers(tasks) {
  const workerUrl = new URL("./helpers/dropWizardWorker.js", import.meta.url).href;
  return new Promise((resolve, reject) => {
    const sab = new SharedArrayBuffer(4);
    const gate = new Int32Array(sab);
    const workers = [];
    const results = new Array(tasks.length);
    let readyCount = 0;
    let doneCount = 0;
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      for (const w of workers) w.terminate();
      if (err) reject(err);
      else resolve(results);
    };

    for (let i = 0; i < tasks.length; i += 1) {
      const worker = new Worker(workerUrl);
      workers.push(worker);
      worker.onmessage = (event) => {
        if (event.data.type === "ready") {
          readyCount += 1;
          if (readyCount === tasks.length) {
            Atomics.store(gate, 0, 1);
            Atomics.notify(gate, 0, tasks.length);
          }
        } else if (event.data.type === "done") {
          results[i] = event.data;
          doneCount += 1;
          if (doneCount === tasks.length) finish();
        }
      };
      worker.onerror = (err) => finish(err);
      worker.postMessage({ sab, ...tasks[i] });
    }
  });
}

describe("schema v2 to v3 migration", () => {
  test("migrates v2 database idempotently, preserves rows, and adds image columns and drop_drafts", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-migrate-v3-"));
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
          max_per_person INTEGER,
          close_time TEXT,
          status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'canceled')),
          created_by TEXT NOT NULL
        );
        CREATE TABLE signups (
          drop_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          joined_at TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('allocated', 'waitlist', 'removed')),
          requested_qty INTEGER NOT NULL DEFAULT 1,
          held_qty INTEGER NOT NULL DEFAULT 0,
          pickup_status TEXT NOT NULL CHECK (pickup_status IN ('pending', 'picked_up', 'no_show')),
          removed_by TEXT,
          removed_at TEXT,
          PRIMARY KEY (drop_id, user_id),
          FOREIGN KEY (drop_id) REFERENCES drops(id)
        );
        CREATE TABLE drop_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          drop_id TEXT NOT NULL,
          at TEXT NOT NULL,
          actor_id TEXT,
          actor_kind TEXT NOT NULL CHECK (actor_kind IN ('member', 'mod', 'system')),
          kind TEXT NOT NULL,
          target_user_id TEXT,
          before_json TEXT,
          after_json TEXT,
          FOREIGN KEY (drop_id) REFERENCES drops(id)
        );
        INSERT INTO drops (id, guild_id, channel_id, message_id, bottle_name, bottle_limit, max_per_person, status, created_by)
        VALUES ('v2-drop', 'guild-1', 'ch-1', 'msg-1', 'Legacy Weller', 5, 2, 'open', 'mod-1');
        PRAGMA user_version = 2;
      `);
      raw.close();

      const store1 = new DropStore({ dataDir });
      expect(store1.db.query("PRAGMA user_version").get().user_version).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBe(3);
      const legacy = store1.getDrop("v2-drop");
      expect(legacy).toMatchObject({
        id: "v2-drop",
        bottleName: "Legacy Weller",
        imagePath: null,
        imageName: null,
      });
      // Legacy drop without image renders without image URL
      expect(buildDropEmbed(legacy).toJSON().image).toBeUndefined();
      store1.close();

      // Reopen is idempotent
      const store2 = new DropStore({ dataDir });
      expect(store2.db.query("PRAGMA user_version").get().user_version).toBe(3);
      expect(store2.getDrop("v2-drop").bottleName).toBe("Legacy Weller");
      store2.close();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe("drop image validation and storage", () => {
  test("detects PNG, JPG, GIF, and WebP magic bytes and rejects non-images", () => {
    expect(detectImageExtension(TINY_PNG)).toBe("png");
    expect(detectImageExtension(TINY_JPG)).toBe("jpg");
    expect(detectImageExtension(TINY_GIF)).toBe("gif");
    expect(detectImageExtension(TINY_WEBP)).toBe("webp");
    expect(detectImageExtension(Buffer.from("<html>not an image</html>"))).toBeNull();
  });

  test("rejects non-image responses, oversized files, and disallowed URLs", async () => {
    const htmlFetch = async () => new Response("<html>hello</html>", { status: 200 });
    await expect(
      downloadAndValidateImage("https://cdn.example.com/fake.png", { fetchImpl: htmlFetch })
    ).rejects.toThrow(DropImageError);

    const hugeFetch = async () =>
      new Response(TINY_PNG, {
        status: 200,
        headers: { "content-length": String(MAX_IMAGE_BYTES + 1) },
      });
    await expect(
      downloadAndValidateImage("https://cdn.example.com/huge.png", { fetchImpl: hugeFetch })
    ).rejects.toThrow(/8 MB/);

    await expect(downloadAndValidateImage("http://127.0.0.1/secret.png")).rejects.toThrow(
      /not allowed/
    );
    await expect(downloadAndValidateImage("ftp://example.com/a.png")).rejects.toThrow(/http/);
  });

  test("stores image in dataDir/drop-images and survives store restart", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-img-restart-"));
    try {
      const store1 = new DropStore({ dataDir });
      const saved = saveImageBuffer(dataDir, "drop-img-1", TINY_PNG, "png");
      const drop = store1.createDrop({
        id: "drop-img-1",
        guildId: "guild-1",
        channelId: "ch-1",
        bottleName: "Stagg Jr",
        imagePath: saved.imagePath,
        imageName: saved.imageName,
        createdBy: "mod-1",
      });
      store1.close();

      // Simulate restart with fresh DropStore
      const store2 = new DropStore({ dataDir });
      const reloaded = store2.getDrop(drop.id);
      expect(reloaded.imagePath).toBe("drop-images/drop-img-1.png");
      expect(reloaded.imageName).toBe("drop-img-1.png");
      const attachment = buildDropImageAttachment(store2.dataDir, reloaded);
      expect(attachment).not.toBeNull();
      expect(attachment.name).toBe("drop-img-1.png");
      store2.close();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe("drop setup wizard end-to-end", () => {
  test("walks through Basics -> Picture -> Pickup -> Counts -> Preview -> Publish, and enforces ownership/cancel/resume", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-wizard-e2e-"));
    const store = new DropStore({ dataDir });
    const sent = [];
    const client = {
      logger: silentLogger(),
      drops: store,
      config: { timezone: "America/New_York" },
      fetchImpl: async () => new Response(TINY_PNG, { status: 200 }),
    };
    const command = new Drop(client);

    try {
      // 1. /drop create with no options opens Basics modal and posts nothing publicly
      const start = makeInteraction({ subcommand: "create", options: {} });
      const draft = await command.execute(start);
      expect(draft.step).toBe("basics");
      expect(start.modals).toHaveLength(1);
      expect(start.modals[0].toJSON().custom_id).toBe(wizModalCustomId("basics", draft.id));
      expect(sent).toHaveLength(0);

      // 2. Another mod cannot continue or publish this draft
      const otherMod = makeInteraction({
        customId: wizResumeCustomId(draft.id),
        userId: "mod-2",
      });
      await command.button(otherMod);
      expect(lastReply(otherMod).content).toContain("Only the mod who started this draft");

      // 3. Running /drop create again while draft exists offers Resume draft / Start over
      const secondCreate = makeInteraction({ subcommand: "create", options: {} });
      await command.execute(secondCreate);
      const resumeButtons = lastReply(secondCreate).components[0].toJSON().components;
      expect(resumeButtons.map((b) => b.label)).toEqual(["Resume draft", "Start over"]);

      // 4. Submit Basics modal
      const basicsModal = makeInteraction({
        customId: wizModalCustomId("basics", draft.id),
        fields: {
          bottle_name: "Blanton's Gold",
          description: "Rich caramel, honey, and baking spice.",
          price: "$129.99",
        },
      });
      await command.modal(basicsModal);
      expect(store.getDraft(draft.id).step).toBe("picture");

      // 5. Submit Picture modal (uploaded file)
      const pictureModal = makeInteraction({
        customId: wizModalCustomId("picture", draft.id),
        uploadedFiles: {
          image_file: [{ url: "https://cdn.example.com/blantons.png", size: TINY_PNG.length }],
        },
      });
      await command.modal(pictureModal);
      const afterPic = store.getDraft(draft.id);
      expect(afterPic.step).toBe("pickup");
      expect(afterPic.imagePath).toMatch(/^drop-images\/draft-/);
      expect(fs.existsSync(resolveStoredImagePath(dataDir, afterPic.imagePath))).toBe(true);

      // 6. Submit Pickup modal with a past close time -> still allowed, warns on Preview
      const pickupModal = makeInteraction({
        customId: wizModalCustomId("pickup", draft.id),
        fields: {
          location: "Liquor Barn New Circle",
          close_time: "2020-01-01 12:00",
        },
      });
      await command.modal(pickupModal);
      expect(store.getDraft(draft.id).step).toBe("counts");

      // 7. Submit Counts modal -> reaches Preview with Publish enabled and past close time warning
      const countsModal = makeInteraction({
        customId: wizModalCustomId("counts", draft.id),
        fields: {
          bottle_limit: "10",
          max_per_person: "2",
        },
      });
      await command.modal(countsModal);
      const previewDraft = store.getDraft(draft.id);
      expect(previewDraft.step).toBe("preview");

      const previewReply = lastReply(countsModal);
      expect(previewReply.content).toContain("close time is already in the past");
      expect(previewReply.files).toHaveLength(1);
      const previewEmbed = previewReply.embeds[0].toJSON();
      expect(previewEmbed.title).toBe("Blanton's Gold");
      expect(previewEmbed.image.url).toBe(`attachment://${previewDraft.fields.imageName}`);
      expect(previewEmbed.fields).toEqual(
        expect.arrayContaining([
          { name: "Pickup location", value: "Liquor Barn New Circle", inline: true },
          { name: "Limit", value: "10", inline: true },
          { name: "Max per person", value: "2", inline: true },
        ])
      );
      // Row 1: disabled member preview buttons; Row 2: Publish (enabled), Back, Cancel; Row 3: Edit select
      expect(previewReply.components).toHaveLength(3);
      const publishBtn = previewReply.components[1].toJSON().components[0];
      expect(publishBtn.label).toBe("Publish");
      expect(publishBtn.disabled).toBe(false);

      // 8. Back navigates back to counts; Edit select opens pickup modal to fix close time
      const backBtn = makeInteraction({ customId: wizBackCustomId(draft.id) });
      await command.button(backBtn);
      expect(store.getDraft(draft.id).step).toBe("counts");

      const editSelect = makeInteraction({
        customId: wizEditSelectCustomId(draft.id),
        values: ["pickup"],
      });
      await command.selectMenu(editSelect);
      expect(editSelect.modals).toHaveLength(1);
      expect(editSelect.modals[0].toJSON().custom_id).toBe(wizModalCustomId("pickup", draft.id));

      // Clear past close time so drop stays open on Publish
      const fixPickup = makeInteraction({
        customId: wizModalCustomId("pickup", draft.id),
        fields: { location: "Liquor Barn New Circle", close_time: "" },
      });
      await command.modal(fixPickup);
      expect(store.getDraft(draft.id).step).toBe("preview");

      // 9. Publish posts to channel with image attached, saves drop, deletes draft, returns link
      const publishBtnInt = makeInteraction({ customId: wizPublishCustomId(draft.id), sent });
      const drop = await command.button(publishBtnInt);
      expect(drop.status).toBe("open");
      expect(drop.imagePath).toBe(`drop-images/${drop.id}.png`);
      expect(fs.existsSync(resolveStoredImagePath(dataDir, drop.imagePath))).toBe(true);
      expect(store.getDraft(draft.id)).toBeUndefined();
      expect(sent).toHaveLength(1);
      expect(sent[0].payload.files).toHaveLength(1);
      expect(lastReply(publishBtnInt).content).toContain(
        `https://discord.com/channels/guild-1/ch-1/${sent[0].id}`
      );
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("Cancel deletes the draft and its saved image file; drafts expire after 24 hours", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-wizard-cancel-"));
    const store = new DropStore({ dataDir });
    const command = new Drop({ logger: silentLogger(), drops: store, config: {} });

    try {
      const saved = saveImageBuffer(dataDir, "draft-cancel-1", TINY_PNG, "png");
      const draft = store.saveDraft({
        guildId: "guild-1",
        modId: "mod-1",
        step: "pickup",
        imagePath: saved.imagePath,
        fields: { bottleName: "Eagle Rare", description: "Sweet oak", imageName: saved.imageName },
      });
      const absPath = resolveStoredImagePath(dataDir, saved.imagePath);
      expect(fs.existsSync(absPath)).toBe(true);

      // Publish button is disabled on incomplete draft preview
      const incompletePreview = buildWizardStepPayload(
        { ...draft, step: "preview" },
        { dataDir }
      );
      expect(incompletePreview.components[1].toJSON().components[0].disabled).toBe(true);

      const cancelInt = makeInteraction({ customId: wizCancelCustomId(draft.id) });
      await command.button(cancelInt);
      expect(store.getDraft(draft.id)).toBeUndefined();
      expect(fs.existsSync(absPath)).toBe(false);
      expect(lastReply(cancelInt).content).toBe("Drop setup canceled.");

      // 24h expiration
      const oldTime = new Date(Date.now() - DRAFT_TTL_MS - 1000);
      const oldDraft = store.saveDraft({
        guildId: "guild-1",
        modId: "mod-1",
        step: "basics",
        fields: { bottleName: "Old Draft" },
        now: oldTime,
      });
      expect(store.getActiveDraft("guild-1", "mod-1")).toBeUndefined();
      expect(store.getDraft(oldDraft.id)).toBeUndefined();

      // Start over deletes old draft + image and opens Basics modal
      const saved2 = saveImageBuffer(dataDir, "draft-restart-1", TINY_PNG, "png");
      const draft2 = store.saveDraft({
        guildId: "guild-1",
        modId: "mod-1",
        step: "pickup",
        imagePath: saved2.imagePath,
        fields: { bottleName: "Old Bottle", imageName: saved2.imageName },
      });
      const restartInt = makeInteraction({ customId: wizRestartCustomId(draft2.id) });
      const fresh = await command.button(restartInt);
      expect(fresh.id).not.toBe(draft2.id);
      expect(fs.existsSync(resolveStoredImagePath(dataDir, saved2.imagePath))).toBe(false);
      expect(restartInt.modals[0].toJSON().custom_id).toBe(wizModalCustomId("basics", fresh.id));
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe("/drop edit", () => {
  test("edits open drop fields, enforces held-bottle floor, maxPerPerson rule, closed/canceled refusal, and writes drop_events", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-edit-test-"));
    const store = new DropStore({ dataDir });
    const channelEdits = [];
    const client = {
      logger: silentLogger(),
      drops: store,
      config: { timezone: "America/New_York" },
      fetchImpl: async () => new Response(TINY_JPG, { status: 200 }),
    };
    const command = new Drop(client);

    try {
      const saved = saveImageBuffer(dataDir, "drop-edit-1", TINY_PNG, "png");
      const drop = store.createDrop({
        id: "drop-edit-1",
        guildId: "guild-1",
        channelId: "ch-1",
        messageId: "msg-1",
        bottleName: "Weller Special Reserve",
        description: "Original description",
        price: "$39.99",
        location: "Store A",
        bottleLimit: 5,
        maxPerPerson: 2,
        imagePath: saved.imagePath,
        imageName: saved.imageName,
        createdBy: "mod-1",
      });

      // /drop edit opens private edit view
      const editCmd = makeInteraction({ subcommand: "edit" });
      await command.execute(editCmd);
      expect(lastReply(editCmd).embeds[0].toJSON().title).toBe("Weller Special Reserve");
      expect(lastReply(editCmd).components[0].toJSON().components.map((b) => b.label)).toEqual([
        "Edit Basics",
        "Edit Picture",
        "Edit Pickup",
        "Edit Counts",
      ]);

      // Before any sign-ups, maxPerPerson CAN be changed
      const countsBefore = makeInteraction({
        customId: editModalCustomId("counts", drop.id),
        fields: { bottle_limit: "4", max_per_person: "3" },
        channelEdits,
      });
      await command.modal(countsBefore);
      expect(store.getDrop(drop.id).maxPerPerson).toBe(3);
      expect(store.getDrop(drop.id).bottleLimit).toBe(4);

      // Members sign up: 3 bottles held by u1, 1 by u2 (4 held total, 2 waiting for u2)
      store.joinSignup(drop.id, "u1", { quantity: 3 });
      store.joinSignup(drop.id, "u2", { quantity: 3 });

      // Lowering total below 4 held is refused with count
      const lowerTooFar = makeInteraction({
        customId: editModalCustomId("counts", drop.id),
        fields: { bottle_limit: "3", max_per_person: "3" },
        channelEdits,
      });
      await command.modal(lowerTooFar);
      expect(lastReply(lowerTooFar).content).toContain("4 bottles are currently held");
      expect(store.getDrop(drop.id).bottleLimit).toBe(4);

      // Changing maxPerPerson after someone signed up is refused
      const changeMaxAfter = makeInteraction({
        customId: editModalCustomId("counts", drop.id),
        fields: { bottle_limit: "4", max_per_person: "2" },
        channelEdits,
      });
      await command.modal(changeMaxAfter);
      expect(lastReply(changeMaxAfter).content).toContain(
        "Max per person can only be changed before anyone has signed up"
      );

      // Raising total from 4 to 6 redistributes the 2 free bottles to u2
      const raiseTotal = makeInteraction({
        customId: editModalCustomId("counts", drop.id),
        fields: { bottle_limit: "6", max_per_person: "3" },
        channelEdits,
      });
      await command.modal(raiseTotal);
      expect(store.getDrop(drop.id).bottleLimit).toBe(6);
      expect(store.getSignup(drop.id, "u2").heldQty).toBe(3);

      // Picture edit replaces image on post and deletes old file
      const oldImgAbs = resolveStoredImagePath(dataDir, saved.imagePath);
      const editPic = makeInteraction({
        customId: editModalCustomId("picture", drop.id),
        fields: { image_url: "https://cdn.example.com/new.jpg" },
        channelEdits,
      });
      await command.modal(editPic);
      const afterPicDrop = store.getDrop(drop.id);
      expect(afterPicDrop.imagePath).not.toBe(saved.imagePath);
      expect(afterPicDrop.imagePath).toMatch(/\.jpg$/);
      expect(fs.existsSync(oldImgAbs)).toBe(false);
      expect(fs.existsSync(resolveStoredImagePath(dataDir, afterPicDrop.imagePath))).toBe(true);
      expect(channelEdits.at(-1).payload.files).toHaveLength(1);
      expect(channelEdits.at(-1).payload.attachments).toEqual([]);

      // Audit events recorded
      const modEditEvents = store
        .listDropEvents(drop.id)
        .filter((e) => e.kind === "mod_edit");
      expect(modEditEvents.length).toBeGreaterThanOrEqual(3);

      // Closed drop cannot be edited
      store.setDropStatus(drop.id, "closed");
      const editClosed = makeInteraction({ subcommand: "edit" });
      await command.execute(editClosed);
      expect(lastReply(editClosed).content).toBe("Closed or canceled drops cannot be edited.");

      const editClosedBtn = makeInteraction({ customId: editOpenStepCustomId("basics", drop.id) });
      await command.button(editClosedBtn);
      expect(lastReply(editClosedBtn).content).toBe("Closed or canceled drops cannot be edited.");
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe("wizard and edit concurrency (multi-connection BEGIN IMMEDIATE)", () => {
  test("simultaneous Publish clicks on one draft create exactly one drop", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-pub-race-"));
    const parent = new DropStore({ dataDir });
    try {
      const saved = saveImageBuffer(dataDir, "draft-race", TINY_PNG, "png");
      const draft = parent.saveDraft({
        guildId: "guild-1",
        modId: "mod-1",
        step: "preview",
        imagePath: saved.imagePath,
        fields: {
          bottleName: "Race Bottle",
          description: "Testing concurrent publish.",
          location: "Store 1",
          bottleLimit: 5,
          maxPerPerson: 1,
          imageName: saved.imageName,
        },
      });

      const tasks = Array.from({ length: 8 }, () => ({
        dataDir,
        action: "publishClaim",
        draftId: draft.id,
        guildId: "guild-1",
        modId: "mod-1",
      }));

      const results = await runWorkers(tasks);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(results.filter((r) => r.claimed)).toHaveLength(1);
      expect(results.filter((r) => !r.claimed)).toHaveLength(7);
      expect(parent.listDrops({ guildId: "guild-1" })).toHaveLength(1);
      expect(parent.getDraft(draft.id)).toBeUndefined();
    } finally {
      parent.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 25_000);

  test("/drop edit lowering total racing with sign-ups never leaves held bottles above total", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-edit-race-"));
    const parent = new DropStore({ dataDir });
    try {
      const drop = parent.createDrop({
        guildId: "guild-1",
        channelId: "ch-1",
        bottleName: "Race Edit Bottle",
        bottleLimit: 10,
        maxPerPerson: 1,
        createdBy: "mod-1",
      });

      const tasks = [
        { dataDir, action: "editLimit", dropId: drop.id, bottleLimit: 3, actorId: "mod-1" },
        ...Array.from({ length: 10 }, (_, i) => ({
          dataDir,
          action: "join",
          dropId: drop.id,
          userId: `u-${i}`,
          quantity: 1,
        })),
      ];

      const results = await runWorkers(tasks);
      const editRes = results.find((r) => r.action === "editLimit");
      const finalDrop = parent.getDrop(drop.id);
      const heldBottles = parent.allocatedBottleCount(drop.id);

      expect(heldBottles).toBeLessThanOrEqual(finalDrop.bottleLimit);
      if (editRes.ok) {
        expect(finalDrop.bottleLimit).toBe(3);
        expect(heldBottles).toBe(3);
      } else {
        expect(editRes.name).toBe("DropLimitBelowHeldError");
        expect(finalDrop.bottleLimit).toBe(10);
      }
    } finally {
      parent.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 25_000);
});
