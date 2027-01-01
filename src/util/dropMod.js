import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { DropValidationError, MAX_PER_PERSON_LIMIT, PICKUP_STATUSES } from "../db/drops.js";
import {
  MAX_COLLAPSIBLE_DESCRIPTION,
  MAX_COLLAPSIBLE_LABEL,
  MAX_V2_TEXT_CHARS,
  PERMISSION_ACCENT_COLOR,
  buildNoticeV2Payload,
  truncateLines,
  truncateText,
} from "./discordV2.js";
import { DROP_EMBED_COLOR, formatDropStatus } from "./dropPost.js";
import { DEFAULT_SETTINGS, guildFromInteraction } from "./settings.js";

const PICKUP_BUTTON_PREFIX = "drop:pickup:";
const LIST_PAGE_BUTTON_PREFIX = "drop:list-page:";
const MAX_BUTTON_PREFIX = "drop:max:";
const MAX_MODAL_PREFIX = "drop:max-modal:";
const MAX_MODAL_FIELD_ID = "max_per_person";
const MOD_LIST_PAGE_SIZE = 5;
const MAX_PICKUP_BUTTON_USERS = MOD_LIST_PAGE_SIZE;
const WAITLIST_COLLAPSE_THRESHOLD = 5;
const LIST_DESCRIPTION_LIMIT = 4000;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const ROLE_MENTION_RE = /^<@&(\d+)>$/;
const CHANNEL_MENTION_RE = /^<#(\d+)>$/;
const SNOWFLAKE_RE = /^\d+$/;

const SIGNUP_CSV_HEADERS = Object.freeze([
  "section",
  "position",
  "user_id",
  "status",
  "requested_qty",
  "held_qty",
  "pickup_status",
  "joined_at",
  "removed_by",
  "removed_at",
]);

function mention(userId) {
  return `<@${userId}>`;
}

function parseRoleSetting(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  const mentionMatch = trimmed.match(ROLE_MENTION_RE);
  if (mentionMatch) {
    return { raw: trimmed, id: mentionMatch[1], name: null };
  }
  if (SNOWFLAKE_RE.test(trimmed)) {
    return { raw: trimmed, id: trimmed, name: trimmed };
  }
  return { raw: trimmed, id: null, name: trimmed };
}

function parseChannelSetting(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  const mentionMatch = trimmed.match(CHANNEL_MENTION_RE);
  if (mentionMatch) {
    return { raw: trimmed, id: mentionMatch[1], name: null };
  }
  if (SNOWFLAKE_RE.test(trimmed)) {
    return { raw: trimmed, id: trimmed, name: null };
  }
  const name = trimmed.replace(/^#/, "").trim();
  if (!name) return null;
  return { raw: trimmed, id: null, name };
}

function dropManageDeniedParts(modRole = DEFAULT_SETTINGS.modRole) {
  const parsed = parseRoleSetting(modRole);
  if (!parsed) {
    return {
      message: "No mod role is configured for /drop commands.",
      hint: "Ask an admin to set `modRole` with `/settings set`.",
    };
  }
  const display = parsed.id ? `<@&${parsed.id}>` : `\`${parsed.name}\``;
  return {
    message: `Only members with the ${display} role can use /drop commands.`,
    hint: null,
  };
}

function formatDropManageDenied(modRole = DEFAULT_SETTINGS.modRole) {
  const { message, hint } = dropManageDeniedParts(modRole);
  return hint ? `${message} ${hint}` : message;
}

function buildDropManageDeniedPayload(modRole = DEFAULT_SETTINGS.modRole) {
  const { message, hint } = dropManageDeniedParts(modRole);
  return buildNoticeV2Payload({
    title: "Moderator role required",
    message,
    hint,
    accentColor: PERMISSION_ACCENT_COLOR,
  });
}

const DROP_MANAGE_DENIED = formatDropManageDenied(DEFAULT_SETTINGS.modRole);

function collectionValues(collection) {
  if (!collection) return [];
  const source = collection.cache || collection;
  if (Array.isArray(source)) return source;
  if (typeof source.values === "function") return [...source.values()];
  return [];
}

function roleIdOf(role) {
  if (role == null) return null;
  if (typeof role === "object") return role.id != null ? String(role.id) : null;
  return String(role);
}

function memberHasRoleId(member, roleId) {
  if (!member || roleId == null || roleId === "") return false;
  const wanted = String(roleId);
  const roles = member.roles;
  if (!roles) return false;
  if (Array.isArray(roles)) {
    return roles.some((role) => roleIdOf(role) === wanted);
  }
  const cache = roles.cache || roles;
  if (Array.isArray(cache)) {
    return cache.some((role) => roleIdOf(role) === wanted);
  }
  if (typeof cache.has === "function") {
    return cache.has(roleId) || cache.has(wanted);
  }
  return false;
}

function findGuildRoleByName(guild, roleName) {
  if (!guild || !roleName) return null;
  const wanted = roleName.toLowerCase();
  for (const role of collectionValues(guild.roles)) {
    if (role?.name && String(role.name).toLowerCase() === wanted) {
      return role;
    }
  }
  return null;
}

function memberHasRoleName(member, roleName) {
  if (!member || !roleName) return false;
  const wanted = roleName.toLowerCase();
  for (const role of collectionValues(member.roles)) {
    if (role && typeof role === "object" && role.name && String(role.name).toLowerCase() === wanted) {
      return true;
    }
  }
  return false;
}

function resolveDropSettings(interaction, client, settings) {
  if (settings) return settings;
  if (interaction?.settings) return interaction.settings;
  const resolvedClient = client || interaction?.client;
  if (typeof resolvedClient?.getSettings === "function") {
    return resolvedClient.getSettings(guildFromInteraction(interaction));
  }
  return DEFAULT_SETTINGS;
}

function hasDropManagePermission(interaction, settings) {
  const effectiveSettings = resolveDropSettings(interaction, null, settings);
  const parsed = parseRoleSetting(effectiveSettings?.modRole);
  if (!parsed || !interaction?.member) return false;

  if (parsed.id && memberHasRoleId(interaction.member, parsed.id)) {
    return true;
  }

  if (parsed.name) {
    const guildRole = findGuildRoleByName(interaction.guild, parsed.name);
    if (guildRole && memberHasRoleId(interaction.member, guildRole.id)) {
      return true;
    }
    if (memberHasRoleName(interaction.member, parsed.name)) {
      return true;
    }
  }

  return false;
}

function isUsableGuildChannel(channel, guildId) {
  if (!channel || typeof channel.send !== "function") return false;
  if (guildId && channel.guildId !== guildId) return false;
  return true;
}

function findCachedChannelByName(client, interaction, name) {
  const wanted = name.toLowerCase();
  const guildId = interaction?.guildId;
  for (const channel of collectionValues(interaction?.guild?.channels)) {
    if (
      channel?.name &&
      String(channel.name).toLowerCase() === wanted &&
      isUsableGuildChannel(channel, guildId)
    ) {
      return channel;
    }
  }
  for (const channel of collectionValues(client?.channels)) {
    if (
      channel?.name &&
      String(channel.name).toLowerCase() === wanted &&
      isUsableGuildChannel(channel, guildId)
    ) {
      return channel;
    }
  }
  return null;
}

async function resolveConfiguredDropChannel(client, interaction, dropChannelSetting) {
  const parsed = parseChannelSetting(dropChannelSetting);
  if (!parsed) {
    return {
      configured: false,
      channel: interaction?.channel ?? null,
      channelId: interaction?.channelId ?? null,
      raw: null,
    };
  }

  let channel = null;
  if (parsed.id) {
    channel =
      interaction?.guild?.channels?.cache?.get?.(parsed.id) ??
      client?.channels?.cache?.get?.(parsed.id) ??
      null;
    if (!channel && typeof interaction?.guild?.channels?.fetch === "function") {
      try {
        channel = await interaction.guild.channels.fetch(parsed.id);
      } catch {
        channel = null;
      }
    }
    if (!channel && typeof client?.channels?.fetch === "function") {
      try {
        channel = await client.channels.fetch(parsed.id);
      } catch {
        channel = null;
      }
    }
  } else if (parsed.name) {
    channel = findCachedChannelByName(client, interaction, parsed.name);
  }

  if (!isUsableGuildChannel(channel, interaction?.guildId)) {
    return { configured: true, channel: null, channelId: null, raw: parsed.raw };
  }

  return {
    configured: true,
    channel,
    channelId: channel.id,
    raw: parsed.raw,
  };
}

function resolveCachedDropChannelId(client, interaction, dropChannelSetting) {
  const parsed = parseChannelSetting(dropChannelSetting);
  if (!parsed) return null;
  if (parsed.id) {
    const cached =
      interaction?.guild?.channels?.cache?.get?.(parsed.id) ??
      client?.channels?.cache?.get?.(parsed.id) ??
      null;
    if (cached && !isUsableGuildChannel(cached, interaction?.guildId)) {
      return null;
    }
    return parsed.id;
  }
  if (parsed.name) {
    return findCachedChannelByName(client, interaction, parsed.name)?.id ?? null;
  }
  return null;
}

function readDropRef(interaction) {
  const value = interaction?.options?.getString?.("drop");
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function findOpenDropInChannel(store, guildId, channelId) {
  const open = store.listDrops({ guildId, channelId, status: "open" });
  if (open.length === 1) return open[0];
  if (open.length > 1) {
    throw new DropValidationError(
      "Multiple open drops in this channel. Pass the drop option to choose one."
    );
  }
  return null;
}

function resolveModDrop(store, { guildId, channelId, defaultChannelId, dropRef } = {}) {
  if (!store || typeof store.listDrops !== "function") {
    throw new DropValidationError("Drop storage is not available.");
  }

  if (dropRef) {
    const byId = typeof store.getDrop === "function" ? store.getDrop(dropRef) : undefined;
    if (byId) {
      if (guildId && byId.guildId !== guildId) {
        throw new DropValidationError("That drop is not in this server.");
      }
      return byId;
    }

    const drops = store.listDrops({ guildId });
    const needle = dropRef.toLowerCase();
    const matches = drops.filter((drop) => drop.bottleName.toLowerCase() === needle);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new DropValidationError("Multiple drops match that name. Pass the drop id.");
    }
    throw new DropValidationError("That drop could not be found.");
  }

  const openInCurrent = findOpenDropInChannel(store, guildId, channelId);
  if (openInCurrent) return openInCurrent;

  const hasFallbackChannel = Boolean(defaultChannelId && defaultChannelId !== channelId);
  if (hasFallbackChannel) {
    const openInDefault = findOpenDropInChannel(store, guildId, defaultChannelId);
    if (openInDefault) return openInDefault;
  }

  const latestInCurrent = store.listDrops({ guildId, channelId })[0];
  if (latestInCurrent) return latestInCurrent;

  if (hasFallbackChannel) {
    const latestInDefault = store.listDrops({ guildId, channelId: defaultChannelId })[0];
    if (latestInDefault) return latestInDefault;
  }

  throw new DropValidationError(
    "No drop found in this channel. Create one with /drop create or pass the drop option."
  );
}

function rosterSections(signups = []) {
  return {
    allocated: signups.filter((row) => row.status === "allocated"),
    waitlist: signups.filter((row) => row.status === "waitlist"),
    removed: signups.filter((row) => row.status === "removed"),
  };
}

function formatPickupLabel(status) {
  if (status === "picked_up") return "picked up";
  if (status === "no_show") return "no-show";
  return "pending";
}

function formatModQuantity(row) {
  const requested = row.requestedQty ?? 1;
  const held = row.heldQty ?? (row.status === "allocated" ? 1 : 0);
  if (held !== requested) {
    return `×${held} of ${requested}`;
  }
  return `×${held}`;
}

function formatLastMaxChange(event) {
  if (!event || event.kind !== "max_change") return null;
  const before = event.before?.maxPerPerson;
  const after = event.after?.maxPerPerson;
  if (before == null || after == null) return null;
  const verb = after > before ? "raised" : "lowered";
  const actor = event.actorId ? ` by ${mention(event.actorId)}` : "";
  const seconds = Math.floor(new Date(event.at).getTime() / 1000);
  const timePart = Number.isFinite(seconds) ? ` at <t:${seconds}:t>` : "";
  return `Max ${verb} ${before} → ${after}${actor}${timePart}`;
}

function formatModListDescription(
  signups,
  bottleLimit,
  { maxPerPerson = null, lastMaxChange = null } = {}
) {
  const { allocated, waitlist } = rosterSections(signups);
  const showQty = maxPerPerson != null;
  let allocatedHeader;
  if (showQty) {
    const heldBottles = allocated.reduce((sum, row) => sum + (row.heldQty ?? 1), 0);
    allocatedHeader =
      bottleLimit == null
        ? `**Allocated** (${heldBottles} bottles)`
        : `**Allocated** (${heldBottles}/${bottleLimit} bottles)`;
  } else {
    allocatedHeader =
      bottleLimit == null
        ? `**Allocated** (${allocated.length})`
        : `**Allocated** (${allocated.length}/${bottleLimit})`;
  }
  const allocatedLines = allocated.map((row, index) => {
    const qtyPart = showQty ? ` ${formatModQuantity(row)}` : "";
    return `${index + 1}. ${mention(row.userId)}${qtyPart} — ${formatPickupLabel(row.pickupStatus)}`;
  });
  const waitlistLines = waitlist.map((row, index) => {
    const qtyPart = showQty ? ` ${formatModQuantity(row)}` : "";
    return `${index + 1}. ${mention(row.userId)}${qtyPart}`;
  });

  const parts = [];
  const lastMaxLine = formatLastMaxChange(lastMaxChange);
  if (lastMaxLine) {
    parts.push(lastMaxLine, "");
  }
  parts.push(
    allocatedHeader,
    allocatedLines.length ? allocatedLines.join("\n") : "_None_",
    "",
    `**Waitlist** (${waitlist.length})`,
    waitlistLines.length ? waitlistLines.join("\n") : "_None_"
  );
  let text = parts.join("\n");
  if (text.length > LIST_DESCRIPTION_LIMIT) {
    text = `${text.slice(0, LIST_DESCRIPTION_LIMIT - 48).trimEnd()}\n… Use /drop export for the full list.`;
  }
  return text;
}

function maxButtonCustomId(dropId) {
  return `${MAX_BUTTON_PREFIX}${dropId}`;
}

function parseMaxButtonCustomId(customId) {
  if (typeof customId !== "string" || !customId.startsWith(MAX_BUTTON_PREFIX)) {
    return null;
  }
  const dropId = customId.slice(MAX_BUTTON_PREFIX.length).trim();
  return dropId || null;
}

function maxModalCustomId(dropId) {
  return `${MAX_MODAL_PREFIX}${dropId}`;
}

function parseMaxModalCustomId(customId) {
  if (typeof customId !== "string" || !customId.startsWith(MAX_MODAL_PREFIX)) {
    return null;
  }
  const dropId = customId.slice(MAX_MODAL_PREFIX.length).trim();
  return dropId || null;
}

function buildChangeMaxButton(dropId, { disabled = false } = {}) {
  return new ButtonBuilder()
    .setCustomId(maxButtonCustomId(dropId))
    .setLabel("Change max")
    .setStyle(ButtonStyle.Primary)
    .setDisabled(Boolean(disabled));
}

function buildChangeMaxModal(drop) {
  const input = new TextInputBuilder()
    .setCustomId(MAX_MODAL_FIELD_ID)
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(2)
    .setPlaceholder("e.g. 2");
  if (drop?.maxPerPerson != null) {
    input.setValue(String(drop.maxPerPerson));
  }
  return new ModalBuilder()
    .setCustomId(maxModalCustomId(drop.id))
    .setTitle("Change max per person")
    .addLabelComponents(
      new LabelBuilder()
        .setLabel(`New max per person (1-${MAX_PER_PERSON_LIMIT})`)
        .setDescription(
          "Raising the max announces it by default. Lowering it does not take bottles away."
        )
        .setTextInputComponent(input)
    );
}

function formatMaxChangeReply(
  result,
  { announced = false, announceFailed = false, postUpdated = true } = {}
) {
  if (!result?.changed) {
    return `Max is already ${result.newMax}.`;
  }
  if (result.direction === "raise") {
    let text = `Max per person raised from ${result.previousMax} to ${result.newMax} for ${result.drop.bottleName}.`;
    if (announceFailed) {
      text += " The max change was saved, but the announcement post failed.";
    } else if (announced) {
      text += " Announcement posted.";
    } else {
      text += " Announcement skipped.";
    }
    if (!postUpdated) {
      text += " The drop post could not be updated.";
    }
    return text;
  }
  let text = `Max per person lowered from ${result.previousMax} to ${result.newMax} for ${result.drop.bottleName}.`;
  const postNote = postUpdated ? "" : " The drop post could not be updated.";
  if (Array.isArray(result.heldAboveNewMax) && result.heldAboveNewMax.length > 0) {
    const parts = result.heldAboveNewMax.map((row) => `${mention(row.userId)} (×${row.heldQty})`);
    const prefix = ` Still holding more than ${result.newMax}: `;
    const suffix = `. Nobody lost held bottles.${postNote}`;
    const budget = 1950 - text.length - prefix.length - suffix.length;
    let list = "";
    let shown = 0;
    for (const item of parts) {
      const candidate = list ? `${list}, ${item}` : item;
      if (candidate.length > budget) break;
      list = candidate;
      shown += 1;
    }
    const remaining = parts.length - shown;
    if (remaining > 0) {
      list = list ? `${list}, and ${remaining} more` : `${remaining} members`;
    }
    text += `${prefix}${list}${suffix}`;
  } else {
    text += postNote;
  }
  return text;
}

function pickupButtonCustomId(dropId, userId, pickupStatus, page = null) {
  if (page != null) {
    return `${PICKUP_BUTTON_PREFIX}${dropId}:${userId}:${pickupStatus}:${page}`;
  }
  return `${PICKUP_BUTTON_PREFIX}${dropId}:${userId}:${pickupStatus}`;
}

function parsePickupButtonCustomId(customId) {
  if (typeof customId !== "string" || !customId.startsWith(PICKUP_BUTTON_PREFIX)) {
    return null;
  }
  const parts = customId.slice(PICKUP_BUTTON_PREFIX.length).split(":");
  if (parts.length !== 3 && parts.length !== 4) return null;
  const [dropId, userId, pickupStatus, pageRaw] = parts;
  if (!dropId || !userId || !PICKUP_STATUSES.includes(pickupStatus)) {
    return null;
  }
  if (parts.length === 4) {
    if (!POSITIVE_INT_RE.test(pageRaw)) return null;
    return { dropId, userId, pickupStatus, page: Number(pageRaw) };
  }
  return { dropId, userId, pickupStatus };
}

function listPageButtonCustomId(dropId, direction, page) {
  return `${LIST_PAGE_BUTTON_PREFIX}${dropId}:${direction}:${page}`;
}

function parseListPageButtonCustomId(customId) {
  if (typeof customId !== "string" || !customId.startsWith(LIST_PAGE_BUTTON_PREFIX)) {
    return null;
  }
  const parts = customId.slice(LIST_PAGE_BUTTON_PREFIX.length).split(":");
  if (parts.length !== 3) return null;
  const [dropId, direction, pageRaw] = parts;
  if (!dropId || (direction !== "prev" && direction !== "next") || !POSITIVE_INT_RE.test(pageRaw)) {
    return null;
  }
  return { dropId, direction, page: Number(pageRaw) };
}

function formatModListHeader(drop, { allocated, waitlist, heldBottles, showQty }) {
  const title = truncateText(
    String(drop?.bottleName || "Bottle Drop").trim() || "Bottle Drop",
    256
  );
  const statusLabel = formatDropStatus(drop?.status);
  const memberWord = allocated.length === 1 ? "member" : "members";
  let summaryLine;
  if (showQty) {
    const bottlePart =
      drop?.bottleLimit == null
        ? `${heldBottles} bottles (${allocated.length} ${memberWord})`
        : `${heldBottles}/${drop.bottleLimit} bottles (${allocated.length} ${memberWord})`;
    summaryLine = `**Status:** ${statusLabel} · **Allocated:** ${bottlePart} · max ${drop.maxPerPerson}/person · **Waitlist:** ${waitlist.length}`;
  } else {
    const allocPart =
      drop?.bottleLimit == null
        ? `${allocated.length}`
        : `${allocated.length}/${drop.bottleLimit}`;
    summaryLine = `**Status:** ${statusLabel} · **Allocated:** ${allocPart} · **Waitlist:** ${waitlist.length}`;
  }
  return `## ${title}\n${summaryLine}`;
}

function buildModListPayload(
  drop,
  signups = [],
  { lastMaxChange = null, page = 1, pageSize = MOD_LIST_PAGE_SIZE, notice = null } = {}
) {
  const { allocated, waitlist } = rosterSections(signups);
  const showQty = drop.maxPerPerson != null;
  const heldBottles = showQty
    ? allocated.reduce((sum, row) => sum + (row.heldQty ?? 1), 0)
    : allocated.length;

  const resolvedPageSize = Math.min(
    Math.max(1, Math.trunc(Number(pageSize) || MOD_LIST_PAGE_SIZE)),
    MOD_LIST_PAGE_SIZE
  );
  const totalPages = Math.max(1, Math.ceil(allocated.length / resolvedPageSize));
  const safePage = Math.min(Math.max(1, Math.trunc(Number(page) || 1)), totalPages);
  const startIndex = (safePage - 1) * resolvedPageSize;
  const pageItems = allocated.slice(startIndex, startIndex + resolvedPageSize);
  const buttonPage = safePage > 1 ? safePage : null;

  const statusLabel = formatDropStatus(drop.status);
  const headerText = formatModListHeader(drop, {
    allocated,
    waitlist,
    heldBottles,
    showQty,
  });

  const lastMaxLine = formatLastMaxChange(lastMaxChange);
  const lastMaxText = lastMaxLine ? `**Last max change**\n${lastMaxLine}` : null;

  const allocatedCountLabel = showQty
    ? drop.bottleLimit == null
      ? `${heldBottles} bottles`
      : `${heldBottles}/${drop.bottleLimit} bottles`
    : drop.bottleLimit == null
      ? `${allocated.length}`
      : `${allocated.length}/${drop.bottleLimit}`;
  const allocatedHeading =
    totalPages > 1
      ? `**Allocated** (${allocatedCountLabel} · Page ${safePage}/${totalPages})`
      : `**Allocated** (${allocatedCountLabel})`;

  const allocatedRows = pageItems.map((row, offset) => {
    const position = startIndex + offset + 1;
    const qtyPart = showQty ? ` ${formatModQuantity(row)}` : "";
    return {
      row,
      position,
      text: `${position}. ${mention(row.userId)}${qtyPart} — ${formatPickupLabel(row.pickupStatus)}`,
    };
  });

  const trimmedNotice = typeof notice === "string" ? notice.trim() : "";
  const noticeText = trimmedNotice ? `-# ${truncateText(trimmedNotice, 256)}` : null;
  const footerText =
    totalPages > 1 ? `-# ${statusLabel} · Page ${safePage}/${totalPages}` : `-# ${statusLabel}`;

  const allocatedEmptyText = `${allocatedHeading}\n_None_`;
  const usedChars =
    headerText.length +
    (lastMaxText ? lastMaxText.length : 0) +
    (allocatedRows.length > 0
      ? allocatedHeading.length + allocatedRows.reduce((sum, item) => sum + item.text.length, 0)
      : allocatedEmptyText.length) +
    (noticeText ? noticeText.length : 0) +
    footerText.length;

  const container = new ContainerBuilder()
    .setAccentColor(DROP_EMBED_COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));

  if (lastMaxText) {
    container
      .addSeparatorComponents(
        new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
      )
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(lastMaxText));
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  if (allocatedRows.length === 0) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(allocatedEmptyText));
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(allocatedHeading));
    for (const item of allocatedRows) {
      container.addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(item.text))
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(pickupButtonCustomId(drop.id, item.row.userId, "picked_up", buttonPage))
              .setLabel(`Picked up #${item.position}`)
              .setStyle(ButtonStyle.Success)
              .setDisabled(item.row.pickupStatus === "picked_up")
          )
      );
    }
    container.addActionRowComponents(
      new ActionRowBuilder().addComponents(
        ...allocatedRows.map((item) =>
          new ButtonBuilder()
            .setCustomId(pickupButtonCustomId(drop.id, item.row.userId, "no_show", buttonPage))
            .setLabel(`No-show #${item.position}`)
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(item.row.pickupStatus === "no_show")
        )
      )
    );
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  if (waitlist.length === 0) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent("**Waitlist** (0)\n_None_")
    );
  } else {
    const waitlistLines = waitlist.map((row, index) => {
      const qtyPart = showQty ? ` ${formatModQuantity(row)}` : "";
      return `${index + 1}. ${mention(row.userId)}${qtyPart}`;
    });
    if (waitlist.length <= WAITLIST_COLLAPSE_THRESHOLD) {
      const prefix = `**Waitlist** (${waitlist.length})\n`;
      const budget = Math.max(0, MAX_V2_TEXT_CHARS - usedChars - prefix.length);
      const fitted = truncateLines(waitlistLines, budget);
      const waitlistText = fitted ? `${prefix}${fitted}` : prefix.trimEnd();
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(waitlistText));
    } else {
      const budget = Math.max(0, MAX_V2_TEXT_CHARS - usedChars);
      const fitted = truncateLines(waitlistLines, budget) || "_None_";
      container.addCollapsibleComponents(
        new CollapsibleBuilder().addItems(
          new CollapsibleItemBuilder()
            .setLabel(truncateText(`Waitlist (${waitlist.length})`, MAX_COLLAPSIBLE_LABEL))
            .setDescription(
              truncateText("Expand to view waitlisted members", MAX_COLLAPSIBLE_DESCRIPTION)
            )
            .setExpanded(false)
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(fitted))
        )
      );
    }
  }

  const showChangeMax = drop.maxPerPerson != null && drop.status === "open";
  const controlButtons = [];
  if (totalPages > 1) {
    controlButtons.push(
      new ButtonBuilder()
        .setCustomId(listPageButtonCustomId(drop.id, "prev", Math.max(1, safePage - 1)))
        .setLabel("Prev")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage <= 1),
      new ButtonBuilder()
        .setCustomId(listPageButtonCustomId(drop.id, "next", Math.min(totalPages, safePage + 1)))
        .setLabel("Next")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage >= totalPages)
    );
  }
  if (showChangeMax) {
    controlButtons.push(buildChangeMaxButton(drop.id));
  }

  if (controlButtons.length > 0) {
    container
      .addSeparatorComponents(
        new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
      )
      .addActionRowComponents(new ActionRowBuilder().addComponents(...controlButtons));
  }

  if (noticeText) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(noticeText));
  }
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(footerText));

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] },
  };
}

function escapeCsvField(value) {
  if (value == null) return "";
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function buildSignupCsv(signups = []) {
  const { allocated, waitlist, removed } = rosterSections(signups);
  const lines = [SIGNUP_CSV_HEADERS.join(",")];
  const append = (section, rows) => {
    for (const [index, row] of rows.entries()) {
      const requested = row.requestedQty ?? 1;
      const held = row.heldQty ?? (row.status === "allocated" ? 1 : 0);
      lines.push(
        [
          section,
          index + 1,
          row.userId,
          row.status,
          requested,
          held,
          row.pickupStatus,
          row.joinedAt ?? "",
          row.removedBy ?? "",
          row.removedAt ?? "",
        ]
          .map(escapeCsvField)
          .join(",")
      );
    }
  };
  append("allocated", allocated);
  append("waitlist", waitlist);
  append("removed", removed);
  return `${lines.join("\r\n")}\r\n`;
}

function csvFilename(drop) {
  const slug =
    String(drop?.bottleName || "drop")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "drop";
  return `${slug}.csv`;
}

function formatRemoveReply(result) {
  if (result?.alreadyRemoved) {
    return `${mention(result.signup.userId)} is already off the list.`;
  }
  let text = `Removed ${mention(result.signup.userId)} from the list.`;
  const redistributed = result?.redistributed;
  if (Array.isArray(redistributed) && redistributed.length > 0) {
    if (
      redistributed.length === 1 &&
      redistributed[0].before?.status === "waitlist" &&
      redistributed[0].after?.status === "allocated"
    ) {
      text += ` ${mention(redistributed[0].userId)} moved up from the waitlist.`;
    } else {
      const summary = redistributed
        .map((change) => `${mention(change.userId)} (now ×${change.after.heldQty})`)
        .join(", ");
      text += ` Freed bottles went to ${summary}.`;
    }
  } else if (result?.promoted) {
    text += ` ${mention(result.promoted.userId)} moved up from the waitlist.`;
  }
  return text;
}

function formatPickupReply(signup) {
  if (signup.pickupStatus === "no_show") {
    return `Marked ${mention(signup.userId)} as a no-show.`;
  }
  return `Marked ${mention(signup.userId)} as ${formatPickupLabel(signup.pickupStatus)}.`;
}

function dropAutocompleteChoices(drops, query = "") {
  const needle = String(query).trim().toLowerCase();
  return drops
    .filter((drop) => {
      if (!needle) return true;
      return (
        drop.bottleName.toLowerCase().includes(needle) || drop.id.toLowerCase().includes(needle)
      );
    })
    .slice(0, 25)
    .map((drop) => ({
      name: `${drop.bottleName} (${drop.status})`.slice(0, 100),
      value: drop.id,
    }));
}

export {
  DROP_MANAGE_DENIED,
  LIST_PAGE_BUTTON_PREFIX,
  MAX_BUTTON_PREFIX,
  MAX_MODAL_FIELD_ID,
  MAX_MODAL_PREFIX,
  MAX_PICKUP_BUTTON_USERS,
  MOD_LIST_PAGE_SIZE,
  PICKUP_BUTTON_PREFIX,
  SIGNUP_CSV_HEADERS,
  WAITLIST_COLLAPSE_THRESHOLD,
  buildChangeMaxButton,
  buildChangeMaxModal,
  buildDropManageDeniedPayload,
  buildModListPayload,
  buildSignupCsv,
  csvFilename,
  dropAutocompleteChoices,
  escapeCsvField,
  formatDropManageDenied,
  formatLastMaxChange,
  formatMaxChangeReply,
  formatModListDescription,
  formatPickupLabel,
  formatPickupReply,
  formatRemoveReply,
  hasDropManagePermission,
  listPageButtonCustomId,
  maxButtonCustomId,
  maxModalCustomId,
  parseChannelSetting,
  parseListPageButtonCustomId,
  parseMaxButtonCustomId,
  parseMaxModalCustomId,
  parsePickupButtonCustomId,
  parseRoleSetting,
  pickupButtonCustomId,
  readDropRef,
  resolveCachedDropChannelId,
  resolveConfiguredDropChannel,
  resolveDropSettings,
  resolveModDrop,
  rosterSections,
};
