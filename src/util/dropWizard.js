import path from "node:path";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  FileUploadBuilder,
  LabelBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  ModalBuilder,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import {
  MAX_PER_PERSON_LIMIT,
  optionalMaxPerPerson,
  optionalText,
  requiredText,
} from "../db/drops.js";
import { MAX_V2_TEXT_CHARS, isHttpUrl, truncateText } from "./discordV2.js";
import {
  DISCORD_UPLOAD_FILE_TYPES,
  buildDropImageAttachment,
} from "./dropImages.js";
import {
  DROP_EMBED_COLOR,
  DropCreateValidationError,
  buildDropContainer,
  discordTimestamp,
  formatDropStatus,
  formatSignupCounts,
  parseCloseTime,
} from "./dropPost.js";

const WIZ_PREFIX = "drop:wiz:";
const EDIT_PREFIX = "drop:edit:";

const WIZARD_STEP_ORDER = Object.freeze([
  "basics",
  "picture",
  "pickup",
  "counts",
  "preview",
]);

const STEP_LABELS = Object.freeze({
  basics: "Basics",
  picture: "Picture",
  pickup: "Pickup details",
  counts: "Counts",
  preview: "Preview",
});

function wizResumeCustomId(draftId) {
  return `${WIZ_PREFIX}resume:${draftId}`;
}

function wizRestartCustomId(draftId) {
  return `${WIZ_PREFIX}restart:${draftId}`;
}

function wizOpenStepCustomId(step, draftId) {
  return `${WIZ_PREFIX}open:${step}:${draftId}`;
}

function wizBackCustomId(draftId) {
  return `${WIZ_PREFIX}back:${draftId}`;
}

function wizPreviewCustomId(draftId) {
  return `${WIZ_PREFIX}preview:${draftId}`;
}

function wizPublishCustomId(draftId) {
  return `${WIZ_PREFIX}publish:${draftId}`;
}

function wizCancelCustomId(draftId) {
  return `${WIZ_PREFIX}cancel:${draftId}`;
}

function wizEditSelectCustomId(draftId) {
  return `${WIZ_PREFIX}edit-select:${draftId}`;
}

function wizModalCustomId(step, draftId) {
  return `${WIZ_PREFIX}modal:${step}:${draftId}`;
}

function editOpenStepCustomId(step, dropId) {
  return `${EDIT_PREFIX}open:${step}:${dropId}`;
}

function editModalCustomId(step, dropId) {
  return `${EDIT_PREFIX}modal:${step}:${dropId}`;
}

function parseWizardButtonCustomId(customId) {
  if (typeof customId !== "string" || !customId.startsWith(WIZ_PREFIX)) {
    return null;
  }
  const rest = customId.slice(WIZ_PREFIX.length);
  const parts = rest.split(":");
  if (parts[0] === "open" && parts.length === 3) {
    const [, step, draftId] = parts;
    if (["basics", "picture", "pickup", "counts"].includes(step) && draftId) {
      return { action: "open", step, draftId };
    }
    return null;
  }
  if (parts.length === 2) {
    const [action, draftId] = parts;
    if (["resume", "restart", "back", "preview", "publish", "cancel"].includes(action) && draftId) {
      return { action, draftId };
    }
  }
  return null;
}

function parseWizardSelectCustomId(customId) {
  const prefix = `${WIZ_PREFIX}edit-select:`;
  if (typeof customId !== "string" || !customId.startsWith(prefix)) {
    return null;
  }
  const draftId = customId.slice(prefix.length).trim();
  return draftId || null;
}

function parseWizardModalCustomId(customId) {
  const prefix = `${WIZ_PREFIX}modal:`;
  if (typeof customId !== "string" || !customId.startsWith(prefix)) {
    return null;
  }
  const parts = customId.slice(prefix.length).split(":");
  if (parts.length !== 2) return null;
  const [step, draftId] = parts;
  if (!["basics", "picture", "pickup", "counts"].includes(step) || !draftId) {
    return null;
  }
  return { step, draftId };
}

function parseEditButtonCustomId(customId) {
  const prefix = `${EDIT_PREFIX}open:`;
  if (typeof customId !== "string" || !customId.startsWith(prefix)) {
    return null;
  }
  const parts = customId.slice(prefix.length).split(":");
  if (parts.length !== 2) return null;
  const [step, dropId] = parts;
  if (!["basics", "picture", "pickup", "counts"].includes(step) || !dropId) {
    return null;
  }
  return { step, dropId };
}

function parseEditModalCustomId(customId) {
  const prefix = `${EDIT_PREFIX}modal:`;
  if (typeof customId !== "string" || !customId.startsWith(prefix)) {
    return null;
  }
  const parts = customId.slice(prefix.length).split(":");
  if (parts.length !== 2) return null;
  const [step, dropId] = parts;
  if (!["basics", "picture", "pickup", "counts"].includes(step) || !dropId) {
    return null;
  }
  return { step, dropId };
}

function missingDraftFields(draft) {
  const fields = draft?.fields || {};
  const missing = [];
  if (!fields.bottleName) missing.push("bottle name");
  if (!fields.description) missing.push("description");
  if (!draft?.imagePath) missing.push("picture");
  if (!fields.location) missing.push("pickup location");
  if (fields.bottleLimit == null) missing.push("total bottle count");
  if (fields.maxPerPerson == null) missing.push("max per person");
  return missing;
}

function isDraftPublishable(draft) {
  return missingDraftFields(draft).length === 0;
}

function firstMissingStep(draft, { pictureFirst = false } = {}) {
  const fields = draft?.fields || {};
  const order = pictureFirst
    ? ["picture", "basics", "pickup", "counts"]
    : ["basics", "picture", "pickup", "counts"];

  for (const step of order) {
    if (step === "basics" && (!fields.bottleName || !fields.description)) {
      return "basics";
    }
    if (step === "picture" && !draft?.imagePath) {
      return "picture";
    }
    if (step === "pickup" && !fields.location) {
      return "pickup";
    }
    if (step === "counts" && (fields.bottleLimit == null || fields.maxPerPerson == null)) {
      return "counts";
    }
  }
  return "preview";
}

function nextWizardStepAfter(completedStep, draft) {
  if (isDraftPublishable(draft)) {
    return "preview";
  }
  const idx = WIZARD_STEP_ORDER.indexOf(completedStep);
  if (idx >= 0) {
    for (let i = idx + 1; i < WIZARD_STEP_ORDER.length - 1; i += 1) {
      const candidate = WIZARD_STEP_ORDER[i];
      const fields = draft?.fields || {};
      if (candidate === "picture" && !draft?.imagePath) return "picture";
      if (candidate === "pickup" && !fields.location) return "pickup";
      if (candidate === "counts" && (fields.bottleLimit == null || fields.maxPerPerson == null)) {
        return "counts";
      }
    }
  }
  return firstMissingStep(draft);
}

function previousWizardStep(currentStep) {
  const idx = WIZARD_STEP_ORDER.indexOf(currentStep);
  if (idx <= 0) return "basics";
  return WIZARD_STEP_ORDER[idx - 1];
}

function buildStepModal(mode, step, id, values = {}) {
  const customId = mode === "edit" ? editModalCustomId(step, id) : wizModalCustomId(step, id);

  if (step === "basics") {
    const bottleInput = new TextInputBuilder()
      .setCustomId("bottle_name")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(100)
      .setPlaceholder("e.g. Blanton's Single Barrel");
    if (values.bottleName) bottleInput.setValue(String(values.bottleName).slice(0, 100));

    const descriptionInput = new TextInputBuilder()
      .setCustomId("description")
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setMaxLength(600)
      .setPlaceholder("Tasting notes, proof, barrel info...");
    if (values.description) descriptionInput.setValue(String(values.description).slice(0, 600));

    const priceInput = new TextInputBuilder()
      .setCustomId("price")
      .setStyle(TextInputStyle.Short)
      .setRequired(false)
      .setMaxLength(40)
      .setPlaceholder("e.g. $69.99 (optional)");
    if (values.price) priceInput.setValue(String(values.price).slice(0, 40));

    return new ModalBuilder()
      .setCustomId(customId)
      .setTitle(mode === "edit" ? "Edit Drop Basics" : "Step 1: Drop Basics")
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          "Set the bottle name, description, and optional price shown on the drop post."
        )
      )
      .addLabelComponents(
        new LabelBuilder().setLabel("Bottle name").setTextInputComponent(bottleInput),
        new LabelBuilder().setLabel("Description").setTextInputComponent(descriptionInput),
        new LabelBuilder().setLabel("Price (optional)").setTextInputComponent(priceInput)
      );
  }

  if (step === "picture") {
    const upload = new FileUploadBuilder()
      .setCustomId("image_file")
      .setMinValues(1)
      .setMaxValues(1)
      .setRequired(false)
      .setFileTypes(...DISCORD_UPLOAD_FILE_TYPES);

    const urlInput = new TextInputBuilder()
      .setCustomId("image_url")
      .setStyle(TextInputStyle.Short)
      .setRequired(false)
      .setMaxLength(500)
      .setPlaceholder("https://example.com/bottle.jpg (fallback if not uploading)");

    return new ModalBuilder()
      .setCustomId(customId)
      .setTitle(mode === "edit" ? "Edit Drop Picture" : "Step 2: Drop Picture")
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          "Choose a bottle photo for the drop post by uploading a file or pasting an image link."
        )
      )
      .addLabelComponents(
        new LabelBuilder()
          .setLabel("Upload picture")
          .setDescription("PNG, JPG, GIF, or WebP (max 8 MB)")
          .setFileUploadComponent(upload),
        new LabelBuilder()
          .setLabel("Or image URL (optional fallback)")
          .setTextInputComponent(urlInput)
      );
  }

  if (step === "pickup") {
    const locationInput = new TextInputBuilder()
      .setCustomId("location")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(100)
      .setPlaceholder("e.g. Liquor Barn New Circle");
    if (values.location) locationInput.setValue(String(values.location).slice(0, 100));

    const closeTimeInput = new TextInputBuilder()
      .setCustomId("close_time")
      .setStyle(TextInputStyle.Short)
      .setRequired(false)
      .setMaxLength(40)
      .setPlaceholder("YYYY-MM-DD HH:MM or ISO 8601 (optional)");
    if (values.closeTime) closeTimeInput.setValue(String(values.closeTime).slice(0, 40));

    return new ModalBuilder()
      .setCustomId(customId)
      .setTitle(mode === "edit" ? "Edit Pickup Details" : "Step 3: Pickup Details")
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          "Set where members pick up bottles and an optional time to automatically lock sign-ups."
        )
      )
      .addLabelComponents(
        new LabelBuilder().setLabel("Pickup location").setTextInputComponent(locationInput),
        new LabelBuilder().setLabel("Close time (optional)").setTextInputComponent(closeTimeInput)
      );
  }

  if (step === "counts") {
    const totalInput = new TextInputBuilder()
      .setCustomId("bottle_limit")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(4)
      .setPlaceholder("1-1000");
    if (values.bottleLimit != null) totalInput.setValue(String(values.bottleLimit));

    const maxInput = new TextInputBuilder()
      .setCustomId("max_per_person")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(2)
      .setPlaceholder(`1-${MAX_PER_PERSON_LIMIT}`)
      .setValue(String(values.maxPerPerson ?? 1));

    return new ModalBuilder()
      .setCustomId(customId)
      .setTitle(mode === "edit" ? "Edit Bottle Counts" : "Step 4: Bottle Counts")
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          "Set how many bottles are available in total and the maximum each person can request."
        )
      )
      .addLabelComponents(
        new LabelBuilder().setLabel("Total bottle count (1-1000)").setTextInputComponent(totalInput),
        new LabelBuilder()
          .setLabel(`Max per person (1-${MAX_PER_PERSON_LIMIT})`)
          .setTextInputComponent(maxInput)
      );
  }

  throw new DropCreateValidationError(`Unknown wizard step: ${step}`);
}

function readModalText(interaction, customId) {
  try {
    return interaction?.fields?.getTextInputValue?.(customId) ?? "";
  } catch {
    return "";
  }
}

function parseBasicsModal(interaction) {
  const rawBottle = readModalText(interaction, "bottle_name");
  const rawDescription = readModalText(interaction, "description");
  const rawPrice = readModalText(interaction, "price");

  let bottleName;
  let description;
  let price;
  try {
    bottleName = requiredText(rawBottle, "Bottle name");
    description = requiredText(rawDescription, "Description");
    price = optionalText(rawPrice, "Price");
  } catch (error) {
    throw new DropCreateValidationError(error.message);
  }

  if (bottleName.length > 100) {
    throw new DropCreateValidationError("Bottle name must be 100 characters or fewer.");
  }
  if (description.length > 600) {
    throw new DropCreateValidationError("Description must be 600 characters or fewer.");
  }
  if (price && price.length > 40) {
    throw new DropCreateValidationError("Price must be 40 characters or fewer.");
  }

  return { bottleName, description, price };
}

function extractPictureModalSource(interaction) {
  let attachment = null;
  if (typeof interaction?.fields?.getUploadedFiles === "function") {
    try {
      const files = interaction.fields.getUploadedFiles("image_file");
      if (files) {
        if (typeof files.first === "function") {
          attachment = files.first() ?? null;
        } else if (Array.isArray(files)) {
          attachment = files[0] ?? null;
        } else if (typeof files.values === "function") {
          attachment = files.values().next().value ?? null;
        }
      }
    } catch {
      attachment = null;
    }
  }
  const url = readModalText(interaction, "image_url").trim() || null;
  return { attachment, url };
}

function parsePickupModal(interaction, { timeZone } = {}) {
  const rawLocation = readModalText(interaction, "location");
  const rawCloseTime = readModalText(interaction, "close_time");

  let location;
  try {
    location = requiredText(rawLocation, "Pickup location");
  } catch (error) {
    throw new DropCreateValidationError(error.message);
  }

  if (location.length > 100) {
    throw new DropCreateValidationError("Pickup location must be 100 characters or fewer.");
  }

  const closeTime = parseCloseTime(rawCloseTime, timeZone);
  return { location, closeTime };
}

function parseCountsModal(interaction) {
  const rawTotal = readModalText(interaction, "bottle_limit").trim();
  const rawMax = readModalText(interaction, "max_per_person").trim();

  if (!/^[1-9]\d*$/.test(rawTotal)) {
    throw new DropCreateValidationError("Total bottle count must be a whole number from 1 to 1000.");
  }
  const bottleLimit = Number(rawTotal);
  if (!Number.isInteger(bottleLimit) || bottleLimit < 1 || bottleLimit > 1000) {
    throw new DropCreateValidationError("Total bottle count must be a whole number from 1 to 1000.");
  }

  let maxPerPerson;
  try {
    if (!rawMax) {
      throw new DropCreateValidationError(
        `Max per person must be a whole number from 1 to ${MAX_PER_PERSON_LIMIT}.`
      );
    }
    maxPerPerson = optionalMaxPerPerson(rawMax, "Max per person");
  } catch (error) {
    throw new DropCreateValidationError(error.message);
  }
  if (maxPerPerson == null) {
    throw new DropCreateValidationError(
      `Max per person must be a whole number from 1 to ${MAX_PER_PERSON_LIMIT}.`
    );
  }

  return { bottleLimit, maxPerPerson };
}

function extractValidPartialModalFields(step, interaction, { timeZone } = {}) {
  const partial = {};
  if (step === "basics") {
    const rawBottle = readModalText(interaction, "bottle_name").trim();
    if (rawBottle && rawBottle.length <= 100) {
      partial.bottleName = rawBottle;
    }
    const rawDescription = readModalText(interaction, "description").trim();
    if (rawDescription && rawDescription.length <= 600) {
      partial.description = rawDescription;
    }
    const rawPrice = readModalText(interaction, "price").trim();
    if (rawPrice.length <= 40) {
      partial.price = rawPrice || null;
    }
  } else if (step === "pickup") {
    const rawLocation = readModalText(interaction, "location").trim();
    if (rawLocation && rawLocation.length <= 100) {
      partial.location = rawLocation;
    }
    const rawCloseTime = readModalText(interaction, "close_time").trim();
    try {
      partial.closeTime = parseCloseTime(rawCloseTime, timeZone);
    } catch {
      // Invalid close time is omitted so the previous valid value stays intact.
    }
  } else if (step === "counts") {
    const rawTotal = readModalText(interaction, "bottle_limit").trim();
    if (/^[1-9]\d*$/.test(rawTotal)) {
      const n = Number(rawTotal);
      if (Number.isInteger(n) && n >= 1 && n <= 1000) {
        partial.bottleLimit = n;
      }
    }
    const rawMax = readModalText(interaction, "max_per_person").trim();
    try {
      if (rawMax) {
        const parsedMax = optionalMaxPerPerson(rawMax, "Max per person");
        if (parsedMax != null) {
          partial.maxPerPerson = parsedMax;
        }
      }
    } catch {
      // Ignore invalid max per person.
    }
  }
  return partial;
}

function draftToDropPreview(draft) {
  const fields = draft?.fields || {};
  const imageName =
    fields.imageName || (draft?.imagePath ? path.basename(draft.imagePath) : null);
  return {
    id: draft.id,
    bottleName: fields.bottleName || "Untitled Drop",
    description: fields.description || null,
    price: fields.price || null,
    location: fields.location || null,
    bottleLimit: fields.bottleLimit ?? null,
    maxPerPerson: fields.maxPerPerson ?? 1,
    closeTime: fields.closeTime || null,
    imagePath: draft.imagePath || null,
    imageName,
    status: "open",
  };
}

function isPastCloseTime(closeTime, now = Date.now()) {
  const closeMs = closeTime ? Date.parse(closeTime) : Number.NaN;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  return Number.isFinite(closeMs) && closeMs <= nowMs;
}

function buildResumePromptPayload(draft) {
  const rawName = typeof draft?.fields?.bottleName === "string" ? draft.fields.bottleName.trim() : "";
  const name = truncateText(rawName || "Untitled drop", 100);
  const stepLabel = STEP_LABELS[draft?.step] || "In progress";

  const container = new ContainerBuilder()
    .setAccentColor(DROP_EMBED_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## Resume Drop Draft?\nYou already have an in-progress drop draft (**${name}** — ${stepLabel}). Do you want to resume it or start over?`
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(wizResumeCustomId(draft.id))
          .setLabel("Resume draft")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(wizRestartCustomId(draft.id))
          .setLabel("Start over")
          .setStyle(ButtonStyle.Danger)
      )
    );

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] },
  };
}

function stepStatusPrefix(step, currentStep, complete) {
  if (step === currentStep) return "▶";
  if (complete) return "✅";
  return "⬜";
}

function formatStepHeading(number, step, currentStep, complete) {
  const prefix = stepStatusPrefix(step, currentStep, complete);
  const label = STEP_LABELS[step];
  const suffix = step === currentStep ? " *(current)*" : "";
  return `${prefix} **${number}. ${label}**${suffix}`;
}

function buildEditStepSelectRow(draftId) {
  const select = new StringSelectMenuBuilder()
    .setCustomId(wizEditSelectCustomId(draftId))
    .setPlaceholder("Edit a step...")
    .addOptions(
      { label: "1. Basics (name, description, price)", value: "basics" },
      { label: "2. Picture", value: "picture" },
      { label: "3. Pickup details (location, close time)", value: "pickup" },
      { label: "4. Counts (total bottles, max per person)", value: "counts" }
    );
  return new ActionRowBuilder().addComponents(select);
}

function buildWizardCanceledPayload() {
  const container = new ContainerBuilder()
    .setAccentColor(DROP_EMBED_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("## Drop Setup Canceled\nDrop setup canceled.")
    );
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    attachments: [],
    allowedMentions: { parse: [] },
  };
}

function buildWizardPublishConfirmationPayload({
  channelId,
  link = null,
  locked = false,
  postUpdated = true,
} = {}) {
  let title;
  let body;
  if (!locked) {
    title = "## Drop Posted";
    body = `Drop posted in <#${channelId}>.`;
  } else if (postUpdated) {
    title = "## Drop Posted & Locked";
    body = `Drop posted in <#${channelId}> and locked (the close time was already past).`;
  } else {
    title = "## Drop Locked";
    body =
      "The drop locked because the close time was already past, but the public post could not be updated. Try /drop close.";
  }

  const container = new ContainerBuilder()
    .setAccentColor(DROP_EMBED_COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`${title}\n${body}`));

  if (isHttpUrl(link)) {
    container.addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setLabel("View drop post")
          .setStyle(ButtonStyle.Link)
          .setURL(link)
      )
    );
  }

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] },
  };
}

function buildWizardStepPayload(
  draft,
  { dataDir = null, notice = null, error = null, now = Date.now() } = {}
) {
  const fields = draft?.fields || {};
  const missing = missingDraftFields(draft);
  const publishable = missing.length === 0;
  const attachment =
    dataDir && draft.imagePath
      ? buildDropImageAttachment(dataDir, {
          imagePath: draft.imagePath,
          imageName: fields.imageName || path.basename(draft.imagePath),
        })
      : null;

  const hasValidImage = Boolean(attachment || (!dataDir && draft.imagePath));
  const resolvedImageName = attachment
    ? attachment.name
    : hasValidImage
      ? fields.imageName || path.basename(draft.imagePath)
      : null;

  const pastClose = isPastCloseTime(fields.closeTime, now);

  const alertLines = [];
  if (error) alertLines.push(`❌ ${truncateText(error, 500)}`);
  if (pastClose) {
    alertLines.push(
      "⚠️ Warning: the close time is already in the past. Publishing will lock this drop right away."
    );
  }
  if (notice) alertLines.push(truncateText(notice, 500));

  const isPreview = draft.step === "preview";
  if (isPreview) {
    const previewDrop = draftToDropPreview(draft);
    const effectivePreviewDrop = hasValidImage
      ? { ...previewDrop, imageName: resolvedImageName }
      : { ...previewDrop, imagePath: null, imageName: null };

    const bannerLines = [...alertLines];
    if (!publishable) {
      bannerLines.push(
        `Complete the missing required fields before publishing: ${missing.join(", ")}.`
      );
    } else if (bannerLines.length === 0) {
      bannerLines.push(
        "Preview of your drop post (only you can see this). Click **Publish** when ready."
      );
    }
    const bannerText = bannerLines.join("\n");

    const previewContainer = buildDropContainer(
      effectivePreviewDrop,
      {
        allocated: 0,
        waitlisted: 0,
        allocatedBottles: 0,
        bottleLimit: effectivePreviewDrop.bottleLimit,
        maxPerPerson: effectivePreviewDrop.maxPerPerson,
      },
      {
        disableActions: true,
        maxTextChars: Math.max(0, MAX_V2_TEXT_CHARS - bannerText.length),
      }
    );

    const actionRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(wizPublishCustomId(draft.id))
        .setLabel("Publish")
        .setStyle(ButtonStyle.Success)
        .setDisabled(!publishable),
      new ButtonBuilder()
        .setCustomId(wizBackCustomId(draft.id))
        .setLabel("Back")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(wizCancelCustomId(draft.id))
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Danger)
    );

    const payload = {
      flags: MessageFlags.IsComponentsV2,
      components: [
        new TextDisplayBuilder().setContent(bannerText),
        previewContainer,
        actionRow,
        buildEditStepSelectRow(draft.id),
      ],
      allowedMentions: { parse: [] },
    };
    if (attachment) {
      payload.files = [attachment];
      payload.attachments = [];
    }
    return payload;
  }

  const currentStep = ["basics", "picture", "pickup", "counts"].includes(draft.step)
    ? draft.step
    : firstMissingStep(draft);

  const basicsComplete = Boolean(fields.bottleName && fields.description);
  const pictureComplete = Boolean(draft.imagePath);
  const pickupComplete = Boolean(fields.location);
  const countsComplete = fields.bottleLimit != null && fields.maxPerPerson != null;

  const container = new ContainerBuilder().setAccentColor(DROP_EMBED_COLOR);

  const alertText = alertLines.join("\n");
  if (alertText) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(alertText));
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    );
  }

  const headerText = `## Drop Setup Wizard — ${STEP_LABELS[currentStep]}\nNext step: **${STEP_LABELS[currentStep]}**.`;
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));

  const trimmedBottle = typeof fields.bottleName === "string" ? fields.bottleName.trim() : "";
  const trimmedPrice = typeof fields.price === "string" ? fields.price.trim() : "";
  const trimmedLocation = typeof fields.location === "string" ? fields.location.trim() : "";
  const trimmedDescription =
    typeof fields.description === "string" ? fields.description.trim() : "";

  const pictureText = `${formatStepHeading(2, "picture", currentStep, pictureComplete)}\n${
    draft.imagePath ? "Uploaded and ready" : "_Required — not uploaded yet_"
  }`;
  const pickupText = `${formatStepHeading(3, "pickup", currentStep, pickupComplete)}\n**Pickup location:** ${
    trimmedLocation ? truncateText(trimmedLocation, 100) : "_Not set_"
  } · **Close time:** ${
    fields.closeTime ? discordTimestamp(fields.closeTime) : "_Optional (none)_"
  }`;
  const countsText = `${formatStepHeading(4, "counts", currentStep, countsComplete)}\n**Total bottles:** ${
    fields.bottleLimit ?? "_Not set_"
  } · **Max per person:** ${fields.maxPerPerson ?? "_Not set_"}`;

  const footerText = `-# ${
    missing.length
      ? `Still needed: ${missing.join(", ")}`
      : "All required fields complete — ready to preview and publish."
  }`;

  const basicsPrefix = `${formatStepHeading(1, "basics", currentStep, basicsComplete)}\n**Bottle:** ${
    trimmedBottle ? truncateText(trimmedBottle, 100) : "_Not set_"
  } · **Price:** ${
    trimmedPrice ? truncateText(trimmedPrice, 40) : "_Optional (none)_"
  }\n**Description:** `;

  const fixedChars =
    alertText.length +
    headerText.length +
    basicsPrefix.length +
    pictureText.length +
    pickupText.length +
    countsText.length +
    footerText.length;
  const descBudget = Math.max(0, MAX_V2_TEXT_CHARS - fixedChars);
  const renderedDescription = trimmedDescription
    ? truncateText(trimmedDescription, descBudget)
    : "_Not set_";
  const basicsText = `${basicsPrefix}${renderedDescription || "_Not set_"}`;

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(basicsText),
    new TextDisplayBuilder().setContent(pictureText)
  );

  if (resolvedImageName) {
    const item = new MediaGalleryItemBuilder().setURL(`attachment://${resolvedImageName}`);
    if (trimmedBottle) {
      item.setDescription(truncateText(trimmedBottle, 1024));
    }
    container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(item));
  }

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(pickupText),
    new TextDisplayBuilder().setContent(countsText)
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  const stepButtonLabel = `Continue: ${STEP_LABELS[currentStep]}`;
  const buttons = [
    new ButtonBuilder()
      .setCustomId(wizOpenStepCustomId(currentStep, draft.id))
      .setLabel(stepButtonLabel)
      .setStyle(ButtonStyle.Primary),
  ];
  if (currentStep !== "basics") {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(wizBackCustomId(draft.id))
        .setLabel("Back")
        .setStyle(ButtonStyle.Secondary)
    );
  }
  if (publishable) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(wizPreviewCustomId(draft.id))
        .setLabel("Preview")
        .setStyle(ButtonStyle.Success)
    );
  }
  buttons.push(
    new ButtonBuilder()
      .setCustomId(wizCancelCustomId(draft.id))
      .setLabel("Cancel")
      .setStyle(ButtonStyle.Danger)
  );

  container.addActionRowComponents(
    new ActionRowBuilder().addComponents(...buttons),
    buildEditStepSelectRow(draft.id)
  );

  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(footerText));

  const payload = {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] },
  };
  if (attachment) {
    payload.files = [attachment];
    payload.attachments = [];
  }
  return payload;
}

function buildEditDropPayload(
  drop,
  counts = {},
  { dataDir = null, notice = null, error = null } = {}
) {
  const trimmedError = typeof error === "string" ? error.trim() : "";
  const trimmedNotice = typeof notice === "string" ? notice.trim() : "";
  const alertLines = [];
  if (trimmedError) alertLines.push(`❌ ${truncateText(trimmedError, 500)}`);
  if (trimmedNotice) alertLines.push(truncateText(trimmedNotice, 500));
  const alertText = alertLines.join("\n");

  const attachment =
    dataDir && drop?.imagePath ? buildDropImageAttachment(dataDir, drop) : null;
  const hasValidImage = Boolean(attachment || (!dataDir && drop?.imagePath));
  const resolvedImageName = attachment
    ? attachment.name
    : hasValidImage
      ? drop.imageName || path.basename(drop.imagePath)
      : null;

  const maxPerPerson = counts?.maxPerPerson ?? drop?.maxPerPerson ?? null;
  const signupCounts = {
    allocated: counts?.allocated ?? 0,
    waitlisted: counts?.waitlisted ?? 0,
    bottleLimit: counts?.bottleLimit ?? drop?.bottleLimit ?? null,
    maxPerPerson,
    allocatedBottles: counts?.allocatedBottles,
  };

  const trimmedBottle = typeof drop?.bottleName === "string" ? drop.bottleName.trim() : "";
  const title = truncateText(trimmedBottle || "Bottle Drop", 256);
  const headerText = `## ${title}`;

  const trimmedPrice = typeof drop?.price === "string" ? drop.price.trim() : "";
  const trimmedLocation = typeof drop?.location === "string" ? drop.location.trim() : "";
  const trimmedDescription =
    typeof drop?.description === "string" ? drop.description.trim() : "";

  const pictureStatus = resolvedImageName
    ? "Uploaded and ready"
    : drop?.imagePath
      ? "_Image file missing_"
      : "_None_";
  const pictureText = `**Picture**\n${pictureStatus}`;
  const pickupText = `**Pickup**\n**Location:** ${
    trimmedLocation ? truncateText(trimmedLocation, 100) : "_None_"
  } · **Closes:** ${drop?.closeTime ? discordTimestamp(drop.closeTime) : "_None_"}`;
  const countsText = `**Counts**\n**Total bottles:** ${
    signupCounts.bottleLimit != null ? signupCounts.bottleLimit : "_Unlimited_"
  } · **Max/person:** ${
    maxPerPerson != null ? maxPerPerson : "_Single bottle (legacy)_"
  }\n**Sign-ups:** ${formatSignupCounts(signupCounts)}`;
  const footerText = `-# ${formatDropStatus(drop?.status)} · Choose a section to edit`;

  const basicsPrefix = `**Basics**\n**Bottle:** ${truncateText(
    trimmedBottle || "Bottle Drop",
    100
  )} · **Price:** ${trimmedPrice ? truncateText(trimmedPrice, 40) : "_None_"}`;

  const fixedChars =
    alertText.length +
    headerText.length +
    basicsPrefix.length +
    pictureText.length +
    pickupText.length +
    countsText.length +
    footerText.length;
  const descBudget = Math.max(0, MAX_V2_TEXT_CHARS - fixedChars - 1);
  const descriptionBody = trimmedDescription
    ? truncateText(trimmedDescription, descBudget)
    : descBudget >= "_No description_".length
      ? "_No description_"
      : "";
  const basicsText = descriptionBody ? `${basicsPrefix}\n${descriptionBody}` : basicsPrefix;

  const container = new ContainerBuilder().setAccentColor(DROP_EMBED_COLOR);

  if (alertText) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(alertText));
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    );
  }

  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));

  if (resolvedImageName) {
    const item = new MediaGalleryItemBuilder().setURL(`attachment://${resolvedImageName}`);
    if (trimmedBottle) {
      item.setDescription(truncateText(trimmedBottle, 1024));
    }
    container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(item));
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  container.addSectionComponents(
    new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(basicsText))
      .setButtonAccessory(
        new ButtonBuilder()
          .setCustomId(editOpenStepCustomId("basics", drop.id))
          .setLabel("Edit Basics")
          .setStyle(ButtonStyle.Secondary)
      ),
    new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(pictureText))
      .setButtonAccessory(
        new ButtonBuilder()
          .setCustomId(editOpenStepCustomId("picture", drop.id))
          .setLabel("Edit Picture")
          .setStyle(ButtonStyle.Secondary)
      ),
    new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(pickupText))
      .setButtonAccessory(
        new ButtonBuilder()
          .setCustomId(editOpenStepCustomId("pickup", drop.id))
          .setLabel("Edit Pickup")
          .setStyle(ButtonStyle.Secondary)
      ),
    new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(countsText))
      .setButtonAccessory(
        new ButtonBuilder()
          .setCustomId(editOpenStepCustomId("counts", drop.id))
          .setLabel("Edit Counts")
          .setStyle(ButtonStyle.Secondary)
      )
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(footerText));

  const payload = {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] },
  };
  if (attachment) {
    payload.files = [attachment];
    payload.attachments = [];
  }
  return payload;
}

export {
  WIZ_PREFIX,
  EDIT_PREFIX,
  WIZARD_STEP_ORDER,
  STEP_LABELS,
  wizResumeCustomId,
  wizRestartCustomId,
  wizOpenStepCustomId,
  wizBackCustomId,
  wizPreviewCustomId,
  wizPublishCustomId,
  wizCancelCustomId,
  wizEditSelectCustomId,
  wizModalCustomId,
  editOpenStepCustomId,
  editModalCustomId,
  parseWizardButtonCustomId,
  parseWizardSelectCustomId,
  parseWizardModalCustomId,
  parseEditButtonCustomId,
  parseEditModalCustomId,
  missingDraftFields,
  isDraftPublishable,
  firstMissingStep,
  nextWizardStepAfter,
  previousWizardStep,
  buildStepModal,
  parseBasicsModal,
  extractPictureModalSource,
  parsePickupModal,
  parseCountsModal,
  extractValidPartialModalFields,
  draftToDropPreview,
  buildResumePromptPayload,
  buildWizardCanceledPayload,
  buildWizardPublishConfirmationPayload,
  buildWizardStepPayload,
  buildEditDropPayload,
};
