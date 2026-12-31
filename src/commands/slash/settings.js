import {
  InteractionContextType,
  SlashCommandBuilder,
  PermissionsBitField,
} from "discord.js";
import SlashCommand from "../../base/SlashCommand.js";
import {
  SETTINGS_KEYS,
  buildSettingGetMessage,
  buildSettingResetMessage,
  buildSettingSetMessage,
  buildSettingsNoticeMessage,
  buildSettingsShowMessage,
  guildFromInteraction,
  isKnownSettingKey,
  resolveDefaults,
} from "../../util/settings.js";

function addKeyOption(option, description) {
  return option
    .setName("key")
    .setDescription(description)
    .setRequired(true)
    .addChoices(...SETTINGS_KEYS.map((key) => ({ name: key, value: key })));
}

class Settings extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "settings",
      description: "View or change this server's bot settings",
      usage: "/settings show",
      enabled: true,
      permLevel: "Administrator",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description)
      .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
      .setContexts(InteractionContextType.Guild)
      .addSubcommand((subcommand) =>
        subcommand.setName("show").setDescription("Show all guild settings")
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName("get")
          .setDescription("Show one setting")
          .addStringOption((option) => addKeyOption(option, "Setting to view"))
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName("set")
          .setDescription("Override a setting for this server")
          .addStringOption((option) => addKeyOption(option, "Setting to change"))
          .addStringOption((option) =>
            option
              .setName("value")
              .setDescription("New value")
              .setRequired(true)
          )
      )
      .addSubcommand((subcommand) =>
        subcommand
          .setName("reset")
          .setDescription("Reset a setting to the bot default")
          .addStringOption((option) => addKeyOption(option, "Setting to reset"))
      );
  }

  async execute(interaction) {
    if (!interaction.guildId) {
      await interaction.reply(
        buildSettingsNoticeMessage({
          title: "Server Settings",
          body: "Use `/settings` in a server.",
        })
      );
      return;
    }

    const subcommand = interaction.options.getSubcommand();
    const guild = guildFromInteraction(interaction);
    const settings = this.client.getSettings(guild);
    const defaults = {
      ...resolveDefaults(this.client.config?.defaultSettings),
      ...(this.client.settings?.get("default") || {}),
    };

    if (subcommand === "show") {
      await interaction.reply(buildSettingsShowMessage(settings));
      return;
    }

    const key = interaction.options.getString("key");
    if (!isKnownSettingKey(key)) {
      await interaction.reply(
        buildSettingsNoticeMessage({
          title: "Unknown Setting",
          body: `Unknown setting \`${key}\`. Known keys: ${SETTINGS_KEYS.join(", ")}`,
        })
      );
      return;
    }

    if (subcommand === "get") {
      await interaction.reply(buildSettingGetMessage(key, settings[key]));
      return;
    }

    if (subcommand === "set") {
      const value = interaction.options.getString("value");
      if (value === settings[key]) {
        await interaction.reply(
          buildSettingSetMessage(key, settings[key], { unchanged: true })
        );
        return;
      }
      this.client.writeSettings(interaction.guildId, { [key]: value });
      await interaction.reply(buildSettingSetMessage(key, value));
      return;
    }

    if (subcommand === "reset") {
      this.client.writeSettings(interaction.guildId, { [key]: defaults[key] });
      await interaction.reply(buildSettingResetMessage(key, defaults[key]));
      return;
    }

    await interaction.reply(
      buildSettingsNoticeMessage({
        title: "Server Settings",
        body: "Unknown settings action.",
      })
    );
  }
}

export default Settings;
