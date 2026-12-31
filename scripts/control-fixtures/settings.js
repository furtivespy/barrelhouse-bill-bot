// Exercises /settings show, set (with dropChannel ID), get, and reset against real SQLite.
export default async (ctx) => {
  const session = await ctx.session({
    channels: [{ id: "999000111", name: "vip-drops" }],
  });
  await session.run("settings", { subcommand: "show" });
  await session.run("settings", {
    subcommand: "set",
    strings: { key: "dropChannel", value: "999000111" },
  });
  await session.run("settings", {
    subcommand: "get",
    strings: { key: "dropChannel" },
  });
  await session.run("settings", { subcommand: "show" });
  await session.run("settings", {
    subcommand: "reset",
    strings: { key: "dropChannel" },
  });
};
