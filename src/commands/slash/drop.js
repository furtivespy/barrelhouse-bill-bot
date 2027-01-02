import { randomUUID } from "node:crypto";
import {
  InteractionContextType,
  SlashCommandBuilder,
  MessageFlags,
} from "discord.js";
import SlashCommand from "../../base/SlashCommand.js";
import {
  DraftPublishingError,
  DropAlreadySettledError,
  DropLimitBelowHeldError,
  DropNotFoundError,
  DropNotOpenError,
  DropValidationError,
  LegacyDropError,
  MAX_PER_PERSON_LIMIT,
  QuantityExceedsMaxError,
  SignupNotFoundError,
  requiredMaxPerPerson,
} from "../../db/drops.js";
import { ERROR_ACCENT_COLOR, buildNoticeV2Payload } from "../../util/discordV2.js";
import {
  DropImageError,
  deleteStoredImage,
  finalizeDraftImageForDrop,
  saveDraftImageFromSource,
  saveDropImageFromSource,
} from "../../util/dropImages.js";
import {
  MAX_MODAL_FIELD_ID,
  buildChangeMaxModal,
  buildDropManageDeniedPayload,
  buildExportResultPayload,
  buildMaxChangeResultPayload,
  buildModListPayload,
  buildPickupResultPayload,
  buildRemoveResultPayload,
  dropAutocompleteChoices,
  formatPickupReply,
  hasDropManagePermission,
  parseListPageButtonCustomId,
  parseMaxButtonCustomId,
  parseMaxModalCustomId,
  parsePickupButtonCustomId,
  readDropRef,
  resolveCachedDropChannelId,
  resolveConfiguredDropChannel,
  resolveDropSettings,
  resolveModDrop,
} from "../../util/dropMod.js";
import {
  DROP_COMMAND_NAME,
  DropCreateValidationError,
  buildDropMessage,
  buildDropOutConfirmMessage,
  buildDropSettleResultPayload,
  buildJoinReplyMessage,
  buildMemberNoticeMessage,
  buildQuantityPickerMessage,
  buildStoredDropMessage,
  editDropPost,
  formatDropClosedReply,
  formatDropSettleReply,
  formatMaxRaiseAnnouncement,
  hasAnyCreateOption,
  isDropOpen,
  parseDropCreatePrefill,
  parseInButtonCustomId,
  parseOutButtonCustomId,
  parseOutCancelCustomId,
  parseOutConfirmCustomId,
  parsePickSelectCustomId,
  parseQtyButtonCustomId,
  readCreateOptions,
  replyToDropPost,
  signupCountsForDrop,
} from "../../util/dropPost.js";
import {
  buildEditDropPayload,
  buildResumePromptPayload,
  buildStepModal,
  buildWizardCanceledPayload,
  buildWizardPublishConfirmationPayload,
  buildWizardStepPayload,
  extractPictureModalSource,
  extractValidPartialModalFields,
  firstMissingStep,
  isDraftPublishable,
  missingDraftFields,
  nextWizardStepAfter,
  parseBasicsModal,
  parseCountsModal,
  parseEditButtonCustomId,
  parseEditModalCustomId,
  parsePickupModal,
  parseWizardButtonCustomId,
  parseWizardModalCustomId,
  parseWizardSelectCustomId,
  previousWizardStep,
} from "../../util/dropWizard.js";
import { resolveTimeZone } from "../../util/timeZone.js";

function addDropOption(subcommand) {
  return subcommand.addStringOption((option) =>
    option
      .setName("drop")
      .setDescription("Drop id or bottle name (defaults to this channel)")
      .setRequired(false)
      .setAutocomplete(true)
  );
}

function mergeEphemeralFlags(flags) {
  if (flags == null) return MessageFlags.Ephemeral;
  if (Array.isArray(flags)) {
    return flags.includes(MessageFlags.Ephemeral)
      ? flags
      : [MessageFlags.Ephemeral, ...flags];
  }
  if (typeof flags === "bigint") {
    return flags | BigInt(MessageFlags.Ephemeral);
  }
  if (typeof flags === "number" && Number.isInteger(flags)) {
    return flags | MessageFlags.Ephemeral;
  }
  return MessageFlags.Ephemeral;
}

async function replyPrivately(interaction, content, extras = {}) {
  const payload = { ...extras, flags: mergeEphemeralFlags(extras.flags) };
  if (content != null && content !== "") {
    payload.content = content;
  }
  if (interaction?.deferred && typeof interaction.editReply === "function") {
    const edit = { ...extras };
    if (payload.content !== undefined) {
      edit.content = payload.content;
    }
    await interaction.editReply(edit);
    return;
  }
  if (interaction?.replied && typeof interaction.followUp === "function") {
    await interaction.followUp(payload);
    return;
  }
  if (typeof interaction?.reply === "function") {
    await interaction.reply(payload);
  }
}

async function deferPrivately(interaction) {
  if (!interaction.deferred && !interaction.replied && typeof interaction.deferReply === "function") {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }
}

async function deferComponentUpdate(interaction) {
  if (interaction?.deferred || interaction?.replied) return null;
  if (typeof interaction?.deferUpdate === "function") {
    await interaction.deferUpdate();
    return "update";
  }
  if (typeof interaction?.update === "function") {
    return "direct";
  }
  if (typeof interaction?.deferReply === "function") {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    return "reply";
  }
  return null;
}

async function respondComponentUpdate(interaction, payload, deferMode) {
  if (deferMode === "update" && typeof interaction?.editReply === "function") {
    try {
      await interaction.editReply(payload);
      return;
    } catch (error) {
      if (typeof interaction?.followUp === "function") {
        await interaction.followUp({
          ...payload,
          flags: mergeEphemeralFlags(payload.flags),
        });
        return;
      }
      throw error;
    }
  }
  if (
    typeof interaction?.update === "function" &&
    !interaction.deferred &&
    !interaction.replied
  ) {
    await interaction.update(payload);
    return;
  }
  await replyPrivately(interaction, null, payload);
}

async function replyComponentError(interaction, errorPayload, deferMode) {
  if (deferMode === "update" && typeof interaction?.followUp === "function") {
    await interaction.followUp({
      ...errorPayload,
      flags: mergeEphemeralFlags(errorPayload.flags),
    });
    return;
  }
  await replyPrivately(interaction, null, errorPayload);
}

const DROP_ERROR_HINTS = new Map([
  [
    "Multiple open drops in this channel. Pass the drop option to choose one.",
    {
      message: "Multiple open drops in this channel.",
      hint: "Pass the drop option to choose one.",
    },
  ],
  [
    "Multiple drops match that name. Pass the drop id.",
    {
      message: "Multiple drops match that name.",
      hint: "Pass the drop id.",
    },
  ],
  [
    "No drop found in this channel. Create one with /drop create or pass the drop option.",
    {
      message: "No drop found in this channel.",
      hint: "Create one with /drop create or pass the drop option.",
    },
  ],
]);

function dropCommandErrorMessage(error, action) {
  if (error instanceof SignupNotFoundError) {
    return "That person is not on this drop.";
  }
  if (error instanceof DropAlreadySettledError) {
    return formatDropSettleReply(action, error.dropStatus);
  }
  if (
    error instanceof DropLimitBelowHeldError ||
    error instanceof DropValidationError ||
    error instanceof DropNotFoundError
  ) {
    return error.message;
  }
  return null;
}

function buildDropCommandErrorPayload(error, action) {
  const raw = dropCommandErrorMessage(error, action);
  if (!raw) return null;
  const parts = DROP_ERROR_HINTS.get(raw);
  return buildNoticeV2Payload({
    title: "Drop error",
    message: parts ? parts.message : raw,
    hint: parts ? parts.hint : null,
    accentColor: ERROR_ACCENT_COLOR,
  });
}

function dropPostLink(guildId, channelId, messageId) {
  if (!guildId || !channelId || !messageId) return null;
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

async function tryReplyPrivately(interaction, content, logger, extras = {}) {
  try {
    await replyPrivately(interaction, content, extras);
  } catch (error) {
    logger?.error(error, "drop create");
  }
}

async function postDropMessage(interaction, payload, targetChannel = interaction.channel) {
  if (typeof targetChannel?.send === "function") {
    if (!interaction.deferred && !interaction.replied && typeof interaction.deferReply === "function") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
    const posted = await targetChannel.send(payload);
    if (!posted?.id) {
      throw new Error("channel send did not return a message id");
    }
    return { posted, via: "send" };
  }

  await interaction.reply(payload);
  if (typeof interaction.fetchReply !== "function") {
    throw new Error("Could not read the posted drop message.");
  }
  const posted = await interaction.fetchReply();
  if (!posted?.id) {
    throw new Error("Could not read the posted drop message.");
  }
  return { posted, via: "reply" };
}

async function deletePostedMessage(interaction, posted) {
  if (posted && typeof posted.delete === "function") {
    await posted.delete();
    return;
  }
  if (!interaction?.deferred && typeof interaction?.deleteReply === "function") {
    await interaction.deleteReply();
  }
}

class Drop extends SlashCommand {
  constructor(client) {
    super(client, {
      name: DROP_COMMAND_NAME,
      description: "Create and manage bottle drops",
      usage: "/drop create | edit | max | close | cancel | list | remove | pickup | export",
      enabled: true,
      permLevel: "User",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .setContexts(InteractionContextType.Guild)
      .addSubcommand((subcommand) =>
        subcommand
          .setName("create")
          .setDescription("Open the drop setup wizard (optional fields pre-fill it)")
          .addStringOption((option) =>
            option
              .setName("bottle")
              .setDescription("Bottle name (optional pre-fill)")
              .setRequired(false)
              .setMaxLength(100)
          )
          .addStringOption((option) =>
            option
              .setName("price")
              .setDescription("Price, e.g. $59.99")
              .setRequired(false)
              .setMaxLength(40)
          )
          .addStringOption((option) =>
            option
              .setName("store")
              .setDescription("Pickup location")
              .setRequired(false)
              .setMaxLength(100)
          )
          .addIntegerOption((option) =>
            option
              .setName("limit")
              .setDescription("Total bottle count (1-1000)")
              .setRequired(false)
              .setMinValue(1)
              .setMaxValue(1000)
          )
          .addIntegerOption((option) =>
            option
              .setName("max_per_person")
              .setDescription("Max bottles per person (1-25, default 1)")
              .setRequired(false)
              .setMinValue(1)
              .setMaxValue(MAX_PER_PERSON_LIMIT)
          )
          .addStringOption((option) =>
            option
              .setName("close_time")
              .setDescription("Close time in the bot timezone, or ISO 8601 with Z/offset")
              .setRequired(false)
              .setMaxLength(40)
          )
          .addStringOption((option) =>
            option
              .setName("description")
              .setDescription("Tasting notes or drop description")
              .setRequired(false)
              .setMaxLength(600)
          )
      )
      .addSubcommand((subcommand) =>
        addDropOption(
          subcommand.setName("edit").setDescription("Edit an open drop (mods only)")
        )
      )
      .addSubcommand((subcommand) =>
        addDropOption(
          subcommand
            .setName("max")
            .setDescription("Change max bottles per person on an open drop (mods only)")
            .addIntegerOption((option) =>
              option
                .setName("value")
                .setDescription("New max bottles per person (1-25)")
                .setRequired(true)
                .setMinValue(1)
                .setMaxValue(MAX_PER_PERSON_LIMIT)
            )
            .addStringOption((option) =>
              option
                .setName("announce")
                .setDescription("Post a public reply when raising the max (default: yes)")
                .setRequired(false)
                .addChoices(
                  { name: "yes", value: "yes" },
                  { name: "no", value: "no" }
                )
            )
            .addRoleOption((option) =>
              option
                .setName("ping")
                .setDescription("Optional role to ping when announcing a raise (default: none)")
                .setRequired(false)
            )
        )
      )
      .addSubcommand((subcommand) =>
        addDropOption(
          subcommand.setName("close").setDescription("Lock a drop and post the final allocated list (mods only)")
        )
      )
      .addSubcommand((subcommand) =>
        addDropOption(
          subcommand.setName("cancel").setDescription("Cancel a drop and update the post (mods only)")
        )
      )
      .addSubcommand((subcommand) =>
        addDropOption(
          subcommand
            .setName("list")
            .setDescription("Show the allocated list and waitlist (mods only)")
        )
      )
      .addSubcommand((subcommand) =>
        addDropOption(
          subcommand
            .setName("remove")
            .setDescription("Remove someone from the list (mods only)")
            .addUserOption((option) =>
              option.setName("user").setDescription("Person to remove").setRequired(true)
            )
        )
      )
      .addSubcommand((subcommand) =>
        addDropOption(
          subcommand
            .setName("pickup")
            .setDescription("Mark someone picked up or no-show (mods only)")
            .addUserOption((option) =>
              option.setName("user").setDescription("Person to mark").setRequired(true)
            )
            .addStringOption((option) =>
              option
                .setName("status")
                .setDescription("Pickup status")
                .setRequired(true)
                .addChoices(
                  { name: "Picked up", value: "picked_up" },
                  { name: "No-show", value: "no_show" },
                  { name: "Pending", value: "pending" }
                )
            )
        )
      )
      .addSubcommand((subcommand) =>
        addDropOption(
          subcommand
            .setName("export")
            .setDescription("Download a CSV of everyone on the drop (mods only)")
        )
      );
  }

  botTimeZone() {
    try {
      return resolveTimeZone(this.client?.config);
    } catch (error) {
      throw new DropCreateValidationError(error.message);
    }
  }

  async execute(interaction) {
    if (!interaction.guildId || !interaction.channelId) {
      await interaction.reply({
        content: "Use /drop in a server channel.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const subcommand = interaction.options?.getSubcommand?.(false) || "create";
    if (subcommand === "create") {
      return this.executeCreate(interaction);
    }
    if (subcommand === "edit") {
      return this.executeEdit(interaction);
    }
    if (subcommand === "max") {
      return this.executeMax(interaction);
    }
    if (subcommand === "close") {
      return this.executeClose(interaction);
    }
    if (subcommand === "cancel") {
      return this.executeCancel(interaction);
    }
    if (subcommand === "list") {
      return this.executeList(interaction);
    }
    if (subcommand === "remove") {
      return this.executeRemove(interaction);
    }
    if (subcommand === "pickup") {
      return this.executePickup(interaction);
    }
    if (subcommand === "export") {
      return this.executeExport(interaction);
    }

    await interaction.reply({
      content: "Unknown drop action.",
      flags: MessageFlags.Ephemeral,
    });
  }

  purgeExpiredDraftImages(store) {
    if (typeof store?.purgeExpiredDrafts !== "function") return;
    const expired = store.purgeExpiredDrafts();
    for (const draft of expired) {
      if (draft?.imagePath) {
        deleteStoredImage(store.dataDir, draft.imagePath);
      }
    }
  }

  async openStepOrShowWizard(interaction, mode, step, id, values, fallbackPayload) {
    if (typeof interaction?.showModal === "function") {
      await interaction.showModal(buildStepModal(mode, step, id, values));
      return;
    }
    await replyPrivately(interaction, null, fallbackPayload);
  }

  async executeCreate(interaction) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.saveDraft !== "function") {
      await replyPrivately(interaction, "Drop storage is not available.");
      return;
    }

    if (!interaction.user?.id) {
      await replyPrivately(interaction, "Could not determine who created this drop.");
      return;
    }

    this.purgeExpiredDraftImages(store);

    const rawOptions = readCreateOptions(interaction);
    const hasOptions = hasAnyCreateOption(rawOptions);
    let prefilled = {};
    if (hasOptions) {
      try {
        prefilled = parseDropCreatePrefill(rawOptions, {
          timeZone: this.botTimeZone(),
        });
      } catch (error) {
        if (error instanceof DropCreateValidationError) {
          await replyPrivately(interaction, error.message);
          return;
        }
        throw error;
      }
    }

    const existingDraft = store.getActiveDraft(interaction.guildId, interaction.user.id);
    if (existingDraft) {
      await replyPrivately(interaction, null, buildResumePromptPayload(existingDraft));
      return existingDraft;
    }

    const fields = hasOptions
      ? {
          bottleName: prefilled.bottleName,
          description: prefilled.description,
          price: prefilled.price,
          location: prefilled.location,
          bottleLimit: prefilled.bottleLimit,
          maxPerPerson: prefilled.maxPerPerson ?? 1,
          closeTime: prefilled.closeTime,
        }
      : {};

    const initialStep = hasOptions
      ? firstMissingStep({ fields, imagePath: null }, { pictureFirst: true })
      : "basics";

    const draft = store.saveDraft({
      guildId: interaction.guildId,
      modId: interaction.user.id,
      step: initialStep,
      fields,
      imagePath: null,
    });

    await this.openStepOrShowWizard(
      interaction,
      "wiz",
      initialStep,
      draft.id,
      draft.fields,
      buildWizardStepPayload(draft, { dataDir: store.dataDir })
    );
    return draft;
  }

  async executeEdit(interaction) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    try {
      const store = this.requireDropStore();
      const drop = this.resolveCommandDrop(interaction);
      if (!isDropOpen(drop)) {
        await replyPrivately(interaction, "Locked or canceled drops cannot be edited.");
        return;
      }
      const signups = store.listSignups(drop.id);
      const counts = signupCountsForDrop(store, drop);
      await replyPrivately(
        interaction,
        null,
        buildEditDropPayload(drop, counts, { signups, dataDir: store.dataDir })
      );
      return drop;
    } catch (error) {
      const errorPayload = buildDropCommandErrorPayload(error);
      if (errorPayload) {
        await replyPrivately(interaction, null, errorPayload);
        return;
      }
      throw error;
    }
  }

  resolveGuildSettings(interaction) {
    return resolveDropSettings(interaction, this.client);
  }

  requireDropStore() {
    const store = this.client?.drops;
    if (!store) {
      throw new DropValidationError("Drop storage is not available.");
    }
    return store;
  }

  resolveCommandDrop(interaction) {
    const settings = this.resolveGuildSettings(interaction);
    const defaultChannelId = resolveCachedDropChannelId(
      this.client,
      interaction,
      settings?.dropChannel
    );
    return resolveModDrop(this.requireDropStore(), {
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      defaultChannelId,
      dropRef: readDropRef(interaction),
    });
  }

  async denyUnlessDropManager(interaction) {
    const settings = this.resolveGuildSettings(interaction);
    if (hasDropManagePermission(interaction, settings)) {
      return false;
    }
    await replyPrivately(interaction, null, buildDropManageDeniedPayload(settings?.modRole));
    return true;
  }

  async applyMaxChange(interaction, drop, value, { announce = true, pingRole = null } = {}) {
    const store = this.requireDropStore();
    const shouldAnnounceIfRaised = Boolean(announce);

    let result;
    try {
      result = store.setMaxPerPerson(drop.id, value, {
        actorId: interaction.user?.id ?? null,
        announced: shouldAnnounceIfRaised,
      });
    } catch (error) {
      if (error instanceof DropNotOpenError) {
        await replyPrivately(
          interaction,
          null,
          buildNoticeV2Payload({
            title: "Drop error",
            message: formatDropClosedReply(error.dropStatus),
            accentColor: ERROR_ACCENT_COLOR,
          })
        );
        return;
      }
      if (
        error instanceof LegacyDropError ||
        error instanceof DropValidationError ||
        error instanceof DropNotFoundError
      ) {
        await replyPrivately(
          interaction,
          null,
          buildNoticeV2Payload({
            title: "Drop error",
            message: error.message,
            accentColor: ERROR_ACCENT_COLOR,
          })
        );
        return;
      }
      throw error;
    }

    if (!result.changed) {
      await replyPrivately(interaction, null, buildMaxChangeResultPayload(result));
      return result;
    }

    const postUpdated = await this.updatePostedDrop(interaction, result.drop);

    let announced = false;
    let announceFailed = false;
    if (result.direction === "raise" && shouldAnnounceIfRaised) {
      const latest = store.getDrop(result.drop.id);
      const superseded =
        !latest || !isDropOpen(latest) || latest.maxPerPerson !== result.newMax;
      if (superseded) {
        if (result.eventId != null && typeof store.updateDropEventAfter === "function") {
          try {
            store.updateDropEventAfter(result.eventId, {
              maxPerPerson: result.newMax,
              direction: result.direction,
              announced: false,
            });
          } catch (error) {
            this.client?.logger?.error(error, "drop max event update");
          }
        }
      } else {
        const announcement = formatMaxRaiseAnnouncement(result.drop, result.newMax, {
          pingRoleId: pingRole?.id ?? null,
        });
        try {
          const sent = await replyToDropPost(this.client, interaction, result.drop, announcement);
          if (sent) {
            announced = true;
          } else {
            announceFailed = true;
          }
        } catch (error) {
          this.client?.logger?.error(error, "drop max announce");
          announceFailed = true;
        }
        if (announceFailed && result.eventId != null && typeof store.updateDropEventAfter === "function") {
          try {
            store.updateDropEventAfter(result.eventId, {
              maxPerPerson: result.newMax,
              direction: result.direction,
              announced: false,
            });
          } catch (error) {
            this.client?.logger?.error(error, "drop max event update");
          }
        }
      }
    }

    await replyPrivately(
      interaction,
      null,
      buildMaxChangeResultPayload(result, { announced, announceFailed, postUpdated })
    );
    return result;
  }

  async executeMax(interaction) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    await deferPrivately(interaction);

    try {
      const drop = this.resolveCommandDrop(interaction);
      const rawValue = interaction.options?.getInteger?.("value");
      const value = requiredMaxPerPerson(rawValue, "value");
      const announceOpt = interaction.options?.getString?.("announce");
      const announce = announceOpt !== "no";
      const pingRole = interaction.options?.getRole?.("ping") ?? null;
      return await this.applyMaxChange(interaction, drop, value, { announce, pingRole });
    } catch (error) {
      const errorPayload = buildDropCommandErrorPayload(error);
      if (errorPayload) {
        await replyPrivately(interaction, null, errorPayload);
        return;
      }
      throw error;
    }
  }

  async executeSettle(interaction, { action, status }) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    await deferPrivately(interaction);

    try {
      const store = this.requireDropStore();
      const drop = this.resolveCommandDrop(interaction);
      let result;
      try {
        result = store.setDropStatus(drop.id, status, {
          actorId: interaction.user?.id ?? null,
          actorKind: "mod",
        });
      } catch (error) {
        if (error instanceof DropAlreadySettledError) {
          const posted = await this.updatePostedDrop(interaction, drop);
          await replyPrivately(
            interaction,
            null,
            buildDropSettleResultPayload({
              drop,
              action,
              alreadySettled: true,
              posted,
              status: error.dropStatus,
            })
          );
          return;
        }
        throw error;
      }
      this.client?.dropCloser?.unschedule?.(drop.id);
      const posted = await this.updatePostedDrop(interaction, result.drop);
      await replyPrivately(
        interaction,
        null,
        buildDropSettleResultPayload({
          drop: result.drop,
          action,
          alreadySettled: result.alreadySettled,
          posted,
          status: result.drop.status,
        })
      );
      return result;
    } catch (error) {
      const errorPayload = buildDropCommandErrorPayload(error, action);
      if (errorPayload) {
        await replyPrivately(interaction, null, errorPayload);
        return;
      }
      throw error;
    }
  }

  async executeClose(interaction) {
    return this.executeSettle(interaction, {
      action: "close",
      status: "closed",
    });
  }

  async executeCancel(interaction) {
    return this.executeSettle(interaction, {
      action: "cancel",
      status: "canceled",
    });
  }

  async executeList(interaction) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    try {
      const store = this.requireDropStore();
      const drop = this.resolveCommandDrop(interaction);
      const lastMaxChange =
        typeof store.getLatestMaxChange === "function" ? store.getLatestMaxChange(drop.id) : null;
      const payload = buildModListPayload(drop, store.listSignups(drop.id), { lastMaxChange });
      await replyPrivately(interaction, null, payload);
      return drop;
    } catch (error) {
      const errorPayload = buildDropCommandErrorPayload(error);
      if (errorPayload) {
        await replyPrivately(interaction, null, errorPayload);
        return;
      }
      throw error;
    }
  }

  async executeRemove(interaction) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    const target = interaction.options?.getUser?.("user");
    if (!target?.id) {
      await replyPrivately(
        interaction,
        null,
        buildNoticeV2Payload({
          title: "Drop error",
          message: "Choose a user to remove.",
          accentColor: ERROR_ACCENT_COLOR,
        })
      );
      return;
    }
    if (!interaction.user?.id) {
      await replyPrivately(
        interaction,
        null,
        buildNoticeV2Payload({
          title: "Drop error",
          message: "Could not determine who is removing this person.",
          accentColor: ERROR_ACCENT_COLOR,
        })
      );
      return;
    }

    await deferPrivately(interaction);

    try {
      const store = this.requireDropStore();
      const drop = this.resolveCommandDrop(interaction);
      const result = store.removeSignup(drop.id, target.id, { removedBy: interaction.user.id });
      const postUpdated = await this.updatePostedDrop(interaction, result.drop);
      await replyPrivately(interaction, null, buildRemoveResultPayload(result, { postUpdated }));
      return result;
    } catch (error) {
      const errorPayload = buildDropCommandErrorPayload(error);
      if (errorPayload) {
        await replyPrivately(interaction, null, errorPayload);
        return;
      }
      throw error;
    }
  }

  async executePickup(interaction) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    const target = interaction.options?.getUser?.("user");
    const status = interaction.options?.getString?.("status");
    if (!target?.id) {
      await replyPrivately(
        interaction,
        null,
        buildNoticeV2Payload({
          title: "Drop error",
          message: "Choose a user to mark.",
          accentColor: ERROR_ACCENT_COLOR,
        })
      );
      return;
    }

    await deferPrivately(interaction);

    try {
      const store = this.requireDropStore();
      const drop = this.resolveCommandDrop(interaction);
      const result = store.setPickupStatus(drop.id, target.id, status);
      await replyPrivately(interaction, null, buildPickupResultPayload(result.drop, result.signup));
      return result;
    } catch (error) {
      const errorPayload = buildDropCommandErrorPayload(error);
      if (errorPayload) {
        await replyPrivately(interaction, null, errorPayload);
        return;
      }
      throw error;
    }
  }

  async executeExport(interaction) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    try {
      const store = this.requireDropStore();
      const drop = this.resolveCommandDrop(interaction);
      await replyPrivately(
        interaction,
        null,
        buildExportResultPayload(drop, store.listSignups(drop.id))
      );
      return drop;
    } catch (error) {
      const errorPayload = buildDropCommandErrorPayload(error);
      if (errorPayload) {
        await replyPrivately(interaction, null, errorPayload);
        return;
      }
      throw error;
    }
  }

  async autocomplete(interaction) {
    if (!hasDropManagePermission(interaction, this.resolveGuildSettings(interaction))) {
      if (typeof interaction.respond === "function") {
        await interaction.respond([]);
      }
      return;
    }

    const focused = interaction.options?.getFocused?.(true);
    if (focused?.name !== "drop") {
      if (typeof interaction.respond === "function") {
        await interaction.respond([]);
      }
      return;
    }

    const store = this.client?.drops;
    const drops =
      store && typeof store.listDrops === "function"
        ? store.listDrops({ guildId: interaction.guildId })
        : [];
    if (typeof interaction.respond === "function") {
      await interaction.respond(dropAutocompleteChoices(drops, focused.value));
    }
  }

  async resolveModListButtonContext(interaction, dropId, requiredStoreMethod) {
    if (await this.denyUnlessDropManager(interaction)) {
      return null;
    }

    const store = this.client?.drops;
    if (!store || typeof store[requiredStoreMethod] !== "function") {
      await replyPrivately(
        interaction,
        null,
        buildNoticeV2Payload({
          title: "Drop error",
          message: "Drop storage is not available.",
          accentColor: ERROR_ACCENT_COLOR,
        })
      );
      return null;
    }

    const deferMode = await deferComponentUpdate(interaction);
    const drop = typeof store.getDrop === "function" ? store.getDrop(dropId) : undefined;
    if (!drop) {
      await replyComponentError(
        interaction,
        buildNoticeV2Payload({
          title: "Drop error",
          message: "That drop could not be found.",
          accentColor: ERROR_ACCENT_COLOR,
        }),
        deferMode
      );
      return null;
    }
    if (drop.guildId !== interaction.guildId) {
      await replyComponentError(
        interaction,
        buildNoticeV2Payload({
          title: "Drop error",
          message: "That drop is not in this server.",
          accentColor: ERROR_ACCENT_COLOR,
        }),
        deferMode
      );
      return null;
    }

    return { store, drop, deferMode };
  }

  async handlePickupButton(interaction, pickup) {
    const context = await this.resolveModListButtonContext(
      interaction,
      pickup.dropId,
      "setPickupStatus"
    );
    if (!context) return;

    const { store, deferMode } = context;
    try {
      const result = store.setPickupStatus(pickup.dropId, pickup.userId, pickup.pickupStatus);
      const lastMaxChange =
        typeof store.getLatestMaxChange === "function"
          ? store.getLatestMaxChange(result.drop.id)
          : null;
      const payload = buildModListPayload(result.drop, store.listSignups(result.drop.id), {
        lastMaxChange,
        page: pickup.page ?? 1,
        notice: formatPickupReply(result.signup),
      });
      await respondComponentUpdate(interaction, payload, deferMode);
      return result;
    } catch (error) {
      const errorPayload = buildDropCommandErrorPayload(error);
      if (errorPayload) {
        await replyComponentError(interaction, errorPayload, deferMode);
        return;
      }
      throw error;
    }
  }

  async handleListPageButton(interaction, pageAction) {
    const context = await this.resolveModListButtonContext(
      interaction,
      pageAction.dropId,
      "getDrop"
    );
    if (!context) return;

    const { store, drop, deferMode } = context;
    try {
      const lastMaxChange =
        typeof store.getLatestMaxChange === "function"
          ? store.getLatestMaxChange(drop.id)
          : null;
      const payload = buildModListPayload(drop, store.listSignups(drop.id), {
        lastMaxChange,
        page: pageAction.page,
      });
      await respondComponentUpdate(interaction, payload, deferMode);
      return drop;
    } catch (error) {
      const errorPayload = buildDropCommandErrorPayload(error);
      if (errorPayload) {
        await replyComponentError(interaction, errorPayload, deferMode);
        return;
      }
      throw error;
    }
  }

  async ensureCreatedDropSettled(posted, drop) {
    const payload = buildStoredDropMessage(this.client?.drops, drop);
    try {
      if (typeof posted?.edit === "function") {
        await posted.edit(payload);
        return true;
      }
      const edited = await editDropPost(this.client, drop, payload);
      if (!edited) {
        this.client?.logger?.error(
          new Error("no message.edit path for drop post"),
          "drop create close post"
        );
      }
      return Boolean(edited);
    } catch (error) {
      this.client?.logger?.error(error, "drop create close post");
      return false;
    }
  }

  async updatePostedDrop(interaction, drop, options = {}) {
    const store = this.client?.drops;
    const editPayload = async (target, payload) => {
      if (
        typeof interaction?.message?.edit === "function" &&
        (!target.messageId ||
          !interaction.message.id ||
          interaction.message.id === target.messageId)
      ) {
        await interaction.message.edit(payload);
        return true;
      }
      if (
        target.messageId &&
        typeof interaction?.channel?.messages?.edit === "function" &&
        (!interaction.channelId || interaction.channelId === target.channelId)
      ) {
        await interaction.channel.messages.edit(target.messageId, payload);
        return true;
      }
      return editDropPost(this.client, target, payload);
    };

    try {
      const current =
        drop?.id && typeof store?.getDrop === "function" ? store.getDrop(drop.id) || drop : drop;
      const payload = buildStoredDropMessage(store, current, options);
      const edited = await editPayload(current, payload);
      if (!edited) {
        this.client?.logger?.error(
          new Error("no message.edit path for drop post"),
          "drop post update"
        );
        return false;
      }
      const after =
        drop?.id && typeof store?.getDrop === "function" ? store.getDrop(drop.id) : null;
      if (after && !isDropOpen(after) && isDropOpen(current)) {
        await editPayload(after, buildStoredDropMessage(store, after));
      }
      return true;
    } catch (error) {
      this.client?.logger?.error(error, "drop post update");
      return false;
    }
  }

  signupPositionFor(store, dropId, userId) {
    const signups = store.listSignups(dropId);
    const current = signups.find((row) => row.userId === userId);
    if (!current || current.status === "removed") return null;
    const peers = signups.filter((row) => row.status === current.status);
    const index = peers.findIndex((row) => row.userId === userId);
    return index === -1 ? null : index + 1;
  }

  async handleInButton(interaction, dropId) {
    if (!interaction.user?.id) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Could not determine who pressed In." })
      );
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.joinSignup !== "function") {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Drop storage is not available." })
      );
      return;
    }

    await deferPrivately(interaction);

    const drop = typeof store.getDrop === "function" ? store.getDrop(dropId) : undefined;
    if (!drop) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "That drop could not be found." })
      );
      return;
    }
    if (!isDropOpen(drop)) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ drop, message: formatDropClosedReply(drop.status) })
      );
      return;
    }

    // Legacy drop (maxPerPerson === null): keep exact one-bottle behavior.
    if (drop.maxPerPerson == null) {
      let result;
      try {
        result = store.joinSignup(dropId, interaction.user.id);
      } catch (error) {
        if (error instanceof DropNotFoundError) {
          await replyPrivately(
            interaction,
            null,
            buildMemberNoticeMessage({ message: "That drop could not be found." })
          );
          return;
        }
        if (error instanceof DropNotOpenError) {
          await replyPrivately(
            interaction,
            null,
            buildMemberNoticeMessage({ drop, message: formatDropClosedReply(error.dropStatus) })
          );
          return;
        }
        throw error;
      }

      await replyPrivately(interaction, null, buildJoinReplyMessage(result));
      await this.updatePostedDrop(interaction, result.drop);
      return result;
    }

    const existing = store.getSignup(drop.id, interaction.user.id);
    if (existing && existing.status !== "removed") {
      const position = this.signupPositionFor(store, drop.id, interaction.user.id);
      await replyPrivately(
        interaction,
        null,
        buildQuantityPickerMessage(drop, { signup: existing, position })
      );
      return;
    }

    if (drop.maxPerPerson === 1) {
      let result;
      try {
        result = store.joinSignup(drop.id, interaction.user.id, { quantity: 1 });
      } catch (error) {
        if (error instanceof DropNotFoundError) {
          await replyPrivately(
            interaction,
            null,
            buildMemberNoticeMessage({ message: "That drop could not be found." })
          );
          return;
        }
        if (error instanceof DropNotOpenError) {
          await replyPrivately(
            interaction,
            null,
            buildMemberNoticeMessage({ drop, message: formatDropClosedReply(error.dropStatus) })
          );
          return;
        }
        if (error instanceof QuantityExceedsMaxError || error instanceof DropValidationError) {
          await replyPrivately(
            interaction,
            null,
            buildMemberNoticeMessage({ drop, message: error.message })
          );
          return;
        }
        throw error;
      }

      await replyPrivately(interaction, null, buildJoinReplyMessage(result));
      await this.updatePostedDrop(interaction, result.drop);
      return result;
    }

    await replyPrivately(interaction, null, buildQuantityPickerMessage(drop));
  }

  async handleQtyButton(interaction, dropId) {
    if (!interaction.user?.id) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Could not determine who pressed Change quantity." })
      );
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.getDrop !== "function") {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Drop storage is not available." })
      );
      return;
    }

    await deferPrivately(interaction);

    const drop = store.getDrop(dropId);
    if (!drop) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "That drop could not be found." })
      );
      return;
    }
    if (!isDropOpen(drop)) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ drop, message: formatDropClosedReply(drop.status) })
      );
      return;
    }

    const existing = store.getSignup(drop.id, interaction.user.id);
    if (!existing || existing.status === "removed") {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({
          drop,
          message: "You're not signed up for this drop. Press **In** to join.",
        })
      );
      return;
    }

    const position = this.signupPositionFor(store, drop.id, interaction.user.id);
    await replyPrivately(
      interaction,
      null,
      buildQuantityPickerMessage(drop, { signup: existing, position })
    );
  }

  async handleOutButton(interaction, dropId) {
    if (!interaction.user?.id) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Could not determine who pressed Drop out." })
      );
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.getDrop !== "function") {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Drop storage is not available." })
      );
      return;
    }

    await deferPrivately(interaction);

    const drop = store.getDrop(dropId);
    if (!drop) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "That drop could not be found." })
      );
      return;
    }
    if (!isDropOpen(drop)) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ drop, message: formatDropClosedReply(drop.status) })
      );
      return;
    }

    const existing = store.getSignup(drop.id, interaction.user.id);
    if (!existing || existing.status === "removed") {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({
          drop,
          message: "You're not signed up for this drop. Press **In** to join.",
        })
      );
      return;
    }

    await replyPrivately(interaction, null, buildDropOutConfirmMessage(drop));
  }

  async handleOutConfirmButton(interaction, dropId) {
    if (!interaction.user?.id) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Could not determine who pressed Confirm." })
      );
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.dropOutSignup !== "function") {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Drop storage is not available." })
      );
      return;
    }

    await deferPrivately(interaction);

    let result;
    try {
      result = store.dropOutSignup(dropId, interaction.user.id);
    } catch (error) {
      if (error instanceof DropNotFoundError) {
        await replyPrivately(
          interaction,
          null,
          buildMemberNoticeMessage({ message: "That drop could not be found." })
        );
        return;
      }
      if (error instanceof DropNotOpenError) {
        const drop = typeof store.getDrop === "function" ? store.getDrop(dropId) : null;
        await replyPrivately(
          interaction,
          null,
          buildMemberNoticeMessage({ drop, message: formatDropClosedReply(error.dropStatus) })
        );
        return;
      }
      throw error;
    }

    if (result.alreadyRemoved) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({
          drop: result.drop,
          message: "You're not signed up for this drop.",
        })
      );
      return result;
    }

    await replyPrivately(
      interaction,
      null,
      buildMemberNoticeMessage({
        drop: result.drop,
        message: "You've dropped out. Your bottles went back to the drop.",
      })
    );
    await this.updatePostedDrop(interaction, result.drop);
    return result;
  }

  async handleOutCancelButton(interaction, dropId = null) {
    const store = this.client?.drops;
    const drop =
      dropId && typeof store?.getDrop === "function" ? store.getDrop(dropId) : null;
    await replyPrivately(
      interaction,
      null,
      buildMemberNoticeMessage({ drop, message: "Kept your spot in this drop." })
    );
  }

  loadOwnedDraft(store, draftId, interaction) {
    const draft = store.getDraft(draftId);
    if (!draft) {
      return {
        ok: false,
        message: "This drop draft has expired or is no longer active. Run /drop create to start a new one.",
      };
    }
    if (draft.guildId !== interaction.guildId || draft.modId !== interaction.user?.id) {
      return {
        ok: false,
        message: "Only the mod who started this draft can continue it.",
      };
    }
    return { ok: true, draft };
  }

  async respondWizardView(interaction, payload) {
    if (
      typeof interaction?.update === "function" &&
      !interaction.deferred &&
      !interaction.replied
    ) {
      await interaction.update(payload);
      return;
    }
    await replyPrivately(interaction, null, payload);
  }

  async handleWizardButton(interaction, parsed) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.getDraft !== "function") {
      await replyPrivately(interaction, "Drop storage is not available.");
      return;
    }

    this.purgeExpiredDraftImages(store);

    const { action, step, draftId } = parsed;
    const owned = this.loadOwnedDraft(store, draftId, interaction);
    if (!owned.ok) {
      await replyPrivately(interaction, owned.message);
      return;
    }
    const { draft } = owned;

    if (action === "publish") {
      return this.handleWizardPublish(interaction, draft);
    }

    if (draft.step === "publishing") {
      await replyPrivately(interaction, "This drop is currently being published.");
      return;
    }

    if (action === "resume") {
      await this.respondWizardView(
        interaction,
        buildWizardStepPayload(draft, { dataDir: store.dataDir })
      );
      return draft;
    }

    if (action === "restart") {
      let deleted;
      try {
        deleted = store.deleteDraft(draft.id);
      } catch (error) {
        if (error instanceof DraftPublishingError) {
          await replyPrivately(interaction, error.message);
          return;
        }
        throw error;
      }
      if (deleted?.imagePath) {
        deleteStoredImage(store.dataDir, deleted.imagePath);
      }
      const fresh = store.saveDraft({
        guildId: interaction.guildId,
        modId: interaction.user.id,
        step: "basics",
        fields: {},
        imagePath: null,
      });
      await this.openStepOrShowWizard(
        interaction,
        "wiz",
        "basics",
        fresh.id,
        fresh.fields,
        buildWizardStepPayload(fresh, { dataDir: store.dataDir })
      );
      return fresh;
    }

    if (action === "open") {
      await this.openStepOrShowWizard(
        interaction,
        "wiz",
        step,
        draft.id,
        draft.fields,
        buildWizardStepPayload(draft, { dataDir: store.dataDir })
      );
      return draft;
    }

    if (action === "back") {
      const prevStep = previousWizardStep(draft.step);
      let updated;
      try {
        updated = store.updateDraft(draft.id, { step: prevStep });
      } catch (error) {
        if (error instanceof DraftPublishingError) {
          await replyPrivately(interaction, error.message);
          return;
        }
        throw error;
      }
      await this.respondWizardView(
        interaction,
        buildWizardStepPayload(updated, { dataDir: store.dataDir })
      );
      return updated;
    }

    if (action === "preview") {
      if (!isDraftPublishable(draft)) {
        await this.respondWizardView(
          interaction,
          buildWizardStepPayload(draft, {
            dataDir: store.dataDir,
            error: `Complete all required fields before previewing: ${missingDraftFields(draft).join(", ")}.`,
          })
        );
        return draft;
      }
      let updated;
      try {
        updated = store.updateDraft(draft.id, { step: "preview" });
      } catch (error) {
        if (error instanceof DraftPublishingError) {
          await replyPrivately(interaction, error.message);
          return;
        }
        throw error;
      }
      await this.respondWizardView(
        interaction,
        buildWizardStepPayload(updated, { dataDir: store.dataDir })
      );
      return updated;
    }

    if (action === "cancel") {
      let deleted;
      try {
        deleted = store.deleteDraft(draft.id);
      } catch (error) {
        if (error instanceof DraftPublishingError) {
          await replyPrivately(interaction, error.message);
          return;
        }
        throw error;
      }
      if (deleted?.imagePath) {
        deleteStoredImage(store.dataDir, deleted.imagePath);
      }
      await this.respondWizardView(interaction, buildWizardCanceledPayload());
      return deleted;
    }
  }

  async handleWizardPublish(interaction, draft) {
    const store = this.client?.drops;
    await deferPrivately(interaction);

    if (!isDraftPublishable(draft)) {
      const missing = missingDraftFields(draft);
      await replyPrivately(
        interaction,
        null,
        buildWizardStepPayload(draft, {
          dataDir: store.dataDir,
          error: `Complete all required fields before publishing: ${missing.join(", ")}.`,
        })
      );
      return;
    }

    const settings = this.resolveGuildSettings(interaction);
    const target = await resolveConfiguredDropChannel(
      this.client,
      interaction,
      settings?.dropChannel
    );
    if (target.configured && !target.channel) {
      await replyPrivately(
        interaction,
        `Could not find the configured drop channel (\`${target.raw}\`). Check \`/settings get key:dropChannel\` or reset it with \`/settings reset key:dropChannel\`.`
      );
      return;
    }

    const claim = store.claimDraftForPublish(draft.id, {
      guildId: interaction.guildId,
      modId: interaction.user.id,
    });
    if (!claim.claimed) {
      if (claim.reason === "expired" && claim.draft?.imagePath) {
        deleteStoredImage(store.dataDir, claim.draft.imagePath);
      }
      const message =
        claim.reason === "already_publishing"
          ? "This drop is already being published."
          : claim.reason === "not_owner"
            ? "Only the mod who started this draft can publish it."
            : "This draft was already published or canceled.";
      await replyPrivately(interaction, message);
      return;
    }

    const claimedDraft = claim.draft;
    const dropId = randomUUID();
    const targetChannelId = target.channelId || interaction.channelId;

    let finalizedImage;
    try {
      finalizedImage = finalizeDraftImageForDrop(
        store.dataDir,
        claimedDraft.imagePath,
        dropId
      );
    } catch (error) {
      store.releaseDraftPublishClaim(draft.id, claim.previousStep);
      const message =
        error instanceof DropImageError
          ? error.message
          : "Could not save the drop picture. Your draft was kept so you can retry.";
      await replyPrivately(
        interaction,
        null,
        buildWizardStepPayload(store.getDraft(draft.id) || claimedDraft, {
          dataDir: store.dataDir,
          error: message,
        })
      );
      return;
    }

    const dropDraft = {
      id: dropId,
      guildId: interaction.guildId,
      channelId: targetChannelId,
      createdBy: interaction.user.id,
      status: "open",
      bottleName: claimedDraft.fields.bottleName,
      description: claimedDraft.fields.description,
      price: claimedDraft.fields.price ?? null,
      location: claimedDraft.fields.location,
      bottleLimit: claimedDraft.fields.bottleLimit,
      maxPerPerson: claimedDraft.fields.maxPerPerson ?? 1,
      closeTime: claimedDraft.fields.closeTime ?? null,
      imagePath: finalizedImage.imagePath,
      imageName: finalizedImage.imageName,
    };

    const payload = buildDropMessage(
      dropDraft,
      {
        allocated: 0,
        waitlisted: 0,
        allocatedBottles: 0,
        bottleLimit: dropDraft.bottleLimit,
        maxPerPerson: dropDraft.maxPerPerson,
      },
      { dataDir: store.dataDir, includeImage: true }
    );

    let posted;
    try {
      ({ posted } = await postDropMessage(interaction, payload, target.channel));
    } catch (error) {
      this.client?.logger?.error(error, "drop publish");
      deleteStoredImage(store.dataDir, finalizedImage.imagePath);
      store.releaseDraftPublishClaim(draft.id, claim.previousStep);
      try {
        await deletePostedMessage(interaction, posted);
      } catch (cleanupError) {
        this.client?.logger?.error(cleanupError, "drop publish cleanup");
      }
      await tryReplyPrivately(
        interaction,
        "Could not post the drop. Your draft was kept so you can retry Publish.",
        this.client?.logger
      );
      return;
    }

    let drop;
    try {
      ({ drop } = store.finalizePublishedDraft(draft.id, {
        ...dropDraft,
        messageId: posted.id,
      }));
    } catch (error) {
      this.client?.logger?.error(error, "drop publish save");
      deleteStoredImage(store.dataDir, finalizedImage.imagePath);
      store.releaseDraftPublishClaim(draft.id, claim.previousStep);
      try {
        await deletePostedMessage(interaction, posted);
      } catch (cleanupError) {
        this.client?.logger?.error(cleanupError, "drop publish cleanup");
      }
      const message =
        error instanceof DropValidationError || error instanceof DropCreateValidationError
          ? error.message
          : "Could not save the drop. The post was removed and your draft was kept.";
      await tryReplyPrivately(interaction, message, this.client?.logger);
      return;
    }

    // DB commit succeeded: never roll back or delete the committed post/image below.
    if (claimedDraft.imagePath && claimedDraft.imagePath !== finalizedImage.imagePath) {
      deleteStoredImage(store.dataDir, claimedDraft.imagePath);
    }

    let scheduled;
    if (typeof this.client?.dropCloser?.schedule === "function") {
      try {
        scheduled = await this.client.dropCloser.schedule(drop);
      } catch (scheduleError) {
        this.client?.logger?.error(scheduleError, "drop publish schedule");
      }
    }
    const current = store.getDrop(drop.id) || drop;
    const link = dropPostLink(interaction.guildId, targetChannelId, posted.id);

    if (!isDropOpen(current)) {
      let postedOk = scheduled?.postUpdated === true;
      if (!postedOk) {
        postedOk = await this.ensureCreatedDropSettled(posted, current);
      }
      await tryReplyPrivately(
        interaction,
        null,
        this.client?.logger,
        buildWizardPublishConfirmationPayload({
          channelId: targetChannelId,
          link,
          locked: true,
          postUpdated: postedOk,
        })
      );
      return current;
    }

    await tryReplyPrivately(
      interaction,
      null,
      this.client?.logger,
      buildWizardPublishConfirmationPayload({
        channelId: targetChannelId,
        link,
        locked: false,
      })
    );
    return current;
  }

  async handleMaxButton(interaction, dropId) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.getDrop !== "function") {
      await replyPrivately(
        interaction,
        null,
        buildNoticeV2Payload({
          title: "Drop error",
          message: "Drop storage is not available.",
          accentColor: ERROR_ACCENT_COLOR,
        })
      );
      return;
    }

    const drop = store.getDrop(dropId);
    if (!drop) {
      await replyPrivately(
        interaction,
        null,
        buildNoticeV2Payload({
          title: "Drop error",
          message: "That drop could not be found.",
          accentColor: ERROR_ACCENT_COLOR,
        })
      );
      return;
    }
    if (drop.guildId !== interaction.guildId) {
      await replyPrivately(
        interaction,
        null,
        buildNoticeV2Payload({
          title: "Drop error",
          message: "That drop is not in this server.",
          accentColor: ERROR_ACCENT_COLOR,
        })
      );
      return;
    }
    if (!isDropOpen(drop)) {
      await replyPrivately(
        interaction,
        null,
        buildNoticeV2Payload({
          title: "Drop error",
          message: formatDropClosedReply(drop.status),
          accentColor: ERROR_ACCENT_COLOR,
        })
      );
      return;
    }
    if (drop.maxPerPerson == null) {
      await replyPrivately(
        interaction,
        null,
        buildNoticeV2Payload({
          title: "Drop error",
          message: new LegacyDropError().message,
          accentColor: ERROR_ACCENT_COLOR,
        })
      );
      return;
    }
    if (typeof interaction.showModal !== "function") {
      await replyPrivately(
        interaction,
        null,
        buildNoticeV2Payload({
          title: "Drop error",
          message: "Use `/drop max` to change the max per person.",
          accentColor: ERROR_ACCENT_COLOR,
        })
      );
      return;
    }

    await interaction.showModal(buildChangeMaxModal(drop));
  }

  async handleEditButton(interaction, { step, dropId }) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.getDrop !== "function") {
      await replyPrivately(interaction, "Drop storage is not available.");
      return;
    }

    const drop = store.getDrop(dropId);
    if (!drop) {
      await replyPrivately(interaction, "That drop could not be found.");
      return;
    }
    if (drop.guildId !== interaction.guildId) {
      await replyPrivately(interaction, "That drop is not in this server.");
      return;
    }
    if (!isDropOpen(drop)) {
      await replyPrivately(interaction, "Locked or canceled drops cannot be edited.");
      return;
    }

    await this.openStepOrShowWizard(
      interaction,
      "edit",
      step,
      drop.id,
      drop,
      buildEditDropPayload(drop, signupCountsForDrop(store, drop), {
        signups: store.listSignups(drop.id),
        dataDir: store.dataDir,
      })
    );
    return drop;
  }

  async modal(interaction) {
    const wizModal = parseWizardModalCustomId(interaction.customId);
    if (wizModal) {
      return this.handleWizardModal(interaction, wizModal);
    }

    const editModal = parseEditModalCustomId(interaction.customId);
    if (editModal) {
      return this.handleEditModal(interaction, editModal);
    }

    const maxDropId = parseMaxModalCustomId(interaction.customId);
    if (maxDropId) {
      return this.handleMaxModal(interaction, maxDropId);
    }

    await replyPrivately(interaction, "Unknown drop modal.");
  }

  async handleMaxModal(interaction, dropId) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    await deferPrivately(interaction);

    try {
      const store = this.requireDropStore();
      const drop = store.getDrop(dropId);
      if (!drop) {
        await replyPrivately(
          interaction,
          null,
          buildNoticeV2Payload({
            title: "Drop error",
            message: "That drop could not be found.",
            accentColor: ERROR_ACCENT_COLOR,
          })
        );
        return;
      }
      if (drop.guildId !== interaction.guildId) {
        await replyPrivately(
          interaction,
          null,
          buildNoticeV2Payload({
            title: "Drop error",
            message: "That drop is not in this server.",
            accentColor: ERROR_ACCENT_COLOR,
          })
        );
        return;
      }
      let rawValue = "";
      try {
        rawValue = interaction.fields?.getTextInputValue?.(MAX_MODAL_FIELD_ID) ?? "";
      } catch {
        rawValue = "";
      }
      const value = requiredMaxPerPerson(rawValue, "max_per_person");
      return await this.applyMaxChange(interaction, drop, value, {
        announce: true,
        pingRole: null,
      });
    } catch (error) {
      const errorPayload = buildDropCommandErrorPayload(error);
      if (errorPayload) {
        await replyPrivately(interaction, null, errorPayload);
        return;
      }
      throw error;
    }
  }

  async handleWizardModal(interaction, { step, draftId }) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.getDraft !== "function") {
      await replyPrivately(interaction, "Drop storage is not available.");
      return;
    }

    await deferPrivately(interaction);

    this.purgeExpiredDraftImages(store);

    const owned = this.loadOwnedDraft(store, draftId, interaction);
    if (!owned.ok) {
      await replyPrivately(interaction, owned.message);
      return;
    }
    const { draft } = owned;
    if (draft.step === "publishing") {
      await replyPrivately(interaction, "This drop is currently being published.");
      return;
    }

    let savedDraftImage = null;
    try {
      let nextFields;
      let nextImagePath;
      let previousImagePath = draft.imagePath;

      if (step === "picture") {
        const source = extractPictureModalSource(interaction);
        savedDraftImage = await saveDraftImageFromSource(store.dataDir, draft.id, {
          ...source,
          fetchImpl: this.client?.fetchImpl,
        });
        // Re-read the latest draft after async download so concurrent edits/cancel/publish aren't clobbered.
        const latestOwned = this.loadOwnedDraft(store, draftId, interaction);
        if (!latestOwned.ok) {
          deleteStoredImage(store.dataDir, savedDraftImage.imagePath);
          await replyPrivately(interaction, latestOwned.message);
          return;
        }
        if (latestOwned.draft.step === "publishing") {
          deleteStoredImage(store.dataDir, savedDraftImage.imagePath);
          await replyPrivately(interaction, "This drop is currently being published.");
          return;
        }
        previousImagePath = latestOwned.draft.imagePath;
        nextFields = { ...latestOwned.draft.fields, imageName: savedDraftImage.imageName };
        nextImagePath = savedDraftImage.imagePath;
      } else {
        nextFields = { ...draft.fields };
        nextImagePath = draft.imagePath;
        if (step === "basics") {
          const parsed = parseBasicsModal(interaction);
          nextFields = { ...nextFields, ...parsed };
        } else if (step === "pickup") {
          const parsed = parsePickupModal(interaction, { timeZone: this.botTimeZone() });
          nextFields = { ...nextFields, ...parsed };
        } else if (step === "counts") {
          const parsed = parseCountsModal(interaction);
          nextFields = { ...nextFields, ...parsed };
        }
      }

      const candidate = { ...draft, fields: nextFields, imagePath: nextImagePath };
      const nextStep = nextWizardStepAfter(step, candidate);
      let updated;
      try {
        updated = store.updateDraft(draft.id, {
          step: nextStep,
          fields: nextFields,
          imagePath: nextImagePath,
        });
      } catch (updateError) {
        if (savedDraftImage?.imagePath) {
          deleteStoredImage(store.dataDir, savedDraftImage.imagePath);
        }
        throw updateError;
      }

      if (savedDraftImage && previousImagePath && previousImagePath !== savedDraftImage.imagePath) {
        deleteStoredImage(store.dataDir, previousImagePath);
      }

      await replyPrivately(
        interaction,
        null,
        buildWizardStepPayload(updated, { dataDir: store.dataDir })
      );
      return updated;
    } catch (error) {
      if (error instanceof DraftPublishingError) {
        await replyPrivately(interaction, error.message);
        return;
      }
      if (
        error instanceof DropCreateValidationError ||
        error instanceof DropImageError ||
        error instanceof DropValidationError
      ) {
        let current = store.getDraft(draft.id) || draft;
        if (step !== "picture" && current.step !== "publishing") {
          const partial = extractValidPartialModalFields(step, interaction, {
            timeZone: this.botTimeZone(),
          });
          try {
            current = store.updateDraft(draft.id, {
              step,
              fields: { ...current.fields, ...partial },
            });
          } catch {
            // Keep latest loaded draft if update fails.
          }
        }
        await replyPrivately(
          interaction,
          null,
          buildWizardStepPayload(current, {
            dataDir: store.dataDir,
            error: error.message,
          })
        );
        return;
      }
      throw error;
    }
  }

  async handleEditModal(interaction, { step, dropId }) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.editDrop !== "function") {
      await replyPrivately(interaction, "Drop storage is not available.");
      return;
    }

    await deferPrivately(interaction);

    const existing = store.getDrop(dropId);
    if (!existing) {
      await replyPrivately(interaction, "That drop could not be found.");
      return;
    }
    if (existing.guildId !== interaction.guildId) {
      await replyPrivately(interaction, "That drop is not in this server.");
      return;
    }
    if (!isDropOpen(existing)) {
      await replyPrivately(interaction, "Locked or canceled drops cannot be edited.");
      return;
    }

    let newSavedImage = null;
    let result;
    try {
      let patch = {};
      if (step === "basics") {
        patch = parseBasicsModal(interaction);
      } else if (step === "picture") {
        const source = extractPictureModalSource(interaction);
        newSavedImage = await saveDropImageFromSource(store.dataDir, existing.id, {
          ...source,
          fetchImpl: this.client?.fetchImpl,
        });
        patch = {
          imagePath: newSavedImage.imagePath,
          imageName: newSavedImage.imageName,
        };
      } else if (step === "pickup") {
        patch = parsePickupModal(interaction, { timeZone: this.botTimeZone() });
      } else if (step === "counts") {
        patch = parseCountsModal(interaction);
      }

      result = store.editDrop(existing.id, patch, {
        actorId: interaction.user?.id,
      });
    } catch (error) {
      if (newSavedImage?.imagePath) {
        deleteStoredImage(store.dataDir, newSavedImage.imagePath);
      }
      if (
        error instanceof DropCreateValidationError ||
        error instanceof DropImageError ||
        error instanceof DropLimitBelowHeldError ||
        error instanceof DropNotOpenError ||
        error instanceof DropValidationError
      ) {
        const current = store.getDrop(existing.id) || existing;
        if (!isDropOpen(current)) {
          await replyPrivately(interaction, "Locked or canceled drops cannot be edited.");
          return;
        }
        await replyPrivately(
          interaction,
          null,
          buildEditDropPayload(current, signupCountsForDrop(store, current), {
            signups: store.listSignups(current.id),
            dataDir: store.dataDir,
            error: error.message,
          })
        );
        return;
      }
      throw error;
    }

    // DB edit committed: never delete the newly committed image below.
    const pictureChanged = Boolean(newSavedImage);
    const closeTimeChanged = result.previous.closeTime !== result.drop.closeTime;
    if (closeTimeChanged) {
      this.client?.dropCloser?.unschedule?.(result.drop.id);
      if (result.drop.closeTime && typeof this.client?.dropCloser?.schedule === "function") {
        try {
          await this.client.dropCloser.schedule(result.drop);
        } catch (scheduleError) {
          this.client?.logger?.error(scheduleError, "drop edit schedule");
        }
      }
    }

    const current = store.getDrop(result.drop.id) || result.drop;
    const postedOk = await this.updatePostedDrop(interaction, current, {
      includeImage: pictureChanged,
      replaceAttachments: pictureChanged,
    });

    if (
      pictureChanged &&
      result.previous.imagePath &&
      result.previous.imagePath !== current.imagePath
    ) {
      deleteStoredImage(store.dataDir, result.previous.imagePath);
    }

    const notice = postedOk
      ? "Drop updated."
      : "Drop updated, but the public post could not be refreshed.";
    await replyPrivately(
      interaction,
      null,
      buildEditDropPayload(current, signupCountsForDrop(store, current), {
        signups: store.listSignups(current.id),
        dataDir: store.dataDir,
        notice,
      })
    );
    return result;
  }

  async selectMenu(interaction) {
    const wizDraftId = parseWizardSelectCustomId(interaction.customId);
    if (wizDraftId) {
      if (await this.denyUnlessDropManager(interaction)) {
        return;
      }
      const store = this.client?.drops;
      if (!store || typeof store.getDraft !== "function") {
        await replyPrivately(interaction, "Drop storage is not available.");
        return;
      }
      this.purgeExpiredDraftImages(store);
      const owned = this.loadOwnedDraft(store, wizDraftId, interaction);
      if (!owned.ok) {
        await replyPrivately(interaction, owned.message);
        return;
      }
      if (owned.draft.step === "publishing") {
        await replyPrivately(interaction, "This drop is currently being published.");
        return;
      }
      const step = interaction.values?.[0];
      if (!["basics", "picture", "pickup", "counts"].includes(step)) {
        await replyPrivately(interaction, "Unknown wizard step.");
        return;
      }
      await this.openStepOrShowWizard(
        interaction,
        "wiz",
        step,
        owned.draft.id,
        owned.draft.fields,
        buildWizardStepPayload(owned.draft, { dataDir: store.dataDir })
      );
      return owned.draft;
    }

    const dropId = parsePickSelectCustomId(interaction.customId);
    if (!dropId) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Unknown drop action." })
      );
      return;
    }

    if (!interaction.user?.id) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Could not determine who chose a quantity." })
      );
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.getDrop !== "function") {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Drop storage is not available." })
      );
      return;
    }

    await deferPrivately(interaction);

    const rawValue = interaction.values?.[0];
    const quantity = Number(rawValue);
    if (!Number.isInteger(quantity) || quantity < 0) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "Choose a valid quantity." })
      );
      return;
    }

    const drop = store.getDrop(dropId);
    if (!drop) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ message: "That drop could not be found." })
      );
      return;
    }
    if (!isDropOpen(drop)) {
      await replyPrivately(
        interaction,
        null,
        buildMemberNoticeMessage({ drop, message: formatDropClosedReply(drop.status) })
      );
      return;
    }

    if (quantity === 0) {
      const existing = store.getSignup(drop.id, interaction.user.id);
      if (!existing || existing.status === "removed") {
        await replyPrivately(
          interaction,
          null,
          buildMemberNoticeMessage({
            drop,
            message: "You're not signed up for this drop. Press **In** to join.",
          })
        );
        return;
      }
      await replyPrivately(interaction, null, buildDropOutConfirmMessage(drop));
      return;
    }

    let result;
    try {
      const existing = store.getSignup(drop.id, interaction.user.id);
      if (existing && existing.status !== "removed") {
        result = store.setSignupQuantity(drop.id, interaction.user.id, quantity);
      } else {
        result = store.joinSignup(drop.id, interaction.user.id, { quantity });
      }
    } catch (error) {
      if (error instanceof DropNotFoundError) {
        await replyPrivately(
          interaction,
          null,
          buildMemberNoticeMessage({ message: "That drop could not be found." })
        );
        return;
      }
      if (error instanceof DropNotOpenError) {
        await replyPrivately(
          interaction,
          null,
          buildMemberNoticeMessage({ drop, message: formatDropClosedReply(error.dropStatus) })
        );
        return;
      }
      if (error instanceof QuantityExceedsMaxError || error instanceof DropValidationError) {
        await replyPrivately(
          interaction,
          null,
          buildMemberNoticeMessage({ drop, message: error.message })
        );
        return;
      }
      throw error;
    }

    await replyPrivately(interaction, null, buildJoinReplyMessage(result));
    await this.updatePostedDrop(interaction, result.drop);
    return result;
  }

  async button(interaction) {
    const wizButton = parseWizardButtonCustomId(interaction.customId);
    if (wizButton) {
      return this.handleWizardButton(interaction, wizButton);
    }

    const editButton = parseEditButtonCustomId(interaction.customId);
    if (editButton) {
      return this.handleEditButton(interaction, editButton);
    }

    const pickup = parsePickupButtonCustomId(interaction.customId);
    if (pickup) {
      return this.handlePickupButton(interaction, pickup);
    }

    const listPage = parseListPageButtonCustomId(interaction.customId);
    if (listPage) {
      return this.handleListPageButton(interaction, listPage);
    }

    const maxDropId = parseMaxButtonCustomId(interaction.customId);
    if (maxDropId) {
      return this.handleMaxButton(interaction, maxDropId);
    }

    const inDropId = parseInButtonCustomId(interaction.customId);
    if (inDropId) {
      return this.handleInButton(interaction, inDropId);
    }

    const qtyDropId = parseQtyButtonCustomId(interaction.customId);
    if (qtyDropId) {
      return this.handleQtyButton(interaction, qtyDropId);
    }

    const outDropId = parseOutButtonCustomId(interaction.customId);
    if (outDropId) {
      return this.handleOutButton(interaction, outDropId);
    }

    const outConfirmDropId = parseOutConfirmCustomId(interaction.customId);
    if (outConfirmDropId) {
      return this.handleOutConfirmButton(interaction, outConfirmDropId);
    }

    const outCancelDropId = parseOutCancelCustomId(interaction.customId);
    if (outCancelDropId) {
      return this.handleOutCancelButton(interaction, outCancelDropId);
    }

    await replyPrivately(
      interaction,
      null,
      buildMemberNoticeMessage({ message: "Unknown drop action." })
    );
  }
}

export default Drop;
