import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { toAnalyticsReviewAnswerFailureReason, track } from "../../../analytics";
import { BrowserGuestSessionInvalidatedError } from "../../../api/transport/transport";
import { ALL_CARDS_REVIEW_FILTER, CardSuspendedError, isCardDue } from "../../../appData/domain";
import {
  delayUntilNextDueMillis,
  dueCountAfterLocalReview,
  nextDueAtMillisAfterLocalReview,
  reviewCountsRepairDelay,
} from "../../../appData/review/localReviewSchedule";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
  useAppErrorDialog,
} from "../../../appError/AppErrorContext";
import { useI18n } from "../../../i18n";
import { loadDecksListSnapshot } from "../../../localDb/cards/decks";
import { IndexedDbStorageFullError } from "../../../localDb/core/indexedDbStorageFull";
import { loadReviewCardForRollback, reviewScreenOwnerKey } from "../../../localDb/reviews/reviewSchedule";
import {
  loadLocalReviewSequence,
  loadReviewQueueChunk,
  loadReviewScreenSnapshot,
  type ReviewScreenSnapshot,
} from "../../../localDb/reviews/reviews";
import { hasHydratedHotState, loadWorkspaceTagsSummary } from "../../../localDb/cards/workspace";
import { captureAppOperationError } from "../../../observability/appOperationObservation";
import {
  finishReviewAfterRatingWorkSpan,
  startReviewAfterRatingWorkSpan,
  type ReviewTimingSpan,
} from "../../../observability/reviewTimingSpans";
import {
  collectReviewImageMediaAssetIds,
  prepareReviewImages,
  releasePreparedImagesExcept,
} from "../components/card/managedMedia/reviewPreparedImages";
import type {
  Card,
  CloudSettings,
  DeckSummary,
  ReviewCounts,
  ReviewFilter,
  TagSuggestion,
  WorkspaceTagSummary,
} from "../../../types";
import {
  buildReviewLoadingCardPreview,
  readReviewLoadingSnapshot,
  serializeReviewFilterKey,
  type ReviewLoadingSnapshot,
  writeReviewLoadingSnapshot,
} from "../../shared/loadingSnapshots";
import { getExpectedCardMutationInlineErrorMessage } from "../../cards/cardMutationErrors";
import {
  addPendingReviewSnapshot,
  buildDisplayedReviewQueue,
  buildDisplayedReviewTimeline,
  buildReviewQueueChunkExcludedCardIds,
  buildReviewSessionSignature,
  createEmptyReviewCounts,
  insertReviewedCardIntoTimeline,
  isCardInReviewScope,
  isMissingDeckReviewFilterFallback,
  isPreservablePresentedCard,
  isResolvedReviewScopeEqual,
  isReviewSessionSignatureCompatible,
  isReviewSessionSignatureEqual,
  isReviewSubmissionContextCurrent,
  keepPreparedNextCard,
  reconcileReviewWindow,
  removeCardFromReviewQueue,
  removePendingReviewSnapshot,
  resolveCanonicalPresentedCard,
  resolveReviewDataRebuildReason,
  resolveReviewFilterTitle,
  reviewLongAbsenceThreshold,
  reviewSafetyRebuildInterval,
  reviewTimelineLimit,
  startsNewReviewSession,
  toTagSuggestions,
  type PendingReviewSnapshot,
  type ReviewDataRebuildReason,
  type ReviewSessionSignature,
  type ReviewSubmissionContext,
} from "./reviewScreenDataState";

type UseReviewScreenDataParams = Readonly<{
  activeWorkspaceId: string | null;
  appErrorMessage: string;
  cloudSettings: CloudSettings | null;
  isSyncing: boolean;
  localReadVersion: number;
  selectReviewFilter: (reviewFilter: ReviewFilter) => void;
  selectedReviewFilter: ReviewFilter;
  setErrorMessage: (message: string) => void;
  submitReviewItem: (cardId: string, rating: 0 | 1 | 2 | 3) => Promise<Card>;
  syncAppliedRemoteChangesVersion: number;
  userId: string | null;
}>;

type LocalHotStateStatus = "loading" | "hydrated" | "unhydrated";

type ReviewDataRebuildRequest = Readonly<{
  reason: ReviewDataRebuildReason;
  sequence: number;
}>;

type NextDueRefresh = Readonly<{
  dueAtMillis: number | null;
  refreshAtMillis: number;
}>;

type AppliedReviewDataVersions = Readonly<{
  localReadVersion: number;
  syncAppliedRemoteChangesVersion: number;
  rebuildSequence: number;
}>;

export type ReviewSubmissionOutcome = "saved" | "failed" | "stale" | "cancelled";

type PendingReviewAfterRatingWork = Readonly<{
  span: ReviewTimingSpan;
  fullRebuildCount: number;
}>;

const workspaceUnavailableErrorMessage = "Workspace is unavailable";

async function waitForRecoveryGuardedReviewPhase<ResultType>(
  phase: Promise<ResultType>,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<ResultType> {
  try {
    const result = await phase;
    indexedDbOpenRecoveryState.throwIfFailed();
    return result;
  } catch (error) {
    indexedDbOpenRecoveryState.throwIfFailed();
    indexedDbOpenRecoveryState.markFailed(error);
    indexedDbOpenRecoveryState.throwIfFailed();
    throw error;
  }
}

function isWorkspaceUnavailableError(error: unknown): boolean {
  return error instanceof Error && error.message === workspaceUnavailableErrorMessage;
}

function buildReviewDataContextKey(
  workspaceId: string | null,
  ownerKey: string | null | undefined,
  reviewFilterKey: string,
): string {
  return JSON.stringify({ workspaceId, ownerKey, reviewFilterKey });
}

function toLocalDateKey(timestamp: number): string {
  return new Date(timestamp).toDateString();
}

// A new object re-arms the timer even for an unchanged due time, such as after a clamped timeout.
function nextDueRefreshFrom(dueAtMillis: number | null, expiryAtMillis: number | null): NextDueRefresh | null {
  const refreshAtMillis = dueAtMillis === null ? expiryAtMillis : Math.min(dueAtMillis, expiryAtMillis ?? dueAtMillis);
  return refreshAtMillis === null ? null : { dueAtMillis, refreshAtMillis };
}

export type UseReviewScreenDataResult = Readonly<{
  activeReviewQueue: ReadonlyArray<Card>;
  deckSummaries: ReadonlyArray<DeckSummary>;
  handleReview: (card: Card, rating: 0 | 1 | 2 | 3) => Promise<ReviewSubmissionOutcome>;
  hasLoadedReviewData: boolean;
  isInitialReviewLoad: boolean;
  isReviewLoading: boolean;
  localWorkspaceCardCount: number;
  nextDueAtMillis: number | null;
  queueCards: ReadonlyArray<Card>;
  resolvedReviewFilter: ReviewFilter;
  reviewCounts: ReviewCounts;
  reviewLoadErrorMessage: string;
  reviewLoadingSnapshot: ReviewLoadingSnapshot | null;
  reviewRatingErrorMessage: string;
  reviewSessionId: number;
  reviewTagSummaries: ReadonlyArray<WorkspaceTagSummary>;
  selectedReviewFilterTitle: string;
  tagSuggestions: ReadonlyArray<TagSuggestion>;
}>;

export function useReviewScreenData(params: UseReviewScreenDataParams): UseReviewScreenDataResult {
  const {
    activeWorkspaceId,
    appErrorMessage,
    cloudSettings,
    isSyncing,
    localReadVersion,
    selectReviewFilter,
    selectedReviewFilter,
    setErrorMessage,
    submitReviewItem,
    syncAppliedRemoteChangesVersion,
    userId,
  } = params;
  const { formatCount, messages, t } = useI18n();
  const { indexedDbOpenRecoveryState, showCapturedTechnicalError } = useAppErrorDialog();
  const [canonicalReviewQueue, setCanonicalReviewQueue] = useState<ReadonlyArray<Card>>([]);
  const [queueCards, setQueueCards] = useState<ReadonlyArray<Card>>([]);
  const [reviewCounts, setReviewCounts] = useState<ReviewCounts>(createEmptyReviewCounts);
  const [reviewQueueCursor, setReviewQueueCursor] = useState<string | null>(null);
  const [reviewTagSummaries, setReviewTagSummaries] = useState<ReadonlyArray<WorkspaceTagSummary>>([]);
  const [tagSuggestions, setTagSuggestions] = useState<ReadonlyArray<TagSuggestion>>([]);
  const [deckSummaries, setDeckSummaries] = useState<ReadonlyArray<DeckSummary>>([]);
  const [resolvedReviewFilter, setResolvedReviewFilter] = useState<ReviewFilter>(ALL_CARDS_REVIEW_FILTER);
  const [localHotStateStatus, setLocalHotStateStatus] = useState<LocalHotStateStatus>("loading");
  const [localWorkspaceCardCount, setLocalWorkspaceCardCount] = useState<number>(0);
  const [reviewLoadErrorMessage, setReviewLoadErrorMessage] = useState<string>("");
  const [isReviewRatingStorageFull, setIsReviewRatingStorageFull] = useState<boolean>(false);
  const [hasLoadedReviewData, setHasLoadedReviewData] = useState<boolean>(false);
  const [loadedReviewDataContextKey, setLoadedReviewDataContextKey] = useState<string | null>(null);
  const [presentedCard, setPresentedCard] = useState<Card | null>(null);
  const [reviewSessionId, setReviewSessionId] = useState(0);
  const [nextDueRefresh, setNextDueRefresh] = useState<NextDueRefresh | null>(null);
  const [reviewDataRebuildRequest, setReviewDataRebuildRequest] = useState<ReviewDataRebuildRequest>({
    reason: "initialLoad",
    sequence: 0,
  });
  const ownerKey = reviewScreenOwnerKey(activeWorkspaceId, cloudSettings, userId);
  const ownerRef = useRef({ ownerKey, activeWorkspaceId });
  const activeWorkspaceIdRef = useRef<string | null>(activeWorkspaceId);
  const loadedWorkspaceIdRef = useRef<string | null>(null);
  const canonicalReviewQueueRef = useRef<ReadonlyArray<Card>>([]);
  const deckSummariesRef = useRef<ReadonlyArray<DeckSummary>>([]);
  const pendingReviewSnapshotsRef = useRef<ReadonlyMap<string, PendingReviewSnapshot>>(new Map());
  const appliedWindowRef = useRef<Readonly<{
    generation: number;
    pinnedCardIds: ReadonlySet<string> | undefined;
    eligiblePinnedCards: ReadonlyArray<Card>;
  }> | null>(null);
  const presentedCardRef = useRef<Card | null>(null);
  const queueCardsRef = useRef<ReadonlyArray<Card>>([]);
  const resolvedReviewFilterRef = useRef<ReviewFilter>(ALL_CARDS_REVIEW_FILTER);
  const reviewQueueCursorRef = useRef<string | null>(null);
  const reviewCountsRef = useRef<ReviewCounts>(reviewCounts);
  const reviewSessionGenerationRef = useRef<number>(0);
  const reviewSessionSignatureRef = useRef<ReviewSessionSignature | null>(null);
  const selectedReviewFilterKey = serializeReviewFilterKey(selectedReviewFilter);
  const selectedReviewFilterKeyRef = useRef<string>(selectedReviewFilterKey);
  const selectedReviewFilterRef = useRef<ReviewFilter>(selectedReviewFilter);
  const selectReviewFilterRef = useRef<(reviewFilter: ReviewFilter) => void>(selectReviewFilter);
  const reviewDataContextKey = buildReviewDataContextKey(activeWorkspaceId, ownerKey, selectedReviewFilterKey);
  const reviewDataContextKeyRef = useRef<string>(reviewDataContextKey);
  const loadedReviewDataContextKeyRef = useRef<string | null>(null);
  const appliedVersionsRef = useRef<AppliedReviewDataVersions | null>(null);
  const afterRatingWorkRef = useRef<PendingReviewAfterRatingWork | null>(null);
  const hiddenAtTimestampRef = useRef<number | null>(null);
  const observedDateKeyRef = useRef(toLocalDateKey(Date.now()));
  const windowReadGenerationRef = useRef<number>(0);
  const pendingRefreshRef = useRef<Readonly<{
    generation: number;
    completion: Promise<void>;
  }> | null>(null);
  const lastWindowBeforeRollbackRef = useRef<number>(0);
  const settledRatingVersionRef = useRef<number>(0);
  const isCountsRefreshAfterRatingsNeededRef = useRef<boolean>(false);
  const countsRepairTimeoutIdRef = useRef<number | null>(null);
  const observationIdentityRef = useRef<Readonly<{
    userId: string | null;
    installationId: string | null;
  }>>({
    userId: null,
    installationId: null,
  });
  const cachedPreview = activeWorkspaceId === null
    ? null
    : readReviewLoadingSnapshot(activeWorkspaceId, selectedReviewFilter);
  const reviewLoadingSnapshot = cachedPreview?.ownerKey === ownerKey ? cachedPreview : null;
  const isCurrentWorkspaceLoaded = activeWorkspaceId !== null
    && loadedWorkspaceIdRef.current === activeWorkspaceId
    && ownerRef.current.ownerKey === ownerKey;
  const isCurrentReviewDataContextLoaded = isCurrentWorkspaceLoaded && loadedReviewDataContextKey === reviewDataContextKey;
  const visibleLocalWorkspaceCardCount = isCurrentWorkspaceLoaded ? localWorkspaceCardCount : 0;
  const hasColdEmptyLocalHotState = localHotStateStatus !== "hydrated" && visibleLocalWorkspaceCardCount === 0;
  const hasColdEmptyRestoreFailure = hasColdEmptyLocalHotState && isSyncing === false && appErrorMessage !== "";
  const visibleHasLoadedReviewData = hasColdEmptyRestoreFailure === false
    && isCurrentReviewDataContextLoaded
    && hasLoadedReviewData;
  const visibleReviewLoadErrorMessage = reviewLoadErrorMessage !== ""
    ? reviewLoadErrorMessage
    : hasColdEmptyRestoreFailure
      ? t("appError.technicalError.message")
      : "";
  const isLocalEmptyHotStateRestoring = hasColdEmptyLocalHotState && hasColdEmptyRestoreFailure === false;
  const isInitialReviewLoad = isCurrentReviewDataContextLoaded === false
    || isLocalEmptyHotStateRestoring;
  const activeReviewQueue = isCurrentReviewDataContextLoaded
    ? buildDisplayedReviewQueue(canonicalReviewQueue, presentedCard)
    : [];
  const visibleDeckSummaries = isCurrentWorkspaceLoaded ? deckSummaries : [];
  const visibleReviewFilter = isCurrentReviewDataContextLoaded ? resolvedReviewFilter : selectedReviewFilter;
  function filterTitle(filter: ReviewFilter, decks: ReadonlyArray<DeckSummary>): string {
    return resolveReviewFilterTitle(
      filter,
      decks,
      t("filters.allCards"),
      t("reviewFilterMenu.noTags"),
      formatCount(filter.kind === "tags" ? filter.tags.length : 0, messages.common.countLabels.tag),
    );
  }
  const preparedImagesCurrentCard = activeReviewQueue[0] ?? null;
  const preparedImagesNextCard = activeReviewQueue[1] ?? null;
  const preparedImagesCurrentFrontText = preparedImagesCurrentCard?.frontText ?? "";
  const preparedImagesCurrentBackText = preparedImagesCurrentCard?.backText ?? "";
  const preparedImagesNextFrontText = preparedImagesNextCard?.frontText ?? "";
  const preparedImagesNextBackText = preparedImagesNextCard?.backText ?? "";
  activeWorkspaceIdRef.current = activeWorkspaceId;
  selectedReviewFilterKeyRef.current = selectedReviewFilterKey;
  selectedReviewFilterRef.current = selectedReviewFilter;
  selectReviewFilterRef.current = selectReviewFilter;
  reviewDataContextKeyRef.current = reviewDataContextKey;
  observationIdentityRef.current = {
    userId,
    installationId: cloudSettings?.installationId ?? null,
  };

  useLayoutEffect(() => {
    if (ownerRef.current.ownerKey === ownerKey && ownerRef.current.activeWorkspaceId === activeWorkspaceId) return;
    ownerRef.current = { ownerKey, activeWorkspaceId };
    loadedWorkspaceIdRef.current = null;
    loadedReviewDataContextKeyRef.current = null;
    appliedVersionsRef.current = null;
    setLoadedReviewDataContextKey(null);
    reviewSessionGenerationRef.current += 1;
    reviewSessionSignatureRef.current = null;
    pendingReviewSnapshotsRef.current = new Map();
    appliedWindowRef.current = null;
    isCountsRefreshAfterRatingsNeededRef.current = false;
    clearCountsRepairTimer();
    setNextDueRefresh(null);
  }, [activeWorkspaceId, ownerKey]);

  function displayedWindow(): ReadonlyArray<Card> {
    return buildDisplayedReviewQueue(canonicalReviewQueueRef.current, presentedCardRef.current);
  }

  // A rating may advance or roll back while the read is in flight.
  function pinCandidates(): ReadonlySet<string> {
    return new Set([...displayedWindow().map((card) => card.cardId), ...pendingReviewSnapshotsRef.current.keys()]);
  }

  function applyReviewWindow(
    snapshot: ReviewScreenSnapshot,
    reviewWindow: ReturnType<typeof reconcileReviewWindow>,
    generation: number,
    pinnedCardIds: ReadonlySet<string> | undefined,
  ): void {
    appliedWindowRef.current = { generation, pinnedCardIds, eligiblePinnedCards: snapshot.eligiblePinnedCards };
    setResolvedReviewFilterState(snapshot.resolvedReviewFilter);
    setCanonicalReviewQueueState(reviewWindow.canonicalQueue);
    setPresentedCardState(reviewWindow.presentedCard);
    setReviewQueueCursorState(snapshot.nextCursor);
    setQueueCardsState(reviewWindow.timeline);
    setNextDueRefresh(nextDueRefreshFrom(snapshot.nextDueAtMillis, snapshot.nextDeferralExpiryAtMillis));
  }

  function cacheReviewWindow(workspaceId: string, ownerKey: ReviewScreenSnapshot["ownerKey"], filterKey: string): void {
    const currentCard = displayedWindow()[0];
    writeReviewLoadingSnapshot({
      version: 1,
      workspaceId,
      ownerKey,
      selectedReviewFilterKey: filterKey,
      resolvedReviewFilterTitle: filterTitle(resolvedReviewFilterRef.current, deckSummariesRef.current),
      reviewCounts: reviewCountsRef.current,
      currentCard: currentCard === undefined ? null : buildReviewLoadingCardPreview(currentCard),
      queuePreview: queueCardsRef.current.slice(0, 6).map(buildReviewLoadingCardPreview),
      savedAt: new Date().toISOString(),
    });
  }

  function setCanonicalReviewQueueState(nextCanonicalReviewQueue: ReadonlyArray<Card>): void {
    canonicalReviewQueueRef.current = nextCanonicalReviewQueue;
    setCanonicalReviewQueue(nextCanonicalReviewQueue);
  }

  function setDeckSummariesState(nextDeckSummaries: ReadonlyArray<DeckSummary>): void {
    deckSummariesRef.current = nextDeckSummaries;
    setDeckSummaries(nextDeckSummaries);
  }

  function setPresentedCardState(nextPresentedCard: Card | null): void {
    if (presentedCardRef.current?.cardId !== nextPresentedCard?.cardId) {
      setIsReviewRatingStorageFull(false);
    }
    presentedCardRef.current = nextPresentedCard;
    setPresentedCard(nextPresentedCard);
  }

  function setQueueCardsState(nextQueueCards: ReadonlyArray<Card>): void {
    queueCardsRef.current = nextQueueCards;
    setQueueCards(nextQueueCards);
  }

  function setResolvedReviewFilterState(nextResolvedReviewFilter: ReviewFilter): void {
    resolvedReviewFilterRef.current = nextResolvedReviewFilter;
    setResolvedReviewFilter(nextResolvedReviewFilter);
  }

  function setReviewCountsState(nextReviewCounts: ReviewCounts): void {
    reviewCountsRef.current = nextReviewCounts;
    setReviewCounts(nextReviewCounts);
  }

  function setReviewQueueCursorState(nextReviewQueueCursor: string | null): void {
    reviewQueueCursorRef.current = nextReviewQueueCursor;
    setReviewQueueCursor(nextReviewQueueCursor);
  }

  function beginReviewSession(): void {
    setReviewSessionId((id) => id + 1);
    setIsReviewRatingStorageFull(false);
  }

  function applyFreshReviewSessionSignature(nextReviewSessionSignature: ReviewSessionSignature): void {
    const previousReviewSessionSignature = reviewSessionSignatureRef.current;
    if (
      previousReviewSessionSignature !== null
      && isReviewSessionSignatureEqual(previousReviewSessionSignature, nextReviewSessionSignature) === false
      && isReviewSessionSignatureCompatible(
        previousReviewSessionSignature,
        nextReviewSessionSignature,
        pendingReviewSnapshotsRef.current,
      ) === false
    ) {
      reviewSessionGenerationRef.current += 1;
    }

    reviewSessionSignatureRef.current = nextReviewSessionSignature;
  }

  function setCurrentReviewSessionSignature(
    activeQueue: ReadonlyArray<Card>,
    visibleQueueCards: ReadonlyArray<Card>,
  ): void {
    reviewSessionSignatureRef.current = buildReviewSessionSignature(
      selectedReviewFilterKeyRef.current,
      activeQueue,
      visibleQueueCards,
    );
  }

  // The only entry point for a full rebuild besides a workspace, filter, local card or sync-applied change:
  // docs/fsrs-scheduling-logic.md#non-blocking-review
  function rebuildReviewData(reason: ReviewDataRebuildReason): void {
    setReviewDataRebuildRequest((currentRequest) => ({
      reason,
      sequence: currentRequest.sequence + 1,
    }));
  }

  // Updates only the rated card, the queue, the counts and the next due time in memory; a rating never
  // rescans the workspace: docs/fsrs-scheduling-logic.md#non-blocking-review
  function applyRatedCardLocally(reviewedCard: Card): Readonly<{
    canonicalReviewQueue: ReadonlyArray<Card>;
    presentedCard: Card | null;
  }> {
    const nowTimestamp = Date.now();
    const nextCanonicalReviewQueue = removeCardFromReviewQueue(canonicalReviewQueueRef.current, reviewedCard.cardId);
    const nextPresentedCard = presentedCardRef.current?.cardId === reviewedCard.cardId
      ? resolveCanonicalPresentedCard(nextCanonicalReviewQueue, null)
      : presentedCardRef.current;
    const nextActiveReviewQueue = buildDisplayedReviewQueue(nextCanonicalReviewQueue, nextPresentedCard);
    const isInReviewScope = isCardInReviewScope(reviewedCard, resolvedReviewFilterRef.current, deckSummariesRef.current);
    const nextQueueCards = buildDisplayedReviewTimeline(
      isInReviewScope
        ? insertReviewedCardIntoTimeline(queueCardsRef.current, reviewedCard, nowTimestamp)
        : removeCardFromReviewQueue(queueCardsRef.current, reviewedCard.cardId),
      nextActiveReviewQueue,
    );

    setCanonicalReviewQueueState(nextCanonicalReviewQueue);
    setPresentedCardState(nextPresentedCard);
    setQueueCardsState(nextQueueCards);
    setCurrentReviewSessionSignature(nextActiveReviewQueue, nextQueueCards);
    setReviewCountsState({
      ...reviewCountsRef.current,
      dueCount: dueCountAfterLocalReview(reviewCountsRef.current.dueCount),
    });
    if (isInReviewScope) {
      setNextDueRefresh((currentRefresh) => {
        if (currentRefresh !== null && currentRefresh.refreshAtMillis <= nowTimestamp) return currentRefresh;
        const dueAt = nextDueAtMillisAfterLocalReview(currentRefresh?.dueAtMillis ?? null, reviewedCard, nowTimestamp);
        return nextDueRefreshFrom(dueAt, currentRefresh?.refreshAtMillis ?? null);
      });
    } else {
      isCountsRefreshAfterRatingsNeededRef.current = true;
    }
    return {
      canonicalReviewQueue: nextCanonicalReviewQueue,
      presentedCard: nextPresentedCard,
    };
  }

  function readLocalReviewSequenceForOverlap(workspaceId: string): Promise<number> {
    return waitForRecoveryGuardedReviewPhase(loadLocalReviewSequence(workspaceId), indexedDbOpenRecoveryState);
  }

  function applyLoadedReviewCounts(snapshotCounts: ReviewCounts, dueCountDuringOverlap: number): void {
    const loadOverlappedRating = pendingReviewSnapshotsRef.current.size > 0;
    const nextReviewCounts = loadOverlappedRating
      ? { ...snapshotCounts, dueCount: dueCountDuringOverlap }
      : snapshotCounts;
    setReviewCountsState(nextReviewCounts);
    isCountsRefreshAfterRatingsNeededRef.current = loadOverlappedRating;
    restartCountsRepairTimer();
  }

  function clearCountsRepairTimer(): void {
    if (countsRepairTimeoutIdRef.current !== null) {
      window.clearTimeout(countsRepairTimeoutIdRef.current);
      countsRepairTimeoutIdRef.current = null;
    }
  }

  // One queue window refresh repairs the counts once ratings pause; each settled rating restarts the wait.
  function restartCountsRepairTimer(): void {
    clearCountsRepairTimer();
    if (isCountsRefreshAfterRatingsNeededRef.current === false) {
      return;
    }

    countsRepairTimeoutIdRef.current = window.setTimeout(() => {
      countsRepairTimeoutIdRef.current = null;
      // A rating still in flight restarts the wait when it settles.
      if (isCountsRefreshAfterRatingsNeededRef.current === false || pendingReviewSnapshotsRef.current.size > 0) {
        return;
      }

      void refreshReviewQueueWindow();
    }, reviewCountsRepairDelay);
  }

  // Refreshes only the bounded queue window and the counts when the next card falls due, keeping the
  // shown and prepared next cards: docs/fsrs-scheduling-logic.md#non-blocking-review
  async function refreshReviewQueueWindow(): Promise<void> {
    const workspaceId = activeWorkspaceIdRef.current;
    const contextKey = reviewDataContextKeyRef.current;
    if (
      workspaceId === null
      || loadedReviewDataContextKeyRef.current !== contextKey
      || indexedDbOpenRecoveryState.hasFailed()
    ) {
      return;
    }

    const generation = ++windowReadGenerationRef.current;
    const completion = readReviewQueueWindow(workspaceId, contextKey, generation);
    pendingRefreshRef.current = { generation, completion };
    try {
      await completion;
    } finally {
      if (generation === windowReadGenerationRef.current) pendingRefreshRef.current = null;
    }
  }

  async function readReviewQueueWindow(workspaceId: string, contextKey: string, loadGeneration: number): Promise<void> {
    const requestedOwner = ownerRef.current;
    const pinnedCardIds = pinCandidates();
    let observedRatingVersion = settledRatingVersionRef.current;
    const reviewFilter = selectedReviewFilterRef.current;
    const isRefreshCancelled = (): boolean => indexedDbOpenRecoveryState.hasFailed()
      || loadGeneration !== windowReadGenerationRef.current
      || requestedOwner !== ownerRef.current
      || (contextKey !== reviewDataContextKeyRef.current
        && loadedReviewDataContextKeyRef.current !== reviewDataContextKeyRef.current);
    try {
      const reviewSnapshot = await waitForRecoveryGuardedReviewPhase(
        loadReviewScreenSnapshot(workspaceId, reviewFilter, 8, reviewTimelineLimit, pinnedCardIds),
        indexedDbOpenRecoveryState,
      );
      if (isRefreshCancelled() || reviewSnapshot.ownerKey !== requestedOwner.ownerKey) return;
      // The snapshot may already include a rating whose save finished while this refresh was waiting.
      let hasNewerRating = false;
      while (!hasNewerRating && loadGeneration > lastWindowBeforeRollbackRef.current
        && observedRatingVersion !== settledRatingVersionRef.current) {
        observedRatingVersion = settledRatingVersionRef.current;
        hasNewerRating = await readLocalReviewSequenceForOverlap(workspaceId) > reviewSnapshot.localReviewSequence;
        if (isRefreshCancelled()) return;
      }

      const isNewSession = isMissingDeckReviewFilterFallback(
        reviewFilter, resolvedReviewFilterRef.current, reviewSnapshot.resolvedReviewFilter,
      );
      const displayedQueue = isNewSession ? [] : displayedWindow();
      // A rebuild can replace either pin after this refresh captured its candidates.
      const hasUncheckedPin = displayedQueue.slice(0, 2).some(({ cardId }) =>
        !pinnedCardIds.has(cardId) && !reviewSnapshot.cards.some((card) => card.cardId === cardId),
      );
      // Exact-all tag promotion preserves this session, but a narrower result needs a fresh read.
      if (loadGeneration <= lastWindowBeforeRollbackRef.current || hasUncheckedPin
        || (contextKey !== reviewDataContextKeyRef.current && reviewSnapshot.resolvedReviewFilter.kind !== "allCards")) {
        clearCountsRepairTimer();
        void refreshReviewQueueWindow();
        return;
      }
      if (hasNewerRating) {
        isCountsRefreshAfterRatingsNeededRef.current = true;
        restartCountsRepairTimer();
        return;
      }
      const reviewWindow = reconcileReviewWindow(reviewSnapshot, displayedQueue, pendingReviewSnapshotsRef.current);
      if (isNewSession) beginReviewSession();
      applyReviewWindow(reviewSnapshot, reviewWindow, loadGeneration, pinnedCardIds);
      setCurrentReviewSessionSignature(reviewWindow.activeQueue, reviewWindow.timeline);
      applyLoadedReviewCounts(reviewSnapshot.reviewCounts, reviewCountsRef.current.dueCount);
      const requestedFilterKey = serializeReviewFilterKey(reviewFilter);
      cacheReviewWindow(workspaceId, reviewSnapshot.ownerKey, requestedFilterKey);
      if (requestedFilterKey !== selectedReviewFilterKeyRef.current) {
        cacheReviewWindow(workspaceId, reviewSnapshot.ownerKey, selectedReviewFilterKeyRef.current);
      }
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      if (isRefreshCancelled()) {
        return;
      }

      const observationIdentity = observationIdentityRef.current;
      captureAppOperationError(error, {
        feature: "review",
        operation: "review_queue_refresh",
        userId: observationIdentity.userId,
        workspaceId,
        installationId: observationIdentity.installationId,
        entityId: null,
      });
      showCapturedTechnicalError(error);
      setErrorMessage(t("appError.technicalError.message"));
    }
  }

  useEffect(() => {
    if (nextDueRefresh === null || document.visibilityState !== "visible") {
      return undefined;
    }

    const delay = delayUntilNextDueMillis(nextDueRefresh.refreshAtMillis, Date.now());
    const generation = windowReadGenerationRef.current;
    const nextDueTimeoutId = window.setTimeout(() => {
      // Reconnecting Activity can already have started a rebuild for this elapsed deadline.
      if (delay === 0 && generation !== windowReadGenerationRef.current) return;
      // Keep a later due time visible and armed while expiry restores the future preview.
      const dueAt = nextDueRefresh.dueAtMillis;
      setNextDueRefresh(dueAt !== null && dueAt > Date.now() ? nextDueRefreshFrom(dueAt, null) : null);
      void refreshReviewQueueWindow();
    }, delay);
    function clearDeadline(): void {
      window.clearTimeout(nextDueTimeoutId);
    }
    document.addEventListener("visibilitychange", clearDeadline);
    return () => {
      clearDeadline();
      document.removeEventListener("visibilitychange", clearDeadline);
    };
  }, [nextDueRefresh]);

  useEffect(() => {
    let safetyIntervalId: number | null = null;

    function rebuildForElapsedTime(reasonWithoutDateChange: ReviewDataRebuildReason): void {
      const dateKey = toLocalDateKey(Date.now());
      const reason = dateKey === observedDateKeyRef.current ? reasonWithoutDateChange : "dateChanged";
      observedDateKeyRef.current = dateKey;
      rebuildReviewData(reason);
    }

    function startSafetyInterval(): void {
      if (safetyIntervalId === null) {
        safetyIntervalId = window.setInterval(() => {
          rebuildForElapsedTime("safetyInterval");
        }, reviewSafetyRebuildInterval);
      }
    }

    function stopSafetyInterval(): void {
      if (safetyIntervalId !== null) {
        window.clearInterval(safetyIntervalId);
        safetyIntervalId = null;
      }
    }

    function handleVisibilityChange(event?: Event): void {
      if (document.visibilityState !== "visible") {
        hiddenAtTimestampRef.current ??= Date.now();
        stopSafetyInterval();
        return;
      }

      startSafetyInterval();
      const hiddenAt = hiddenAtTimestampRef.current;
      const hiddenDurationMs = hiddenAt === null ? 0 : Date.now() - hiddenAt;
      hiddenAtTimestampRef.current = null;
      if (hiddenDurationMs >= reviewLongAbsenceThreshold) {
        rebuildForElapsedTime("returnedAfterLongAbsence");
      } else if (toLocalDateKey(Date.now()) !== observedDateKeyRef.current) {
        rebuildForElapsedTime("dateChanged");
      } else if (event !== undefined) {
        if (loadedReviewDataContextKeyRef.current !== reviewDataContextKeyRef.current) {
          rebuildReviewData("initialLoad");
        } else {
          void refreshReviewQueueWindow();
        }
      }
    }

    handleVisibilityChange();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      // Activity disconnects this listener while the timing editor is open.
      hiddenAtTimestampRef.current ??= Date.now();
      stopSafetyInterval();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  // Keeps the current and next card images decoded so a rating or reveal never waits for them:
  // docs/fsrs-scheduling-logic.md#non-blocking-review
  useEffect(() => {
    if (activeWorkspaceId === null) {
      releasePreparedImagesExcept(null, []);
      return undefined;
    }

    // The current front is already on screen and loads through its own card side.
    const preparedMediaAssetIds = collectReviewImageMediaAssetIds([
      preparedImagesCurrentBackText,
      preparedImagesNextFrontText,
      preparedImagesNextBackText,
    ]);
    releasePreparedImagesExcept(activeWorkspaceId, [
      ...collectReviewImageMediaAssetIds([preparedImagesCurrentFrontText]),
      ...preparedMediaAssetIds,
    ]);
    const abortController = new AbortController();
    void prepareReviewImages(
      activeWorkspaceId,
      preparedMediaAssetIds,
      indexedDbOpenRecoveryState,
      abortController.signal,
    );

    return () => {
      abortController.abort();
    };
  }, [
    activeWorkspaceId,
    indexedDbOpenRecoveryState,
    preparedImagesCurrentBackText,
    preparedImagesCurrentFrontText,
    preparedImagesNextBackText,
    preparedImagesNextFrontText,
  ]);

  useEffect(() => {
    return () => {
      windowReadGenerationRef.current += 1;
      releasePreparedImagesExcept(null, []);
      clearCountsRepairTimer();
    };
    // The cleanup reads the timer through a ref.
  }, []);

  useEffect(() => {
    const appliedVersions = appliedVersionsRef.current;
    if (
      loadedReviewDataContextKeyRef.current === reviewDataContextKey
      && appliedVersions?.localReadVersion === localReadVersion
      && appliedVersions.syncAppliedRemoteChangesVersion === syncAppliedRemoteChangesVersion
      && appliedVersions.rebuildSequence === reviewDataRebuildRequest.sequence
    ) {
      // An editor can disconnect Activity after a deadline fired but before its read published.
      const pendingRefresh = pendingRefreshRef.current;
      if (pendingRefresh !== null && pendingRefresh.generation !== windowReadGenerationRef.current) {
        void refreshReviewQueueWindow();
      } else {
        restartCountsRepairTimer();
      }
      return;
    }

    pendingRefreshRef.current = null;
    let isCancelled = false;
    // Read through refs: a new callback or filter object identity alone is not a rebuild reason.
    const requestedReviewFilter = selectedReviewFilterRef.current;
    const promoteReviewFilter = selectReviewFilterRef.current;
    const rebuildReason = resolveReviewDataRebuildReason({
      loadedReviewDataContextKey: loadedReviewDataContextKeyRef.current,
      loadedWorkspaceId: loadedWorkspaceIdRef.current,
      reviewDataContextKey,
      activeWorkspaceId,
      hasLocalReadVersionChanged: appliedVersions?.localReadVersion !== localReadVersion,
      hasSyncAppliedRemoteChanges: appliedVersions?.syncAppliedRemoteChangesVersion !== syncAppliedRemoteChangesVersion,
      requestedReason: reviewDataRebuildRequest.reason,
    });
    const isNewReviewSessionReason = startsNewReviewSession(rebuildReason);
    if (isNewReviewSessionReason) {
      // Even if this load is interrupted, returning to the previous scope needs a fresh session.
      loadedReviewDataContextKeyRef.current = null;
      setLoadedReviewDataContextKey(null);
      setIsReviewRatingStorageFull(false);
    }
    const previousResolvedReviewFilter = resolvedReviewFilterRef.current;
    const requestedOwner = ownerRef.current;
    const isLoadCancelled = (): boolean => isCancelled
      || requestedOwner !== ownerRef.current
      || reviewDataContextKey !== reviewDataContextKeyRef.current
      || indexedDbOpenRecoveryState.hasFailed();

    async function loadReviewData(): Promise<void> {
      let observedRatingVersion = settledRatingVersionRef.current;
      try {
        indexedDbOpenRecoveryState.throwIfFailed();
        if (loadedWorkspaceIdRef.current !== activeWorkspaceId) {
          setLocalHotStateStatus("loading");
          setLocalWorkspaceCardCount(0);
        }
        setReviewLoadErrorMessage("");

        if (activeWorkspaceId === null) {
          throw new Error(workspaceUnavailableErrorMessage);
        }

        if (ownerKey === undefined) return;
        let loadGeneration = ++windowReadGenerationRef.current;
        let pinnedCardIds = isNewReviewSessionReason ? undefined : pinCandidates();
        const [
          initialSnapshot,
          tagsSummary,
          decksSnapshot,
          isHotStateHydrated,
        ] = await waitForRecoveryGuardedReviewPhase(Promise.all([
          waitForRecoveryGuardedReviewPhase(
            loadReviewScreenSnapshot(activeWorkspaceId, requestedReviewFilter, 8, reviewTimelineLimit, pinnedCardIds),
            indexedDbOpenRecoveryState,
          ),
          waitForRecoveryGuardedReviewPhase(
            loadWorkspaceTagsSummary(activeWorkspaceId),
            indexedDbOpenRecoveryState,
          ),
          waitForRecoveryGuardedReviewPhase(
            loadDecksListSnapshot(activeWorkspaceId),
            indexedDbOpenRecoveryState,
          ),
          waitForRecoveryGuardedReviewPhase(
            hasHydratedHotState(activeWorkspaceId),
            indexedDbOpenRecoveryState,
          ),
        ]), indexedDbOpenRecoveryState);
        if (isLoadCancelled() || initialSnapshot.ownerKey !== ownerKey || decksSnapshot.ownerKey !== ownerKey) return;

        let reviewSnapshot = initialSnapshot;
        const canReplaceWindow = (generation: number): boolean =>
          generation > loadGeneration && generation > lastWindowBeforeRollbackRef.current;
        const hasReplacement = (): boolean => canReplaceWindow(appliedWindowRef.current?.generation ?? 0);
        while (!hasReplacement()) {
          if (loadGeneration > lastWindowBeforeRollbackRef.current) {
            if (observedRatingVersion === settledRatingVersionRef.current) break;
            observedRatingVersion = settledRatingVersionRef.current;
            const sequence = await readLocalReviewSequenceForOverlap(activeWorkspaceId);
            if (isLoadCancelled()) return;
            if (sequence <= reviewSnapshot.localReviewSequence) continue;
            if (hasReplacement()) break;
          }
          // A foreground refresh can supersede the deadline read while this window is still invalid.
          let pending = pendingRefreshRef.current;
          while (
            pending !== null
            && pending.generation === windowReadGenerationRef.current
            && canReplaceWindow(pending.generation)
          ) {
            clearCountsRepairTimer();
            await pending.completion;
            if (isLoadCancelled()) return;
            if (pending.generation === windowReadGenerationRef.current) break;
            pending = pendingRefreshRef.current;
          }
          if (appliedWindowRef.current?.generation === windowReadGenerationRef.current && hasReplacement()) break;
          // Reuse workspace metadata when a rating or rollback invalidates the window.
          clearCountsRepairTimer();
          pendingRefreshRef.current = null;
          loadGeneration = ++windowReadGenerationRef.current;
          pinnedCardIds = isNewReviewSessionReason ? undefined : pinCandidates();
          observedRatingVersion = settledRatingVersionRef.current;
          reviewSnapshot = await waitForRecoveryGuardedReviewPhase(
            loadReviewScreenSnapshot(activeWorkspaceId, requestedReviewFilter, 8, reviewTimelineLimit, pinnedCardIds),
            indexedDbOpenRecoveryState,
          );
          if (isLoadCancelled() || reviewSnapshot.ownerKey !== ownerKey) return;
        }

        // A foreground read can publish a newer window while the workspace metadata is loading.
        const hasNewerWindow = hasReplacement();
        const nextResolvedReviewFilter = hasNewerWindow ? resolvedReviewFilterRef.current : reviewSnapshot.resolvedReviewFilter;
        const shouldPromoteResolvedReviewFilter = requestedReviewFilter.kind === "tags"
          && requestedReviewFilter.tags.length > 0
          && nextResolvedReviewFilter.kind === "allCards";
        const loadedSelectedReviewFilter = shouldPromoteResolvedReviewFilter
          ? nextResolvedReviewFilter
          : requestedReviewFilter;
        const loadedSelectedReviewFilterKey = serializeReviewFilterKey(loadedSelectedReviewFilter);
        const loadedReviewDataContextKey = buildReviewDataContextKey(
          activeWorkspaceId,
          ownerKey,
          loadedSelectedReviewFilterKey,
        );
        if (!hasNewerWindow) {
          const isNewReviewSession = isNewReviewSessionReason || isMissingDeckReviewFilterFallback(
            requestedReviewFilter,
            previousResolvedReviewFilter,
            nextResolvedReviewFilter,
          );
          const currentPresentedCard = presentedCardRef.current;
          const reviewWindow = reconcileReviewWindow(
            reviewSnapshot, isNewReviewSession ? [] : displayedWindow(), pendingReviewSnapshotsRef.current,
          );
          const { presentedCard: nextPresentedCard, activeQueue: nextActiveReviewQueue, timeline: nextQueueCards } = reviewWindow;
          const nextReviewSessionSignature = buildReviewSessionSignature(
            loadedSelectedReviewFilterKey,
            nextActiveReviewQueue,
            nextQueueCards,
          );
          // While a background rebuild keeps the shown card, a reordered window behind it (or a prepared card
          // kept from outside the window) must not mark in-flight ratings stale.
          const keepsPresentedCard = currentPresentedCard !== null && nextPresentedCard?.cardId === currentPresentedCard.cardId;
          if (isNewReviewSession || shouldPromoteResolvedReviewFilter || keepsPresentedCard === false) {
            applyFreshReviewSessionSignature(nextReviewSessionSignature);
          } else {
            reviewSessionSignatureRef.current = nextReviewSessionSignature;
          }

          if (isNewReviewSession) beginReviewSession();
          const isSameReviewScope = loadedWorkspaceIdRef.current === activeWorkspaceId
            && isResolvedReviewScopeEqual(
              previousResolvedReviewFilter,
              deckSummariesRef.current,
              nextResolvedReviewFilter,
              decksSnapshot.deckSummaries,
            );
          applyLoadedReviewCounts(
            reviewSnapshot.reviewCounts,
            isSameReviewScope ? reviewCountsRef.current.dueCount : reviewSnapshot.reviewCounts.dueCount,
          );
          applyReviewWindow(reviewSnapshot, reviewWindow, loadGeneration, pinnedCardIds);
        }
        setReviewTagSummaries(tagsSummary.tags);
        setLocalWorkspaceCardCount(tagsSummary.totalCards);
        setLocalHotStateStatus(isHotStateHydrated ? "hydrated" : "unhydrated");
        loadedWorkspaceIdRef.current = activeWorkspaceId;
        setTagSuggestions(toTagSuggestions(tagsSummary.tags));
        setDeckSummariesState(decksSnapshot.deckSummaries);
        loadedReviewDataContextKeyRef.current = loadedReviewDataContextKey;
        setLoadedReviewDataContextKey(loadedReviewDataContextKey);
        setHasLoadedReviewData(true);
        appliedVersionsRef.current = {
          localReadVersion,
          syncAppliedRemoteChangesVersion,
          rebuildSequence: reviewDataRebuildRequest.sequence,
        };
        if (shouldPromoteResolvedReviewFilter) {
          // A foreground read can finish before React renders the promoted selection.
          selectedReviewFilterRef.current = nextResolvedReviewFilter;
          selectedReviewFilterKeyRef.current = loadedSelectedReviewFilterKey;
          reviewDataContextKeyRef.current = loadedReviewDataContextKey;
          promoteReviewFilter(nextResolvedReviewFilter);
        }

        cacheReviewWindow(activeWorkspaceId, reviewSnapshot.ownerKey, loadedSelectedReviewFilterKey);
      } catch (error) {
        if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
          return;
        }
        if (isLoadCancelled()) {
          return;
        }

        if (isWorkspaceUnavailableError(error)) {
          setReviewLoadErrorMessage(workspaceUnavailableErrorMessage);
          return;
        }

        const observationIdentity = observationIdentityRef.current;
        captureAppOperationError(error, {
          feature: "review",
          operation: "review_data_load",
          userId: observationIdentity.userId,
          workspaceId: activeWorkspaceId,
          installationId: observationIdentity.installationId,
          entityId: null,
        });
        showCapturedTechnicalError(error);
        setReviewLoadErrorMessage(t("appError.technicalError.message"));
      }
    }

    const afterRatingWork = afterRatingWorkRef.current;
    if (afterRatingWork !== null) {
      afterRatingWorkRef.current = { ...afterRatingWork, fullRebuildCount: afterRatingWork.fullRebuildCount + 1 };
    }

    void loadReviewData();

    return () => {
      isCancelled = true;
    };
  }, [
    activeWorkspaceId,
    indexedDbOpenRecoveryState,
    localReadVersion,
    reviewDataContextKey,
    reviewDataRebuildRequest,
    syncAppliedRemoteChangesVersion,
  ]);

  async function handleReview(card: Card, rating: 0 | 1 | 2 | 3): Promise<ReviewSubmissionOutcome> {
    // Rating until its submission and in-memory update settle; non-blocking review plans read it as
    // their before/after number. A newer rating replaces an unsettled one, which is never sent.
    const afterRatingWorkSpan = startReviewAfterRatingWorkSpan();
    afterRatingWorkRef.current = {
      span: afterRatingWorkSpan,
      fullRebuildCount: 0,
    };
    try {
      return await submitReview(card, rating);
    } finally {
      const afterRatingWork = afterRatingWorkRef.current;
      if (afterRatingWork?.span === afterRatingWorkSpan) {
        afterRatingWorkRef.current = null;
        finishReviewAfterRatingWorkSpan(afterRatingWork.span, afterRatingWork.fullRebuildCount);
      }
      restartCountsRepairTimer();
    }
  }

  async function submitReview(card: Card, rating: 0 | 1 | 2 | 3): Promise<ReviewSubmissionOutcome> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return "cancelled";
    }

    const submissionOwner = ownerRef.current;
    const workspaceId = activeWorkspaceIdRef.current;
    if (workspaceId === null || ownerKey === undefined || submissionOwner.ownerKey !== ownerKey
      || loadedReviewDataContextKeyRef.current !== reviewDataContextKeyRef.current) {
      return "stale";
    }

    const submissionContext: ReviewSubmissionContext = {
      cardId: card.cardId,
      deckSummaries: deckSummariesRef.current,
      reviewSessionGeneration: reviewSessionGenerationRef.current,
      resolvedReviewFilter: resolvedReviewFilterRef.current,
      selectedReviewFilterKey: selectedReviewFilterKeyRef.current,
      workspaceId,
    };

    const isSubmissionCurrent = (): boolean => ownerRef.current === submissionOwner && isReviewSubmissionContextCurrent(
      submissionContext,
      activeWorkspaceIdRef.current,
      selectedReviewFilterKeyRef.current,
      reviewSessionGenerationRef.current,
      resolvedReviewFilterRef.current,
      deckSummariesRef.current,
    );

    setIsReviewRatingStorageFull(false);
    setErrorMessage("");
    pendingReviewSnapshotsRef.current = addPendingReviewSnapshot(pendingReviewSnapshotsRef.current, card);

    const optimisticCanonicalReviewQueue = removeCardFromReviewQueue(canonicalReviewQueueRef.current, submissionContext.cardId);
    // The card shown after a rating is the already prepared next card, so its images are decoded:
    // docs/fsrs-scheduling-logic.md#non-blocking-review
    const optimisticPresentedCard = resolveCanonicalPresentedCard(optimisticCanonicalReviewQueue, null);
    const optimisticActiveReviewQueue = buildDisplayedReviewQueue(optimisticCanonicalReviewQueue, optimisticPresentedCard);
    const optimisticQueueCards = buildDisplayedReviewTimeline(
      removeCardFromReviewQueue(queueCardsRef.current, submissionContext.cardId),
      optimisticActiveReviewQueue,
    );

    setCanonicalReviewQueueState(optimisticCanonicalReviewQueue);
    setPresentedCardState(optimisticPresentedCard);
    setQueueCardsState(optimisticQueueCards);
    setCurrentReviewSessionSignature(optimisticActiveReviewQueue, optimisticQueueCards);

    let reviewedCard: Card;
    try {
      reviewedCard = await waitForRecoveryGuardedReviewPhase(
        submitReviewItem(submissionContext.cardId, rating),
        indexedDbOpenRecoveryState,
      );
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return "cancelled";
      }
      if (ownerRef.current !== submissionOwner) return "stale";
      settledRatingVersionRef.current += 1;
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return "cancelled";
      }
      if (ownerRef.current !== submissionOwner) return "stale";
      const observationIdentity = observationIdentityRef.current;
      const isStorageFull = error instanceof IndexedDbStorageFullError;
      const rollbackGeneration = windowReadGenerationRef.current;
      let rollbackCard: Card | null = null;
      try {
        if (!isSubmissionCurrent()) return "stale";
        const rollback = await waitForRecoveryGuardedReviewPhase(
          loadReviewCardForRollback(workspaceId, submissionContext.cardId),
          indexedDbOpenRecoveryState,
        );
        if (rollback.ownerKey !== submissionOwner.ownerKey) return "stale";
        rollbackCard = rollback.card;
      } catch (rollbackError) {
        if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, rollbackError)) {
          return "cancelled";
        }
        if (!isSubmissionCurrent()) return "stale";
        console.warn("Review rollback eligibility read failed", {
          workspaceId, cardId: submissionContext.cardId, error: rollbackError,
        });
      } finally {
        // Keep the candidate in every overlapping window until its eligibility read settles.
        if (ownerRef.current === submissionOwner) {
          pendingReviewSnapshotsRef.current = removePendingReviewSnapshot(
            pendingReviewSnapshotsRef.current, submissionContext.cardId,
          );
        }
      }
      if (!isSubmissionCurrent()) return "stale";

      const expectedSubmitErrorMessage = error instanceof BrowserGuestSessionInvalidatedError
        ? t("app.sessionRestoringActionLocked")
        : error instanceof CardSuspendedError
          ? t("cardForm.status.suspended")
          : getExpectedCardMutationInlineErrorMessage(error, t("reviewEditor.errors.cardNotFound"));
      if (!isStorageFull && expectedSubmitErrorMessage === null) {
        captureAppOperationError(error, {
          feature: "review",
          operation: "review_submit",
          userId: observationIdentity.userId,
          workspaceId: submissionContext.workspaceId,
          installationId: observationIdentity.installationId,
          entityId: submissionContext.cardId,
        });
      }

      lastWindowBeforeRollbackRef.current = Math.max(lastWindowBeforeRollbackRef.current, rollbackGeneration);
      const latestWindow = appliedWindowRef.current;
      if (latestWindow !== null && latestWindow.generation > rollbackGeneration
        && latestWindow.pinnedCardIds?.has(submissionContext.cardId)) {
        rollbackCard = latestWindow.eligiblePinnedCards.find((pin) => pin.cardId === submissionContext.cardId) ?? null;
      }
      const isRollbackCardPreservable = rollbackCard !== null
        && isPreservablePresentedCard(rollbackCard, resolvedReviewFilterRef.current, deckSummariesRef.current, Date.now());
      const remainingQueue = removeCardFromReviewQueue(
        canonicalReviewQueueRef.current,
        submissionContext.cardId,
      );
      const rollbackPresentedCard = isRollbackCardPreservable
        ? rollbackCard
        : presentedCardRef.current?.cardId === submissionContext.cardId
          ? resolveCanonicalPresentedCard(remainingQueue, null)
          : presentedCardRef.current;
      const rollbackCanonicalReviewQueue = isRollbackCardPreservable
        ? keepPreparedNextCard(remainingQueue, rollbackPresentedCard, presentedCardRef.current)
        : remainingQueue;
      const rollbackActiveReviewQueue = buildDisplayedReviewQueue(rollbackCanonicalReviewQueue, rollbackPresentedCard);
      const rollbackQueueCards = buildDisplayedReviewTimeline(
        removeCardFromReviewQueue(queueCardsRef.current, submissionContext.cardId),
        rollbackActiveReviewQueue,
      );

      setCanonicalReviewQueueState(rollbackCanonicalReviewQueue);
      setPresentedCardState(rollbackPresentedCard);
      setQueueCardsState(rollbackQueueCards);
      setCurrentReviewSessionSignature(rollbackActiveReviewQueue, rollbackQueueCards);
      cacheReviewWindow(workspaceId, ownerKey, submissionContext.selectedReviewFilterKey);
      if (!isRollbackCardPreservable) isCountsRefreshAfterRatingsNeededRef.current = true;
      if (isStorageFull) {
        if (isRollbackCardPreservable) {
          setIsReviewRatingStorageFull(true);
        } else {
          setErrorMessage(t("reviewScreen.errors.storageFull"));
        }
      } else if (expectedSubmitErrorMessage !== null) {
        setErrorMessage(expectedSubmitErrorMessage);
      } else {
        showCapturedTechnicalError(error);
        setErrorMessage(t("appError.technicalError.message"));
      }
      track({
        name: "review_answer_failed",
        reason: toAnalyticsReviewAnswerFailureReason(error),
      });
      return "failed";
    }

    if (!isSubmissionCurrent()) {
      pendingReviewSnapshotsRef.current = removePendingReviewSnapshot(
        pendingReviewSnapshotsRef.current,
        submissionContext.cardId,
      );
      return "stale";
    }

    const pendingReviewSnapshotsBeforeClear = pendingReviewSnapshotsRef.current;
    pendingReviewSnapshotsRef.current = removePendingReviewSnapshot(pendingReviewSnapshotsRef.current, submissionContext.cardId);
    const {
      canonicalReviewQueue: nextCanonicalReviewQueue,
      presentedCard: nextPresentedCard,
    } = applyRatedCardLocally(reviewedCard);

    if (nextCanonicalReviewQueue.length <= 4 && reviewQueueCursorRef.current !== null) {
      try {
        const currentWorkspaceId = activeWorkspaceIdRef.current;
        const requestedReviewQueueCursor = reviewQueueCursorRef.current;
        const chunkGeneration = appliedWindowRef.current?.generation;
        if (currentWorkspaceId === null) {
          throw new Error(workspaceUnavailableErrorMessage);
        }

        const excludedCardIds = buildReviewQueueChunkExcludedCardIds(
          nextCanonicalReviewQueue,
          nextPresentedCard,
          pendingReviewSnapshotsBeforeClear,
          new Set([submissionContext.cardId]),
        );
        const nextChunk = await waitForRecoveryGuardedReviewPhase(
          loadReviewQueueChunk(
            currentWorkspaceId,
            resolvedReviewFilterRef.current,
            requestedReviewQueueCursor,
            8 - nextCanonicalReviewQueue.length,
            excludedCardIds,
          ),
          indexedDbOpenRecoveryState,
        );
        if (indexedDbOpenRecoveryState.hasFailed()) {
          return "cancelled";
        }
        if (!isSubmissionCurrent()) {
          return "stale";
        }

        if (nextChunk.ownerKey !== submissionOwner.ownerKey) return "stale";
        if (chunkGeneration !== appliedWindowRef.current?.generation) {
          // A newer window may have removed a held card or moved it to the future preview.
          if (reviewQueueCursorRef.current === null || nextChunk.cards.length === 0 || canonicalReviewQueueRef.current.length >= 8) {
            return "saved";
          }
          const now = Date.now();
          const stillDue = nextChunk.cards.every((card) => queueCardsRef.current.some((fresh) =>
            fresh.cardId === card.cardId && fresh.updatedAt === card.updatedAt && isCardDue(fresh, now),
          ));
          if (!stillDue) return "saved";
        }
        const refreshedCanonicalReviewQueue = removeCardFromReviewQueue(
          canonicalReviewQueueRef.current,
          submissionContext.cardId,
        );
        const refreshedPresentedCard = presentedCardRef.current?.cardId === submissionContext.cardId
          ? resolveCanonicalPresentedCard(refreshedCanonicalReviewQueue, null)
          : presentedCardRef.current;
        const refreshedPendingReviewSnapshots = pendingReviewSnapshotsRef.current;
        const refreshedExcludedCardIds = buildReviewQueueChunkExcludedCardIds(
          refreshedCanonicalReviewQueue,
          refreshedPresentedCard,
          refreshedPendingReviewSnapshots,
          new Set([submissionContext.cardId]),
        );
        const remainingCapacity = Math.max(0, 8 - refreshedCanonicalReviewQueue.length);
        const eligibleChunkCards = nextChunk.cards.filter((chunkCard) => refreshedExcludedCardIds.has(chunkCard.cardId) === false);
        const chunkCards = eligibleChunkCards.slice(0, remainingCapacity);
        const nextReviewQueueCursor = chunkCards.length < eligibleChunkCards.length
          ? requestedReviewQueueCursor
          : nextChunk.nextCursor;
        const replenishedCanonicalReviewQueue = [...refreshedCanonicalReviewQueue, ...chunkCards];
        const replenishedActiveReviewQueue = buildDisplayedReviewQueue(replenishedCanonicalReviewQueue, refreshedPresentedCard);
        const replenishedQueueCards = buildDisplayedReviewTimeline(queueCardsRef.current, replenishedActiveReviewQueue);

        setCanonicalReviewQueueState(replenishedCanonicalReviewQueue);
        setPresentedCardState(refreshedPresentedCard);
        setReviewQueueCursorState(nextReviewQueueCursor);
        setQueueCardsState(replenishedQueueCards);
        setCurrentReviewSessionSignature(replenishedActiveReviewQueue, replenishedQueueCards);
      } catch (error) {
        if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
          return "cancelled";
        }
        if (!isSubmissionCurrent()) {
          return "stale";
        }

        if (isWorkspaceUnavailableError(error)) {
          setErrorMessage(workspaceUnavailableErrorMessage);
          return "saved";
        }

        const observationIdentity = observationIdentityRef.current;
        captureAppOperationError(error, {
          feature: "review",
          operation: "review_replenish",
          userId: observationIdentity.userId,
          workspaceId: submissionContext.workspaceId,
          installationId: observationIdentity.installationId,
          entityId: submissionContext.cardId,
        });
        showCapturedTechnicalError(error);
        setErrorMessage(t("appError.technicalError.message"));
        return "saved";
      }
    }

    return "saved";
  }

  return {
    activeReviewQueue,
    deckSummaries: visibleDeckSummaries,
    handleReview,
    hasLoadedReviewData: visibleHasLoadedReviewData,
    isInitialReviewLoad,
    isReviewLoading: isCurrentReviewDataContextLoaded === false,
    localWorkspaceCardCount: visibleLocalWorkspaceCardCount,
    nextDueAtMillis: isCurrentReviewDataContextLoaded ? nextDueRefresh?.dueAtMillis ?? null : null,
    queueCards: isCurrentReviewDataContextLoaded ? queueCards : [],
    resolvedReviewFilter: visibleReviewFilter,
    reviewCounts: isCurrentReviewDataContextLoaded ? reviewCounts : createEmptyReviewCounts(),
    reviewLoadErrorMessage: visibleReviewLoadErrorMessage,
    reviewLoadingSnapshot,
    reviewRatingErrorMessage: isReviewRatingStorageFull && isCurrentReviewDataContextLoaded
      ? t("reviewScreen.errors.storageFull")
      : "",
    reviewSessionId,
    reviewTagSummaries: isCurrentWorkspaceLoaded ? reviewTagSummaries : [],
    selectedReviewFilterTitle: filterTitle(visibleReviewFilter, visibleDeckSummaries),
    tagSuggestions: isCurrentWorkspaceLoaded ? tagSuggestions : [],
  };
}
