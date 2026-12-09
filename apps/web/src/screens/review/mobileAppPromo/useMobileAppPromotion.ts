import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  reviewPromptConfig,
  type ReviewPromptSettings,
} from "../../../../../backend/src/reviewPrompts/reviewPromptConfig";
import { track, trackReviewPromptScreenViewed, trackScreenViewedOnDismiss } from "../../../analytics";
import { claimMobileAppPromo, loadReviewPlatformSummary, releaseMobileAppPromoClaim } from "../../../api";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
} from "../../../appError/AppErrorContext";
import { webReviewMobilePromptStoreLinks } from "../../../appPlatformLinks";
import {
  loadMobileAppPromotionState,
  storeKnownMobileReviewEvent,
  storeMobileAppPromotionPromptShown,
  type MobileAppPromotionState,
} from "../../../localDb/mobileAppPromotion/mobileAppPromotion";
import { captureAppOperationError } from "../../../observability/appOperationObservation";
import type { ReviewPlatformSummary } from "../../../types";
import type {
  PostReviewPromptContext,
  PostReviewPromptIdentity,
  ReviewPromptDecision,
} from "../prompts/postReviewPromptTypes";
import {
  isGuestMobileAppPromotionCoolingDown,
  recordGuestMobileAppPromotionShown,
} from "./guestMobileAppPromotionCooldown";
import type { MobileAppPromotionDialogProps } from "./MobileAppPromotionDialog";
import { evaluateMobileAppPromotionEligibility } from "./mobileAppPromotionEligibility";

type UseMobileAppPromotionParams = Readonly<{
  identity: PostReviewPromptIdentity;
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  installationId: string | null;
  isOtherPromptUiBlocked: () => boolean;
  isPromptContextCurrent: (context: PostReviewPromptContext) => boolean;
  isReviewPromptUiBlocked: () => boolean;
  userId: string | null;
}>;

type UseMobileAppPromotionResult = Readonly<{
  dialogProps: MobileAppPromotionDialogProps;
  maybeOpen: (settings: ReviewPromptSettings, context: PostReviewPromptContext) => Promise<ReviewPromptDecision>;
}>;

type MobileAppPromotionInFlightCheck = Readonly<{
  context: PostReviewPromptContext;
  promise: Promise<ReviewPromptDecision>;
}>;

type MobileAppPromotionPresentation = Readonly<{
  context: PostReviewPromptContext;
  finish: (shownAt: string | null) => void;
}>;

export function useMobileAppPromotion(params: UseMobileAppPromotionParams): UseMobileAppPromotionResult {
  const {
    identity: { accountId, identityKey, isGuest, isSessionVerified, workspaceId },
    indexedDbOpenRecoveryState,
    installationId,
    isOtherPromptUiBlocked,
    isPromptContextCurrent,
    isReviewPromptUiBlocked,
    userId,
  } = params;
  const [mobileAppPromotionPresentation, setMobileAppPromotionPresentation] = useState<MobileAppPromotionPresentation | null>(null);
  const pendingMobileAppPromotionRef = useRef<MobileAppPromotionPresentation | null>(null);
  const mobileAppPromotionDialogRef = useRef<HTMLElement | null>(null);
  const mobileAppPromotionCheckInFlightRef = useRef<MobileAppPromotionInFlightCheck | null>(null);
  // One `prompt_answered` per showing: the first store-link click accepts, and only a close
  // without one dismisses.
  const isMobileAppPromotionAnsweredRef = useRef<boolean>(false);

  function markIndexedDbOpenRecoveryFailure(error: unknown): boolean {
    return markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error);
  }

  function captureMobileAppPromotionOperationError(
    error: unknown,
    operation:
      | "mobile_app_promo_state_load"
      | "mobile_app_promo_status_load"
      | "mobile_app_promo_state_save"
      | "mobile_app_promo_claim"
      | "mobile_app_promo_claim_release",
    entityId: string | null,
  ): void {
    captureAppOperationError(error, {
      feature: "mobile_app_promo",
      operation,
      userId,
      workspaceId,
      installationId,
      entityId,
    });
  }

  function isSamePromptContext(
    leftContext: PostReviewPromptContext,
    rightContext: PostReviewPromptContext,
  ): boolean {
    return leftContext.generation === rightContext.generation
      && leftContext.workspaceId === rightContext.workspaceId
      && leftContext.identityKey === rightContext.identityKey;
  }

  function isMobileAppPromotionContextCurrent(context: PostReviewPromptContext): boolean {
    return document.visibilityState === "visible" && isPromptContextCurrent(context);
  }

  function buildSkippedMobileAppPromotionDecision(
    promptContext: PostReviewPromptContext,
  ): ReviewPromptDecision {
    return isMobileAppPromotionContextCurrent(promptContext)
      ? { kind: "skipped" }
      : { kind: "cancelled" };
  }

  async function runMobileAppPromotionCheck(
    settings: ReviewPromptSettings,
    promptContext: PostReviewPromptContext,
  ): Promise<ReviewPromptDecision> {
    const accountId = promptContext.isGuest ? null : promptContext.accountId;
    if (
      promptContext.workspaceId === null
      || !promptContext.isSessionVerified
      || (!promptContext.isGuest && accountId === null)
      || isReviewPromptUiBlocked()
    ) {
      return { kind: "skipped" };
    }

    if (isMobileAppPromotionContextCurrent(promptContext) === false) {
      return { kind: "cancelled" };
    }

    if (promptContext.isGuest && isGuestMobileAppPromotionCoolingDown(settings, promptContext.identityKey)) {
      return { kind: "skipped" };
    }

    let unshownClaimId: string | null = null;
    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      let promptState: MobileAppPromotionState;
      try {
        promptState = await loadMobileAppPromotionState(promptContext.identityKey);
        indexedDbOpenRecoveryState.throwIfFailed();
      } catch (error) {
        if (markIndexedDbOpenRecoveryFailure(error)) {
          return { kind: "cancelled" };
        }
        captureMobileAppPromotionOperationError(error, "mobile_app_promo_state_load", null);
        return buildSkippedMobileAppPromotionDecision(promptContext);
      }

      if (isMobileAppPromotionContextCurrent(promptContext) === false) {
        return { kind: "cancelled" };
      }

      const localEligibility = evaluateMobileAppPromotionEligibility({
        settings,
        promptState,
        hasMobileReviewEvent: false,
        hasAgentReviewEvent: false,
        nowMillis: Date.now(),
      });
      if (localEligibility.isEligible === false || isReviewPromptUiBlocked()) {
        return { kind: "skipped" };
      }

      let reviewPlatformSummary: ReviewPlatformSummary;
      try {
        if (accountId === null) {
          reviewPlatformSummary = await loadReviewPlatformSummary();
        } else {
          const claim = await claimMobileAppPromo(accountId);
          reviewPlatformSummary = claim;
          unshownClaimId = claim.claimId;
        }
        indexedDbOpenRecoveryState.throwIfFailed();
      } catch (error) {
        if (markIndexedDbOpenRecoveryFailure(error)) {
          return { kind: "cancelled" };
        }
        captureMobileAppPromotionOperationError(
          error,
          accountId === null ? "mobile_app_promo_status_load" : "mobile_app_promo_claim",
          null,
        );
        return buildSkippedMobileAppPromotionDecision(promptContext);
      }

      if (isMobileAppPromotionContextCurrent(promptContext) === false) {
        return { kind: "cancelled" };
      }

      if (reviewPlatformSummary.hasMobileReviewEvent || reviewPlatformSummary.hasAgentReviewEvent) {
        try {
          await storeKnownMobileReviewEvent({
            identityKey: promptContext.identityKey,
          }, indexedDbOpenRecoveryState.throwIfFailed);
          indexedDbOpenRecoveryState.throwIfFailed();
        } catch (error) {
          if (markIndexedDbOpenRecoveryFailure(error)) {
            return { kind: "cancelled" };
          }
          captureMobileAppPromotionOperationError(error, "mobile_app_promo_state_save", null);
        }
        return buildSkippedMobileAppPromotionDecision(promptContext);
      }

      if ((accountId !== null && unshownClaimId === null) || isReviewPromptUiBlocked()) {
        return { kind: "skipped" };
      }

      if (promptContext.isGuest) {
        try {
          promptState = await loadMobileAppPromotionState(promptContext.identityKey);
          indexedDbOpenRecoveryState.throwIfFailed();
        } catch (error) {
          if (markIndexedDbOpenRecoveryFailure(error)) {
            return { kind: "cancelled" };
          }
          captureMobileAppPromotionOperationError(error, "mobile_app_promo_state_load", null);
          return buildSkippedMobileAppPromotionDecision(promptContext);
        }

        if (isMobileAppPromotionContextCurrent(promptContext) === false) {
          return { kind: "cancelled" };
        }

        const remoteEligibility = evaluateMobileAppPromotionEligibility({
          settings,
          promptState,
          hasMobileReviewEvent: reviewPlatformSummary.hasMobileReviewEvent,
          hasAgentReviewEvent: reviewPlatformSummary.hasAgentReviewEvent,
          nowMillis: Date.now(),
        });
        if (
          remoteEligibility.isEligible === false
          || isReviewPromptUiBlocked()
          || isGuestMobileAppPromotionCoolingDown(settings, promptContext.identityKey)
        ) {
          return { kind: "skipped" };
        }
      }

      const shownAt = await new Promise<string | null>((finish) => {
        const presentation: MobileAppPromotionPresentation = { context: promptContext, finish };
        pendingMobileAppPromotionRef.current = presentation;
        setMobileAppPromotionPresentation(presentation);
      });
      if (shownAt === null) {
        return { kind: "cancelled" };
      }

      unshownClaimId = null;
      try {
        await storeMobileAppPromotionPromptShown({
          identityKey: promptContext.identityKey,
          shownAt,
        }, indexedDbOpenRecoveryState.throwIfFailed);
      } catch (error) {
        if (!markIndexedDbOpenRecoveryFailure(error)) {
          captureMobileAppPromotionOperationError(error, "mobile_app_promo_state_save", null);
        }
      }
      return { kind: "opened" };
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailure(error)) {
        return { kind: "cancelled" };
      }
      captureMobileAppPromotionOperationError(error, "mobile_app_promo_state_load", null);
      return buildSkippedMobileAppPromotionDecision(promptContext);
    } finally {
      if (accountId !== null && unshownClaimId !== null) {
        void releaseMobileAppPromoClaim(accountId, unshownClaimId).catch((error: unknown) => {
          captureMobileAppPromotionOperationError(error, "mobile_app_promo_claim_release", null);
        });
      }
    }
  }

  async function maybeOpenMobileAppPromotion(
    settings: ReviewPromptSettings,
    promptContext: PostReviewPromptContext,
  ): Promise<ReviewPromptDecision> {
    const currentCheck = mobileAppPromotionCheckInFlightRef.current;
    if (
      currentCheck !== null
      && isSamePromptContext(currentCheck.context, promptContext)
      && isPromptContextCurrent(currentCheck.context)
    ) {
      return currentCheck.promise;
    }

    const nextPromise = runMobileAppPromotionCheck(settings, promptContext);
    const nextCheck: MobileAppPromotionInFlightCheck = {
      context: promptContext,
      promise: nextPromise,
    };
    mobileAppPromotionCheckInFlightRef.current = nextCheck;
    try {
      return await nextPromise;
    } finally {
      if (mobileAppPromotionCheckInFlightRef.current === nextCheck) {
        mobileAppPromotionCheckInFlightRef.current = null;
      }
    }
  }

  function answerMobileAppPromotion(outcome: "accepted" | "dismissed"): void {
    if (isMobileAppPromotionAnsweredRef.current) {
      return;
    }

    isMobileAppPromotionAnsweredRef.current = true;
    track({ name: "prompt_answered", prompt: "mobile_app_prompt", outcome });
  }

  function acceptMobileAppPromotion(): void {
    answerMobileAppPromotion("accepted");
  }

  function dismissMobileAppPromotionDialog(): void {
    answerMobileAppPromotion("dismissed");
    closeMobileAppPromotionDialog();
  }

  function closeMobileAppPromotionDialog(): void {
    trackScreenViewedOnDismiss({ dismissed: "mobile_app_prompt", restored: "review" });
    setMobileAppPromotionPresentation(null);
  }

  useEffect(() => {
    if (indexedDbOpenRecoveryState.isFailed) {
      mobileAppPromotionCheckInFlightRef.current = null;
    }
  }, [indexedDbOpenRecoveryState.isFailed]);

  useLayoutEffect(() => {
    return () => {
      pendingMobileAppPromotionRef.current?.finish(null);
      pendingMobileAppPromotionRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const presentation = mobileAppPromotionPresentation;
    if (presentation === null) {
      return;
    }

    if (pendingMobileAppPromotionRef.current === presentation) {
      pendingMobileAppPromotionRef.current = null;
      const shown = isMobileAppPromotionContextCurrent(presentation.context)
        && !isOtherPromptUiBlocked()
        && !indexedDbOpenRecoveryState.hasFailed()
        && mobileAppPromotionDialogRef.current?.isConnected === true;
      if (!shown) {
        presentation.finish(null);
        setMobileAppPromotionPresentation(null);
        return;
      }

      const shownAt = new Date();
      if (presentation.context.isGuest) {
        recordGuestMobileAppPromotionShown(presentation.context.identityKey, shownAt.getTime());
      }
      presentation.finish(shownAt.toISOString());
      isMobileAppPromotionAnsweredRef.current = false;
      trackReviewPromptScreenViewed("mobile_app_prompt", reviewPromptConfig.version);
      return;
    }

    const { context } = presentation;
    if (
      context.workspaceId !== workspaceId
      || context.identityKey !== identityKey
      || context.accountId !== accountId
      || context.isGuest !== isGuest
      || !isSessionVerified
      || indexedDbOpenRecoveryState.hasFailed()
    ) {
      closeMobileAppPromotionDialog();
    }
  });

  return {
    dialogProps: {
      dialogRef: mobileAppPromotionDialogRef,
      isOpen: mobileAppPromotionPresentation !== null,
      onDismiss: dismissMobileAppPromotionDialog,
      onStoreLinkClick: acceptMobileAppPromotion,
      storeLinks: webReviewMobilePromptStoreLinks,
    },
    maybeOpen: maybeOpenMobileAppPromotion,
  };
}
