import { randomUUID } from "node:crypto";
import {
  AttachmentBuilder,
  SlashCommandBuilder,
  MessageFlags,
} from "discord.js";
import SlashCommand from "../../base/SlashCommand.js";
import {
  DropAlreadySettledError,
  DropNotFoundError,
  DropNotOpenError,
  DropValidationError,
  LegacyDropError,
  MAX_PER_PERSON_LIMIT,
  QuantityExceedsMaxError,
  SignupNotFoundError,
  requiredMaxPerPerson,
} from "../../db/drops.js";
import {
  MAX_MODAL_FIELD_ID,
  buildChangeMaxModal,
  buildModListPayload,
  buildSignupCsv,
  csvFilename,
  dropAutocompleteChoices,
  formatDropManageDenied,
  formatMaxChangeReply,
  formatPickupReply,
  formatRemoveReply,
  hasDropManagePermission,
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
  buildDropOutConfirmComponents,
  buildQuantitySelectComponents,
  buildStoredDropMessage,
  editDropPost,
  formatDropClosedReply,
  formatDropPostUpdateReply,
  formatDropSettleReply,
  formatJoinReply,
  formatMaxRaiseAnnouncement,
  formatMemberStatusPrompt,
  isDropOpen,
  parseDropCreateInput,
  parseInButtonCustomId,
  parseOutButtonCustomId,
  parseOutCancelCustomId,
  parseOutConfirmCustomId,
  parsePickSelectCustomId,
  parseQtyButtonCustomId,
  readCreateOptions,
  replyToDropPost,
} from "../../util/dropPost.js";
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

async function replyPrivately(interaction, content, extras = {}) {
  const payload = { flags: MessageFlags.Ephemeral, ...extras };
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

function dropCommandErrorMessage(error, action) {
  if (error instanceof SignupNotFoundError) {
    return "That person is not on this drop.";
  }
  if (error instanceof DropAlreadySettledError) {
    return formatDropSettleReply(action, error.dropStatus);
  }
  if (error instanceof DropValidationError || error instanceof DropNotFoundError) {
    return error.message;
  }
  return null;
}

async function tryReplyPrivately(interaction, content, logger) {
  try {
    await replyPrivately(interaction, content);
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
      usage: "/drop create | max | close | cancel | list | remove | pickup | export",
      enabled: true,
      permLevel: "User",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .setDMPermission(false)
      .addSubcommand((subcommand) =>
        subcommand
          .setName("create")
          .setDescription("Post a new bottle drop with an In button")
          .addStringOption((option) =>
            option
              .setName("bottle")
              .setDescription("Bottle name")
              .setRequired(true)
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
              .setDescription("Store or pickup location")
              .setRequired(false)
              .setMaxLength(100)
          )
          .addIntegerOption((option) =>
            option
              .setName("limit")
              .setDescription("Bottle limit (omit for unlimited)")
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
              .setDescription("Optional tasting notes")
              .setRequired(false)
              .setMaxLength(600)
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

  async executeCreate(interaction) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    let fields;
    try {
      fields = parseDropCreateInput(readCreateOptions(interaction), {
        timeZone: this.botTimeZone(),
      });
    } catch (error) {
      if (error instanceof DropCreateValidationError) {
        await interaction.reply({
          content: error.message,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      throw error;
    }

    const store = this.client?.drops;
    if (!store || typeof store.createDrop !== "function") {
      await interaction.reply({
        content: "Drop storage is not available.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!interaction.user?.id) {
      await interaction.reply({
        content: "Could not determine who created this drop.",
        flags: MessageFlags.Ephemeral,
      });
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

    const targetChannelId = target.channelId || interaction.channelId;
    const postedElsewhere = Boolean(targetChannelId && targetChannelId !== interaction.channelId);

    const draft = {
      id: randomUUID(),
      guildId: interaction.guildId,
      channelId: targetChannelId,
      createdBy: interaction.user.id,
      status: "open",
      ...fields,
    };
    const payload = buildDropMessage(draft, {
      allocated: 0,
      waitlisted: 0,
      allocatedBottles: 0,
      bottleLimit: draft.bottleLimit,
      maxPerPerson: draft.maxPerPerson,
    });

    let posted;
    let via;
    try {
      ({ posted, via } = await postDropMessage(interaction, payload, target.channel));
    } catch (error) {
      this.client?.logger?.error(error, "drop create");
      try {
        await deletePostedMessage(interaction, posted);
      } catch (cleanupError) {
        this.client?.logger?.error(cleanupError, "drop create cleanup");
      }
      await tryReplyPrivately(interaction, "Could not post the drop.", this.client?.logger);
      return;
    }

    try {
      const drop = store.createDrop({
        ...draft,
        messageId: posted.id,
      });
      let scheduled;
      if (typeof this.client?.dropCloser?.schedule === "function") {
        scheduled = await this.client.dropCloser.schedule(drop);
      }
      const current = store.getDrop(drop.id) || drop;
      if (!isDropOpen(current)) {
        let postedOk = scheduled?.postUpdated === true;
        if (!postedOk) {
          postedOk = await this.ensureCreatedDropSettled(posted, current);
        }
        const ack = postedOk
          ? postedElsewhere
            ? `Drop posted in <#${targetChannelId}> and locked (the close time was already past).`
            : "Drop posted and locked (the close time was already past)."
          : "The drop locked because the close time was already past, but the public post could not be updated. Try /drop close.";
        if (via === "send" || !postedOk) {
          await tryReplyPrivately(interaction, ack, this.client?.logger);
        }
        return current;
      }
      if (via === "send") {
        const ack = postedElsewhere ? `Drop posted in <#${targetChannelId}>.` : "Drop posted.";
        await tryReplyPrivately(interaction, ack, this.client?.logger);
      }
      return current;
    } catch (error) {
      this.client?.logger?.error(error, "drop create");
      try {
        await deletePostedMessage(interaction, posted);
      } catch (cleanupError) {
        this.client?.logger?.error(cleanupError, "drop create cleanup");
      }

      const message =
        error instanceof DropValidationError || error instanceof DropCreateValidationError
          ? error.message
          : "Could not save the drop. The post was removed.";
      await tryReplyPrivately(interaction, message, this.client?.logger);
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
    await replyPrivately(interaction, formatDropManageDenied(settings?.modRole));
    return true;
  }

  async applyMaxChange(interaction, drop, value, { announce = true, pingRole = null } = {}) {
    const store = this.requireDropStore();
    const shouldAnnounceIfRaised = Boolean(announce);
    const willAnnounce =
      shouldAnnounceIfRaised && drop.maxPerPerson != null && value > drop.maxPerPerson;

    let result;
    try {
      result = store.setMaxPerPerson(drop.id, value, {
        actorId: interaction.user?.id ?? null,
        announced: willAnnounce,
      });
    } catch (error) {
      if (error instanceof DropNotOpenError) {
        await replyPrivately(interaction, formatDropClosedReply(error.dropStatus));
        return;
      }
      if (
        error instanceof LegacyDropError ||
        error instanceof DropValidationError ||
        error instanceof DropNotFoundError
      ) {
        await replyPrivately(interaction, error.message);
        return;
      }
      throw error;
    }

    if (!result.changed) {
      await replyPrivately(interaction, formatMaxChangeReply(result));
      return result;
    }

    const postUpdated = await this.updatePostedDrop(interaction, result.drop);

    let announced = false;
    let announceFailed = false;
    if (result.direction === "raise" && shouldAnnounceIfRaised) {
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

    await replyPrivately(
      interaction,
      formatMaxChangeReply(result, { announced, announceFailed, postUpdated })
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
      const message = dropCommandErrorMessage(error);
      if (message) {
        await replyPrivately(interaction, message);
        return;
      }
      throw error;
    }
  }

  async executeSettle(interaction, { action, status, successMessage }) {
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
          const settle = formatDropSettleReply(action, error.dropStatus);
          await replyPrivately(
            interaction,
            posted ? settle : `${settle} The post could not be updated.`
          );
          return;
        }
        throw error;
      }
      this.client?.dropCloser?.unschedule?.(drop.id);
      const posted = await this.updatePostedDrop(interaction, result.drop);
      await replyPrivately(
        interaction,
        formatDropPostUpdateReply({
          action,
          alreadySettled: result.alreadySettled,
          posted,
          status: result.drop.status,
        }) || successMessage
      );
      return result;
    } catch (error) {
      const message = dropCommandErrorMessage(error, action);
      if (message) {
        await replyPrivately(interaction, message);
        return;
      }
      throw error;
    }
  }

  async executeClose(interaction) {
    return this.executeSettle(interaction, {
      action: "close",
      status: "closed",
      successMessage: "Drop locked. Final allocated list posted.",
    });
  }

  async executeCancel(interaction) {
    return this.executeSettle(interaction, {
      action: "cancel",
      status: "canceled",
      successMessage: "Drop canceled.",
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
      const message = dropCommandErrorMessage(error);
      if (message) {
        await replyPrivately(interaction, message);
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
      await replyPrivately(interaction, "Choose a user to remove.");
      return;
    }
    if (!interaction.user?.id) {
      await replyPrivately(interaction, "Could not determine who is removing this person.");
      return;
    }

    await deferPrivately(interaction);

    try {
      const store = this.requireDropStore();
      const drop = this.resolveCommandDrop(interaction);
      const result = store.removeSignup(drop.id, target.id, { removedBy: interaction.user.id });
      await replyPrivately(interaction, formatRemoveReply(result));
      await this.updatePostedDrop(interaction, result.drop);
      return result;
    } catch (error) {
      const message = dropCommandErrorMessage(error);
      if (message) {
        await replyPrivately(interaction, message);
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
      await replyPrivately(interaction, "Choose a user to mark.");
      return;
    }

    await deferPrivately(interaction);

    try {
      const store = this.requireDropStore();
      const drop = this.resolveCommandDrop(interaction);
      const result = store.setPickupStatus(drop.id, target.id, status);
      await replyPrivately(interaction, formatPickupReply(result.signup));
      return result;
    } catch (error) {
      const message = dropCommandErrorMessage(error);
      if (message) {
        await replyPrivately(interaction, message);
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
      const csv = buildSignupCsv(store.listSignups(drop.id));
      const file = new AttachmentBuilder(Buffer.from(csv, "utf8"), { name: csvFilename(drop) });
      await replyPrivately(interaction, `CSV for ${drop.bottleName}.`, { files: [file] });
      return drop;
    } catch (error) {
      const message = dropCommandErrorMessage(error);
      if (message) {
        await replyPrivately(interaction, message);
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

  async handlePickupButton(interaction, pickup) {
    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.setPickupStatus !== "function") {
      await replyPrivately(interaction, "Drop storage is not available.");
      return;
    }

    await deferPrivately(interaction);

    try {
      const drop = typeof store.getDrop === "function" ? store.getDrop(pickup.dropId) : undefined;
      if (!drop) {
        await replyPrivately(interaction, "That drop could not be found.");
        return;
      }
      if (drop.guildId !== interaction.guildId) {
        await replyPrivately(interaction, "That drop is not in this server.");
        return;
      }

      const result = store.setPickupStatus(pickup.dropId, pickup.userId, pickup.pickupStatus);
      const lastMaxChange =
        typeof store.getLatestMaxChange === "function"
          ? store.getLatestMaxChange(result.drop.id)
          : null;
      const payload = buildModListPayload(result.drop, store.listSignups(result.drop.id), {
        lastMaxChange,
      });
      if (typeof interaction.update === "function" && !interaction.deferred && !interaction.replied) {
        await interaction.update(payload);
        return result;
      }
      await replyPrivately(interaction, formatPickupReply(result.signup), payload);
      return result;
    } catch (error) {
      const message = dropCommandErrorMessage(error);
      if (message) {
        await replyPrivately(interaction, message);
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

  async updatePostedDrop(interaction, drop) {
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
      const payload = buildStoredDropMessage(store, current);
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
      await replyPrivately(interaction, "Could not determine who pressed In.");
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.joinSignup !== "function") {
      await replyPrivately(interaction, "Drop storage is not available.");
      return;
    }

    await deferPrivately(interaction);

    const drop = typeof store.getDrop === "function" ? store.getDrop(dropId) : undefined;
    if (!drop) {
      await replyPrivately(interaction, "That drop could not be found.");
      return;
    }
    if (!isDropOpen(drop)) {
      await replyPrivately(interaction, formatDropClosedReply(drop.status));
      return;
    }

    // Legacy drop (maxPerPerson === null): keep exact one-bottle behavior.
    if (drop.maxPerPerson == null) {
      let result;
      try {
        result = store.joinSignup(dropId, interaction.user.id);
      } catch (error) {
        if (error instanceof DropNotFoundError) {
          await replyPrivately(interaction, "That drop could not be found.");
          return;
        }
        if (error instanceof DropNotOpenError) {
          await replyPrivately(interaction, formatDropClosedReply(error.dropStatus));
          return;
        }
        throw error;
      }

      await replyPrivately(interaction, formatJoinReply(result));
      await this.updatePostedDrop(interaction, result.drop);
      return result;
    }

    const existing = store.getSignup(drop.id, interaction.user.id);
    if (existing && existing.status !== "removed") {
      const position = this.signupPositionFor(store, drop.id, interaction.user.id);
      await replyPrivately(interaction, formatMemberStatusPrompt(drop, existing, position), {
        components: buildQuantitySelectComponents(drop.id, drop.maxPerPerson, {
          currentQty: existing.requestedQty,
          allowDropOut: true,
        }),
      });
      return;
    }

    if (drop.maxPerPerson === 1) {
      let result;
      try {
        result = store.joinSignup(drop.id, interaction.user.id, { quantity: 1 });
      } catch (error) {
        if (error instanceof DropNotFoundError) {
          await replyPrivately(interaction, "That drop could not be found.");
          return;
        }
        if (error instanceof DropNotOpenError) {
          await replyPrivately(interaction, formatDropClosedReply(error.dropStatus));
          return;
        }
        if (error instanceof QuantityExceedsMaxError || error instanceof DropValidationError) {
          await replyPrivately(interaction, error.message);
          return;
        }
        throw error;
      }

      await replyPrivately(interaction, formatJoinReply(result));
      await this.updatePostedDrop(interaction, result.drop);
      return result;
    }

    await replyPrivately(
      interaction,
      `How many bottles of **${drop.bottleName}** do you want? (Max ${drop.maxPerPerson} per person)`,
      {
        components: buildQuantitySelectComponents(drop.id, drop.maxPerPerson),
      }
    );
  }

  async handleQtyButton(interaction, dropId) {
    if (!interaction.user?.id) {
      await replyPrivately(interaction, "Could not determine who pressed Change quantity.");
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.getDrop !== "function") {
      await replyPrivately(interaction, "Drop storage is not available.");
      return;
    }

    await deferPrivately(interaction);

    const drop = store.getDrop(dropId);
    if (!drop) {
      await replyPrivately(interaction, "That drop could not be found.");
      return;
    }
    if (!isDropOpen(drop)) {
      await replyPrivately(interaction, formatDropClosedReply(drop.status));
      return;
    }

    const existing = store.getSignup(drop.id, interaction.user.id);
    if (!existing || existing.status === "removed") {
      await replyPrivately(interaction, "You're not signed up for this drop. Press **In** to join.");
      return;
    }

    const position = this.signupPositionFor(store, drop.id, interaction.user.id);
    await replyPrivately(interaction, formatMemberStatusPrompt(drop, existing, position), {
      components: buildQuantitySelectComponents(drop.id, drop.maxPerPerson ?? 1, {
        currentQty: existing.requestedQty,
        allowDropOut: true,
      }),
    });
  }

  async handleOutButton(interaction, dropId) {
    if (!interaction.user?.id) {
      await replyPrivately(interaction, "Could not determine who pressed Drop out.");
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.getDrop !== "function") {
      await replyPrivately(interaction, "Drop storage is not available.");
      return;
    }

    await deferPrivately(interaction);

    const drop = store.getDrop(dropId);
    if (!drop) {
      await replyPrivately(interaction, "That drop could not be found.");
      return;
    }
    if (!isDropOpen(drop)) {
      await replyPrivately(interaction, formatDropClosedReply(drop.status));
      return;
    }

    const existing = store.getSignup(drop.id, interaction.user.id);
    if (!existing || existing.status === "removed") {
      await replyPrivately(interaction, "You're not signed up for this drop. Press **In** to join.");
      return;
    }

    await replyPrivately(interaction, "Drop out of this drop?", {
      components: buildDropOutConfirmComponents(drop.id),
    });
  }

  async handleOutConfirmButton(interaction, dropId) {
    if (!interaction.user?.id) {
      await replyPrivately(interaction, "Could not determine who pressed Confirm.");
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.dropOutSignup !== "function") {
      await replyPrivately(interaction, "Drop storage is not available.");
      return;
    }

    await deferPrivately(interaction);

    let result;
    try {
      result = store.dropOutSignup(dropId, interaction.user.id);
    } catch (error) {
      if (error instanceof DropNotFoundError) {
        await replyPrivately(interaction, "That drop could not be found.");
        return;
      }
      if (error instanceof DropNotOpenError) {
        await replyPrivately(interaction, formatDropClosedReply(error.dropStatus));
        return;
      }
      throw error;
    }

    if (result.alreadyRemoved) {
      await replyPrivately(interaction, "You're not signed up for this drop.");
      return result;
    }

    await replyPrivately(interaction, "You've dropped out. Your bottles went back to the drop.");
    await this.updatePostedDrop(interaction, result.drop);
    return result;
  }

  async handleOutCancelButton(interaction) {
    await replyPrivately(interaction, "Kept your spot in this drop.");
  }

  async handleMaxButton(interaction, dropId) {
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
      await replyPrivately(interaction, formatDropClosedReply(drop.status));
      return;
    }
    if (drop.maxPerPerson == null) {
      await replyPrivately(interaction, new LegacyDropError().message);
      return;
    }
    if (typeof interaction.showModal !== "function") {
      await replyPrivately(interaction, "Use `/drop max` to change the max per person.");
      return;
    }

    await interaction.showModal(buildChangeMaxModal(drop));
  }

  async modal(interaction) {
    const dropId = parseMaxModalCustomId(interaction.customId);
    if (!dropId) {
      await replyPrivately(interaction, "Unknown drop action.");
      return;
    }

    if (await this.denyUnlessDropManager(interaction)) {
      return;
    }

    await deferPrivately(interaction);

    try {
      const store = this.requireDropStore();
      const drop = store.getDrop(dropId);
      if (!drop) {
        await replyPrivately(interaction, "That drop could not be found.");
        return;
      }
      if (drop.guildId !== interaction.guildId) {
        await replyPrivately(interaction, "That drop is not in this server.");
        return;
      }
      const rawValue = interaction.fields?.getTextInputValue?.(MAX_MODAL_FIELD_ID);
      const value = requiredMaxPerPerson(rawValue, "max_per_person");
      return await this.applyMaxChange(interaction, drop, value, {
        announce: true,
        pingRole: null,
      });
    } catch (error) {
      const message = dropCommandErrorMessage(error);
      if (message) {
        await replyPrivately(interaction, message);
        return;
      }
      throw error;
    }
  }

  async selectMenu(interaction) {
    const dropId = parsePickSelectCustomId(interaction.customId);
    if (!dropId) {
      await replyPrivately(interaction, "Unknown drop action.");
      return;
    }

    if (!interaction.user?.id) {
      await replyPrivately(interaction, "Could not determine who chose a quantity.");
      return;
    }

    const store = this.client?.drops;
    if (!store || typeof store.getDrop !== "function") {
      await replyPrivately(interaction, "Drop storage is not available.");
      return;
    }

    await deferPrivately(interaction);

    const rawValue = interaction.values?.[0];
    const quantity = Number(rawValue);
    if (!Number.isInteger(quantity) || quantity < 0) {
      await replyPrivately(interaction, "Choose a valid quantity.");
      return;
    }

    const drop = store.getDrop(dropId);
    if (!drop) {
      await replyPrivately(interaction, "That drop could not be found.");
      return;
    }
    if (!isDropOpen(drop)) {
      await replyPrivately(interaction, formatDropClosedReply(drop.status));
      return;
    }

    if (quantity === 0) {
      const existing = store.getSignup(drop.id, interaction.user.id);
      if (!existing || existing.status === "removed") {
        await replyPrivately(
          interaction,
          "You're not signed up for this drop. Press **In** to join."
        );
        return;
      }
      await replyPrivately(interaction, "Drop out of this drop?", {
        components: buildDropOutConfirmComponents(drop.id),
      });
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
        await replyPrivately(interaction, "That drop could not be found.");
        return;
      }
      if (error instanceof DropNotOpenError) {
        await replyPrivately(interaction, formatDropClosedReply(error.dropStatus));
        return;
      }
      if (error instanceof QuantityExceedsMaxError || error instanceof DropValidationError) {
        await replyPrivately(interaction, error.message);
        return;
      }
      throw error;
    }

    await replyPrivately(interaction, formatJoinReply(result));
    await this.updatePostedDrop(interaction, result.drop);
    return result;
  }

  async button(interaction) {
    const pickup = parsePickupButtonCustomId(interaction.customId);
    if (pickup) {
      return this.handlePickupButton(interaction, pickup);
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
      return this.handleOutCancelButton(interaction);
    }

    await replyPrivately(interaction, "Unknown drop action.");
  }
}

export default Drop;
