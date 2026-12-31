import { describe, expect, test } from "bun:test";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ComponentType,
  ContainerBuilder,
  MessageFlags,
  MessageFlagsBitField,
  SectionBuilder,
  SeparatorBuilder,
  TextDisplayBuilder,
} from "discord.js";
import {
  ERROR_ACCENT_COLOR,
  MAX_COLLAPSIBLE_DESCRIPTION,
  MAX_COLLAPSIBLE_LABEL,
  MAX_MESSAGE_FILES,
  MAX_V2_COMPONENTS,
  MAX_V2_TEXT_CHARS,
  PERMISSION_ACCENT_COLOR,
  allocateTextBudgets,
  buildNoticeV2Payload,
  countV2Components,
  countV2TextDisplayChars,
  extractV2Text,
  hasComponentsV2Flag,
  isHttpUrl,
  toPlainComponent,
  truncateLines,
  truncateText,
} from "../src/util/discordV2.js";
import { isEphemeralPayload, isValidDropV2Payload } from "./helpers/dropV2.js";

describe("discordV2 constants", () => {
  test("exports Discord Components V2 limits", () => {
    expect(MAX_V2_TEXT_CHARS).toBe(4000);
    expect(MAX_V2_COMPONENTS).toBe(40);
    expect(MAX_MESSAGE_FILES).toBe(10);
    expect(MAX_COLLAPSIBLE_LABEL).toBe(100);
    expect(MAX_COLLAPSIBLE_DESCRIPTION).toBe(100);
  });
});

describe("truncateText", () => {
  test("returns text unchanged when within limit and appends ellipsis when over", () => {
    expect(truncateText("Blanton's", 20)).toBe("Blanton's");
    expect(truncateText("Blanton's", 9)).toBe("Blanton's");
    expect(truncateText("Blanton's Single Barrel", 12)).toBe("Blanton's...");
    expect(truncateText("abcdef", 3)).toBe("abc");
    expect(truncateText("abcdef", 0)).toBe("");
    expect(truncateText(null, 10)).toBe("");
  });
});

describe("truncateLines", () => {
  test("preserves whole lines and appends omitted count without slicing tags", () => {
    const lines = [
      "<@1> — 2 bottles (<t:1700000000:R>)",
      "<@2> — 1 bottle (<t:1700000100:R>)",
      "<@3> — 1 bottle (<t:1700000200:R>)",
    ];
    const full = lines.join("\n");
    expect(truncateLines(lines, full.length)).toBe(full);

    const limited = truncateLines(lines, 60);
    expect(limited.length).toBeLessThanOrEqual(60);
    expect(limited).toBe(`${lines[0]}\n… and 2 more`);
    expect(limited).not.toContain("<@2");
  });

  test("falls back cleanly when even the first line does not fit", () => {
    expect(truncateLines(["very long line that exceeds budget", "second"], 15)).toBe(
      "… and 2 more"
    );
    expect(truncateLines(["very long line"], 5)).toBe("… ...");
    expect(truncateLines([], 20)).toBe("");
    expect(truncateLines("abc", 0)).toBe("");
  });
});

describe("allocateTextBudgets", () => {
  test("water-fills short sections first and splits remaining budget across long sections", () => {
    const sections = [
      { id: "short", text: "Hello" },
      { id: "longA", text: "A".repeat(40) },
      { id: "longB", text: "B".repeat(40) },
    ];
    const allocated = allocateTextBudgets(sections, 35);
    expect(allocated.map((s) => s.id)).toEqual(["short", "longA", "longB"]);
    expect(allocated[0].text).toBe("Hello");
    expect(allocated[1].text.length).toBeLessThanOrEqual(15);
    expect(allocated[2].text.length).toBeLessThanOrEqual(15);
    expect(allocated.reduce((sum, s) => sum + s.text.length, 0)).toBeLessThanOrEqual(35);
  });

  test("honors lineBoundary truncation and drops empty sections", () => {
    const allocated = allocateTextBudgets(
      [
        { id: "blank", text: "   " },
        { id: "roster", text: "Line 1\nLine 2\nLine 3\nLine 4", lineBoundary: true },
      ],
      22
    );
    expect(allocated).toHaveLength(1);
    expect(allocated[0].text).toContain("… and");
    expect(allocated[0].text.length).toBeLessThanOrEqual(22);
  });
});

describe("V2 component counting and text extraction", () => {
  test("counts nested components including accessories and collapsible items", () => {
    const container = new ContainerBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent("Header"))
      .addSeparatorComponents(new SeparatorBuilder())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent("Section body"))
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId("drop:in:1")
              .setLabel("I'm in")
              .setStyle(ButtonStyle.Primary)
          )
      )
      .addCollapsibleComponents(
        new CollapsibleBuilder().addItems(
          new CollapsibleItemBuilder()
            .setLabel("Tasting notes")
            .setDescription("Caramel & oak")
            .addTextDisplayComponents(new TextDisplayBuilder().setContent("Rich finish"))
        )
      )
      .addActionRowComponents(
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId("drop:out:1")
            .setLabel("Drop out")
            .setStyle(ButtonStyle.Secondary)
        )
      );

    // Container(1) + TextDisplay(1) + Separator(1) + Section(1) + TextDisplay(1) + Button accessory(1)
    // + Collapsible(1) + TextDisplay inside item(1) + ActionRow(1) + Button(1) = 10
    expect(countV2Components([container])).toBe(10);
    expect(countV2Components([container])).toBeLessThanOrEqual(MAX_V2_COMPONENTS);

    // Only TextDisplay contents: "Header" (6) + "Section body" (12) + "Rich finish" (11) = 29
    expect(countV2TextDisplayChars([container])).toBe(29);
    expect(countV2TextDisplayChars([container])).toBeLessThanOrEqual(MAX_V2_TEXT_CHARS);

    expect(extractV2Text([container])).toEqual([
      "Header",
      "Section body",
      "Tasting notes",
      "Caramel & oak",
      "Rich finish",
    ]);
  });

  test("detects when component or text limits are exceeded", () => {
    const manyDisplays = Array.from({ length: MAX_V2_COMPONENTS + 1 }, (_, i) => ({
      type: ComponentType.TextDisplay,
      content: `Item ${i}`,
    }));
    expect(countV2Components(manyDisplays)).toBe(MAX_V2_COMPONENTS + 1);

    const longDisplay = [
      { type: ComponentType.TextDisplay, content: "x".repeat(MAX_V2_TEXT_CHARS + 5) },
    ];
    expect(countV2TextDisplayChars(longDisplay)).toBe(MAX_V2_TEXT_CHARS + 5);
  });

  test("falls back to builder internals if toJSON throws on an incomplete builder", () => {
    const brokenBuilder = {
      data: { type: ComponentType.TextDisplay, content: "Fallback text" },
      toJSON() {
        throw new Error("incomplete");
      },
    };
    expect(toPlainComponent(brokenBuilder)).toMatchObject({
      type: ComponentType.TextDisplay,
      content: "Fallback text",
    });
    expect(extractV2Text([brokenBuilder])).toEqual(["Fallback text"]);
  });
});

describe("hasComponentsV2Flag", () => {
  test("detects IsComponentsV2 across BitField, number, bigint, and array flags", () => {
    expect(hasComponentsV2Flag({ flags: MessageFlags.IsComponentsV2 })).toBe(true);
    expect(
      hasComponentsV2Flag({ flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral })
    ).toBe(true);
    expect(hasComponentsV2Flag({ flags: BigInt(MessageFlags.IsComponentsV2) })).toBe(true);
    expect(
      hasComponentsV2Flag({ flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral] })
    ).toBe(true);
    expect(
      hasComponentsV2Flag({ flags: new MessageFlagsBitField(MessageFlags.IsComponentsV2) })
    ).toBe(true);

    expect(hasComponentsV2Flag({ flags: MessageFlags.Ephemeral })).toBe(false);
    expect(hasComponentsV2Flag({ flags: [MessageFlags.Ephemeral] })).toBe(false);
    expect(hasComponentsV2Flag({ flags: Number.NaN })).toBe(false);
    expect(hasComponentsV2Flag({})).toBe(false);
    expect(hasComponentsV2Flag(null)).toBe(false);
  });
});

describe("isHttpUrl", () => {
  test("accepts only http and https URLs", () => {
    expect(isHttpUrl("https://cdn.example.com/bottle.png")).toBe(true);
    expect(isHttpUrl("http://example.com/image.jpg")).toBe(true);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("ftp://example.com/file")).toBe(false);
    expect(isHttpUrl("   ")).toBe(false);
    expect(isHttpUrl(null)).toBe(false);
  });
});

describe("buildNoticeV2Payload", () => {
  test("builds a compact V2 container with optional title and hint", () => {
    const payload = buildNoticeV2Payload({
      title: "Permission required",
      message: "You cannot run this command.",
      hint: "Ask an admin for help.",
      accentColor: PERMISSION_ACCENT_COLOR,
      ephemeral: true,
    });

    expect(isValidDropV2Payload(payload)).toBe(true);
    expect(isEphemeralPayload(payload)).toBe(true);
    expect(toPlainComponent(payload.components[0]).accent_color).toBe(PERMISSION_ACCENT_COLOR);
    expect(extractV2Text(payload.components)).toEqual([
      "### Permission required",
      "You cannot run this command.",
      "-# Ask an admin for help.",
    ]);
  });

  test("omits Ephemeral flag for edit payloads and enforces V2 text and component limits", () => {
    const payload = buildNoticeV2Payload({
      title: "Something went wrong",
      message: "x".repeat(MAX_V2_TEXT_CHARS + 500),
      hint: "Try again later.",
      accentColor: ERROR_ACCENT_COLOR,
      ephemeral: false,
    });

    expect(isValidDropV2Payload(payload)).toBe(true);
    expect(isEphemeralPayload(payload)).toBe(false);
    expect(countV2TextDisplayChars(payload.components)).toBeLessThanOrEqual(MAX_V2_TEXT_CHARS);
    expect(countV2Components(payload.components)).toBeLessThanOrEqual(MAX_V2_COMPONENTS);
  });

  test("falls back cleanly when all text inputs are empty", () => {
    const payload = buildNoticeV2Payload({ title: "", message: "   ", hint: null });
    expect(isValidDropV2Payload(payload)).toBe(true);
    expect(extractV2Text(payload.components)).toEqual(["Something went wrong."]);
  });
});
