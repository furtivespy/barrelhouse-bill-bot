import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SlashCommandBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from "discord.js";
import SlashCommand from "../../base/SlashCommand.js";
import { isHttpUrl } from "../../util/discordV2.js";

const PING_AGAIN_ID = "ping:again";
const PING_ACCENT_COLOR = 0xc4a35a;

function buildPingMessage({ avatarUrl = null } = {}) {
  const heading = new TextDisplayBuilder().setContent("## Pong!");
  const body = new TextDisplayBuilder().setContent(
    "Barrelhouse Bill is online and ready to pour."
  );

  const container = new ContainerBuilder().setAccentColor(PING_ACCENT_COLOR);

  if (isHttpUrl(avatarUrl)) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(heading, body)
        .setThumbnailAccessory(
          new ThumbnailBuilder()
            .setURL(avatarUrl)
            .setDescription("Barrelhouse Bill avatar")
        )
    );
  } else {
    container.addTextDisplayComponents(heading, body);
  }

  container
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(PING_AGAIN_ID)
          .setLabel("Again")
          .setStyle(ButtonStyle.Secondary)
      )
    );

  return {
    flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] },
  };
}

function buildPingAgainMessage() {
  const container = new ContainerBuilder()
    .setAccentColor(PING_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent("### Pong again!"),
      new TextDisplayBuilder().setContent("Component routing is working.")
    );

  return {
    flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] },
  };
}

class Ping extends SlashCommand {
  constructor(client) {
    super(client, {
      name: "ping",
      description: "Replies with Pong!",
      usage: "/ping",
      enabled: true,
      permLevel: "User",
    });
    this.data = new SlashCommandBuilder()
      .setName(this.help.name)
      .setDescription(this.help.description);
  }

  async execute(interaction) {
    const client = this.client || interaction.client;
    const avatarUrl = client?.user?.displayAvatarURL?.() ?? null;

    await interaction.reply(buildPingMessage({ avatarUrl }));
  }

  async button(interaction) {
    await interaction.reply(buildPingAgainMessage());
  }
}

Ping.PING_AGAIN_ID = PING_AGAIN_ID;
Ping.buildPingMessage = buildPingMessage;
Ping.buildPingAgainMessage = buildPingAgainMessage;
export default Ping;
