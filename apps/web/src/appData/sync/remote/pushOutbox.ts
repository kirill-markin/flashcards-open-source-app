import { ApiError, bindSessionIdentitySignal, bootstrapPullSyncState, pushSyncOperations } from "../../../api";
import { webAppVersion } from "../../../clientIdentity";
import { settleOutboxBatch, type OutboxOperationOutcome } from "../../../localDb/cards/workspace/cardStatusSync";
import { isIndexedDbOpenRecoveryError } from "../../../localDb/core/indexedDbOpenRecovery";
import {
  claimOutboxPushBatch,
  isCardUpsertOutboxRecord,
  isReviewModeOperation,
  isScheduleRelevantCardOutboxRecord,
  recheckOutboxBatchAfterSessionRefusal,
  recordOutboxSessionRefusal,
  retireStaleDeferrals,
  type PersistedOutboxRecord,
} from "../../../localDb/sync/outbox";
import type { SyncPushResult } from "../../../types";
import { getErrorMessage } from "../../domain";
import { ensureReviewDeferralSnapshot, pullReviewDeferralSnapshot, recoverAcknowledgedHotWrites } from "./bootstrapHotState";
import {
  matchesReviewModeSyncIssue,
  publishReviewDeferralChanges,
  reportReviewModeSyncIssue,
  reviewModeErrorDetail,
  reviewModeSyncUnavailable,
} from "./hotSyncEntries";
import { createEmptyRemoteSyncFlags, mergeRemoteSyncFlags } from "./syncFlags";
import type { RemoteSyncFlags, ReviewModeSyncIssue, WorkspaceRemoteSyncInput } from "./types";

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
  const reportedIssues: Array<ReviewModeSyncIssue> = [];
  let deferralSnapshot: Awaited<ReturnType<typeof ensureReviewDeferralSnapshot>> | undefined;
  const retryGroups: Array<ReadonlySet<string>> = [];
  const duplicateDeferrals = new Map<string, string>();

  function reportIssues(...issues: ReadonlyArray<ReviewModeSyncIssue>): void {
    // Keep one example per failure reason, even when an outbox spans many batches and retries.
    const fresh = new Map<ReviewModeSyncIssue["kind"], Array<ReviewModeSyncIssue>>();
    for (const issue of issues) {
      if (reportedIssues.some((previous) => matchesReviewModeSyncIssue(previous, issue))) continue;
      reportedIssues.push(issue);
      const group = fresh.get(issue.kind) ?? [];
      group.push(issue);
      fresh.set(issue.kind, group);
    }
    for (const [first, ...related] of fresh.values()) reportReviewModeSyncIssue(input, first, ...related);
  }

  function requireCurrentSync(): void {
    input.signal.throwIfAborted();
    input.indexedDbOpenRecoveryState.throwIfFailed();
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
  }

  while (!input.hasFailed()) {
    const retryGroup = retryGroups.at(-1);
    const { batch, needsReviewModeCheck, rejectedPracticeError } = await claimOutboxPushBatch(
      input.workspaceId, 100, unresolvedOperationIds, input, {
        canClaimGuestDemoCleanup,
        canPushReviewModes: deferralSnapshot === "current" || deferralSnapshot === "hydrated",
        onlyOperationIds: retryGroup,
      }, requireCurrentSync,
    );
    let identityBinding: ReturnType<typeof bindSessionIdentitySignal> | undefined;
    let sentBatch = batch;
    let dispatchAttempt = 0;
    const releaseClaim = () => recordOutboxSessionRefusal(input.workspaceId, sentBatch, input);
    try {
      if (input.hasFailed()) return syncFlags;
      requireCurrentSync();
      if (rejectedPracticeError !== undefined) reportIssues({ kind: "practice_answer", reason: "saved", message: rejectedPracticeError });
      if (needsReviewModeCheck) {
        deferralSnapshot ??= await ensureReviewDeferralSnapshot(input);
        requireCurrentSync();
        if (deferralSnapshot === "unsupported") {
          const errors = new Map<string, string>();
          for (const { operationId } of batch) {
            unresolvedOperationIds.add(operationId);
            errors.set(operationId, reviewModeSyncUnavailable.message);
          }
          await settleOutboxBatch(input.workspaceId, errors, input, requireCurrentSync);
          reportIssues(reviewModeSyncUnavailable);
        }
        continue;
      }
      if (retryGroup !== undefined) retryGroups.pop();
      if (batch.length === 0) {
        if (retryGroup !== undefined) continue;
        break;
      }

      const needsRetryCheck = batch.some((record) =>
        record.guestDemoCleanupDispatched === "first_attempt" || isReviewModeOperation(record.operation));
      if (needsRetryCheck) identityBinding = bindSessionIdentitySignal(input.signal);
      const signal = identityBinding?.signal ?? input.signal;
      function requireCurrentBatch(): void {
        signal.throwIfAborted();
        requireCurrentSync();
      }
      const sessionRefusal = needsRetryCheck ? {
        onDispatch: (attempt: number): void => {
          requireCurrentBatch();
          dispatchAttempt = attempt;
        },
        recordRefusal: releaseClaim,
        prepareRetryOperations: async (): Promise<ReadonlyArray<PersistedOutboxRecord["operation"]>> => {
          requireCurrentBatch();
          dispatchAttempt = 0;
          sentBatch = await recheckOutboxBatchAfterSessionRefusal(input.workspaceId, sentBatch, input, requireCurrentBatch);
          requireCurrentBatch();
          return sentBatch.map((record) => record.operation);
        },
      } : undefined;

      let pushResult: SyncPushResult | null;
      try {
        pushResult = await pushSyncOperations(
          input.workspaceId, input.installationId, "web", webAppVersion,
          batch.map((record) => record.operation), signal, input.userId, sessionRefusal,
        );
      } catch (error) {
        const invalidInput = error instanceof ApiError && error.statusCode === 400 && error.code === "SYNC_INVALID_INPUT";
        // Only the first dispatch can prove the deletion never reached a write.
        if (invalidInput && dispatchAttempt === 1) await releaseClaim();
        if ((needsRetryCheck && dispatchAttempt === 0) || isIndexedDbOpenRecoveryError(error) || input.hasFailed()
          || (error instanceof ApiError && error.code === "SESSION_ACCOUNT_CHANGED")) throw error;
        requireCurrentBatch();
        const errorMessage = getErrorMessage(error);
        const hasReviewModes = sentBatch.some(({ operation }) => isReviewModeOperation(operation));
        if (invalidInput && (hasReviewModes || retryGroup !== undefined)) {
          if (deferralSnapshot === "current" && hasReviewModes) {
            // A cached snapshot may predate a downgrade. Only a fresh opt-in response can confirm support.
            const probe = await bootstrapPullSyncState(
              input.workspaceId, input.installationId, "web", webAppVersion, null, 1, false, signal, input.userId,
              "reviewDeferralsOnly",
            );
            requireCurrentBatch();
            deferralSnapshot = probe.reviewDeferralsIncluded === true ? "hydrated" : "unsupported";
            if (deferralSnapshot === "unsupported") continue;
          }
          if (sentBatch.length > 1) {
            // Reclaim each half from storage so a guarded deletion is rechecked before every definitive retry.
            const ids = sentBatch.map(({ operationId }) => operationId);
            const middle = Math.ceil(ids.length / 2);
            retryGroups.push(new Set(ids.slice(middle)), new Set(ids.slice(0, middle)));
          } else {
            const { operationId, operation } = sentBatch[0];
            unresolvedOperationIds.add(operationId);
            const message = isReviewModeOperation(operation) ? reviewModeErrorDetail(errorMessage) : errorMessage;
            await settleOutboxBatch(input.workspaceId, new Map([[operationId, message]]), input, requireCurrentBatch);
            if (isReviewModeOperation(operation)) reportIssues({ kind: operation.entityType, reason: "invalid_input", message });
            else firstUnresolvedError ??= errorMessage;
          }
          continue;
        }
        await settleOutboxBatch(
          input.workspaceId, new Map(sentBatch.map(({ operationId, operation }) => [
            operationId, isReviewModeOperation(operation) ? reviewModeErrorDetail(errorMessage) : errorMessage,
          ])), input, requireCurrentBatch,
        );
        throw error;
      }

      if (input.hasFailed()) return syncFlags;
      requireCurrentBatch();
      if (pushResult === null) continue;

      const resultsByOperationId = new Map(pushResult.operations.map((result) => [result.operationId, result]));
      const outcomes = new Map<string, OutboxOperationOutcome>();
      const acknowledged: Array<PersistedOutboxRecord> = [];
      const staleDeferrals = new Map<string, string>();
      let rejectedDeferral: string | undefined;
      const privateErrors: Array<ReviewModeSyncIssue> = [];
      for (const record of sentBatch) {
        const { operationId, operation } = record;
        const result = resultsByOperationId.get(operationId);
        const matched = result?.entityId === operation.entityId && result.entityType === operation.entityType ? result : undefined;
        if (operation.entityType === "review_deferral" && matched?.status === "duplicate") {
          // A duplicate may have been applied or ignored. Keep the optimistic hold until a scoped scan succeeds.
          duplicateDeferrals.set(operationId, operation.entityId);
          unresolvedOperationIds.add(operationId);
          continue;
        }
        if (operation.entityType === "review_deferral" && (matched?.status === "ignored" || matched?.status === "rejected")) {
          staleDeferrals.set(operationId, operation.entityId);
          if (matched.status === "rejected") {
            rejectedDeferral ??= `Sync push rejected operation ${operationId}: ${matched.error ?? "No reason provided"}`;
          }
          continue;
        }
        if (matched?.status === "applied" || matched?.status === "ignored" || matched?.status === "duplicate") {
          acknowledged.push(record);
          if (operation.entityType === "review_deferral" && matched.status === "applied" && matched.resultingHotChangeId !== null) {
            outcomes.set(operationId, { cardId: operation.entityId, appliedDeferralChangeId: matched.resultingHotChangeId });
            continue;
          }
          const checkDeferredSnapshot = matched.status !== "applied"
            && (isCardUpsertOutboxRecord(record) || operation.entityType === "deck");
          const hasStatus = isCardUpsertOutboxRecord(record) && record.operation.payload.status !== undefined;
          outcomes.set(operationId, checkDeferredSnapshot || hasStatus
            ? { hotChangeId: matched.resultingHotChangeId, checkDeferredSnapshot }
            : null);
          continue;
        }

        const error = matched === undefined
          ? `Sync push did not acknowledge operation ${operationId}.`
          : `Sync push rejected operation ${operationId}: ${matched.error ?? "No reason provided"}`;
        unresolvedOperationIds.add(operationId);
        if (isReviewModeOperation(operation)) {
          const message = reviewModeErrorDetail(error);
          outcomes.set(operationId, operation.entityType === "practice_answer" && matched?.status === "rejected"
            ? { rejectedPracticeError: message } : message);
          privateErrors.push({
            kind: operation.entityType, reason: matched === undefined ? "missing_receipt" : "rejected", message,
          });
        } else {
          outcomes.set(operationId, error);
          firstUnresolvedError ??= error;
        }
      }

      if (staleDeferrals.size > 0) {
        const removed = await retireStaleDeferrals(input.workspaceId, staleDeferrals, input, requireCurrentBatch);
        requireCurrentBatch();
        if (rejectedDeferral !== undefined) reportIssues({ kind: "review_deferral", reason: "rejected", message: rejectedDeferral });
        publishReviewDeferralChanges(input, removed);
      }
      const changes = await settleOutboxBatch(input.workspaceId, outcomes, input, requireCurrentBatch);
      requireCurrentBatch();
      publishReviewDeferralChanges(input, changes.changedDeferralCardIds);
      reportIssues(...privateErrors);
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
      if (dispatchAttempt === 0) await releaseClaim();
    }
  }

  if (!input.hasFailed() && hasCanonicalReceipt) {
    syncFlags = mergeRemoteSyncFlags(syncFlags, await recoverAcknowledgedHotWrites(input));
  }
  if (!input.hasFailed() && duplicateDeferrals.size > 0) {
    const status = await pullReviewDeferralSnapshot(input);
    requireCurrentSync();
    if (status === "unsupported") {
      reportIssues(reviewModeSyncUnavailable);
    } else {
      const removed = await retireStaleDeferrals(input.workspaceId, duplicateDeferrals, input, requireCurrentSync, status);
      publishReviewDeferralChanges(input, removed);
    }
  }
  if (firstUnresolvedError !== null) throw new Error(firstUnresolvedError);
  return syncFlags;
}
