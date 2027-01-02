import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  EmbedBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
} from "discord.js";
import path from "node:path";
import {
  DropValidationError,
  MAX_PER_PERSON_LIMIT,
  countSignups,
  optionalBottleLimit,
  optionalMaxPerPerson,
  optionalText,
  optionalTimestamp,
  requiredText,
} from "../db/drops.js";
import {
  MAX_COLLAPSIBLE_DESCRIPTION,
  MAX_COLLAPSIBLE_LABEL,
  MAX_V2_TEXT_CHARS,
  WARNING_ACCENT_COLOR,
  truncateText,
} from "./discordV2.js";
import { buildDropImageAttachment } from "./dropImages.js";
import {
  DEFAULT_TIME_ZONE,
  instantToIso,
  resolveTimeZone,
  zonedPlainToIso,
} from "./timeZone.js";

const DROP_COMMAND_NAME = "drop";
const IN_BUTTON_PREFIX = "drop:in:";
const QTY_BUTTON_PREFIX = "drop:qty:";
const OUT_BUTTON_PREFIX = "drop:out:";
const OUT_CONFIRM_PREFIX = "drop:out-confirm:";
const OUT_CANCEL_PREFIX = "drop:out-cancel:";
const PICK_SELECT_PREFIX = "drop:pick:";
const DROP_EMBED_COLOR = 0xc4a35a;
const DROP_LOCKED_COLOR = 0x5865f2;
const DROP_CANCELED_COLOR = 0xed4245;
const ALLOCATED_FIELD_LIMIT = 1024;
const ALLOCATED_TRUNCATION = "\n… Use /drop list for the full list.";

const HAS_DATE_AND_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const HAS_EXPLICIT_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i;

class DropCreateValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "DropCreateValidationError";
  }
}

function withCreateValidation(work) {
  try {
    return work();
  } catch (error) {
    if (error instanceof DropValidationError) {
      throw new DropCreateValidationError(error.message);
    }
    throw error;
  }
}

function parseCloseTimeString(text, timeZone) {
  const normalized = text.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/, "$1T$2");
  if (!HAS_DATE_AND_TIME.test(normalized)) {
    throw new DropCreateValidationError(
      "close time must be an ISO 8601 date, e.g. 2026-10-24T18:00:00Z or 2026-10-24 18:00"
    );
  }

  try {
    if (HAS_EXPLICIT_OFFSET.test(normalized)) {
      return instantToIso(normalized);
    }
    return zonedPlainToIso(normalized, resolveTimeZone({ timezone: timeZone }));
  } catch (error) {
    if (error instanceof DropCreateValidationError) throw error;
    if (/unknown timezone/.test(error?.message || "")) {
      throw new DropCreateValidationError(error.message);
    }
    throw new DropCreateValidationError("close time must be a valid date");
  }
}

function parseCloseTime(value, timeZone = DEFAULT_TIME_ZONE) {
  return withCreateValidation(() => {
    if (value == null || value === "") return null;
    if (typeof value === "string") {
      const text = value.trim();
      if (!text) return null;
      return optionalTimestamp(parseCloseTimeString(text, timeZone), "close time");
    }
    return optionalTimestamp(value, "close time");
  });
}

function parseDropCreateInput(input = {}, options = {}) {
  return withCreateValidation(() => {
    const timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
    const rawMax = input.maxPerPerson ?? input.max_per_person;
    const maxPerPerson =
      rawMax == null || rawMax === ""
        ? 1
        : optionalMaxPerPerson(rawMax, "max_per_person");
    return {
      bottleName: requiredText(input.bottle, "bottle"),
      description: optionalText(input.description, "description"),
      price: optionalText(input.price, "price"),
      location: optionalText(input.store, "store"),
      bottleLimit: optionalBottleLimit(input.limit, "limit"),
      maxPerPerson,
      closeTime: parseCloseTime(input.closeTime, timeZone),
    };
  });
}

function parseDropCreatePrefill(input = {}, options = {}) {
  return withCreateValidation(() => {
    const timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
    const rawMax = input.maxPerPerson ?? input.max_per_person;
    const bottleName = optionalText(input.bottle, "bottle");
    const description = optionalText(input.description, "description");
    const price = optionalText(input.price, "price");
    const location = optionalText(input.store, "store");
    const bottleLimit = optionalBottleLimit(input.limit, "limit");
    const maxPerPerson =
      rawMax == null || rawMax === ""
        ? null
        : optionalMaxPerPerson(rawMax, "max_per_person");
    const closeTime = parseCloseTime(input.closeTime, timeZone);

    if (bottleName && bottleName.length > 100) {
      throw new DropCreateValidationError("bottle must be 100 characters or fewer");
    }
    if (description && description.length > 600) {
      throw new DropCreateValidationError("description must be 600 characters or fewer");
    }
    if (price && price.length > 40) {
      throw new DropCreateValidationError("price must be 40 characters or fewer");
    }
    if (location && location.length > 100) {
      throw new DropCreateValidationError("pickup location must be 100 characters or fewer");
    }
    if (bottleLimit != null && bottleLimit > 1000) {
      throw new DropCreateValidationError("limit must be between 1 and 1000");
    }

    return {
      bottleName,
      description,
      price,
      location,
      bottleLimit,
      maxPerPerson,
      closeTime,
    };
  });
}

function readCreateOptions(interaction) {
  const options = interaction?.options;
  if (!options) {
    return {
      bottle: null,
      price: null,
      store: null,
      limit: null,
      maxPerPerson: null,
      closeTime: null,
      description: null,
    };
  }
  return {
    bottle: options.getString?.("bottle") ?? null,
    price: options.getString?.("price") ?? null,
    store: options.getString?.("store") ?? null,
    limit: options.getInteger?.("limit") ?? null,
    maxPerPerson: options.getInteger?.("max_per_person") ?? null,
    closeTime: options.getString?.("close_time") ?? null,
    description: options.getString?.("description") ?? null,
  };
}

function hasAnyCreateOption(raw = {}) {
  return Boolean(
    raw.bottle != null ||
      raw.price != null ||
      raw.store != null ||
      raw.limit != null ||
      raw.maxPerPerson != null ||
      raw.closeTime != null ||
      raw.description != null
  );
}

function signupCountsForDrop(store, drop) {
  const signups = typeof store?.listSignups === "function" ? store.listSignups(drop.id) : [];
  const counts = countSignups(signups);
  const result = {
    allocated: counts.allocated,
    waitlisted: counts.waitlisted,
    bottleLimit: drop.bottleLimit ?? null,
  };
  if (drop.maxPerPerson != null) {
    result.maxPerPerson = drop.maxPerPerson;
    result.allocatedBottles = counts.allocatedBottles;
    result.requestedBottles = counts.requestedBottles;
    result.waitingBottles = counts.waitingBottles;
  }
  return result;
}

function formatSignupCounts({
  allocated = 0,
  waitlisted = 0,
  bottleLimit = null,
  maxPerPerson = null,
  allocatedBottles,
} = {}) {
  if (maxPerPerson != null) {
    const taken = allocatedBottles ?? allocated;
    const bottlePart =
      bottleLimit == null
        ? `${taken} bottles taken`
        : `${taken}/${bottleLimit} bottles taken`;
    return `${bottlePart} · max ${maxPerPerson} per person · ${waitlisted} waiting`;
  }
  const inPart =
    bottleLimit == null ? `${allocated} in` : `${allocated}/${bottleLimit} in`;
  return `${inPart}, ${waitlisted} waitlisted`;
}

function bottleWord(count) {
  return count === 1 ? "bottle" : "bottles";
}

function formatJoinReply({ signup, position, drop } = {}) {
  if (!signup || signup.status === "removed") {
    return "You're not currently signed up for this drop.";
  }

  const maxPerPerson = drop?.maxPerPerson ?? null;
  const requested = signup.requestedQty ?? 1;
  const held = signup.heldQty ?? (signup.status === "allocated" ? 1 : 0);

  if (maxPerPerson == null || (maxPerPerson === 1 && requested === 1)) {
    if (signup.status === "allocated") {
      return `You're in (#${position})`;
    }
    if (signup.status === "waitlist") {
      return `Waitlisted (#${position})`;
    }
    return "You're not currently signed up for this drop.";
  }

  if (held >= 1 && held === requested) {
    return `You're in for ${held} ${bottleWord(held)} (#${position}).`;
  }
  if (held >= 1 && held < requested) {
    const unfilled = requested - held;
    return `You're in for ${held} of ${requested}. ${unfilled} more ${unfilled === 1 ? "is" : "are"} waitlisted.`;
  }
  return `Waitlisted for ${requested} ${bottleWord(requested)} (#${position}).`;
}

function formatMemberStatusPrompt(drop, signup, position) {
  const requested = signup.requestedQty ?? 1;
  const held = signup.heldQty ?? (signup.status === "allocated" ? 1 : 0);
  const max = drop.maxPerPerson ?? 1;
  let statusLine;
  if (held >= 1 && held === requested) {
    statusLine = `You're currently in for ${held} ${bottleWord(held)} (#${position}).`;
  } else if (held >= 1 && held < requested) {
    statusLine = `You're currently holding ${held} of ${requested} requested ${bottleWord(requested)} (#${position}).`;
  } else {
    statusLine = `You're currently waitlisted for ${requested} ${bottleWord(requested)} (holding 0, #${position}).`;
  }
  return `${statusLine} Choose a new quantity (1–${max}):`;
}

function formatDropClosedReply(status) {
  if (status === "canceled") {
    return "This drop was canceled.";
  }
  return "This drop is locked.";
}

function formatDropStatus(status) {
  if (status === "closed") return "Locked";
  if (status === "canceled") return "Canceled";
  return "Open";
}

function formatDropSettleReply(action, status) {
  if (action === "close" && status === "closed") {
    return "That drop is already locked.";
  }
  if (action === "cancel" && status === "canceled") {
    return "That drop is already canceled.";
  }
  if (status === "canceled") {
    return "That drop was canceled.";
  }
  if (status === "closed") {
    return "That drop is already locked.";
  }
  return `That drop is ${status}.`;
}

function formatAllocatedList(
  signups = [],
  { showQuantity = false, maxLength = ALLOCATED_FIELD_LIMIT } = {}
) {
  const allocated = signups.filter((row) => row?.status === "allocated");
  if (!allocated.length) return "_None_";
  const lines = allocated.map((row, index) => {
    const qtySuffix = showQuantity ? ` ×${row.heldQty ?? 1}` : "";
    return `${index + 1}. <@${row.userId}>${qtySuffix}`;
  });
  const text = lines.join("\n");
  if (text.length <= maxLength) return text;
  if (maxLength <= 0) return "";

  const budget = maxLength - ALLOCATED_TRUNCATION.length;
  if (budget <= 0) return truncateText(ALLOCATED_TRUNCATION.trim(), maxLength);

  const kept = [];
  let size = 0;
  for (const line of lines) {
    const extra = kept.length === 0 ? line.length : line.length + 1;
    if (size + extra > budget) break;
    kept.push(line);
    size += extra;
  }
  if (kept.length === 0) return ALLOCATED_TRUNCATION.trim();
  return `${kept.join("\n")}${ALLOCATED_TRUNCATION}`;
}

function formatDropPostUpdateReply({ action, alreadySettled, posted, status }) {
  if (alreadySettled) {
    const settle = formatDropSettleReply(action, status);
    return posted ? settle : `${settle} The post could not be updated.`;
  }
  if (action === "close") {
    return posted
      ? "Drop locked. Final allocated list posted."
      : "Drop locked, but the post could not be updated. Try /drop close again.";
  }
  return posted
    ? "Drop canceled."
    : "Drop canceled, but the post could not be updated. Try /drop cancel again.";
}

function discordTimestamp(iso) {
  const seconds = Math.floor(new Date(iso).getTime() / 1000);
  return `<t:${seconds}:f> (<t:${seconds}:R>)`;
}

function parsePrefixedDropId(customId, prefix) {
  if (typeof customId !== "string" || !customId.startsWith(prefix)) {
    return null;
  }
  const dropId = customId.slice(prefix.length).trim();
  return dropId || null;
}

function inButtonCustomId(dropId) {
  return `${IN_BUTTON_PREFIX}${dropId}`;
}

function parseInButtonCustomId(customId) {
  return parsePrefixedDropId(customId, IN_BUTTON_PREFIX);
}

function qtyButtonCustomId(dropId) {
  return `${QTY_BUTTON_PREFIX}${dropId}`;
}

function parseQtyButtonCustomId(customId) {
  return parsePrefixedDropId(customId, QTY_BUTTON_PREFIX);
}

function outButtonCustomId(dropId) {
  return `${OUT_BUTTON_PREFIX}${dropId}`;
}

function parseOutButtonCustomId(customId) {
  return parsePrefixedDropId(customId, OUT_BUTTON_PREFIX);
}

function outConfirmCustomId(dropId) {
  return `${OUT_CONFIRM_PREFIX}${dropId}`;
}

function parseOutConfirmCustomId(customId) {
  return parsePrefixedDropId(customId, OUT_CONFIRM_PREFIX);
}

function outCancelCustomId(dropId) {
  return `${OUT_CANCEL_PREFIX}${dropId}`;
}

function parseOutCancelCustomId(customId) {
  return parsePrefixedDropId(customId, OUT_CANCEL_PREFIX);
}

function pickSelectCustomId(dropId) {
  return `${PICK_SELECT_PREFIX}${dropId}`;
}

function parsePickSelectCustomId(customId) {
  return parsePrefixedDropId(customId, PICK_SELECT_PREFIX);
}

function buildInButton(dropId, { disabled = false } = {}) {
  return new ButtonBuilder()
    .setCustomId(inButtonCustomId(dropId))
    .setLabel("In")
    .setStyle(ButtonStyle.Success)
    .setDisabled(Boolean(disabled));
}

function buildQtyButton(dropId, { disabled = false } = {}) {
  return new ButtonBuilder()
    .setCustomId(qtyButtonCustomId(dropId))
    .setLabel("Change quantity")
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(Boolean(disabled));
}

function buildOutButton(dropId, { disabled = false } = {}) {
  return new ButtonBuilder()
    .setCustomId(outButtonCustomId(dropId))
    .setLabel("Drop out")
    .setStyle(ButtonStyle.Danger)
    .setDisabled(Boolean(disabled));
}

function buildDropComponents(dropId, { disabled = false, maxPerPerson = null } = {}) {
  if (maxPerPerson == null) {
    return [new ActionRowBuilder().addComponents(buildInButton(dropId, { disabled }))];
  }
  return [
    new ActionRowBuilder().addComponents(
      buildInButton(dropId, { disabled }),
      buildQtyButton(dropId, { disabled }),
      buildOutButton(dropId, { disabled })
    ),
  ];
}

function buildQuantitySelectComponents(
  dropId,
  maxPerPerson,
  { currentQty = null, allowDropOut = false } = {}
) {
  const max = Math.min(Math.max(Number(maxPerPerson) || 1, 1), MAX_PER_PERSON_LIMIT);
  const options = [];
  for (let qty = 1; qty <= max; qty += 1) {
    options.push({
      label: `${qty} ${bottleWord(qty)}`,
      value: String(qty),
      default: currentQty === qty,
    });
  }
  if (allowDropOut && max < MAX_PER_PERSON_LIMIT) {
    options.push({
      label: "0 — Drop out",
      value: "0",
      default: false,
    });
  }
  const select = new StringSelectMenuBuilder()
    .setCustomId(pickSelectCustomId(dropId))
    .setPlaceholder(`Choose quantity (1–${max})`)
    .addOptions(options);
  return [new ActionRowBuilder().addComponents(select)];
}

function buildDropOutConfirmComponents(dropId) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(outConfirmCustomId(dropId))
        .setLabel("Confirm")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(outCancelCustomId(dropId))
        .setLabel("Keep me in")
        .setStyle(ButtonStyle.Secondary)
    ),
  ];
}

function resolveDropRenderState(drop, counts = {}) {
  const maxPerPerson = counts.maxPerPerson ?? drop.maxPerPerson ?? null;
  const signupCounts = {
    allocated: counts.allocated ?? 0,
    waitlisted: counts.waitlisted ?? 0,
    bottleLimit: counts.bottleLimit ?? drop.bottleLimit ?? null,
    maxPerPerson,
    allocatedBottles: counts.allocatedBottles,
  };
  let leftOver = 0;
  if (drop.status === "closed" && signupCounts.bottleLimit != null) {
    const taken =
      maxPerPerson != null
        ? (signupCounts.allocatedBottles ?? signupCounts.allocated)
        : signupCounts.allocated;
    leftOver = Math.max(0, signupCounts.bottleLimit - taken);
  }
  const imageName =
    drop.imageName || (drop.imagePath ? path.basename(drop.imagePath) : null);
  return { maxPerPerson, signupCounts, leftOver, imageName };
}

function buildDropEmbed(drop, counts = {}, { signups } = {}) {
  const { maxPerPerson, signupCounts, leftOver, imageName } = resolveDropRenderState(
    drop,
    counts
  );
  const embed = new EmbedBuilder()
    .setTitle(drop.bottleName)
    .setColor(DROP_EMBED_COLOR)
    .setFooter({ text: formatDropStatus(drop.status) });

  if (drop.description) {
    embed.setDescription(drop.description);
  }

  const fields = [];
  if (drop.price) {
    fields.push({ name: "Price", value: drop.price, inline: true });
  }
  if (drop.location) {
    fields.push({ name: "Pickup location", value: drop.location, inline: true });
  }
  if (signupCounts.bottleLimit != null) {
    fields.push({
      name: "Limit",
      value: String(signupCounts.bottleLimit),
      inline: true,
    });
  }
  if (maxPerPerson != null) {
    fields.push({
      name: "Max per person",
      value: String(maxPerPerson),
      inline: true,
    });
  }
  if (drop.closeTime) {
    fields.push({
      name: "Closes",
      value: discordTimestamp(drop.closeTime),
      inline: true,
    });
  }
  fields.push({
    name: "Sign-ups",
    value: formatSignupCounts(signupCounts),
    inline: false,
  });
  if (drop.status === "closed") {
    fields.push({
      name: "Allocated",
      value: formatAllocatedList(signups ?? [], { showQuantity: maxPerPerson != null }),
      inline: false,
    });
    if (leftOver > 0) {
      fields.push({
        name: "Bottles left over",
        value: `${leftOver} ${bottleWord(leftOver)}`,
        inline: true,
      });
    }
  }
  embed.addFields(fields);

  if (imageName) {
    embed.setImage(`attachment://${imageName}`);
  }
  return embed;
}

function resolveBottleTitle(drop) {
  const trimmed = typeof drop?.bottleName === "string" ? drop.bottleName.trim() : "";
  return truncateText(trimmed || "Bottle Drop", 256);
}

function buildMemberReplyMessage({
  title = "Bottle Drop",
  body = "",
  components = [],
  footer = null,
  accentColor = DROP_EMBED_COLOR,
} = {}) {
  const trimmedTitle = typeof title === "string" ? title.trim() : "";
  const headerText = `## ${truncateText(trimmedTitle || "Bottle Drop", 256)}`;
  const trimmedFooter = typeof footer === "string" ? footer.trim() : "";
  const footerText = trimmedFooter ? `-# ${truncateText(trimmedFooter, 256)}` : null;

  const container = new ContainerBuilder().setAccentColor(accentColor);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));

  const trimmedBody = typeof body === "string" ? body.trim() : "";
  if (trimmedBody) {
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    );
    const reservedChars = headerText.length + (footerText ? footerText.length : 0);
    const bodyBudget = Math.max(0, MAX_V2_TEXT_CHARS - reservedChars);
    const bodyText = truncateText(trimmedBody, bodyBudget);
    if (bodyText) {
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(bodyText));
    }
  }

  if (Array.isArray(components) && components.length > 0) {
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    );
    container.addActionRowComponents(...components);
  }

  if (footerText) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(footerText));
  }

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] },
  };
}

function joinReplyStatusLabel({ signup, drop } = {}) {
  if (!signup || signup.status === "removed") {
    return "Not signed up";
  }
  const maxPerPerson = drop?.maxPerPerson ?? null;
  const requested = signup.requestedQty ?? 1;
  const held = signup.heldQty ?? (signup.status === "allocated" ? 1 : 0);
  if (maxPerPerson == null || (maxPerPerson === 1 && requested === 1)) {
    if (signup.status === "allocated") return "Allocated";
    if (signup.status === "waitlist") return "Waitlisted";
    return "Not signed up";
  }
  if (held >= 1 && held === requested) return "Allocated";
  if (held >= 1 && held < requested) return "Partially filled";
  return "Waitlisted";
}

function buildJoinReplyMessage({ signup, position, drop } = {}) {
  const statusLabel = joinReplyStatusLabel({ signup, drop });
  const detail = formatJoinReply({ signup, position, drop });
  return buildMemberReplyMessage({
    title: resolveBottleTitle(drop),
    body: `**Status:** ${statusLabel}\n${detail}`,
  });
}

function buildQuantityPickerMessage(drop, { signup = null, position = null } = {}) {
  const hasExisting = Boolean(signup && signup.status !== "removed");
  const max = drop?.maxPerPerson ?? 1;
  const body = hasExisting
    ? formatMemberStatusPrompt(drop, signup, position)
    : `How many bottles do you want? (Max ${max} per person)`;
  const selectRows = buildQuantitySelectComponents(
    drop.id,
    max,
    hasExisting
      ? { currentQty: signup.requestedQty, allowDropOut: true }
      : {}
  );
  return buildMemberReplyMessage({
    title: resolveBottleTitle(drop),
    body,
    components: selectRows,
  });
}

function buildDropOutConfirmMessage(drop) {
  return buildMemberReplyMessage({
    title: resolveBottleTitle(drop),
    body: "Drop out of this drop?",
    components: buildDropOutConfirmComponents(drop.id),
  });
}

function buildMemberNoticeMessage({ drop = null, title = null, message = "" } = {}) {
  const resolvedTitle =
    typeof title === "string" && title.trim() ? title.trim() : resolveBottleTitle(drop);
  return buildMemberReplyMessage({
    title: resolvedTitle,
    body: message,
  });
}

function buildDropSettleResultPayload({
  drop = null,
  action,
  alreadySettled = false,
  posted = true,
  status = null,
} = {}) {
  const effectiveStatus =
    status ?? drop?.status ?? (action === "cancel" ? "canceled" : "closed");
  const body = formatDropPostUpdateReply({
    action,
    alreadySettled,
    posted,
    status: effectiveStatus,
  });
  return buildMemberReplyMessage({
    title: resolveBottleTitle(drop),
    body,
    footer: formatDropStatus(effectiveStatus),
    accentColor: posted ? DROP_EMBED_COLOR : WARNING_ACCENT_COLOR,
  });
}

function dropAccentColor(status) {
  if (status === "closed") return DROP_LOCKED_COLOR;
  if (status === "canceled") return DROP_CANCELED_COLOR;
  return DROP_EMBED_COLOR;
}

function buildDropContainer(
  drop,
  counts = {},
  { signups, disableActions = false, maxTextChars = MAX_V2_TEXT_CHARS } = {}
) {
  const { maxPerPerson, signupCounts, leftOver, imageName } = resolveDropRenderState(
    drop,
    counts
  );

  const container = new ContainerBuilder().setAccentColor(dropAccentColor(drop.status));

  const trimmedBottleName =
    typeof drop.bottleName === "string" ? drop.bottleName.trim() : "";
  const title = resolveBottleTitle(drop);
  let headerText = `## ${title}`;
  if (drop.status === "closed") {
    headerText = `## ${title}\n**Locked** — Final allocation`;
  } else if (drop.status === "canceled") {
    headerText = `## ${title}\n**Canceled** — This drop has been canceled.`;
  }
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));

  if (imageName) {
    const item = new MediaGalleryItemBuilder().setURL(`attachment://${imageName}`);
    if (trimmedBottleName) {
      item.setDescription(truncateText(trimmedBottleName, 1024));
    }
    container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(item));
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  const trimmedPrice = typeof drop.price === "string" ? drop.price.trim() : "";
  const trimmedLocation = typeof drop.location === "string" ? drop.location.trim() : "";
  const detailItems = [];
  if (trimmedPrice) {
    detailItems.push(`**Price:** ${truncateText(trimmedPrice, 100)}`);
  }
  if (trimmedLocation) {
    detailItems.push(`**Pickup:** ${truncateText(trimmedLocation, 200)}`);
  }
  if (signupCounts.bottleLimit != null) {
    detailItems.push(`**Bottles:** ${signupCounts.bottleLimit}`);
  }
  if (maxPerPerson != null) {
    detailItems.push(`**Max/person:** ${maxPerPerson}`);
  }

  const detailLines = [];
  if (detailItems.length > 0) {
    detailLines.push(detailItems.join(" · "));
  }
  if (drop.closeTime) {
    detailLines.push(`**Closes:** ${discordTimestamp(drop.closeTime)}`);
  }
  const signupLine = `**Sign-ups:** ${formatSignupCounts(signupCounts)}`;
  const detailsText =
    detailLines.length > 0 ? `${detailLines.join("\n")}\n\n${signupLine}` : signupLine;

  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(detailsText));

  const footerText = `-# ${formatDropStatus(drop.status)}`;
  const trimmedDescription =
    typeof drop.description === "string" ? drop.description.trim() : "";

  if (drop.status === "closed") {
    const leftOverText =
      leftOver > 0 ? `\n\n**Bottles left over:** ${leftOver} ${bottleWord(leftOver)}` : "";
    const allocatedPrefix = "**Allocated**\n";
    const allocatedBudget = Math.min(
      ALLOCATED_FIELD_LIMIT,
      Math.max(
        0,
        maxTextChars -
          headerText.length -
          detailsText.length -
          footerText.length -
          allocatedPrefix.length -
          leftOverText.length
      )
    );
    const allocatedLines = formatAllocatedList(signups ?? [], {
      showQuantity: maxPerPerson != null,
      maxLength: allocatedBudget,
    });
    const closedText = `${allocatedPrefix}${allocatedLines}${leftOverText}`;

    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    );
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(closedText));

    if (trimmedDescription) {
      const descLabel = truncateText("Bottle description", MAX_COLLAPSIBLE_LABEL);
      const descHint = truncateText(
        "Expand to view bottle details",
        MAX_COLLAPSIBLE_DESCRIPTION
      );
      const reservedChars =
        headerText.length +
        detailsText.length +
        closedText.length +
        footerText.length +
        descLabel.length +
        descHint.length;
      const descBudget = Math.max(0, maxTextChars - reservedChars);
      const descriptionText = truncateText(trimmedDescription, descBudget);
      if (descriptionText) {
        container.addCollapsibleComponents(
          new CollapsibleBuilder().addItems(
            new CollapsibleItemBuilder()
              .setLabel(descLabel)
              .setDescription(descHint)
              .setExpanded(false)
              .addTextDisplayComponents(new TextDisplayBuilder().setContent(descriptionText))
          )
        );
      }
    }
  } else if (trimmedDescription) {
    const reservedChars = headerText.length + detailsText.length + footerText.length;
    const descBudget = Math.max(0, maxTextChars - reservedChars);
    const descriptionText = truncateText(trimmedDescription, descBudget);
    if (descriptionText) {
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(descriptionText));
    }
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  const actionRows = buildDropComponents(drop.id, {
    disabled: Boolean(disableActions) || !isDropOpen(drop),
    maxPerPerson,
  });
  container.addActionRowComponents(...actionRows);

  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(footerText));

  return container;
}

function isDropOpen(drop) {
  return !drop?.status || drop.status === "open";
}

function buildDropMessage(
  drop,
  counts,
  { signups, dataDir = null, includeImage = false, replaceAttachments = false } = {}
) {
  const attachment =
    includeImage && dataDir && drop?.imagePath
      ? buildDropImageAttachment(dataDir, drop)
      : null;
  let effectiveDrop = drop;
  if (attachment && !drop.imageName) {
    effectiveDrop = { ...drop, imageName: attachment.name };
  } else if (includeImage && !attachment) {
    effectiveDrop = { ...drop, imagePath: null, imageName: null };
  }
  const payload = {
    flags: MessageFlags.IsComponentsV2,
    components: [buildDropContainer(effectiveDrop, counts, { signups })],
    allowedMentions: { parse: [] },
  };
  if (attachment) {
    payload.files = [attachment];
  }
  if (replaceAttachments) {
    payload.attachments = [];
  }
  return payload;
}

function buildStoredDropMessage(store, drop, options = {}) {
  const resolved =
    drop?.id && typeof store?.getDrop === "function" ? store.getDrop(drop.id) || drop : drop;
  const signups = typeof store?.listSignups === "function" ? store.listSignups(resolved.id) : [];
  const counts = countSignups(signups);
  return buildDropMessage(
    resolved,
    {
      allocated: counts.allocated,
      waitlisted: counts.waitlisted,
      bottleLimit: resolved.bottleLimit ?? null,
      ...(resolved.maxPerPerson != null
        ? {
            maxPerPerson: resolved.maxPerPerson,
            allocatedBottles: counts.allocatedBottles,
            requestedBottles: counts.requestedBottles,
            waitingBottles: counts.waitingBottles,
          }
        : {}),
    },
    {
      signups,
      dataDir: options.dataDir ?? store?.dataDir ?? null,
      includeImage: Boolean(options.includeImage),
      replaceAttachments: Boolean(options.replaceAttachments),
    }
  );
}

function formatMaxRaiseAnnouncement(drop, newMax, { pingRoleId = null } = {}) {
  const title = resolveBottleTitle(drop);
  const roleId =
    pingRoleId != null && String(pingRoleId).trim() ? String(pingRoleId).trim() : null;
  const headerText = `### Max per person raised to ${newMax}`;
  const base = `Max per person is now ${newMax} for ${title}. Already in? Press **Change quantity** to ask for more, until the drop is locked.`;
  const bodyText = roleId ? `<@&${roleId}> ${base}` : base;
  const container = new ContainerBuilder()
    .setAccentColor(DROP_EMBED_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(headerText),
      new TextDisplayBuilder().setContent(
        truncateText(bodyText, MAX_V2_TEXT_CHARS - headerText.length)
      )
    );
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: roleId ? { roles: [roleId] } : { parse: [] },
  };
}

async function replyToDropPost(client, interaction, drop, payload) {
  if (!drop?.channelId) return false;
  let channel =
    interaction?.channelId === drop.channelId && typeof interaction?.channel?.send === "function"
      ? interaction.channel
      : null;
  if (!channel && client?.channels) {
    channel =
      typeof client.channels.cache?.get === "function"
        ? client.channels.cache.get(drop.channelId)
        : null;
    if (!channel && typeof client.channels.fetch === "function") {
      channel = await client.channels.fetch(drop.channelId);
    }
  }
  if (typeof channel?.send !== "function") return false;
  const sendPayload = drop.messageId
    ? {
        ...payload,
        reply: { messageReference: drop.messageId, failIfNotExists: false },
      }
    : payload;
  await channel.send(sendPayload);
  return true;
}

async function editDropPost(client, drop, payload) {
  if (!drop?.messageId || !drop?.channelId) return false;
  const channels = client?.channels;
  if (!channels) return false;

  let channel = typeof channels.cache?.get === "function" ? channels.cache.get(drop.channelId) : null;
  if (!channel && typeof channels.fetch === "function") {
    channel = await channels.fetch(drop.channelId);
  }
  if (typeof channel?.messages?.edit !== "function") return false;
  await channel.messages.edit(drop.messageId, payload);
  return true;
}

export {
  ALLOCATED_FIELD_LIMIT,
  DROP_COMMAND_NAME,
  DROP_EMBED_COLOR,
  DROP_LOCKED_COLOR,
  DROP_CANCELED_COLOR,
  dropAccentColor,
  IN_BUTTON_PREFIX,
  QTY_BUTTON_PREFIX,
  OUT_BUTTON_PREFIX,
  OUT_CONFIRM_PREFIX,
  OUT_CANCEL_PREFIX,
  PICK_SELECT_PREFIX,
  DropCreateValidationError,
  parseDropCreateInput,
  parseDropCreatePrefill,
  readCreateOptions,
  hasAnyCreateOption,
  parseCloseTime,
  countSignups,
  signupCountsForDrop,
  formatSignupCounts,
  formatJoinReply,
  formatMemberStatusPrompt,
  formatDropClosedReply,
  formatDropStatus,
  formatDropSettleReply,
  formatDropPostUpdateReply,
  formatAllocatedList,
  formatMaxRaiseAnnouncement,
  ALLOCATED_TRUNCATION,
  discordTimestamp,
  inButtonCustomId,
  parseInButtonCustomId,
  qtyButtonCustomId,
  parseQtyButtonCustomId,
  outButtonCustomId,
  parseOutButtonCustomId,
  outConfirmCustomId,
  parseOutConfirmCustomId,
  outCancelCustomId,
  parseOutCancelCustomId,
  pickSelectCustomId,
  parsePickSelectCustomId,
  buildInButton,
  buildQtyButton,
  buildOutButton,
  buildDropComponents,
  buildQuantitySelectComponents,
  buildDropOutConfirmComponents,
  buildMemberReplyMessage,
  buildJoinReplyMessage,
  buildQuantityPickerMessage,
  buildDropOutConfirmMessage,
  buildMemberNoticeMessage,
  buildDropSettleResultPayload,
  buildDropEmbed,
  buildDropContainer,
  buildDropMessage,
  buildStoredDropMessage,
  editDropPost,
  replyToDropPost,
  isDropOpen,
};
