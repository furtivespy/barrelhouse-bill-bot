// End-to-end drop lifecycle fixture against real SQLite stores:
// /drop create (limit 4, max_per_person 3) -> user-1 picks 3 (allocated 3)
// -> user-2 picks 3 (partial fill 1 of 3) -> user-3 picks 2 (waitlisted)
// -> user-1 lowers to 1 (breadth-first redistribution: user-3 gets 1, user-2 gets 2)
// -> user-1 drops out with confirm (user-3 gets 2, user-2 stays at 2 of 3)
// -> /drop list -> /drop close.
export default async (ctx) => {
  const session = await ctx.session();
  await session.run("drop", {
    subcommand: "create",
    userId: "mod-1",
    strings: {
      bottle: "Blanton's Single Barrel",
      price: "$69.99",
      store: "Local Liquor",
    },
    integers: { limit: 4, max_per_person: 3 },
  });

  const [drop] = session.drops.listDrops({ guildId: "guild-control-1" });
  const member = { mod: false, admin: false };

  await session.button(`drop:in:${drop.id}`, {
    userId: "user-1",
    actor: member,
    messageId: drop.messageId,
  });
  await session.selectMenu(`drop:pick:${drop.id}`, {
    userId: "user-1",
    actor: member,
    values: ["3"],
  });
  await session.selectMenu(`drop:pick:${drop.id}`, {
    userId: "user-2",
    actor: member,
    values: ["3"],
  });
  await session.selectMenu(`drop:pick:${drop.id}`, {
    userId: "user-3",
    actor: member,
    values: ["2"],
  });

  // user-1 lowers from 3 to 1 -> breadth-first fills user-3 (0->1) then user-2 (1->2)
  await session.button(`drop:qty:${drop.id}`, {
    userId: "user-1",
    actor: member,
    messageId: drop.messageId,
  });
  await session.selectMenu(`drop:pick:${drop.id}`, {
    userId: "user-1",
    actor: member,
    values: ["1"],
  });

  // user-1 drops out -> confirm frees remaining bottle to user-3 (1->2, breadth-first)
  await session.button(`drop:out:${drop.id}`, {
    userId: "user-1",
    actor: member,
    messageId: drop.messageId,
  });
  await session.button(`drop:out-confirm:${drop.id}`, {
    userId: "user-1",
    actor: member,
  });

  await session.run("drop", { subcommand: "list", userId: "mod-1" });
  await session.run("drop", { subcommand: "close", userId: "mod-1" });

  return {
    dropStatus: session.drops.getDrop(drop.id).status,
    signups: session.drops.listSignups(drop.id).map((s) => ({
      userId: s.userId,
      status: s.status,
      requestedQty: s.requestedQty,
      heldQty: s.heldQty,
    })),
    eventsCount: session.drops.listDropEvents(drop.id).length,
  };
};
