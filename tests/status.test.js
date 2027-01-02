import { describe, expect, test } from "bun:test";
import Status from "../src/commands/slash/status.js";
import { version } from "../package.json";
import {
  dropPostText,
  isEphemeralPayload,
  isValidDropV2Payload,
} from "./helpers/dropV2.js";

function silentLogger() {
  return {
    info() {},
    error() {},
    warn() {},
    debug() {},
    cmd() {},
    ready() {},
    time() {},
  };
}

function statusClient({ serverCount = 0 } = {}) {
  return {
    logger: silentLogger(),
    guilds: { cache: { size: serverCount } },
  };
}

describe("/status", () => {
  test("exposes slash metadata and formats uptime, version, and server count", () => {
    const status = new Status(statusClient());

    expect(status.data.name).toBe("status");
    expect(status.data.description).toBe(
      "Shows bot uptime, version, and server count"
    );
    expect(Status.formatUptime(0)).toBe("0s");
    expect(Status.formatUptime(90)).toBe("1m 30s");
    expect(Status.formatUptime(93784)).toBe("1d 2h 3m 4s");
    expect(
      Status.buildStatusLines({
        version: "1.2.3",
        uptimeSeconds: 90,
        serverCount: 4,
      })
    ).toBe("Version: 1.2.3\nUptime: 1m 30s\nServers: 4");
  });

  test("replies with a private V2 container showing version, uptime, and server count", async () => {
    const status = new Status(statusClient({ serverCount: 3 }));
    const replies = [];
    const originalUptime = process.uptime;
    process.uptime = () => 90;

    try {
      await status.execute({
        client: statusClient({ serverCount: 3 }),
        reply: async (payload) => {
          replies.push(payload);
        },
      });
    } finally {
      process.uptime = originalUptime;
    }

    expect(replies).toHaveLength(1);
    const reply = replies[0];
    expect(isValidDropV2Payload(reply)).toBe(true);
    expect(isEphemeralPayload(reply)).toBe(true);
    expect(reply.content).toBeUndefined();
    expect(reply.embeds).toBeUndefined();

    const text = dropPostText(reply);
    expect(text).toContain("## Barrelhouse Bill Status");
    expect(text).toContain(`**Version:** \`${version}\``);
    expect(text).toContain(`**Uptime:** ${Status.formatUptime(90)}`);
    expect(text).toContain("**Servers:** 3");
  });

  test("uses interaction.client when the command client has no guild cache", async () => {
    const status = new Status({ logger: silentLogger() });
    const replies = [];

    await status.execute({
      client: statusClient({ serverCount: 5 }),
      reply: async (payload) => replies.push(payload),
    });

    expect(
      Status.resolveStatusClient(
        { logger: silentLogger() },
        {
          client: statusClient({ serverCount: 5 }),
        }
      ).guilds.cache.size
    ).toBe(5);
    expect(isValidDropV2Payload(replies[0])).toBe(true);
    expect(isEphemeralPayload(replies[0])).toBe(true);
    expect(dropPostText(replies[0])).toContain("**Servers:** 5");
  });
});
