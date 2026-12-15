import type { SyncPracticeHistoryPage } from "../../types";
import { closeDatabaseAfter, runReadonly, type ContinueReadwriteRequest } from "../core/database";
import { runSyncCacheWrite, SyncCacheOwnerChangedError, type SyncCacheOwner } from "../sync/cloudSettings";
import {
  putPracticeAnswersInTransaction,
  putPracticeHistoryCheckpointInTransaction,
  requestPracticeHistoryCheckpoint,
  reviewModeScope,
  type PracticeHistoryCheckpoint,
} from "./reviewModes";

type PracticeHistoryOwner = SyncCacheOwner & Readonly<{ workspaceId: string }>;

function requireCheckpointOwner(owner: PracticeHistoryOwner, checkpoint: PracticeHistoryCheckpoint | undefined): void {
  if ((checkpoint?.canonicalAccountId ?? owner.userId) !== (owner.syncAccount?.canonicalAccountId ?? owner.userId)) {
    throw new SyncCacheOwnerChangedError("Practice history belongs to a different verified account. Reload the page.");
  }
}

export async function loadPracticeHistoryCheckpoint(owner: PracticeHistoryOwner): Promise<PracticeHistoryCheckpoint | undefined> {
  const scope = reviewModeScope(owner.workspaceId, owner);
  const checkpoint = await closeDatabaseAfter((database) => runReadonly(database, "meta", (store) =>
    requestPracticeHistoryCheckpoint(store.transaction, scope)));
  requireCheckpointOwner(owner, checkpoint);
  if (checkpoint !== undefined && (!Number.isSafeInteger(checkpoint.lastAppliedPracticeSequenceId)
    || checkpoint.lastAppliedPracticeSequenceId < 0 || typeof checkpoint.hasHydratedPracticeHistory !== "boolean")) {
    throw new Error(`Invalid practice history checkpoint for workspace ${owner.workspaceId}`);
  }
  return checkpoint;
}

export async function applyPracticeHistorySyncPage(
  owner: PracticeHistoryOwner,
  requestedCheckpoint: PracticeHistoryCheckpoint | undefined,
  page: SyncPracticeHistoryPage,
  requireCurrentSync: () => void,
): Promise<Readonly<{ checkpoint: PracticeHistoryCheckpoint; didChange: boolean }>> {
  const scope = reviewModeScope(owner.workspaceId, owner);
  requireCheckpointOwner(owner, requestedCheckpoint);
  const afterPracticeSequenceId = requestedCheckpoint?.lastAppliedPracticeSequenceId ?? 0;
  let sequence = afterPracticeSequenceId;
  for (const answer of page.practiceAnswers) {
    if (answer.workspaceId !== owner.workspaceId) {
      throw new Error(`Practice answer sync payload workspace mismatch: ${answer.workspaceId}`);
    }
    if (answer.practiceSequenceId <= sequence) {
      throw new Error(`Practice sequence ${answer.practiceSequenceId} must follow ${sequence}`);
    }
    sequence = answer.practiceSequenceId;
  }
  if (sequence !== page.nextPracticeSequenceId || (page.practiceHasMore && page.practiceAnswers.length === 0)) {
    throw new Error(`Invalid practice history cursor ${page.nextPracticeSequenceId} after sequence ${sequence}`);
  }

  let checkpoint: PracticeHistoryCheckpoint = {
    canonicalAccountId: owner.syncAccount?.canonicalAccountId ?? owner.userId,
    lastAppliedPracticeSequenceId: sequence,
    hasHydratedPracticeHistory: !page.practiceHasMore,
  };
  let didChange = false;
  await closeDatabaseAfter((database) => runSyncCacheWrite(database, ["practiceAnswers"], owner, (transaction, next) => {
    const continueRequest: ContinueReadwriteRequest = (request, onSuccess) => next(request, (result) => {
      requireCurrentSync();
      onSuccess(result);
    });
    continueRequest(requestPracticeHistoryCheckpoint(transaction, scope), (current) => {
      requireCheckpointOwner(owner, current);
      if ((current?.lastAppliedPracticeSequenceId ?? 0) < afterPracticeSequenceId) {
        throw new Error(`Practice history was reset during sync for workspace ${owner.workspaceId}`);
      }
      if (current !== undefined && current.lastAppliedPracticeSequenceId >= sequence) {
        // A delayed empty response must not erase another tab's discovery of more work at the same cursor.
        const canFinish = requestedCheckpoint?.lastAppliedPracticeSequenceId === sequence
          && !requestedCheckpoint.hasHydratedPracticeHistory && !current.hasHydratedPracticeHistory;
        const foundMore = page.practiceHasMore && current.hasHydratedPracticeHistory;
        if (current.lastAppliedPracticeSequenceId > sequence || (!canFinish && !foundMore)) {
          checkpoint = current;
          return;
        }
      } else {
        putPracticeAnswersInTransaction(transaction, continueRequest, scope, page.practiceAnswers, owner);
      }
      putPracticeHistoryCheckpointInTransaction(transaction, scope, checkpoint);
      didChange = true;
    });
  }));
  return { checkpoint, didChange };
}
