import { bindSessionIdentitySignal, pushSyncOperations } from "../../../api";
import { webAppVersion } from "../../../clientIdentity";
import { settleOutboxBatch, type OutboxOperationOutcome } from "../../../localDb/cards/workspace/cardStatusSync";
import { isIndexedDbOpenRecoveryError } from "../../../localDb/core/indexedDbOpenRecovery";
import {
  claimOutboxPushBatch,
  isCardUpsertOutboxRecord,
  isScheduleRelevantCardOutboxRecord,
  recheckOutboxBatchAfterSessionRefusal,
  recordOutboxSessionRefusal,
  type PersistedOutboxRecord,
} from "../../../localDb/sync/outbox";
import type { SyncPushResult } from "../../../types";
import { getErrorMessage } from "../../domain";
import { recoverAcknowledgedHotWrites } from "./bootstrapHotState";
import { createEmptyRemoteSyncFlags, mergeRemoteSyncFlags } from "./syncFlags";
import type { RemoteSyncFlags, WorkspaceRemoteSyncInput } from "./types";

function isProgressReviewEventOperation(record: PersistedOutboxRecord): boolean {
  return record.operation.entityType === "review_event" && record.operation.action === "append";
}

export function pushOutbox(input: WorkspaceRemoteSyncInput): Promise<RemoteSyncFlags> {
  if (typeof navigator.locks?.request !== "function") return pushOutboxBatches(input, false);
  const lockName = `flashcards-outbox-push:${JSON.stringify([input.userId, input.workspaceId])}`;
  return navigator.locks.request(lockName, { signal: input.signal }, () => pushOutboxBatches(input, true));
}

async function pushOutboxBatches(input: WorkspaceRemoteSyncInput, canClaimGuestDemoCleanup: boolean): Promise<RemoteSyncFlags> {
  let syncFlags = createEmptyRemoteSyncFlags();
  const unresolvedOperationIds = new Set<string>();
  let firstUnresolvedError: string | null = null;
  let hasCanonicalReceipt = false;
  function requireCurrentSync(): void {
    input.signal.throwIfAborted();
    input.indexedDbOpenRecoveryState.throwIfFailed();
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
  }

  while (!input.hasFailed()) {
    const batch = await claimOutboxPushBatch(input.workspaceId, 100, unresolvedOperationIds, input, canClaimGuestDemoCleanup, requireCurrentSync);
    if (input.hasFailed() || batch.length === 0) break;
    requireCurrentSync();

    const needsRetryCheck = batch.some((record) => record.guestDemoCleanupDispatched === "first_attempt");
    const identityBinding = needsRetryCheck ? bindSessionIdentitySignal(input.signal) : null;
    const signal = identityBinding?.signal ?? input.signal;
    function requireCurrentBatch(): void {
      signal.throwIfAborted();
      requireCurrentSync();
    }
    let sentBatch = batch;
    const sessionRefusal = needsRetryCheck ? {
      recordRefusal: () => recordOutboxSessionRefusal(input.workspaceId, sentBatch, input),
      prepareRetryOperations: async (): Promise<ReadonlyArray<PersistedOutboxRecord["operation"]>> => {
        requireCurrentBatch();
        sentBatch = await recheckOutboxBatchAfterSessionRefusal(input.workspaceId, sentBatch, input, requireCurrentBatch);
        requireCurrentBatch();
        return sentBatch.map((record) => record.operation);
      },
    } : undefined;

    try {
      let pushResult: SyncPushResult | null;
      try {
        pushResult = await pushSyncOperations(
          input.workspaceId, input.installationId, "web", webAppVersion,
          batch.map((record) => record.operation), signal, sessionRefusal,
        );
      } catch (error) {
        if (isIndexedDbOpenRecoveryError(error) || input.hasFailed()) throw error;
        requireCurrentBatch();
        const errorMessage = getErrorMessage(error);
        await settleOutboxBatch(
          input.workspaceId, new Map(sentBatch.map(({ operationId }) => [operationId, errorMessage])), input, requireCurrentBatch,
        );
        throw error;
      }

      if (input.hasFailed()) return syncFlags;
      requireCurrentBatch();
      if (pushResult === null) continue;

      const resultsByOperationId = new Map(pushResult.operations.map((result) => [result.operationId, result]));
      const outcomes = new Map<string, OutboxOperationOutcome>();
      const acknowledged: Array<PersistedOutboxRecord> = [];
      for (const record of sentBatch) {
        const { operationId, operation } = record;
        const result = resultsByOperationId.get(operationId);
        const matched = result?.entityId === operation.entityId && result.entityType === operation.entityType ? result : undefined;
        if (matched?.status === "applied" || matched?.status === "ignored" || matched?.status === "duplicate") {
          const checkDeferredSnapshot = matched.status !== "applied"
            && (isCardUpsertOutboxRecord(record) || operation.entityType === "deck");
          const hasStatus = isCardUpsertOutboxRecord(record) && record.operation.payload.status !== undefined;
          outcomes.set(operationId, checkDeferredSnapshot || hasStatus
            ? { hotChangeId: matched.resultingHotChangeId, checkDeferredSnapshot }
            : null);
          acknowledged.push(record);
          continue;
        }

        const error = matched === undefined
          ? `Sync push did not acknowledge operation ${operationId}.`
          : `Sync push rejected operation ${operationId}: ${matched.error ?? "No reason provided"}`;
        outcomes.set(operationId, error);
        unresolvedOperationIds.add(operationId);
        firstUnresolvedError ??= error;
      }

      const changes = await settleOutboxBatch(input.workspaceId, outcomes, input, requireCurrentBatch);
      hasCanonicalReceipt ||= changes.didStoreCanonicalReceipt;
      syncFlags = mergeRemoteSyncFlags(syncFlags, {
        didChangeProgressHistory: acknowledged.some(isProgressReviewEventOperation),
        didChangeReviewSchedule: changes.didChangeReviewSchedule || acknowledged.some(isScheduleRelevantCardOutboxRecord),
        didApplyRemoteChanges: changes.didApplyRemoteChanges,
      });
      if (input.hasFailed()) return syncFlags;
      requireCurrentBatch();
      for (const record of acknowledged) {
        if (record.cardAdditionUserId === input.userId && isCardUpsertOutboxRecord(record)) {
          input.onCardAdditionAcknowledged?.(record.operation.payload.createdAt);
        }
      }
      if (changes.didApplyRemoteChanges || changes.didChangeReviewSchedule) {
        await input.publishCommittedHotChanges(input.workspaceId, changes);
      }
    } finally {
      identityBinding?.dispose();
    }
  }

  if (!input.hasFailed() && hasCanonicalReceipt) {
    syncFlags = mergeRemoteSyncFlags(syncFlags, await recoverAcknowledgedHotWrites(input));
  }
  if (firstUnresolvedError !== null) throw new Error(firstUnresolvedError);
  return syncFlags;
}
