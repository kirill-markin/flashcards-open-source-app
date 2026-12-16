import { useEffect, type ReactElement } from "react";
import { useAppErrorDialog } from "../../appError/AppErrorContext";
import { FeedbackDialog } from "../../feedback/FeedbackDialog";
import { useEffectiveReviewReactionAnimationsEnabled } from "../../premium/styleSettings";
import { ReviewEditorModal } from "./components/card/ReviewEditorModal";
import { ReviewTextSelectionDialog } from "./components/card/ReviewTextSelectionDialog";
import { ReviewMoreActionsMenu } from "./components/ReviewMoreActionsMenu";
import { ReviewPane } from "./components/ReviewPane";
import { ReviewQueuePanel } from "./components/ReviewQueuePanel";
import { ReviewScreenHeader } from "./components/ReviewScreenHeader";
import { ReviewHardReminderDialog } from "./hardReminder/ReviewHardReminderDialog";
import { MobileAppPromotionDialog } from "./mobileAppPromo/MobileAppPromotionDialog";
import { ReviewRatingReactionLayer } from "./reactions/ReviewRatingReactionLayer";
import { startReviewReactionLottiePrewarm } from "./reactions/lottie/reviewReactionLottie";
import { ReviewTagFilterDialog } from "./tagFilter/ReviewTagFilterDialog";
import { GuestSignInAfterReviewPrompt } from "./guest/GuestSignInAfterReviewPrompt";
import { useReviewScreenController } from "./useReviewScreenController";

export { normalizeReviewMarkdownForWeb } from "./components/card/reviewMarkdownNormalization";

type ReviewScreenProps = Readonly<{
  workspaceDueCount: number;
}>;

export function ReviewScreen({ workspaceDueCount }: ReviewScreenProps): ReactElement {
  const { indexedDbOpenRecoveryState } = useAppErrorDialog();
  const reviewReactionAnimationsEnabled = useEffectiveReviewReactionAnimationsEnabled();
  const {
    dismissReviewReactions,
    editorModalProps,
    feedbackDialogProps,
    guestSignInPromptProps,
    hardReminderDialogProps,
    headerProps,
    mobileAppPromotionDialogProps,
    moreActionsProps,
    paneProps,
    queuePanelProps,
    reviewReactionDismissedEvents,
    reviewReactionFallbackHandler,
    reviewReactionEvents,
    tagFilterDialogProps,
    textSelectionDialogProps,
  } = useReviewScreenController({
    reviewReactionAnimationsEnabled,
    workspaceDueCount,
  });

  useEffect(() => {
    if (reviewReactionAnimationsEnabled) {
      return startReviewReactionLottiePrewarm(indexedDbOpenRecoveryState.signal);
    }

    dismissReviewReactions();
  }, [dismissReviewReactions, indexedDbOpenRecoveryState.signal, reviewReactionAnimationsEnabled]);

  const reviewLayoutClassName = headerProps.isReviewQueuePanelOpen
    ? "review-layout review-layout-queue-open"
    : "review-layout";

  return (
    <main className="container" data-testid="review-screen" onPointerDownCapture={dismissReviewReactions}>
      <section className="panel review-screen-panel" inert={moreActionsProps !== null || editorModalProps.isEditorPresented}>
        <ReviewScreenHeader {...headerProps} />

        <div className={reviewLayoutClassName}>
          <div className="review-pane-reaction-frame">
            <ReviewPane {...paneProps} />
            <ReviewRatingReactionLayer
              dismissedEvents={reviewReactionDismissedEvents}
              events={reviewReactionEvents}
              onReactionEventFallback={reviewReactionFallbackHandler}
            />
          </div>
          {headerProps.isReviewQueuePanelOpen ? (
            <ReviewQueuePanel key={`${queuePanelProps.mode}-${queuePanelProps.scope}`} {...queuePanelProps} surface="standaloneQueue" />
          ) : null}
        </div>
      </section>

      {moreActionsProps === null ? null : <ReviewMoreActionsMenu {...moreActionsProps} queue={queuePanelProps} />}
      <GuestSignInAfterReviewPrompt {...guestSignInPromptProps} />
      <ReviewEditorModal {...editorModalProps} />
      <FeedbackDialog {...feedbackDialogProps} />
      <ReviewHardReminderDialog {...hardReminderDialogProps} />
      <MobileAppPromotionDialog {...mobileAppPromotionDialogProps} />
      <ReviewTagFilterDialog {...tagFilterDialogProps} />
      <ReviewTextSelectionDialog {...textSelectionDialogProps} />
    </main>
  );
}
