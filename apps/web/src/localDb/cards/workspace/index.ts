import type {
  Card,
  ReviewEvent,
  SyncBootstrapEntry,
  SyncBootstrapPullResult,
  SyncChange,
  WorkspaceSchedulerSettings,
  WorkspaceTagsSummary,
} from "../../../types";
import { iterateAllCardTags } from "../tags";
import { loadActiveCardCountWithDatabase, putCardInTransaction, readNonDeletedStoredCard, requestStoredCard } from "../cards";
import {
  closeDatabaseAfter,
  closeDatabaseAfterWrite,
  type CanonicalCardStatus,
  type ContinueReadwriteRequest,
  type DatabaseStores,
  getFromStore,
  type HotSnapshotStamp,
  retryReadonlyOnLostCursor,
  runReadonly,
  runReadwrite,
  type StoredCard,
  type StoredDeck,
  type StoredMediaAsset,
  type StoredProgressReview,
  type WorkspaceSettingsRecord,
  type WorkspaceSyncStateRecord,
} from "../../core/database";
import { putDeckInTransaction } from "../decks";
import {
  afterReviewModeMutationsInTransaction,
  putReviewDeferralSnapshotInTransaction,
  requestReviewDeferralSnapshot,
  type ReviewDeferralSnapshot,
  reviewModeScope,
  upsertReviewDeferralsInTransaction,
} from "../../reviews/reviewModes";
import { putMediaAssetInTransaction } from "../../mediaAssets";
import { doesCardMutationAffectReviewSchedule, isCardEligibleForReview, normalizeTag, normalizeTagKey } from "../../../appData/domain";
import { deriveDueAtMillis } from "../../../appData/domain/dueAt";
import {
  forgetDeferralSnapshotInTransaction, isPendingCardInactivation, requestWorkspaceOutboxRecords, type PersistedOutboxRecord,
} from "../../sync/outbox";
import { updateReviewHistory } from "../../progress/dailyCounts";
import { replicatedReviewProvenance } from "../../progress/effectiveHistory";
import { indexPendingStudySchedules } from "../../reviews/studyState";
import { applyStudyPage, resetStudyCursor, StudySyncChangedError, type StudyPullUpdate } from "../../sync/studySync";
import { runSyncCacheWrite, type SyncCacheOwner } from "../../sync/cloudSettings";
import {
  canonicalCardStatus,
  indexPendingCardWrites,
  overlayPendingCardStatus,
  overlayPendingCardWrites,
  reconcileDeferralRecovery,
  reconcileMissingCardStatusReceipts,
  reconcilePendingCardWrites,
  visibleCardStatus,
  type CanonicalReceiptRecovery,
  type CardStatusChanges,
  type CardStatusReceiptRecovery,
} from "./cardStatusSync";

type HotSyncStateUpdate = Readonly<{
  lastAppliedHotChangeId: number;
  observedHotChangeId?: number;
  markHotStateHydrated: boolean;
  advanceCursor?: false;
  owner?: SyncCacheOwner;
  reviewDeferralSnapshot?: "complete" | "unsupported";
  study?: StudyPullUpdate;
  bootstrapStudyGeneration?: number;
  deferralGeneration?: number;
  expiredCursorRecovery?: CardStatusReceiptRecovery | "resume";
}>;

type ReviewHistorySyncStateUpdate = Readonly<{
  afterReviewSequenceId?: number;
  lastAppliedReviewSequenceId: number;
  markReviewHistoryHydrated: boolean;
  owner?: SyncCacheOwner;
}>;

type SyncWriteStamp = Readonly<{
  lastOperationId: string;
  clientUpdatedAt: string;
  status?: StoredCard["status"];
  deletedAt?: string | null;
  metadata?: StoredCard["metadata"];
}>;

type StoredHotSnapshot = SyncWriteStamp & HotSnapshotStamp & Readonly<{ updatedAt: string }>;

function compareTagSummaries(
  leftTag: Readonly<{ tag: string; cardsCount: number }>,
  rightTag: Readonly<{ tag: string; cardsCount: number }>,
): number {
  if (leftTag.cardsCount !== rightTag.cardsCount) {
    return rightTag.cardsCount - leftTag.cardsCount;
  }

  return leftTag.tag.localeCompare(rightTag.tag, undefined, { sensitivity: "base" });
}

function buildWorkspaceSyncStateRecord(
  workspaceId: string,
  currentRecord: WorkspaceSyncStateRecord | undefined,
  input: Readonly<{
    lastAppliedHotChangeId: number;
    lastAppliedReviewSequenceId: number;
    hasHydratedHotState: boolean;
    hasHydratedReviewHistory: boolean;
  }>,
): WorkspaceSyncStateRecord {
  return {
    workspaceId,
    lastAppliedHotChangeId: input.lastAppliedHotChangeId,
    lastAppliedReviewSequenceId: input.lastAppliedReviewSequenceId,
    hasHydratedHotState: input.hasHydratedHotState,
    hasHydratedCardStatuses: currentRecord?.hasHydratedCardStatuses ?? false,
    hasHydratedReviewHistory: input.hasHydratedReviewHistory,
    hotStateHydratedAt: input.hasHydratedHotState
      ? currentRecord?.hotStateHydratedAt ?? new Date().toISOString()
      : null,
    reviewHistoryHydratedAt: input.hasHydratedReviewHistory
      ? currentRecord?.reviewHistoryHydratedAt ?? new Date().toISOString()
      : null,
    updatedAt: new Date().toISOString(),
  };
}

function buildHotSyncStateRecord(
  workspaceId: string,
  currentRecord: WorkspaceSyncStateRecord | undefined,
  syncStateUpdate: HotSyncStateUpdate,
): WorkspaceSyncStateRecord {
  const nextRecord = buildWorkspaceSyncStateRecord(workspaceId, currentRecord, {
    lastAppliedHotChangeId: syncStateUpdate.lastAppliedHotChangeId,
    lastAppliedReviewSequenceId: currentRecord?.lastAppliedReviewSequenceId ?? 0,
    hasHydratedHotState: (currentRecord?.hasHydratedHotState ?? false) || syncStateUpdate.markHotStateHydrated,
    hasHydratedReviewHistory: currentRecord?.hasHydratedReviewHistory ?? false,
  });
  return syncStateUpdate.markHotStateHydrated ? { ...nextRecord, hasHydratedCardStatuses: true } : nextRecord;
}

function buildReviewHistorySyncStateRecord(
  workspaceId: string,
  currentRecord: WorkspaceSyncStateRecord | undefined,
  syncStateUpdate: ReviewHistorySyncStateUpdate,
): WorkspaceSyncStateRecord {
  return buildWorkspaceSyncStateRecord(workspaceId, currentRecord, {
    lastAppliedHotChangeId: currentRecord?.lastAppliedHotChangeId ?? 0,
    lastAppliedReviewSequenceId: syncStateUpdate.lastAppliedReviewSequenceId,
    hasHydratedHotState: currentRecord?.hasHydratedHotState ?? false,
    hasHydratedReviewHistory: (currentRecord?.hasHydratedReviewHistory ?? false) || syncStateUpdate.markReviewHistoryHydrated,
  });
}

function putWorkspaceSettingsInTransaction(
  transaction: IDBTransaction,
  workspaceId: string,
  settings: WorkspaceSchedulerSettings,
  lastSyncHotChangeId: number | undefined,
): void {
  transaction.objectStore("workspaceSettings").put({
    workspaceId,
    settings,
    lastSyncHotChangeId,
  } satisfies WorkspaceSettingsRecord);
}

function putWorkspaceSyncStateInTransaction(
  transaction: IDBTransaction,
  nextRecord: WorkspaceSyncStateRecord,
): void {
  transaction.objectStore("workspaceSyncState").put(nextRecord);
}

function createReviewSyncStoreNames(): ReadonlyArray<DatabaseStores> {
  return ["reviewEvents", "workspaceSyncState", "meta", "studyCancellations", "progressDailyCounts"];
}

export async function loadWorkspaceSettings(workspaceId: string): Promise<WorkspaceSchedulerSettings | null> {
  const workspaceSettingsRecord = await closeDatabaseAfter((database) => getFromStore<WorkspaceSettingsRecord>(database, "workspaceSettings", workspaceId));
  return workspaceSettingsRecord?.settings ?? null;
}

export async function loadWorkspaceSyncState(workspaceId: string): Promise<WorkspaceSyncStateRecord | null> {
  const syncState = await closeDatabaseAfter((database) => getFromStore<WorkspaceSyncStateRecord>(database, "workspaceSyncState", workspaceId));
  return syncState ?? null;
}

export async function loadLastAppliedHotChangeId(workspaceId: string): Promise<number> {
  return (await loadWorkspaceSyncState(workspaceId))?.lastAppliedHotChangeId ?? 0;
}

export async function loadLastAppliedReviewSequenceId(workspaceId: string): Promise<number> {
  return (await loadWorkspaceSyncState(workspaceId))?.lastAppliedReviewSequenceId ?? 0;
}

export async function hasHydratedHotState(workspaceId: string): Promise<boolean> {
  return (await loadWorkspaceSyncState(workspaceId))?.hasHydratedHotState ?? false;
}

export async function loadReviewDeferralSnapshot(workspaceId: string, owner: SyncCacheOwner): Promise<ReviewDeferralSnapshot | undefined> {
  const scope = reviewModeScope(workspaceId, owner);
  return closeDatabaseAfter((database) => runReadonly(database, "meta", (store) =>
    requestReviewDeferralSnapshot(store.transaction, scope)));
}

export async function hasReviewDeferralSnapshot(workspaceId: string, owner: SyncCacheOwner): Promise<boolean> {
  return (await loadReviewDeferralSnapshot(workspaceId, owner))?.bootstrapHotChangeId != null;
}

export async function hasHydratedReviewHistory(workspaceId: string): Promise<boolean> {
  return (await loadWorkspaceSyncState(workspaceId))?.hasHydratedReviewHistory ?? false;
}

export async function loadWorkspaceTagsSummary(workspaceId: string): Promise<WorkspaceTagsSummary> {
  return retryReadonlyOnLostCursor("workspace_tags_summary", async (database) => {
    const tagStatsByKey = new Map<string, Readonly<{
      tag: string;
      cardIds: Set<string>;
    }>>();
    await iterateAllCardTags(database, workspaceId, (record) => {
      const tagKey = normalizeTagKey(record.tag);
      if (tagKey === "") {
        return true;
      }

      const currentTagStats = tagStatsByKey.get(tagKey);
      if (currentTagStats === undefined) {
        tagStatsByKey.set(tagKey, {
          tag: normalizeTag(record.tag),
          cardIds: new Set([record.cardId]),
        });
      } else {
        currentTagStats.cardIds.add(record.cardId);
      }
      return true;
    });

    return {
      tags: [...tagStatsByKey.values()]
        .map((tagStats) => ({
          tag: tagStats.tag,
          cardsCount: tagStats.cardIds.size,
        }))
        .sort(compareTagSummaries),
      totalCards: await loadActiveCardCountWithDatabase(database, workspaceId),
    };
  });
}

function requestStoredHotSnapshot(
  transaction: IDBTransaction,
  workspaceId: string,
  entry: Exclude<SyncBootstrapEntry, { entityType: "card" | "review_deferral" }>,
): IDBRequest {
  if (entry.entityType === "deck") {
    return transaction.objectStore("decks").get([workspaceId, entry.payload.deckId]);
  }

  if (entry.entityType === "media_asset") {
    return transaction.objectStore("mediaAssets").get([workspaceId, entry.payload.mediaAssetId]);
  }

  return transaction.objectStore("workspaceSettings").get(workspaceId);
}

function readStoredHotSnapshot(
  entry: Exclude<SyncBootstrapEntry, { entityType: "card" | "review_deferral" }>,
  storedRecord: IDBRequest["result"],
): StoredHotSnapshot | null {
  if (entry.entityType === "workspace_scheduler_settings") {
    const record = storedRecord as WorkspaceSettingsRecord | undefined;
    return record === undefined ? null : { ...record.settings, lastSyncHotChangeId: record.lastSyncHotChangeId };
  }
  return (storedRecord as StoredDeck | StoredMediaAsset | undefined) ?? null;
}

function didChangeSyncWriteStamp(stored: SyncWriteStamp | null, next: SyncWriteStamp): boolean {
  return stored === null || stored.lastOperationId !== next.lastOperationId
    || stored.clientUpdatedAt !== next.clientUpdatedAt || stored.status !== next.status || stored.deletedAt !== next.deletedAt
    || stored.metadata?.maintenanceRevision !== next.metadata?.maintenanceRevision;
}

function sameStudyPresentation(previous: Card, next: Card): boolean {
  return previous.frontText === next.frontText && previous.backText === next.backText
    && previous.cardType === next.cardType && previous.createdAt === next.createdAt
    && previous.deletedAt === next.deletedAt && previous.status === next.status
    && JSON.stringify(previous.tags) === JSON.stringify(next.tags)
    && previous.metadata.creationKind === next.metadata.creationKind
    && JSON.stringify(previous.metadata.source) === JSON.stringify(next.metadata.source)
    && JSON.stringify(previous.metadata.onboardingDemo) === JSON.stringify(next.metadata.onboardingDemo);
}

function applyReviewDeferralEntry(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  workspaceId: string,
  owner: SyncCacheOwner | undefined,
  entry: Extract<SyncBootstrapEntry, { entityType: "review_deferral" }>,
  lastSyncHotChangeId: number,
  now: number,
  invalidatedOperations: ReadonlyMap<string, string>,
  onChange: (cardId: string) => void,
): void {
  const { payload } = entry;
  if (owner === undefined || payload.workspaceId !== workspaceId || payload.deferralId !== entry.entityId) {
    throw new Error(`Invalid owner, workspace or opaque ID for review deferral ${entry.entityId}`);
  }
  // Only suppress the hold actually cleared locally. Another device may already have reactivated and deferred the card.
  if (payload.deletedAt === null && invalidatedOperations.get(payload.lastOperationId) === payload.cardId) return;
  const scope = reviewModeScope(workspaceId, owner);
  upsertReviewDeferralsInTransaction(transaction, next, scope, [{ ...payload, lastSyncHotChangeId }], {
    owner,
    onApplied: (stored, current) => {
      const wasActive = (stored?.activeUntilMillis ?? 0) > now;
      const isActive = (current.activeUntilMillis ?? 0) > now;
      if (wasActive !== isActive || (isActive && (stored?.activeUntilMillis !== current.activeUntilMillis
          || stored.maintenanceRevision !== current.maintenanceRevision
          || deriveDueAtMillis(stored.fsrsLastReviewedAt) !== deriveDueAtMillis(current.fsrsLastReviewedAt)))) {
        onChange(current.cardId);
      }
    },
  });
}

export async function applyHotSyncPage(
  workspaceId: string,
  entries: ReadonlyArray<SyncBootstrapEntry | SyncChange>,
  syncStateUpdate: HotSyncStateUpdate,
): Promise<Readonly<{
  didApplyRemoteChanges: boolean;
  didChangeReviewSchedule: boolean;
  appliedEntries: ReadonlyArray<SyncBootstrapEntry>;
  changedDeferralCardIds: ReadonlyArray<string>;
  didChangeStudy: boolean;
  cardStatusChanges: CardStatusChanges;
}>> {
  return closeDatabaseAfter(async (database) => {
    let didApplyRemoteChanges = false;
    let didChangeReviewSchedule = false;
    const appliedEntries: Array<SyncBootstrapEntry> = [];
    const changedDeferralCardIds = new Set<string>();
    const now = Date.now();
    let didChangeStudy = false;
    let didChangeCardStatus = false;
    let didReconcileStatusSchedule = false;
    const observedHotChangeId = syncStateUpdate.observedHotChangeId ?? syncStateUpdate.lastAppliedHotChangeId;
    const { expiredCursorRecovery } = syncStateUpdate;
    const recoveryReceipts = expiredCursorRecovery === "resume" ? undefined : expiredCursorRecovery;
    await runSyncCacheWrite(database,
      ["cards", "cardTags", "decks", "mediaAssets", "workspaceSettings", "outbox", "workspaceSyncState", "reviewDeferrals",
        "studyState", "studyCancellations", "reviewEvents", "progressDailyCounts"],
      syncStateUpdate.owner, (transaction, continueRequest) => {
      if (syncStateUpdate.owner) {
        const scope = reviewModeScope(workspaceId, syncStateUpdate.owner);
        if (syncStateUpdate.markHotStateHydrated) {
          resetStudyCursor(transaction, continueRequest, scope, syncStateUpdate.bootstrapStudyGeneration ?? 0);
        }
        if (syncStateUpdate.study) {
          applyStudyPage(transaction, continueRequest, scope, syncStateUpdate.study, () => { didChangeStudy = true; });
        }
      }
      function entryObservation(entry: SyncBootstrapEntry | SyncChange): number {
        return syncStateUpdate.observedHotChangeId ?? ("changeId" in entry ? entry.changeId : observedHotChangeId);
      }

      function applyEntries(
        pageEntries: ReadonlyArray<SyncBootstrapEntry | SyncChange>,
        missingReceipts: ReadonlyArray<readonly [string, ReadonlySet<string>]>,
      ): void {
        const cards = transaction.objectStore("cards");
        const outbox = transaction.objectStore("outbox");
        const cardEntries = pageEntries.filter((entry) => entry.entityType === "card");
        const deferrals = pageEntries.filter((entry) => entry.entityType === "review_deferral");
        const appliedCardIds = new Set<string>();
        function onReleased(cardId: string): void {
          didChangeStudy = true;
          changedDeferralCardIds.add(cardId);
        }
        function reconcilePage(): void {
          if (!syncStateUpdate.owner) return;
          const scope = reviewModeScope(workspaceId, syncStateUpdate.owner);
          if (syncStateUpdate.reviewDeferralSnapshot === "complete") {
            reconcileDeferralRecovery(transaction, continueRequest, scope, {
              kind: "snapshot", onReleased,
              studyGeneration: syncStateUpdate.markHotStateHydrated ? undefined : syncStateUpdate.bootstrapStudyGeneration,
            });
            return;
          }
          if (syncStateUpdate.deferralGeneration !== undefined || syncStateUpdate.reviewDeferralSnapshot === "unsupported"
            || syncStateUpdate.study?.final === false) return;
          const holdOperations = new Map(deferrals.map(({ payload }) => [payload.cardId, payload.lastOperationId]));
          const observation = { kind: "page", cardIds: appliedCardIds, holdOperations, onReleased } as const;
          if (syncStateUpdate.study?.final) {
            // The matching card can be on an earlier page, even when the last page is empty.
            continueRequest(requestReviewDeferralSnapshot(transaction, scope), (snapshot) => {
              reconcileDeferralRecovery(transaction, continueRequest, scope,
                snapshot?.bootstrapHotChangeId != null ? { kind: "snapshot", onReleased } : observation);
            });
          } else if (cardEntries.length || deferrals.length) {
            reconcileDeferralRecovery(transaction, continueRequest, scope, observation);
          }
        }
        if (cardEntries.length !== 0 || deferrals.length !== 0 || missingReceipts.length !== 0) {
          continueRequest(requestWorkspaceOutboxRecords(outbox, workspaceId), (records) => {
            const ownerKey = syncStateUpdate.owner && reviewModeScope(workspaceId, syncStateUpdate.owner).ownerKey;
            const invalidatedOperations = new Map<string, string>();
            for (const record of records) {
              const previous = record.previousDeferral;
              if (previous && previous.ownerKey === ownerKey && isPendingCardInactivation(record)) {
                invalidatedOperations.set(previous.lastOperationId, previous.cardId);
              }
            }
            for (const entry of deferrals) {
              applyReviewDeferralEntry(transaction, continueRequest, workspaceId, syncStateUpdate.owner, entry,
                entryObservation(entry), now, invalidatedOperations, (cardId) => changedDeferralCardIds.add(cardId));
            }
            const schedules = indexPendingStudySchedules(records, syncStateUpdate.owner);
            const grades = new Map(records.filter((row) => row.studyAcknowledged && row.reviewModeOwnerKey === ownerKey
              && row.studyEntry?.payload.kind === "review_rating").map((row) => [row.studyCardId, row]));
            const pendingGradeUndos = new Set(records.filter((row) => !row.studyAcknowledged && row.reviewModeOwnerKey === ownerKey
              && row.studyEntry?.payload.kind === "review_rating" && row.operation.entityType === "study_undo")
              .map((row) => row.operation.entityId));
            const writesByCardId = indexPendingCardWrites(records);
            for (const entry of cardEntries) {
              const remote = entry.payload;
              const incoming = canonicalCardStatus(remote, entryObservation(entry));
              continueRequest(requestStoredCard(cards, workspaceId, remote.cardId), (stored) => {
                const previousStatus = stored?.canonicalStatus;
                if ((previousStatus?.snapshotHotChangeId ?? -1) > incoming.hotChangeId) return;
                // Status hydration can see a newer snapshot while the hot cursor still owes the card's other fields.
                const canonicalStatus = previousStatus !== undefined && previousStatus.hotChangeId > incoming.hotChangeId
                  ? previousStatus : incoming;
                const canonical = { ...canonicalStatus, snapshotHotChangeId: incoming.hotChangeId };
                const writes = writesByCardId.get(remote.cardId) ?? [];
                const preservePendingSnapshots = expiredCursorRecovery !== undefined
                  || writes.some((write) => write.recoverySnapshotPending || write.requiresStudySupport || write.operation.contentOnly);
                const pending = reconcilePendingCardWrites(
                  outbox, writes, canonical, recoveryReceipts?.get(remote.cardId), preservePendingSnapshots, incoming.hotChangeId,
                );
                const visible = preservePendingSnapshots
                  ? overlayPendingCardWrites(remote, stored, canonical, pending)
                  : overlayPendingCardStatus(remote, canonical, pending.latestStatusWrite);
                const next = { ...visible, ...schedules.get(remote.cardId) };
                const previous = readNonDeletedStoredCard(stored);
                const didChangeSchedule = doesCardMutationAffectReviewSchedule(previous, next);
                const grade = grades.get(remote.cardId);
                // A reset of a new card can preserve lastOperationId while advancing its maintenance revision.
                const studyEcho = grade !== undefined && "changeId" in entry && entry.changeId === grade.studyHotChangeId;
                const didChangeStatus = stored !== undefined && (stored.status ?? "active") !== next.status;
                const didChangeEligibility = stored !== undefined
                  && isCardEligibleForReview(stored) !== isCardEligibleForReview(next);
                const didChangeStamp = studyEcho && previous !== null
                  ? didChangeSchedule || !sameStudyPresentation(previous, next)
                  : didChangeSyncWriteStamp(stored ?? null, next);
                didChangeReviewSchedule ||= didChangeSchedule || pending.didChangeReviewSchedule;
                didApplyRemoteChanges ||= didChangeStamp;
                didChangeCardStatus ||= didChangeStatus || didChangeEligibility || (pending.didRetireStatusReceipt && didChangeStamp);
                didReconcileStatusSchedule ||= pending.didChangeReviewSchedule || didChangeEligibility
                  || (didChangeStatus && didChangeSchedule);
                let undoEcho: CanonicalCardStatus["undoEcho"];
                if (studyEcho && !didChangeStamp && previous && ownerKey) {
                  const targetActionId = grade.operation.entityId;
                  const undo = grade.operation.entityType === "study_undo";
                  if (undo ? !schedules.has(remote.cardId) : pendingGradeUndos.has(targetActionId)) {
                    const revision = previous.metadata.maintenanceRevision ?? 0;
                    const first = previousStatus?.undoEcho;
                    const prior = undo && first?.ownerKey === ownerKey && first.targetActionId === targetActionId
                      && first.revision === revision ? first.presentations : [];
                    undoEcho = {
                      ownerKey, targetActionId, revision: next.metadata.maintenanceRevision ?? 0,
                      presentations: [...prior, { operationId: previous.lastOperationId, revision }],
                    };
                  }
                }
                appliedCardIds.add(remote.cardId);
                putCardInTransaction(transaction, workspaceId, next, next.status, { ...canonical, undoEcho }, continueRequest);
                appliedEntries.push(entry);
              });
            }

            for (const [cardId, receiptIds] of missingReceipts) {
              const writes = writesByCardId.get(cardId) ?? [];
              if (!writes.some((write) => receiptIds.has(write.operationId))) continue;
              continueRequest(requestStoredCard(cards, workspaceId, cardId), (stored) => {
                if ((stored?.canonicalStatus?.hotChangeId ?? -1) > syncStateUpdate.lastAppliedHotChangeId) return;
                const changes = reconcileMissingCardStatusReceipts(transaction, workspaceId, cardId, stored, writes, receiptIds);
                didChangeReviewSchedule ||= changes.didChangeReviewSchedule;
                didApplyRemoteChanges ||= changes.didApplyRemoteChanges;
                didReconcileStatusSchedule ||= changes.didChangeReviewSchedule;
                didChangeCardStatus ||= changes.didApplyRemoteChanges;
              });
            }
            afterReviewModeMutationsInTransaction(transaction, reconcilePage);
          });
        } else {
          reconcilePage();
        }

        for (const entry of pageEntries) {
          if (entry.entityType === "card" || entry.entityType === "review_deferral") continue;
          const lastSyncHotChangeId = entryObservation(entry);
          continueRequest(requestStoredHotSnapshot(transaction, workspaceId, entry), (storedRecord) => {
            const stored = readStoredHotSnapshot(entry, storedRecord);
            if ((stored?.lastSyncHotChangeId ?? -1) > lastSyncHotChangeId) return;
            // Upload completion can write a server asset directly while a sync page is in flight.
            if (entry.entityType === "media_asset" && stored !== null && stored.lastSyncHotChangeId === undefined
              && stored.updatedAt > entry.payload.updatedAt) return;

            function putEntry(): void {
              if (entry.entityType === "deck") {
                if (entry.payload.workspaceId !== workspaceId) {
                  throw new Error(`Deck sync payload workspace mismatch: ${entry.payload.workspaceId}`);
                }
                putDeckInTransaction(transaction, { ...entry.payload, lastSyncHotChangeId });
              } else if (entry.entityType === "media_asset") {
                if (entry.payload.workspaceId !== workspaceId) {
                  throw new Error(`Media asset sync payload workspace mismatch: ${entry.payload.workspaceId}`);
                }
                putMediaAssetInTransaction(transaction, { ...entry.payload, lastSyncHotChangeId });
              } else if (entry.entityType === "workspace_scheduler_settings") {
                putWorkspaceSettingsInTransaction(transaction, workspaceId, entry.payload, lastSyncHotChangeId);
              }
              didApplyRemoteChanges ||= didChangeSyncWriteStamp(stored, entry.payload);
              appliedEntries.push(entry);
            }

            if (entry.entityType === "deck" && stored !== null && stored.lastOperationId !== entry.payload.lastOperationId) {
              const request = outbox.get([workspaceId, stored.lastOperationId]) as IDBRequest<PersistedOutboxRecord | undefined>;
              continueRequest(request, (pending) => {
                if (pending !== undefined && pending.statusReceipt === undefined
                  && (expiredCursorRecovery !== undefined || pending.recoverySnapshotPending === true)) {
                  if (pending.recoverySnapshotPending !== true) outbox.put({ ...pending, recoverySnapshotPending: true });
                } else {
                  putEntry();
                }
              });
            } else {
              putEntry();
            }
          });
        }
      }

      const syncState = transaction.objectStore("workspaceSyncState");
      continueRequest(syncState.get(workspaceId) as IDBRequest<WorkspaceSyncStateRecord | undefined>, (current) => {
        const lastApplied = current?.lastAppliedHotChangeId ?? 0;
        if (syncStateUpdate.reviewDeferralSnapshot !== undefined) {
          if (syncStateUpdate.owner === undefined) throw new Error("A deferral snapshot requires a verified owner");
          const scope = reviewModeScope(workspaceId, syncStateUpdate.owner);
          if (syncStateUpdate.reviewDeferralSnapshot === "complete") {
            continueRequest(requestReviewDeferralSnapshot(transaction, scope), (snapshot) => {
              const generation = snapshot?.generation ?? 0;
              if (syncStateUpdate.deferralGeneration !== undefined && syncStateUpdate.deferralGeneration !== generation) {
                throw new StudySyncChangedError(`Review deferral snapshot superseded for workspace ${workspaceId}. Retry sync.`);
              }
              putReviewDeferralSnapshotInTransaction(transaction, scope, {
                bootstrapHotChangeId: syncStateUpdate.lastAppliedHotChangeId, generation,
              });
            });
          } else {
            forgetDeferralSnapshotInTransaction(transaction, continueRequest, scope);
          }
        }
        const pageEntries = entries.filter((entry) => "changeId" in entry
          ? entry.changeId > lastApplied
          : entry.entityType === "review_deferral" || current?.hasHydratedHotState !== true || observedHotChangeId >= lastApplied);
        if (recoveryReceipts !== undefined && recoveryReceipts.size > 0
          && syncStateUpdate.markHotStateHydrated && lastApplied <= syncStateUpdate.lastAppliedHotChangeId) {
          const presentCardIds = new Set(entries.filter((entry) => entry.entityType === "card").map((entry) => entry.entityId));
          applyEntries(pageEntries, [...recoveryReceipts].filter(([cardId]) => !presentCardIds.has(cardId)));
        } else {
          applyEntries(pageEntries, []);
        }
        if (syncStateUpdate.advanceCursor === false) return;
        putWorkspaceSyncStateInTransaction(transaction, buildHotSyncStateRecord(workspaceId, current, {
          ...syncStateUpdate,
          lastAppliedHotChangeId: Math.max(lastApplied, syncStateUpdate.lastAppliedHotChangeId),
        }));
      });
    });
    return {
      didApplyRemoteChanges, didChangeReviewSchedule,
      appliedEntries, didChangeStudy, changedDeferralCardIds: [...changedDeferralCardIds],
      cardStatusChanges: { didApplyRemoteChanges: didChangeCardStatus, didChangeReviewSchedule: didReconcileStatusSchedule },
    };
  });
}

export async function applyCanonicalHydrationPage(
  workspaceId: string,
  page: Pick<SyncBootstrapPullResult, "entries" | "bootstrapHotChangeId" | "observedHotChangeId" | "hasMore">,
  recoveryReceipts: CanonicalReceiptRecovery | null,
  owner: SyncCacheOwner,
): Promise<CardStatusChanges> {
  const observedHotChangeId = page.observedHotChangeId ?? page.bootstrapHotChangeId;
  return closeDatabaseAfter(async (database) => {
    let didApplyRemoteChanges = false;
    let didChangeReviewSchedule = false;
    await runSyncCacheWrite(database, [
      "cards", "cardTags", "decks", "outbox", "workspaceSyncState", "studyState", "reviewDeferrals",
    ], owner, (transaction, continueRequest) => {
      const cards = transaction.objectStore("cards");
      const outbox = transaction.objectStore("outbox");
      const cardsById = new Map(page.entries.filter((entry) => entry.entityType === "card")
        .map(({ payload }) => [payload.cardId, payload]));
      const cardIds = recoveryReceipts === null
        ? [...cardsById.keys()]
        : [...recoveryReceipts.cards.keys()].filter((cardId) => !page.hasMore || cardsById.has(cardId));
      const decksById = new Map(page.entries.filter((entry) => entry.entityType === "deck")
        .map(({ payload }) => [payload.deckId, payload]));
      const deckIds = recoveryReceipts === null ? []
        : [...recoveryReceipts.decks.keys()].filter((deckId) => !page.hasMore || decksById.has(deckId));

      if (cardIds.length !== 0 || deckIds.length !== 0) {
        continueRequest(requestWorkspaceOutboxRecords(outbox, workspaceId), (records) => {
          const schedules = indexPendingStudySchedules(records, owner);
          const writesByCardId = indexPendingCardWrites(records);
          for (const deckId of deckIds) {
            const receiptIds = recoveryReceipts?.decks.get(deckId);
            const receipts = records.filter((record) => record.statusReceipt?.snapshot === true
              && receiptIds?.has(record.operationId));
            if (receipts.length === 0) continue;
            const remote = decksById.get(deckId);
            const decks = transaction.objectStore("decks");
            continueRequest(decks.get([workspaceId, deckId]) as IDBRequest<StoredDeck | undefined>, (stored) => {
              const observation = remote === undefined ? page.bootstrapHotChangeId : observedHotChangeId;
              if ((stored?.lastSyncHotChangeId ?? -1) > observation) return;
              for (const receipt of receipts) outbox.delete([workspaceId, receipt.operationId]);
              const pending = records.find((record) => record.operationId === stored?.lastOperationId
                && record.operation.entityType === "deck" && record.statusReceipt === undefined);
              if (pending !== undefined) {
                if (pending.recoverySnapshotPending !== true) outbox.put({ ...pending, recoverySnapshotPending: true });
              } else if (remote === undefined) {
                if (stored === undefined) return;
                decks.delete([workspaceId, deckId]);
                didApplyRemoteChanges ||= stored.deletedAt === null;
              } else {
                if (remote.workspaceId !== workspaceId) {
                  throw new Error(`Deck sync payload workspace mismatch: ${remote.workspaceId}`);
                }
                putDeckInTransaction(transaction, { ...remote, lastSyncHotChangeId: observedHotChangeId });
                didApplyRemoteChanges ||= didChangeSyncWriteStamp(stored ?? null, remote);
              }
            });
          }

          const appliedCardIds = new Set<string>();
          for (const cardId of cardIds) {
            const writes = writesByCardId.get(cardId) ?? [];
            const receiptIds = recoveryReceipts?.cards.get(cardId);
            const remote = cardsById.get(cardId);
            if (receiptIds !== undefined && !writes.some((write) => receiptIds.has(write.operationId))) continue;
            continueRequest(requestStoredCard(cards, workspaceId, cardId), (stored) => {
              const priorCanonical = stored?.canonicalStatus;
              if (remote === undefined && receiptIds !== undefined
                && (priorCanonical?.hotChangeId ?? -1) <= page.bootstrapHotChangeId) {
                const changes = reconcileMissingCardStatusReceipts(transaction, workspaceId, cardId, stored, writes, receiptIds);
                didApplyRemoteChanges ||= changes.didApplyRemoteChanges;
                didChangeReviewSchedule ||= changes.didChangeReviewSchedule;
                return;
              }
              const canonical: CanonicalCardStatus | undefined = remote === undefined
                || (priorCanonical?.hotChangeId ?? -1) > observedHotChangeId
                ? priorCanonical
                : { ...canonicalCardStatus(remote, observedHotChangeId), snapshotHotChangeId: priorCanonical?.snapshotHotChangeId };
              const hasFreshSnapshot = remote !== undefined && (priorCanonical?.hotChangeId ?? -1) <= observedHotChangeId;
              const preservePendingSnapshots = writes.some((write) => write.recoverySnapshotPending === true || write.operation.contentOnly === true)
                || writes.some((write) => write.statusReceipt?.snapshot === true && receiptIds?.has(write.operationId));
              const settledReceiptIds = hasFreshSnapshot ? receiptIds : new Set(writes
                .filter((write) => write.statusReceipt?.snapshot !== true && receiptIds?.has(write.operationId))
                .map((write) => write.operationId));
              const pending = reconcilePendingCardWrites(
                outbox, writes, canonical, settledReceiptIds, preservePendingSnapshots,
              );
              didChangeReviewSchedule ||= pending.didChangeReviewSchedule;
              if (stored === undefined || canonical === undefined) return;
              const status = visibleCardStatus(canonical, pending.latestStatusWrite);
              const previous = readNonDeletedStoredCard(stored);
              if (remote !== undefined && hasFreshSnapshot && pending.didRetireStatusReceipt
                && (preservePendingSnapshots || pending.remainingRecords.every(({ operation }) => operation.statusOnly === true))) {
                const next = { ...overlayPendingCardWrites(remote, stored, canonical, pending), ...schedules.get(cardId) };
                appliedCardIds.add(cardId);
                putCardInTransaction(transaction, workspaceId, next, next.status,
                  { ...canonical, snapshotHotChangeId: observedHotChangeId }, continueRequest);
                didApplyRemoteChanges ||= didChangeSyncWriteStamp(stored, next);
                didChangeReviewSchedule ||= doesCardMutationAffectReviewSchedule(previous, next);
              } else if (previous !== null && canonical.deletedAt !== null) {
                putCardInTransaction(transaction, workspaceId, { ...previous, deletedAt: canonical.deletedAt },
                  canonical.status, canonical, continueRequest);
                didApplyRemoteChanges = true;
                didChangeReviewSchedule ||= isCardEligibleForReview(previous);
              } else {
                cards.put({ ...stored, status, canonicalStatus: canonical });
                const didChangeVisibleStatus = previous !== null && previous.status !== status;
                didApplyRemoteChanges ||= didChangeVisibleStatus;
                didChangeReviewSchedule ||= didChangeVisibleStatus;
              }
            });
          }
          if (recoveryReceipts !== null && cardIds.length > 0) {
            reconcileDeferralRecovery(transaction, continueRequest, reviewModeScope(workspaceId, owner), {
              kind: "page", cardIds: appliedCardIds, holdOperations: new Map(), onReleased: () => { didApplyRemoteChanges = true; },
            });
          }
        });
      }
      if (!page.hasMore && recoveryReceipts === null) {
        const syncState = transaction.objectStore("workspaceSyncState");
        const request = syncState.get(workspaceId) as IDBRequest<WorkspaceSyncStateRecord | undefined>;
        continueRequest(request, (record) => {
          if (record === undefined || record.hasHydratedHotState === false) {
            throw new Error(`Workspace ${workspaceId} has no hot sync state to hydrate card statuses`);
          }
          syncState.put({ ...record, hasHydratedCardStatuses: true });
        });
      }
    });
    return { didApplyRemoteChanges, didChangeReviewSchedule };
  });
}

export async function applyReviewHistorySyncPage(
  workspaceId: string,
  reviewEvents: ReadonlyArray<ReviewEvent>,
  syncStateUpdate: ReviewHistorySyncStateUpdate,
): Promise<void> {
  await closeDatabaseAfter(async (database) => {
    await runSyncCacheWrite(database, createReviewSyncStoreNames(), syncStateUpdate.owner, (transaction, continueRequest) => {
      const changes = new Map<string, ReviewEvent & { minimumReviewSequenceId: number }>();
      for (const [index, reviewEvent] of reviewEvents.entries()) {
        if (reviewEvent.workspaceId !== workspaceId) {
          throw new Error(`Review event sync payload workspace mismatch: ${reviewEvent.workspaceId}`);
        }

        // The wire cursor identifies the last row exactly. Earlier rows can have gaps.
        const minimumReviewSequenceId = index === reviewEvents.length - 1
          ? syncStateUpdate.lastAppliedReviewSequenceId
          : (syncStateUpdate.afterReviewSequenceId ?? 0) + index + 1;
        changes.set(reviewEvent.reviewEventId, { ...reviewEvent, minimumReviewSequenceId });
      }
      updateReviewHistory(transaction, continueRequest, workspaceId, changes, ({ event, cancellation }, review) => {
        const personal = replicatedReviewProvenance(event, review);
        return {
          cancellation,
          event: {
            ...review,
            ...(personal && { personal }),
            minimumReviewSequenceId: Math.max(event?.minimumReviewSequenceId ?? 0, review.minimumReviewSequenceId),
          } satisfies StoredProgressReview,
        };
      });
      const syncState = transaction.objectStore("workspaceSyncState");
      continueRequest(syncState.get(workspaceId) as IDBRequest<WorkspaceSyncStateRecord | undefined>, (current) => {
        putWorkspaceSyncStateInTransaction(transaction, buildReviewHistorySyncStateRecord(workspaceId, current, {
          ...syncStateUpdate,
          lastAppliedReviewSequenceId: Math.max(current?.lastAppliedReviewSequenceId ?? 0, syncStateUpdate.lastAppliedReviewSequenceId),
        }));
      });
    });
  });
}

export async function putWorkspaceSettings(workspaceId: string, settings: WorkspaceSchedulerSettings): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    await runReadwrite(database, ["workspaceSettings"], (transaction) => {
      putWorkspaceSettingsInTransaction(transaction, workspaceId, settings, undefined);
      return null;
    });
  });
}

export async function setLastAppliedHotChangeId(workspaceId: string, lastAppliedHotChangeId: number): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    const currentRecord = await getFromStore<WorkspaceSyncStateRecord>(database, "workspaceSyncState", workspaceId);
    await runReadwrite(database, ["workspaceSyncState"], (transaction) => {
      putWorkspaceSyncStateInTransaction(transaction, buildWorkspaceSyncStateRecord(workspaceId, currentRecord, {
        lastAppliedHotChangeId,
        lastAppliedReviewSequenceId: currentRecord?.lastAppliedReviewSequenceId ?? 0,
        hasHydratedHotState: currentRecord?.hasHydratedHotState ?? false,
        hasHydratedReviewHistory: currentRecord?.hasHydratedReviewHistory ?? false,
      }));
      return null;
    });
  });
}

export async function setLastAppliedReviewSequenceId(workspaceId: string, lastAppliedReviewSequenceId: number): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    const currentRecord = await getFromStore<WorkspaceSyncStateRecord>(database, "workspaceSyncState", workspaceId);
    await runReadwrite(database, ["workspaceSyncState"], (transaction) => {
      putWorkspaceSyncStateInTransaction(transaction, buildWorkspaceSyncStateRecord(workspaceId, currentRecord, {
        lastAppliedHotChangeId: currentRecord?.lastAppliedHotChangeId ?? 0,
        lastAppliedReviewSequenceId,
        hasHydratedHotState: currentRecord?.hasHydratedHotState ?? false,
        hasHydratedReviewHistory: currentRecord?.hasHydratedReviewHistory ?? false,
      }));
      return null;
    });
  });
}

export async function setHotStateHydrated(workspaceId: string, hasHydratedHotState: boolean): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    const currentRecord = await getFromStore<WorkspaceSyncStateRecord>(database, "workspaceSyncState", workspaceId);
    await runReadwrite(database, ["workspaceSyncState"], (transaction) => {
      putWorkspaceSyncStateInTransaction(transaction, buildWorkspaceSyncStateRecord(workspaceId, currentRecord, {
        lastAppliedHotChangeId: currentRecord?.lastAppliedHotChangeId ?? 0,
        lastAppliedReviewSequenceId: currentRecord?.lastAppliedReviewSequenceId ?? 0,
        hasHydratedHotState,
        hasHydratedReviewHistory: currentRecord?.hasHydratedReviewHistory ?? false,
      }));
      return null;
    });
  });
}

export async function setReviewHistoryHydrated(workspaceId: string, hasHydratedReviewHistory: boolean): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    const currentRecord = await getFromStore<WorkspaceSyncStateRecord>(database, "workspaceSyncState", workspaceId);
    await runReadwrite(database, ["workspaceSyncState"], (transaction) => {
      putWorkspaceSyncStateInTransaction(transaction, buildWorkspaceSyncStateRecord(workspaceId, currentRecord, {
        lastAppliedHotChangeId: currentRecord?.lastAppliedHotChangeId ?? 0,
        lastAppliedReviewSequenceId: currentRecord?.lastAppliedReviewSequenceId ?? 0,
        hasHydratedHotState: currentRecord?.hasHydratedHotState ?? false,
        hasHydratedReviewHistory,
      }));
      return null;
    });
  });
}
