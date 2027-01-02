import { ComponentType, MessageFlags } from "discord.js";
import {
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  countV2Components,
  countV2TextDisplayChars,
  extractV2Text,
  hasComponentsV2Flag,
  toPlainComponent,
  walkV2Components,
} from "../../src/util/discordV2.js";

function dropPostContainer(payload) {
  return toPlainComponent(payload?.components?.[0]);
}

function dropPostText(payload) {
  return extractV2Text(payload?.components).join("\n");
}

function dropPostButtons(payload) {
  const buttons = [];
  walkV2Components(payload?.components, (comp) => {
    if (comp.type === ComponentType.Button) {
      buttons.push(comp);
    }
  });
  return buttons;
}

function dropPostMediaUrls(payload) {
  const urls = [];
  walkV2Components(payload?.components, (comp) => {
    if (comp.type === ComponentType.MediaGallery && Array.isArray(comp.items)) {
      for (const item of comp.items) {
        if (item?.media?.url) {
          urls.push(item.media.url);
        }
      }
    }
  });
  return urls;
}

function dropPostFooter(payload) {
  const texts = extractV2Text(payload?.components);
  const last = texts.at(-1) || "";
  return last.startsWith("-# ") ? last.slice(3) : last;
}

function dropPostSelectMenus(payload) {
  const selects = [];
  walkV2Components(payload?.components, (comp) => {
    if (comp.type === ComponentType.StringSelect) {
      selects.push(comp);
    }
  });
  return selects;
}

function dropPostCollapsibles(payload) {
  const collapsibles = [];
  walkV2Components(payload?.components, (comp) => {
    if (comp.type === ComponentType.Collapsible) {
      collapsibles.push(comp);
    }
  });
  return collapsibles;
}

function isEphemeralPayload(payload) {
  const flags = payload?.flags;
  if (typeof flags?.has === "function") {
    return Boolean(flags.has(MessageFlags.Ephemeral));
  }
  if (Array.isArray(flags)) {
    return flags.includes(MessageFlags.Ephemeral);
  }
  if (typeof flags === "bigint") {
    return (flags & BigInt(MessageFlags.Ephemeral)) !== 0n;
  }
  if (typeof flags === "number" && Number.isInteger(flags)) {
    return (BigInt(flags) & BigInt(MessageFlags.Ephemeral)) !== 0n;
  }
  return false;
}

function hasSafeAllowedMentions(payload, { allowedRoleIds = null } = {}) {
  const allowed = payload?.allowedMentions;
  if (!allowed || typeof allowed !== "object") return false;
  if (Array.isArray(allowedRoleIds)) {
    return (
      Array.isArray(allowed.roles) &&
      allowed.roles.length === allowedRoleIds.length &&
      allowed.roles.every((id, idx) => id === allowedRoleIds[idx]) &&
      allowed.parse === undefined
    );
  }
  return Array.isArray(allowed.parse) && allowed.parse.length === 0;
}

function isValidV2Message(payload, options = {}) {
  return (
    hasComponentsV2Flag(payload) &&
    payload?.content === undefined &&
    payload?.embeds === undefined &&
    hasSafeAllowedMentions(payload, options) &&
    Array.isArray(payload?.components) &&
    payload.components.length >= 1 &&
    countV2Components(payload.components) <= MAX_V2_COMPONENTS &&
    countV2TextDisplayChars(payload.components) <= MAX_V2_TEXT_CHARS
  );
}

function isValidDropV2Payload(payload, options = {}) {
  return (
    isValidV2Message(payload, options) &&
    payload.components.length === 1 &&
    dropPostContainer(payload)?.type === ComponentType.Container
  );
}

export {
  dropPostButtons,
  dropPostCollapsibles,
  dropPostContainer,
  dropPostFooter,
  dropPostMediaUrls,
  dropPostSelectMenus,
  dropPostText,
  isEphemeralPayload,
  isValidDropV2Payload,
  isValidV2Message,
};
