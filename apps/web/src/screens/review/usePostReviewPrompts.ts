import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  reviewPromptConfig,
  type ReviewPromptSettings,
} from "../../../../backend/src/reviewPrompts/reviewPromptConfig";
import type { ReviewRating } from "../../../../backend/src/scheduling";
import {
  restoreCurrentAnalyticsSurface,
  track,
  trackReviewPromptScreenViewed,
  trackScreenViewedOnDismiss,
} from "../../analytics";
import {
  cancelFeedbackPromptClaim,
  recordFeedbackPromptEvent,
  submitFeedback,
  type FeedbackPromptAccount,
} from "../../api";
import {
  getCachedSessionAccountId,
  getCachedSessionAuthKind,
  readBrowserGuestVerificationGeneration,
} from "../../api/transport/transport";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
} from "../../appError/AppErrorContext";
import { readPendingGuestConversion } from "../../appData/session/guest/browserGuestStorage";
import { isAutomaticFeedbackPromptEligible } from "../../feedback/automaticFeedbackPrompt";
import type { FeedbackDialogProps } from "../../feedback/FeedbackDialog";
import {
  buildFeedbackPromptEventRequest,
  buildFeedbackSubmissionRequest,
  feedbackMaximumMessageLength,
  normalizeFeedbackMessage,
} from "../../feedback/feedbackSubmission";
import { type Locale, useI18n } from "../../i18n";
import {
  buildFeedbackPromptIdentityKey,
  loadFeedbackPromptState,
  storeAutomaticFeedbackPromptShownAt,
  storeFeedbackSubmittedAt,
  storeFetchedFeedbackState,
} from "../../localDb/feedback/feedback";
import { readEntitlementSnapshot } from "../../premium/entitlementStore";
import { useReviewPaywallPresenter } from "../../premium/PremiumProvider";
import {
  dueReviewPaywall,
  isKnownFreeEntitlement,
  type ReviewPaywallPromptId,
} from "../../premium/reviewPaywall/schedule";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import type { FeedbackPromptEventRequest, FeedbackSubmissionRequest } from "../../types";
import type { GuestSignInAfterReviewPromptProps } from "./guest/GuestSignInAfterReviewPrompt";
import {
  loadGuestSignInAfterReviewLastShownAt,
  saveGuestSignInAfterReviewLastShownAt,
} from "./guest/guestSignInAfterReviewStorage";
import type { ReviewHardReminderDialogProps } from "./hardReminder/ReviewHardReminderDialog";
import {
  loadReviewHardReminderLastShownAt,
  saveReviewHardReminderLastShownAt,
  shouldShowReviewHardReminder,
} from "./hardReminder/reviewHardReminder";
import type { MobileAppPromotionDialogProps } from "./mobileAppPromo/MobileAppPromotionDialog";
import { useMobileAppPromotion } from "./mobileAppPromo/useMobileAppPromotion";
import type { PostReviewPromptContext, ReviewPromptDecision } from "./prompts/postReviewPromptTypes";
import { loadReviewPromptCounters } from "./prompts/reviewPromptCounters";
import {
  getReviewPromptDayLimit,
  hasReviewPromptCounterConditions,
  isReviewPromptCooldownElapsed,
  listWebReviewPromptOrder,
  passesReviewPromptCounterConditions,
  type ReviewPromptCounters,
  type WebReviewPromptId,
} from "./prompts/reviewPromptRules";

type PostReviewPromptUiState = Readonly<{
  isEditorPresented: boolean;
  isFeedbackDialogOpen: boolean;
  isGuestSignInPromptVisible: boolean;
  isHardReminderVisible: boolean;
  isMobileAppPromotionDialogOpen: boolean;
  isReviewFilterMenuOpen: boolean;
  isReviewMoreActionsMenuOpen: boolean;
  isTagFilterDialogOpen: boolean;
  isTextSelectionDialogOpen: boolean;
}>;

type AutomaticFeedbackPresentation = Readonly<{
  account: FeedbackPromptAccount;
  claim: FeedbackPromptEventRequest;
  cancel: () => void;
  context: PostReviewPromptContext;
}>;

export type UsePostReviewPromptsParams = Readonly<{
  accountId: string | null;
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  installationId: string | null;
  isEditorPresented: boolean;
  isGuest: boolean;
  isReviewFilterMenuOpen: boolean;
  isReviewMoreActionsMenuOpen: boolean;
  isSessionVerified: boolean;
  isTagFilterDialogOpen: boolean;
  isTextSelectionDialogOpen: boolean;
  linkedUserId: string | null;
  locale: Locale;
  onFeedbackSubmitted: (message: string) => void;
  reviewWorkspaceIds: ReadonlyArray<string>;
  userId: string | null;
  workspaceId: string | null;
}>;

export type UsePostReviewPromptsResult = Readonly<{
  beginSavedReviewPromptOpportunity: () => void;
  feedbackDialogProps: FeedbackDialogProps;
  guestSignInPromptProps: GuestSignInAfterReviewPromptProps;
  hardReminderDialogProps: ReviewHardReminderDialogProps;
  isFeedbackDialogOpen: boolean;
  isGuestSignInPromptVisible: boolean;
  isHardReminderVisible: boolean;
  isMobileAppPromotionDialogOpen: boolean;
  maybeOpenPostReviewPrompt: (recentReviewRatings: ReadonlyArray<ReviewRating>) => Promise<void>;
  mobileAppPromotionDialogProps: MobileAppPromotionDialogProps;
}>;

export function usePostReviewPrompts(params: UsePostReviewPromptsParams): UsePostReviewPromptsResult {
  const {
    accountId,
    indexedDbOpenRecoveryState,
    installationId,
    isEditorPresented,
    isGuest,
    isReviewFilterMenuOpen,
    isReviewMoreActionsMenuOpen,
    isSessionVerified,
    isTagFilterDialogOpen,
    isTextSelectionDialogOpen,
    linkedUserId,
    locale,
    onFeedbackSubmitted,
    reviewWorkspaceIds,
    userId,
    workspaceId,
  } = params;
  const { t } = useI18n();
  const reviewPaywall = useReviewPaywallPresenter();
  const [feedbackPresentation, setFeedbackPresentation] = useState<AutomaticFeedbackPresentation | null>(null);
  const pendingFeedbackPresentationRef = useRef<AutomaticFeedbackPresentation | null>(null);
  const feedbackSessionRef = useRef({ accountId, userId, isGuest, isSessionVerified });
  const isFeedbackDialogOpen = feedbackPresentation !== null;
  const [feedbackMessage, setFeedbackMessage] = useState<string>("");
  const [feedbackErrorMessage, setFeedbackErrorMessage] = useState<string>("");
  const [isFeedbackSubmitting, setIsFeedbackSubmitting] = useState<boolean>(false);
  const [isHardReminderVisible, setIsHardReminderVisible] = useState<boolean>(false);
  const [isGuestSignInPromptOpen, setIsGuestSignInPromptOpen] = useState<boolean>(false);
  // The prompt asks a verified guest to sign in; it hides once the person is no longer one.
  const isGuestSignInPromptVisible = isGuestSignInPromptOpen && isGuest && isSessionVerified;
  // One `prompt_answered` per showing, recorded on the sign-in press as iOS and Android do.
  const isGuestSignInPromptAnsweredRef = useRef<boolean>(false);
  const promptUiStateRef = useRef<PostReviewPromptUiState>({
    isEditorPresented: false,
    isFeedbackDialogOpen: false,
    isGuestSignInPromptVisible: false,
    isHardReminderVisible: false,
    isMobileAppPromotionDialogOpen: false,
    isReviewFilterMenuOpen: false,
    isReviewMoreActionsMenuOpen: false,
    isTagFilterDialogOpen: false,
    isTextSelectionDialogOpen: false,
  });
  const promptContextRef = useRef<PostReviewPromptContext>({
    accountId,
    generation: 0,
    identityKey: "",
    isGuest,
    isMounted: false,
    isSessionVerified,
    workspaceId: null,
  });
  const postReviewCheckInFlightRef = useRef<boolean>(false);
  const wasUiBlockedRef = useRef<boolean>(false);
  const feedbackPromptIdentityKey = buildFeedbackPromptIdentityKey({
    sessionUserId: userId,
    linkedUserId,
  });

  useEffect(() => {
    if (indexedDbOpenRecoveryState.isFailed === false) {
      return;
    }

    const currentContext = promptContextRef.current;
    promptContextRef.current = {
      ...currentContext,
      generation: currentContext.generation + 1,
    };
  }, [indexedDbOpenRecoveryState.isFailed]);

  // Set the context's mounted state before the promotion's layout work.
  useLayoutEffect(() => {
    promptContextRef.current = { ...promptContextRef.current, isMounted: true };
    return () => {
      const currentContext = promptContextRef.current;
      promptContextRef.current = {
        ...currentContext,
        generation: currentContext.generation + 1,
        isMounted: false,
      };
      releasePendingFeedbackPresentation();
    };
  }, []);

  const {
    dialogProps: mobileAppPromotionDialogProps,
    maybeOpen: maybeOpenMobileAppPromotion,
  } = useMobileAppPromotion({
    identity: { accountId, identityKey: feedbackPromptIdentityKey, isGuest, isSessionVerified, workspaceId },
    indexedDbOpenRecoveryState,
    installationId,
    isOtherPromptUiBlocked: () => promptUiStateRef.current.isFeedbackDialogOpen || isOtherReviewPromptUiBlocked(),
    isPromptContextCurrent,
    isReviewPromptUiBlocked,
    userId,
  });
  const isMobileAppPromotionDialogOpen = mobileAppPromotionDialogProps.isOpen;

  feedbackSessionRef.current = { accountId, userId, isGuest, isSessionVerified };
  promptUiStateRef.current = {
    isEditorPresented,
    isFeedbackDialogOpen,
    isGuestSignInPromptVisible,
    isHardReminderVisible,
    isMobileAppPromotionDialogOpen,
    isReviewFilterMenuOpen,
    isReviewMoreActionsMenuOpen,
    isTagFilterDialogOpen,
    isTextSelectionDialogOpen,
  };

  // Each presenting prompt retains its review opportunity while it confirms its own dialog.
  const isUiBlocked = isOtherReviewPromptUiBlocked();
  const currentPromptContext = promptContextRef.current;
  if (
    currentPromptContext.workspaceId !== workspaceId
    || currentPromptContext.identityKey !== feedbackPromptIdentityKey
    || currentPromptContext.isGuest !== isGuest
    || currentPromptContext.isSessionVerified !== isSessionVerified
    || currentPromptContext.accountId !== accountId
    || (isUiBlocked && !wasUiBlockedRef.current)
  ) {
    promptContextRef.current = {
      ...currentPromptContext,
      accountId,
      generation: currentPromptContext.generation + 1,
      identityKey: feedbackPromptIdentityKey,
      isGuest,
      isSessionVerified,
      workspaceId,
    };
  }

  wasUiBlockedRef.current = isUiBlocked;

  function markIndexedDbOpenRecoveryFailure(error: unknown): boolean {
    return markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error);
  }

  function captureFeedbackOperationError(
    error: unknown,
    operation: "feedback_state_load" | "feedback_prompt_event" | "feedback_submit",
    entityId: string | null,
  ): void {
    captureAppOperationError(error, {
      feature: "feedback",
      operation,
      userId,
      workspaceId,
      installationId,
      entityId,
    });
  }

  function captureReviewPromptOperationError(
    error: unknown,
    operation: "paywall_state_sync" | "review_prompt_activity_load" | "review_prompt_state_load" | "review_prompt_state_save",
    entityId: string | null,
  ): void {
    captureAppOperationError(error, {
      feature: "review",
      operation,
      userId,
      workspaceId,
      installationId,
      entityId,
    });
  }

  function isReviewPromptUiBlocked(): boolean {
    return promptUiStateRef.current.isFeedbackDialogOpen
      || promptUiStateRef.current.isMobileAppPromotionDialogOpen
      || isOtherReviewPromptUiBlocked();
  }

  function isOtherReviewPromptUiBlocked(): boolean {
    const uiState = promptUiStateRef.current;
    return uiState.isEditorPresented
      || uiState.isGuestSignInPromptVisible
      || uiState.isHardReminderVisible
      || uiState.isReviewFilterMenuOpen
      || uiState.isReviewMoreActionsMenuOpen
      || uiState.isTagFilterDialogOpen
      || uiState.isTextSelectionDialogOpen
      || reviewPaywall?.isBusy() === true;
  }

  function isPromptContextCurrent(context: PostReviewPromptContext): boolean {
    const currentContext = promptContextRef.current;
    return currentContext.isMounted
      && currentContext.generation === context.generation
      && currentContext.workspaceId === context.workspaceId
      && currentContext.identityKey === context.identityKey;
  }

  async function postAutomaticFeedbackPromptEvent(
    request: FeedbackPromptEventRequest,
    presentation: AutomaticFeedbackPresentation,
  ): Promise<void> {
    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      const feedbackState = await recordFeedbackPromptEvent(request, presentation.account, indexedDbOpenRecoveryState.signal);
      indexedDbOpenRecoveryState.throwIfFailed();
      await storeFetchedFeedbackState({
        identityKey: presentation.context.identityKey,
        feedbackState,
        fetchedAt: request.createdAtClient,
      }, indexedDbOpenRecoveryState.throwIfFailed);
      indexedDbOpenRecoveryState.throwIfFailed();
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailure(error)) {
        return;
      }
      captureFeedbackOperationError(error, "feedback_prompt_event", request.eventType);
    }
  }

  function canPresentAutomaticFeedback(context: PostReviewPromptContext, account: FeedbackPromptAccount): boolean {
    const currentSession = feedbackSessionRef.current;
    return document.visibilityState === "visible"
      && document.querySelector(".app-error-dialog[aria-modal='true']") === null
      && currentSession.isSessionVerified
      && currentSession.userId === account.userId
      && currentSession.accountId === account.accountId
      && currentSession.isGuest === (account.auth.kind === "guest")
      && getCachedSessionAccountId() === account.accountId
      && getCachedSessionAuthKind() === account.auth.kind
      && (account.auth.kind === "registered"
        || readBrowserGuestVerificationGeneration(account.userId) === account.auth.generation)
      && !indexedDbOpenRecoveryState.hasFailed()
      && isPromptContextCurrent(context)
      && !promptUiStateRef.current.isMobileAppPromotionDialogOpen
      && !isOtherReviewPromptUiBlocked();
  }

  function cancelAutomaticFeedbackClaim(claim: FeedbackPromptEventRequest, account: FeedbackPromptAccount): void {
    void cancelFeedbackPromptClaim(claim, account).catch(
      (error: unknown) => captureFeedbackOperationError(error, "feedback_prompt_event", "automatic_prompt_claim_cancelled"),
    );
  }

  function releasePendingFeedbackPresentation(): void {
    const presentation = pendingFeedbackPresentationRef.current;
    if (presentation !== null) {
      pendingFeedbackPresentationRef.current = null;
      presentation.cancel();
    }
  }

  function confirmAutomaticFeedbackPresentation(presentation: AutomaticFeedbackPresentation): void {
    if (pendingFeedbackPresentationRef.current !== presentation) {
      return;
    }
    if (!canPresentAutomaticFeedback(presentation.context, presentation.account)) {
      closeFeedbackDialog();
      return;
    }

    pendingFeedbackPresentationRef.current = null;
    const shownAt = new Date().toISOString();
    void postAutomaticFeedbackPromptEvent({
      ...presentation.claim,
      eventType: "automatic_prompt_shown",
      createdAtClient: shownAt,
    }, presentation);
    void storeAutomaticFeedbackPromptShownAt({
      identityKey: presentation.context.identityKey,
      shownAt,
    }, indexedDbOpenRecoveryState.throwIfFailed).catch((error: unknown) => {
      if (!markIndexedDbOpenRecoveryFailure(error)) {
        captureFeedbackOperationError(error, "feedback_prompt_event", "automatic_prompt_shown");
      }
    });
  }

  async function maybeOpenAutomaticFeedbackPrompt(
    settings: ReviewPromptSettings,
    promptContext: PostReviewPromptContext,
  ): Promise<ReviewPromptDecision> {
    if (workspaceId === null || userId === null || accountId === null) {
      return { kind: "skipped" };
    }
    const guestGeneration = isGuest ? readBrowserGuestVerificationGeneration(userId) : null;
    if (isGuest && guestGeneration === null) {
      return { kind: "cancelled" };
    }
    const account: FeedbackPromptAccount = {
      accountId,
      userId,
      auth: guestGeneration === null ? { kind: "registered" } : { kind: "guest", generation: guestGeneration },
    };

    let pendingClaim: FeedbackPromptEventRequest | null = null;
    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      const promptState = await loadFeedbackPromptState(feedbackPromptIdentityKey);
      indexedDbOpenRecoveryState.throwIfFailed();
      if (isAutomaticFeedbackPromptEligible({
        settings,
        promptState,
        nowMillis: Date.now(),
      }) === false) {
        return { kind: "skipped" };
      }

      if (isReviewPromptUiBlocked() || !canPresentAutomaticFeedback(promptContext, account)) {
        return { kind: "cancelled" };
      }

      const claim = buildFeedbackPromptEventRequest({
        workspaceId,
        locale,
        eventType: "automatic_prompt_claimed",
        now: new Date(),
      });
      pendingClaim = claim;
      const state = await recordFeedbackPromptEvent(claim, account, indexedDbOpenRecoveryState.signal);
      if (state.automaticPromptClaimGranted === undefined) {
        throw new Error("Feedback prompt claim response is missing its decision.");
      }
      if (!state.automaticPromptClaimGranted) {
        pendingClaim = null;
        if (!canPresentAutomaticFeedback(promptContext, account)) {
          return { kind: "cancelled" };
        }
        await storeFetchedFeedbackState({
          identityKey: feedbackPromptIdentityKey,
          feedbackState: state,
          fetchedAt: new Date().toISOString(),
        }, indexedDbOpenRecoveryState.throwIfFailed);
        return { kind: "skipped" };
      }
      if (isReviewPromptUiBlocked() || !canPresentAutomaticFeedback(promptContext, account)) {
        return { kind: "cancelled" };
      }

      const presentation: AutomaticFeedbackPresentation = {
        account,
        claim,
        cancel: () => cancelAutomaticFeedbackClaim(claim, account),
        context: promptContext,
      };
      pendingFeedbackPresentationRef.current = presentation;
      pendingClaim = null;
      setFeedbackMessage("");
      setFeedbackErrorMessage("");
      setIsFeedbackSubmitting(false);
      setFeedbackPresentation(presentation);
      return { kind: "opened" };
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailure(error)) {
        return { kind: "cancelled" };
      }
      captureFeedbackOperationError(
        error,
        pendingClaim === null ? "feedback_state_load" : "feedback_prompt_event",
        pendingClaim?.eventType ?? null,
      );
      return { kind: "cancelled" };
    } finally {
      if (pendingClaim !== null) {
        cancelAutomaticFeedbackClaim(pendingClaim, account);
      }
    }
  }

  function maybeOpenReviewPaywall(
    promptId: ReviewPaywallPromptId,
    settings: ReviewPromptSettings,
  ): ReviewPromptDecision {
    if (isGuest || reviewPaywall === null || !isKnownFreeEntitlement(readEntitlementSnapshot(userId))) {
      return { kind: "skipped" };
    }

    try {
      const state = reviewPaywall.readState();
      if (state === null) {
        return { kind: "skipped" };
      }
      const trigger = dueReviewPaywall(promptId, settings, state, Date.now());
      if (trigger === null) {
        return { kind: "skipped" };
      }
      // A due offer owns this saved review even if its presenter just became unavailable.
      reviewPaywall.present(trigger);
      return { kind: "opened" };
    } catch (error) {
      captureReviewPromptOperationError(error, "paywall_state_sync", promptId);
      return { kind: "cancelled" };
    }
  }

  function maybeOpenHardReminder(
    settings: ReviewPromptSettings,
    recentReviewRatings: ReadonlyArray<ReviewRating>,
  ): ReviewPromptDecision {
    const nowMillis = Date.now();
    if (
      shouldShowReviewHardReminder(recentReviewRatings) === false
      || isReviewPromptCooldownElapsed(settings, loadReviewHardReminderLastShownAt(), nowMillis) === false
    ) {
      return { kind: "skipped" };
    }

    saveReviewHardReminderLastShownAt(nowMillis);
    trackReviewPromptScreenViewed("review_hard_reminder", reviewPromptConfig.version);
    setIsHardReminderVisible(true);
    return { kind: "opened" };
  }

  function maybeOpenGuestSignInPrompt(settings: ReviewPromptSettings): ReviewPromptDecision {
    if (
      userId === null
      || isGuest === false
      || isSessionVerified === false
      || readPendingGuestConversion() !== null
      || document.querySelector('dialog[open], [aria-modal="true"]') !== null
    ) {
      return { kind: "skipped" };
    }

    let lastShownAtMillis: number | null;
    try {
      lastShownAtMillis = loadGuestSignInAfterReviewLastShownAt(userId);
    } catch (error) {
      captureReviewPromptOperationError(error, "review_prompt_state_load", "guest-sign-in");
      return { kind: "cancelled" };
    }

    const nowMillis = Date.now();
    if (isReviewPromptCooldownElapsed(settings, lastShownAtMillis, nowMillis) === false) {
      return { kind: "skipped" };
    }

    try {
      saveGuestSignInAfterReviewLastShownAt(userId, nowMillis);
    } catch (error) {
      captureReviewPromptOperationError(error, "review_prompt_state_save", "guest-sign-in");
      return { kind: "cancelled" };
    }

    isGuestSignInPromptAnsweredRef.current = false;
    trackReviewPromptScreenViewed("signin_after_review_prompt", reviewPromptConfig.version);
    setIsGuestSignInPromptOpen(true);
    return { kind: "opened" };
  }

  async function openReviewPrompt(
    promptId: WebReviewPromptId,
    settings: ReviewPromptSettings,
    promptContext: PostReviewPromptContext,
    recentReviewRatings: ReadonlyArray<ReviewRating>,
  ): Promise<ReviewPromptDecision> {
    switch (promptId) {
      case "hard-reminder":
        return maybeOpenHardReminder(settings, recentReviewRatings);
      case "paywall-initial":
      case "paywall-second":
      case "paywall-periodic":
        return maybeOpenReviewPaywall(promptId, settings);
      case "web-mobile-app-promo":
        return maybeOpenMobileAppPromotion(settings, promptContext);
      case "guest-sign-in":
        return maybeOpenGuestSignInPrompt(settings);
      case "automatic-feedback":
        return maybeOpenAutomaticFeedbackPrompt(settings, promptContext);
    }
  }

  async function loadPromptCounters(): Promise<ReviewPromptCounters | null> {
    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      const counters = await loadReviewPromptCounters(
        reviewWorkspaceIds,
        new Date(),
        getReviewPromptDayLimit(reviewPromptConfig),
      );
      indexedDbOpenRecoveryState.throwIfFailed();
      return counters;
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailure(error) === false) {
        captureReviewPromptOperationError(error, "review_prompt_activity_load", null);
      }
      return null;
    }
  }

  function beginSavedReviewPromptOpportunity(): void {
    const currentContext = promptContextRef.current;
    promptContextRef.current = { ...currentContext, generation: currentContext.generation + 1 };
  }

  /**
   * Shows at most one prompt after a saved review: the first in the config order that is enabled and
   * passes its config conditions and fixed rules. Counters are read only once a prompt needs them.
   */
  async function maybeOpenPostReviewPrompt(recentReviewRatings: ReadonlyArray<ReviewRating>): Promise<void> {
    if (postReviewCheckInFlightRef.current || isReviewPromptUiBlocked()) return;
    const promptContext = promptContextRef.current;
    postReviewCheckInFlightRef.current = true;
    try {
      let counters: ReviewPromptCounters | null = null;
      for (const promptId of listWebReviewPromptOrder(reviewPromptConfig)) {
        const settings = reviewPromptConfig.prompts[promptId];
        if (settings.enabled === false) continue;
        if (hasReviewPromptCounterConditions(settings)) {
          if (counters === null) {
            counters = await loadPromptCounters();
            if (counters === null || !isPromptContextCurrent(promptContext) || isReviewPromptUiBlocked()) return;
          }
          if (passesReviewPromptCounterConditions(settings, counters) === false) continue;
        }
        const decision = await openReviewPrompt(promptId, settings, promptContext, recentReviewRatings);
        if (
          decision.kind !== "skipped"
          || indexedDbOpenRecoveryState.hasFailed()
          || !isPromptContextCurrent(promptContext)
          || isReviewPromptUiBlocked()
        ) return;
      }
    } finally {
      postReviewCheckInFlightRef.current = false;
    }
  }

  function closeFeedbackDialog(): void {
    releasePendingFeedbackPresentation();
    setFeedbackPresentation(null);
    setFeedbackMessage("");
    setFeedbackErrorMessage("");
  }

  function dismissAutomaticFeedbackDialog(): void {
    const wasPresented = pendingFeedbackPresentationRef.current === null;
    closeFeedbackDialog();
    if (!wasPresented || feedbackPresentation === null) {
      return;
    }
    void postAutomaticFeedbackPromptEvent(buildFeedbackPromptEventRequest({
      workspaceId: feedbackPresentation.claim.workspaceId,
      locale,
      eventType: "automatic_prompt_dismissed",
      now: new Date(),
    }), feedbackPresentation);
  }

  function dismissHardReminder(): void {
    trackScreenViewedOnDismiss({ dismissed: "review_hard_reminder", restored: "review" });
    setIsHardReminderVisible(false);
  }

  function answerGuestSignInPrompt(outcome: "accepted" | "snoozed"): void {
    if (isGuestSignInPromptAnsweredRef.current) {
      return;
    }

    isGuestSignInPromptAnsweredRef.current = true;
    track({ name: "prompt_answered", prompt: "signin_after_review_prompt", outcome });
  }

  function postponeGuestSignIn(): void {
    answerGuestSignInPrompt("snoozed");
    trackScreenViewedOnDismiss({ dismissed: "signin_after_review_prompt", restored: "review" });
    setIsGuestSignInPromptOpen(false);
  }

  function acceptGuestSignIn(): void {
    // Before sign-in's first await: starting it unverifies the session, which hides the prompt.
    answerGuestSignInPrompt("accepted");
  }

  async function submitAutomaticFeedback(): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    const normalizedMessage = normalizeFeedbackMessage(feedbackMessage);
    if (normalizedMessage === "") {
      setFeedbackErrorMessage(t("feedback.emptyError"));
      return;
    }

    if (normalizedMessage.length > feedbackMaximumMessageLength) {
      setFeedbackErrorMessage(t("feedback.tooLongError"));
      return;
    }

    let submissionRequest: FeedbackSubmissionRequest;
    try {
      submissionRequest = buildFeedbackSubmissionRequest({
        workspaceId,
        locale,
        trigger: "automatic",
        message: normalizedMessage,
        now: new Date(),
      });
    } catch (error) {
      captureFeedbackOperationError(error, "feedback_submit", null);
      setFeedbackErrorMessage(t("feedback.submitError"));
      return;
    }

    setIsFeedbackSubmitting(true);
    setFeedbackErrorMessage("");
    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      const feedbackState = await submitFeedback(submissionRequest);
      indexedDbOpenRecoveryState.throwIfFailed();
      await storeFeedbackSubmittedAt({
        identityKey: feedbackPromptIdentityKey,
        feedbackState,
        submittedAt: submissionRequest.createdAtClient,
      }, indexedDbOpenRecoveryState.throwIfFailed);
      indexedDbOpenRecoveryState.throwIfFailed();
      closeFeedbackDialog();
      onFeedbackSubmitted(t("feedback.success"));
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailure(error)) {
        return;
      }
      captureFeedbackOperationError(error, "feedback_submit", submissionRequest.feedbackSubmissionId);
      setFeedbackErrorMessage(t("feedback.submitError"));
    } finally {
      if (indexedDbOpenRecoveryState.hasFailed() === false) {
        setIsFeedbackSubmitting(false);
      }
    }
  }

  useEffect(() => {
    closeFeedbackDialog();
    setIsFeedbackSubmitting(false);
    trackScreenViewedOnDismiss({ dismissed: "review_hard_reminder", restored: "review" });
    setIsHardReminderVisible(false);
    trackScreenViewedOnDismiss({ dismissed: "signin_after_review_prompt", restored: "review" });
    setIsGuestSignInPromptOpen(false);
  }, [workspaceId]);

  useEffect(() => {
    if (isGuestSignInPromptOpen === false || (isGuest && isSessionVerified)) {
      return;
    }

    // Sign-in hides the prompt on its way out of the app, so the surface goes back without a view.
    restoreCurrentAnalyticsSurface({ dismissed: "signin_after_review_prompt", restored: "review" });
    setIsGuestSignInPromptOpen(false);
  }, [isGuest, isGuestSignInPromptOpen, isSessionVerified]);

  useEffect(() => {
    const presentation = pendingFeedbackPresentationRef.current;
    if (presentation === null) {
      return;
    }
    const discardUnavailablePresentation = (): void => {
      if (pendingFeedbackPresentationRef.current === presentation && !canPresentAutomaticFeedback(presentation.context, presentation.account)) {
        closeFeedbackDialog();
      }
    };
    discardUnavailablePresentation();
    document.addEventListener("visibilitychange", discardUnavailablePresentation);
    return () => document.removeEventListener("visibilitychange", discardUnavailablePresentation);
  });

  return {
    beginSavedReviewPromptOpportunity,
    feedbackDialogProps: {
      isOpen: isFeedbackDialogOpen,
      message: feedbackMessage,
      errorMessage: feedbackErrorMessage,
      isSubmitting: isFeedbackSubmitting,
      onMessageChange: setFeedbackMessage,
      onSubmit: submitAutomaticFeedback,
      onDismiss: dismissAutomaticFeedbackDialog,
      onPresented: feedbackPresentation === null
        ? undefined
        : () => confirmAutomaticFeedbackPresentation(feedbackPresentation),
    },
    guestSignInPromptProps: {
      isOpen: isGuestSignInPromptVisible,
      onLater: postponeGuestSignIn,
      onSignInPressed: acceptGuestSignIn,
    },
    hardReminderDialogProps: {
      isOpen: isHardReminderVisible,
      onDismiss: dismissHardReminder,
    },
    isFeedbackDialogOpen,
    isGuestSignInPromptVisible,
    isHardReminderVisible,
    isMobileAppPromotionDialogOpen,
    maybeOpenPostReviewPrompt,
    mobileAppPromotionDialogProps,
  };
}
