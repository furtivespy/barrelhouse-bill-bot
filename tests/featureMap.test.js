import { describe, expect, test } from "bun:test";
import path from "node:path";
import { check, loadCommands } from "../scripts/control/featureMap.js";
import { runDoctor } from "../scripts/control/doctor.js";
import { allText, runFixtureFile } from "../scripts/control/execute.js";

const ROOT = path.resolve(import.meta.dir, "..");

describe("Feature Map", () => {
  test("INDEX.md and notes.md are in sync with src/commands/slash", async () => {
    const problems = await check();
    expect(problems).toEqual([]);
  });

  test("discovers all slash commands", async () => {
    const commands = await loadCommands({ refresh: true });
    expect(commands.map((c) => c.name)).toEqual(["drop", "ping", "settings", "status"]);
  });
});

describe("control-bill", () => {
  test("doctor succeeds with no error-level findings", () => {
    const report = runDoctor(ROOT);
    expect(report.ok).toBe(true);
  });

  test("executes ping and drop-lifecycle fixtures without logged errors", async () => {
    const ping = await runFixtureFile(path.join(ROOT, "scripts/control-fixtures/ping.js"));
    expect(allText(ping.results)).toContain("Pong again!");
    expect(ping.results.flatMap((r) => r.logged)).toEqual([]);

    const drop = await runFixtureFile(
      path.join(ROOT, "scripts/control-fixtures/drop-lifecycle.js")
    );
    expect(allText(drop.results)).toContain("Drop locked");
    expect(drop.returned).toEqual({
      dropStatus: "closed",
      bottleName: "Blanton's Single Barrel (Store Pick)",
      hasImage: true,
      signups: [
        { userId: "user-1", status: "removed", requestedQty: 1, heldQty: 0 },
        { userId: "user-2", status: "allocated", requestedQty: 3, heldQty: 2 },
        { userId: "user-3", status: "allocated", requestedQty: 2, heldQty: 2 },
      ],
      eventsCount: 9,
    });
    expect(drop.results.flatMap((r) => r.logged)).toEqual([]);

    const dropMax = await runFixtureFile(
      path.join(ROOT, "scripts/control-fixtures/drop-max.js")
    );
    expect(allText(dropMax.results)).toContain("Drop locked");
    expect(dropMax.returned).toEqual({
      dropStatus: "closed",
      maxPerPerson: 1,
      signups: [
        { userId: "user-1", status: "allocated", requestedQty: 2, heldQty: 2 },
        { userId: "user-2", status: "allocated", requestedQty: 1, heldQty: 1 },
      ],
      eventKinds: ["signup", "signup", "max_change", "quantity_change", "max_change", "lock"],
    });
    expect(dropMax.results.flatMap((r) => r.logged)).toEqual([]);
  });
});
