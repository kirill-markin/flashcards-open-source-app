import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import { ReviewOnboardingOverlay } from "../onboarding/FirstReviewOnboardingOverlay";
import type { ReviewRating } from "../../../../../backend/src/scheduling";
import { useI18n } from "../../../i18n";
import {
  discardReviewNextCardVisibleSpan,
  finishReviewNextCardVisibleSpan,
} from "../../../observability/reviewTimingSpans";
import type { Card } from "../../../types";
import type { ReviewLoadingSnapshot } from "../../shared/loadingSnapshots";
import type { ReviewCardCopyButtonHandle } from "./card/ReviewCardCopyButton";
import {
  ReviewCardEditButton,
  ReviewCardSide,
  ReviewCardSpeechButton,
  type ReviewCardShortcutTarget,
} from "./card/ReviewCardSide";
import { ReviewCardHeadTags, ReviewCardTagsLink } from "./ReviewCardHeadTags";
import { ReviewEmptyPane, type ReviewEmptyPaneProps } from "./ReviewEmptyPane";
import { ReviewShortcutHint } from "./ReviewShortcutHint";
import { ReviewBackIcon, ReviewEyeIcon, ReviewLaterIcon, ReviewRatingIcon, ReviewUndoIcon } from "./ReviewIcons";
import { reviewRatingShortcutKeys } from "../input/reviewShortcutKeys";
import type { ReviewShortcutPointerEnterHandler } from "../input/useReviewKeyboardShortcuts";
import type { ReviewButtonOption } from "./reviewRatingOptions";
import type { ReviewSpeechSide } from "../speech/reviewSpeech";
import {
  formatReviewSubmitRating,
  resolveReviewPaneEmptyReason,
  resolveReviewPaneState,
  type LastSubmittedReview,
  type ReviewSubmitState,
} from "./reviewScreenTypes";

const REVIEW_BUTTONS_PER_COLUMN = 2;
const REVIEW_REVEAL_SHORTCUT_ARIA_KEYS = "Space Enter";
const REVIEW_SCROLL_INTO_VIEW_OPTIONS = {
  behavior: "instant",
  block: "start",
  container: "nearest",
  inline: "nearest",
} as const satisfies ScrollIntoViewOptions & { container: "nearest" };

type ReviewUndoAction = Readonly<{
  targetId: string | undefined;
  pending: boolean;
  disabled: boolean;
  onUndo: () => Promise<void>;
}>;

export type ReviewPaneProps = Readonly<{
  canDefer: boolean;
  showLater: boolean;
  onLater: () => Promise<void>;
  presentationId: string | null;
  showFirstReviewOnboarding: boolean;
  activeSideCopyButtonRef: RefObject<ReviewCardCopyButtonHandle | null>;
  activeSpeechSide: ReviewSpeechSide | null;
  emptyPaneProps: ReviewEmptyPaneProps;
  hasLoadedReviewData: boolean;
  isAnswerVisible: boolean;
  isInitialReviewLoad: boolean;
  isSubmitting: boolean;
  lastSubmittedReview: LastSubmittedReview | null;
  localReadVersion: number;
  loadingReviewCurrentCard: ReviewLoadingSnapshot["currentCard"];
  onAiHandoff: (card: Card) => Promise<boolean>;
  onEditCard: (card: Card, trigger: HTMLButtonElement, fallback: HTMLElement | null) => void;
  onRequestTagFilter: (tag: string) => void;
  onRequestTextSelection: (side: ReviewSpeechSide) => void;
  onRevealAnswer: () => void;
  onHideAnswer: () => void;
  undoAction: ReviewUndoAction | null;
  onReview: (card: Card, rating: ReviewRating) => Promise<void>;
  onShortcutButtonPointerEnter: ReviewShortcutPointerEnterHandler;
  onToggleSpeech: (side: ReviewSpeechSide, sourceText: string) => void;
  reviewButtonErrorMessage: string;
  reviewButtonOptions: ReadonlyArray<ReviewButtonOption>;
  reviewLoadingSnapshot: ReviewLoadingSnapshot | null;
  reviewRatingErrorMessage: string;
  reviewSubmitState: ReviewSubmitState;
  selectedBackSpeakableText: string;
  selectedCard: Card | null;
  selectedFrontSpeakableText: string;
  workspaceId: string | null;
}>;

type ReviewLoadingPaneProps = Readonly<{
  localReadVersion: number;
  loadingReviewCurrentCard: ReviewLoadingSnapshot["currentCard"];
  onRequestTagFilter: (tag: string) => void;
  onRequestTextSelection: (side: ReviewSpeechSide) => void;
  reviewLoadingSnapshot: ReviewLoadingSnapshot | null;
  workspaceId: string | null;
}>;

type ReviewActiveCardPaneProps = Readonly<{
  presentationId: string;
  canDefer: boolean;
  showLater: boolean;
  onLater: () => Promise<void>;
  showFirstReviewOnboarding: boolean;
  surfaceRef: RefObject<HTMLElement | null>;
  activeSideCopyButtonRef: RefObject<ReviewCardCopyButtonHandle | null>;
  activeSpeechSide: ReviewSpeechSide | null;
  isAnswerVisible: boolean;
  isSubmitting: boolean;
  localReadVersion: number;
  onAiHandoff: (card: Card) => Promise<boolean>;
  onEditCard: (card: Card, trigger: HTMLButtonElement, fallback: HTMLElement | null) => void;
  onRequestTagFilter: (tag: string) => void;
  onRequestTextSelection: (side: ReviewSpeechSide) => void;
  onRevealAnswer: () => void;
  onHideAnswer: () => void;
  undoButton: ReactElement | null;
  onReview: (card: Card, rating: ReviewRating) => Promise<void>;
  onShortcutButtonPointerEnter: ReviewShortcutPointerEnterHandler;
  onToggleSpeech: (side: ReviewSpeechSide, sourceText: string) => void;
  reviewButtonErrorMessage: string;
  reviewButtonOptions: ReadonlyArray<ReviewButtonOption>;
  reviewRatingErrorMessage: string;
  selectedBackSpeakableText: string;
  selectedCard: Card;
  selectedFrontSpeakableText: string;
  workspaceId: string | null;
}>;

type ReviewRatingButtonColumnProps = Readonly<{
  onAgainButton: (button: HTMLButtonElement | null) => void;
  isSubmitting: boolean;
  onReview: (rating: ReviewRating) => void;
  onShortcutButtonPointerEnter: ReviewShortcutPointerEnterHandler;
  options: ReadonlyArray<ReviewButtonOption>;
}>;

function handleDisabledAction(): void {
}

function ReviewLoadingPane(props: ReviewLoadingPaneProps): ReactElement {
  const {
    localReadVersion,
    loadingReviewCurrentCard,
    onRequestTagFilter,
    onRequestTextSelection,
    reviewLoadingSnapshot,
    workspaceId,
  } = props;
  const { t } = useI18n();
  const frontSideLabel = t("reviewScreen.sides.front");
  const frontSpeechButtonAriaLabel = t("reviewScreen.speakAriaLabel.start", {
    side: frontSideLabel.toLowerCase(),
  });

  return (
    <>
      <div className="review-pane-head">
        {loadingReviewCurrentCard !== null ? (
          <ReviewCardHeadTags
            key={loadingReviewCurrentCard.cardId}
            onRequestTagFilter={onRequestTagFilter}
            tags={loadingReviewCurrentCard.tags}
          />
        ) : (
          <>
            <ReviewCardTagsLink />
            <div className="review-pane-head-meta">
              <span className="badge review-loading-badge">{t("reviewScreen.loading.queue")}</span>
              <span className="badge review-loading-badge">{t("reviewScreen.loading.preparingCard")}</span>
            </div>
          </>
        )}
      </div>
      <div className="review-card-stack">
        {loadingReviewCurrentCard !== null ? (
          <ReviewCardSide
            label={frontSideLabel}
            aiButtonAriaLabel={null}
            text={loadingReviewCurrentCard.frontText}
            contentClassName="review-front"
            copySource={null}
            isSpeaking={false}
            edit={{ disabled: true, onEdit: handleDisabledAction, testId: "review-edit-front" }}
            onOpenAi={null}
            onOpenTextSelection={() => onRequestTextSelection("front")}
            onToggleSpeech={handleDisabledAction}
            repetitionCount={null}
            shortcutTarget={null}
            showAiButton={false}
            showSpeechButton={true}
            speechButtonAriaLabel={frontSpeechButtonAriaLabel}
            speechButtonDisabled={true}
            localReadVersion={localReadVersion}
            surfaceCardId={loadingReviewCurrentCard.cardId}
            surfaceClassName="review-card-surface review-card-surface-front"
            surfaceFrontText={loadingReviewCurrentCard.frontText}
            surfaceTestId="review-current-front-card"
            workspaceId={workspaceId}
          />
        ) : (
          <div className="review-card-surface review-card-surface-front review-loading-card-surface" aria-hidden="true">
            <div className="review-label">{frontSideLabel}</div>
            <div className="review-card-body">
              <div className="review-loading-card-lines">
                <span className="review-loading-line review-loading-line-title" />
                <span className="review-loading-line" />
                <span className="review-loading-line review-loading-line-short" />
              </div>
              <div className="review-card-actions">
                <ReviewCardSpeechButton
                  ariaLabel={frontSpeechButtonAriaLabel}
                  disabled={true}
                  isShortcutTarget={false}
                  isSpeaking={false}
                  onToggleSpeech={handleDisabledAction}
                />
                <ReviewCardEditButton disabled={true} onEdit={handleDisabledAction} testId="review-edit-front" />
              </div>
            </div>
          </div>
        )}
      </div>
      <div className="review-meta review-meta-loading">
        <span>{reviewLoadingSnapshot === null ? t("reviewScreen.loading.reviewQueue") : t("reviewScreen.loading.snapshot")}</span>
      </div>
      <div className="review-actions-dock">
        <button
          type="button"
          className="primary-btn review-reveal-btn"
          disabled
          data-testid="review-reveal-answer"
        >
          <span className="review-reveal-btn-content">
            <ReviewEyeIcon />
            <span>{t("reviewScreen.actions.revealAnswer")}</span>
          </span>
        </button>
      </div>
    </>
  );
}

function ReviewRatingButtonColumn(props: ReviewRatingButtonColumnProps): ReactElement {
  const { isSubmitting, onReview, onShortcutButtonPointerEnter, options, onAgainButton } = props;

  return (
    <div className="rating-bar-column">
      {options.map((option) => (
        <button
          key={option.rating}
          ref={option.rating === 0 ? onAgainButton : undefined}
          type="button"
          className="rating-btn"
          aria-keyshortcuts={reviewRatingShortcutKeys[option.rating]}
          disabled={isSubmitting}
          onClick={() => onReview(option.rating)}
          onPointerEnter={onShortcutButtonPointerEnter}
          data-testid={`review-rate-${option.testId}`}
        >
          <span className="rating-btn-title-row">
            <ReviewRatingIcon rating={option.rating} />
            <span className="rating-btn-title">{option.title}</span>
          </span>
          <span className="rating-btn-subtitle">{option.intervalDescription}</span>
          <ReviewShortcutHint keyLabel={reviewRatingShortcutKeys[option.rating]} />
        </button>
      ))}
    </div>
  );
}

function ReviewUndoButton(props: Readonly<{
  action: ReviewUndoAction;
  onShortcutButtonPointerEnter: ReviewShortcutPointerEnterHandler;
}>): ReactElement {
  const { t } = useI18n();
  const { action, onShortcutButtonPointerEnter } = props;

  return (
    <button
      type="button"
      className="review-study-btn"
      aria-label={t("reviewScreen.actions.undoAriaLabel")}
      aria-busy={action.pending}
      disabled={action.disabled}
      onClick={() => void action.onUndo()}
      onPointerEnter={onShortcutButtonPointerEnter}
      data-testid="review-undo"
    >
      <ReviewUndoIcon />
      <span>{action.pending ? t("common.loading") : t("reviewScreen.actions.undo")}</span>
    </button>
  );
}

function ReviewActiveCardPane(props: ReviewActiveCardPaneProps): ReactElement {
  const {
    canDefer,
    showLater,
    onLater,
    presentationId,
    showFirstReviewOnboarding,
    surfaceRef,
    activeSideCopyButtonRef,
    activeSpeechSide,
    isAnswerVisible,
    isSubmitting,
    localReadVersion,
    onAiHandoff,
    onEditCard,
    onRequestTagFilter,
    onRequestTextSelection,
    onRevealAnswer,
    onHideAnswer,
    undoButton,
    onReview,
    onShortcutButtonPointerEnter,
    onToggleSpeech,
    reviewButtonErrorMessage,
    reviewButtonOptions,
    reviewRatingErrorMessage,
    selectedBackSpeakableText,
    selectedCard,
    selectedFrontSpeakableText,
    workspaceId,
  } = props;
  const { t } = useI18n();
  const frontSideLabel = t("reviewScreen.sides.front");
  const backSideLabel = t("reviewScreen.sides.back");
  const leftReviewButtonOptions = reviewButtonOptions.slice(0, REVIEW_BUTTONS_PER_COLUMN);
  const rightReviewButtonOptions = reviewButtonOptions.slice(REVIEW_BUTTONS_PER_COLUMN, REVIEW_BUTTONS_PER_COLUMN * 2);
  const [revealButton, setRevealButton] = useState<HTMLButtonElement | null>(null);
  const [againButton, setAgainButton] = useState<HTMLButtonElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const frontTargetRef = useRef<HTMLDivElement>(null);
  const backTargetRef = useRef<HTMLDivElement>(null);
  const wasAnswerVisibleRef = useRef(isAnswerVisible);
  const manualScrollRef = useRef<{
    presentationId: string;
    isAnswerVisible: boolean;
    top: number;
    answer: { offset: number; visibleHeight: number } | null;
  } | null>(null);
  const shortcutTarget: ReviewCardShortcutTarget = { copyButtonRef: activeSideCopyButtonRef };

  function openSelectedCardEditor(trigger: HTMLButtonElement): void {
    onEditCard(selectedCard, trigger, surfaceRef.current);
  }

  useLayoutEffect(() => {
    const stack = contentRef.current;
    // Activity reconnects this layout effect before the ancestor's surfaceRef.
    const pane = stack?.parentElement ?? null;
    const dock = controlsRef.current;
    const front = frontTargetRef.current;
    const target = isAnswerVisible ? backTargetRef.current : front;
    if (pane === null || stack === null || dock === null || front === null || target === null) return;

    const updateDock = (): number => {
      const style = getComputedStyle(pane);
      const available = pane.getBoundingClientRect().height - parseFloat(style.paddingTop);
      const clearance = dock.getBoundingClientRect().height + parseFloat(style.rowGap);
      const canPinDock = clearance + parseFloat(getComputedStyle(stack).minHeight) <= available;
      dock.toggleAttribute("data-inline", !canPinDock);
      const inset = canPinDock ? clearance : 0;
      pane.style.scrollPaddingBottom = `${inset}px`;
      return inset;
    };

    let dockInset = updateDock();
    const saved = manualScrollRef.current;
    let manual = saved?.presentationId === presentationId && saved.isAnswerVisible === isAnswerVisible
      ? saved
      : null;

    const restoreScroll = (): void => {
      if (manual === null) {
        target.scrollIntoView(REVIEW_SCROLL_INTO_VIEW_OPTIONS);
      } else if (manual.answer === null) {
        pane.scrollTop = manual.top;
      } else {
        const { offset, visibleHeight } = manual.answer;
        const viewport = pane.getBoundingClientRect();
        const answer = target.getBoundingClientRect();
        // Keep the reading offset unless reflow would hide the previously visible answer.
        const heightToKeep = Math.min(visibleHeight, answer.height);
        const nextOffset = offset > 0
          ? Math.min(offset, Math.max(0, viewport.height - dockInset - heightToKeep))
          : Math.max(offset, heightToKeep - answer.height);
        pane.scrollTop += answer.top - viewport.top - nextOffset;
      }
    };
    restoreScroll();
    const didChangeSide = wasAnswerVisibleRef.current !== isAnswerVisible;
    wasAnswerVisibleRef.current = isAnswerVisible;
    const active = document.activeElement;
    if (didChangeSide && (active === document.body || active === pane || active === front)) {
      target.focus({ preventScroll: true });
    }
    const clearDockInset = (): void => {
      pane.style.removeProperty("scroll-padding-bottom");
    };
    if (typeof ResizeObserver === "undefined") return clearDockInset;

    let top = pane.scrollTop;
    const rememberScroll = (): void => {
      if (pane.scrollTop === top) return;
      top = pane.scrollTop;
      const viewport = pane.getBoundingClientRect();
      const bounds = target.getBoundingClientRect();
      const visibleHeight = Math.min(bounds.bottom, viewport.bottom - dockInset) - Math.max(bounds.top, viewport.top);
      const answer = isAnswerVisible && visibleHeight > 0
        ? { offset: bounds.top - viewport.top, visibleHeight }
        : null;
      manual = { presentationId, isAnswerVisible, top, answer };
    };
    const observer = new ResizeObserver(() => {
      dockInset = updateDock();
      if (isAnswerVisible) restoreScroll();
      top = pane.scrollTop;
    });
    observer.observe(pane);
    observer.observe(dock, { box: "border-box" });
    observer.observe(front);
    pane.addEventListener("scroll", rememberScroll);
    return () => {
      manualScrollRef.current = manual;
      observer.disconnect();
      clearDockInset();
      pane.removeEventListener("scroll", rememberScroll);
    };
  }, [isAnswerVisible, presentationId]);

  return (
    <>
      <div className="review-card-stack" ref={contentRef}>
        <div className="review-pane-head" ref={headerRef}>
          <ReviewCardHeadTags
            key={selectedCard.cardId}
            onRequestTagFilter={onRequestTagFilter}
            tags={selectedCard.tags}
          />
        </div>
        <div className="review-card-scroll-target" tabIndex={-1} ref={frontTargetRef}>
          <ReviewCardSide
            key={presentationId}
            label={frontSideLabel}
            aiButtonAriaLabel={null}
            text={selectedCard.frontText}
            contentClassName="review-front"
            copySource={{ cardId: selectedCard.cardId, side: "front", sourceText: selectedCard.frontText }}
            edit={{ disabled: false, onEdit: openSelectedCardEditor, testId: "review-edit-front" }}
            isSpeaking={activeSpeechSide === "front"}
            onOpenAi={null}
            onOpenTextSelection={() => onRequestTextSelection("front")}
            onToggleSpeech={() => onToggleSpeech("front", selectedCard.frontText)}
            repetitionCount={selectedCard.reps}
            shortcutTarget={isAnswerVisible ? null : shortcutTarget}
            showAiButton={false}
            showSpeechButton={selectedFrontSpeakableText !== ""}
            speechButtonAriaLabel={t(activeSpeechSide === "front" ? "reviewScreen.speakAriaLabel.stop" : "reviewScreen.speakAriaLabel.start", {
              side: frontSideLabel.toLowerCase(),
            })}
            speechButtonDisabled={false}
            localReadVersion={localReadVersion}
            surfaceCardId={selectedCard.cardId}
            surfaceClassName="review-card-surface review-card-surface-front"
            surfaceFrontText={selectedCard.frontText}
            surfaceTestId="review-current-front-card"
            workspaceId={workspaceId}
          />
        </div>

        {isAnswerVisible ? (
          <div className="review-card-scroll-target" tabIndex={-1} ref={backTargetRef}>
            <ReviewCardSide
              label={backSideLabel}
              aiButtonAriaLabel={t("reviewScreen.aiOpenAriaLabel", {
                side: backSideLabel.toLowerCase(),
              })}
              text={selectedCard.backText === "" ? t("common.noBackText") : selectedCard.backText}
              contentClassName="review-back"
              copySource={{ cardId: selectedCard.cardId, side: "back", sourceText: selectedCard.backText }}
              edit={{ disabled: false, onEdit: openSelectedCardEditor, testId: "review-edit-back" }}
              isSpeaking={activeSpeechSide === "back"}
              onOpenAi={() => void onAiHandoff(selectedCard)}
              onOpenTextSelection={() => onRequestTextSelection("back")}
              onToggleSpeech={() => onToggleSpeech("back", selectedCard.backText)}
              repetitionCount={null}
              shortcutTarget={shortcutTarget}
              showAiButton={true}
              showSpeechButton={selectedBackSpeakableText !== ""}
              speechButtonAriaLabel={t(activeSpeechSide === "back" ? "reviewScreen.speakAriaLabel.stop" : "reviewScreen.speakAriaLabel.start", {
                side: backSideLabel.toLowerCase(),
              })}
              speechButtonDisabled={false}
              localReadVersion={localReadVersion}
              surfaceClassName="review-card-surface review-card-answer"
              workspaceId={workspaceId}
            />
          </div>
        ) : null}
      </div>

      <div className="review-actions-dock" ref={controlsRef} key={presentationId}>
        {reviewRatingErrorMessage === "" ? null : (
          <p className="error-banner" role="alert">{reviewRatingErrorMessage}</p>
        )}
        {isAnswerVisible ? (
          <button
            type="button"
            className="review-study-btn"
            aria-label={t("reviewScreen.actions.backAriaLabel")}
            disabled={isSubmitting}
            onClick={onHideAnswer}
            onPointerEnter={onShortcutButtonPointerEnter}
            data-testid="review-back"
          >
            <ReviewBackIcon />
            <span>{t("reviewScreen.actions.back")}</span>
          </button>
        ) : showLater || undoButton !== null ? (
          <div className="review-study-actions">
            {undoButton}
            {showLater ? (
              <button
                type="button"
                className="review-study-btn review-later-btn"
                aria-label={t("reviewScreen.actions.laterAriaLabel")}
                disabled={!canDefer}
                onClick={() => void onLater()}
                onPointerEnter={onShortcutButtonPointerEnter}
                data-testid="review-later"
              >
                <ReviewLaterIcon />
                <span>{t("reviewScreen.actions.later")}</span>
              </button>
            ) : null}
          </div>
        ) : null}
        {isAnswerVisible ? (
          reviewButtonErrorMessage !== "" ? (
            <p className="error-banner">{reviewButtonErrorMessage}</p>
          ) : (
            <div className="rating-bar">
              <ReviewRatingButtonColumn
                onAgainButton={setAgainButton}
                isSubmitting={isSubmitting}
                onReview={(rating) => {
                  void onReview(selectedCard, rating);
                }}
                onShortcutButtonPointerEnter={onShortcutButtonPointerEnter}
                options={leftReviewButtonOptions}
              />
              <ReviewRatingButtonColumn
                onAgainButton={setAgainButton}
                isSubmitting={isSubmitting}
                onReview={(rating) => {
                  void onReview(selectedCard, rating);
                }}
                onShortcutButtonPointerEnter={onShortcutButtonPointerEnter}
                options={rightReviewButtonOptions}
              />
            </div>
          )
        ) : (
          <button
            type="button"
            className="primary-btn review-reveal-btn"
            ref={setRevealButton}
            aria-keyshortcuts={REVIEW_REVEAL_SHORTCUT_ARIA_KEYS}
            disabled={isSubmitting}
            onClick={onRevealAnswer}
            onPointerEnter={onShortcutButtonPointerEnter}
            data-testid="review-reveal-answer"
          >
            <span className="review-reveal-btn-content">
              <ReviewEyeIcon />
              <span>{t("reviewScreen.actions.revealAnswer")}</span>
            </span>
            <ReviewShortcutHint keyLabel={`${t("reviewScreen.shortcuts.spaceKey")} / ${t("reviewScreen.shortcuts.enterKey")}`} />
          </button>
        )}
      </div>
      {showFirstReviewOnboarding && !isSubmitting && reviewButtonErrorMessage === "" && reviewRatingErrorMessage === "" ? (
        <ReviewOnboardingOverlay
          target={isAnswerVisible ? againButton : revealButton}
          surfaceRef={surfaceRef}
          contentRef={contentRef}
          headerRef={headerRef}
          controlsRef={controlsRef}
          stage={isAnswerVisible ? "again" : "reveal"}
        />
      ) : null}
    </>
  );
}

export function ReviewPane(props: ReviewPaneProps): ReactElement {
  const surfaceRef = useRef<HTMLElement>(null);
  const emptyControlsRef = useRef<HTMLDivElement>(null);
  const {
    canDefer,
    showLater,
    onLater,
    presentationId,
    showFirstReviewOnboarding,
    activeSideCopyButtonRef,
    activeSpeechSide,
    emptyPaneProps,
    hasLoadedReviewData,
    isAnswerVisible,
    isInitialReviewLoad,
    isSubmitting,
    lastSubmittedReview,
    localReadVersion,
    loadingReviewCurrentCard,
    onAiHandoff,
    onEditCard,
    onRequestTagFilter,
    onRequestTextSelection,
    onRevealAnswer,
    onHideAnswer,
    undoAction,
    onReview,
    onShortcutButtonPointerEnter,
    onToggleSpeech,
    reviewButtonErrorMessage,
    reviewButtonOptions,
    reviewLoadingSnapshot,
    reviewRatingErrorMessage,
    reviewSubmitState,
    selectedBackSpeakableText,
    selectedCard,
    selectedFrontSpeakableText,
    workspaceId,
  } = props;
  const undoButton = undoAction === null ? null : (
    <ReviewUndoButton key={undoAction.targetId} action={undoAction} onShortcutButtonPointerEnter={onShortcutButtonPointerEnter} />
  );
  const reviewPaneState = resolveReviewPaneState(isInitialReviewLoad, selectedCard);
  const reviewPaneEmptyReason = resolveReviewPaneEmptyReason(isInitialReviewLoad, selectedCard, emptyPaneProps.hasCards && !emptyPaneProps.isPractice);

  useLayoutEffect(() => {
    if (reviewPaneState === "empty" && surfaceRef.current !== null) {
      surfaceRef.current.scrollTop = 0;
    }
  }, [reviewPaneState]);

  useEffect(() => {
    if (reviewPaneState === "empty") {
      discardReviewNextCardVisibleSpan();
      return;
    }
    if (reviewPaneState === "card" && selectedCard !== null && presentationId !== null) {
      finishReviewNextCardVisibleSpan(presentationId, selectedCard.frontText);
    }
  }, [reviewPaneState, presentationId]);

  return (
    <section
      className="review-pane"
      ref={surfaceRef}
      tabIndex={-1}
      data-testid="review-pane"
      data-review-pane-state={reviewPaneState}
      data-review-pane-empty-reason={reviewPaneEmptyReason}
      data-review-current-card-id={selectedCard?.cardId ?? ""}
      data-review-submit-state={reviewSubmitState}
      data-review-last-submitted-card-id={lastSubmittedReview?.cardId ?? ""}
      data-review-last-submitted-rating={formatReviewSubmitRating(lastSubmittedReview)}
    >
      {reviewPaneState === "loading" ? (
        <ReviewLoadingPane
          localReadVersion={localReadVersion}
          loadingReviewCurrentCard={loadingReviewCurrentCard}
          onRequestTagFilter={onRequestTagFilter}
          onRequestTextSelection={onRequestTextSelection}
          reviewLoadingSnapshot={reviewLoadingSnapshot}
          workspaceId={workspaceId}
        />
      ) : null}
      {reviewPaneState === "empty" && hasLoadedReviewData ? (
        <>
          <ReviewEmptyPane
            {...emptyPaneProps}
            surfaceRef={surfaceRef}
            controlsRef={undoButton === null ? undefined : emptyControlsRef}
          />
          {undoButton !== null ? (
            <div className="review-actions-dock" ref={emptyControlsRef}>{undoButton}</div>
          ) : null}
        </>
      ) : null}
      {reviewPaneState === "card" && selectedCard !== null && presentationId !== null ? (
        <ReviewActiveCardPane
          canDefer={canDefer}
          showLater={showLater}
          onLater={onLater}
          presentationId={presentationId}
          showFirstReviewOnboarding={showFirstReviewOnboarding}
          surfaceRef={surfaceRef}
          activeSideCopyButtonRef={activeSideCopyButtonRef}
          activeSpeechSide={activeSpeechSide}
          isAnswerVisible={isAnswerVisible}
          isSubmitting={isSubmitting}
          localReadVersion={localReadVersion}
          onAiHandoff={onAiHandoff}
          onEditCard={onEditCard}
          onRequestTagFilter={onRequestTagFilter}
          onRequestTextSelection={onRequestTextSelection}
          onRevealAnswer={onRevealAnswer}
          onHideAnswer={onHideAnswer}
          undoButton={undoButton}
          onReview={onReview}
          onShortcutButtonPointerEnter={onShortcutButtonPointerEnter}
          onToggleSpeech={onToggleSpeech}
          reviewButtonErrorMessage={reviewButtonErrorMessage}
          reviewButtonOptions={reviewButtonOptions}
          reviewRatingErrorMessage={reviewRatingErrorMessage}
          selectedBackSpeakableText={selectedBackSpeakableText}
          selectedCard={selectedCard}
          selectedFrontSpeakableText={selectedFrontSpeakableText}
          workspaceId={workspaceId}
        />
      ) : null}
    </section>
  );
}
