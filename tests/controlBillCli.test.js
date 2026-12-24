import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

function copyDoctorHarness(dest) {
  fs.mkdirSync(path.join(dest, "scripts", "control"), { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, "scripts/control-bill.js"),
    path.join(dest, "scripts/control-bill.js")
  );
  fs.copyFileSync(
    path.join(ROOT, "scripts/control/doctor.js"),
    path.join(dest, "scripts/control/doctor.js")
  );
  fs.writeFileSync(
    path.join(dest, "package.json"),
    JSON.stringify({
      name: "control-doctor-harness",
      packageManager: "bun@1.4.5",
      dependencies: { "discord.js": "^14.0.0" },
    })
  );
}

describe("control-bill doctor without node_modules", () => {
  test("reports missing dependencies instead of crashing on discord.js", () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "control-doctor-"));
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), "bun-cache-"));
    copyDoctorHarness(dest);
    const result = spawnSync(
      "bun",
      ["--no-install", "--no-env-file", "scripts/control-bill.js", "doctor", "--json"],
      {
        cwd: dest,
        encoding: "utf8",
        env: { ...process.env, BUN_INSTALL_CACHE_DIR: cache },
      }
    );
    expect(result.stderr).not.toMatch(/Cannot find package ['"]discord\.js['"]/);
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.command).toBe("doctor");
    expect(report.ok).toBe(false);
    const deps = report.checks.find((c) => c.name === "dependencies");
    expect(deps?.status).toBe("error");
    expect(deps?.detail).toContain("discord.js is not installed");
  });
});
