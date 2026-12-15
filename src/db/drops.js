import path from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { ensureDataDir } from "./dataDir.js";

const SCHEMA_VERSION = 3;
const DROP_STATUSES = Object.freeze(["open", "closed", "canceled"]);
const SIGNUP_STATUSES = Object.freeze(["allocated", "waitlist", "removed"]);
const PICKUP_STATUSES = Object.freeze(["pending", "picked_up", "no_show"]);
const EVENT_ACTOR_KINDS = Object.freeze(["member", "mod", "system"]);
const DRAFT_STEPS = Object.freeze([
  "basics",
  "picture",
  "pickup",
  "counts",
  "preview",
  "publishing",
]);
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PER_PERSON_LIMIT = 25;
const BUSY_TIMEOUT_MS = 10_000;

const DROPS_COLUMNS = `
    id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT,
    bottle_name TEXT NOT NULL,
    description TEXT,
    price TEXT,
    location TEXT,
    bottle_limit INTEGER,
    max_per_person INTEGER,
    close_time TEXT,
    image_path TEXT,
    image_name TEXT,
    status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'canceled')),
    created_by TEXT NOT NULL
`;

const SIGNUPS_COLUMNS = `
    drop_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    joined_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('allocated', 'waitlist', 'removed')),
    requested_qty INTEGER NOT NULL DEFAULT 1,
    held_qty INTEGER NOT NULL DEFAULT 0,
    pickup_status TEXT NOT NULL CHECK (pickup_status IN ('pending', 'picked_up', 'no_show')),
    removed_by TEXT,
    removed_at TEXT,
    PRIMARY KEY (drop_id, user_id),
    FOREIGN KEY (drop_id) REFERENCES drops(id)
`;

const DROP_EVENTS_COLUMNS = `
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    drop_id TEXT NOT NULL,
    at TEXT NOT NULL,
    actor_id TEXT,
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('member', 'mod', 'system')),
    kind TEXT NOT NULL,
    target_user_id TEXT,
    before_json TEXT,
    after_json TEXT,
    FOREIGN KEY (drop_id) REFERENCES drops(id)
`;

const DROP_DRAFTS_COLUMNS = `
    id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    mod_id TEXT NOT NULL,
    step TEXT NOT NULL,
    fields_json TEXT NOT NULL DEFAULT '{}',
    image_path TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (guild_id, mod_id)
`;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS drops (${DROPS_COLUMNS});
  CREATE TABLE IF NOT EXISTS signups (${SIGNUPS_COLUMNS});
  CREATE TABLE IF NOT EXISTS drop_events (${DROP_EVENTS_COLUMNS});
  CREATE TABLE IF NOT EXISTS drop_drafts (${DROP_DRAFTS_COLUMNS});
  CREATE INDEX IF NOT EXISTS signups_drop_joined_at ON signups (drop_id, joined_at);
  CREATE INDEX IF NOT EXISTS drops_guild_status ON drops (guild_id, status);
  CREATE INDEX IF NOT EXISTS drop_events_drop_id ON drop_events (drop_id, id);
  CREATE INDEX IF NOT EXISTS drop_drafts_guild_mod ON drop_drafts (guild_id, mod_id);
`;

const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?)?$/;

class DropError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = this.constructor.name;
  }
}

class DropNotFoundError extends DropError {}
class SignupNotFoundError extends DropError {}
class DuplicateSignupError extends DropError {}
class DropValidationError extends DropError {}
class DropNotOpenError extends DropValidationError {
  constructor(status, options) {
    super(`cannot sign up for a ${status} drop`, options);
    this.dropStatus = status;
  }
}
class DropAlreadySettledError extends DropValidationError {
  constructor(status, options) {
    super(`drop is already ${status}`, options);
    this.dropStatus = status;
  }
}
class QuantityExceedsMaxError extends DropValidationError {
  constructor(maxPerPerson, options) {
    super(
      `You can request at most ${maxPerPerson} bottle${maxPerPerson === 1 ? "" : "s"} for this drop.`,
      options
    );
    this.maxPerPerson = maxPerPerson;
  }
}
class LegacyDropError extends DropValidationError {
  constructor(
    message = "Cannot change max per person on a legacy drop. Legacy drops are one per person.",
    options
  ) {
    super(message, options);
  }
}
class DropLimitBelowHeldError extends DropValidationError {
  constructor(requestedLimit, heldBottles, options) {
    super(
      `Cannot lower total bottles to ${requestedLimit}: ${heldBottles} ${heldBottles === 1 ? "bottle is" : "bottles are"} currently held.`,
      options
    );
    this.requestedLimit = requestedLimit;
    this.heldBottles = heldBottles;
  }
}
class DraftPublishingError extends DropValidationError {
  constructor(options) {
    super("This drop is currently being published.", options);
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredText(value, field) {
  if (value == null) {
    throw new DropValidationError(`${field} is required`);
  }
  if (typeof value !== "string") {
    throw new DropValidationError(`${field} must be a string`);
  }
  const text = value.trim();
  if (!text) {
    throw new DropValidationError(`${field} is required`);
  }
  return text;
}

function optionalText(value, field) {
  if (value == null) return null;
  if (typeof value !== "string") {
    throw new DropValidationError(`${field} must be a string`);
  }
  const text = value.trim();
  return text === "" ? null : text;
}

function optionalBottleLimit(value, field = "bottleLimit") {
  const message = `${field} must be a positive integer or omitted`;
  if (value == null || value === "") return null;
  if (typeof value === "boolean") {
    throw new DropValidationError(message);
  }

  let limit;
  if (typeof value === "number") {
    limit = value;
  } else if (typeof value === "string") {
    const text = value.trim();
    if (!/^[1-9]\d*$/.test(text)) {
      throw new DropValidationError(message);
    }
    limit = Number(text);
  } else {
    throw new DropValidationError(message);
  }

  if (!Number.isInteger(limit) || limit < 1) {
    throw new DropValidationError(message);
  }
  return limit;
}

function parseMaxPerPersonValue(value, message) {
  if (typeof value === "boolean") {
    throw new DropValidationError(message);
  }

  let limit;
  if (typeof value === "number") {
    limit = value;
  } else if (typeof value === "string") {
    const text = value.trim();
    if (!/^[1-9]\d*$/.test(text)) {
      throw new DropValidationError(message);
    }
    limit = Number(text);
  } else {
    throw new DropValidationError(message);
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PER_PERSON_LIMIT) {
    throw new DropValidationError(message);
  }
  return limit;
}

function optionalMaxPerPerson(value, field = "maxPerPerson") {
  const message = `${field} must be an integer between 1 and ${MAX_PER_PERSON_LIMIT} or omitted`;
  if (value == null || value === "") return null;
  return parseMaxPerPersonValue(value, message);
}

function requiredMaxPerPerson(value, field = "maxPerPerson") {
  const message = `${field} must be an integer between 1 and ${MAX_PER_PERSON_LIMIT}`;
  if (value == null || value === "") {
    throw new DropValidationError(message);
  }
  return parseMaxPerPersonValue(value, message);
}

function requiredQuantity(value, field = "quantity") {
  const message = `${field} must be a positive integer`;
  if (typeof value === "boolean" || value == null || value === "") {
    throw new DropValidationError(message);
  }
  let qty;
  if (typeof value === "number") {
    qty = value;
  } else if (typeof value === "string") {
    const text = value.trim();
    if (!/^[1-9]\d*$/.test(text)) {
      throw new DropValidationError(message);
    }
    qty = Number(text);
  } else {
    throw new DropValidationError(message);
  }
  if (!Number.isInteger(qty) || qty < 1) {
    throw new DropValidationError(message);
  }
  return qty;
}

function nonNegativeInteger(value, field) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new DropValidationError(`${field} must be a non-negative integer`);
  }
  return value;
}

function optionalTimestamp(value, field) {
  if (value == null || value === "") return null;
  if (typeof value === "boolean" || typeof value === "number") {
    throw new DropValidationError(`${field} must be a valid date`);
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new DropValidationError(`${field} must be a valid date`);
    }
    return value.toISOString();
  }
  if (typeof value !== "string") {
    throw new DropValidationError(`${field} must be a valid date`);
  }
  const text = value.trim();
  if (!ISO_TIMESTAMP.test(text)) {
    throw new DropValidationError(`${field} must be a valid date`);
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    throw new DropValidationError(`${field} must be a valid date`);
  }
  return parsed.toISOString();
}

function oneOf(value, allowed, field) {
  if (!allowed.includes(value)) {
    throw new DropValidationError(`${field} must be one of: ${allowed.join(", ")}`);
  }
  return value;
}

function sqliteConstraintKind(error) {
  const code = String(error?.code || "");
  const message = String(error?.message || "");
  if (
    code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
    code === "SQLITE_CONSTRAINT_UNIQUE" ||
    /UNIQUE constraint failed/i.test(message)
  ) {
    return "unique";
  }
  if (code === "SQLITE_CONSTRAINT_FOREIGNKEY" || /FOREIGN KEY constraint failed/i.test(message)) {
    return "foreign";
  }
  if (code === "SQLITE_CONSTRAINT_CHECK" || /CHECK constraint failed/i.test(message)) {
    return "check";
  }
  if (code.includes("CONSTRAINT")) {
    return "constraint";
  }
  return null;
}

function userVersion(db) {
  return db.query("PRAGMA user_version").get().user_version;
}

function setUserVersion(db, version) {
  const n = Number(version);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`invalid schema version: ${version}`);
  }
  db.exec(`PRAGMA user_version = ${n}`);
}

function tableSql(db, name) {
  return db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)?.sql ?? "";
}

function tableColumns(db, table) {
  return db.query(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function ensureColumn(db, table, column, definition) {
  if (!tableColumns(db, table).includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function rebuildSignupsTable(db) {
  db.exec(`
    CREATE TABLE signups_migrate (${SIGNUPS_COLUMNS});
    INSERT INTO signups_migrate (
      drop_id, user_id, joined_at, status, pickup_status, removed_by, removed_at
    )
    SELECT
      drop_id,
      user_id,
      joined_at,
      status,
      CASE pickup_status
        WHEN 'pickedUp' THEN 'picked_up'
        WHEN 'noShow' THEN 'no_show'
        ELSE pickup_status
      END,
      removed_by,
      removed_at
    FROM signups;
    DROP TABLE signups;
    ALTER TABLE signups_migrate RENAME TO signups;
    CREATE INDEX IF NOT EXISTS signups_drop_joined_at ON signups (drop_id, joined_at);
  `);
}

function migrateSchema(db) {
  db.exec(SCHEMA);

  const version = userVersion(db);
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `drops.sqlite user_version ${version} is newer than supported schema version ${SCHEMA_VERSION}`
    );
  }

  if (version < 1) {
    db.transaction(() => {
      ensureColumn(db, "drops", "description", "TEXT");
      const signupSql = tableSql(db, "signups");
      if (/pickedUp|noShow/.test(signupSql)) {
        rebuildSignupsTable(db);
      }
      setUserVersion(db, 1);
    })();
  }

  if (userVersion(db) < 2) {
    db.transaction(() => {
      ensureColumn(db, "drops", "max_per_person", "INTEGER");
      ensureColumn(db, "signups", "requested_qty", "INTEGER NOT NULL DEFAULT 1");
      ensureColumn(db, "signups", "held_qty", "INTEGER NOT NULL DEFAULT 0");
      db.exec(`
        UPDATE signups
        SET requested_qty = 1
        WHERE requested_qty IS NULL OR requested_qty < 1;
        UPDATE signups
        SET held_qty = CASE WHEN status = 'allocated' THEN 1 ELSE 0 END
        WHERE (status = 'allocated' AND held_qty = 0)
           OR (status != 'allocated' AND held_qty != 0);
        CREATE TABLE IF NOT EXISTS drop_events (${DROP_EVENTS_COLUMNS});
        CREATE INDEX IF NOT EXISTS drop_events_drop_id ON drop_events (drop_id, id);
      `);
      setUserVersion(db, 2);
    })();
  }

  if (userVersion(db) < 3) {
    db.transaction(() => {
      ensureColumn(db, "drops", "image_path", "TEXT");
      ensureColumn(db, "drops", "image_name", "TEXT");
      db.exec(`
        CREATE TABLE IF NOT EXISTS drop_drafts (${DROP_DRAFTS_COLUMNS});
        CREATE INDEX IF NOT EXISTS drop_drafts_guild_mod ON drop_drafts (guild_id, mod_id);
      `);
      setUserVersion(db, 3);
    })();
  }
}

function normalizeSignupRemoval(signup) {
  if (signup.status === "removed") {
    if (!signup.removedBy) {
      throw new DropValidationError("removedBy is required when status is removed");
    }
    signup.removedAt = signup.removedAt || new Date().toISOString();
    return signup;
  }
  signup.removedBy = null;
  signup.removedAt = null;
  return signup;
}

function mapDrop(row) {
  if (!row) return undefined;
  return {
    id: row.id,
    guildId: row.guild_id,
    channelId: row.channel_id,
    messageId: row.message_id ?? null,
    bottleName: row.bottle_name,
    description: row.description ?? null,
    price: row.price ?? null,
    location: row.location ?? null,
    bottleLimit: row.bottle_limit ?? null,
    maxPerPerson: row.max_per_person ?? null,
    closeTime: row.close_time ?? null,
    imagePath: row.image_path ?? null,
    imageName: row.image_name ?? null,
    status: row.status,
    createdBy: row.created_by,
  };
}

function mapDraft(row) {
  if (!row) return undefined;
  let fields = {};
  if (row.fields_json) {
    try {
      const parsed = JSON.parse(row.fields_json);
      if (isPlainObject(parsed)) {
        fields = parsed;
      }
    } catch {
      fields = {};
    }
  }
  return {
    id: row.id,
    guildId: row.guild_id,
    modId: row.mod_id,
    step: row.step,
    fields,
    imagePath: row.image_path ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isDraftExpired(draft, now = Date.now()) {
  if (!draft?.updatedAt) return true;
  const updatedMs = Date.parse(draft.updatedAt);
  if (!Number.isFinite(updatedMs)) return true;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  return nowMs - updatedMs >= DRAFT_TTL_MS;
}

function mapSignup(row) {
  if (!row) return undefined;
  return {
    dropId: row.drop_id,
    userId: row.user_id,
    joinedAt: row.joined_at,
    status: row.status,
    requestedQty: row.requested_qty ?? 1,
    heldQty: row.held_qty ?? (row.status === "allocated" ? 1 : 0),
    pickupStatus: row.pickup_status,
    removedBy: row.removed_by ?? null,
    removedAt: row.removed_at ?? null,
  };
}

function mapDropEvent(row) {
  if (!row) return undefined;
  return {
    id: row.id,
    dropId: row.drop_id,
    at: row.at,
    actorId: row.actor_id ?? null,
    actorKind: row.actor_kind,
    kind: row.kind,
    targetUserId: row.target_user_id ?? null,
    before: row.before_json ? JSON.parse(row.before_json) : null,
    after: row.after_json ? JSON.parse(row.after_json) : null,
  };
}

function signupEventSnapshot(signup) {
  if (!signup) return null;
  return {
    status: signup.status,
    requestedQty: signup.requestedQty,
    heldQty: signup.heldQty,
  };
}

function effectiveMaxPerPerson(drop) {
  return drop?.maxPerPerson ?? 1;
}

function runImmediate(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // BEGIN may have failed, or SQLite already rolled back.
    }
    throw error;
  }
}

function signupPosition(signups, userId) {
  const signup = signups.find((row) => row.userId === userId);
  if (!signup || signup.status === "removed") {
    return null;
  }
  const peers = signups.filter((row) => row.status === signup.status);
  const index = peers.findIndex((row) => row.userId === userId);
  return index === -1 ? null : index + 1;
}

function countSignups(signups = []) {
  let allocated = 0;
  let waitlisted = 0;
  let allocatedBottles = 0;
  let requestedBottles = 0;
  let waitingBottles = 0;
  for (const signup of signups) {
    if (!signup || signup.status === "removed") continue;
    const requested = signup.requestedQty ?? 1;
    const held = signup.heldQty ?? (signup.status === "allocated" ? 1 : 0);
    if (signup.status === "allocated") allocated += 1;
    if (signup.status === "waitlist") waitlisted += 1;
    allocatedBottles += held;
    requestedBottles += requested;
    if (requested > held) {
      waitingBottles += requested - held;
    }
  }
  return {
    allocated,
    waitlisted,
    allocatedBottles,
    requestedBottles,
    waitingBottles,
  };
}

function signupCountsFromRows(signups, bottleLimit, maxPerPerson = null) {
  const counts = countSignups(signups);
  const result = {
    allocated: counts.allocated,
    waitlisted: counts.waitlisted,
    bottleLimit: bottleLimit ?? null,
  };
  if (maxPerPerson != null) {
    result.maxPerPerson = maxPerPerson;
    result.allocatedBottles = counts.allocatedBottles;
    result.requestedBottles = counts.requestedBottles;
    result.waitingBottles = counts.waitingBottles;
  }
  return result;
}

class DropStore {
  constructor(options = {}) {
    this.name = options.name || "drops";
    this.dataDir = null;

    if (options.database) {
      this.db = options.database;
      this.dataDir = options.dataDir ? path.resolve(options.dataDir) : null;
    } else if (options.filename === ":memory:") {
      this.db = new Database(":memory:");
      this.dataDir = options.dataDir ? path.resolve(options.dataDir) : null;
    } else {
      const dataDir = options.dataDir ? path.resolve(options.dataDir) : ensureDataDir();
      this.dataDir = dataDir;
      const filename = options.filename || `${this.name}.sqlite`;
      this.db = new Database(path.join(dataDir, filename), { create: true });
    }

    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    migrateSchema(this.db);
  }

  createDrop(input = {}) {
    if (!isPlainObject(input)) {
      throw new DropValidationError("drop fields must be an object");
    }

    const drop = {
      id: optionalText(input.id, "id") || randomUUID(),
      guildId: requiredText(input.guildId, "guildId"),
      channelId: requiredText(input.channelId, "channelId"),
      messageId: optionalText(input.messageId, "messageId"),
      bottleName: requiredText(input.bottleName, "bottleName"),
      description: optionalText(input.description, "description"),
      price: optionalText(input.price, "price"),
      location: optionalText(input.location, "location"),
      bottleLimit: optionalBottleLimit(input.bottleLimit),
      maxPerPerson: optionalMaxPerPerson(input.maxPerPerson),
      closeTime: optionalTimestamp(input.closeTime, "closeTime"),
      imagePath: optionalText(input.imagePath, "imagePath"),
      imageName: optionalText(input.imageName, "imageName"),
      status: oneOf(input.status ?? "open", DROP_STATUSES, "status"),
      createdBy: requiredText(input.createdBy, "createdBy"),
    };

    try {
      this.db
        .query(
          `INSERT INTO drops (
            id, guild_id, channel_id, message_id, bottle_name, description, price, location,
            bottle_limit, max_per_person, close_time, image_path, image_name, status, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          drop.id,
          drop.guildId,
          drop.channelId,
          drop.messageId,
          drop.bottleName,
          drop.description,
          drop.price,
          drop.location,
          drop.bottleLimit,
          drop.maxPerPerson,
          drop.closeTime,
          drop.imagePath,
          drop.imageName,
          drop.status,
          drop.createdBy
        );
    } catch (error) {
      if (sqliteConstraintKind(error) === "unique") {
        throw new DropValidationError(`drop id already exists: ${drop.id}`, { cause: error });
      }
      throw error;
    }

    return this.getDrop(drop.id);
  }

  getDrop(id) {
    const dropId = requiredText(id, "id");
    return mapDrop(this.db.query("SELECT * FROM drops WHERE id = ?").get(dropId));
  }

  updateDrop(id, patch = {}) {
    const existing = this.getDrop(id);
    if (!existing) {
      throw new DropNotFoundError(`drop not found: ${id}`);
    }
    if (!isPlainObject(patch)) {
      throw new DropValidationError("drop update must be an object");
    }

    const next = {
      ...existing,
      guildId: patch.guildId !== undefined ? requiredText(patch.guildId, "guildId") : existing.guildId,
      channelId:
        patch.channelId !== undefined ? requiredText(patch.channelId, "channelId") : existing.channelId,
      messageId:
        patch.messageId !== undefined ? optionalText(patch.messageId, "messageId") : existing.messageId,
      bottleName:
        patch.bottleName !== undefined ? requiredText(patch.bottleName, "bottleName") : existing.bottleName,
      description:
        patch.description !== undefined
          ? optionalText(patch.description, "description")
          : existing.description,
      price: patch.price !== undefined ? optionalText(patch.price, "price") : existing.price,
      location: patch.location !== undefined ? optionalText(patch.location, "location") : existing.location,
      bottleLimit:
        patch.bottleLimit !== undefined ? optionalBottleLimit(patch.bottleLimit) : existing.bottleLimit,
      maxPerPerson:
        patch.maxPerPerson !== undefined
          ? optionalMaxPerPerson(patch.maxPerPerson)
          : existing.maxPerPerson,
      closeTime:
        patch.closeTime !== undefined ? optionalTimestamp(patch.closeTime, "closeTime") : existing.closeTime,
      imagePath:
        patch.imagePath !== undefined ? optionalText(patch.imagePath, "imagePath") : existing.imagePath,
      imageName:
        patch.imageName !== undefined ? optionalText(patch.imageName, "imageName") : existing.imageName,
      status: patch.status !== undefined ? oneOf(patch.status, DROP_STATUSES, "status") : existing.status,
      createdBy:
        patch.createdBy !== undefined ? requiredText(patch.createdBy, "createdBy") : existing.createdBy,
    };

    this.db
      .query(
        `UPDATE drops SET
          guild_id = ?, channel_id = ?, message_id = ?, bottle_name = ?, description = ?, price = ?,
          location = ?, bottle_limit = ?, max_per_person = ?, close_time = ?, image_path = ?, image_name = ?,
          status = ?, created_by = ?
        WHERE id = ?`
      )
      .run(
        next.guildId,
        next.channelId,
        next.messageId,
        next.bottleName,
        next.description,
        next.price,
        next.location,
        next.bottleLimit,
        next.maxPerPerson,
        next.closeTime,
        next.imagePath,
        next.imageName,
        next.status,
        next.createdBy,
        existing.id
      );

    return this.getDrop(existing.id);
  }

  editDrop(id, patch = {}, options = {}) {
    const dropId = requiredText(id, "id");
    if (!isPlainObject(patch)) {
      throw new DropValidationError("drop edit must be an object");
    }
    if (!isPlainObject(options)) {
      throw new DropValidationError("drop edit options must be an object");
    }
    const actorId = options.actorId != null ? requiredText(options.actorId, "actorId") : null;
    const atOption =
      options.at !== undefined ? optionalTimestamp(options.at, "at") : null;

    return runImmediate(this.db, () => {
      const existing = this.getDrop(dropId);
      if (!existing) {
        throw new DropNotFoundError(`drop not found: ${dropId}`);
      }
      if (existing.status !== "open") {
        throw new DropNotOpenError(existing.status);
      }

      const nextBottleLimit =
        patch.bottleLimit !== undefined
          ? optionalBottleLimit(patch.bottleLimit)
          : existing.bottleLimit;
      let nextMaxPerPerson =
        patch.maxPerPerson !== undefined
          ? optionalMaxPerPerson(patch.maxPerPerson)
          : existing.maxPerPerson;

      if (nextBottleLimit != null) {
        const heldBottles = this.allocatedBottleCount(existing.id);
        if (nextBottleLimit < heldBottles) {
          throw new DropLimitBelowHeldError(nextBottleLimit, heldBottles);
        }
      }

      // Preserve legacy maxPerPerson === null when the mod submits the unchanged default of 1.
      if (existing.maxPerPerson == null && nextMaxPerPerson === 1) {
        nextMaxPerPerson = null;
      }

      if (
        patch.maxPerPerson !== undefined &&
        (nextMaxPerPerson ?? 1) !== effectiveMaxPerPerson(existing)
      ) {
        const activeCount = Number(
          this.db
            .query(
              `SELECT COUNT(*) AS n FROM signups WHERE drop_id = ? AND status != 'removed'`
            )
            .get(existing.id).n
        );
        if (activeCount > 0) {
          throw new DropValidationError(
            "Max per person can only be changed before anyone has signed up."
          );
        }
      }

      const editableFields = [
        "bottleName",
        "description",
        "price",
        "location",
        "bottleLimit",
        "maxPerPerson",
        "closeTime",
        "imagePath",
        "imageName",
      ];
      const allowedPatch = {};
      for (const field of editableFields) {
        if (patch[field] !== undefined) {
          allowedPatch[field] =
            field === "maxPerPerson" ? nextMaxPerPerson : patch[field];
        }
      }

      const updated = this.updateDrop(existing.id, allowedPatch);

      const before = {};
      const after = {};
      let changed = false;
      for (const field of editableFields) {
        if (existing[field] !== updated[field]) {
          before[field] = existing[field];
          after[field] = updated[field];
          changed = true;
        }
      }

      const at = atOption || new Date().toISOString();
      if (changed) {
        this.recordEvent({
          dropId: updated.id,
          at,
          actorId,
          actorKind: "mod",
          kind: "mod_edit",
          targetUserId: null,
          before,
          after,
        });
      }

      const limitExpanded =
        (existing.bottleLimit != null && updated.bottleLimit == null) ||
        (existing.bottleLimit != null &&
          updated.bottleLimit != null &&
          updated.bottleLimit > existing.bottleLimit);
      const redistributed = limitExpanded ? this.redistribute(updated) : [];
      if (redistributed.length > 0) {
        this.recordEvent({
          dropId: updated.id,
          at,
          actorId: null,
          actorKind: "system",
          kind: "redistribute",
          targetUserId: null,
          before: redistributed.map((c) => ({ userId: c.userId, ...c.before })),
          after: redistributed.map((c) => ({ userId: c.userId, ...c.after })),
        });
      }

      const signups = this.listSignups(updated.id);
      return {
        drop: updated,
        previous: existing,
        changed,
        redistributed,
        signups,
        counts: signupCountsFromRows(signups, updated.bottleLimit, updated.maxPerPerson),
      };
    });
  }

  getDraft(draftId, { now = Date.now() } = {}) {
    const resolvedId = requiredText(draftId, "draftId");
    const draft = mapDraft(
      this.db.query("SELECT * FROM drop_drafts WHERE id = ?").get(resolvedId)
    );
    if (!draft) return undefined;
    if (isDraftExpired(draft, now)) {
      this.db.query("DELETE FROM drop_drafts WHERE id = ?").run(draft.id);
      return undefined;
    }
    return draft;
  }

  getActiveDraft(guildId, modId, { now = Date.now() } = {}) {
    const resolvedGuildId = requiredText(guildId, "guildId");
    const resolvedModId = requiredText(modId, "modId");
    const draft = mapDraft(
      this.db
        .query("SELECT * FROM drop_drafts WHERE guild_id = ? AND mod_id = ?")
        .get(resolvedGuildId, resolvedModId)
    );
    if (!draft) return undefined;
    if (isDraftExpired(draft, now)) {
      this.db.query("DELETE FROM drop_drafts WHERE id = ?").run(draft.id);
      return undefined;
    }
    return draft;
  }

  saveDraft({
    id,
    guildId,
    modId,
    step = "basics",
    fields = {},
    imagePath = null,
    now = new Date(),
  } = {}) {
    const resolvedGuildId = requiredText(guildId, "guildId");
    const resolvedModId = requiredText(modId, "modId");
    const resolvedStep = oneOf(step, DRAFT_STEPS, "step");
    if (!isPlainObject(fields)) {
      throw new DropValidationError("draft fields must be an object");
    }
    const resolvedImagePath = optionalText(imagePath, "imagePath");
    const timestamp = optionalTimestamp(now, "now") || new Date().toISOString();
    const resolvedId = optionalText(id, "id") || randomUUID();

    return runImmediate(this.db, () => {
      const existing = mapDraft(
        this.db
          .query("SELECT * FROM drop_drafts WHERE guild_id = ? AND mod_id = ?")
          .get(resolvedGuildId, resolvedModId)
      );
      if (existing) {
        this.db.query("DELETE FROM drop_drafts WHERE id = ?").run(existing.id);
      }
      this.db
        .query(
          `INSERT INTO drop_drafts (
            id, guild_id, mod_id, step, fields_json, image_path, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          resolvedId,
          resolvedGuildId,
          resolvedModId,
          resolvedStep,
          JSON.stringify(fields),
          resolvedImagePath,
          timestamp,
          timestamp
        );
      return mapDraft(
        this.db.query("SELECT * FROM drop_drafts WHERE id = ?").get(resolvedId)
      );
    });
  }

  updateDraft(draftId, patch = {}, { now = new Date() } = {}) {
    const resolvedId = requiredText(draftId, "draftId");
    if (!isPlainObject(patch)) {
      throw new DropValidationError("draft update must be an object");
    }
    const timestamp = optionalTimestamp(now, "now") || new Date().toISOString();

    return runImmediate(this.db, () => {
      const existing = mapDraft(
        this.db.query("SELECT * FROM drop_drafts WHERE id = ?").get(resolvedId)
      );
      if (!existing) {
        throw new DropNotFoundError(`draft not found: ${resolvedId}`);
      }
      if (isDraftExpired(existing, Date.parse(timestamp))) {
        this.db.query("DELETE FROM drop_drafts WHERE id = ?").run(existing.id);
        throw new DropNotFoundError(`draft expired: ${resolvedId}`);
      }
      if (existing.step === "publishing") {
        throw new DraftPublishingError();
      }

      const nextStep =
        patch.step !== undefined ? oneOf(patch.step, DRAFT_STEPS, "step") : existing.step;
      const nextFields =
        patch.fields !== undefined
          ? isPlainObject(patch.fields)
            ? patch.fields
            : (() => {
                throw new DropValidationError("draft fields must be an object");
              })()
          : existing.fields;
      const nextImagePath =
        patch.imagePath !== undefined
          ? optionalText(patch.imagePath, "imagePath")
          : existing.imagePath;

      this.db
        .query(
          `UPDATE drop_drafts SET step = ?, fields_json = ?, image_path = ?, updated_at = ? WHERE id = ?`
        )
        .run(nextStep, JSON.stringify(nextFields), nextImagePath, timestamp, existing.id);

      return mapDraft(
        this.db.query("SELECT * FROM drop_drafts WHERE id = ?").get(existing.id)
      );
    });
  }

  deleteDraft(draftId) {
    const resolvedId = requiredText(draftId, "draftId");
    return runImmediate(this.db, () => {
      const existing = mapDraft(
        this.db.query("SELECT * FROM drop_drafts WHERE id = ?").get(resolvedId)
      );
      if (!existing) return null;
      if (existing.step === "publishing") {
        throw new DraftPublishingError();
      }
      this.db.query("DELETE FROM drop_drafts WHERE id = ?").run(existing.id);
      return existing;
    });
  }

  purgeExpiredDrafts({ now = Date.now() } = {}) {
    const nowMs = now instanceof Date ? now.getTime() : Number(now);
    const cutoffIso = new Date(nowMs - DRAFT_TTL_MS).toISOString();
    return runImmediate(this.db, () => {
      const expired = this.db
        .query("SELECT * FROM drop_drafts WHERE updated_at <= ?")
        .all(cutoffIso)
        .map(mapDraft);
      if (expired.length > 0) {
        this.db.query("DELETE FROM drop_drafts WHERE updated_at <= ?").run(cutoffIso);
      }
      return expired;
    });
  }

  claimDraftForPublish(draftId, { guildId, modId, now = new Date() } = {}) {
    const resolvedId = requiredText(draftId, "draftId");
    const resolvedGuildId = requiredText(guildId, "guildId");
    const resolvedModId = requiredText(modId, "modId");
    const timestamp = optionalTimestamp(now, "now") || new Date().toISOString();

    return runImmediate(this.db, () => {
      const existing = mapDraft(
        this.db.query("SELECT * FROM drop_drafts WHERE id = ?").get(resolvedId)
      );
      if (!existing) {
        return { claimed: false, reason: "not_found" };
      }
      if (existing.guildId !== resolvedGuildId || existing.modId !== resolvedModId) {
        return { claimed: false, reason: "not_owner" };
      }
      if (isDraftExpired(existing, Date.parse(timestamp))) {
        this.db.query("DELETE FROM drop_drafts WHERE id = ?").run(existing.id);
        return { claimed: false, reason: "expired", draft: existing };
      }
      if (existing.step === "publishing") {
        return { claimed: false, reason: "already_publishing", draft: existing };
      }

      const previousStep = existing.step;
      this.db
        .query("UPDATE drop_drafts SET step = 'publishing', updated_at = ? WHERE id = ?")
        .run(timestamp, existing.id);
      const claimedDraft = mapDraft(
        this.db.query("SELECT * FROM drop_drafts WHERE id = ?").get(existing.id)
      );
      return { claimed: true, draft: claimedDraft, previousStep };
    });
  }

  releaseDraftPublishClaim(draftId, restoreStep = "preview", { now = new Date() } = {}) {
    const resolvedId = requiredText(draftId, "draftId");
    const nextStep = oneOf(
      restoreStep === "publishing" ? "preview" : restoreStep,
      DRAFT_STEPS,
      "restoreStep"
    );
    const timestamp = optionalTimestamp(now, "now") || new Date().toISOString();

    return runImmediate(this.db, () => {
      const existing = mapDraft(
        this.db.query("SELECT * FROM drop_drafts WHERE id = ?").get(resolvedId)
      );
      if (!existing) return null;
      this.db
        .query("UPDATE drop_drafts SET step = ?, updated_at = ? WHERE id = ?")
        .run(nextStep, timestamp, existing.id);
      return mapDraft(
        this.db.query("SELECT * FROM drop_drafts WHERE id = ?").get(existing.id)
      );
    });
  }

  finalizePublishedDraft(draftId, dropInput = {}) {
    const resolvedId = requiredText(draftId, "draftId");
    return runImmediate(this.db, () => {
      const existing = mapDraft(
        this.db.query("SELECT * FROM drop_drafts WHERE id = ?").get(resolvedId)
      );
      if (!existing) {
        throw new DropNotFoundError(`draft not found: ${resolvedId}`);
      }
      const drop = this.createDrop(dropInput);
      this.db.query("DELETE FROM drop_drafts WHERE id = ?").run(existing.id);
      return { drop, draft: existing };
    });
  }

  setDropStatus(id, status, options = {}) {
    const resolved = oneOf(status, ["closed", "canceled"], "status");
    const dropId = requiredText(id, "id");
    if (!isPlainObject(options)) {
      throw new DropValidationError("status options must be an object");
    }
    const actorId = optionalText(options.actorId, "actorId");
    const actorKind =
      options.actorKind !== undefined
        ? oneOf(options.actorKind, EVENT_ACTOR_KINDS, "actorKind")
        : actorId
          ? "mod"
          : "system";
    const atOption =
      options.at !== undefined ? optionalTimestamp(options.at, "at") : null;

    return runImmediate(this.db, () => {
      const drop = this.getDrop(dropId);
      if (!drop) {
        throw new DropNotFoundError(`drop not found: ${dropId}`);
      }
      if (drop.status === resolved) {
        const signups = this.listSignups(drop.id);
        return {
          drop,
          alreadySettled: true,
          signups,
          counts: signupCountsFromRows(signups, drop.bottleLimit, drop.maxPerPerson),
        };
      }
      if (drop.status !== "open") {
        throw new DropAlreadySettledError(drop.status);
      }

      const updated = this.updateDrop(drop.id, { status: resolved });
      const signups = this.listSignups(updated.id);
      const counts = signupCountsFromRows(signups, updated.bottleLimit, updated.maxPerPerson);
      this.recordEvent({
        dropId: updated.id,
        at: atOption || new Date().toISOString(),
        actorId,
        actorKind,
        kind: resolved === "closed" ? "lock" : "cancel",
        targetUserId: null,
        before: { status: drop.status },
        after: {
          status: resolved,
          allocatedBottles: counts.allocatedBottles ?? counts.allocated,
          allocatedUsers: counts.allocated,
        },
      });
      return {
        drop: updated,
        alreadySettled: false,
        signups,
        counts,
      };
    });
  }

  setMaxPerPerson(dropId, newMax, options = {}) {
    const resolvedDropId = requiredText(dropId, "dropId");
    const resolvedMax = requiredMaxPerPerson(newMax, "max_per_person");
    if (!isPlainObject(options)) {
      throw new DropValidationError("max options must be an object");
    }
    const actorId = optionalText(options.actorId, "actorId");
    const announced = Boolean(options.announced);
    const atOption =
      options.at !== undefined ? optionalTimestamp(options.at, "at") : null;

    return runImmediate(this.db, () => {
      const drop = this.getDrop(resolvedDropId);
      if (!drop) {
        throw new DropNotFoundError(`drop not found: ${resolvedDropId}`);
      }
      if (drop.status !== "open") {
        throw new DropNotOpenError(drop.status);
      }
      if (drop.maxPerPerson == null) {
        throw new LegacyDropError();
      }

      const previousMax = drop.maxPerPerson;
      if (previousMax === resolvedMax) {
        const signups = this.listSignups(drop.id);
        return {
          drop,
          previousMax,
          newMax: resolvedMax,
          changed: false,
          direction: "none",
          heldAboveNewMax: [],
          eventId: null,
          signups,
          counts: signupCountsFromRows(signups, drop.bottleLimit, drop.maxPerPerson),
        };
      }

      const updated = this.updateDrop(drop.id, { maxPerPerson: resolvedMax });
      const direction = resolvedMax > previousMax ? "raise" : "lower";
      if (direction === "lower") {
        for (const row of this.listSignups(updated.id)) {
          if (row.status === "removed") continue;
          const clampedReq = Math.max(row.heldQty, resolvedMax);
          if (row.requestedQty > clampedReq) {
            this.updateSignup(updated.id, row.userId, { requestedQty: clampedReq });
          }
        }
      }
      const signups = this.listSignups(updated.id);
      const heldAboveNewMax = signups.filter(
        (row) => row.status !== "removed" && row.heldQty > resolvedMax
      );
      const eventId = this.recordEvent({
        dropId: updated.id,
        at: atOption || new Date().toISOString(),
        actorId,
        actorKind: "mod",
        kind: "max_change",
        targetUserId: null,
        before: { maxPerPerson: previousMax },
        after: {
          maxPerPerson: resolvedMax,
          direction,
          announced: direction === "raise" && announced,
        },
      });

      return {
        drop: updated,
        previousMax,
        newMax: resolvedMax,
        changed: true,
        direction,
        heldAboveNewMax,
        eventId,
        signups,
        counts: signupCountsFromRows(signups, updated.bottleLimit, updated.maxPerPerson),
      };
    });
  }

  listPendingCloses() {
    const rows = this.db
      .query(
        `SELECT * FROM drops
         WHERE status = 'open' AND close_time IS NOT NULL
         ORDER BY close_time ASC, rowid ASC`
      )
      .all();
    return rows.map(mapDrop);
  }

  listDrops({ guildId, channelId, status } = {}) {
    const clauses = [];
    const params = [];
    if (guildId != null && guildId !== "") {
      if (typeof guildId !== "string") {
        throw new DropValidationError("guildId must be a string");
      }
      const resolved = guildId.trim();
      if (resolved) {
        clauses.push("guild_id = ?");
        params.push(resolved);
      }
    }
    if (channelId != null && channelId !== "") {
      if (typeof channelId !== "string") {
        throw new DropValidationError("channelId must be a string");
      }
      const resolved = channelId.trim();
      if (resolved) {
        clauses.push("channel_id = ?");
        params.push(resolved);
      }
    }
    if (status != null && status !== "") {
      oneOf(status, DROP_STATUSES, "status");
      clauses.push("status = ?");
      params.push(status);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM drops ${where} ORDER BY rowid DESC`)
      .all(...params);
    return rows.map(mapDrop);
  }

  allocatedCount(dropId) {
    return Number(
      this.db
        .query(`SELECT COUNT(*) AS n FROM signups WHERE drop_id = ? AND status = 'allocated'`)
        .get(dropId).n
    );
  }

  allocatedBottleCount(dropId) {
    return Number(
      this.db
        .query(
          `SELECT COALESCE(SUM(held_qty), 0) AS n FROM signups WHERE drop_id = ? AND status != 'removed'`
        )
        .get(dropId).n
    );
  }

  hasAllocationRoom(drop) {
    return drop.bottleLimit == null || this.allocatedBottleCount(drop.id) < drop.bottleLimit;
  }

  recordEvent({
    dropId,
    at = new Date().toISOString(),
    actorId = null,
    actorKind,
    kind,
    targetUserId = null,
    before = null,
    after = null,
  }) {
    const resolvedDropId = requiredText(dropId, "dropId");
    const resolvedActorKind = oneOf(actorKind, EVENT_ACTOR_KINDS, "actorKind");
    const resolvedKind = requiredText(kind, "kind");
    const resolvedAt = optionalTimestamp(at, "at") || new Date().toISOString();

    const result = this.db
      .query(
        `INSERT INTO drop_events (
          drop_id, at, actor_id, actor_kind, kind, target_user_id, before_json, after_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        resolvedDropId,
        resolvedAt,
        actorId == null ? null : String(actorId),
        resolvedActorKind,
        resolvedKind,
        targetUserId == null ? null : String(targetUserId),
        before == null ? null : JSON.stringify(before),
        after == null ? null : JSON.stringify(after)
      );
    return Number(result.lastInsertRowid);
  }

  updateDropEventAfter(eventId, after) {
    const id = Number(eventId);
    if (!Number.isInteger(id) || id < 1) {
      throw new DropValidationError("eventId must be a positive integer");
    }
    this.db
      .query("UPDATE drop_events SET after_json = ? WHERE id = ?")
      .run(after == null ? null : JSON.stringify(after), id);
  }

  listDropEvents(dropId) {
    const resolvedDropId = requiredText(dropId, "dropId");
    const rows = this.db
      .query("SELECT * FROM drop_events WHERE drop_id = ? ORDER BY id ASC")
      .all(resolvedDropId);
    return rows.map(mapDropEvent);
  }

  getLatestMaxChange(dropId) {
    const resolvedDropId = requiredText(dropId, "dropId");
    const row = this.db
      .query(
        "SELECT * FROM drop_events WHERE drop_id = ? AND kind = 'max_change' ORDER BY id DESC LIMIT 1"
      )
      .get(resolvedDropId);
    return mapDropEvent(row) ?? null;
  }

  // Assumes the caller already holds a write transaction (BEGIN IMMEDIATE).
  // Distributes any free bottles breadth-first in joined_at/rowid order without
  // taking held bottles away from anyone else, capping new fills at the current max.
  redistribute(drop) {
    if (drop.status !== "open") {
      return [];
    }

    const currentMax = effectiveMaxPerPerson(drop);
    const active = this.listSignups(drop.id).filter((row) => row.status !== "removed");
    const state = active.map((row) => {
      const heldQty = Math.min(row.heldQty, row.requestedQty);
      const targetQty = Math.max(heldQty, Math.min(row.requestedQty, currentMax));
      return {
        row,
        requestedQty: row.requestedQty,
        targetQty,
        heldQty,
      };
    });

    if (drop.bottleLimit == null) {
      for (const entry of state) {
        entry.heldQty = entry.targetQty;
      }
    } else {
      let totalHeld = 0;
      for (const entry of state) {
        totalHeld += entry.heldQty;
      }
      let free = drop.bottleLimit - totalHeld;

      while (free > 0) {
        let minHeld = Infinity;
        for (const entry of state) {
          if (entry.heldQty < entry.targetQty && entry.heldQty < minHeld) {
            minHeld = entry.heldQty;
          }
        }
        if (!Number.isFinite(minHeld)) break;

        const targetLevel = minHeld + 1;
        for (const entry of state) {
          if (free <= 0) break;
          if (entry.heldQty < targetLevel && entry.targetQty >= targetLevel) {
            entry.heldQty += 1;
            free -= 1;
          }
        }
      }
    }

    const changes = [];
    for (const entry of state) {
      const nextStatus = entry.heldQty >= 1 ? "allocated" : "waitlist";
      if (entry.heldQty !== entry.row.heldQty || nextStatus !== entry.row.status) {
        const updated = this.updateSignup(drop.id, entry.row.userId, {
          heldQty: entry.heldQty,
          status: nextStatus,
        });
        changes.push({
          userId: entry.row.userId,
          before: signupEventSnapshot(entry.row),
          after: signupEventSnapshot(updated),
          signup: updated,
        });
      }
    }

    return changes;
  }

  // Assumes the caller already holds a write transaction (BEGIN IMMEDIATE).
  promoteNextWaitlisted(drop) {
    const changes = this.redistribute(drop);
    const newlyAllocated = changes.find(
      (change) => change.before.status === "waitlist" && change.after.status === "allocated"
    );
    return newlyAllocated?.signup ?? null;
  }

  removeSignup(dropId, userId, options = {}) {
    const resolvedDropId = requiredText(dropId, "dropId");
    const resolvedUserId = requiredText(userId, "userId");
    if (!isPlainObject(options)) {
      throw new DropValidationError("remove options must be an object");
    }
    const removedBy = requiredText(options.removedBy, "removedBy");
    const removedAt =
      options.removedAt !== undefined
        ? optionalTimestamp(options.removedAt, "removedAt")
        : null;

    return runImmediate(this.db, () => {
      const drop = this.getDrop(resolvedDropId);
      if (!drop) {
        throw new DropNotFoundError(`drop not found: ${resolvedDropId}`);
      }

      const existing = this.getSignup(drop.id, resolvedUserId);
      if (!existing) {
        throw new SignupNotFoundError(`signup not found: ${drop.id}/${resolvedUserId}`);
      }
      if (existing.status === "removed") {
        return {
          drop,
          signup: existing,
          alreadyRemoved: true,
          promoted: null,
          redistributed: [],
          counts: signupCountsFromRows(
            this.listSignups(drop.id),
            drop.bottleLimit,
            drop.maxPerPerson
          ),
        };
      }

      const at = removedAt || new Date().toISOString();
      const hadBottle = existing.heldQty > 0 || existing.status === "allocated";
      const signup = this.updateSignup(drop.id, resolvedUserId, {
        status: "removed",
        heldQty: 0,
        removedBy,
        removedAt: at,
      });

      this.recordEvent({
        dropId: drop.id,
        at,
        actorId: removedBy,
        actorKind: "mod",
        kind: "mod_remove",
        targetUserId: resolvedUserId,
        before: signupEventSnapshot(existing),
        after: signupEventSnapshot(signup),
      });

      const redistributed = hadBottle ? this.redistribute(drop) : [];
      if (redistributed.length > 0) {
        this.recordEvent({
          dropId: drop.id,
          at,
          actorId: null,
          actorKind: "system",
          kind: "redistribute",
          targetUserId: null,
          before: redistributed.map((c) => ({ userId: c.userId, ...c.before })),
          after: redistributed.map((c) => ({ userId: c.userId, ...c.after })),
        });
      }

      const promoted =
        redistributed.find(
          (change) => change.before.status === "waitlist" && change.after.status === "allocated"
        )?.signup ?? null;

      return {
        drop,
        signup,
        alreadyRemoved: false,
        promoted,
        redistributed,
        counts: signupCountsFromRows(
          this.listSignups(drop.id),
          drop.bottleLimit,
          drop.maxPerPerson
        ),
      };
    });
  }

  dropOutSignup(dropId, userId, options = {}) {
    const resolvedDropId = requiredText(dropId, "dropId");
    const resolvedUserId = requiredText(userId, "userId");
    if (!isPlainObject(options)) {
      throw new DropValidationError("drop out options must be an object");
    }
    const removedAt =
      options.removedAt !== undefined
        ? optionalTimestamp(options.removedAt, "removedAt")
        : null;

    return runImmediate(this.db, () => {
      const drop = this.getDrop(resolvedDropId);
      if (!drop) {
        throw new DropNotFoundError(`drop not found: ${resolvedDropId}`);
      }
      if (drop.status !== "open") {
        throw new DropNotOpenError(drop.status);
      }

      const existing = this.getSignup(drop.id, resolvedUserId);
      if (!existing || existing.status === "removed") {
        return {
          drop,
          signup: existing ?? null,
          alreadyRemoved: true,
          redistributed: [],
          counts: signupCountsFromRows(
            this.listSignups(drop.id),
            drop.bottleLimit,
            drop.maxPerPerson
          ),
        };
      }

      const at = removedAt || new Date().toISOString();
      const hadBottle = existing.heldQty > 0 || existing.status === "allocated";
      const signup = this.updateSignup(drop.id, resolvedUserId, {
        status: "removed",
        heldQty: 0,
        removedBy: resolvedUserId,
        removedAt: at,
      });

      this.recordEvent({
        dropId: drop.id,
        at,
        actorId: resolvedUserId,
        actorKind: "member",
        kind: "drop_out",
        targetUserId: resolvedUserId,
        before: signupEventSnapshot(existing),
        after: signupEventSnapshot(signup),
      });

      const redistributed = hadBottle ? this.redistribute(drop) : [];
      if (redistributed.length > 0) {
        this.recordEvent({
          dropId: drop.id,
          at,
          actorId: null,
          actorKind: "system",
          kind: "redistribute",
          targetUserId: null,
          before: redistributed.map((c) => ({ userId: c.userId, ...c.before })),
          after: redistributed.map((c) => ({ userId: c.userId, ...c.after })),
        });
      }

      return {
        drop,
        signup,
        alreadyRemoved: false,
        redistributed,
        counts: signupCountsFromRows(
          this.listSignups(drop.id),
          drop.bottleLimit,
          drop.maxPerPerson
        ),
      };
    });
  }

  setSignupQuantity(dropId, userId, quantity, options = {}) {
    const resolvedDropId = requiredText(dropId, "dropId");
    const resolvedUserId = requiredText(userId, "userId");
    const resolvedQty = requiredQuantity(quantity, "quantity");
    if (!isPlainObject(options)) {
      throw new DropValidationError("quantity options must be an object");
    }
    const atOption =
      options.at !== undefined ? optionalTimestamp(options.at, "at") : null;

    return runImmediate(this.db, () => {
      const drop = this.getDrop(resolvedDropId);
      if (!drop) {
        throw new DropNotFoundError(`drop not found: ${resolvedDropId}`);
      }
      if (drop.status !== "open") {
        throw new DropNotOpenError(drop.status);
      }

      const max = effectiveMaxPerPerson(drop);
      if (resolvedQty > max) {
        throw new QuantityExceedsMaxError(max);
      }

      const existing = this.getSignup(drop.id, resolvedUserId);
      if (!existing || existing.status === "removed") {
        throw new SignupNotFoundError(`signup not found: ${drop.id}/${resolvedUserId}`);
      }

      if (
        existing.requestedQty === resolvedQty &&
        (existing.heldQty >= Math.min(existing.requestedQty, max) || !this.hasAllocationRoom(drop))
      ) {
        const signups = this.listSignups(drop.id);
        return {
          drop,
          signup: existing,
          changed: false,
          redistributed: [],
          position: signupPosition(signups, existing.userId),
          counts: signupCountsFromRows(signups, drop.bottleLimit, drop.maxPerPerson),
        };
      }

      const at = atOption || new Date().toISOString();
      const clampedHeld = Math.min(existing.heldQty, resolvedQty);
      const nextStatus = clampedHeld >= 1 ? "allocated" : "waitlist";
      this.updateSignup(drop.id, resolvedUserId, {
        requestedQty: resolvedQty,
        heldQty: clampedHeld,
        status: nextStatus,
      });

      const allChanges = this.redistribute(drop);
      const updated = this.getSignup(drop.id, resolvedUserId);

      this.recordEvent({
        dropId: drop.id,
        at,
        actorId: resolvedUserId,
        actorKind: "member",
        kind: "quantity_change",
        targetUserId: resolvedUserId,
        before: signupEventSnapshot(existing),
        after: signupEventSnapshot(updated),
      });

      const otherChanges = allChanges.filter((c) => c.userId !== resolvedUserId);
      if (otherChanges.length > 0) {
        this.recordEvent({
          dropId: drop.id,
          at,
          actorId: null,
          actorKind: "system",
          kind: "redistribute",
          targetUserId: null,
          before: otherChanges.map((c) => ({ userId: c.userId, ...c.before })),
          after: otherChanges.map((c) => ({ userId: c.userId, ...c.after })),
        });
      }

      const signups = this.listSignups(drop.id);
      return {
        drop,
        signup: updated,
        changed: true,
        redistributed: otherChanges,
        position: signupPosition(signups, updated.userId),
        counts: signupCountsFromRows(signups, drop.bottleLimit, drop.maxPerPerson),
      };
    });
  }

  setPickupStatus(dropId, userId, pickupStatus) {
    const resolvedDropId = requiredText(dropId, "dropId");
    const resolvedUserId = requiredText(userId, "userId");
    const resolvedPickup = oneOf(pickupStatus, PICKUP_STATUSES, "pickupStatus");

    return runImmediate(this.db, () => {
      const drop = this.getDrop(resolvedDropId);
      if (!drop) {
        throw new DropNotFoundError(`drop not found: ${resolvedDropId}`);
      }

      const existing = this.getSignup(drop.id, resolvedUserId);
      if (!existing) {
        throw new SignupNotFoundError(`signup not found: ${drop.id}/${resolvedUserId}`);
      }
      if (existing.status !== "allocated") {
        throw new DropValidationError("only allocated sign-ups can be marked for pickup");
      }

      const signup = this.updateSignup(drop.id, resolvedUserId, { pickupStatus: resolvedPickup });
      return { drop, signup };
    });
  }

  insertSignupRecord(signup) {
    try {
      this.db
        .query(
          `INSERT INTO signups (
            drop_id, user_id, joined_at, status, requested_qty, held_qty, pickup_status, removed_by, removed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          signup.dropId,
          signup.userId,
          signup.joinedAt,
          signup.status,
          signup.requestedQty,
          signup.heldQty,
          signup.pickupStatus,
          signup.removedBy,
          signup.removedAt
        );
    } catch (error) {
      const kind = sqliteConstraintKind(error);
      if (kind === "unique") {
        throw new DuplicateSignupError(
          `user ${signup.userId} is already signed up for drop ${signup.dropId}`,
          { cause: error }
        );
      }
      if (kind === "foreign") {
        throw new DropNotFoundError(`drop not found: ${signup.dropId}`, { cause: error });
      }
      throw error;
    }

    return this.getSignup(signup.dropId, signup.userId);
  }

  // Assumes the caller already holds a write transaction (BEGIN IMMEDIATE).
  rejoinRemovedSignup(drop, userId, joinedAt, quantity = 1) {
    this.updateSignup(drop.id, userId, {
      status: "waitlist",
      requestedQty: quantity,
      heldQty: 0,
      pickupStatus: "pending",
      joinedAt,
    });
    const redistributed = this.redistribute(drop);
    return { signup: this.getSignup(drop.id, userId), redistributed };
  }

  recordOtherRedistributions(dropId, at, actorUserId, changes) {
    const otherChanges = changes.filter((c) => c.userId !== actorUserId);
    if (otherChanges.length > 0) {
      this.recordEvent({
        dropId,
        at,
        actorId: null,
        actorKind: "system",
        kind: "redistribute",
        targetUserId: null,
        before: otherChanges.map((c) => ({ userId: c.userId, ...c.before })),
        after: otherChanges.map((c) => ({ userId: c.userId, ...c.after })),
      });
    }
    return otherChanges;
  }

  joinOutcome(drop, signup, created) {
    const signups = this.listSignups(drop.id);
    return {
      drop,
      signup,
      created,
      position: signupPosition(signups, signup.userId),
      counts: signupCountsFromRows(signups, drop.bottleLimit, drop.maxPerPerson),
    };
  }

  createSignup(input = {}) {
    if (!isPlainObject(input)) {
      throw new DropValidationError("signup fields must be an object");
    }

    const status = oneOf(input.status, SIGNUP_STATUSES, "status");
    const requestedQty =
      input.requestedQty !== undefined
        ? requiredQuantity(input.requestedQty, "requestedQty")
        : 1;
    const heldQty =
      input.heldQty !== undefined
        ? nonNegativeInteger(input.heldQty, "heldQty")
        : status === "allocated"
          ? requestedQty
          : 0;

    const signup = normalizeSignupRemoval({
      dropId: requiredText(input.dropId, "dropId"),
      userId: requiredText(input.userId, "userId"),
      joinedAt: optionalTimestamp(input.joinedAt, "joinedAt") || new Date().toISOString(),
      status,
      requestedQty,
      heldQty,
      pickupStatus: oneOf(input.pickupStatus ?? "pending", PICKUP_STATUSES, "pickupStatus"),
      removedBy: optionalText(input.removedBy, "removedBy"),
      removedAt: optionalTimestamp(input.removedAt, "removedAt"),
    });

    return this.db.transaction(() => {
      const drop = this.getDrop(signup.dropId);
      if (drop && drop.status !== "open") {
        throw new DropNotOpenError(drop.status);
      }

      return this.insertSignupRecord(signup);
    })();
  }

  joinSignup(dropId, userId, options = {}) {
    const resolvedDropId = requiredText(dropId, "dropId");
    const resolvedUserId = requiredText(userId, "userId");
    if (!isPlainObject(options)) {
      throw new DropValidationError("join options must be an object");
    }
    const joinedAt =
      options.joinedAt !== undefined ? optionalTimestamp(options.joinedAt, "joinedAt") : null;
    const quantity =
      options.quantity !== undefined ? requiredQuantity(options.quantity, "quantity") : 1;

    return runImmediate(this.db, () => {
      const drop = this.getDrop(resolvedDropId);
      if (!drop) {
        throw new DropNotFoundError(`drop not found: ${resolvedDropId}`);
      }
      if (drop.status !== "open") {
        throw new DropNotOpenError(drop.status);
      }

      const max = effectiveMaxPerPerson(drop);
      if (quantity > max) {
        throw new QuantityExceedsMaxError(max);
      }

      const existing = this.getSignup(drop.id, resolvedUserId);
      if (existing && existing.status !== "removed") {
        return this.joinOutcome(drop, existing, false);
      }

      const at = joinedAt || new Date().toISOString();
      if (existing?.status === "removed") {
        const { signup: rejoined, redistributed } = this.rejoinRemovedSignup(
          drop,
          resolvedUserId,
          at,
          quantity
        );
        this.recordEvent({
          dropId: drop.id,
          at,
          actorId: resolvedUserId,
          actorKind: "member",
          kind: "signup",
          targetUserId: resolvedUserId,
          before: signupEventSnapshot(existing),
          after: signupEventSnapshot(rejoined),
        });
        this.recordOtherRedistributions(drop.id, at, resolvedUserId, redistributed);
        return this.joinOutcome(drop, rejoined, true);
      }

      try {
        this.insertSignupRecord({
          dropId: drop.id,
          userId: resolvedUserId,
          joinedAt: at,
          status: "waitlist",
          requestedQty: quantity,
          heldQty: 0,
          pickupStatus: "pending",
          removedBy: null,
          removedAt: null,
        });
        const redistributed = this.redistribute(drop);
        const signup = this.getSignup(drop.id, resolvedUserId);
        this.recordEvent({
          dropId: drop.id,
          at,
          actorId: resolvedUserId,
          actorKind: "member",
          kind: "signup",
          targetUserId: resolvedUserId,
          before: null,
          after: signupEventSnapshot(signup),
        });
        this.recordOtherRedistributions(drop.id, at, resolvedUserId, redistributed);
        return this.joinOutcome(drop, signup, true);
      } catch (error) {
        if (error instanceof DuplicateSignupError) {
          const raced = this.getSignup(drop.id, resolvedUserId);
          if (raced?.status === "removed") {
            const { signup: rejoined, redistributed } = this.rejoinRemovedSignup(
              drop,
              resolvedUserId,
              at,
              quantity
            );
            this.recordEvent({
              dropId: drop.id,
              at,
              actorId: resolvedUserId,
              actorKind: "member",
              kind: "signup",
              targetUserId: resolvedUserId,
              before: signupEventSnapshot(raced),
              after: signupEventSnapshot(rejoined),
            });
            this.recordOtherRedistributions(drop.id, at, resolvedUserId, redistributed);
            return this.joinOutcome(drop, rejoined, true);
          }
          if (raced) {
            return this.joinOutcome(drop, raced, false);
          }
        }
        throw error;
      }
    });
  }

  getSignup(dropId, userId) {
    const resolvedDropId = requiredText(dropId, "dropId");
    const resolvedUserId = requiredText(userId, "userId");
    return mapSignup(
      this.db
        .query("SELECT * FROM signups WHERE drop_id = ? AND user_id = ?")
        .get(resolvedDropId, resolvedUserId)
    );
  }

  updateSignup(dropId, userId, patch = {}) {
    const existing = this.getSignup(dropId, userId);
    if (!existing) {
      throw new SignupNotFoundError(`signup not found: ${dropId}/${userId}`);
    }
    if (!isPlainObject(patch)) {
      throw new DropValidationError("signup update must be an object");
    }

    const nextStatus =
      patch.status !== undefined ? oneOf(patch.status, SIGNUP_STATUSES, "status") : existing.status;
    const nextRequestedQty =
      patch.requestedQty !== undefined
        ? requiredQuantity(patch.requestedQty, "requestedQty")
        : existing.requestedQty;
    let nextHeldQty;
    if (patch.heldQty !== undefined) {
      nextHeldQty = nonNegativeInteger(patch.heldQty, "heldQty");
    } else if (patch.status !== undefined) {
      nextHeldQty = nextStatus === "allocated" ? Math.max(existing.heldQty, 1) : 0;
    } else {
      nextHeldQty = existing.heldQty;
    }

    const next = normalizeSignupRemoval({
      ...existing,
      joinedAt:
        patch.joinedAt !== undefined
          ? optionalTimestamp(patch.joinedAt, "joinedAt") || existing.joinedAt
          : existing.joinedAt,
      status: nextStatus,
      requestedQty: nextRequestedQty,
      heldQty: nextHeldQty,
      pickupStatus:
        patch.pickupStatus !== undefined
          ? oneOf(patch.pickupStatus, PICKUP_STATUSES, "pickupStatus")
          : existing.pickupStatus,
      removedBy: patch.removedBy !== undefined ? optionalText(patch.removedBy, "removedBy") : existing.removedBy,
      removedAt:
        patch.removedAt !== undefined ? optionalTimestamp(patch.removedAt, "removedAt") : existing.removedAt,
    });

    this.db
      .query(
        `UPDATE signups SET
          joined_at = ?, status = ?, requested_qty = ?, held_qty = ?, pickup_status = ?, removed_by = ?, removed_at = ?
        WHERE drop_id = ? AND user_id = ?`
      )
      .run(
        next.joinedAt,
        next.status,
        next.requestedQty,
        next.heldQty,
        next.pickupStatus,
        next.removedBy,
        next.removedAt,
        existing.dropId,
        existing.userId
      );

    return this.getSignup(existing.dropId, existing.userId);
  }

  listSignups(dropId, { status } = {}) {
    const resolvedDropId = requiredText(dropId, "dropId");
    const clauses = ["drop_id = ?"];
    const params = [resolvedDropId];
    if (status != null && status !== "") {
      oneOf(status, SIGNUP_STATUSES, "status");
      clauses.push("status = ?");
      params.push(status);
    }

    const rows = this.db
      .query(
        `SELECT * FROM signups WHERE ${clauses.join(" AND ")} ORDER BY joined_at ASC, rowid ASC`
      )
      .all(...params);
    return rows.map(mapSignup);
  }

  close() {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (error) {
      console.error(`WAL checkpoint failed for ${this.name}:`, error);
    }
    this.db.close();
  }
}

export {
  SCHEMA_VERSION,
  DROP_STATUSES,
  SIGNUP_STATUSES,
  PICKUP_STATUSES,
  EVENT_ACTOR_KINDS,
  DRAFT_STEPS,
  DRAFT_TTL_MS,
  MAX_PER_PERSON_LIMIT,
  BUSY_TIMEOUT_MS,
  DropError,
  DropNotFoundError,
  SignupNotFoundError,
  DuplicateSignupError,
  DropValidationError,
  DropNotOpenError,
  DropAlreadySettledError,
  QuantityExceedsMaxError,
  LegacyDropError,
  DropLimitBelowHeldError,
  DraftPublishingError,
  requiredText,
  optionalText,
  optionalBottleLimit,
  optionalMaxPerPerson,
  requiredMaxPerPerson,
  requiredQuantity,
  optionalTimestamp,
  effectiveMaxPerPerson,
  countSignups,
};

export default DropStore;
