// End-to-end drop lifecycle fixture against real SQLite stores:
// /drop create (pre-filled wizard) -> Picture upload modal -> Publish
// -> user-1 picks 3 (allocated 3) -> user-2 picks 3 (partial fill 1 of 3)
// -> user-3 picks 2 (waitlisted) -> user-1 lowers to 1 (breadth-first redistribution)
// -> user-1 drops out with confirm -> /drop edit -> /drop list -> /drop close.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64"
);

export default async (ctx) => {
  const session = await ctx.session();
  session.client.fetchImpl = async () =>
    new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });

  await session.run("drop", {
    subcommand: "create",
    userId: "mod-1",
    strings: {
      bottle: "Blanton's Single Barrel",
      description: "Single barrel pick with caramel and spice.",
      price: "$69.99",
      store: "Local Liquor",
    },
    integers: { limit: 4, max_per_person: 3 },
  });

  const draft = session.drops.getActiveDraft("guild-control-1", "mod-1");
  await session.modal(`drop:wiz:modal:picture:${draft.id}`, {
    userId: "mod-1",
    uploadedFiles: {
      image_file: [{ url: "https://cdn.example.com/blantons.png", size: TINY_PNG.length }],
    },
  });

  await session.button(`drop:wiz:publish:${draft.id}`, { userId: "mod-1" });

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

  await session.run("drop", { subcommand: "edit", userId: "mod-1" });
  await session.modal(`drop:edit:modal:basics:${drop.id}`, {
    userId: "mod-1",
    fields: {
      bottle_name: "Blanton's Single Barrel (Store Pick)",
      description: "Updated tasting notes.",
      price: "$74.99",
    },
  });

  await session.run("drop", { subcommand: "list", userId: "mod-1" });
  await session.run("drop", { subcommand: "close", userId: "mod-1" });

  return {
    dropStatus: session.drops.getDrop(drop.id).status,
    bottleName: session.drops.getDrop(drop.id).bottleName,
    hasImage: Boolean(session.drops.getDrop(drop.id).imagePath),
    signups: session.drops.listSignups(drop.id).map((s) => ({
      userId: s.userId,
      status: s.status,
      requestedQty: s.requestedQty,
      heldQty: s.heldQty,
    })),
    eventsCount: session.drops.listDropEvents(drop.id).length,
  };
};
