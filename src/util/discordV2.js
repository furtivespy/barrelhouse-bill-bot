import {
  ComponentType,
  ContainerBuilder,
  MessageFlags,
  TextDisplayBuilder,
} from "discord.js";

const MAX_V2_TEXT_CHARS = 4000;
const MAX_V2_COMPONENTS = 40;
const MAX_MESSAGE_FILES = 10;
const MAX_COLLAPSIBLE_LABEL = 100;
const MAX_COLLAPSIBLE_DESCRIPTION = 100;
const ERROR_ACCENT_COLOR = 0xed4245;
const PERMISSION_ACCENT_COLOR = 0xe67e22;
const WARNING_ACCENT_COLOR = 0xf0b232;

function truncateText(text, maxLength) {
  const str = String(text ?? "");
  if (maxLength <= 0) return "";
  if (str.length <= maxLength) return str;
  if (maxLength <= 3) return str.slice(0, maxLength);
  return `${str.slice(0, maxLength - 3)}...`;
}

/**
 * Truncates a newline-delimited list on whole-line boundaries so Discord
 * timestamps (`<t:...:R>`) and markdown links (`[text](url)`) are never sliced
 * mid-tag. Appends `… and N more` when lines are omitted.
 */
function truncateLines(input, maxLength) {
  if (maxLength <= 0) return "";
  const lines = Array.isArray(input)
    ? input.map((line) => String(line ?? ""))
    : String(input ?? "").split("\n");

  if (lines.length === 0) return "";

  const full = lines.join("\n");
  if (full.length <= maxLength) return full;

  const kept = [];
  let usedChars = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const remaining = lines.length - (i + 1);
    const suffix = remaining > 0 ? `\n… and ${remaining} more` : "";
    const nextUsed = kept.length > 0 ? usedChars + 1 + line.length : line.length;
    if (nextUsed + suffix.length <= maxLength) {
      kept.push(line);
      usedChars = nextUsed;
    } else {
      break;
    }
  }

  const omitted = lines.length - kept.length;
  if (omitted === 0) {
    return kept.join("\n");
  }
  if (kept.length > 0) {
    return `${kept.join("\n")}\n… and ${omitted} more`;
  }

  const fallback = `… and ${omitted} more`;
  if (fallback.length <= maxLength) {
    return fallback;
  }
  return truncateText(fallback, maxLength);
}

function allocateTextBudgets(sections, totalBudget) {
  const normalized = sections
    .map((section) => ({
      ...section,
      text: String(section.text ?? "").trim(),
    }))
    .filter((section) => section.text.length > 0);

  if (normalized.length === 0 || totalBudget <= 0) return [];

  const totalLength = normalized.reduce((sum, s) => sum + s.text.length, 0);
  if (totalLength <= totalBudget) {
    return normalized;
  }

  // Water-filling: shorter sections keep their full content while longer
  // sections split the remaining character budget evenly.
  const indexed = normalized.map((section, index) => ({ section, index }));
  indexed.sort((a, b) => a.section.text.length - b.section.text.length);

  let remainingBudget = totalBudget;
  const allocated = new Array(normalized.length);

  for (let i = 0; i < indexed.length; i++) {
    const remainingCount = indexed.length - i;
    const share = Math.floor(remainingBudget / remainingCount);
    const { section, index } = indexed[i];
    if (section.text.length <= share) {
      allocated[index] = section;
      remainingBudget -= section.text.length;
    } else if (share >= 1) {
      const text = section.lineBoundary
        ? truncateLines(section.text, share)
        : truncateText(section.text, share);
      if (text.length > 0) {
        allocated[index] = { ...section, text };
        remainingBudget -= text.length;
      } else {
        allocated[index] = null;
      }
    } else {
      allocated[index] = null;
    }
  }

  return allocated.filter(Boolean);
}

function toPlainComponent(component) {
  if (!component || typeof component !== "object") return null;
  if (typeof component.toJSON === "function") {
    try {
      return component.toJSON();
    } catch {
      // Fall back to builder internals if an incomplete builder throws in toJSON().
    }
  }
  if (component.data && typeof component.data === "object") {
    return {
      ...component.data,
      components: component.components ?? component.data.components,
      items: component.items ?? component.data.items,
    };
  }
  return component;
}

function walkV2Components(components, visitor) {
  const walk = (raw) => {
    const comp = toPlainComponent(raw);
    if (!comp) return;
    visitor(comp);
    if (comp.accessory) {
      walk(comp.accessory);
    }
    if (Array.isArray(comp.components)) {
      for (const child of comp.components) walk(child);
    }
    if (Array.isArray(comp.items)) {
      for (const rawItem of comp.items) {
        const item = toPlainComponent(rawItem);
        if (Array.isArray(item?.components)) {
          for (const child of item.components) walk(child);
        }
      }
    }
  };
  for (const component of components || []) walk(component);
}

function countV2Components(components) {
  let count = 0;
  walkV2Components(components, () => {
    count += 1;
  });
  return count;
}

function countV2TextDisplayChars(components) {
  let chars = 0;
  walkV2Components(components, (comp) => {
    if (comp.type === ComponentType.TextDisplay && typeof comp.content === "string") {
      chars += comp.content.length;
    }
  });
  return chars;
}

function extractV2ComponentText(component) {
  const data = toPlainComponent(component);
  if (!data) return [];

  if (data.type === ComponentType.TextDisplay) {
    return typeof data.content === "string" && data.content.length > 0 ? [data.content] : [];
  }

  if (data.type === ComponentType.Container || data.type === ComponentType.Section) {
    const children = Array.isArray(data.components) ? data.components : [];
    return children.flatMap(extractV2ComponentText);
  }

  if (data.type === ComponentType.Collapsible) {
    const items = Array.isArray(data.items) ? data.items : [];
    return items.flatMap((rawItem) => {
      const item = toPlainComponent(rawItem);
      const parts = [];
      if (typeof item?.label === "string" && item.label.length > 0) {
        parts.push(item.label);
      }
      if (typeof item?.description === "string" && item.description.length > 0) {
        parts.push(item.description);
      }
      if (Array.isArray(item?.components)) {
        parts.push(...item.components.flatMap(extractV2ComponentText));
      }
      return parts;
    });
  }

  return [];
}

function extractV2Text(components) {
  if (!Array.isArray(components) || components.length === 0) return [];
  return components.flatMap(extractV2ComponentText);
}

function hasComponentsV2Flag(messageOrPayload) {
  if (!messageOrPayload || typeof messageOrPayload !== "object") {
    return false;
  }
  const flags = messageOrPayload.flags;
  if (typeof flags?.has === "function") {
    return Boolean(flags.has(MessageFlags.IsComponentsV2));
  }
  if (Array.isArray(flags)) {
    return flags.includes(MessageFlags.IsComponentsV2);
  }
  if (typeof flags === "bigint") {
    return (flags & BigInt(MessageFlags.IsComponentsV2)) !== 0n;
  }
  if (typeof flags === "number" && Number.isInteger(flags)) {
    return (BigInt(flags) & BigInt(MessageFlags.IsComponentsV2)) !== 0n;
  }
  return false;
}

function isHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function buildNoticeV2Payload({
  title = null,
  message = "",
  hint = null,
  accentColor = ERROR_ACCENT_COLOR,
  ephemeral = false,
} = {}) {
  const trimmedTitle = typeof title === "string" ? title.trim() : "";
  const headerText = trimmedTitle ? `### ${truncateText(trimmedTitle, 256)}` : null;

  const trimmedHint = typeof hint === "string" ? hint.trim() : "";
  const hintText = trimmedHint ? `-# ${truncateText(trimmedHint, 256)}` : null;

  const trimmedMessage = typeof message === "string" ? message.trim() : "";
  const reservedChars =
    (headerText ? headerText.length : 0) + (hintText ? hintText.length : 0);
  const bodyBudget = Math.max(0, MAX_V2_TEXT_CHARS - reservedChars);
  const bodyText = truncateText(trimmedMessage, bodyBudget);

  const container = new ContainerBuilder().setAccentColor(accentColor);
  if (headerText) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));
  }
  if (bodyText) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(bodyText));
  }
  if (hintText) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(hintText));
  }
  if (!headerText && !bodyText && !hintText) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent("Something went wrong.")
    );
  }

  return {
    flags: ephemeral
      ? MessageFlags.Ephemeral | MessageFlags.IsComponentsV2
      : MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] },
  };
}

export {
  MAX_V2_TEXT_CHARS,
  MAX_V2_COMPONENTS,
  MAX_MESSAGE_FILES,
  MAX_COLLAPSIBLE_LABEL,
  MAX_COLLAPSIBLE_DESCRIPTION,
  ERROR_ACCENT_COLOR,
  PERMISSION_ACCENT_COLOR,
  WARNING_ACCENT_COLOR,
  truncateText,
  truncateLines,
  allocateTextBudgets,
  toPlainComponent,
  walkV2Components,
  countV2Components,
  countV2TextDisplayChars,
  extractV2Text,
  hasComponentsV2Flag,
  isHttpUrl,
  buildNoticeV2Payload,
};
