import { randomUUID } from "node:crypto";
import DropStore from "../../src/db/drops.js";

self.onmessage = (event) => {
  const { sab, dataDir, action } = event.data;
  const gate = new Int32Array(sab);
  postMessage({ type: "ready" });
  Atomics.wait(gate, 0, 0);

  const store = new DropStore({ dataDir });
  let message;
  try {
    if (action === "publishClaim") {
      const { draftId, guildId, modId } = event.data;
      const claim = store.claimDraftForPublish(draftId, { guildId, modId });
      if (claim.claimed) {
        const dropId = randomUUID();
        const { drop } = store.finalizePublishedDraft(draftId, {
          id: dropId,
          guildId,
          channelId: "ch-1",
          messageId: `msg-${dropId}`,
          bottleName: claim.draft.fields.bottleName,
          description: claim.draft.fields.description,
          location: claim.draft.fields.location,
          bottleLimit: claim.draft.fields.bottleLimit,
          maxPerPerson: claim.draft.fields.maxPerPerson ?? 1,
          createdBy: modId,
        });
        message = { type: "done", ok: true, claimed: true, dropId: drop.id };
      } else {
        message = { type: "done", ok: true, claimed: false, reason: claim.reason };
      }
    } else if (action === "editLimit") {
      const { dropId, bottleLimit, actorId } = event.data;
      const result = store.editDrop(dropId, { bottleLimit }, { actorId });
      message = {
        type: "done",
        ok: true,
        action,
        bottleLimit: result.drop.bottleLimit,
      };
    } else if (action === "join") {
      const { dropId, userId, quantity = 1 } = event.data;
      const result = store.joinSignup(dropId, userId, { quantity });
      message = {
        type: "done",
        ok: true,
        action,
        userId,
        heldQty: result.signup.heldQty,
      };
    } else {
      throw new Error(`Unknown worker action: ${action}`);
    }
  } catch (error) {
    message = {
      type: "done",
      ok: false,
      action,
      name: error?.name,
      message: error?.message,
    };
  } finally {
    store.close();
  }
  postMessage(message);
};
