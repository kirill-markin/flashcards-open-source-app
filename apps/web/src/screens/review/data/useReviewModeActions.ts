import { useEffect, useInsertionEffect, useLayoutEffect, useRef, useState } from "react";
import { track } from "../../../analytics";
import type { AnalyticsPracticeEndReason, AnalyticsReviewActionFailureReason, AnalyticsReviewMode } from "../../../analytics/events";
import { isCardEligibleForReview } from "../../../appData/domain";
import type { AppDataContextValue } from "../../../appData/context/types";
import { getBrowserTimeZone } from "../../../progress/progressDates";
import { selectReviewTimingPreferences } from "../../../appData/session/reviewTimingPreferences";
import { WorkspaceMaintenancePendingError } from "../../../appData/sync/engine/workspaceMaintenanceLock";
import { studyActionError, type useStudyHistory } from "./useStudyHistory";
import { BrowserGuestSessionInvalidatedError } from "../../../api/transport/transport";
import { markIndexedDbOpenRecoveryFailureAndCheckActive, useAppErrorDialog } from "../../../appError/AppErrorContext";
import { createBrowserUuidV4 } from "../../../browserUuid";
import { useI18n } from "../../../i18n";
import { IndexedDbStorageFullError } from "../../../localDb/core/indexedDbStorageFull";
import { createPracticeCandidates, type PracticeCandidates } from "../../../localDb/reviews/practiceCandidates";
import { ReviewCardUnavailableError } from "../../../localDb/reviews/reviewModes";
import { requireReviewOwner } from "../../../localDb/reviews/reviewSchedule";
import { loadCloudSettings, SyncCacheOwnerChangedError } from "../../../localDb/sync/cloudSettings";
import { captureAppOperationError } from "../../../observability/appOperationObservation";
import type { Card } from "../../../types";
import { usePreparedReviewImages } from "../components/card/managedMedia/reviewPreparedImages";
import {
  createPracticeSession,
  type PracticeAction,
  type PracticePreview,
  type PracticeSession,
  type PracticeSnapshot,
} from "./practiceSession";
import { isCardInReviewScope, reviewQueuePreview } from "./reviewScreenDataState";
import type { ReviewSubmissionOutcome, UseReviewScreenDataResult } from "./useReviewScreenData";

export type ReviewMode = AnalyticsReviewMode;

type PracticeRun = {
  scope: string;
  session: PracticeSession;
  source: PracticeCandidates;
  sessionId: string;
  lastShown: string | null;
  generation: number;
};

type PracticeView = Readonly<{
  run: PracticeRun;
  snapshot: PracticeSnapshot;
  loadError: string;
}>;

function newPracticeRun(scope: string, source: PracticeCandidates): PracticeRun {
  return { scope, source, session: createPracticeSession(source, Date.now), generation: 0, sessionId: createBrowserUuidV4(), lastShown: null };
}

function endPractice(run: PracticeRun, reason: AnalyticsPracticeEndReason): void {
  if (run.lastShown !== null) track({ name: "practice_ended", screen: "review", reason });
  run.lastShown = null;
  run.session.end();
}

function failureReason(error: unknown): AnalyticsReviewActionFailureReason {
  if (error instanceof IndexedDbStorageFullError) return "storage_full";
  if (error instanceof ReviewCardUnavailableError || error instanceof SyncCacheOwnerChangedError) return "conflict";
  if (error instanceof BrowserGuestSessionInvalidatedError || error instanceof WorkspaceMaintenancePendingError) return "unavailable";
  return "storage_error";
}

export function useReviewModeActions(
  data: AppDataContextValue,
  review: UseReviewScreenDataResult,
  history: ReturnType<typeof useStudyHistory>,
) {
  const { indexedDbOpenRecoveryState: recovery, requireSyncCacheOwnerReload, showTechnicalError } = useAppErrorDialog();
  const { t } = useI18n();
  const workspaceId = data.activeWorkspace?.workspaceId ?? null;
  const userId = data.session?.userId ?? null;
  const owner = JSON.stringify([
    userId, data.cloudSettings?.linkedUserId, data.cloudSettings?.installationId, data.cloudSettings?.cloudState === "guest", workspaceId,
  ]);
  const ownerRef = useRef<string | null>(owner);
  useInsertionEffect(() => {
    ownerRef.current = owner;
    return () => { ownerRef.current = null; };
  }, [owner]);
  const scope = review.isReviewLoading ? null : JSON.stringify([owner, review.reviewSessionId]);
  const { resolvedReviewFilter: filter, deckSummaries: decks } = review;
  const timing = selectReviewTimingPreferences(data.session);
  const [mode, setMode] = useState<ReviewMode>("review");
  const modeRef = useRef(mode);
  const scopeRef = useRef(scope);
  const runRef = useRef<PracticeRun | null>(null);
  const [view, setView] = useState<PracticeView | null>(null);
  const scopedView = view?.run.scope === scope ? view : null;
  const practice = scopedView?.snapshot ?? null;
  const isPractice = mode === "practice";
  useEffect(() => {
    if (isPractice && review.reviewRatingErrorMessage !== "") data.setErrorMessage(review.reviewRatingErrorMessage);
  }, [isPractice, review.reviewRatingErrorMessage, data.setErrorMessage]);
  const activeQueue = isPractice ? practice?.cards ?? [] : review.activeReviewQueue;
  const current = practice?.current ?? null;
  const isPromotionPending = (!data.isSessionVerified && data.cloudSettings === null)
    || (isPractice ? practice?.isPromotionPending === true : review.isReviewPromotionPending);
  usePreparedReviewImages(workspaceId, owner, mode, review.activeReviewQueue, practice?.cards ?? [], recovery);

  function handleOwnerChange(error: unknown, cardId: string | null): boolean {
    if (!(error instanceof SyncCacheOwnerChangedError)) return false;
    if (ownerRef.current === owner) {
      requireSyncCacheOwnerReload(error, () => captureAppOperationError(error, {
        feature: "review", operation: cardId === null ? "review_queue_refresh" : "review_submit", userId, workspaceId,
        installationId: data.cloudSettings?.installationId ?? null, entityId: cardId,
      }));
    }
    return true;
  }

  function isCurrentRun(run: PracticeRun): boolean {
    return ownerRef.current === owner && runRef.current === run && !recovery.hasFailed();
  }

  function publish(run: PracticeRun, snapshot: PracticeSnapshot): void {
    setView({ run, snapshot, loadError: "" });
  }

  async function fill(run: PracticeRun, first: Promise<PracticeSnapshot | null>): Promise<void> {
    const generation = ++run.generation;
    const valid = (): boolean => isCurrentRun(run) && generation === run.generation;
    try {
      let snapshot = await first;
      while (valid() && snapshot !== null) {
        publish(run, snapshot);
        if (!snapshot.needsRefill) return;
        snapshot = await run.session.refill();
      }
    } catch (error) {
      if (!valid() || handleOwnerChange(error, null) || markIndexedDbOpenRecoveryFailureAndCheckActive(recovery, error)) return;
      console.warn("Practice queue read failed", { workspaceId, error });
      setView({ run, snapshot: run.session.snapshot(), loadError: t("appError.technicalError.message") });
      if (modeRef.current === "practice" && run.lastShown === null) {
        track({ name: "review_action_failed", screen: "review", mode: "practice", action: "change_mode", reason: failureReason(error) });
      }
    }
  }

  function prepareMode(selected: ReviewMode): void {
    if (selected !== "practice" || scope === null || scope !== scopeRef.current || workspaceId === null
      || userId === null || data.cloudSettings?.linkedUserId !== userId
      || runRef.current !== null || recovery.hasFailed()) return;
    const source = createPracticeCandidates(workspaceId, filter, data.cloudSettings);
    const run = newPracticeRun(scope, source);
    runRef.current = run;
    publish(run, run.session.snapshot());
    void fill(run, run.session.refill());
  }

  function commitMode(selected: ReviewMode): void {
    if (scope === null || scope !== scopeRef.current) return;
    applyMode(selected);
  }

  function applyMode(selected: ReviewMode): void {
    if (selected === "practice") prepareMode(selected);
    else if (runRef.current !== null) {
      endPractice(runRef.current, "mode_changed");
      runRef.current = null;
      setView(null);
    }
    if (modeRef.current === selected) return;
    modeRef.current = selected;
    setMode(selected);
  }

  function refreshPractice(run: PracticeRun, removed: ReadonlySet<string>): void {
    const refresh = run.session.refresh(run.source, removed);
    publish(run, run.session.snapshot());
    void fill(run, refresh);
  }

  function observeEditedCard(card: Card): Card {
    const run = runRef.current;
    if (run !== null && run.scope === scope && !isCardInReviewScope(card, filter, decks)) {
      const { current, prepared } = run.session.snapshot();
      const keepPin = isCardEligibleForReview(card) && [current, prepared].some((item) =>
        item?.pinnedActionId !== undefined && item.card.cardId === card.cardId);
      refreshPractice(run, keepPin ? new Set() : new Set([card.cardId]));
    }
    return card;
  }

  // A timing editor disconnects layout and passive effects without ending the session.
  useInsertionEffect(() => () => {
    if (runRef.current !== null) endPractice(runRef.current, "review_exited");
    runRef.current = null;
    scopeRef.current = null;
  }, []);

  useLayoutEffect(() => {
    if (scopeRef.current !== scope) {
      scopeRef.current = scope;
      if (runRef.current !== null) endPractice(runRef.current, "scope_changed");
      runRef.current = null;
      setView(null);
      if (modeRef.current === "practice") prepareMode("practice");
    }
  }, [scope]);

  const practiceRun = scopedView?.run;
  useInsertionEffect(() => {
    if (!practiceRun) return;
    const { session } = practiceRun;
    history.practiceRun.current = {
      runId: session.runId,
      submissions: 0,
      reconcile: (snapshot) => {
        if (isCurrentRun(practiceRun) && session.reconcileUndos(snapshot)) refreshPractice(practiceRun, new Set());
      },
    };
    return () => {
      history.practiceRun.current = undefined;
      void history.releasePracticeRollbacks(session.runId);
    };
  }, [practiceRun]);

  useLayoutEffect(() => {
    history.updatePending();
  }, [practiceRun]);

  const sourceVersion = JSON.stringify([data.localReadVersion, data.syncAppliedRemoteChangesVersion, filter,
    filter.kind === "deck" ? decks.find((deck) => deck.deckId === filter.deckId)?.filterDefinition : null]);
  const previousVersion = useRef(sourceVersion);
  useLayoutEffect(() => {
    if (previousVersion.current === sourceVersion) return;
    previousVersion.current = sourceVersion;
    const run = runRef.current;
    if (run === null || run.scope !== scope || workspaceId === null) return;
    run.source = createPracticeCandidates(workspaceId, filter, data.cloudSettings);
    refreshPractice(run, new Set());
  }, [scope, sourceVersion]);

  useEffect(() => {
    const run = runRef.current;
    if (!isPractice || run === null || run.scope !== scope) return;
    if (practice?.isEmpty && !history.pending && run.lastShown !== null && run.session.snapshot().isEmpty) {
      endPractice(run, "no_active_cards");
      const next = newPracticeRun(run.scope, run.source);
      runRef.current = next;
      void fill(next, next.session.refill());
      return;
    }
    if (current === null) return;
    function shown(): void {
      if (document.visibilityState !== "visible" || runRef.current !== run || run === null || current === null
        || run.lastShown === current.presentationId) return;
      if (run.lastShown === null) track({ name: "practice_started", screen: "review" });
      run.lastShown = current.presentationId;
      track({ name: "practice_card_shown", screen: "review", shownEarly: current.shownEarly });
    }
    shown();
    document.addEventListener("visibilitychange", shown);
    return () => document.removeEventListener("visibilitychange", shown);
  }, [isPractice, scope, current, practice?.isEmpty, history.pending]);

  async function reportPracticeFailure(error: unknown, cardId: string, action: PracticeAction): Promise<void> {
    // A mode change ends the run, but the failed write still belongs to this workspace.
    if (ownerRef.current !== owner || recovery.hasFailed()) return;
    try {
      const currentSettings = await loadCloudSettings();
      if (ownerRef.current !== owner || recovery.hasFailed()) return;
      requireReviewOwner(data.cloudSettings, currentSettings);
    } catch (ownerError) {
      if (ownerRef.current !== owner || handleOwnerChange(ownerError, cardId)
        || markIndexedDbOpenRecoveryFailureAndCheckActive(recovery, ownerError)) return;
      console.warn("Practice failure owner check failed", { workspaceId, error: ownerError });
      data.setErrorMessage(t("appError.technicalError.message"));
      return;
    }
    track({ name: "review_action_failed", screen: "review", mode: "practice", action: action === "later" ? "defer" : "practice_answer", reason: failureReason(error) });
    const message = studyActionError(error, action, t);
    if (message !== null) data.setErrorMessage(message);
    else if (!showTechnicalError(error, {
      feature: "review", operation: "review_submit", userId, workspaceId,
      installationId: data.cloudSettings?.installationId ?? null, entityId: cardId,
    })) data.setErrorMessage(t("appError.technicalError.message"));
  }

  async function undo(): Promise<boolean> {
    if (scope === null || scope !== scopeRef.current || modeRef.current !== mode || workspaceId === null) return false;
    const target = history.entry?.payload;
    const timer = target && "sessionId" in target ? runRef.current?.session.beforeUndo(target.cardId) : undefined;
    const result = await history.undo(timer);
    if (result === null || ownerRef.current !== owner) return false;
    const { entry, card } = result;
    const nextSession = review.restoreStudy(result);
    if ("sessionId" in entry.payload) {
      const nextScope = JSON.stringify([owner, nextSession]);
      scopeRef.current = nextScope;
      let run = runRef.current;
      if (run === null || run.scope !== nextScope) {
        if (run !== null) endPractice(run, "scope_changed");
        const source = createPracticeCandidates(workspaceId, entry.payload.filter, data.cloudSettings);
        run = newPracticeRun(nextScope, source);
        runRef.current = run;
      }
      const restored = run.session.restore(card, entry.actionId, result.undoTargetConfirmed);
      publish(run, restored);
      void fill(run, run.session.refill());
      modeRef.current = "practice";
      setMode("practice");
    } else {
      applyMode("review");
    }
    return true;
  }

  async function submit(card: Card, action: PracticeAction): Promise<ReviewSubmissionOutcome> {
    if (scope === null || scopeRef.current !== scope || modeRef.current !== mode || isPromotionPending) return "stale";
    if (action === "later" && !timing.reviewLaterEnabled) return "stale";
    if (!isPractice) {
      if (action !== "later") return review.handleReview(card, action);
      const tappedAtMillis = Date.now();
      const delaySeconds = timing.reviewLaterDelaySeconds;
      return review.handleReviewLater(card, {
        deferredUntilMillis: tappedAtMillis + delaySeconds * 1000,
        save: async (reviewPin) => {
          try {
            await history.save({
              kind: "review_later", card, filter, tappedAtMillis, delaySeconds, reviewPin,
            });
          } catch (error) {
            if (scopeRef.current === scope) {
              track({ name: "review_action_failed", screen: "review", mode, action: "defer", reason: failureReason(error) });
            }
            throw error;
          }
          review.notifyLocalDeferral(card.cardId);
          if (scopeRef.current === scope) track({ name: "review_deferred", screen: "review", mode, delaySeconds });
        },
      });
    }

    const run = runRef.current;
    const delivery = history.practiceRun.current;
    if (run === null || delivery?.runId !== run.session.runId || current === null || current.card.cardId !== card.cardId) return "stale";
    const repeatInScope = current.pinnedActionId === undefined || isCardInReviewScope(current.card, filter, decks);
    const transition = run.session.advance(current.presentationId, action, timing, repeatInScope);
    if (transition === null) return "stale";
    const { next, tappedAtMillis, delaySeconds, shown } = transition;
    delivery.submissions += 1;
    publish(run, next);
    if (next.needsRefill && !next.isPromotionPending) void fill(run, run.session.refill());
    data.setErrorMessage("");
    const base = {
      card: shown.card, filter, tappedAtMillis, delaySeconds, sessionId: run.sessionId, pinnedActionId: shown.pinnedActionId,
      practiceTimer: transition.practiceTimer,
    };
    try {
      const result = await history.save(action === "later"
        ? { ...base, kind: "practice_later" }
        : { ...base, kind: "practice_rating", rating: action, timeZone: getBrowserTimeZone(), shownEarly: shown.shownEarly });
      transition.remember(result.entry.actionId, result.practiceTimer);
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(recovery, error)) return "cancelled";
      if (error instanceof ReviewCardUnavailableError && isCurrentRun(run)) {
        refreshPractice(run, new Set([card.cardId]));
      }
      await reportPracticeFailure(error, card.cardId, action);
      if (!isCurrentRun(run)) return "stale";
      try {
        const restored = await transition.rollback();
        if (!isCurrentRun(run)) return "stale";
        if (restored !== null) {
          run.generation += 1;
          publish(run, restored);
          if (restored.needsRefill) void fill(run, run.session.refill());
        }
      } catch (rollbackError) {
        if (!isCurrentRun(run) || handleOwnerChange(rollbackError, card.cardId)
          || markIndexedDbOpenRecoveryFailureAndCheckActive(recovery, rollbackError)) return "stale";
        console.warn("Practice rollback failed", { workspaceId, error: rollbackError });
        setView({ run, snapshot: run.session.snapshot(), loadError: t("appError.technicalError.message") });
      }
      return "failed";
    } finally {
      delivery.submissions -= 1;
      history.updatePending();
    }
    if (action === "later") track({ name: "review_deferred", screen: "review", mode, delaySeconds });
    return runRef.current === run ? "saved" : "stale";
  }

  async function retry(): Promise<void> {
    const run = runRef.current;
    if (isPractice && review.hasLoadedReviewData && run !== null && run.scope === scope) {
      publish(run, run.session.snapshot());
      await fill(run, run.session.refill());
    } else if (!isPractice && review.hasLoadedReviewData && review.hasPendingDeferralChecks) {
      await review.retryReviewWindow();
    } else {
      await data.refreshLocalData();
    }
  }

  async function previewPractice(limit: number): Promise<PracticePreview | null> {
    const run = runRef.current;
    return run?.scope === scope ? run.session.preview(limit) : null;
  }

  return {
    mode, prepareMode, commitMode, previewPractice, activeQueue, submit, undo, timing, isPromotionPending,
    startScheduledReview: () => applyMode("review"),
    observeEditedCard, retry, practice, practiceLoadError: scopedView?.loadError ?? review.reviewLoadErrorMessage,
    reviewQueueCards: reviewQueuePreview(review.queueCards, review.activeReviewQueue),
    currentPresentationId: isPractice ? current?.presentationId ?? null : review.activeReviewQueue[0]?.cardId ?? null,
    isLoading: isPractice && current === null && practice?.isEmpty !== true,
    loadError: isPractice && review.hasLoadedReviewData && scopedView !== null ? scopedView.loadError : review.reviewLoadErrorMessage,
    actionError: isPractice ? "" : review.reviewRatingErrorMessage,
  };
}
