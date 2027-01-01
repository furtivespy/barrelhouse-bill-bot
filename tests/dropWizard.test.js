import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ButtonStyle, ComponentType, MessageFlags } from "discord.js";
import Drop from "../src/commands/slash/drop.js";
import DropStore, {
  DRAFT_TTL_MS,
  DraftPublishingError,
  DropLimitBelowHeldError,
  SCHEMA_VERSION,
} from "../src/db/drops.js";
import {
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  countV2Components,
  countV2TextDisplayChars,
  toPlainComponent,
} from "../src/util/discordV2.js";
import {
  DISCORD_UPLOAD_FILE_TYPES,
  DropImageError,
  MAX_IMAGE_BYTES,
  buildDropImageAttachment,
  detectImageExtension,
  downloadAndValidateImage,
  isBlockedIp,
  resolveStoredImagePath,
  saveImageBuffer,
} from "../src/util/dropImages.js";
import { buildDropContainer, buildDropEmbed } from "../src/util/dropPost.js";
import {
  dropPostButtons,
  dropPostContainer,
  dropPostFooter,
  dropPostMediaUrls,
  dropPostSelectMenus,
  dropPostText,
  isEphemeralPayload,
  isValidDropV2Payload,
  isValidV2Message,
} from "./helpers/dropV2.js";
import {
  buildEditDropPayload,
  buildResumePromptPayload,
  buildStepModal,
  buildWizardCanceledPayload,
  buildWizardPublishConfirmationPayload,
  buildWizardStepPayload,
  editModalCustomId,
  editOpenStepCustomId,
  wizBackCustomId,
  wizCancelCustomId,
  wizEditSelectCustomId,
  wizModalCustomId,
  wizOpenStepCustomId,
  wizPreviewCustomId,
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
        VALUES
          ('v2-drop-1', 'guild-1', 'ch-1', 'msg-1', 'Legacy Weller', 5, 2, 'open', 'mod-1'),
          ('v2-drop-2', 'guild-1', 'ch-1', 'msg-2', 'Legacy Blantons', 3, NULL, 'closed', 'mod-1');
        INSERT INTO signups (drop_id, user_id, joined_at, status, requested_qty, held_qty, pickup_status, removed_by, removed_at)
        VALUES
          ('v2-drop-1', 'u1', '2026-10-24T12:00:00.000Z', 'allocated', 2, 2, 'picked_up', NULL, NULL),
          ('v2-drop-1', 'u2', '2026-10-24T12:00:01.000Z', 'waitlist', 2, 0, 'pending', NULL, NULL),
          ('v2-drop-1', 'u3', '2026-10-24T12:00:02.000Z', 'removed', 1, 0, 'pending', 'mod-1', '2026-10-24T12:05:00.000Z'),
          ('v2-drop-2', 'u4', '2026-10-24T11:00:00.000Z', 'allocated', 1, 1, 'pending', NULL, NULL);
        INSERT INTO drop_events (drop_id, at, actor_id, actor_kind, kind, target_user_id, before_json, after_json)
        VALUES
          ('v2-drop-1', '2026-10-24T12:00:00.000Z', 'u1', 'member', 'signup', 'u1', NULL, '{"status":"allocated","requestedQty":2,"heldQty":2}'),
          ('v2-drop-1', '2026-10-24T12:05:00.000Z', 'mod-1', 'mod', 'mod_remove', 'u3', '{"status":"waitlist","requestedQty":1,"heldQty":0}', '{"status":"removed","requestedQty":1,"heldQty":0}');
        PRAGMA user_version = 2;
      `);
      raw.close();

      const store1 = new DropStore({ dataDir });
      expect(store1.db.query("PRAGMA user_version").get().user_version).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBe(3);
      const legacy1 = store1.getDrop("v2-drop-1");
      const legacy2 = store1.getDrop("v2-drop-2");
      expect(legacy1).toMatchObject({
        id: "v2-drop-1",
        bottleName: "Legacy Weller",
        imagePath: null,
        imageName: null,
      });
      expect(legacy2).toMatchObject({
        id: "v2-drop-2",
        bottleName: "Legacy Blantons",
        maxPerPerson: null,
        status: "closed",
        imagePath: null,
        imageName: null,
      });
      expect(store1.listSignups("v2-drop-1")).toHaveLength(3);
      expect(store1.listSignups("v2-drop-2")).toHaveLength(1);
      expect(store1.listDropEvents("v2-drop-1")).toHaveLength(2);
      // Legacy drop without image renders without image URL
      expect(buildDropEmbed(legacy1).toJSON().image).toBeUndefined();
      store1.close();

      // Reopen is idempotent and preserves all drops, signups, and drop_events
      const store2 = new DropStore({ dataDir });
      expect(store2.db.query("PRAGMA user_version").get().user_version).toBe(3);
      expect(store2.listDrops({ guildId: "guild-1" })).toHaveLength(2);
      expect(store2.getSignup("v2-drop-1", "u1")).toMatchObject({
        status: "allocated",
        requestedQty: 2,
        heldQty: 2,
        pickupStatus: "picked_up",
      });
      expect(store2.getSignup("v2-drop-1", "u3")).toMatchObject({
        status: "removed",
        removedBy: "mod-1",
      });
      expect(store2.listDropEvents("v2-drop-1")).toHaveLength(2);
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
    await expect(downloadAndValidateImage("http://[::ffff:127.0.0.1]/secret.png")).rejects.toThrow(
      /not allowed/
    );
    expect(isBlockedIp("::ffff:7f00:1")).toBe(true);
    expect(isBlockedIp("::ffff:10.0.0.5")).toBe(true);
    expect(isBlockedIp("100.64.0.1")).toBe(true);
    expect(isBlockedIp("93.184.216.34")).toBe(false);
    await expect(downloadAndValidateImage("ftp://example.com/a.png")).rejects.toThrow(/http/);

    // Redirect to private IP is blocked
    const redirectToPrivate = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data" },
      });
    await expect(
      downloadAndValidateImage("https://cdn.example.com/start.png", {
        fetchImpl: redirectToPrivate,
      })
    ).rejects.toThrow(/not allowed/);

    // Redirect loop exceeds max hops
    const redirectLoop = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://cdn.example.com/loop.png" },
      });
    await expect(
      downloadAndValidateImage("https://cdn.example.com/loop.png", {
        fetchImpl: redirectLoop,
      })
    ).rejects.toThrow(/too many redirects/);

    // DNS resolving to private IP is blocked
    await expect(
      downloadAndValidateImage("https://rebind.example.com/a.png", {
        fetchImpl: async () => new Response(TINY_PNG, { status: 200 }),
        dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      })
    ).rejects.toThrow(/not allowed/);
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

      // 3. Running /drop create again while draft exists offers Resume draft / Start over in a private V2 container
      const secondCreate = makeInteraction({ subcommand: "create", options: {} });
      await command.execute(secondCreate);
      const resumeReply = lastReply(secondCreate);
      expect(isValidDropV2Payload(resumeReply)).toBe(true);
      expect(isEphemeralPayload(resumeReply)).toBe(true);
      expect(dropPostButtons(resumeReply).map((b) => b.label)).toEqual([
        "Resume draft",
        "Start over",
      ]);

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
      expect(isValidV2Message(previewReply)).toBe(true);
      expect(previewReply.files).toHaveLength(1);
      // Component 0: banner text with past-close-time warning
      const bannerComp = toPlainComponent(previewReply.components[0]);
      expect(bannerComp.type).toBe(ComponentType.TextDisplay);
      expect(bannerComp.content).toContain("close time is already in the past");
      // Component 1: public V2 drop post container with disabled member buttons
      const previewContainer = toPlainComponent(previewReply.components[1]);
      expect(previewContainer.type).toBe(ComponentType.Container);
      expect(dropPostMediaUrls(previewReply)).toEqual([
        `attachment://${previewDraft.fields.imageName}`,
      ]);
      const previewText = dropPostText(previewReply);
      expect(previewText).toContain("## Blanton's Gold");
      expect(previewText).toContain("**Pickup:** Liquor Barn New Circle");
      expect(previewText).toContain("**Bottles:** 10");
      expect(previewText).toContain("**Max/person:** 2");
      // Member buttons inside preview container are disabled
      const previewMemberButtons = dropPostButtons({ components: [previewContainer] });
      expect(previewMemberButtons.map((b) => b.label)).toEqual([
        "In",
        "Change quantity",
        "Drop out",
      ]);
      expect(previewMemberButtons.every((b) => b.disabled)).toBe(true);
      // Component 2: Publish (enabled), Back, Cancel; Component 3: Edit a step... select
      expect(previewReply.components).toHaveLength(4);
      const wizardActionRow = toPlainComponent(previewReply.components[2]);
      expect(wizardActionRow.components.map((b) => b.label)).toEqual([
        "Publish",
        "Back",
        "Cancel",
      ]);
      expect(wizardActionRow.components[0].disabled).toBe(false);
      expect(dropPostSelectMenus(previewReply)).toHaveLength(1);

      // 8. Back navigates back to counts view (not Preview!), and Preview button returns to Preview
      const backBtn = makeInteraction({ customId: wizBackCustomId(draft.id) });
      await command.button(backBtn);
      expect(store.getDraft(draft.id).step).toBe("counts");
      const backView = lastReply(backBtn);
      expect(isValidDropV2Payload(backView)).toBe(true);
      const backLabels = dropPostButtons(backView).map((b) => b.label);
      expect(backLabels).toEqual(["Continue: Counts", "Back", "Preview", "Cancel"]);
      expect(backLabels).not.toContain("Publish");

      const toPreviewBtn = makeInteraction({ customId: wizPreviewCustomId(draft.id) });
      await command.button(toPreviewBtn);
      expect(store.getDraft(draft.id).step).toBe("preview");
      expect(toPlainComponent(lastReply(toPreviewBtn).components[2]).components[0].label).toBe(
        "Publish"
      );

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

      // 9. Publish posts to channel with image attached, saves drop, deletes draft, returns V2 confirmation with link button
      const publishBtnInt = makeInteraction({ customId: wizPublishCustomId(draft.id), sent });
      const drop = await command.button(publishBtnInt);
      expect(drop.status).toBe("open");
      expect(drop.imagePath).toBe(`drop-images/${drop.id}.png`);
      expect(fs.existsSync(resolveStoredImagePath(dataDir, drop.imagePath))).toBe(true);
      expect(store.getDraft(draft.id)).toBeUndefined();
      expect(sent).toHaveLength(1);
      expect(sent[0].payload.files).toHaveLength(1);
      const publishConfirm = lastReply(publishBtnInt);
      expect(isValidDropV2Payload(publishConfirm)).toBe(true);
      expect(dropPostText(publishConfirm)).toContain("Drop posted in <#ch-1>.");
      expect(dropPostButtons(publishConfirm)).toEqual([
        expect.objectContaining({
          label: "View drop post",
          style: ButtonStyle.Link,
          url: `https://discord.com/channels/guild-1/ch-1/${sent[0].id}`,
        }),
      ]);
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
      expect(isValidV2Message(incompletePreview)).toBe(true);
      expect(toPlainComponent(incompletePreview.components[2]).components[0].disabled).toBe(true);

      const cancelInt = makeInteraction({ customId: wizCancelCustomId(draft.id) });
      await command.button(cancelInt);
      expect(store.getDraft(draft.id)).toBeUndefined();
      expect(fs.existsSync(absPath)).toBe(false);
      const cancelReply = lastReply(cancelInt);
      expect(isValidDropV2Payload(cancelReply)).toBe(true);
      expect(cancelReply.attachments).toEqual([]);
      expect(dropPostButtons(cancelReply)).toEqual([]);
      expect(dropPostSelectMenus(cancelReply)).toEqual([]);
      expect(dropPostMediaUrls(cancelReply)).toEqual([]);
      expect(dropPostText(cancelReply)).toContain("Drop setup canceled.");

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

  test("preserves valid sibling fields on modal validation error, protects publishing lock, and keeps committed post on post-commit error", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-wizard-guards-"));
    const store = new DropStore({ dataDir });
    const command = new Drop({ logger: silentLogger(), drops: store, config: {} });

    try {
      // 1. Validation error in Basics modal preserves valid bottleName and price
      const draft = store.saveDraft({
        guildId: "guild-1",
        modId: "mod-1",
        step: "basics",
        fields: {},
      });
      const badBasics = makeInteraction({
        customId: wizModalCustomId("basics", draft.id),
        fields: {
          bottle_name: "Weller Full Proof",
          description: "   ",
          price: "$59.99",
        },
      });
      await command.modal(badBasics);
      const afterBad = store.getDraft(draft.id);
      expect(afterBad.step).toBe("basics");
      expect(afterBad.fields.bottleName).toBe("Weller Full Proof");
      expect(afterBad.fields.price).toBe("$59.99");
      expect(isValidDropV2Payload(lastReply(badBasics))).toBe(true);
      expect(dropPostText(lastReply(badBasics))).toContain("Description is required");

      // 2. While step === 'publishing', updateDraft, deleteDraft, Back, and Cancel are refused
      const savedImg = saveImageBuffer(dataDir, "draft-lock", TINY_PNG, "png");
      store.updateDraft(draft.id, {
        step: "preview",
        imagePath: savedImg.imagePath,
        fields: {
          bottleName: "Weller Full Proof",
          description: "Bold wheat and vanilla.",
          location: "Store A",
          bottleLimit: 5,
          maxPerPerson: 1,
          imageName: savedImg.imageName,
        },
      });
      const claim = store.claimDraftForPublish(draft.id, { guildId: "guild-1", modId: "mod-1" });
      expect(claim.claimed).toBe(true);
      expect(() => store.updateDraft(draft.id, { step: "counts" })).toThrow(DraftPublishingError);
      expect(() => store.deleteDraft(draft.id)).toThrow(DraftPublishingError);

      const backWhilePub = makeInteraction({ customId: wizBackCustomId(draft.id) });
      await command.button(backWhilePub);
      expect(lastReply(backWhilePub).content).toContain("currently being published");

      const cancelWhilePub = makeInteraction({ customId: wizCancelCustomId(draft.id) });
      await command.button(cancelWhilePub);
      expect(lastReply(cancelWhilePub).content).toContain("currently being published");
      expect(store.getDraft(draft.id).step).toBe("publishing");

      // 3. Post-commit error (dropCloser.schedule throws) does NOT delete committed post or image
      store.releaseDraftPublishClaim(draft.id, "preview");
      let deletedPost = false;
      const clientWithBadCloser = {
        logger: silentLogger(),
        drops: store,
        config: {},
        dropCloser: {
          schedule: async () => {
            throw new Error("scheduler hiccup");
          },
        },
      };
      const cmdWithBadCloser = new Drop(clientWithBadCloser);
      const pubInt = makeInteraction({ customId: wizPublishCustomId(draft.id) });
      pubInt.channel.send = async () => ({
        id: "msg-committed",
        delete: async () => {
          deletedPost = true;
        },
      });
      const publishedDrop = await cmdWithBadCloser.button(pubInt);
      expect(publishedDrop.id).toBeTruthy();
      expect(deletedPost).toBe(false);
      expect(store.getDrop(publishedDrop.id).messageId).toBe("msg-committed");
      expect(fs.existsSync(resolveStoredImagePath(dataDir, publishedDrop.imagePath))).toBe(true);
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

      // /drop edit opens private V2 edit container
      const editCmd = makeInteraction({ subcommand: "edit" });
      await command.execute(editCmd);
      const editReply = lastReply(editCmd);
      expect(isValidDropV2Payload(editReply)).toBe(true);
      expect(isEphemeralPayload(editReply)).toBe(true);
      expect(dropPostText(editReply)).toContain("## Weller Special Reserve");
      expect(dropPostMediaUrls(editReply)).toEqual([`attachment://${saved.imageName}`]);
      expect(dropPostButtons(editReply).map((b) => b.label)).toEqual([
        "Edit Basics",
        "Edit Picture",
        "Edit Pickup",
        "Edit Counts",
      ]);

      // Clicking each edit button opens the corresponding prefilled modal
      for (const step of ["basics", "picture", "pickup", "counts"]) {
        const btnInt = makeInteraction({ customId: editOpenStepCustomId(step, drop.id) });
        await command.button(btnInt);
        expect(btnInt.modals).toHaveLength(1);
        expect(btnInt.modals[0].toJSON().custom_id).toBe(editModalCustomId(step, drop.id));
      }

      // Non-mod is denied /drop edit and edit buttons
      const nonModEdit = makeInteraction({ subcommand: "edit", userId: "u1", mod: false });
      await command.execute(nonModEdit);
      expect(isValidDropV2Payload(lastReply(nonModEdit))).toBe(true);
      expect(isEphemeralPayload(lastReply(nonModEdit))).toBe(true);
      expect(dropPostText(lastReply(nonModEdit))).toContain("Moderator");

      const nonModBtn = makeInteraction({
        customId: editOpenStepCustomId("basics", drop.id),
        userId: "u1",
        mod: false,
      });
      await command.button(nonModBtn);
      expect(isValidDropV2Payload(lastReply(nonModBtn))).toBe(true);
      expect(nonModBtn.modals).toHaveLength(0);

      // Before any sign-ups, maxPerPerson CAN be changed
      const countsBefore = makeInteraction({
        customId: editModalCustomId("counts", drop.id),
        fields: { bottle_limit: "4", max_per_person: "3" },
        channelEdits,
      });
      await command.modal(countsBefore);
      expect(store.getDrop(drop.id).maxPerPerson).toBe(3);
      expect(store.getDrop(drop.id).bottleLimit).toBe(4);
      const countsBeforeReply = lastReply(countsBefore);
      expect(isValidDropV2Payload(countsBeforeReply)).toBe(true);
      expect(toPlainComponent(dropPostContainer(countsBeforeReply).components[0]).content).toBe(
        "Drop updated."
      );
      // Non-picture edit updates V2 post in place and keeps existing attachment reference without re-uploading
      expect(isValidDropV2Payload(channelEdits.at(-1).payload)).toBe(true);
      expect(dropPostMediaUrls(channelEdits.at(-1).payload)).toEqual([
        `attachment://${saved.imageName}`,
      ]);
      expect(channelEdits.at(-1).payload.files).toBeUndefined();
      expect(channelEdits.at(-1).payload.attachments).toBeUndefined();

      // Members sign up: 3 bottles held by u1, 1 by u2 (4 held total, 2 waiting for u2)
      store.joinSignup(drop.id, "u1", { quantity: 3 });
      store.joinSignup(drop.id, "u2", { quantity: 3 });

      // Lowering total below 4 held is refused with count at the top of the V2 container
      const lowerTooFar = makeInteraction({
        customId: editModalCustomId("counts", drop.id),
        fields: { bottle_limit: "3", max_per_person: "3" },
        channelEdits,
      });
      await command.modal(lowerTooFar);
      const lowerTooFarReply = lastReply(lowerTooFar);
      expect(isValidDropV2Payload(lowerTooFarReply)).toBe(true);
      expect(
        toPlainComponent(dropPostContainer(lowerTooFarReply).components[0]).content
      ).toContain("4 bottles are currently held");
      expect(store.getDrop(drop.id).bottleLimit).toBe(4);

      // Changing maxPerPerson after someone signed up is refused at the top of the V2 container
      const changeMaxAfter = makeInteraction({
        customId: editModalCustomId("counts", drop.id),
        fields: { bottle_limit: "4", max_per_person: "2" },
        channelEdits,
      });
      await command.modal(changeMaxAfter);
      const changeMaxAfterReply = lastReply(changeMaxAfter);
      expect(isValidDropV2Payload(changeMaxAfterReply)).toBe(true);
      expect(
        toPlainComponent(dropPostContainer(changeMaxAfterReply).components[0]).content
      ).toContain("Max per person can only be changed before anyone has signed up");

      // Raising total from 4 to 6 redistributes the 2 free bottles to u2
      const raiseTotal = makeInteraction({
        customId: editModalCustomId("counts", drop.id),
        fields: { bottle_limit: "6", max_per_person: "3" },
        channelEdits,
      });
      await command.modal(raiseTotal);
      expect(store.getDrop(drop.id).bottleLimit).toBe(6);
      expect(store.getSignup(drop.id, "u2").heldQty).toBe(3);
      expect(isValidDropV2Payload(lastReply(raiseTotal))).toBe(true);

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
      expect(isValidDropV2Payload(channelEdits.at(-1).payload)).toBe(true);
      expect(dropPostMediaUrls(channelEdits.at(-1).payload)).toEqual([
        `attachment://${afterPicDrop.imageName}`,
      ]);
      const editPicReply = lastReply(editPic);
      expect(isValidDropV2Payload(editPicReply)).toBe(true);
      expect(dropPostMediaUrls(editPicReply)).toEqual([
        `attachment://${afterPicDrop.imageName}`,
      ]);

      // Audit events recorded
      const modEditEvents = store
        .listDropEvents(drop.id)
        .filter((e) => e.kind === "mod_edit");
      expect(modEditEvents.length).toBeGreaterThanOrEqual(3);

      // Closed (locked) and canceled drops cannot be edited
      store.setDropStatus(drop.id, "closed");
      const editClosed = makeInteraction({ subcommand: "edit" });
      await command.execute(editClosed);
      expect(lastReply(editClosed).content).toBe("Locked or canceled drops cannot be edited.");

      const editClosedBtn = makeInteraction({ customId: editOpenStepCustomId("basics", drop.id) });
      await command.button(editClosedBtn);
      expect(lastReply(editClosedBtn).content).toBe("Locked or canceled drops cannot be edited.");

      const canceledDrop = store.createDrop({
        id: "drop-canceled-edit",
        guildId: "guild-1",
        channelId: "ch-1",
        messageId: "msg-canceled",
        bottleName: "Canceled Bottle",
        bottleLimit: 2,
        maxPerPerson: 1,
        createdBy: "mod-1",
      });
      store.setDropStatus(canceledDrop.id, "canceled");
      const editCanceled = makeInteraction({
        subcommand: "edit",
        options: { drop: canceledDrop.id },
      });
      await command.execute(editCanceled);
      expect(lastReply(editCanceled).content).toBe("Locked or canceled drops cannot be edited.");

      // Legacy drop (maxPerPerson: null) with active sign-ups CAN raise bottleLimit via Counts edit
      const legacyDrop = store.createDrop({
        id: "drop-legacy-edit",
        guildId: "guild-1",
        channelId: "ch-1",
        messageId: "msg-legacy",
        bottleName: "Legacy Drop",
        bottleLimit: 2,
        maxPerPerson: null,
        createdBy: "mod-1",
      });
      store.joinSignup(legacyDrop.id, "u1");
      store.joinSignup(legacyDrop.id, "u2");
      store.joinSignup(legacyDrop.id, "u3");
      const editLegacyCounts = makeInteraction({
        customId: editModalCustomId("counts", legacyDrop.id),
        fields: { bottle_limit: "3", max_per_person: "1" },
        channelEdits,
      });
      await command.modal(editLegacyCounts);
      expect(store.getDrop(legacyDrop.id).bottleLimit).toBe(3);
      expect(store.getDrop(legacyDrop.id).maxPerPerson).toBeNull();
      expect(store.getSignup(legacyDrop.id, "u3").status).toBe("allocated");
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

describe("wizard Components V2 views", () => {
  test("resume prompt renders a V2 container with Resume draft and Start over inside", () => {
    const payload = buildResumePromptPayload({
      id: "draft-resume-1",
      step: "pickup",
      fields: { bottleName: "Weller Antique 107" },
    });

    expect(isValidDropV2Payload(payload)).toBe(true);
    const text = dropPostText(payload);
    expect(text).toContain("Weller Antique 107");
    expect(text).toContain("Pickup details");
    const buttons = dropPostButtons(payload);
    expect(buttons.map((b) => b.label)).toEqual(["Resume draft", "Start over"]);
    expect(buttons.map((b) => b.custom_id)).toEqual([
      wizResumeCustomId("draft-resume-1"),
      wizRestartCustomId("draft-resume-1"),
    ]);
  });

  test("progress view highlights current step, renders completed steps, picture gallery, top alerts, footer, and respects limits", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-wiz-v2-progress-"));
    try {
      const saved = saveImageBuffer(dataDir, "draft-prog", TINY_PNG, "png");
      const draft = {
        id: "draft-prog",
        step: "pickup",
        imagePath: saved.imagePath,
        fields: {
          bottleName: "Stagg Jr",
          description: "Dark cherry and charred oak.",
          price: "$64.99",
          closeTime: "2020-01-01T12:00:00.000Z",
          imageName: saved.imageName,
        },
      };

      const payload = buildWizardStepPayload(draft, {
        dataDir,
        error: "Pickup location is required.",
        now: Date.parse("2026-10-24T12:00:00.000Z"),
      });

      expect(isValidDropV2Payload(payload)).toBe(true);
      expect(payload.files).toHaveLength(1);
      expect(dropPostMediaUrls(payload)).toEqual([`attachment://${saved.imageName}`]);

      // Error and past-close-time warning appear in the first component at the top of the container
      const container = dropPostContainer(payload);
      const firstChild = toPlainComponent(container.components[0]);
      expect(firstChild.type).toBe(ComponentType.TextDisplay);
      expect(firstChild.content).toContain("Pickup location is required.");
      expect(firstChild.content).toContain("close time is already in the past");

      const text = dropPostText(payload);
      expect(text).toContain("✅ **1. Basics**");
      expect(text).toContain("✅ **2. Picture**");
      expect(text).toContain("▶ **3. Pickup details** *(current)*");
      expect(text).toContain("⬜ **4. Counts**");
      expect(dropPostFooter(payload)).toContain("Still needed: pickup location");

      // Missing on-disk image omits MediaGallery instead of emitting broken attachment://
      const missingImgPayload = buildWizardStepPayload(
        {
          ...draft,
          imagePath: "drop-images/missing.png",
          fields: { ...draft.fields, imageName: "missing.png" },
        },
        { dataDir }
      );
      expect(isValidDropV2Payload(missingImgPayload)).toBe(true);
      expect(missingImgPayload.files).toBeUndefined();
      expect(dropPostMediaUrls(missingImgPayload)).toEqual([]);

      // Oversized description is truncated to stay within 4,000 text chars and 40 components
      const hugePayload = buildWizardStepPayload(
        {
          ...draft,
          fields: { ...draft.fields, description: "a".repeat(5000) },
        },
        { dataDir, error: "Validation error" }
      );
      expect(isValidDropV2Payload(hugePayload)).toBe(true);
      expect(countV2Components(hugePayload.components)).toBeLessThanOrEqual(MAX_V2_COMPONENTS);
      expect(countV2TextDisplayChars(hugePayload.components)).toBeLessThanOrEqual(
        MAX_V2_TEXT_CHARS
      );
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("preview container matches the public V2 drop post renderer with disabled member buttons and respects limits", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-wiz-v2-preview-"));
    try {
      const saved = saveImageBuffer(dataDir, "draft-prev", TINY_PNG, "png");
      const draft = {
        id: "draft-prev",
        step: "preview",
        imagePath: saved.imagePath,
        fields: {
          bottleName: "EH Taylor Barrel Proof",
          description: "Uncut, unfiltered bourbon.",
          price: "$79.99",
          location: "Liquor Barn",
          bottleLimit: 8,
          maxPerPerson: 2,
          closeTime: "2026-12-01T18:00:00.000Z",
          imageName: saved.imageName,
        },
      };

      const previewPayload = buildWizardStepPayload(draft, {
        dataDir,
        now: Date.parse("2026-10-24T12:00:00.000Z"),
      });
      expect(isValidV2Message(previewPayload)).toBe(true);

      const expectedPublicContainer = buildDropContainer(
        {
          id: draft.id,
          bottleName: draft.fields.bottleName,
          description: draft.fields.description,
          price: draft.fields.price,
          location: draft.fields.location,
          bottleLimit: draft.fields.bottleLimit,
          maxPerPerson: draft.fields.maxPerPerson,
          closeTime: draft.fields.closeTime,
          imagePath: draft.imagePath,
          imageName: saved.imageName,
          status: "open",
        },
        {
          allocated: 0,
          waitlisted: 0,
          allocatedBottles: 0,
          bottleLimit: 8,
          maxPerPerson: 2,
        },
        { disableActions: true }
      ).toJSON();

      // Preview's drop container matches public V2 renderer identically
      expect(toPlainComponent(previewPayload.components[1])).toEqual(expectedPublicContainer);

      // Oversized description still stays within 4,000 text chars across banner + preview
      const hugePreview = buildWizardStepPayload(
        {
          ...draft,
          fields: { ...draft.fields, description: "b".repeat(5000) },
        },
        { dataDir, error: "Error banner" }
      );
      expect(isValidV2Message(hugePreview)).toBe(true);
      expect(countV2Components(hugePreview.components)).toBeLessThanOrEqual(MAX_V2_COMPONENTS);
      expect(countV2TextDisplayChars(hugePreview.components)).toBeLessThanOrEqual(
        MAX_V2_TEXT_CHARS
      );
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("buildEditDropPayload renders V2 SectionBuilder rows, top notices/errors, image handling, and respects V2 limits", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-edit-v2-"));
    try {
      const saved = saveImageBuffer(dataDir, "drop-edit-v2", TINY_PNG, "png");
      const drop = {
        id: "drop-edit-v2",
        bottleName: "EH Taylor Small Batch",
        description: "Caramel corn, butterscotch, and licorice.",
        price: "$54.99",
        location: "Liquor Barn Hamburg",
        bottleLimit: 12,
        maxPerPerson: 2,
        closeTime: "2026-12-01T18:00:00.000Z",
        imagePath: saved.imagePath,
        imageName: saved.imageName,
        status: "open",
      };
      const counts = {
        allocated: 2,
        waitlisted: 1,
        allocatedBottles: 3,
        bottleLimit: 12,
        maxPerPerson: 2,
      };

      const payload = buildEditDropPayload(drop, counts, {
        dataDir,
        notice: "Drop updated.",
        error: "Could not lower count.",
      });

      expect(isValidDropV2Payload(payload)).toBe(true);
      expect(payload.files).toHaveLength(1);
      expect(payload.attachments).toEqual([]);
      expect(dropPostMediaUrls(payload)).toEqual([`attachment://${saved.imageName}`]);

      // Notice and error appear together in the first TextDisplay at the top of the container
      const container = dropPostContainer(payload);
      const firstChild = toPlainComponent(container.components[0]);
      expect(firstChild.type).toBe(ComponentType.TextDisplay);
      expect(firstChild.content).toContain("❌ Could not lower count.");
      expect(firstChild.content).toContain("Drop updated.");

      // Four SectionBuilder rows for Basics, Picture, Pickup, and Counts with edit button accessories
      const sections = container.components
        .map(toPlainComponent)
        .filter((c) => c.type === ComponentType.Section);
      expect(sections).toHaveLength(4);
      expect(sections.map((s) => s.accessory?.label)).toEqual([
        "Edit Basics",
        "Edit Picture",
        "Edit Pickup",
        "Edit Counts",
      ]);
      expect(sections.map((s) => s.accessory?.custom_id)).toEqual([
        editOpenStepCustomId("basics", drop.id),
        editOpenStepCustomId("picture", drop.id),
        editOpenStepCustomId("pickup", drop.id),
        editOpenStepCustomId("counts", drop.id),
      ]);

      const text = dropPostText(payload);
      expect(text).toContain("## EH Taylor Small Batch");
      expect(text).toContain("Caramel corn, butterscotch, and licorice.");
      expect(text).toContain("$54.99");
      expect(text).toContain("Liquor Barn Hamburg");
      expect(text).toContain("3/12 bottles taken");
      expect(dropPostFooter(payload)).toContain("Open");

      // Missing on-disk image omits MediaGallery instead of emitting a broken attachment://
      const missingImg = buildEditDropPayload(
        { ...drop, imagePath: "drop-images/missing.png", imageName: "missing.png" },
        counts,
        { dataDir }
      );
      expect(isValidDropV2Payload(missingImg)).toBe(true);
      expect(missingImg.files).toBeUndefined();
      expect(dropPostMediaUrls(missingImg)).toEqual([]);
      expect(dropPostText(missingImg)).toContain("_Image file missing_");

      // Legacy imageless drop with no limit/maxPerPerson renders cleanly
      const legacyPayload = buildEditDropPayload(
        {
          id: "drop-legacy-v2",
          bottleName: "Legacy Drop",
          description: null,
          price: null,
          location: null,
          bottleLimit: null,
          maxPerPerson: null,
          closeTime: null,
          imagePath: null,
          imageName: null,
          status: "open",
        },
        { allocated: 1, waitlisted: 0, bottleLimit: null, maxPerPerson: null },
        { dataDir }
      );
      expect(isValidDropV2Payload(legacyPayload)).toBe(true);
      expect(dropPostMediaUrls(legacyPayload)).toEqual([]);
      expect(dropPostText(legacyPayload)).toContain("_Single bottle (legacy)_");
      expect(dropPostText(legacyPayload)).toContain("_Unlimited_");

      // Oversized description stays within 4,000 text chars and 40 components
      const hugePayload = buildEditDropPayload(
        { ...drop, description: "x".repeat(5000) },
        counts,
        { dataDir, error: "Validation error", notice: "Drop updated." }
      );
      expect(isValidDropV2Payload(hugePayload)).toBe(true);
      expect(countV2Components(hugePayload.components)).toBeLessThanOrEqual(MAX_V2_COMPONENTS);
      expect(countV2TextDisplayChars(hugePayload.components)).toBeLessThanOrEqual(
        MAX_V2_TEXT_CHARS
      );
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("canceled and publish confirmation payloads are valid V2 containers with expected controls", () => {
    const canceled = buildWizardCanceledPayload();
    expect(isValidDropV2Payload(canceled)).toBe(true);
    expect(canceled.attachments).toEqual([]);
    expect(dropPostButtons(canceled)).toEqual([]);
    expect(dropPostSelectMenus(canceled)).toEqual([]);
    expect(dropPostText(canceled)).toContain("Drop setup canceled.");

    const openConfirm = buildWizardPublishConfirmationPayload({
      channelId: "ch-42",
      link: "https://discord.com/channels/g1/ch-42/m9",
      locked: false,
    });
    expect(isValidDropV2Payload(openConfirm)).toBe(true);
    expect(dropPostText(openConfirm)).toContain("Drop posted in <#ch-42>.");
    expect(dropPostButtons(openConfirm)).toEqual([
      expect.objectContaining({
        label: "View drop post",
        style: ButtonStyle.Link,
        url: "https://discord.com/channels/g1/ch-42/m9",
      }),
    ]);

    const noLinkConfirm = buildWizardPublishConfirmationPayload({
      channelId: "ch-42",
      link: null,
      locked: true,
      postUpdated: false,
    });
    expect(isValidDropV2Payload(noLinkConfirm)).toBe(true);
    expect(dropPostText(noLinkConfirm)).toContain("could not be updated");
    expect(dropPostButtons(noLinkConfirm)).toEqual([]);
  });

  test("all four wizard modals lead with a short TextDisplayBuilder and use LabelBuilder for fields", () => {
    const sampleValues = {
      bottleName: "Blanton's Gold",
      description: "Rich caramel and oak.",
      price: "$129.99",
      location: "Liquor Barn New Circle",
      closeTime: "2027-05-01 18:00",
      bottleLimit: 12,
      maxPerPerson: 2,
    };

    for (const mode of ["create", "edit"]) {
      const basics = buildStepModal(mode, "basics", "id-1", sampleValues).toJSON();
      expect(basics.custom_id).toBe(
        mode === "edit" ? editModalCustomId("basics", "id-1") : wizModalCustomId("basics", "id-1")
      );
      expect(basics.components).toHaveLength(4);
      expect(basics.components[0].type).toBe(ComponentType.TextDisplay);
      expect(basics.components[0].content.length).toBeGreaterThan(0);
      expect(basics.components.slice(1).every((c) => c.type === ComponentType.Label)).toBe(true);
      expect(basics.components[1].component.custom_id).toBe("bottle_name");
      expect(basics.components[1].component.value).toBe("Blanton's Gold");
      expect(basics.components[2].component.custom_id).toBe("description");
      expect(basics.components[2].component.value).toBe("Rich caramel and oak.");
      expect(basics.components[3].component.custom_id).toBe("price");
      expect(basics.components[3].component.value).toBe("$129.99");

      const picture = buildStepModal(mode, "picture", "id-1", sampleValues).toJSON();
      expect(picture.custom_id).toBe(
        mode === "edit" ? editModalCustomId("picture", "id-1") : wizModalCustomId("picture", "id-1")
      );
      expect(picture.components).toHaveLength(3);
      expect(picture.components[0].type).toBe(ComponentType.TextDisplay);
      expect(picture.components[0].content.length).toBeGreaterThan(0);
      // Intro copy must not duplicate the upload field's format/size description
      expect(picture.components[0].content).not.toMatch(/8\s*MB|PNG|WebP/i);
      expect(picture.components.slice(1).every((c) => c.type === ComponentType.Label)).toBe(true);
      expect(picture.components[1].description).toBe("PNG, JPG, GIF, or WebP (max 8 MB)");
      expect(picture.components[1].component.type).toBe(ComponentType.FileUpload);
      expect(picture.components[1].component.custom_id).toBe("image_file");
      expect(picture.components[1].component.file_types).toEqual([...DISCORD_UPLOAD_FILE_TYPES]);
      expect(picture.components[2].component.custom_id).toBe("image_url");

      const pickup = buildStepModal(mode, "pickup", "id-1", sampleValues).toJSON();
      expect(pickup.custom_id).toBe(
        mode === "edit" ? editModalCustomId("pickup", "id-1") : wizModalCustomId("pickup", "id-1")
      );
      expect(pickup.components).toHaveLength(3);
      expect(pickup.components[0].type).toBe(ComponentType.TextDisplay);
      expect(pickup.components[0].content.length).toBeGreaterThan(0);
      expect(pickup.components.slice(1).every((c) => c.type === ComponentType.Label)).toBe(true);
      expect(pickup.components[1].component.custom_id).toBe("location");
      expect(pickup.components[1].component.value).toBe("Liquor Barn New Circle");
      expect(pickup.components[2].component.custom_id).toBe("close_time");
      expect(pickup.components[2].component.value).toBe("2027-05-01 18:00");

      const counts = buildStepModal(mode, "counts", "id-1", sampleValues).toJSON();
      expect(counts.custom_id).toBe(
        mode === "edit" ? editModalCustomId("counts", "id-1") : wizModalCustomId("counts", "id-1")
      );
      expect(counts.components).toHaveLength(3);
      expect(counts.components[0].type).toBe(ComponentType.TextDisplay);
      expect(counts.components[0].content.length).toBeGreaterThan(0);
      expect(counts.components.slice(1).every((c) => c.type === ComponentType.Label)).toBe(true);
      expect(counts.components[1].component.custom_id).toBe("bottle_limit");
      expect(counts.components[1].component.value).toBe("12");
      expect(counts.components[2].component.custom_id).toBe("max_per_person");
      expect(counts.components[2].component.value).toBe("2");
    }
  });
});
