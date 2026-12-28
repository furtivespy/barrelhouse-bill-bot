import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ButtonBuilder,
  ButtonStyle,
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  EmbedBuilder,
  MessageFlags,
  SectionBuilder,
  TextDisplayBuilder,
} from "discord.js";
import {
  allText,
  createSession,
  formatSummary,
  summarizePayload,
} from "../scripts/control/execute.js";

const ROOT = path.resolve(import.meta.dir, "..");

function buildSampleV2Container(heading, collapsibleLabel, collapsibleBody) {
  return new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(heading))
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent("Section detail"))
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId("v2:btn")
            .setLabel("Open")
            .setStyle(ButtonStyle.Primary)
        )
    )
    .addCollapsibleComponents(
      new CollapsibleBuilder().addItems(
        new CollapsibleItemBuilder()
          .setLabel(collapsibleLabel)
          .setDescription("Collapsible subtext")
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(collapsibleBody))
      )
    );
}

describe("control execute Components V2 support", () => {
  test("summarizePayload extracts nested V2 text and keeps legacy embeds working", () => {
    const v2Summary = summarizePayload("reply", {
      flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral],
      components: [
        buildSampleV2Container(
          "Blanton's Gold",
          "Allocation details",
          "2 bottles remaining"
        ),
      ],
    });
    expect(v2Summary.isV2).toBe(true);
    expect(v2Summary.visibility).toBe("ephemeral");
    expect(v2Summary.text).toBeNull();
    expect(v2Summary.embeds).toEqual([]);
    expect(v2Summary.v2Text).toEqual([
      "Blanton's Gold",
      "Section detail",
      "Allocation details",
      "Collapsible subtext",
      "2 bottles remaining",
    ]);

    const legacySummary = summarizePayload("channelPost", {
      content: "Legacy drop post",
      embeds: [
        new EmbedBuilder()
          .setTitle("Eagle Rare")
          .setDescription("10 Year Single Barrel")
          .addFields({ name: "Price", value: "$44.99" }),
      ],
    });
    expect(legacySummary.isV2).toBe(false);
    expect(legacySummary.text).toBe("Legacy drop post");
    expect(legacySummary.embeds).toEqual([
      "Eagle Rare | 10 Year Single Barrel | Price: $44.99",
    ]);
    expect(legacySummary.v2Text).toEqual([]);
  });

  test("createSession captures V2 replies, channel posts, and message edits in allText and formatSummary", async () => {
    const session = await createSession();
    try {
      session.client.slash_commands.set("v2demo", {
        help: { name: "v2demo", permLevel: "User" },
        conf: { enabled: true, permLevel: "User" },
        async execute(interaction) {
          const posted = await interaction.channel.send({
            flags: MessageFlags.IsComponentsV2,
            components: [
              buildSampleV2Container(
                "Initial V2 Post",
                "Initial Roster",
                "Alice (1 bottle)"
              ),
            ],
          });
          await interaction.reply({
            flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral],
            components: [
              new TextDisplayBuilder().setContent(`Posted ${posted.id} via V2 reply`),
            ],
          });
        },
        async button(interaction) {
          const msg = await interaction.channel.messages.fetch("msg-1");
          await msg.edit({
            flags: MessageFlags.IsComponentsV2,
            components: [
              buildSampleV2Container(
                "Edited V2 Post",
                "Updated Roster",
                "Bob joined (2 bottles)"
              ),
            ],
          });
          await interaction.reply({
            content: "Edited message",
            flags: MessageFlags.Ephemeral,
          });
        },
      });

      const runSummary = await session.run("v2demo");
      const btnSummary = await session.button("v2demo:edit");

      expect(runSummary.posts).toHaveLength(1);
      expect(runSummary.posts[0].v2Text).toContain("Initial V2 Post");
      expect(runSummary.posts[0].v2Text).toContain("Alice (1 bottle)");
      expect(runSummary.replies[0].v2Text).toContain("Posted msg-1 via V2 reply");

      expect(btnSummary.edits).toHaveLength(1);
      expect(btnSummary.edits[0].id).toBe("msg-1");
      expect(btnSummary.edits[0].v2Text).toContain("Edited V2 Post");
      expect(btnSummary.edits[0].v2Text).toContain("Updated Roster");
      expect(btnSummary.edits[0].v2Text).toContain("Bob joined (2 bottles)");

      const combined = allText(session.results);
      expect(combined).toContain("Initial V2 Post");
      expect(combined).toContain("Posted msg-1 via V2 reply");
      expect(combined).toContain("Updated Roster");
      expect(combined).toContain("Bob joined (2 bottles)");

      const formattedRun = formatSummary(runSummary);
      expect(formattedRun).toContain('v2: "Initial V2 Post"');
      expect(formattedRun).toContain('v2: "Posted msg-1 via V2 reply"');

      const formattedBtn = formatSummary(btnSummary);
      expect(formattedBtn).toContain("message edit msg-1");
      expect(formattedBtn).toContain('v2: "Bob joined (2 bottles)"');
    } finally {
      session.cleanup();
    }
  });

  test("control execute --contains matches nested V2 collapsible text in replies, posts, and edits", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "control-v2-fixture-"));
    const fixturePath = path.join(tmpDir, "v2-fixture.js");
    const requireFromRoot = createRequire(path.join(ROOT, "package.json"));
    const discordUrl = pathToFileURL(requireFromRoot.resolve("discord.js")).href;
    fs.writeFileSync(
      fixturePath,
      `import {
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  MessageFlags,
  TextDisplayBuilder,
} from ${JSON.stringify(discordUrl)};

export default async (ctx) => {
  const session = await ctx.session();
  session.client.slash_commands.set("v2cli", {
    help: { name: "v2cli", permLevel: "User" },
    conf: { enabled: true, permLevel: "User" },
    async execute(interaction) {
      const msg = await interaction.channel.send({
        flags: MessageFlags.IsComponentsV2,
        components: [
          new ContainerBuilder().addTextDisplayComponents(
            new TextDisplayBuilder().setContent("CLI V2 Channel Post")
          ),
        ],
      });
      await msg.edit({
        flags: MessageFlags.IsComponentsV2,
        components: [
          new ContainerBuilder().addCollapsibleComponents(
            new CollapsibleBuilder().addItems(
              new CollapsibleItemBuilder()
                .setLabel("Hidden Notes")
                .addTextDisplayComponents(
                  new TextDisplayBuilder().setContent("CLI V2 Collapsible Edit")
                )
            )
          ),
        ],
      });
      await interaction.reply({
        flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral],
        components: [new TextDisplayBuilder().setContent("CLI V2 Reply")],
      });
    },
  });
  await session.run("v2cli");
};
`
    );

    try {
      for (const needle of [
        "CLI V2 Channel Post",
        "CLI V2 Collapsible Edit",
        "CLI V2 Reply",
      ]) {
        const result = spawnSync(
          "bun",
          ["--no-env-file", "scripts/control-bill.js", "execute", fixturePath, "--contains", needle],
          { cwd: ROOT, encoding: "utf8" }
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toContain(needle);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
