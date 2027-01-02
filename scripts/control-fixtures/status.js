// Basic smoke fixture: /status slash command.
export default async (ctx) => {
  const session = await ctx.session();
  await session.run("status");
};
