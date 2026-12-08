import type { ReviewPromptSettings } from "../../../backend/src/reviewPrompts/reviewPromptConfig";
import type { FeedbackPromptState } from "../localDb/feedback/feedback";
import { isReviewPromptCooldownElapsed, parseReviewPromptShownAt } from "../screens/review/prompts/reviewPromptRules";

/** The cooldown of the automatic feedback prompt; its config counter conditions are checked by the caller. */
export type AutomaticFeedbackPromptEligibilityInput = Readonly<{
  settings: ReviewPromptSettings;
  promptState: FeedbackPromptState;
  nowMillis: number;
}>;

export function isAutomaticFeedbackPromptEligible(input: AutomaticFeedbackPromptEligibilityInput): boolean {
  return isReviewPromptCooldownElapsed(
    input.settings,
    parseReviewPromptShownAt(input.promptState.lastAutomaticFeedbackPromptShownAt, "lastAutomaticFeedbackPromptShownAt"),
    input.nowMillis,
  );
}
