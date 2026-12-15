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
/drop create bottle:"Blanton's Single Barrel" price:"$69.99" store:"Liquor Barn" limit:12 max_per_person:2 close_time:"2026-11-30 18:00" description:"Single barrel pick."
```

- `bottle` is required; all other options are optional.
- Omit `limit` for an unlimited drop, or set a number to cap total allocated bottles and waitlist unfilled requests.
- `max_per_person` sets how many bottles each member can request (1–25, default 1).
- `close_time` accepts `YYYY-MM-DD HH:MM` in the bot's configured timezone (default `America/New_York`) or an ISO 8601 timestamp with `Z`/offset. Auto-close timers survive bot restarts.

### 2. Members sign up

Members use the buttons on the drop post while it is open:
- **In**: if `max_per_person` is 1, signs them up for 1 immediately; if `max_per_person` is greater than 1, opens a private quantity picker (1..max). Pressing **In** while already signed up opens the **Change quantity** picker with their current status.
- **Change quantity**: lets signed-up members raise (up to `max_per_person`) or lower (down to 1, or pick 0 to confirm dropping out) without losing their place in line.
- **Drop out**: asks for private confirmation (**Confirm** / **Keep me in**), then releases all of their bottles.
- Partial fills are allowed (e.g. asking for 3 when 1 bottle is left gives 1 and waitlists 2). When bottles free up from a lower, drop-out, or mod removal, they are redistributed **breadth-first** in sign-up order (everyone gets their first bottle before anyone gets a second).
- All sign-up confirmations and mod replies are **private (ephemeral)** in-channel. Barrelhouse Bill does not send DMs.

### 3. Raise or lower the max per person while the drop is live

A common routine is starting a drop at `max_per_person:1` so everyone gets a fair first shot, then raising the limit after ~30 minutes if bottles are still available:

```text
/drop max value:2
```

- **Raise the max:** updates the drop post with the new max and posts a public reply under the drop post letting members know they can press **Change quantity** to ask for more until the drop is locked. Nobody's held bottles change automatically, and nobody is reordered.
  - Default is **no ping**. Pass `ping:@Role` to ping a role with the announcement, or `announce:no` to update the post silently without a public reply.
- **Lower the max:** applies to new requests and raises only. **Nobody loses bottles they already hold.** The mod's private reply lists anyone currently holding more than the new max, and no public announcement is posted.
- **Quick modal from `/drop list`:** on an open drop, click the **Change max** button at the bottom of the private `/drop list` view to enter a new max (1–25) without typing `/drop max`.

### 4. Manage the roster

All mod commands accept an optional `drop` argument (with autocomplete). If you omit `drop`, the bot checks the current channel first, then your server's configured `dropChannel`.

- **View the full list:** `/drop list` — privately shows the last max change (if any), the numbered Allocated list and Waitlist with per-member quantities (e.g. `×2` or `×1 of 3` when partially filled), quick **Picked up** and **No-show** buttons for the first allocated members, and a **Change max** button while the drop is open.
- **Remove someone:** `/drop remove user:@member` — removes them from the drop. While the drop is open, removing an allocated member releases all of their bottles and redistributes them breadth-first.
- **Mark pickups:** click the buttons on `/drop list`, or run `/drop pickup user:@member status:<Picked up | No-show | Pending>`.
- **Export a CSV:** `/drop export` — downloads a private CSV of allocated, waitlisted, and removed entries including `requested_qty` and `held_qty`.

### 5. Lock or cancel the drop

- **Lock (`/drop close`):** freezes all quantities, disables the **In**, **Change quantity**, **Drop out**, and **Change max** actions, marks the drop post **Locked**, and posts the final allocated list with quantities (plus any bottles left over). Auto-close at `close_time` locks the same way. A locked drop cannot be reopened.
- **Cancel (`/drop cancel`):** cancels the drop and disables the buttons without posting an allocated list.
