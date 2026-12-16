import type { Card, CloudSettings } from "../../types";
import { readNonDeletedStoredCard, requestStoredCard } from "../cards/cards";
import { closeDatabaseAfter } from "../core/database";
import { readReviewRequest, requestReviewSettings, requireReviewOwner } from "./reviewSchedule";

export function loadReviewQueueEditorCard(
  workspaceId: string,
  cardId: string,
  owner: CloudSettings | null,
): Promise<Card | null> {
  return closeDatabaseAfter(async (database) => {
    const transaction = database.transaction(["meta", "cards"], "readonly");
    const [settings, card] = await Promise.all([
      readReviewRequest(requestReviewSettings(transaction), "IndexedDB review owner read failed"),
      readReviewRequest(requestStoredCard(transaction.objectStore("cards"), workspaceId, cardId), "IndexedDB review card read failed"),
    ]);
    requireReviewOwner(owner, settings?.settings ?? null);
    return readNonDeletedStoredCard(card);
  });
}
