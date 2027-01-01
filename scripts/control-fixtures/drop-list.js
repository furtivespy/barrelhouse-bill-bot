// End-to-end /drop list Components V2 moderator roster, pickup, and pagination fixture:
// Seeds a drop with 7 allocated members (including partial fill) + 6 waitlisted members,
// runs /drop list -> clicks Next -> marks #6 picked up in place -> clicks Prev -> marks #1 no-show
// -> verifies non-mod is denied on page change.
export default async (ctx) => {
  const session = await ctx.session();
  const drop = session.drops.createDrop({
    guildId: "guild-control-1",
    channelId: "channel-control-1",
    messageId: "msg-drop-1",
    bottleName: "George T. Stagg",
    bottleLimit: 10,
    maxPerPerson: 3,
    createdBy: "mod-1",
  });

  // 7 allocated members (member-2 gets partial fill: 1 of 3) + 6 waitlisted members
  session.drops.joinSignup(drop.id, "user-1", { quantity: 2, joinedAt: "2026-10-24T12:00:01.000Z" });
  session.drops.joinSignup(drop.id, "user-2", { quantity: 3, joinedAt: "2026-10-24T12:00:02.000Z" });
  session.drops.joinSignup(drop.id, "user-3", { quantity: 1, joinedAt: "2026-10-24T12:00:03.000Z" });
  session.drops.joinSignup(drop.id, "user-4", { quantity: 1, joinedAt: "2026-10-24T12:00:04.000Z" });
  session.drops.joinSignup(drop.id, "user-5", { quantity: 1, joinedAt: "2026-10-24T12:00:05.000Z" });
  session.drops.joinSignup(drop.id, "user-6", { quantity: 1, joinedAt: "2026-10-24T12:00:06.000Z" });
  session.drops.joinSignup(drop.id, "user-7", { quantity: 1, joinedAt: "2026-10-24T12:00:07.000Z" });
  for (let i = 8; i <= 13; i += 1) {
    session.drops.joinSignup(drop.id, `user-${i}`, {
      quantity: 2,
      joinedAt: `2026-10-24T12:00:${String(i).padStart(2, "0")}.000Z`,
    });
  }

  await session.run("drop", { subcommand: "list", userId: "mod-1" });
  await session.button(`drop:list-page:${drop.id}:next:2`, { userId: "mod-1" });
  await session.button(`drop:pickup:${drop.id}:user-6:picked_up:2`, { userId: "mod-1" });
  await session.button(`drop:list-page:${drop.id}:prev:1`, { userId: "mod-1" });
  await session.button(`drop:pickup:${drop.id}:user-1:no_show`, { userId: "mod-1" });
  await session.button(`drop:list-page:${drop.id}:next:2`, {
    userId: "user-9",
    actor: { mod: false, admin: false },
  });

  return {
    user1Pickup: session.drops.getSignup(drop.id, "user-1").pickupStatus,
    user6Pickup: session.drops.getSignup(drop.id, "user-6").pickupStatus,
    allocatedCount: session.drops.listSignups(drop.id, { status: "allocated" }).length,
    waitlistCount: session.drops.listSignups(drop.id, { status: "waitlist" }).length,
  };
};
