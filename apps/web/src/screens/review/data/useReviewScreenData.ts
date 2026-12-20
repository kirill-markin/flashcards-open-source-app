import { useContext, useEffect, useInsertionEffect, useLayoutEffect, useRef, useState } from "react";
import { toAnalyticsReviewAnswerFailureReason, track } from "../../../analytics";
import { ALL_CARDS_REVIEW_FILTER, CardSuspendedError, isCardDue, isReviewFilterEqual, matchesDeckFilterDefinition } from "../../../appData/domain";
import { notifyReviewDeferralChanges, subscribeToReviewDeferralChanges } from "../../../appData/sync/engine/otherTabWorkspaceChanges";
import {
  delayUntilNextDueMillis,
  dueCountAfterLocalReview,
  earlierReviewTime,
  reviewDeferralCountPatch,
  nextDueAtMillisAfterLocalReview,
  reviewCountsRepairDelay,
  useReviewDeferralChecks,
} from "../../../appData/review/localReviewSchedule";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
  useAppErrorDialog,
} from "../../../appError/AppErrorContext";
import { ChatReviewContext } from "../../../chat/handoff/ChatReviewHandoff";
import { useI18n } from "../../../i18n";
import { loadDecksListSnapshot } from "../../../localDb/cards/decks";
import { IndexedDbStorageFullError } from "../../../localDb/core/indexedDbStorageFull";
import type { StudyCommit } from "../../../localDb/reviews/studyActions";
import { ReviewCardUnavailableError } from "../../../localDb/reviews/reviewModes";
import {
  canPresentReviewCard, loadReviewCardForRollback, loadReviewDeferralCards, reviewScreenOwnerKey, type ReviewUndoPin,
} from "../../../localDb/reviews/reviewSchedule";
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
import type {
  Card,
  CloudSettings,
  Deck,
  DeckSummary,
  ReviewCounts,
  ReviewFilter,
  TagSuggestion,
  WorkspaceTagSummary,
} from "../../../types";
import {
  buildReviewLoadingCardPreview,
  invalidateReviewLoadingSnapshots,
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
  reconcileReviewDeferralCards,
  reconcileReviewWindow,
  removeCardFromReviewQueue,
  removePendingReviewSnapshot,
  resolveCanonicalPresentedCard,
  resolveReviewDataRebuildReason,
  resolveReviewFilterTitle,
  reviewLongAbsenceThreshold,
  reviewQueuePreview,
  reviewSafetyRebuildInterval,
  reviewTimelineLimit,
  startsNewReviewSession,
  toTagSuggestions,
  type PendingReviewSnapshot,
  type ReviewDataRebuildReason,
  type ReviewSessionSignature,
  type ReviewSubmissionContext,
} from "./reviewScreenDataState";
import { studyActionError } from "./useStudyHistory";

type UseReviewScreenDataParams = Readonly<{
  activeWorkspaceId: string | null;
  appErrorMessage: string;
  cloudSettings: CloudSettings | null;
  isSyncing: boolean;
  localReadVersion: number;
  selectReviewFilter: (reviewFilter: ReviewFilter) => void;
  selectedReviewFilter: ReviewFilter;
  setErrorMessage: (message: string) => void;
  submitReviewItem: (card: Card, rating: 0 | 1 | 2 | 3, filter: ReviewFilter, reviewPin?: ReviewUndoPin) => Promise<Card>;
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

type ReviewDeferralAction = Readonly<{
  deferredUntilMillis: number;
  save: (reviewPin?: ReviewUndoPin) => Promise<void>;
}>;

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
  handleReviewLater: (card: Card, action: ReviewDeferralAction) => Promise<ReviewSubmissionOutcome>;
  restoreStudy: (result: StudyCommit) => number;
  reviewPin: ReviewUndoPin | undefined;
  notifyLocalDeferral: (cardId: string) => void;
  hasPendingDeferralChecks: boolean;
  isReviewPromotionPending: boolean;
  retryReviewWindow: () => Promise<void>;
  hasLoadedReviewData: boolean;
  hasTimelineContinuation: boolean;
  isRestoredTimelinePending: boolean;
  timelineCardCount: number;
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
  const chatReview = useContext(ChatReviewContext);
  const { formatCount, messages, t } = useI18n();
  const { indexedDbOpenRecoveryState, showCapturedTechnicalError } = useAppErrorDialog();
  const [canonicalReviewQueue, setCanonicalReviewQueue] = useState<ReadonlyArray<Card>>([]);
  const [queueCards, setQueueCards] = useState<ReadonlyArray<Card>>([]);
  const [hasTimelineContinuation, setHasTimelineContinuation] = useState(false);
  const [restoredTimelineStatus, setRestoredTimelineStatus] = useState<"ready" | "loading" | "failed">("ready");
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
  const sessionIdRef = useRef(0);
  const restoredRefill = useRef<symbol | null>(null);
  const [isPreparingRestoredQueue, setIsPreparingRestoredQueue] = useState(false);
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
  const checks = useReviewDeferralChecks();
  const { batch: checkingDeferrals, enqueue: checkDeferrals } = checks;
  const deferredDueCardIdsRef = useRef<ReadonlySet<string>>(new Set());
  const deferredTimelineCardIdsRef = useRef<ReadonlySet<string>>(new Set());
  const deferralsDuringLoadsRef = useRef(new Set<Set<string>>());
  const localNoticeRef = useRef<ReadonlyArray<string> | null>(null);
  const restoredTags = useRef(false);
  const undoPin = useRef<ReviewUndoPin | null>(null);
  const submissionTurnRef = useRef(0);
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
  const reviewLoadingSnapshot = cachedPreview?.ownerKey === ownerKey && checkingDeferrals.size === 0 ? cachedPreview : null;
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
    : hasColdEmptyRestoreFailure || (isCurrentReviewDataContextLoaded && restoredTimelineStatus === "failed")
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
    undoPin.current = null;
    restoredTags.current = false;
    pendingReviewSnapshotsRef.current = new Map();
    checks.clear();
    setReviewLoadErrorMessage("");
    deferredDueCardIdsRef.current = new Set();
    deferredTimelineCardIdsRef.current = new Set();
    deferralsDuringLoadsRef.current.clear();
    appliedWindowRef.current = null;
    finishRestoredRefill();
    isCountsRefreshAfterRatingsNeededRef.current = false;
    clearCountsRepairTimer();
    setNextDueRefresh(null);
  }, [activeWorkspaceId, ownerKey]);

  function displayedWindow(): ReadonlyArray<Card> {
    return buildDisplayedReviewQueue(canonicalReviewQueueRef.current, presentedCardRef.current);
  }

  const renderedSessionGeneration = reviewSessionGenerationRef.current;
  function notifyLocalDeferral(cardId: string): void {
    if (userId === null || activeWorkspaceId === null) return;
    const ids = [cardId];
    // Only the submitting session applies its own count patch, even if a later session uses the same filter.
    if (reviewDataContextKey === reviewDataContextKeyRef.current && renderedSessionGeneration === reviewSessionGenerationRef.current) {
      localNoticeRef.current = ids;
    }
    try {
      notifyReviewDeferralChanges(userId, activeWorkspaceId, ids);
    } finally {
      localNoticeRef.current = null;
    }
  }

  // Keep the scoped subscription connected while Activity hides the screen in a timing editor.
  useInsertionEffect(() => () => {
    ownerRef.current = { ownerKey: undefined, activeWorkspaceId: null };
    activeWorkspaceIdRef.current = null;
  }, []);

  useInsertionEffect(() => {
    if (activeWorkspaceId === null || userId === null || ownerKey == null) return;
    return subscribeToReviewDeferralChanges(userId, activeWorkspaceId, (cardIds) => {
      if (cardIds.length === 0) return;
      const ids = new Set(cardIds);
      invalidateReviewLoadingSnapshots(activeWorkspaceId, ownerKey, ids);
      if (cardIds === localNoticeRef.current) return;
      for (const load of deferralsDuringLoadsRef.current) {
        for (const id of ids) load.add(id);
      }
      checkDeferrals(ids);
    });
  }, [activeWorkspaceId, ownerKey, userId]);

  useEffect(() => {
    if (!isCurrentReviewDataContextLoaded || activeWorkspaceId === null || checkingDeferrals.size === 0 || !checks.isCurrent()) return;
    let cancelled = false;
    const filter = resolvedReviewFilterRef.current;
    const isCurrent = (): boolean => !cancelled && !indexedDbOpenRecoveryState.hasFailed()
      && checks.isCurrent() && reviewDataContextKeyRef.current === reviewDataContextKey
      && ownerRef.current.ownerKey === ownerKey;
    void loadReviewDeferralCards(activeWorkspaceId, checkingDeferrals, filter.kind === "deck" ? filter.deckId : undefined)
      .then(({ cards, ownerKey: actualOwner, deck }) => {
        if (!isCurrent() || actualOwner !== ownerKey) return;
        const displayed = displayedWindow();
        const timeline = queueCardsRef.current;
        const knownIds = new Set([...displayed, ...timeline].map((card) => card.cardId));
        const now = Date.now();
        const pin = undoPin.current;
        let restoredCard = pin === null ? null : displayed[0] ?? null;
        const changes = cards.filter(checks.isLatest).flatMap((change) => {
          const { card, cardId } = change;
          const matches = card !== null && (deck === undefined
            ? isCardInReviewScope(card, filter, deckSummariesRef.current)
            : deck !== null && matchesDeckFilterDefinition(deck.filterDefinition, card));
          if (pin?.cardId === cardId) {
            restoredCard = card !== null && deck !== null
              && canPresentReviewCard(card, now, change.deferredUntilMillis, change.holdOperationId, pin) ? card : null;
          }
          if (matches) return [change];
          return knownIds.has(cardId) || deferredTimelineCardIdsRef.current.has(cardId) ? [{ ...change, card: null }] : [];
        });
        checks.advance();
        setReviewLoadErrorMessage("");
        if (changes.length === 0) return;

        // A committed grade can become visible in storage before its submission settles here.
        const countChanges = changes.filter(({ cardId, card }) => !pendingReviewSnapshotsRef.current.has(cardId)
          || (card !== null && isCardDue(card, now)));
        const patch = reviewDeferralCountPatch(deferredDueCardIdsRef.current, countChanges, now);
        deferredDueCardIdsRef.current = patch.deferredDueCardIds;
        const dueCount = Math.max(0, reviewCountsRef.current.dueCount + patch.dueCountDelta);
        const window = reconcileReviewDeferralCards(
          changes, displayed, timeline, pendingReviewSnapshotsRef.current, deferredTimelineCardIdsRef.current, now, restoredCard,
        );
        deferredTimelineCardIdsRef.current = window.deferredTimelineCardIds;
        setCanonicalReviewQueueState(window.canonicalQueue);
        setPresentedCardState(window.presentedCard);
        setQueueCardsState(window.timeline);
        if (window.hasOverflow) setHasTimelineContinuation(true);
        setCurrentReviewSessionSignature(window.activeQueue, window.timeline);
        setReviewCountsState({ ...reviewCountsRef.current, dueCount });
        setNextDueRefresh((current) => nextDueRefreshFrom(
          earlierReviewTime(current?.dueAtMillis ?? null, patch.nextDueAtMillis),
          earlierReviewTime(current?.refreshAtMillis ?? null, patch.nextExpiryAtMillis),
        ));
        cacheReviewWindow(activeWorkspaceId, actualOwner, selectedReviewFilterKeyRef.current);
        isCountsRefreshAfterRatingsNeededRef.current ||= patch.needsRepair || window.activeQueue.length < Math.min(8, dueCount);
        restartCountsRepairTimer();
      }).catch((error: unknown) => {
        if (!isCurrent() || markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) return;
        captureAppOperationError(error, {
          feature: "review", operation: "review_queue_refresh", ...observationIdentityRef.current,
          workspaceId: activeWorkspaceId, entityId: null,
        });
        showCapturedTechnicalError(error);
        setReviewLoadErrorMessage(t("appError.technicalError.message"));
      });
    return () => { cancelled = true; };
  }, [activeWorkspaceId, checkingDeferrals, indexedDbOpenRecoveryState, isCurrentReviewDataContextLoaded, ownerKey, reviewDataContextKey]);

  // A rating may advance or roll back while the read is in flight.
  function pinCandidates(): ReadonlySet<string> {
    return new Set([...displayedWindow().map((card) => card.cardId), ...pendingReviewSnapshotsRef.current.keys()]);
  }

  function windowReviewPin(): ReviewUndoPin | undefined {
    // Only the latest submission can roll back to the front.
    return undoPin.current ?? Array.from(pendingReviewSnapshotsRef.current.values()).at(-1)?.reviewPin ?? undefined;
  }

  function applyReviewWindow(
    snapshot: ReviewScreenSnapshot,
    reviewWindow: ReturnType<typeof reconcileReviewWindow>,
    generation: number,
    pinnedCardIds: ReadonlySet<string> | undefined,
  ): void {
    finishRestoredRefill();
    setRestoredTimelineStatus("ready");
    appliedWindowRef.current = { generation, pinnedCardIds, eligiblePinnedCards: snapshot.eligiblePinnedCards };
    deferredTimelineCardIdsRef.current = new Set(snapshot.deferredTimelineCardIds);
    setResolvedReviewFilterState(snapshot.resolvedReviewFilter);
    setCanonicalReviewQueueState(reviewWindow.canonicalQueue);
    setPresentedCardState(reviewWindow.presentedCard);
    setReviewQueueCursorState(snapshot.nextCursor);
    setQueueCardsState(reviewWindow.timeline);
    const extraPin = reviewWindow.presentedCard !== null && reviewWindow.presentedCard.cardId === undoPin.current?.cardId
      && snapshot.timelineCards.length === reviewTimelineLimit
      && !snapshot.timelineCards.some(({ cardId }) => cardId === undoPin.current?.cardId);
    setHasTimelineContinuation(snapshot.timelineNextCursor !== null || extraPin);
    setNextDueRefresh(nextDueRefreshFrom(snapshot.nextDueAtMillis, snapshot.nextDeferralExpiryAtMillis));
  }

  function cacheReviewWindow(workspaceId: string, ownerKey: ReviewScreenSnapshot["ownerKey"], filterKey: string): void {
    if (checks.hasPending()) return;
    const active = displayedWindow();
    const currentCard = active[0];
    writeReviewLoadingSnapshot({
      version: 1,
      workspaceId,
      ownerKey,
      selectedReviewFilterKey: filterKey,
      resolvedReviewFilterTitle: filterTitle(resolvedReviewFilterRef.current, deckSummariesRef.current),
      reviewCounts: reviewCountsRef.current,
      currentCard: currentCard === undefined ? null : buildReviewLoadingCardPreview(currentCard),
      queuePreview: reviewQueuePreview(queueCardsRef.current, active).slice(0, 6).map(buildReviewLoadingCardPreview),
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
    if (undoPin.current?.cardId !== nextPresentedCard?.cardId) undoPin.current = null;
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
    undoPin.current = null;
    finishRestoredRefill();
    sessionIdRef.current += 1;
    setReviewSessionId(sessionIdRef.current);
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

  function finishRestoredRefill(): void {
    if (restoredRefill.current === null) return;
    restoredRefill.current = null;
    setIsPreparingRestoredQueue(false);
  }

  // Submitting the pin can promote the first result before the full filter snapshot arrives.
  async function prepareRestoredQueue(workspaceId: string, filter: ReviewFilter, active: ReadonlyArray<Card>): Promise<void> {
    const owner = ownerRef.current;
    const request = Symbol();
    restoredRefill.current = request;
    setIsPreparingRestoredQueue(true);
    const isCurrent = (): boolean => restoredRefill.current === request && ownerRef.current === owner
      && isReviewFilterEqual(selectedReviewFilterRef.current, filter) && !indexedDbOpenRecoveryState.hasFailed();
    try {
      const excluded = new Set(active.map(({ cardId }) => cardId));
      const chunk = await loadReviewQueueChunk(workspaceId, filter, null, Math.max(1, 8 - active.length), excluded);
      if (!isCurrent() || chunk.ownerKey !== owner.ownerKey) return;
      const visible = new Set(displayedWindow().map(({ cardId }) => cardId));
      const cards = chunk.cards.filter(({ cardId }) => !visible.has(cardId) && !checks.has(cardId)
        && !deferredTimelineCardIdsRef.current.has(cardId) && !pendingReviewSnapshotsRef.current.has(cardId));
      const queue = [...canonicalReviewQueueRef.current, ...cards];
      setCanonicalReviewQueueState(queue);
      setPresentedCardState(presentedCardRef.current ?? queue[0] ?? null);
      setReviewQueueCursorState(chunk.nextCursor);
      const displayed = displayedWindow();
      const timeline = buildDisplayedReviewTimeline(queueCardsRef.current, displayed);
      setQueueCardsState(timeline);
      setCurrentReviewSessionSignature(displayed, timeline);
      if (displayed.length > 0 || chunk.nextCursor === null) finishRestoredRefill();
    } catch (error) {
      if (!isCurrent() || markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) return;
      // The concurrent full snapshot still owns exhaustion and error reporting.
      console.warn("Could not prepare the restored Review queue", { workspaceId, filter, error });
    }
  }

  function restoreStudy({ entry, card, operationId, deferredUntilMillis }: StudyCommit): number {
    const { payload } = entry;
    const { filter, cardId } = payload;
    const switched = !isReviewFilterEqual(filter, resolvedReviewFilterRef.current);
    const normalizeSelection = !isReviewFilterEqual(filter, selectedReviewFilterRef.current);
    const filterKey = serializeReviewFilterKey(filter);
    const needsLoad = switched || loadedReviewDataContextKeyRef.current === null;
    if (needsLoad || normalizeSelection) {
      const context = buildReviewDataContextKey(activeWorkspaceId, ownerKey, filterKey);
      loadedReviewDataContextKeyRef.current = context;
      setLoadedReviewDataContextKey(context);
      if (normalizeSelection) {
        // The fast refill can finish before React renders the restored selection.
        selectedReviewFilterRef.current = filter;
        selectReviewFilterRef.current(filter);
      }
      if (needsLoad) rebuildReviewData("filterRestored");
    }
    const scheduled = "maintenanceRevision" in payload;
    restoredTags.current = filter.kind === "tags";
    if (!scheduled && !switched) return sessionIdRef.current;

    // Fence every read and refill that started before the restoration.
    submissionTurnRef.current += 1;
    lastWindowBeforeRollbackRef.current = windowReadGenerationRef.current;
    settledRatingVersionRef.current += 1;
    if (switched) {
      beginReviewSession();
      reviewSessionGenerationRef.current += 1;
      checks.clear();
      deferredDueCardIdsRef.current = new Set();
      deferredTimelineCardIdsRef.current = new Set();
      setReviewCountsState(createEmptyReviewCounts());
      setReviewQueueCursorState(null);
      setHasTimelineContinuation(false);
      setRestoredTimelineStatus("loading");
      setNextDueRefresh(null);
      setResolvedReviewFilterState(filter);
    }

    const inQueue = (item: Card): boolean => !deferredTimelineCardIdsRef.current.has(item.cardId)
      && isCardInReviewScope(item, filter, deckSummariesRef.current);
    const remaining = switched ? [] : removeCardFromReviewQueue(displayedWindow(), cardId).filter(inQueue);
    const shown = scheduled ? card : null;
    const active = buildDisplayedReviewQueue(remaining, shown);
    const timeline = buildDisplayedReviewTimeline(switched ? [] : queueCardsRef.current.filter(inQueue), active);
    if (scheduled) {
      undoPin.current = { cardId, operationId };
      if (!switched && timeline.length === reviewTimelineLimit && !queueCardsRef.current.some((item) => item.cardId === cardId)) {
        setHasTimelineContinuation(true);
      }
      if ((switched || restoredRefill.current !== null) && activeWorkspaceId !== null) {
        void prepareRestoredQueue(activeWorkspaceId, filter, active);
      }
      const now = Date.now();
      const inScope = isCardInReviewScope(card, filter, deckSummariesRef.current);
      const wasHeld = deferredDueCardIdsRef.current.has(cardId);
      const until = inScope && deferredUntilMillis !== null && deferredUntilMillis > now ? deferredUntilMillis : null;
      const deadline = Date.parse(payload.kind === "review_rating" ? payload.afterSchedule.dueAt : payload.deferredUntil);
      const wasDue = !switched && (payload.kind === "review_rating" ? deadline <= now : !wasHeld);
      if (!switched && nextDueRefresh?.dueAtMillis === deadline) {
        refreshAfterDeadlineChange(cardId, timeline, now);
      }
      setCardDeferral(cardId, until);
      if (until !== null) {
        setNextDueRefresh((current) => nextDueRefreshFrom(
          earlierReviewTime(current?.dueAtMillis ?? null, until), current?.refreshAtMillis ?? null,
        ));
      }
      if (inScope) {
        const counts = reviewCountsRef.current;
        const dueCount = counts.dueCount + Number(until === null && isCardDue(card, now)) - Number(wasDue);
        setReviewCountsState({ ...counts, dueCount: Math.max(0, dueCount), totalCount: Math.max(1, counts.totalCount) });
      }
      if (payload.kind === "review_later") notifyLocalDeferral(cardId);
    }
    setCanonicalReviewQueueState(remaining);
    setPresentedCardState(shown);
    setQueueCardsState(timeline);
    setIsReviewRatingStorageFull(false);
    reviewSessionSignatureRef.current = buildReviewSessionSignature(filterKey, active, timeline);
    if (activeWorkspaceId !== null && ownerKey !== undefined) cacheReviewWindow(activeWorkspaceId, ownerKey, filterKey);
    return sessionIdRef.current;
  }

  function refreshAfterDeadlineChange(cardId: string, timeline: ReadonlyArray<Card>, now: number): void {
    const nextDue = timeline.reduce<number | null>((earliest, item) =>
      nextDueAtMillisAfterLocalReview(earliest, item, now), null);
    const held = deferredTimelineCardIdsRef.current;
    const incomplete = hasTimelineContinuation || held.size > Number(held.has(cardId));
    setNextDueRefresh((current) => nextDueRefreshFrom(nextDue, incomplete ? current?.refreshAtMillis ?? null : null));
    if (incomplete) {
      isCountsRefreshAfterRatingsNeededRef.current = true;
      restartCountsRepairTimer();
    }
  }

  function setCardDeferral(cardId: string, until: number | null): void {
    for (const ref of [deferredDueCardIdsRef, deferredTimelineCardIdsRef]) {
      if (ref.current.has(cardId) === (until !== null)) continue;
      const ids = new Set(ref.current);
      if (until === null) ids.delete(cardId);
      else ids.add(cardId);
      ref.current = ids;
    }
  }

  function applySubmittedCardLocally(
    reviewedCard: Card,
    deferredUntilMillis: number | null,
  ): Readonly<{
    canonicalReviewQueue: ReadonlyArray<Card>;
    presentedCard: Card | null;
  }> {
    const nowTimestamp = Date.now();
    const wasHeld = deferredDueCardIdsRef.current.has(reviewedCard.cardId);
    if (checks.has(reviewedCard.cardId)) checkDeferrals(new Set([reviewedCard.cardId]));
    const nextCanonicalReviewQueue = removeCardFromReviewQueue(canonicalReviewQueueRef.current, reviewedCard.cardId);
    const nextPresentedCard = presentedCardRef.current?.cardId === reviewedCard.cardId
      ? resolveCanonicalPresentedCard(nextCanonicalReviewQueue, null)
      : presentedCardRef.current;
    const nextActiveReviewQueue = buildDisplayedReviewQueue(nextCanonicalReviewQueue, nextPresentedCard);
    const isInReviewScope = isCardInReviewScope(reviewedCard, resolvedReviewFilterRef.current, deckSummariesRef.current);
    const nextQueueCards = buildDisplayedReviewTimeline(
      isInReviewScope && deferredUntilMillis === null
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
      dueCount: isInReviewScope && !wasHeld
        ? dueCountAfterLocalReview(reviewCountsRef.current.dueCount) : reviewCountsRef.current.dueCount,
    });
    if (isInReviewScope) {
      if (wasHeld) refreshAfterDeadlineChange(reviewedCard.cardId, nextQueueCards, nowTimestamp);
      setCardDeferral(reviewedCard.cardId, deferredUntilMillis);
      setNextDueRefresh((currentRefresh) => {
        if (currentRefresh !== null && currentRefresh.refreshAtMillis <= nowTimestamp) return currentRefresh;
        const dueAt = deferredUntilMillis === null
          ? nextDueAtMillisAfterLocalReview(currentRefresh?.dueAtMillis ?? null, reviewedCard, nowTimestamp)
          : Math.min(currentRefresh?.dueAtMillis ?? deferredUntilMillis, deferredUntilMillis);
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

  function applyLoadedReviewCounts(snapshot: ReviewScreenSnapshot, dueCountDuringOverlap: number | null): void {
    const loadOverlappedRating = pendingReviewSnapshotsRef.current.size > 0;
    // A snapshot can already contain the write. Keep the count and its hold membership together.
    if (loadOverlappedRating && dueCountDuringOverlap !== null) {
      setReviewCountsState({ ...snapshot.reviewCounts, dueCount: dueCountDuringOverlap });
    } else {
      deferredDueCardIdsRef.current = new Set(snapshot.deferredDueCardIds);
      setReviewCountsState(snapshot.reviewCounts);
    }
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

  async function awaitPendingWindow(
    canUse: (generation: number) => boolean,
    isCancelled: () => boolean,
  ): Promise<void> {
    let pending = pendingRefreshRef.current;
    while (pending !== null && pending.generation === windowReadGenerationRef.current && canUse(pending.generation)) {
      clearCountsRepairTimer();
      await pending.completion;
      if (isCancelled() || pending.generation === windowReadGenerationRef.current) return;
      pending = pendingRefreshRef.current;
    }
  }

  async function readReviewQueueWindow(workspaceId: string, contextKey: string, loadGeneration: number): Promise<void> {
    const requestedOwner = ownerRef.current;
    const pinnedCardIds = pinCandidates();
    const changedDuringRead = new Set<string>();
    deferralsDuringLoadsRef.current.add(changedDuringRead);
    let observedRatingVersion = settledRatingVersionRef.current;
    const reviewFilter = selectedReviewFilterRef.current;
    const isRefreshCancelled = (): boolean => indexedDbOpenRecoveryState.hasFailed()
      || loadGeneration !== windowReadGenerationRef.current
      || requestedOwner !== ownerRef.current
      || (contextKey !== reviewDataContextKeyRef.current
        && loadedReviewDataContextKeyRef.current !== reviewDataContextKeyRef.current);
    try {
      const reviewSnapshot = await waitForRecoveryGuardedReviewPhase(
        loadReviewScreenSnapshot(workspaceId, reviewFilter, 8, reviewTimelineLimit, pinnedCardIds, windowReviewPin(), restoredTags.current),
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
      checkDeferrals(changedDuringRead);
      applyReviewWindow(reviewSnapshot, reviewWindow, loadGeneration, pinnedCardIds);
      setCurrentReviewSessionSignature(reviewWindow.activeQueue, reviewWindow.timeline);
      applyLoadedReviewCounts(reviewSnapshot, isNewSession ? null : reviewCountsRef.current.dueCount);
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
      if (checks.hasPending()) setReviewLoadErrorMessage(t("appError.technicalError.message"));
      setErrorMessage(t("appError.technicalError.message"));
    } finally {
      deferralsDuringLoadsRef.current.delete(changedDuringRead);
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

  useEffect(() => {
    return () => {
      windowReadGenerationRef.current += 1;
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
    const chatRequest = rebuildReason === "initialLoad" ? chatReview?.request : null;
    const chatCards = chatRequest?.cards;
    const initialPins = chatCards?.length ? new Set(chatCards.map((card) => card.cardId)) : undefined;
    if (isNewReviewSessionReason) {
      // Even if this load is interrupted, returning to the previous scope needs a fresh session.
      loadedReviewDataContextKeyRef.current = null;
      setLoadedReviewDataContextKey(null);
      setIsReviewRatingStorageFull(false);
      finishRestoredRefill();
      setRestoredTimelineStatus("ready");
      undoPin.current = null;
      restoredTags.current = false;
    }
    const loadingRestoredTimeline = !isNewReviewSessionReason && restoredTimelineStatus !== "ready";
    const previousResolvedReviewFilter = resolvedReviewFilterRef.current;
    const requestedOwner = ownerRef.current;
    const isLoadCancelled = (): boolean => isCancelled
      || requestedOwner !== ownerRef.current
      || reviewDataContextKey !== reviewDataContextKeyRef.current
      || indexedDbOpenRecoveryState.hasFailed();

    async function loadReviewData(): Promise<void> {
      // The window can finish before its deck and tag metadata. Recheck notices against the window that publishes.
      const changedDuringRead = new Set<string>();
      deferralsDuringLoadsRef.current.add(changedDuringRead);
      let observedRatingVersion = settledRatingVersionRef.current;
      const appliedGenerationAtStart = appliedWindowRef.current?.generation;
      let loadGeneration = windowReadGenerationRef.current;
      try {
        indexedDbOpenRecoveryState.throwIfFailed();
        if (loadedWorkspaceIdRef.current !== activeWorkspaceId) {
          setLocalHotStateStatus("loading");
          setLocalWorkspaceCardCount(0);
        }
        if (loadingRestoredTimeline) setRestoredTimelineStatus("loading");
        if (!checks.hasPending()) setReviewLoadErrorMessage("");

        if (activeWorkspaceId === null) {
          throw new Error(workspaceUnavailableErrorMessage);
        }

        if (ownerKey === undefined) return;
        loadGeneration = ++windowReadGenerationRef.current;
        let pinnedCardIds = isNewReviewSessionReason ? initialPins : pinCandidates();
        const [
          initialSnapshot,
          tagsSummary,
          decksSnapshot,
          isHotStateHydrated,
        ] = await waitForRecoveryGuardedReviewPhase(Promise.all([
          waitForRecoveryGuardedReviewPhase(
            loadReviewScreenSnapshot(activeWorkspaceId, requestedReviewFilter, 8, reviewTimelineLimit, pinnedCardIds, windowReviewPin(), restoredTags.current),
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
          await awaitPendingWindow(canReplaceWindow, isLoadCancelled);
          if (isLoadCancelled()) return;
          if (appliedWindowRef.current?.generation === windowReadGenerationRef.current && hasReplacement()) break;
          // Reuse workspace metadata when a rating or rollback invalidates the window.
          clearCountsRepairTimer();
          pendingRefreshRef.current = null;
          loadGeneration = ++windowReadGenerationRef.current;
          pinnedCardIds = isNewReviewSessionReason ? initialPins : pinCandidates();
          observedRatingVersion = settledRatingVersionRef.current;
          reviewSnapshot = await waitForRecoveryGuardedReviewPhase(
            loadReviewScreenSnapshot(activeWorkspaceId, requestedReviewFilter, 8, reviewTimelineLimit, pinnedCardIds, windowReviewPin(), restoredTags.current),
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
          const missingDeck = isMissingDeckReviewFilterFallback(
            requestedReviewFilter,
            chatRequest?.resolvedFilter ?? previousResolvedReviewFilter,
            nextResolvedReviewFilter,
          );
          const isNewReviewSession = isNewReviewSessionReason || missingDeck;
          const previousCards = isNewReviewSessionReason ? chatCards ?? [] : displayedWindow();
          const currentPresentedCard = presentedCardRef.current;
          const reviewWindow = reconcileReviewWindow(
            reviewSnapshot, missingDeck ? [] : previousCards, pendingReviewSnapshotsRef.current,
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
          applyLoadedReviewCounts(reviewSnapshot, isSameReviewScope ? reviewCountsRef.current.dueCount : null);
          checkDeferrals(changedDuringRead);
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
          if (chatRequest) chatReview?.promoteFilter(loadedSelectedReviewFilterKey);
          promoteReviewFilter(nextResolvedReviewFilter);
        }

        cacheReviewWindow(activeWorkspaceId, reviewSnapshot.ownerKey, loadedSelectedReviewFilterKey);
      } catch (error) {
        if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
          return;
        }
        if (isLoadCancelled() || (loadingRestoredTimeline && (appliedWindowRef.current?.generation ?? 0) > loadGeneration)) {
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
        // A foreground window can complete restoration before Later forces this load to reread.
        if (!loadingRestoredTimeline) {
          setReviewLoadErrorMessage(t("appError.technicalError.message"));
        } else if (appliedWindowRef.current?.generation === appliedGenerationAtStart) {
          setRestoredTimelineStatus("failed");
        }
      } finally {
        deferralsDuringLoadsRef.current.delete(changedDuringRead);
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

  async function handleReviewLater(card: Card, action: ReviewDeferralAction): Promise<ReviewSubmissionOutcome> {
    try {
      return await submitReview(card, action);
    } finally {
      restartCountsRepairTimer();
    }
  }

  async function submitReview(card: Card, action: 0 | 1 | 2 | 3 | ReviewDeferralAction): Promise<ReviewSubmissionOutcome> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return "cancelled";
    }

    const submissionOwner = ownerRef.current;
    const workspaceId = activeWorkspaceIdRef.current;
    if (workspaceId === null || ownerKey === undefined || submissionOwner.ownerKey !== ownerKey
      || loadedReviewDataContextKeyRef.current !== reviewDataContextKeyRef.current
      || reviewDataContextKey !== reviewDataContextKeyRef.current || displayedWindow()[0]?.cardId !== card.cardId
      || checks.has(card.cardId) || pendingReviewSnapshotsRef.current.has(card.cardId)) {
      return "stale";
    }

    const pin = undoPin.current;
    const turn = ++submissionTurnRef.current;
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
    pendingReviewSnapshotsRef.current = addPendingReviewSnapshot(pendingReviewSnapshotsRef.current, card, pin);

    const optimisticCanonicalReviewQueue = canonicalReviewQueueRef.current.filter((item) => item.cardId !== card.cardId);
    // A hold can be lifted after the last page was read, leaving due rows only in the timeline.
    if (reviewQueueCursorRef.current === null || typeof action !== "number" || pendingReviewSnapshotsRef.current.size > 1) {
      const now = Date.now();
      for (const candidate of queueCardsRef.current) {
        if (optimisticCanonicalReviewQueue.length >= 8) break;
        if (!pendingReviewSnapshotsRef.current.has(candidate.cardId) && !checks.has(candidate.cardId)
          && !optimisticCanonicalReviewQueue.some((item) => item.cardId === candidate.cardId)
          && isPreservablePresentedCard(candidate, submissionContext.resolvedReviewFilter, submissionContext.deckSummaries, now)) {
          optimisticCanonicalReviewQueue.push(candidate);
        }
      }
    }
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
      if (typeof action === "number") {
        reviewedCard = await waitForRecoveryGuardedReviewPhase(
          submitReviewItem(card, action, submissionContext.resolvedReviewFilter, pin ?? undefined), indexedDbOpenRecoveryState,
        );
      } else {
        await waitForRecoveryGuardedReviewPhase(action.save(pin ?? undefined), indexedDbOpenRecoveryState);
        reviewedCard = card;
        if (ownerRef.current === submissionOwner) lastWindowBeforeRollbackRef.current = windowReadGenerationRef.current;
      }
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return "cancelled";
      }
      if (ownerRef.current !== submissionOwner) return "stale";
      if (typeof action === "number") settledRatingVersionRef.current += 1;
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return "cancelled";
      }
      if (ownerRef.current !== submissionOwner) return "stale";
      const observationIdentity = observationIdentityRef.current;
      const isStorageFull = error instanceof IndexedDbStorageFullError;
      const changedDuringRollback = new Set<string>();
      if (pin !== null) deferralsDuringLoadsRef.current.add(changedDuringRollback);
      let rollbackGeneration = windowReadGenerationRef.current;
      let rollbackCard: Card | null = null;
      let rollbackDeck: Deck | null | undefined;
      try {
        const filter = submissionContext.resolvedReviewFilter;
        do {
          if (!isSubmissionCurrent()) return "stale";
          changedDuringRollback.clear();
          rollbackGeneration = windowReadGenerationRef.current;
          const rollback = await waitForRecoveryGuardedReviewPhase(
            filter.kind === "deck" || pin !== null
              ? loadReviewCardForRollback(workspaceId, submissionContext.cardId, filter.kind === "deck" ? filter.deckId : undefined, pin ?? undefined)
              : loadReviewCardForRollback(workspaceId, submissionContext.cardId),
            indexedDbOpenRecoveryState,
          );
          if (rollback.ownerKey !== submissionOwner.ownerKey) return "stale";
          // Keep this card excluded until an overlapping foreground read has reconciled its other pins.
          if (isSubmissionCurrent() && pendingRefreshRef.current !== null) {
            await awaitPendingWindow((generation) => generation >= rollbackGeneration, () => !isSubmissionCurrent());
          }
          // A hold can be replaced without a new window, even at the same deadline.
          if (!changedDuringRollback.has(submissionContext.cardId)) {
            rollbackCard = rollback.card;
            rollbackDeck = rollback.deck;
            break;
          }
        } while (turn === submissionTurnRef.current);
      } catch (rollbackError) {
        if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, rollbackError)) {
          return "cancelled";
        }
        if (!isSubmissionCurrent()) return "stale";
        console.warn("Review rollback eligibility read failed", {
          workspaceId, cardId: submissionContext.cardId, error: rollbackError,
        });
      } finally {
        deferralsDuringLoadsRef.current.delete(changedDuringRollback);
        if (ownerRef.current === submissionOwner) {
          pendingReviewSnapshotsRef.current = removePendingReviewSnapshot(
            pendingReviewSnapshotsRef.current, submissionContext.cardId,
          );
        }
      }
      if (!isSubmissionCurrent()) return "stale";

      const expectedSubmitErrorMessage = studyActionError(error, typeof action === "number" ? action : "later", t)
        ?? (error instanceof CardSuspendedError
          ? t("cardForm.status.suspended")
          : getExpectedCardMutationInlineErrorMessage(error, t("reviewEditor.errors.cardNotFound")));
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

      const latestWindow = appliedWindowRef.current;
      const reusedWindow = latestWindow?.generation === rollbackGeneration
        && latestWindow.pinnedCardIds?.has(submissionContext.cardId);
      lastWindowBeforeRollbackRef.current = Math.max(
        lastWindowBeforeRollbackRef.current, reusedWindow ? rollbackGeneration - 1 : rollbackGeneration,
      );
      if (latestWindow !== null && latestWindow.generation > rollbackGeneration
        && latestWindow.pinnedCardIds?.has(submissionContext.cardId)) {
        rollbackCard = latestWindow.eligiblePinnedCards.find((pin) => pin.cardId === submissionContext.cardId) ?? null;
        // The newer window checked its pins and queue against its own deck definition.
        rollbackDeck = undefined;
      }
      const inCurrentDeck = (candidate: Card): boolean => rollbackDeck === undefined
        || (rollbackDeck !== null && matchesDeckFilterDefinition(rollbackDeck.filterDefinition, candidate));
      if (error instanceof ReviewCardUnavailableError) {
        console.warn("Review presentation changed before submission", { workspaceId, cardId: card.cardId, error });
      }
      const isRollbackCardPreservable = turn === submissionTurnRef.current && rollbackCard !== null
        && (pin !== null || (!checks.has(submissionContext.cardId) && !deferredTimelineCardIdsRef.current.has(submissionContext.cardId)))
        && ((pin !== null && rollbackDeck !== null && isCardDue(rollbackCard, Date.now())) || (submissionContext.resolvedReviewFilter.kind === "deck"
          ? isCardDue(rollbackCard, Date.now()) && inCurrentDeck(rollbackCard)
          : isPreservablePresentedCard(rollbackCard, resolvedReviewFilterRef.current, deckSummariesRef.current, Date.now())));
      const remainingQueue = removeCardFromReviewQueue(
        canonicalReviewQueueRef.current, submissionContext.cardId,
      ).filter(inCurrentDeck);
      const successor = presentedCardRef.current;
      const nextCard = successor !== null && successor.cardId !== submissionContext.cardId && inCurrentDeck(successor)
        ? successor
        : resolveCanonicalPresentedCard(remainingQueue, null);
      const rollbackPresentedCard = isRollbackCardPreservable ? rollbackCard : nextCard;
      const rollbackCanonicalReviewQueue = isRollbackCardPreservable
        ? keepPreparedNextCard(remainingQueue, rollbackPresentedCard, nextCard)
        : remainingQueue;
      const rollbackActiveReviewQueue = buildDisplayedReviewQueue(rollbackCanonicalReviewQueue, rollbackPresentedCard);
      const rollbackQueueCards = buildDisplayedReviewTimeline(
        removeCardFromReviewQueue(queueCardsRef.current, submissionContext.cardId).filter(inCurrentDeck),
        rollbackActiveReviewQueue,
      );

      setCanonicalReviewQueueState(rollbackCanonicalReviewQueue);
      if (isRollbackCardPreservable) undoPin.current = pin;
      setPresentedCardState(rollbackPresentedCard);
      setQueueCardsState(rollbackQueueCards);
      setCurrentReviewSessionSignature(rollbackActiveReviewQueue, rollbackQueueCards);
      cacheReviewWindow(workspaceId, ownerKey, submissionContext.selectedReviewFilterKey);
      if (!isRollbackCardPreservable) isCountsRefreshAfterRatingsNeededRef.current = true;
      if (isStorageFull && isRollbackCardPreservable && typeof action === "number") {
        setIsReviewRatingStorageFull(true);
      } else if (expectedSubmitErrorMessage !== null) {
        setErrorMessage(expectedSubmitErrorMessage);
      } else {
        showCapturedTechnicalError(error);
        setErrorMessage(t("appError.technicalError.message"));
      }
      if (typeof action === "number") {
        track({ name: "review_answer_failed", reason: toAnalyticsReviewAnswerFailureReason(error) });
      }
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
    } = applySubmittedCardLocally(reviewedCard, typeof action === "number" ? null : action.deferredUntilMillis);
    cacheReviewWindow(workspaceId, ownerKey, submissionContext.selectedReviewFilterKey);

    if (nextCanonicalReviewQueue.length <= 4 && reviewQueueCursorRef.current !== null) {
      try {
        const currentWorkspaceId = activeWorkspaceIdRef.current;
        const requestedReviewQueueCursor = reviewQueueCursorRef.current;
        const chunkGeneration = appliedWindowRef.current?.generation;
        const chunkVersion = submissionTurnRef.current;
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
        if (chunkVersion !== submissionTurnRef.current) return "saved";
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
        const eligibleChunkCards = nextChunk.cards.filter(({ cardId }) => !refreshedExcludedCardIds.has(cardId)
          && !checks.has(cardId) && !deferredTimelineCardIdsRef.current.has(cardId));
        const chunkCards = eligibleChunkCards.slice(0, remainingCapacity);
        const nextReviewQueueCursor = chunkCards.length < eligibleChunkCards.length
          ? requestedReviewQueueCursor
          : nextChunk.nextCursor;
        const replenishedCanonicalReviewQueue = [...refreshedCanonicalReviewQueue, ...chunkCards];
        const replenishedActiveReviewQueue = buildDisplayedReviewQueue(replenishedCanonicalReviewQueue, refreshedPresentedCard);
        const replenishedQueueCards = buildDisplayedReviewTimeline(queueCardsRef.current, replenishedActiveReviewQueue);

        setCanonicalReviewQueueState(replenishedCanonicalReviewQueue);
        setPresentedCardState(refreshedPresentedCard ?? chunkCards[0] ?? null);
        setReviewQueueCursorState(nextReviewQueueCursor);
        setQueueCardsState(replenishedQueueCards);
        setCurrentReviewSessionSignature(replenishedActiveReviewQueue, replenishedQueueCards);
        cacheReviewWindow(workspaceId, ownerKey, submissionContext.selectedReviewFilterKey);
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
    handleReviewLater,
    restoreStudy,
    reviewPin: undoPin.current ?? undefined,
    notifyLocalDeferral,
    hasPendingDeferralChecks: checkingDeferrals.size > 0,
    isReviewPromotionPending: checks.has(activeReviewQueue[0]?.cardId),
    retryReviewWindow: async () => {
      checks.retry();
      if (restoredTimelineStatus === "failed") rebuildReviewData("filterRestored");
    },
    hasLoadedReviewData: visibleHasLoadedReviewData,
    hasTimelineContinuation: isCurrentReviewDataContextLoaded && hasTimelineContinuation,
    isRestoredTimelinePending: isCurrentReviewDataContextLoaded && restoredTimelineStatus !== "ready",
    timelineCardCount: isCurrentReviewDataContextLoaded ? reviewCounts.totalCount - deferredTimelineCardIdsRef.current.size
      + Number(undoPin.current !== null && deferredTimelineCardIdsRef.current.has(undoPin.current.cardId)) : 0,
    isInitialReviewLoad: isInitialReviewLoad || (isPreparingRestoredQueue && activeReviewQueue.length === 0),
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
