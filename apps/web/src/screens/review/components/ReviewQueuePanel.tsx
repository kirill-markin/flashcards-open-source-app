import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { track } from "../../../analytics";
import { isCardDue, matchesDeckFilterDefinition } from "../../../appData/domain";
import { markIndexedDbOpenRecoveryFailureAndCheckActive, useAppErrorDialog } from "../../../appError/AppErrorContext";
import { CardPreviewText } from "../../../components/CardPreviewText";
import { useI18n } from "../../../i18n";
import { loadReviewDeferralCards, requireReviewOwner } from "../../../localDb/reviews/reviewSchedule";
import { loadReviewTimelinePage } from "../../../localDb/reviews/reviews";
import { loadCloudSettings, SyncCacheOwnerChangedError } from "../../../localDb/sync/cloudSettings";
import type { Card, CloudSettings, ReviewFilter, ReviewTimelinePage } from "../../../types";
import { formatNullableDateTime, formatTagSummary } from "../../shared/featureFormatting";
import type { PracticePreview, PracticeSnapshot } from "../data/practiceSession";
import { isCardInReviewScope, reviewTimelineLimit } from "../data/reviewScreenDataState";

type ScheduledQueue = Readonly<{
  mode: "review";
  cards: ReadonlyArray<Card>;
  timeline: ReadonlyArray<Card>;
  activeQueue: ReadonlyArray<Card>;
  isLoading: boolean;
  totalCount: number;
  workspaceId: string | null;
  owner: CloudSettings | null;
  filter: ReviewFilter;
}>;

type PracticeQueue = Readonly<{
  mode: "practice";
  practice: PracticeSnapshot | null;
  previewPractice: (limit: number) => Promise<PracticePreview | null>;
}>;

export type ReviewQueuePanelProps = (ScheduledQueue | PracticeQueue) & Readonly<{ onClose: () => void }>;

type QueueProjection = ReviewTimelinePage & Readonly<{
  source: PracticeSnapshot | ReadonlyArray<Card>;
  isLoading: boolean;
  failed: boolean;
}>;

async function firstReviewPage(
  workspaceId: string, filter: ReviewFilter, activeQueue: ReadonlyArray<Card>,
): Promise<ReviewTimelinePage> {
  const first = await loadReviewTimelinePage(workspaceId, filter, reviewTimelineLimit, null);
  if (first === null) throw new Error("Missing first Review timeline page");
  const pins = activeQueue.slice(0, 2);
  const fresh = new Map(first.cards.map((card) => [card.cardId, card]));
  // A prepared card can be outside the canonical page. Verify only those missing pins.
  const missing = new Set(pins.map(({ cardId }) => cardId).filter((id) => !fresh.has(id)));
  if (missing.size > 0 && first.nextCursor !== null) {
    const { cards, deck } = await loadReviewDeferralCards(workspaceId, missing, filter.kind === "deck" ? filter.deckId : undefined);
    const now = Date.now();
    for (const { card, deferredUntilMillis } of cards) {
      if (card === null || (deferredUntilMillis ?? 0) > now || !isCardDue(card, now)) continue;
      if (deck === undefined ? isCardInReviewScope(card, filter, []) : deck !== null && matchesDeckFilterDefinition(deck.filterDefinition, card)) {
        fresh.set(card.cardId, card);
      }
    }
  }
  const prepared = pins.flatMap(({ cardId }) => fresh.get(cardId) ?? []);
  for (const { cardId } of prepared) fresh.delete(cardId);
  return { cards: [...prepared, ...fresh.values()], nextCursor: first.nextCursor };
}

export function ReviewQueuePanel(props: ReviewQueuePanelProps): ReactElement {
  const { mode, onClose } = props;
  const { messages, t, formatCount, formatDateTime } = useI18n();
  const { indexedDbOpenRecoveryState } = useAppErrorDialog();
  const closeLabel = t("reviewScreen.queue.close");
  const source = mode === "practice" ? props.practice : props.isLoading ? null : props.timeline;
  const [projection, setProjection] = useState<QueueProjection | null>(null);
  const page = projection?.source === source ? projection : null;
  const queueList = useRef<HTMLDivElement>(null);
  const retainQueueFocus = useCallback((button: HTMLButtonElement | null) => {
    if (button === null) return;
    return () => {
      if (document.activeElement === button) queueList.current?.focus({ preventScroll: true });
    };
  }, []);
  const currentSource = useRef(source);
  useLayoutEffect(() => {
    currentSource.current = source;
    return () => { currentSource.current = null; };
  }, [source]);

  function showError(error: unknown): void {
    if (source === null || source !== currentSource.current || markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) return;
    console.warn("Review queue preview failed", { mode, error });
    track({
      name: "review_action_failed", screen: "review", mode, action: "open_queue",
      reason: error instanceof SyncCacheOwnerChangedError ? "conflict" : "storage_error",
    });
    setProjection({ source, cards: [], nextCursor: null, isLoading: false, failed: true });
  }

  const previewPractice = useEffectEvent(async () => {
    if (props.mode !== "practice" || props.practice === null) return;
    const snapshot = props.practice;
    try {
      let result = await props.previewPractice(reviewTimelineLimit);
      while (currentSource.current === snapshot) {
        if (result === null) {
          setProjection(null);
          return;
        }
        setProjection({
          source: snapshot, cards: result.cards.map(({ card }) => card),
          nextCursor: null, isLoading: result.next !== null, failed: false,
        });
        if (result.next === null) return;
        result = await result.next();
      }
    } catch (error) {
      showError(error);
    }
  });

  useEffect(() => {
    if (mode === "practice") void previewPractice();
  }, [mode, source]);

  async function loadMore(): Promise<void> {
    if (props.mode !== "review" || props.workspaceId === null || props.isLoading || page?.isLoading) return;
    const { workspaceId, filter, timeline, owner, activeQueue } = props;
    const cards = page?.cards ?? props.cards;
    setProjection({ source: timeline, cards, nextCursor: page?.nextCursor ?? null, isLoading: true, failed: false });
    try {
      // The prepared window is already visible. Acquire its canonical cursor only on demand.
      const first = page ?? await firstReviewPage(workspaceId, filter, activeQueue);
      if (currentSource.current !== timeline) return;
      let result: ReviewTimelinePage = first;
      if (first.nextCursor !== null) {
        const next = await loadReviewTimelinePage(workspaceId, filter, reviewTimelineLimit, first.nextCursor);
        if (currentSource.current !== timeline) return;
        if (next === null) {
          // A new revision invalidates every page, including the original preview.
          result = await firstReviewPage(workspaceId, filter, activeQueue);
        } else {
          const seen = new Set(first.cards.map(({ cardId }) => cardId));
          result = { cards: [...first.cards, ...next.cards.filter(({ cardId }) => !seen.has(cardId))], nextCursor: next.nextCursor };
        }
      }
      if (currentSource.current !== timeline) return;
      requireReviewOwner(owner, await loadCloudSettings());
      if (currentSource.current !== timeline) return;
      setProjection({ ...result, source: timeline, isLoading: false, failed: false });
    } catch (error) {
      showError(error);
    }
  }

  const cards = page?.cards ?? (mode === "review" && !props.isLoading ? props.cards : []);
  const selectedCardId = mode === "review" ? props.activeQueue[0]?.cardId : props.practice?.current?.card.cardId;
  const isLoading = page?.isLoading ?? (mode === "practice" || props.isLoading);
  const canLoadMore = mode === "review" && (page === null ? props.totalCount > reviewTimelineLimit : page.nextCursor !== null);
  const now = Date.now();

  useLayoutEffect(() => {
    const list = queueList.current;
    if (isLoading && list?.contains(document.activeElement)) list.focus({ preventScroll: true });
  }, [isLoading]);

  return (
    <aside className="review-queue-panel review-queue-panel-open" id="review-queue-panel" aria-labelledby="review-queue-title">
      <div className="review-queue-head">
        <div className="review-queue-title-group">
          <h2 className="panel-subtitle" id="review-queue-title">{t("reviewScreen.queue.title")} · {t(`reviewScreen.mode.${mode}`)}</h2>
          <span className="review-queue-caption" role="status">
            {isLoading ? t("reviewScreen.queue.loading") : formatCount(cards.length, messages.common.countLabels.card)}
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
        {page?.failed ? (
          <p className="error-banner" role="alert">{t("appError.technicalError.message")}</p>
        ) : cards.length === 0 && !isLoading ? (
          <p className="subtitle">{t("reviewScreen.empty.queue")}</p>
        ) : null}
        {cards.map((card) => {
          const isUpcoming = mode === "review" && !isCardDue(card, now);
          const isActive = selectedCardId === card.cardId;
          return (
            <div
              key={card.cardId}
              className={`review-queue-card${isUpcoming ? " review-queue-card-upcoming" : ""}${isActive ? " review-queue-card-active" : ""}`}
              aria-current={isActive ? "true" : undefined}
              data-testid="review-queue-card"
              data-card-due-state={mode === "practice" ? undefined : isUpcoming ? "upcoming" : "due"}
              data-card-front-text={card.frontText}
              data-card-id={card.cardId}
            >
              <span className="review-queue-card-title" dir="auto"><CardPreviewText text={card.frontText} /></span>
              <span className="review-queue-card-tags" dir="auto">{formatTagSummary(card.tags, t)}</span>
              {mode === "review" ? (
                <span className="review-queue-card-meta">
                  <span>{formatNullableDateTime(card.dueAt, formatDateTime, t)}</span>
                  {isUpcoming ? <span>{t("reviewScreen.queue.upcoming")}</span> : null}
                </span>
              ) : null}
            </div>
          );
        })}
        {canLoadMore ? (
          <button
            ref={retainQueueFocus}
            type="button"
            className="ghost-btn"
            aria-disabled={isLoading}
            tabIndex={isLoading ? -1 : undefined}
            onClick={() => void loadMore()}
            data-testid="review-queue-load-more"
          >
            {t("chatPanel.history.loadMore")}
          </button>
        ) : null}
      </div>
    </aside>
  );
}
