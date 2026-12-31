import {
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
} from "discord.js";
import {
  MAX_COLLAPSIBLE_DESCRIPTION,
  MAX_COLLAPSIBLE_LABEL,
  MAX_V2_TEXT_CHARS,
  allocateTextBudgets,
  truncateText,
} from "./discordV2.js";

const DEFAULT_SETTINGS = {
  modRole: "Moderator",
  adminRole: "Administrator",
  systemNotice: "true",
  dropChannel: "",
};

const SETTINGS_KEYS = Object.keys(DEFAULT_SETTINGS);

const SETTINGS_ACCENT_COLOR = 0xc4a35a;
const CHANNEL_MENTION_RE = /^<#(\d+)>$/;
const SNOWFLAKE_RE = /^\d+$/;

const SETTINGS_METADATA = Object.freeze({
  modRole: Object.freeze({
    label: "Mod role",
    description: "Role allowed to create and manage bottle drops.",
  }),
  adminRole: Object.freeze({
    label: "Admin role",
    description: "Role granted Administrator permission for bot commands.",
  }),
  systemNotice: Object.freeze({
    label: "System notice",
    description: "Whether the bot replies when a member lacks permission for a command.",
  }),
  dropChannel: Object.freeze({
    label: "Drop channel",
    description: "Channel where new bottle drops are posted (uses the current channel when unset).",
  }),
});

const SETTINGS_COMMANDS_TEXT = [
  "- `/settings get key:<key>` — Show one setting",
  "- `/settings set key:<key> value:<value>` — Override a setting for this server",
  "- `/settings reset key:<key>` — Reset a setting to the bot default",
].join("\n");

function formatInlineCode(value) {
  const text = String(value);
  if (!text.includes("`")) return `\`${text}\``;
  const maxRun = Math.max(...text.match(/`+/g).map((m) => m.length));
  const fence = "`".repeat(maxRun + 1);
  const needsSpace = text.startsWith("`") || text.endsWith("`");
  return needsSpace ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function formatSettingValue(key, value) {
  const isEmpty =
    value == null || (key === "dropChannel" ? String(value).trim() === "" : value === "");
  if (isEmpty) {
    return key === "dropChannel"
      ? "_(not set — drops post in the current channel)_"
      : "_(not set)_";
  }
  if (key === "dropChannel") {
    const trimmed = String(value).trim();
    const mentionMatch = trimmed.match(CHANNEL_MENTION_RE);
    if (mentionMatch) {
      return `<#${mentionMatch[1]}>`;
    }
    if (SNOWFLAKE_RE.test(trimmed)) {
      return `<#${trimmed}>`;
    }
  }
  return formatInlineCode(value);
}

function settingDescription(key) {
  return SETTINGS_METADATA[key]?.description ?? "";
}

function buildPrivateV2Reply(container) {
  return {
    flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] },
  };
}

function buildSettingsNoticeMessage({ title = "Server Settings", body = "" } = {}) {
  const trimmedTitle = typeof title === "string" ? title.trim() : "";
  const headerText = `## ${truncateText(trimmedTitle || "Server Settings", 256)}`;
  const container = new ContainerBuilder()
    .setAccentColor(SETTINGS_ACCENT_COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));

  const trimmedBody = typeof body === "string" ? body.trim() : "";
  if (trimmedBody) {
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    );
    const bodyBudget = Math.max(0, MAX_V2_TEXT_CHARS - headerText.length);
    const bodyText = truncateText(trimmedBody, bodyBudget);
    if (bodyText) {
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(bodyText));
    }
  }

  return buildPrivateV2Reply(container);
}

function buildSettingsShowMessage(settings = {}) {
  const headerText = "## Server Settings";
  const commandsText = SETTINGS_COMMANDS_TEXT;
  const rowsBudget = Math.max(0, MAX_V2_TEXT_CHARS - headerText.length - commandsText.length);

  const rawRows = SETTINGS_KEYS.map((key) => {
    const valueText = formatSettingValue(key, settings[key]);
    const description = settingDescription(key);
    const text = description
      ? `**\`${key}\`** — ${valueText}\n-# ${description}`
      : `**\`${key}\`** — ${valueText}`;
    return { id: key, text };
  });

  const allocatedRows = allocateTextBudgets(rawRows, rowsBudget);

  const container = new ContainerBuilder()
    .setAccentColor(SETTINGS_ACCENT_COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText))
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    );

  for (const row of allocatedRows) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(row.text));
  }

  container
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    )
    .addCollapsibleComponents(
      new CollapsibleBuilder().addItems(
        new CollapsibleItemBuilder()
          .setLabel(truncateText("Commands for changing settings", MAX_COLLAPSIBLE_LABEL))
          .setDescription(
            truncateText("View, override, or reset a setting", MAX_COLLAPSIBLE_DESCRIPTION)
          )
          .setExpanded(false)
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(commandsText))
      )
    );

  return buildPrivateV2Reply(container);
}

function formatSettingBody(summaryLine, key) {
  const description = settingDescription(key);
  return description ? `${summaryLine}\n-# ${description}` : summaryLine;
}

function buildSettingGetMessage(key, value) {
  return buildSettingsNoticeMessage({
    title: "Server Setting",
    body: formatSettingBody(`**\`${key}\`** is currently ${formatSettingValue(key, value)}`, key),
  });
}

function buildSettingSetMessage(key, value, { unchanged = false } = {}) {
  if (unchanged) {
    return buildSettingsNoticeMessage({
      title: "Server Setting Unchanged",
      body: formatSettingBody(
        `**\`${key}\`** already has that value (${formatSettingValue(key, value)}).`,
        key
      ),
    });
  }
  return buildSettingsNoticeMessage({
    title: "Server Setting Updated",
    body: formatSettingBody(`**\`${key}\`** set to ${formatSettingValue(key, value)}`, key),
  });
}

function buildSettingResetMessage(key, defaultValue) {
  return buildSettingsNoticeMessage({
    title: "Server Setting Reset",
    body: formatSettingBody(
      `**\`${key}\`** reset to default ${formatSettingValue(key, defaultValue)}`,
      key
    ),
  });
}

function resolveDefaults(defaultSettings = DEFAULT_SETTINGS) {
  return { ...DEFAULT_SETTINGS, ...(defaultSettings || {}) };
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveGuildId(guild) {
  if (guild == null || guild === "") return null;
  if (typeof guild === "object") {
    const id = guild.id ?? guild.guildId;
    return id ? String(id) : null;
  }
  return String(guild);
}

function guildFromInteraction(interaction) {
  if (!interaction) return null;
  if (interaction.guild?.id) return interaction.guild;
  const id = resolveGuildId(interaction.guildId);
  return id ? { id } : null;
}

function storedObject(store, key) {
  const value = store.get(key);
  return isPlainObject(value) ? value : null;
}

function storedDefaults(store, defaultSettings) {
  const fallback = resolveDefaults(defaultSettings);
  const existing = storedObject(store, "default");
  if (!existing) {
    store.set("default", fallback);
    return fallback;
  }
  return { ...fallback, ...existing };
}

function getSettings(store, defaultSettings, guild) {
  const defaults = storedDefaults(store, defaultSettings);
  const guildId = resolveGuildId(guild);
  if (!guildId) return { ...defaults };
  const guildConf = storedObject(store, guildId) || {};
  return { ...defaults, ...guildConf };
}

function writeSettings(store, id, newSettings) {
  const guildId = resolveGuildId(id);
  if (!guildId) return {};
  const defaults = storedDefaults(store);
  let settings = storedObject(store, guildId) || {};
  settings = { ...settings };
  for (const key in newSettings) {
    if (defaults[key] !== newSettings[key]) {
      settings[key] = newSettings[key];
    } else {
      delete settings[key];
    }
  }
  store.set(guildId, settings);
  return settings;
}

function isKnownSettingKey(key) {
  return SETTINGS_KEYS.includes(key);
}

export {
  DEFAULT_SETTINGS,
  SETTINGS_ACCENT_COLOR,
  SETTINGS_KEYS,
  SETTINGS_METADATA,
  resolveDefaults,
  resolveGuildId,
  guildFromInteraction,
  getSettings,
  writeSettings,
  isKnownSettingKey,
  formatSettingValue,
  buildSettingsNoticeMessage,
  buildSettingsShowMessage,
  buildSettingGetMessage,
  buildSettingSetMessage,
  buildSettingResetMessage,
};
