import { buildDemoCardText } from "../../sync/local/demoCard";
import { createBrowserUuidV4 } from "../../../browserUuid";
import { loadCardsIncludingDeleted, readNonDeletedStoredCard, requestStoredCard } from "../../../localDb/cards/cards";
import { closeDatabaseAfter, runReadwrite } from "../../../localDb/core/database";
import type { PersistedOutboxRecord } from "../../../localDb/sync/outbox";
import { reviewModeScope } from "../../../localDb/reviews/reviewModes";
import { requestStudyState } from "../../../localDb/reviews/studyState";
import { readReviewRequest } from "../../../localDb/reviews/reviewSchedule";
import type { Card } from "../../../types";

export type GuestDemoCapture = Readonly<{
  guestCardIds: ReadonlySet<string>;
  demoCardIds: ReadonlyArray<string>;
}>;

function isUntouchedDemo(card: Card, seed: Readonly<{ frontText: string; backText: string }>): boolean {
  return card.status === "active" && card.deletedAt === null && card.metadata.onboardingDemo?.wasEdited !== true
    && card.tags.length === 1 && card.tags[0] === "demo"
    && card.frontText === seed.frontText && card.backText === seed.backText;
}

export async function captureGuestDemoCards(workspaceId: string, guestUserId?: string): Promise<GuestDemoCapture> {
  const [cards, seed] = await Promise.all([loadCardsIncludingDeleted(workspaceId), buildDemoCardText()]);
  const history = guestUserId === undefined ? undefined : await closeDatabaseAfter((database) => readReviewRequest(
    requestStudyState(database.transaction("studyState", "readonly"), reviewModeScope(workspaceId, { userId: guestUserId })),
    "Failed to verify guest study history before demo cleanup",
  ));
  const studied = new Set(history?.stack.map(({ payload }) => payload.cardId));
  return {
    guestCardIds: new Set(cards.map((card) => card.cardId)),
    demoCardIds: cards.filter((card) => !studied.has(card.cardId) && isUntouchedDemo(card, seed)).map((card) => card.cardId),
  };
}

export async function queueMergedGuestDemoCleanup(
  workspaceId: string,
  capture: GuestDemoCapture,
  clientUpdatedAt: string,
): Promise<boolean> {
  if (capture.demoCardIds.length === 0) return false;
  const seed = await buildDemoCardText();
  return closeDatabaseAfter(async (database) => {
    let didQueueCleanup = false;
    await runReadwrite(database, ["cards", "outbox"], (transaction, continueRequest) => {
      const cards = transaction.objectStore("cards");
      const outbox = transaction.objectStore("outbox");
      const workspaceCards = IDBKeyRange.bound([workspaceId], [workspaceId, []]);
      continueRequest(cards.getAllKeys(workspaceCards), (keys) => {
        if (keys.every((key) => capture.guestCardIds.has((key as [string, string])[1]))) return;
        for (const cardId of capture.demoCardIds) {
          continueRequest(requestStoredCard(cards, workspaceId, cardId), (storedCard) => {
            const card = readNonDeletedStoredCard(storedCard);
            if (storedCard?.status !== "active" || card === null || !isUntouchedDemo(card, seed)) return;
            const operationId = createBrowserUuidV4();
            outbox.put({
              workspaceId,
              operationId,
              createdAt: clientUpdatedAt,
              attemptCount: 0,
              lastError: "",
              operation: {
                operationId,
                entityType: "card",
                entityId: cardId,
                action: "delete_guest_demo",
                clientUpdatedAt,
                payload: {
                  expectedLastOperationId: card.lastOperationId,
                  expectedClientUpdatedAt: card.clientUpdatedAt,
                },
              },
            } satisfies PersistedOutboxRecord);
            didQueueCleanup = true;
          });
        }
      });
      return null;
    });
    return didQueueCleanup;
  });
}
