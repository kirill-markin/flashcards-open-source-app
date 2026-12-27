import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReviewRating } from "../../../../backend/src/scheduling";
import { track } from "../../analytics";
import { createBrowserUuidV4 } from "../../browserUuid";
import { useAppData, useReviewLeaderboardBadge, useReviewProgressBadge } from "../../appData";
import { collectAccessibleWorkspaceIds } from "../../appData/progress/state/progressScope";
import { useReviewPaywallPresenter } from "../../premium/PremiumProvider";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../appError/AppErrorContext";
import { ALL_CARDS_REVIEW_FILTER, currentReviewCard, isReviewFilterEqual } from "../../appData/domain";
import type { FeedbackDialogProps } from "../../feedback/FeedbackDialog";
import { useI18n } from "../../i18n";
import { normalizeCaughtError } from "../../observability/webObservability";
import {
  discardReviewNextCardVisibleSpan,
  finishReviewNextCardVisibleSpan,
  setReviewNextCardVisibleReactionPlayed,
  startReviewNextCardVisibleSpan,
} from "../../observability/reviewTimingSpans";
import { ChatReviewContext } from "../../chat/handoff/ChatReviewHandoff";
import { useAiCardHandoff } from "../../chat/handoff/useAiCardHandoff";
import { useTransientMessage } from "../../useTransientMessage";
import { completeCatalogImmediateStudy } from "../catalog/catalogImmediateAttempt";
import type { Card, ReviewFilter } from "../../types";
import { handleRefreshLocalDataError } from "../shared/refreshLocalDataError";
import { isCardFormStateDirty } from "../cards/form/CardForm";
import type { ReviewCardCopyButtonHandle } from "./components/card/ReviewCardCopyButton";
import type { ReviewEditorModalProps } from "./components/card/ReviewEditorModal";
import { reviewSideMarkdownForClipboard } from "./components/card/reviewClipboardMarkdown";
import type { ReviewTextSelectionDialogProps, ReviewTextSelectionRequest } from "./components/card/ReviewTextSelectionDialog";
import type { ReviewMoreActionsMenuProps } from "./components/ReviewMoreActionsMenu";
import type { ReviewPaneProps } from "./components/ReviewPane";
import type { ReviewQueuePanelProps } from "./components/ReviewQueuePanel";
import type { ReviewScreenHeaderProps } from "./components/ReviewScreenHeader";
import { buildReviewButtonOptions, type ReviewButtonOption } from "./components/reviewRatingOptions";
import { type LastSubmittedReview, type ReviewSubmitState } from "./components/reviewScreenTypes";
import { useReviewCardEditor } from "./components/card/useReviewCardEditor";
import { practiceDelaySeconds, type PracticeAction } from "./data/practiceSession";
import { useStudyHistory } from "./data/useStudyHistory";
import { getBrowserTimeZone } from "../../progress/progressDates";
import { useReviewModeActions, type ReviewMode } from "./data/useReviewModeActions";
import { useReviewScreenData, type ReviewSubmissionOutcome } from "./data/useReviewScreenData";
import { isCardInReviewScope, isMissingDeckReviewFilterFallback, resolveReviewFilterTitle } from "./data/reviewScreenDataState";
import { useReviewFilterMenu } from "./filters/useReviewFilterMenu";
import type { GuestSignInAfterReviewPromptProps } from "./guest/GuestSignInAfterReviewPrompt";
import type { ReviewHardReminderDialogProps } from "./hardReminder/ReviewHardReminderDialog";
import { appendRecentReviewRatings } from "./hardReminder/reviewHardReminder";
import { useReviewKeyboardShortcuts } from "./input/useReviewKeyboardShortcuts";
import type { MobileAppPromotionDialogProps } from "./mobileAppPromo/MobileAppPromotionDialog";
import { usePostReviewPrompts } from "./usePostReviewPrompts";
import { useReviewRatingReactions, type UseReviewRatingReactionsResult } from "./reactions/useReviewRatingReactions";
import { makeReviewSpeakableText, useReviewSpeech, type ReviewSpeechSide } from "./speech/reviewSpeech";
import type { ReviewTagFilterDialogProps, ReviewTagFilterRequest } from "./tagFilter/ReviewTagFilterDialog";

export type UseReviewScreenControllerResult = Readonly<{
  modeActions: Pick<ReturnType<typeof useReviewModeActions>,
    "mode" | "prepareMode" | "commitMode" | "previewPractice" | "practice" | "reviewQueueCards" | "timing" | "isPromotionPending"
  > & Readonly<{
    presentationId: string | null;
    onLater: () => Promise<void>;
    canDefer: boolean;
  }>;
  dismissReviewReactions: UseReviewRatingReactionsResult["dismissReactions"];
  editorModalProps: ReviewEditorModalProps;
  feedbackDialogProps: FeedbackDialogProps;
  guestSignInPromptProps: GuestSignInAfterReviewPromptProps;
  hardReminderDialogProps: ReviewHardReminderDialogProps;
  headerProps: ReviewScreenHeaderProps;
  mobileAppPromotionDialogProps: MobileAppPromotionDialogProps;
  moreActionsProps: Omit<ReviewMoreActionsMenuProps, "queue"> | null;
  paneProps: ReviewPaneProps;
  queuePanelProps: ReviewQueuePanelProps;
  reviewReactionDismissedEvents: UseReviewRatingReactionsResult["dismissedEvents"];
  reviewReactionFallbackHandler: UseReviewRatingReactionsResult["handleReactionEventFallback"];
  reviewReactionEvents: UseReviewRatingReactionsResult["events"];
  tagFilterDialogProps: ReviewTagFilterDialogProps;
  textSelectionDialogProps: ReviewTextSelectionDialogProps;
}>;

export type UseReviewScreenControllerParams = Readonly<{
  reviewReactionAnimationsEnabled: boolean;
  workspaceDueCount: number;
}>;

export function useReviewScreenController(
  params: UseReviewScreenControllerParams,
): UseReviewScreenControllerResult {
  const { reviewReactionAnimationsEnabled, workspaceDueCount } = params;
  const appData = useAppData();
  const {
    activeWorkspace,
    availableWorkspaces,
    cloudSettings,
    errorMessage,
    firstCardAdditionOnboardingCompleted,
    firstReviewOnboardingCompleted,
    isSessionVerified,
    selectedReviewFilter,
    workspaceSettings,
    isSyncing,
    localReadVersion,
    syncAppliedRemoteChangesVersion,
    runMediaUploadTransfers,
    selectReviewFilter,
    session,
    updateCardItem,
    deleteCardItem,
    setErrorMessage,
  } = appData;
  const chatReview = useContext(ChatReviewContext);
  const reviewPaywall = useReviewPaywallPresenter();
  const reviewLeaderboardBadge = useReviewLeaderboardBadge();
  const reviewProgressBadge = useReviewProgressBadge();
  const { formatCount, locale, messages, t } = useI18n();
  const { indexedDbOpenRecoveryState, showCapturedTechnicalError, showTechnicalError } = useAppErrorDialog();
  const [answerId, setAnswerId] = useState<string | null>(null);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const lastActionRef = useRef(0);
  const [retryGeneration, setRetryGeneration] = useState(0);
  const [reviewSubmitState, setReviewSubmitState] = useState<ReviewSubmitState>("idle");
  const [lastSubmittedReview, setLastSubmittedReview] = useState<LastSubmittedReview | null>(null);
  const [isReviewQueuePanelOpen, setIsReviewQueuePanelOpen] = useState<boolean>(false);
  const [tagFilterRequest, setTagFilterRequest] = useState<ReviewTagFilterRequest | null>(null);
  const [textSelectionRequest, setTextSelectionRequest] = useState<ReviewTextSelectionRequest | null>(null);
  const isTagFilterDialogOpen = tagFilterRequest !== null;
  const recentReviewRatingsRef = useRef<Array<ReviewRating>>([]);

  const lastCapturedReviewButtonErrorKeyRef = useRef<string>("");
  const activeSideCopyButtonRef = useRef<ReviewCardCopyButtonHandle | null>(null);
  const { message: reviewSpeechMessage, showMessage: showReviewSpeechMessage } = useTransientMessage(3000);
  const { message: reviewFeedbackMessage, showMessage: showReviewFeedbackMessage } = useTransientMessage(3000);
  const {
    dismissReactions: dismissReviewReactions,
    dismissedEvents: reviewReactionDismissedEvents,
    emitReaction: emitReviewReaction,
    events: reviewReactionEvents,
    handleReactionEventFallback: handleReviewReactionEventFallback,
  } = useReviewRatingReactions({
    reviewReactionAnimationsEnabled,
  });
  const history = useStudyHistory(appData);
  const review = useReviewScreenData({
    activeWorkspaceId: activeWorkspace?.workspaceId ?? null,
    appErrorMessage: errorMessage,
    cloudSettings,
    isSyncing,
    localReadVersion,
    selectReviewFilter,
    selectedReviewFilter,
    setErrorMessage,
    submitReviewItem: async (card, rating, filter, reviewPin) => (await history.save({
      kind: "review_rating", card, rating, filter, reviewPin, tappedAtMillis: Date.now(), timeZone: getBrowserTimeZone(),
    })).card,
    syncAppliedRemoteChangesVersion,
    userId: session?.userId ?? null,
  });
  const {
    deckSummaries, isReviewLoading, localWorkspaceCardCount, resolvedReviewFilter, reviewCounts,
    reviewSessionId, reviewTagSummaries, selectedReviewFilterTitle, tagSuggestions,
  } = review;
  const actions = useReviewModeActions(appData, review, history);
  const { mode, timing, isPromotionPending, activeQueue: activeReviewQueue } = actions;
  const isPractice = mode === "practice";
  const reviewLoadErrorMessage = actions.loadError;
  const reviewRatingErrorMessage = actions.actionError;
  const hasLoadedReviewData = review.hasLoadedReviewData && reviewLoadErrorMessage === "";
  const reviewLoadingSnapshot = isPractice ? null : review.reviewLoadingSnapshot;
  const isInitialReviewLoad = isPractice ? actions.isLoading : review.isInitialReviewLoad;
  const nextDueAtMillis = isPractice ? null : review.nextDueAtMillis;
  const queueCards = isPractice ? activeReviewQueue : review.queueCards;
  const presentationId = useMemo(() => {
    if (actions.currentPresentationId === null || isPractice) return actions.currentPresentationId;
    return createBrowserUuidV4();
  }, [actions.currentPresentationId, isPractice, reviewSessionId, activeWorkspace?.workspaceId, session?.userId]);
  const presentation = useMemo(() => ({
    id: presentationId, revealed: false, consumed: false,
  }), [activeWorkspace?.workspaceId, session?.userId, reviewSessionId, mode, presentationId, retryGeneration]);
  const isAnswerVisible = presentationId !== null && answerId === presentationId;
  const isSubmitting = history.undoing || isPromotionPending || (submittingId !== null && (submittingId === presentationId || presentationId === null));
  const selectedCard = currentReviewCard(activeReviewQueue);
  useEffect(() => {
    if (!isPractice && isSessionVerified && session !== null && activeWorkspace !== null && selectedCard !== null && !isInitialReviewLoad) {
      completeCatalogImmediateStudy(session.userId, activeWorkspace.workspaceId, selectedCard.cardId);
    }
  }, [activeWorkspace?.workspaceId, isInitialReviewLoad, isPractice, isSessionVerified, selectedCard?.cardId, session?.userId]);
  const loadingReviewCurrentCard = reviewLoadingSnapshot?.currentCard ?? reviewLoadingSnapshot?.queuePreview[0] ?? null;
  const visibleReviewCardId = isInitialReviewLoad ? loadingReviewCurrentCard?.cardId : selectedCard?.cardId;
  const visibleTextSelectionRequest = textSelectionRequest !== null
    && textSelectionRequest.cardId === visibleReviewCardId
    && textSelectionRequest.workspaceId === (activeWorkspace?.workspaceId ?? null)
    && (textSelectionRequest.side === "front" || isAnswerVisible)
    ? textSelectionRequest
    : null;
  const isTextSelectionDialogOpen = visibleTextSelectionRequest !== null;
  const {
    activeSide: activeSpeechSide,
    stopSpeech,
    toggleSpeech,
  } = useReviewSpeech({
    locale,
    showMessage: showReviewSpeechMessage,
    speechUnavailableMessage: t("reviewScreen.speechUnavailable"),
  });
  const [draftMode, setDraftMode] = useState<ReviewMode | null>(null);
  const isReviewMoreActionsMenuOpen = draftMode !== null;
  const {
    activeReviewFilterOptionId,
    activeReviewFilterOptionKey,
    getReviewFilterOptionId,
    handleCloseMenu,
    handleReviewFilterComboboxKeyDown,
    handleReviewFilterListboxKeyDown,
    openReviewFilterMenu,
    handleReviewFilterMenuToggle,
    handleReviewFilterSelect,
    hasVisibleReviewFilterChoices,
    isReviewFilterMenuOpen,
    reviewDeckSearchInputRef,
    reviewDeckSearchText,
    reviewFilterListboxId,
    reviewFilterListboxRef,
    reviewFilterMenuRef,
    reviewFilterMenuItems,
    reviewFilterTriggerRef,
    setReviewDeckSearchText,
    shouldShowReviewDeckSearch,
    visibleReviewDeckFilterMenuItems,
    visibleReviewTagFilterMenuItems,
  } = useReviewFilterMenu({
    deckSummaries,
    onOpen: dismissReviewReactions,
    onSelectReviewFilter: handleSelectReviewFilter,
    reviewTagSummaries,
    selectedReviewFilter,
    workspaceId: activeWorkspace?.workspaceId ?? null,
  });
  const {
    captureEditorPresentationToken,
    editorErrorMessage,
    editingCard,
    editorFormState,
    editorOpener,
    handleEditorDelete,
    handleEditorSaveForAiHandoff,
    handleRetryMediaUploadTransfer,
    handleEditorSave,
    handlePrepareImageMedia,
    handleOpenEditor,
    handleOpenQueueEditor,
    handleCloseEditor,
    handleCloseEditorAfterAiHandoff,
    isEditorPresented,
    isEditorSaving,
    isEditorSubmissionAllowed,
    isEditorSubmissionBlocked,
    managedMediaState,
    shouldRestoreOpenerFocus,
    setEditorFormState,
  } = useReviewCardEditor({
    cloudSettings,
    deleteCardItem: async (id) => actions.observeEditedCard(await deleteCardItem(id)),
    installationId: cloudSettings?.installationId ?? null,
    localReadVersion,
    queueCards,
    runMediaUploadTransfers,
    selectedCard,
    setErrorMessage,
    t,
    updateCardItem: async (id, input) => actions.observeEditedCard(await updateCardItem(id, input)),
    userId: session?.userId ?? null,
    workspaceId: activeWorkspace?.workspaceId ?? null,
  });
  const handoffCardToAi = useAiCardHandoff();
  const {
    beginSavedReviewPromptOpportunity,
    feedbackDialogProps,
    guestSignInPromptProps,
    hardReminderDialogProps,
    isFeedbackDialogOpen,
    isGuestSignInPromptVisible,
    isHardReminderVisible,
    isMobileAppPromotionDialogOpen,
    maybeOpenPostReviewPrompt,
    mobileAppPromotionDialogProps,
  } = usePostReviewPrompts({
    accountId: session?.canonicalAccountId ?? session?.userId ?? null,
    indexedDbOpenRecoveryState,
    installationId: cloudSettings?.installationId ?? null,
    isEditorPresented,
    isGuest: session?.browserGuestCapabilities?.isGuest === true,
    isReviewFilterMenuOpen,
    // Also block pending prompt decisions while the user is practicing.
    isReviewMoreActionsMenuOpen: isReviewMoreActionsMenuOpen || isPractice,
    isSessionVerified,
    isTagFilterDialogOpen,
    isTextSelectionDialogOpen,
    linkedUserId: cloudSettings?.linkedUserId ?? null,
    locale,
    onFeedbackSubmitted: showReviewFeedbackMessage,
    reviewWorkspaceIds: collectAccessibleWorkspaceIds(activeWorkspace?.workspaceId ?? null, availableWorkspaces),
    userId: session?.userId ?? null,
    workspaceId: activeWorkspace?.workspaceId ?? null,
  });
  const prepareFaces = useMemo(() => {
    const cache = new WeakMap<Card, Readonly<{ front: string; back: string }>>();
    return (card: Card) => {
      const prepared = cache.get(card);
      if (prepared !== undefined) return prepared;
      const faces = { front: makeReviewSpeakableText(card.frontText), back: makeReviewSpeakableText(card.backText) };
      cache.set(card, faces);
      return faces;
    };
  }, []);
  const faces = selectedCard === null ? null : prepareFaces(selectedCard);
  const selectedFrontSpeakableText = faces?.front ?? "";
  const selectedBackSpeakableText = faces?.back ?? "";
  const hasCards = localWorkspaceCardCount > 0;
  const isFiltered = resolvedReviewFilter.kind !== "allCards";
  const canShowOnboarding = !isPractice && (session?.browserGuestCapabilities?.isGuest !== true || isSessionVerified)
    && !isEditorPresented && !isFeedbackDialogOpen && !isHardReminderVisible
    && !isGuestSignInPromptVisible && !isMobileAppPromotionDialogOpen
    && !isReviewFilterMenuOpen && !isReviewMoreActionsMenuOpen && !isTagFilterDialogOpen && !isTextSelectionDialogOpen
    && !isReviewQueuePanelOpen && reviewPaywall?.isPresented !== true
    && !indexedDbOpenRecoveryState.isFailed;
  function resolveLocalizedReviewFilterTitle(reviewFilter: ReviewFilter): string {
    return resolveReviewFilterTitle(
      reviewFilter,
      deckSummaries,
      t("filters.allCards"),
      t("reviewFilterMenu.noTags"),
      formatCount(
        reviewFilter.kind === "tags" ? reviewFilter.tags.length : 0,
        messages.common.countLabels.tag,
      ),
    );
  }
  const requestedReviewFilterTitle = resolveLocalizedReviewFilterTitle(selectedReviewFilter);
  const visibleSelectedReviewFilterTitle = isInitialReviewLoad && reviewLoadingSnapshot !== null
    ? reviewLoadingSnapshot.resolvedReviewFilterTitle
    : isReviewLoading
      ? requestedReviewFilterTitle
      : selectedReviewFilterTitle;

  function markIndexedDbOpenRecoveryFailure(error: unknown): boolean {
    return markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error);
  }

  function handleReviewQueueShortcutClick(): void {
    if (isReviewQueuePanelOpen) {
      handleReviewQueuePanelClose();
      return;
    }
    track({ name: "review_queue_opened", screen: "review", mode });
    setIsReviewQueuePanelOpen(true);
  }

  function handleReviewQueuePanelClose(): void {
    track({ name: "review_queue_closed", screen: "review", mode });
    setIsReviewQueuePanelOpen(false);
  }

  function openMoreActions(): void {
    if (isReviewFilterMenuOpen) handleCloseMenu();
    if (isReviewQueuePanelOpen) handleReviewQueuePanelClose();
    stopSpeech();
    setDraftMode(mode);
    track({ name: "review_menu_opened", screen: "review", mode });
  }

  function selectMode(selected: ReviewMode): void {
    if (draftMode === null) return;
    track({ name: "review_mode_selected", screen: "review", previousMode: draftMode, mode: selected });
    setDraftMode(selected);
  }

  useEffect(() => {
    if (draftMode === "practice" && !isPractice) actions.prepareMode(draftMode);
  }, [draftMode, isPractice, reviewSessionId, isReviewLoading, activeWorkspace?.workspaceId, session?.userId, cloudSettings]);

  function closeMoreActions(): void {
    if (draftMode === null) return;
    if (draftMode !== mode) actions.commitMode(draftMode);
    track({ name: "review_menu_closed", screen: "review", mode: draftMode });
    setDraftMode(null);
  }

  const canDefer = timing.reviewLaterEnabled && !isAnswerVisible && selectedCard !== null && !isSubmitting && !isReviewMoreActionsMenuOpen;
  const input = { presentation, actions, isSubmitting: isSubmitting || isReviewMoreActionsMenuOpen, canDefer, selectedCard };
  const activeInput = useRef<typeof input | null>(null);
  useLayoutEffect(() => {
    // The same presentation can reconnect with different timing preferences or eligibility.
    activeInput.current = input;
    return () => { activeInput.current = null; };
  });

  async function submitAction(card: Card, action: PracticeAction): Promise<void> {
    const active = activeInput.current;
    if (presentationId === null || indexedDbOpenRecoveryState.hasFailed() || active?.presentation !== presentation
      || presentation.consumed || active.isSubmitting || active.selectedCard?.cardId !== card.cardId
      || (action === "later" ? !active.canDefer || presentation.revealed : !presentation.revealed || !isAnswerVisible)) return;
    presentation.consumed = true;
    const turn = ++lastActionRef.current;
    const span = startReviewNextCardVisibleSpan(presentationId);
    setReviewNextCardVisibleReactionPlayed(span, action !== "later" && emitReviewReaction(action));
    setSubmittingId(presentationId);
    if (action !== "later") {
      setReviewSubmitState("submitting");
      setLastSubmittedReview({ cardId: card.cardId, rating: action });
    } else {
      setReviewSubmitState("idle");
      setLastSubmittedReview(null);
    }
    let outcome: ReviewSubmissionOutcome = "failed";
    try {
      outcome = await active.actions.submit(active.selectedCard, action);
      const current = previousPresentation.current;
      if (indexedDbOpenRecoveryState.hasFailed() || outcome !== "saved" || isPractice || action === "later"
        || current.mode !== "review" || current.reviewSessionId !== reviewSessionId
        || current.workspaceId !== workspaceId || current.userId !== session?.userId) return;
      const ratings = appendRecentReviewRatings(recentReviewRatingsRef.current, action);
      recentReviewRatingsRef.current = ratings;
      if (turn !== lastActionRef.current) return;
      beginSavedReviewPromptOpportunity();
      void maybeOpenPostReviewPrompt(ratings);
    } finally {
      if (turn === lastActionRef.current && !indexedDbOpenRecoveryState.hasFailed()) {
        setSubmittingId(null);
        if (outcome !== "saved") {
          // A fast failure can batch promotion and rollback into one render of the same question.
          if (previousPresentation.current.presentation === presentation) setRetryGeneration((generation) => generation + 1);
          dismissReviewReactions();
        }
        if (outcome === "stale" || action === "later") {
          setLastSubmittedReview(null);
          setReviewSubmitState("idle");
        } else {
          setReviewSubmitState(outcome === "saved" ? "settled" : "failed");
        }
      }
    }
  }

  async function handleUndo(): Promise<void> {
    const active = activeInput.current;
    if (active?.presentation !== presentation || active.actions !== actions || active.isSubmitting
      || presentation.consumed || presentation.revealed || history.pending || !history.entry) return;
    track({ name: "review_undo_requested", screen: "review" });
    dismissReviewReactions();
    stopSpeech();
    setErrorMessage("");
    if (!await actions.undo()) return;
    lastActionRef.current += 1;
    setSubmittingId(null);
    setReviewSubmitState("idle");
    setLastSubmittedReview(null);
    setAnswerId(null);
    setRetryGeneration((value) => value + 1);
    if (history.entry.payload.kind === "review_rating") recentReviewRatingsRef.current = [];
  }

  async function handleLater(): Promise<void> {
    if (selectedCard !== null) await submitAction(selectedCard, "later");
  }

  async function handleEditorAiHandoff(): Promise<void> {
    if (
      indexedDbOpenRecoveryState.hasFailed()
      || editingCard === null
      || isEditorSubmissionAllowed() === false
    ) {
      return;
    }

    const presentationToken = captureEditorPresentationToken();
    if (presentationToken === null) {
      return;
    }
    track({ name: "review_card_ai_requested", screen: "card_editor" });
    const cardForHandoff = isCardFormStateDirty(editingCard, editorFormState)
      ? await handleEditorSaveForAiHandoff()
      : editingCard;
    if (cardForHandoff === null || indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    const didHandoff = await handleReviewPaneAiHandoff(cardForHandoff);
    if (didHandoff && !indexedDbOpenRecoveryState.hasFailed() && captureEditorPresentationToken() === presentationToken) {
      handleCloseEditorAfterAiHandoff();
      if (editorOpener?.surface === "studyOptionsQueue" && draftMode !== null) {
        actions.commitMode(mode);
        track({ name: "review_queue_closed", screen: "review", mode: draftMode });
        track({ name: "review_menu_closed", screen: "review", mode: draftMode });
        setDraftMode(null);
      } else if (editorOpener?.surface === "standaloneQueue" && isReviewQueuePanelOpen) {
        handleReviewQueuePanelClose();
      }
    }
  }

  async function handleReviewPaneAiHandoff(card: Card): Promise<boolean> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return false;
    }

    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      const didHandoff = await handoffCardToAi(card);
      indexedDbOpenRecoveryState.throwIfFailed();
      return didHandoff;
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailure(error)) {
        return false;
      }
      throw error;
    }
  }

  function handleRevealAnswer(): void {
    if (activeInput.current?.presentation !== presentation || presentation.consumed || presentation.revealed
      || presentationId === null || indexedDbOpenRecoveryState.hasFailed() || activeInput.current.isSubmitting) return;
    presentation.revealed = true;
    setAnswerId(presentationId);
    if (isPractice) {
      const current = actions.practice?.current;
      if (current != null) track({ name: "practice_card_revealed", screen: "review", shownEarly: current.shownEarly });
    } else {
      track({ name: "review_card_revealed", screen: "review" });
    }
  }

  function handleHideAnswer(): void {
    if (activeInput.current?.presentation !== presentation || presentation.consumed || !presentation.revealed
      || activeInput.current.isSubmitting) return;
    presentation.revealed = false;
    setAnswerId(null);
    stopSpeech();
  }

  async function handleRetryReviewLoad(): Promise<void> {
    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      await actions.retry();
      indexedDbOpenRecoveryState.throwIfFailed();
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailure(error)) {
        return;
      }
      handleRefreshLocalDataError({
        error,
        context: {
          feature: "sync",
          operation: "refresh_local_metadata",
          userId: session?.userId ?? null,
          workspaceId: activeWorkspace?.workspaceId ?? null,
          installationId: cloudSettings?.installationId ?? null,
          entityId: activeWorkspace?.workspaceId ?? null,
        },
        setErrorMessage,
        showCapturedTechnicalError,
        technicalErrorMessage: t("appError.technicalError.message"),
      });
    }
  }

  function handleSelectReviewFilter(filter: ReviewFilter): void {
    if (filter.kind !== "catalogImport") {
      track({
        name: "review_filter_selected",
        screen: "review",
        kind: filter.kind === "allCards" ? "all_cards" : filter.kind,
      });
    }
    selectReviewFilter(filter);
  }

  function handleRequestTagFilter(tag: string): void {
    // A multi-tag filter's header title is only a count ("2 tags"), so the dialog names its tags instead.
    // Disjunction ("a, b, or c") matches the any-tag meaning and keeps explicit separators in every locale.
    const currentFilterTitle = resolvedReviewFilter.kind === "tags" && resolvedReviewFilter.tags.length > 0
      ? new Intl.ListFormat(locale, { type: "disjunction" }).format(resolvedReviewFilter.tags)
      : visibleSelectedReviewFilterTitle;
    setTagFilterRequest({
      currentFilterTitle,
      // Resolved, not selected: a multi-tag selection narrowed to [tag] by deleted tags is already this filter.
      isRequestedTagFilterSelected: isReviewFilterEqual(resolvedReviewFilter, { kind: "tags", tags: [tag] }),
      tag,
    });
  }

  function handleConfirmTagFilter(tag: string): void {
    setTagFilterRequest(null);
    handleSelectReviewFilter({ kind: "tags", tags: [tag] });
  }

  function handleDismissTagFilter(): void {
    setTagFilterRequest(null);
  }

  function handleRequestTextSelection(side: ReviewSpeechSide): void {
    const visibleCard = isInitialReviewLoad ? loadingReviewCurrentCard : selectedCard;
    if (visibleCard === null) {
      return;
    }

    let sourceText: string;
    if (side === "back") {
      if (isInitialReviewLoad || !isAnswerVisible || selectedCard === null) {
        return;
      }
      sourceText = selectedCard.backText;
    } else {
      sourceText = visibleCard.frontText;
    }
    setTextSelectionRequest({
      cardId: visibleCard.cardId,
      side,
      text: reviewSideMarkdownForClipboard(sourceText),
      workspaceId: activeWorkspace?.workspaceId ?? null,
    });
  }

  function handleDismissTextSelection(): void {
    setTextSelectionRequest(null);
  }

  useEffect(() => {
    setTextSelectionRequest(null);
  }, [activeWorkspace?.workspaceId, isInitialReviewLoad, visibleReviewCardId]);

  const workspaceId = activeWorkspace?.workspaceId;
  const queueScope = JSON.stringify([
    workspaceId, session?.userId, cloudSettings?.linkedUserId, cloudSettings?.installationId,
    cloudSettings?.cloudState === "guest", reviewSessionId, isReviewLoading,
  ]);
  const previousPresentation = useRef({ workspaceId, userId: session?.userId, reviewSessionId, mode, presentation });
  useLayoutEffect(() => {
    const previous = previousPresentation.current;
    if (previous.presentation !== presentation) {
      const changedOwner = previous.workspaceId !== workspaceId || previous.userId !== session?.userId;
      if (changedOwner) {
        recentReviewRatingsRef.current = [];
        setTagFilterRequest(null);
        setDraftMode(null);
        setIsReviewQueuePanelOpen(false);
      }
      if (previous.mode !== mode) {
        track(mode === "practice"
          ? { name: "review_mode_changed", screen: "review", previousMode: "review", mode }
          : { name: "review_mode_changed", screen: "review", previousMode: "practice", mode });
      }
      if (changedOwner || previous.reviewSessionId !== reviewSessionId || previous.mode !== mode) {
        lastActionRef.current += 1;
        setSubmittingId(null);
        setLastSubmittedReview(null);
        setReviewSubmitState("idle");
        dismissReviewReactions();
        discardReviewNextCardVisibleSpan();
      }
      previousPresentation.current = { workspaceId, userId: session?.userId, reviewSessionId, mode, presentation };
      setAnswerId(null);
      setTextSelectionRequest(null);
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.closest(".review-actions-dock") !== null) focused.blur();
      stopSpeech();
      if (selectedCard !== null && presentationId !== null) {
        finishReviewNextCardVisibleSpan(presentationId, selectedCard.frontText);
      }
    }
  }, [presentation, workspaceId, session?.userId, reviewSessionId, mode, dismissReviewReactions, stopSpeech]);

  useEffect(() => {
    if (indexedDbOpenRecoveryState.isFailed === false) {
      return;
    }

    stopSpeech();
    dismissReviewReactions();
  }, [dismissReviewReactions, indexedDbOpenRecoveryState.isFailed, stopSpeech]);

  useEffect(() => {
    return () => {
      stopSpeech();
    };
  }, [stopSpeech]);

  useLayoutEffect(() => {
    if (chatReview === null) return;
    const { request } = chatReview;
    if (request !== null) {
      actions.startScheduledReview();
      if (draftMode !== null) {
        track({ name: "review_menu_closed", screen: "review", mode: "review" });
        setDraftMode(null);
      }
      if (request.cards.length > 0 && isReviewLoading) return;
      if (request.cards.length === 0 || review.activeReviewQueue.length === 0) {
        appData.openReview(ALL_CARDS_REVIEW_FILTER);
      } else if (request.revealed && !isPractice && request.cards[0].cardId === selectedCard?.cardId
        && !isMissingDeckReviewFilterFallback(selectedReviewFilter, request.resolvedFilter, resolvedReviewFilter)) {
        presentation.revealed = true;
        setAnswerId(presentationId);
      }
      chatReview.finish();
    }
    chatReview.scheduled.current = review.activeReviewQueue.length === 0 ? null : {
      resolvedFilter: resolvedReviewFilter,
      cards: review.activeReviewQueue.slice(0, 2),
      revealed: !isPractice && isAnswerVisible,
    };
  });

  const { handleShortcutButtonPointerEnter } = useReviewKeyboardShortcuts({
    activeSideCopyButtonRef,
    handleReview: submitAction,
    isAnswerVisible,
    isEditorPresented,
    isFeedbackDialogOpen,
    isHardReminderVisible,
    isGuestSignInPromptVisible,
    isMobileAppPromotionDialogOpen,
    isReviewFilterMenuOpen,
    isReviewMoreActionsMenuOpen,
    isSubmitting: isSubmitting || reviewPaywall?.isPresented === true,
    isTagFilterDialogOpen,
    isTextSelectionDialogOpen,
    onShortcutInputStart: dismissReviewReactions,
    openReviewFilterMenu,
    selectedBackSpeakableText,
    selectedCard,
    selectedFrontSpeakableText,
    setIsAnswerVisible: (value) => {
      if (value) handleRevealAnswer();
    },
    toggleSpeech,
  });

  const prepareScheduledButtons = useMemo(() => {
    type Prepared = Readonly<{ options: ReadonlyArray<ReviewButtonOption>; error: Error | null }>;
    const cache = new WeakMap<Card, Prepared & Readonly<{ utcDay: number }>>();
    return (card: Card): Prepared => {
      if (workspaceSettings === null) return { options: [], error: null };
      const now = new Date();
      const utcDay = Math.floor(now.getTime() / 86_400_000);
      const cached = cache.get(card);
      if (cached?.utcDay === utcDay) return cached;
      try {
        const options = buildReviewButtonOptions(card, workspaceSettings, now, t, formatCount, messages.common.countLabels);
        const prepared = { utcDay, options, error: null };
        cache.set(card, prepared);
        return prepared;
      } catch (error) {
        return { options: [], error: normalizeCaughtError(error) };
      }
    };
  }, [workspaceSettings, t, formatCount, messages.common.countLabels]);
  const practiceButtons = useMemo((): ReadonlyArray<ReviewButtonOption> => {
    const names = ["again", "hard", "good", "easy"] as const;
    return ([0, 2, 1, 3] as const).map((rating) => {
      const seconds = practiceDelaySeconds(timing, rating);
      return {
        rating, testId: names[rating], title: t(`reviewScreen.ratings.${names[rating]}`),
        intervalDescription: seconds < 60 ? t("reviewScreen.interval.lessThanMinute") : t("reviewScreen.interval.inCount", {
          count: formatCount(seconds / 60, messages.common.countLabels.minute),
        }),
      };
    });
  }, [t, formatCount, messages.common.countLabels, timing.practiceAgainSeconds, timing.practiceHardSeconds,
    timing.practiceGoodSeconds, timing.practiceEasySeconds]);
  const scheduledCard = review.activeReviewQueue[0];
  const scheduledNext = review.activeReviewQueue[1];
  const practiceCard = actions.practice?.current?.card;
  const practiceNext = actions.practice?.prepared?.card;
  useEffect(() => {
    for (const card of [scheduledCard, scheduledNext]) {
      if (card !== undefined) {
        prepareFaces(card);
        prepareScheduledButtons(card);
      }
    }
    for (const card of [practiceCard, practiceNext]) {
      if (card !== undefined) prepareFaces(card);
    }
  }, [scheduledCard, scheduledNext, practiceCard, practiceNext, prepareFaces, prepareScheduledButtons]);

  const scheduledButtons = isPractice || !isAnswerVisible || selectedCard === null ? null : prepareScheduledButtons(selectedCard);
  const reviewButtonOptions = isPractice ? practiceButtons : scheduledButtons?.options ?? [];
  const reviewButtonScheduleError = scheduledButtons?.error ?? null;
  const reviewButtonErrorMessage = reviewButtonScheduleError !== null ? t("appError.technicalError.message")
    : scheduledButtons !== null && workspaceSettings === null ? t("reviewScreen.errors.schedulerUnavailable") : "";

  const reviewButtonErrorCaptureKey = reviewButtonScheduleError === null || selectedCard === null || workspaceSettings === null
    ? ""
    : [
      selectedCard.cardId,
      selectedCard.updatedAt,
      workspaceSettings.algorithm,
      reviewButtonScheduleError.name,
      reviewButtonScheduleError.message,
    ].join(":");

  useEffect(() => {
    if (
      reviewButtonScheduleError === null
      || selectedCard === null
      || reviewButtonErrorCaptureKey === ""
      || lastCapturedReviewButtonErrorKeyRef.current === reviewButtonErrorCaptureKey
      || indexedDbOpenRecoveryState.hasFailed()
    ) {
      return;
    }

    lastCapturedReviewButtonErrorKeyRef.current = reviewButtonErrorCaptureKey;
    showTechnicalError(reviewButtonScheduleError, {
      feature: "review",
      operation: "review_schedule_preview",
      userId: session?.userId ?? null,
      workspaceId: activeWorkspace?.workspaceId ?? null,
      installationId: cloudSettings?.installationId ?? null,
      entityId: selectedCard.cardId,
    });
  }, [
    activeWorkspace?.workspaceId,
    cloudSettings?.installationId,
    indexedDbOpenRecoveryState,
    reviewButtonErrorCaptureKey,
    reviewButtonScheduleError,
    selectedCard,
    showTechnicalError,
    session?.userId,
  ]);

  const extraReviewPinCount = Number(review.reviewPin !== undefined && scheduledCard !== undefined
    && !isCardInReviewScope(scheduledCard, resolvedReviewFilter, deckSummaries));
  const extraPinCount = isPractice
    ? new Set([actions.practice?.current, actions.practice?.prepared].flatMap((item) =>
      item?.pinnedActionId !== undefined && !isCardInReviewScope(item.card, resolvedReviewFilter, deckSummaries)
        ? [item.card.cardId] : [],
    )).size
    : extraReviewPinCount;
  const queueTotalCount = isInitialReviewLoad && reviewLoadingSnapshot !== null
    ? reviewLoadingSnapshot.reviewCounts.totalCount
    : reviewCounts.totalCount + extraPinCount;

  return {
    modeActions: {
      mode, timing, presentationId, canDefer, isPromotionPending, onLater: handleLater,
      prepareMode: actions.prepareMode, commitMode: actions.commitMode, previewPractice: actions.previewPractice,
      practice: actions.practice, reviewQueueCards: actions.reviewQueueCards,
    },
    dismissReviewReactions,
    editorModalProps: {
      editingCard,
      editorErrorMessage,
      editorOpener,
      formState: editorFormState,
      isEditorPresented,
      isEditorSaving,
      isSubmissionBlocked: isEditorSubmissionBlocked,
      shouldRestoreOpenerFocus,
      localReadVersion,
      managedMediaState,
      workspaceId: activeWorkspace?.workspaceId ?? null,
      onEditWithAi: handleEditorAiHandoff,
      onChange: setEditorFormState,
      onClose: handleCloseEditor,
      onDelete: handleEditorDelete,
      onPrepareImageMedia: handlePrepareImageMedia,
      onRetryMediaUploadTransfer: handleRetryMediaUploadTransfer,
      onSave: handleEditorSave,
      tagSuggestions,
    },
    feedbackDialogProps,
    guestSignInPromptProps,
    hardReminderDialogProps,
    mobileAppPromotionDialogProps,
    headerProps: {
      filterMenuProps: {
        activeReviewFilterOptionId,
        activeReviewFilterOptionKey,
        getReviewFilterOptionId,
        handleCloseMenu,
        handleReviewFilterComboboxKeyDown,
        handleReviewFilterListboxKeyDown,
        handleReviewFilterMenuToggle,
        handleReviewFilterSelect,
        hasVisibleReviewFilterChoices,
        isReviewFilterMenuOpen,
        reviewDeckSearchInputRef,
        reviewDeckSearchText,
        reviewFilterListboxId,
        reviewFilterListboxRef,
        reviewFilterMenuRef,
        reviewFilterMenuItems,
        reviewFilterTriggerRef,
        selectedReviewFilterDueCount: reviewCounts.dueCount,
        selectedReviewFilterTitle: visibleSelectedReviewFilterTitle,
        setReviewDeckSearchText,
        shouldShowReviewDeckSearch,
        visibleReviewDeckFilterMenuItems,
        visibleReviewTagFilterMenuItems,
      },
      hasLoadedReviewData,
      isReviewMoreActionsMenuOpen,
      isReviewQueuePanelOpen,
      mode,
      onRetry: handleRetryReviewLoad,
      onOpenMoreActions: openMoreActions,
      onReviewQueueShortcutClick: handleReviewQueueShortcutClick,
      reviewQueueTotalCount: review.isRestoredTimelinePending ? null : queueTotalCount,
      reviewLoadErrorMessage,
      reviewLeaderboardBadge,
      reviewProgressBadge,
      reviewSpeechMessage: reviewFeedbackMessage !== "" ? reviewFeedbackMessage : reviewSpeechMessage,
    },
    moreActionsProps: draftMode === null ? null : {
      modeUnavailableMessage: isReviewLoading ? reviewLoadErrorMessage || t("reviewScreen.loading.reviewQueue")
        : session === null || cloudSettings?.linkedUserId !== session.userId ? t("app.sessionRestoringActionLocked")
        : null,
      onClose: closeMoreActions,
      onSelectMode: selectMode,
      reviewLeaderboardBadge,
      selectedReviewFilterTitle: visibleSelectedReviewFilterTitle,
    },
    paneProps: {
      showFirstReviewOnboarding: firstReviewOnboardingCompleted === false && canShowOnboarding,
      activeSideCopyButtonRef,
      activeSpeechSide,
      emptyPaneProps: {
        allCardsDueCount: !isPractice && hasCards && isFiltered && !isSubmitting && reviewCounts.dueCount === 0 ? workspaceDueCount : 0,
        filterTitle: isFiltered ? selectedReviewFilterTitle : null,
        hasCards,
        isPractice,
        nextDueAtMillis,
        onSwitchToAllCards: () => handleSelectReviewFilter(ALL_CARDS_REVIEW_FILTER),
        showFirstCardAdditionOnboarding: firstCardAdditionOnboardingCompleted === false && canShowOnboarding
          && isSessionVerified && session !== null && cloudSettings?.linkedUserId === session.userId
          && !isReviewLoading && !isSubmitting && reviewLoadErrorMessage === ""
          && errorMessage === "" && reviewRatingErrorMessage === "",
      },
      hasLoadedReviewData,
      isAnswerVisible,
      isInitialReviewLoad,
      isSubmitting,
      canDefer,
      showLater: timing.reviewLaterEnabled,
      onLater: handleLater,
      presentationId,
      lastSubmittedReview,
      localReadVersion,
      loadingReviewCurrentCard,
      onAiHandoff: (card) => {
        track({ name: "review_card_ai_requested", screen: "review" });
        return handleReviewPaneAiHandoff(card);
      },
      onEditCard: (card, trigger, fallback) => handleOpenEditor(card, { surface: "reviewPane", trigger, fallback }),
      onRequestTagFilter: handleRequestTagFilter,
      onRequestTextSelection: handleRequestTextSelection,
      onRevealAnswer: handleRevealAnswer,
      onHideAnswer: handleHideAnswer,
      undoAction: history.entry === null && !history.pending ? null : {
        targetId: history.entry?.actionId,
        disabled: history.pending || isSubmitting || isReviewLoading || isReviewMoreActionsMenuOpen,
        pending: history.undoing, onUndo: handleUndo,
      },
      onReview: submitAction,
      onShortcutButtonPointerEnter: handleShortcutButtonPointerEnter,
      onToggleSpeech: toggleSpeech,
      reviewButtonErrorMessage,
      reviewButtonOptions,
      reviewLoadingSnapshot,
      reviewRatingErrorMessage,
      reviewSubmitState,
      selectedBackSpeakableText,
      selectedCard,
      selectedFrontSpeakableText,
      workspaceId: activeWorkspace?.workspaceId ?? null,
    },
    queuePanelProps: (draftMode ?? mode) === "practice" ? {
      mode: "practice",
      practice: actions.practice,
      loadError: actions.practiceLoadError,
      owner: cloudSettings,
      workspaceId: activeWorkspace?.workspaceId ?? null,
      previewPractice: actions.previewPractice,
      scope: queueScope,
      isEditorOpen: isEditorPresented,
      onOpenCard: handleOpenQueueEditor,
      onClose: handleReviewQueuePanelClose,
    } : {
      mode: "review",
      cards: actions.reviewQueueCards,
      timeline: review.queueCards,
      activeQueue: review.activeReviewQueue,
      reviewPin: review.reviewPin,
      isLoading: review.isInitialReviewLoad || review.isRestoredTimelinePending || review.hasPendingDeferralChecks,
      loadError: review.isRestoredTimelinePending ? review.reviewLoadErrorMessage : "",
      // Later can bring the last off-page card into the pinned preview before the next snapshot.
      hasMoreTimelineCards: review.hasTimelineContinuation && actions.reviewQueueCards.length < review.timelineCardCount + extraReviewPinCount,
      workspaceId: activeWorkspace?.workspaceId ?? null,
      owner: cloudSettings,
      filter: resolvedReviewFilter,
      scope: queueScope,
      isEditorOpen: isEditorPresented,
      onOpenCard: handleOpenQueueEditor,
      onClose: handleReviewQueuePanelClose,
    },
    reviewReactionDismissedEvents,
    reviewReactionFallbackHandler: handleReviewReactionEventFallback,
    reviewReactionEvents,
    tagFilterDialogProps: {
      onConfirm: handleConfirmTagFilter,
      onDismiss: handleDismissTagFilter,
      request: tagFilterRequest,
    },
    textSelectionDialogProps: {
      onDismiss: handleDismissTextSelection,
      request: visibleTextSelectionRequest,
    },
  };
}
