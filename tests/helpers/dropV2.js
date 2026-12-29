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

function isValidV2Message(payload) {
  return (
    hasComponentsV2Flag(payload) &&
    payload?.content === undefined &&
    payload?.embeds === undefined &&
    Array.isArray(payload?.allowedMentions?.parse) &&
    payload.allowedMentions.parse.length === 0 &&
    Array.isArray(payload?.components) &&
    payload.components.length >= 1 &&
    countV2Components(payload.components) <= MAX_V2_COMPONENTS &&
    countV2TextDisplayChars(payload.components) <= MAX_V2_TEXT_CHARS
  );
}

function isValidDropV2Payload(payload) {
  return (
    isValidV2Message(payload) &&
    payload.components.length === 1 &&
    dropPostContainer(payload)?.type === ComponentType.Container
  );
}

export {
  dropPostButtons,
  dropPostContainer,
  dropPostFooter,
  dropPostMediaUrls,
  dropPostSelectMenus,
  dropPostText,
  isEphemeralPayload,
  isValidDropV2Payload,
  isValidV2Message,
};
