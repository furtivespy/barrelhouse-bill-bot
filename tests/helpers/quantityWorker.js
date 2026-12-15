import DropStore from "../../src/db/drops.js";

self.onmessage = (event) => {
  const { sab, dataDir, dropId, userId, action, quantity, maxPerPerson, actorId } = event.data;
  const gate = new Int32Array(sab);
  postMessage({ type: "ready" });
  Atomics.wait(gate, 0, 0);

  const store = new DropStore({ dataDir });
  let message;
  try {
    if (action === "join") {
      const result = store.joinSignup(dropId, userId, { quantity });
      message = {
        type: "done",
        ok: true,
        action,
        userId,
        created: result.created,
        status: result.signup.status,
        requestedQty: result.signup.requestedQty,
        heldQty: result.signup.heldQty,
      };
    } else if (action === "setQuantity") {
      const result = store.setSignupQuantity(dropId, userId, quantity);
      message = {
        type: "done",
        ok: true,
        action,
        userId,
        changed: result.changed,
        status: result.signup.status,
        requestedQty: result.signup.requestedQty,
        heldQty: result.signup.heldQty,
      };
    } else if (action === "dropOut") {
      const result = store.dropOutSignup(dropId, userId);
      message = {
        type: "done",
        ok: true,
        action,
        userId,
        alreadyRemoved: result.alreadyRemoved,
      };
    } else if (action === "setMax") {
      const result = store.setMaxPerPerson(dropId, maxPerPerson, {
        actorId: actorId || "mod-1",
      });
      message = {
        type: "done",
        ok: true,
        action,
        changed: result.changed,
        previousMax: result.previousMax,
        newMax: result.newMax,
        direction: result.direction,
        heldAboveNewMax: result.heldAboveNewMax.map((row) => ({
          userId: row.userId,
          heldQty: row.heldQty,
        })),
      };
    } else if (action === "close") {
      const result = store.setDropStatus(dropId, "closed", {
        actorId: actorId || "mod-1",
        actorKind: "mod",
      });
      message = {
        type: "done",
        ok: true,
        action,
        alreadySettled: result.alreadySettled,
        dropStatus: result.drop.status,
      };
    } else {
      throw new Error(`unknown worker action: ${action}`);
    }
  } catch (error) {
    message = {
      type: "done",
      ok: false,
      action,
      userId,
      name: error?.name,
      message: error?.message,
    };
  } finally {
    store.close();
  }
  postMessage(message);
};
