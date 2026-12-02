# Mod Guide: Running a Bottle Drop

A short guide for server admins and moderators running a bourbon bottle drop with Barrelhouse Bill.

## One-Time Server Setup (Admin)

Server administrators configure two per-server settings with `/settings`:

1. **Set the mod role** (default: `Moderator`):
   ```text
   /settings set key:modRole value:Drop Mods
   ```
   You can pass a role name, a role ID, or a role mention (`<@&...>`). **Only members with this role** can run `/drop` commands or click mod pickup buttons.

2. **Set the default drop channel** (optional; default: unset):
   ```text
   /settings set key:dropChannel value:#bottle-drops
   ```
   You can pass a `#channel-name`, channel mention (`<#...>`), or channel ID. When set, `/drop create` always posts there even when you run the command from a private mod channel. Leave it unset (or run `/settings reset key:dropChannel`) to post in whichever channel you run `/drop create` in.

3. **Verify settings anytime:**
   ```text
   /settings show
   ```

## Running a Drop (Mods)

### 1. Post the drop

```text
/drop create bottle:"Blanton's Single Barrel" price:"$69.99" store:"Liquor Barn" limit:6 close_time:"2026-11-30 18:00" description:"Single barrel pick."
```

- `bottle` is required; all other options are optional.
- Omit `limit` for an unlimited drop, or set a number to cap allocated bottles and automatically waitlist everyone after.
- `close_time` accepts `YYYY-MM-DD HH:MM` in the bot's configured timezone (default `America/New_York`) or an ISO 8601 timestamp with `Z`/offset. Auto-close timers survive bot restarts.

### 2. Members sign up

Members click the **In** button on the drop post:
- Bottles are allocated first-come, first-served up to `limit`; additional sign-ups join the waitlist in order.
- Pressing **In** again does not create a duplicate — it privately repeats the member's current spot (`You're in (#2)` or `Waitlisted (#1)`).
- All sign-up confirmations and mod replies are **private (ephemeral)** in-channel. Barrelhouse Bill does not send DMs.

### 3. Manage the roster

All mod commands accept an optional `drop` argument (with autocomplete). If you omit `drop`, the bot checks the current channel first, then your server's configured `dropChannel`.

- **View the full list:** `/drop list` — privately shows the numbered Allocated list and Waitlist, plus quick **Picked up** and **No-show** buttons for the first 5 allocated members.
- **Remove someone:** `/drop remove user:@member` — removes them from the drop. While the drop is open, removing an allocated member automatically moves the next waitlisted person up.
- **Mark pickups:** click the buttons on `/drop list`, or run `/drop pickup user:@member status:<Picked up | No-show | Pending>`.
- **Export a CSV:** `/drop export` — downloads a private CSV of allocated, waitlisted, and removed entries.

### 4. Close or cancel the drop

- **Close:** `/drop close` — disables the **In** button and posts the final allocated list on the drop message. (Happens automatically if `close_time` was set.)
- **Cancel:** `/drop cancel` — cancels the drop and disables **In** without posting an allocated list.
