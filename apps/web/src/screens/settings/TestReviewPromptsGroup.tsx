import { useState, type ReactElement } from "react";
import { reviewPromptConfig } from "../../../../backend/src/reviewPrompts/reviewPromptConfig";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../appError/AppErrorContext";
import { webReviewMobilePromptStoreLinks } from "../../appPlatformLinks";
import { FeedbackDialog } from "../../feedback/FeedbackDialog";
import { useI18n } from "../../i18n";
import { GuestSignInAfterReviewPrompt } from "../review/guest/GuestSignInAfterReviewPrompt";
import { ReviewHardReminderDialog } from "../review/hardReminder/ReviewHardReminderDialog";
import { MobileAppPromotionDialog } from "../review/mobileAppPromo/MobileAppPromotionDialog";
import { resetReviewPromptLocalState } from "../review/prompts/resetReviewPromptLocalState";
import { listPostReviewPromptOrder, listWebReviewPromptOrder, type PostReviewPromptId } from "../review/prompts/reviewPromptRules";
import { TestGroup } from "./TestGroup";
import { SettingsActionCard } from "./SettingsShared";

type ResetStatus = "idle" | "resetting" | "done";

const promptIds = listPostReviewPromptOrder(reviewPromptConfig);
const promptConfig = {
  schemaVersion: reviewPromptConfig.schemaVersion,
  version: reviewPromptConfig.version,
  prompts: Object.fromEntries(listWebReviewPromptOrder(reviewPromptConfig).map((id) => [id, reviewPromptConfig.prompts[id]])),
};

export function TestReviewPromptsGroup(): ReactElement {
  const { t, locale } = useI18n();
  const titles: Record<PostReviewPromptId, string> = {
    "hard-reminder": t("reviewHardReminder.title"),
    "guest-sign-in": t("guest.saveProgress"),
    "automatic-feedback": t("feedback.fieldLabel"),
    "web-mobile-app-promo": t("settingsTest.mobileAppPromo.title"),
  };
  const { indexedDbOpenRecoveryState, showCapturedTechnicalError } = useAppErrorDialog();
  const [previewPromptId, setPreviewPromptId] = useState<PostReviewPromptId | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string>("");
  const [resetStatus, setResetStatus] = useState<ResetStatus>("idle");

  function closePreview(): void {
    setPreviewPromptId(null);
  }

  async function resetPromptState(): Promise<void> {
    setResetStatus("resetting");
    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      await resetReviewPromptLocalState(indexedDbOpenRecoveryState.throwIfFailed);
      setResetStatus("done");
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      setResetStatus("idle");
      showCapturedTechnicalError(error);
    }
  }

  return (
    <>
      <TestGroup id="review-prompts" title={t("settingsTest.reviewPrompts.title")}>
        {promptIds.map((promptId) => (
          <SettingsActionCard
            key={promptId}
            title={titles[promptId]}
            description={null}
            value={null}
            onClick={() => {
              if (promptId === "automatic-feedback") setFeedbackMessage("");
              setPreviewPromptId(promptId);
            }}
            testId={promptId === "web-mobile-app-promo" ? "test-settings-mobile-app-promo-row" : `test-settings-review-prompt-${promptId}`}
          />
        ))}
        <SettingsActionCard
          title={t("settingsTest.reviewPrompts.resetAll")}
          description={new Intl.ListFormat(locale).format(promptIds.map((id) => titles[id]))}
          value={resetStatus === "resetting" ? t("common.loading") : resetStatus === "done" ? t("common.ok") : null}
          onClick={() => void resetPromptState()}
          disabled={resetStatus === "resetting"}
          testId="test-settings-review-prompts-reset"
        />
        <details data-testid="test-settings-review-prompts">
          <summary>{t("settingsHome.groups.advanced")}</summary>
          <code data-testid="test-settings-review-prompts-config">{JSON.stringify(promptConfig)}</code>
        </details>
      </TestGroup>
      <ReviewHardReminderDialog isOpen={previewPromptId === "hard-reminder"} onDismiss={closePreview} />
      <MobileAppPromotionDialog
        isOpen={previewPromptId === "web-mobile-app-promo"}
        onDismiss={closePreview}
        onStoreLinkClick={null}
        storeLinks={webReviewMobilePromptStoreLinks}
      />
      <GuestSignInAfterReviewPrompt
        isOpen={previewPromptId === "guest-sign-in"}
        onLater={closePreview}
        onSignInPressed={null}
      />
      <FeedbackDialog
        isOpen={previewPromptId === "automatic-feedback"}
        message={feedbackMessage}
        errorMessage=""
        isSubmitting={false}
        onMessageChange={setFeedbackMessage}
        onSubmit={async () => closePreview()}
        onDismiss={closePreview}
      />
    </>
  );
}
