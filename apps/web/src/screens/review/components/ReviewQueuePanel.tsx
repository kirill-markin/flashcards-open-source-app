import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { track } from "../../../analytics";
import { isCardDue, matchesDeckFilterDefinition } from "../../../appData/domain";
import { markIndexedDbOpenRecoveryFailureAndCheckActive, useAppErrorDialog } from "../../../appError/AppErrorContext";
import { CardPreviewText } from "../../../components/CardPreviewText";
import { useI18n } from "../../../i18n";
import { canPresentReviewCard, loadReviewDeferralCards, requireReviewOwner, type ReviewUndoPin } from "../../../localDb/reviews/reviewSchedule";
import { loadReviewTimelinePage } from "../../../localDb/reviews/reviews";
import { loadCloudSettings, SyncCacheOwnerChangedError } from "../../../localDb/sync/cloudSettings";
import { captureAppOperationError } from "../../../observability/appOperationObservation";
import type { Card, CloudSettings, ReviewFilter, ReviewTimelinePage } from "../../../types";
import { formatNullableDateTime, formatTagSummary } from "../../shared/featureFormatting";
import type { PracticePreview, PracticeSnapshot } from "../data/practiceSession";
import { isCardInReviewScope, reviewTimelineLimit } from "../data/reviewScreenDataState";
import type { ReviewEditorOpener } from "./card/useReviewCardEditor";

type ScheduledQueue = Readonly<{
  mode: "review";
  cards: ReadonlyArray<Card>;
  timeline: ReadonlyArray<Card>;
  activeQueue: ReadonlyArray<Card>;
  reviewPin?: ReviewUndoPin;
  isLoading: boolean;
  hasMoreTimelineCards: boolean;
  filter: ReviewFilter;
}>;

type PracticeQueue = Readonly<{
  mode: "practice";
  practice: PracticeSnapshot | null;
  loadError: string;
  previewPractice: (limit: number) => Promise<PracticePreview | null>;
}>;

export type ReviewQueuePanelProps = (ScheduledQueue | PracticeQueue) & Readonly<{
  scope: string;
  workspaceId: string | null;
  owner: CloudSettings | null;
  isEditorOpen: boolean;
  onClose: () => void;
  onOpenCard: (cardId: string, opener: ReviewEditorOpener) => Promise<string | null>;
}>;

type QueueProjection = ReviewTimelinePage & Readonly<{
  source: PracticeSnapshot | ReadonlyArray<Card>;
  requestedPageCount: number;
  isLoading: boolean;
  failed: boolean;
}>;

async function firstReviewPage(
  workspaceId: string, filter: ReviewFilter, activeQueue: ReadonlyArray<Card>, reviewPin?: ReviewUndoPin,
): Promise<ReviewTimelinePage> {
  const first = await loadReviewTimelinePage(workspaceId, filter, reviewTimelineLimit, null);
  if (first === null) throw new Error("Missing first Review timeline page");
  const pins = activeQueue.slice(0, 2);
  const fresh = new Map(first.cards.map((card) => [card.cardId, card]));
  // A prepared card can be outside the canonical page. Verify only those missing pins.
  const missing = new Set(pins.map(({ cardId }) => cardId).filter((id) => !fresh.has(id)));
  if (missing.size > 0 && (first.nextCursor !== null || reviewPin !== undefined)) {
    const { cards, deck } = await loadReviewDeferralCards(workspaceId, missing, filter.kind === "deck" ? filter.deckId : undefined);
    const now = Date.now();
    for (const { card, deferredUntilMillis, holdOperationId } of cards) {
      if (card === null || !canPresentReviewCard(card, now, deferredUntilMillis, holdOperationId, reviewPin)) continue;
      if (card.cardId === reviewPin?.cardId || (deck === undefined ? isCardInReviewScope(card, filter, [])
        : deck !== null && matchesDeckFilterDefinition(deck.filterDefinition, card))) {
        fresh.set(card.cardId, card);
      }
    }
  }
  const prepared = pins.flatMap(({ cardId }) => fresh.get(cardId) ?? []);
  for (const { cardId } of prepared) fresh.delete(cardId);
  return { cards: [...prepared, ...fresh.values()], nextCursor: first.nextCursor };
}

export function ReviewQueuePanel(props: ReviewQueuePanelProps & Readonly<{
  surface: "standaloneQueue" | "studyOptionsQueue";
}>): ReactElement {
  const { mode, onClose, onOpenCard, surface } = props;
  const { messages, t, formatCount, formatDateTime } = useI18n();
  const { indexedDbOpenRecoveryState, requireSyncCacheOwnerReload } = useAppErrorDialog();
  const closeLabel = t("reviewScreen.queue.close");
  const practiceLoadError = mode === "practice" ? props.loadError : "";
  const source = mode === "practice"
    ? props.loadError === "" ? props.practice : null
    : props.isLoading ? null : props.timeline;
  const [projection, setProjection] = useState<QueueProjection | null>(null);
  const page = projection?.source === source ? projection : null;
  const [openingCardId, setOpeningCardId] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const queueList = useRef<HTMLDivElement>(null);
  const queueId = useId();
  const editLabelId = `${queueId}-edit`;
  const retainQueueFocus = useCallback((button: HTMLButtonElement | null) => {
    if (button === null) return;
    return () => {
      if (document.activeElement === button) queueList.current?.focus({ preventScroll: true });
    };
  }, []);
  const currentRead = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    currentRead.current = Symbol();
    return () => { currentRead.current = null; };
  }, [source]);

  async function openCard(cardId: string, trigger: HTMLButtonElement): Promise<void> {
    if (openingCardId !== null) return;
    setOpenError(null);
    setOpeningCardId(cardId);
    try {
      setOpenError(await onOpenCard(cardId, { surface, trigger, fallback: queueList.current }));
    } finally {
      setOpeningCardId(null);
    }
  }

  function showError(
    error: unknown,
    failedSource: QueueProjection["source"],
    previousCards: ReadonlyArray<Card>,
    requestedPageCount: number,
  ): void {
    if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) return;
    const ownerChanged = error instanceof SyncCacheOwnerChangedError;
    track({
      name: "review_action_failed", screen: "review", mode, action: "open_queue",
      reason: ownerChanged ? "conflict" : "storage_error",
    });
    if (ownerChanged) {
      requireSyncCacheOwnerReload(error, () => captureAppOperationError(error, {
        feature: "review", operation: "review_queue_refresh", userId: props.owner?.linkedUserId ?? null,
        workspaceId: props.workspaceId, installationId: props.owner?.installationId ?? null, entityId: null,
      }));
      return;
    }
    console.warn("Review queue preview failed", { mode, error });
    setProjection({
      source: failedSource, cards: previousCards, nextCursor: null,
      requestedPageCount, isLoading: false, failed: true,
    });
  }

  const previewPractice = useEffectEvent(async () => {
    if (props.mode !== "practice" || props.practice === null || props.loadError !== "") return;
    const snapshot = props.practice;
    const read = currentRead.current;
    const previousCards = projection?.cards ?? [];
    try {
      let result = await props.previewPractice(reviewTimelineLimit);
      while (currentRead.current === read && result !== null) {
        if (result.cards.length >= previousCards.length || result.next === null) {
          setProjection({
            source: snapshot, cards: result.cards.map(({ card }) => card), requestedPageCount: 0,
            nextCursor: null, isLoading: result.next !== null, failed: false,
          });
        }
        if (result.next === null) return;
        result = await result.next();
      }
    } catch (error) {
      if (currentRead.current === read) showError(error, snapshot, previousCards, 0);
    }
  });

  async function loadReviewPages(startingPage: QueueProjection | null, requestedPageCount: number): Promise<void> {
    if (props.mode !== "review" || props.workspaceId === null || props.isLoading || page?.isLoading) return;
    const { workspaceId, filter, timeline, owner, activeQueue } = props;
    const read = currentRead.current;
    const previousCards = projection?.cards ?? props.cards;
    setProjection({
      source: timeline, cards: previousCards, nextCursor: projection?.nextCursor ?? null,
      requestedPageCount, isLoading: true, failed: false,
    });
    try {
      let result: ReviewTimelinePage = startingPage ?? await firstReviewPage(workspaceId, filter, activeQueue, props.reviewPin);
      let pageCount = startingPage?.requestedPageCount ?? 1;
      let restarted = false;
      while (currentRead.current === read && pageCount < requestedPageCount && result.nextCursor !== null) {
        const next = await loadReviewTimelinePage(workspaceId, filter, reviewTimelineLimit, result.nextCursor);
        if (currentRead.current !== read) return;
        if (next === null) {
          if (restarted) throw new Error("Review timeline changed again while reloading its pages");
          result = await firstReviewPage(workspaceId, filter, activeQueue, props.reviewPin);
          pageCount = 1;
          restarted = true;
          continue;
        }
        const seen = new Set(result.cards.map(({ cardId }) => cardId));
        result = { cards: [...result.cards, ...next.cards.filter(({ cardId }) => !seen.has(cardId))], nextCursor: next.nextCursor };
        pageCount += 1;
      }
      if (currentRead.current !== read) return;
      const actualOwner = await loadCloudSettings();
      if (currentRead.current !== read) return;
      requireReviewOwner(owner, actualOwner);
      setProjection({ ...result, source: timeline, requestedPageCount, isLoading: false, failed: false });
    } catch (error) {
      if (currentRead.current === read) showError(error, timeline, previousCards, requestedPageCount);
    }
  }

  const refreshReviewPages = useEffectEvent(() => {
    if (projection !== null && projection.requestedPageCount > 0 && projection.source !== source) {
      void loadReviewPages(null, projection.requestedPageCount);
    }
  });

  useEffect(() => {
    if (mode === "practice") void previewPractice();
    else if (source !== null) refreshReviewPages();
  }, [mode, source]);

  const cards = practiceLoadError !== "" ? [] : projection?.cards ?? (mode === "review" && !props.isLoading ? props.cards : []);
  const selectedCardId = mode === "review" ? props.activeQueue[0]?.cardId : props.practice?.current?.card.cardId;
  const isLoading = practiceLoadError === "" && (page?.isLoading ?? (mode === "practice" || props.isLoading || projection !== null));
  const canLoadMore = mode === "review" && (projection === null ? props.hasMoreTimelineCards : projection.nextCursor !== null);
  const canRetry = mode === "review" && page?.failed === true;
  const now = Date.now();

  return (
    <aside className="review-queue-panel review-queue-panel-open" id="review-queue-panel" aria-labelledby="review-queue-title">
      <div className="review-queue-head">
        <div className="review-queue-title-group">
          <h2 className="panel-subtitle" id="review-queue-title">{t("reviewScreen.queue.title")} · {t(`reviewScreen.mode.${mode}`)}</h2>
          <span className="review-queue-caption" role="status">
            {openingCardId !== null ? t("cardForm.loading")
              : isLoading ? t("reviewScreen.queue.loading") : formatCount(cards.length, messages.common.countLabels.card)}
          </span>
        </div>
        <button
          className="ghost-btn review-queue-close-btn"
          type="button"
          aria-label={closeLabel}
          title={closeLabel}
          data-testid="review-queue-close"
          onClick={onClose}
        >
          <span aria-hidden="true">&times;</span>
        </button>
      </div>
      <div className="review-queue-list" ref={queueList} tabIndex={0} aria-busy={isLoading} role="region" aria-labelledby="review-queue-title">
        <span id={editLabelId} hidden>{t("reviewEditor.title")}</span>
        {practiceLoadError !== "" || page?.failed ? (
          <p className="error-banner" role="alert">{practiceLoadError || t("appError.technicalError.message")}</p>
        ) : cards.length === 0 && !isLoading ? (
          <p className="subtitle">{t("reviewScreen.empty.queue")}</p>
        ) : null}
        {openError === null ? null : <p className="error-banner" role="alert">{openError}</p>}
        {cards.map((card) => {
          const isUpcoming = mode === "review" && !isCardDue(card, now);
          const isActive = selectedCardId === card.cardId;
          const titleId = `${queueId}-${card.cardId}`;
          const tagsId = `${titleId}-tags`;
          return (
            <button
              key={card.cardId}
              ref={retainQueueFocus}
              type="button"
              aria-labelledby={`${titleId} ${editLabelId}`}
              aria-describedby={mode === "review" ? `${tagsId} ${titleId}-meta` : tagsId}
              aria-disabled={openingCardId !== null ? true : undefined}
              aria-busy={openingCardId === card.cardId ? true : undefined}
              className={`review-queue-card${isUpcoming ? " review-queue-card-upcoming" : ""}${isActive ? " review-queue-card-active" : ""}`}
              aria-current={isActive ? "true" : undefined}
              data-testid="review-queue-card"
              data-card-due-state={mode === "practice" ? undefined : isUpcoming ? "upcoming" : "due"}
              data-card-front-text={card.frontText}
              data-card-id={card.cardId}
              onClick={(event) => void openCard(card.cardId, event.currentTarget)}
            >
              <span className="review-queue-card-title" id={titleId} dir="auto"><CardPreviewText text={card.frontText} /></span>
              <span className="review-queue-card-tags" id={tagsId} dir="auto">{formatTagSummary(card.tags, t)}</span>
              {mode === "review" ? (
                <span className="review-queue-card-meta" id={`${titleId}-meta`}>
                  <span>{formatNullableDateTime(card.dueAt, formatDateTime, t)}</span>
                  {isUpcoming ? <span>{t("reviewScreen.queue.upcoming")}</span> : null}
                </span>
              ) : null}
            </button>
          );
        })}
        {canLoadMore || canRetry ? (
          <button
            ref={retainQueueFocus}
            type="button"
            className="ghost-btn"
            aria-disabled={isLoading}
            tabIndex={isLoading ? -1 : undefined}
            onClick={() => {
              if (isLoading) return;
              if (canRetry) void loadReviewPages(null, page.requestedPageCount);
              else void loadReviewPages(page, (page?.requestedPageCount ?? 1) + 1);
            }}
            data-testid={canRetry ? "review-queue-retry" : "review-queue-load-more"}
          >
            {t(canRetry ? "common.retry" : "chatPanel.history.loadMore")}
          </button>
        ) : null}
      </div>
    </aside>
  );
}
