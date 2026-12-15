import { useEffect, useRef, useState } from "react";
import { toAnalyticsReviewAnswerFailureReason, track } from "../../../analytics";
import { BrowserGuestSessionInvalidatedError } from "../../../api/transport/transport";
import { ALL_CARDS_REVIEW_FILTER, CardSuspendedError } from "../../../appData/domain";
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
import {
  loadLocalReviewSequence,
  loadReviewQueueChunk,
  loadReviewScreenSnapshot,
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
  filterExcludedReviewCards,
  filterPendingReviewCards,
  insertReviewedCardIntoTimeline,
  isCardInReviewScope,
  isMissingDeckReviewFilterFallback,
  isPreservablePresentedCard,
  isResolvedReviewScopeEqual,
  isReviewSessionSignatureCompatible,
  isReviewSessionSignatureEqual,
  isReviewSubmissionContextCurrent,
  keepPreparedNextCard,
  loadPresentedCardForPreservation,
  loadReviewCardIfStillInReview,
  removeCardFromReviewQueue,
  removePendingReviewSnapshot,
  resolveCanonicalPresentedCard,
  resolveFilteredPresentedCard,
  resolveReviewDataRebuildReason,
  resolveReviewFilterTitle,
  reviewLongAbsenceThreshold,
  reviewSafetyRebuildInterval,
  reviewTimelineLimit,
  selectPreparedNextCard,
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
  getCardById: (cardId: string) => Promise<Card>;
  installationId: string | null;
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
  dueAtMillis: number;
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

function buildReviewDataContextKey(workspaceId: string | null, reviewFilterKey: string): string {
  return JSON.stringify([workspaceId, reviewFilterKey]);
}

function toLocalDateKey(timestamp: number): string {
  return new Date(timestamp).toDateString();
}

// A new object re-arms the timer even for an unchanged due time, such as after a clamped timeout.
function nextDueRefreshFrom(dueAtMillis: number | null): NextDueRefresh | null {
  return dueAtMillis === null ? null : { dueAtMillis };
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
    getCardById,
    installationId,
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
  const [selectedReviewFilterTitle, setSelectedReviewFilterTitle] = useState<string>(t("filters.allCards"));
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
  const activeWorkspaceIdRef = useRef<string | null>(activeWorkspaceId);
  const loadedWorkspaceIdRef = useRef<string | null>(null);
  const canonicalReviewQueueRef = useRef<ReadonlyArray<Card>>([]);
  const deckSummariesRef = useRef<ReadonlyArray<DeckSummary>>([]);
  const pendingReviewSnapshotsRef = useRef<ReadonlyMap<string, PendingReviewSnapshot>>(new Map());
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
  const getCardByIdRef = useRef<(cardId: string) => Promise<Card>>(getCardById);
  const selectReviewFilterRef = useRef<(reviewFilter: ReviewFilter) => void>(selectReviewFilter);
  const reviewDataContextKey = buildReviewDataContextKey(activeWorkspaceId, selectedReviewFilterKey);
  const reviewDataContextKeyRef = useRef<string>(reviewDataContextKey);
  const loadedReviewDataContextKeyRef = useRef<string | null>(null);
  const appliedVersionsRef = useRef<AppliedReviewDataVersions | null>(null);
  const afterRatingWorkRef = useRef<PendingReviewAfterRatingWork | null>(null);
  const hiddenAtTimestampRef = useRef<number | null>(null);
  const observedDateKeyRef = useRef(toLocalDateKey(Date.now()));
  const reviewDataLoadGenerationRef = useRef<number>(0);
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
  const reviewLoadingSnapshot = activeWorkspaceId === null
    ? null
    : readReviewLoadingSnapshot(activeWorkspaceId, selectedReviewFilter);
  const isCurrentReviewDataContextLoaded = loadedReviewDataContextKey === reviewDataContextKey;
  const isCurrentWorkspaceLoaded = loadedWorkspaceIdRef.current === activeWorkspaceId;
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
  const visibleSelectedReviewFilterTitle = isCurrentReviewDataContextLoaded
    ? selectedReviewFilterTitle
    : resolveReviewFilterTitle(
      selectedReviewFilter,
      visibleDeckSummaries,
      t("filters.allCards"),
      t("reviewFilterMenu.noTags"),
      formatCount(
        selectedReviewFilter.kind === "tags" ? selectedReviewFilter.tags.length : 0,
        messages.common.countLabels.tag,
      ),
    );
  const preparedImagesCurrentCard = activeReviewQueue[0] ?? null;
  const preparedImagesNextCard = activeReviewQueue[1] ?? null;
  const preparedImagesCurrentFrontText = preparedImagesCurrentCard?.frontText ?? "";
  const preparedImagesCurrentBackText = preparedImagesCurrentCard?.backText ?? "";
  const preparedImagesNextFrontText = preparedImagesNextCard?.frontText ?? "";
  const preparedImagesNextBackText = preparedImagesNextCard?.backText ?? "";
  activeWorkspaceIdRef.current = activeWorkspaceId;
  selectedReviewFilterKeyRef.current = selectedReviewFilterKey;
  selectedReviewFilterRef.current = selectedReviewFilter;
  getCardByIdRef.current = getCardById;
  selectReviewFilterRef.current = selectReviewFilter;
  reviewDataContextKeyRef.current = reviewDataContextKey;
  observationIdentityRef.current = {
    userId,
    installationId,
  };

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
      // A timer still pending for a card that is already due must keep running.
      setNextDueRefresh((currentRefresh) => currentRefresh !== null && currentRefresh.dueAtMillis <= nowTimestamp
        ? currentRefresh
        : nextDueRefreshFrom(nextDueAtMillisAfterLocalReview(
          currentRefresh?.dueAtMillis ?? null,
          reviewedCard,
          nowTimestamp,
        )));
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

  function applyLoadedReviewCounts(snapshotCounts: ReviewCounts, dueCountDuringOverlap: number): ReviewCounts {
    const loadOverlappedRating = pendingReviewSnapshotsRef.current.size > 0;
    const nextReviewCounts = loadOverlappedRating
      ? { ...snapshotCounts, dueCount: dueCountDuringOverlap }
      : snapshotCounts;
    setReviewCountsState(nextReviewCounts);
    isCountsRefreshAfterRatingsNeededRef.current = loadOverlappedRating;
    restartCountsRepairTimer();
    return nextReviewCounts;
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

    const loadGeneration = reviewDataLoadGenerationRef.current;
    let observedRatingVersion = settledRatingVersionRef.current;
    const reviewFilter = resolvedReviewFilterRef.current;
    const isRefreshCancelled = (): boolean => indexedDbOpenRecoveryState.hasFailed()
      || loadGeneration !== reviewDataLoadGenerationRef.current
      || contextKey !== reviewDataContextKeyRef.current;
    try {
      const reviewSnapshot = await waitForRecoveryGuardedReviewPhase(
        loadReviewScreenSnapshot(workspaceId, reviewFilter, 8, reviewTimelineLimit),
        indexedDbOpenRecoveryState,
      );
      // The snapshot may already include a rating whose save finished while this refresh was waiting.
      while (isRefreshCancelled() === false && observedRatingVersion !== settledRatingVersionRef.current) {
        observedRatingVersion = settledRatingVersionRef.current;
        if (await readLocalReviewSequenceForOverlap(workspaceId) > reviewSnapshot.localReviewSequence) {
          if (isRefreshCancelled() === false) {
            isCountsRefreshAfterRatingsNeededRef.current = true;
            restartCountsRepairTimer();
          }
          return;
        }
      }
      if (isRefreshCancelled()) {
        return;
      }

      const pendingReviewSnapshots = pendingReviewSnapshotsRef.current;
      const freshCanonicalReviewQueue = filterPendingReviewCards(reviewSnapshot.cards, pendingReviewSnapshots);
      const currentPresentedCard = presentedCardRef.current;
      const nextPresentedCard = resolveFilteredPresentedCard(
        freshCanonicalReviewQueue,
        currentPresentedCard,
        pendingReviewSnapshots,
        new Set(),
      );
      // Only time passed since the last load, so a prepared card outside the fresh window is still due.
      const currentPreparedNextCard = selectPreparedNextCard(
        buildDisplayedReviewQueue(canonicalReviewQueueRef.current, currentPresentedCard),
      );
      const nextPreparedNextCard = currentPreparedNextCard === null
        || pendingReviewSnapshots.has(currentPreparedNextCard.cardId)
        ? null
        : freshCanonicalReviewQueue.find((card) => card.cardId === currentPreparedNextCard.cardId) ?? currentPreparedNextCard;
      const nextCanonicalReviewQueue = keepPreparedNextCard(freshCanonicalReviewQueue, nextPresentedCard, nextPreparedNextCard);
      const nextActiveReviewQueue = buildDisplayedReviewQueue(nextCanonicalReviewQueue, nextPresentedCard);
      const nextQueueCards = buildDisplayedReviewTimeline(
        filterPendingReviewCards(reviewSnapshot.timelineCards, pendingReviewSnapshots),
        nextActiveReviewQueue,
      );

      setCanonicalReviewQueueState(nextCanonicalReviewQueue);
      setPresentedCardState(nextPresentedCard);
      setReviewQueueCursorState(reviewSnapshot.nextCursor);
      setQueueCardsState(nextQueueCards);
      setCurrentReviewSessionSignature(nextActiveReviewQueue, nextQueueCards);
      applyLoadedReviewCounts(reviewSnapshot.reviewCounts, reviewCountsRef.current.dueCount);
      setNextDueRefresh(nextDueRefreshFrom(reviewSnapshot.nextDueAtMillis));
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      if (contextKey !== reviewDataContextKeyRef.current) {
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
    if (nextDueRefresh === null) {
      return undefined;
    }

    const nextDueTimeoutId = window.setTimeout(() => {
      // Marks the timer as no longer pending; the refresh schedules the next one.
      setNextDueRefresh(null);
      void refreshReviewQueueWindow();
    }, delayUntilNextDueMillis(nextDueRefresh.dueAtMillis, Date.now()));
    return () => {
      window.clearTimeout(nextDueTimeoutId);
    };
    // Re-armed only when nextDueRefresh changes; the refresh reads everything else through refs.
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

    function handleVisibilityChange(): void {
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
    // rebuildReviewData only calls a stable state setter.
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
      // Filter promotion and Activity reconnects can replay an applied load. The rearmed due
      // timer handles elapsed time with a bounded refresh that keeps the presented card.
      restartCountsRepairTimer();
      return;
    }

    let isCancelled = false;
    // Read through refs: a new callback or filter object identity alone is not a rebuild reason.
    const requestedReviewFilter = selectedReviewFilterRef.current;
    const loadCardById = getCardByIdRef.current;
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
    reviewDataLoadGenerationRef.current += 1;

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

        const [
          reviewSnapshot,
          tagsSummary,
          decksSnapshot,
          isHotStateHydrated,
        ] = await waitForRecoveryGuardedReviewPhase(Promise.all([
          waitForRecoveryGuardedReviewPhase(
            loadReviewScreenSnapshot(activeWorkspaceId, requestedReviewFilter, 8, reviewTimelineLimit),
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
        if (indexedDbOpenRecoveryState.hasFailed()) {
          return;
        }
        if (isCancelled) {
          return;
        }

        const pendingReviewSnapshotsBeforePresentation = pendingReviewSnapshotsRef.current;
        const canonicalReviewQueueBeforePresentation = filterPendingReviewCards(
          reviewSnapshot.cards,
          pendingReviewSnapshotsBeforePresentation,
        );
        const nextResolvedReviewFilter = reviewSnapshot.resolvedReviewFilter;
        const shouldPromoteResolvedReviewFilter = requestedReviewFilter.kind === "tags"
          && requestedReviewFilter.tags.length > 0
          && nextResolvedReviewFilter.kind === "allCards";
        const loadedSelectedReviewFilter = shouldPromoteResolvedReviewFilter
          ? nextResolvedReviewFilter
          : requestedReviewFilter;
        const loadedSelectedReviewFilterKey = serializeReviewFilterKey(loadedSelectedReviewFilter);
        const loadedReviewDataContextKey = buildReviewDataContextKey(
          activeWorkspaceId,
          loadedSelectedReviewFilterKey,
        );
        const nextSelectedReviewFilterTitle = resolveReviewFilterTitle(
          nextResolvedReviewFilter,
          decksSnapshot.deckSummaries,
          t("filters.allCards"),
          t("reviewFilterMenu.noTags"),
          formatCount(
            nextResolvedReviewFilter.kind === "tags" ? nextResolvedReviewFilter.tags.length : 0,
            messages.common.countLabels.tag,
          ),
        );
        const isNewReviewSession = isNewReviewSessionReason || isMissingDeckReviewFilterFallback(
          requestedReviewFilter,
          previousResolvedReviewFilter,
          nextResolvedReviewFilter,
        );
        const previousPresentedCard = isNewReviewSession ? null : presentedCardRef.current;
        const previousPreparedNextCard = isNewReviewSession
          ? null
          : selectPreparedNextCard(buildDisplayedReviewQueue(canonicalReviewQueueRef.current, previousPresentedCard));
        const [stillReviewedPresentedCard, stillReviewedPreparedNextCard] = await waitForRecoveryGuardedReviewPhase(
          Promise.all([previousPresentedCard, previousPreparedNextCard].map((card) => loadReviewCardIfStillInReview(
            canonicalReviewQueueBeforePresentation,
            card,
            nextResolvedReviewFilter,
            decksSnapshot.deckSummaries,
            loadCardById,
          ))),
          indexedDbOpenRecoveryState,
        );
        while (isCancelled === false
          && indexedDbOpenRecoveryState.hasFailed() === false
          && observedRatingVersion !== settledRatingVersionRef.current
        ) {
          observedRatingVersion = settledRatingVersionRef.current;
          if (await readLocalReviewSequenceForOverlap(activeWorkspaceId) > reviewSnapshot.localReviewSequence) {
            if (isCancelled === false && indexedDbOpenRecoveryState.hasFailed() === false) {
              await loadReviewData();
            }
            return;
          }
        }
        if (isCancelled || indexedDbOpenRecoveryState.hasFailed()) {
          return;
        }
        const pendingReviewSnapshotsAfterPresentation = pendingReviewSnapshotsRef.current;
        const currentPresentedCard = presentedCardRef.current;
        // Drop the previously presented card if a concurrent handleReview already advanced past it,
        // so this snapshot completion does not undo a submit that landed while we were resolving.
        const stalePresentedCardIds: ReadonlySet<string> = previousPresentedCard !== null
          && currentPresentedCard?.cardId !== previousPresentedCard.cardId
          ? new Set([previousPresentedCard.cardId])
          : new Set();
        const freshCanonicalReviewQueue = filterExcludedReviewCards(
          reviewSnapshot.cards,
          pendingReviewSnapshotsAfterPresentation,
          stalePresentedCardIds,
        );
        const loadedTimeline = filterPendingReviewCards(reviewSnapshot.timelineCards, pendingReviewSnapshotsAfterPresentation);
        // The shown card stays while still in review; if it left, the prepared next card takes its place:
        // docs/fsrs-scheduling-logic.md#non-blocking-review
        // A rating during the lookup showed the prepared next card, so its lookup decides whether it stays.
        const nextPresentedCard = resolveFilteredPresentedCard(
          freshCanonicalReviewQueue,
          stalePresentedCardIds.size === 0
            ? stillReviewedPresentedCard ?? stillReviewedPreparedNextCard
            : currentPresentedCard !== null && currentPresentedCard.cardId === previousPreparedNextCard?.cardId
              ? stillReviewedPreparedNextCard
              : currentPresentedCard,
          pendingReviewSnapshotsAfterPresentation,
          stalePresentedCardIds,
        );
        // The prepared next card stays while still in review; one that left, or was promoted, is re-prepared.
        // A card prepared by a rating during this load was not looked up, so it stays only inside the window.
        const currentPreparedNextCard = isNewReviewSession
          ? null
          : selectPreparedNextCard(buildDisplayedReviewQueue(canonicalReviewQueueRef.current, currentPresentedCard));
        const nextPreparedNextCard = currentPreparedNextCard === null
          || currentPreparedNextCard.cardId === nextPresentedCard?.cardId
          || stalePresentedCardIds.has(currentPreparedNextCard.cardId)
          ? null
          : freshCanonicalReviewQueue.find((card) => card.cardId === currentPreparedNextCard.cardId)
            ?? (stillReviewedPreparedNextCard?.cardId === currentPreparedNextCard.cardId ? stillReviewedPreparedNextCard : null);
        const nextCanonicalReviewQueue = keepPreparedNextCard(freshCanonicalReviewQueue, nextPresentedCard, nextPreparedNextCard);
        const nextActiveReviewQueue = buildDisplayedReviewQueue(nextCanonicalReviewQueue, nextPresentedCard);
        const nextQueueCards = buildDisplayedReviewTimeline(loadedTimeline, nextActiveReviewQueue);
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

        if (isNewReviewSession) {
          setReviewSessionId((id) => id + 1);
          setIsReviewRatingStorageFull(false);
        }
        const isSameReviewScope = loadedWorkspaceIdRef.current === activeWorkspaceId
          && isResolvedReviewScopeEqual(
            previousResolvedReviewFilter,
            deckSummariesRef.current,
            nextResolvedReviewFilter,
            decksSnapshot.deckSummaries,
          );
        const nextReviewCounts = applyLoadedReviewCounts(
          reviewSnapshot.reviewCounts,
          isSameReviewScope ? reviewCountsRef.current.dueCount : reviewSnapshot.reviewCounts.dueCount,
        );
        setResolvedReviewFilterState(nextResolvedReviewFilter);
        setSelectedReviewFilterTitle(nextSelectedReviewFilterTitle);
        setCanonicalReviewQueueState(nextCanonicalReviewQueue);
        setPresentedCardState(nextPresentedCard);
        setNextDueRefresh(nextDueRefreshFrom(reviewSnapshot.nextDueAtMillis));
        setReviewQueueCursorState(reviewSnapshot.nextCursor);
        setQueueCardsState(nextQueueCards);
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
          promoteReviewFilter(nextResolvedReviewFilter);
        }

        try {
          writeReviewLoadingSnapshot({
            version: 1,
            workspaceId: activeWorkspaceId,
            selectedReviewFilterKey: loadedSelectedReviewFilterKey,
            resolvedReviewFilterTitle: nextSelectedReviewFilterTitle,
            reviewCounts: nextReviewCounts,
            currentCard: nextActiveReviewQueue[0] === undefined ? null : buildReviewLoadingCardPreview(nextActiveReviewQueue[0]),
            queuePreview: nextQueueCards
              .slice(0, 6)
              .map((card) => buildReviewLoadingCardPreview(card)),
            savedAt: new Date().toISOString(),
          });
        } catch (error) {
          console.warn("Review loading snapshot write failed", { workspaceId: activeWorkspaceId, error });
        }
      } catch (error) {
        if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
          return;
        }
        if (isCancelled) {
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

    if (loadedReviewDataContextKeyRef.current !== reviewDataContextKeyRef.current) {
      return "stale";
    }

    const submissionContext: ReviewSubmissionContext = {
      cardId: card.cardId,
      deckSummaries: deckSummariesRef.current,
      reviewSessionGeneration: reviewSessionGenerationRef.current,
      resolvedReviewFilter: resolvedReviewFilterRef.current,
      selectedReviewFilterKey: selectedReviewFilterKeyRef.current,
      workspaceId: activeWorkspaceIdRef.current,
    };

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
      settledRatingVersionRef.current += 1;
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return "cancelled";
      }
      const observationIdentity = observationIdentityRef.current;
      pendingReviewSnapshotsRef.current = removePendingReviewSnapshot(
        pendingReviewSnapshotsRef.current,
        submissionContext.cardId,
      );
      if (
        isReviewSubmissionContextCurrent(
          submissionContext,
          activeWorkspaceIdRef.current,
          selectedReviewFilterKeyRef.current,
          reviewSessionGenerationRef.current,
          resolvedReviewFilterRef.current,
          deckSummariesRef.current,
        ) === false
      ) {
        return "stale";
      }

      const isStorageFull = error instanceof IndexedDbStorageFullError;
      let rollbackCard: Card | null = null;
      try {
        rollbackCard = await waitForRecoveryGuardedReviewPhase(
          loadPresentedCardForPreservation(submissionContext.cardId, getCardById),
          indexedDbOpenRecoveryState,
        );
        if (indexedDbOpenRecoveryState.hasFailed()) {
          return "cancelled";
        }
      } catch (rollbackError) {
        if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, rollbackError)) {
          return "cancelled";
        }
        if (isStorageFull) {
          rollbackCard = canonicalReviewQueueRef.current.find((queuedCard) => queuedCard.cardId === card.cardId) ?? card;
        }
      }
      const currentResolvedReviewFilter = resolvedReviewFilterRef.current;
      const currentDeckSummaries = deckSummariesRef.current;
      if (
        isReviewSubmissionContextCurrent(
          submissionContext,
          activeWorkspaceIdRef.current,
          selectedReviewFilterKeyRef.current,
          reviewSessionGenerationRef.current,
          currentResolvedReviewFilter,
          currentDeckSummaries,
        ) === false
      ) {
        return "stale";
      }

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

      const isRollbackCardPreservable = rollbackCard !== null
        && isPreservablePresentedCard(rollbackCard, currentResolvedReviewFilter, currentDeckSummaries, Date.now());
      const rollbackCanonicalReviewQueue = removeCardFromReviewQueue(
        canonicalReviewQueueRef.current,
        submissionContext.cardId,
      );
      const rollbackPresentedCard = isRollbackCardPreservable
        ? rollbackCard
        : resolveCanonicalPresentedCard(rollbackCanonicalReviewQueue, null);
      const rollbackActiveReviewQueue = buildDisplayedReviewQueue(rollbackCanonicalReviewQueue, rollbackPresentedCard);
      const rollbackQueueCards = buildDisplayedReviewTimeline(
        removeCardFromReviewQueue(queueCardsRef.current, submissionContext.cardId),
        rollbackActiveReviewQueue,
      );

      setCanonicalReviewQueueState(rollbackCanonicalReviewQueue);
      setPresentedCardState(rollbackPresentedCard);
      setQueueCardsState(rollbackQueueCards);
      setCurrentReviewSessionSignature(rollbackActiveReviewQueue, rollbackQueueCards);
      if (isStorageFull) {
        setIsReviewRatingStorageFull(isRollbackCardPreservable);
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

    if (
      isReviewSubmissionContextCurrent(
        submissionContext,
        activeWorkspaceIdRef.current,
        selectedReviewFilterKeyRef.current,
        reviewSessionGenerationRef.current,
        resolvedReviewFilterRef.current,
        deckSummariesRef.current,
      ) === false
    ) {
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
        if (
          isReviewSubmissionContextCurrent(
            submissionContext,
            activeWorkspaceIdRef.current,
            selectedReviewFilterKeyRef.current,
            reviewSessionGenerationRef.current,
            resolvedReviewFilterRef.current,
            deckSummariesRef.current,
          ) === false
        ) {
          return "stale";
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
        if (
          isReviewSubmissionContextCurrent(
            submissionContext,
            activeWorkspaceIdRef.current,
            selectedReviewFilterKeyRef.current,
            reviewSessionGenerationRef.current,
            resolvedReviewFilterRef.current,
            deckSummariesRef.current,
          ) === false
        ) {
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
    resolvedReviewFilter: isCurrentReviewDataContextLoaded ? resolvedReviewFilter : selectedReviewFilter,
    reviewCounts: isCurrentReviewDataContextLoaded ? reviewCounts : createEmptyReviewCounts(),
    reviewLoadErrorMessage: visibleReviewLoadErrorMessage,
    reviewLoadingSnapshot,
    reviewRatingErrorMessage: isReviewRatingStorageFull && isCurrentReviewDataContextLoaded
      ? t("reviewScreen.errors.storageFull")
      : "",
    reviewSessionId,
    reviewTagSummaries: isCurrentWorkspaceLoaded ? reviewTagSummaries : [],
    selectedReviewFilterTitle: visibleSelectedReviewFilterTitle,
    tagSuggestions: isCurrentWorkspaceLoaded ? tagSuggestions : [],
  };
}
