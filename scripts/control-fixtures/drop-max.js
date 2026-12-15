// End-to-end live max-change & lock fixture against real SQLite stores:
// /drop create (limit 5, max_per_person 1) -> user-1 & user-2 press In (1 each)
// -> /drop max value:2 (announces raise, updates post)
// -> user-1 raises to 2 -> /drop list (shows last max change + Change max button)
// -> mod clicks Change max button -> submits modal lowering max to 1 (lists user-1 holding 2, no announcement)
// -> /drop close (locks drop, posts final allocation with quantities + bottles left over).
export default async (ctx) => {
  const session = await ctx.session();
  await session.run("drop", {
    subcommand: "create",
    userId: "mod-1",
    strings: {
      bottle: "Weller Antique 107",
      price: "$59.99",
      store: "Liquor Barn",
    },
    integers: { limit: 5, max_per_person: 1 },
  });

  const [drop] = session.drops.listDrops({ guildId: "guild-control-1" });
  const member = { mod: false, admin: false };

  await session.button(`drop:in:${drop.id}`, {
    userId: "user-1",
    actor: member,
    messageId: drop.messageId,
  });
  await session.button(`drop:in:${drop.id}`, {
    userId: "user-2",
    actor: member,
    messageId: drop.messageId,
  });

  await session.run("drop", {
    subcommand: "max",
    userId: "mod-1",
    integers: { value: 2 },
  });

  await session.selectMenu(`drop:pick:${drop.id}`, {
    userId: "user-1",
    actor: member,
    values: ["2"],
  });

  await session.run("drop", { subcommand: "list", userId: "mod-1" });
  await session.button(`drop:max:${drop.id}`, { userId: "mod-1" });
  await session.modal(`drop:max-modal:${drop.id}`, {
    userId: "mod-1",
    fields: { max_per_person: "1" },
  });

  await session.run("drop", { subcommand: "close", userId: "mod-1" });

  return {
    dropStatus: session.drops.getDrop(drop.id).status,
    maxPerPerson: session.drops.getDrop(drop.id).maxPerPerson,
    signups: session.drops.listSignups(drop.id).map((s) => ({
      userId: s.userId,
      status: s.status,
      requestedQty: s.requestedQty,
      heldQty: s.heldQty,
    })),
    eventKinds: session.drops.listDropEvents(drop.id).map((e) => e.kind),
  };
};
