# Feature Map notes

Hand-written companion to the generated `INDEX.md`. One section per slash command.

- **Seed**: what state the command needs before it can do anything useful.
- **Reach**: how to run it with `bun run control execute <fixture>` against real temp SQLite stores (`settings.sqlite` and `drops.sqlite`). Anything `execute` cannot prove (real Discord rendering, Discord client-side permission hiding, real-time auto-close across container restarts) belongs in a PR's "For you to test".

`bun run control map --check` (and `tests/featureMap.test.js` during `bun test`) fail when a command has no section here, a section has no Seed or Reach line, or a `/command subcommand` reference names a subcommand that does not exist.

## /drop

Create and manage bourbon bottle drops via the setup wizard, live editing, sign-ups, waitlists, pickups, CSV export, and manual/timed closes.

- Seed: `/drop create` needs no prior rows (opens the private setup wizard with optional pre-fill options, saves per-mod drafts in `drop_drafts` for 24h, stores uploaded/fetched images in `{dataDir}/drop-images/`, and posts to the server's configured `dropChannel` or current channel on **Publish**); `/drop edit`, `/drop max`, `/drop close`, `/drop cancel`, `/drop list`, `/drop remove`, `/drop pickup`, and `/drop export` operate on an existing drop in the channel (falling back to `dropChannel`, or named via the optional `drop` autocomplete option). All `/drop` subcommands, wizard/edit components (`drop:wiz:*`, `drop:edit:*`), pickup buttons, and the **Change max** button/modal (`drop:max:<id>` / `drop:max-modal:<id>`) require the server's configured `modRole` (`actor: { mod: true }`), while the **In** (`drop:in:<id>`), **Change quantity** (`drop:qty:<id>`), **Drop out** (`drop:out:<id>` / `drop:out-confirm:<id>` / `drop:out-cancel:<id>`), and quantity picker (`drop:pick:<id>`) components stay open to all members.
- Reach: `bun run control execute scripts/control-fixtures/drop-lifecycle.js --contains "Drop locked"` exercises `/drop create` pre-fill -> Picture upload modal -> Publish -> quantity picks (`drop:pick:<id>`), partial fills, breadth-first redistribution on lower and confirmed drop-out, `/drop edit`, `/drop list`, and `/drop close` (lock). `bun run control execute scripts/control-fixtures/drop-max.js --contains "Drop locked"` exercises `/drop max` raises and public announcements, `/drop list` last-max-change display, the **Change max** button and modal (`drop:max:<id>` / `drop:max-modal:<id>`) lowering max without cutting held bottles, and locking. Real Discord modal File Upload rendering, real-time `DropCloser` timers across restarts, and live channel posting must be verified in Discord.

## /ping

Replies ephemerally with a Pong Components V2 container and an **Again** button that proves component routing (`ping:again`).

- Seed: none.
- Reach: `bun run control execute scripts/control-fixtures/ping.js --contains "Pong again!"`.

## /settings

Administrator command to view, override, or reset per-guild settings (`modRole`, `adminRole`, `systemNotice`, `dropChannel`) stored in `settings.sqlite`.

- Seed: none (`BunEnmap` seeds `default` automatically). Requires `Administrator` role (`actor: { admin: true }`) unless `QA_UNLOCK_ADMIN_COMMANDS=1`.
- Reach: `session.run("settings", { subcommand: "show" })`, then `subcommand: "set"` with `strings: { key: "modRole", value: "Staff" }` or `strings: { key: "dropChannel", value: "#drops" }`, then `subcommand: "get"` or `subcommand: "reset"`. Client-side Administrator hiding in Discord cannot be proved locally.

## /status

Replies ephemerally with bot package version, process uptime, and server count.

- Seed: none (reads `package.json` version, `process.uptime()`, and `client.guilds.cache.size`).
- Reach: `session.run("status")` and assert `--contains "Version:"`.
