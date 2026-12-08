import { describe, expect, it } from "vitest";
import { emptyFeedbackPromptState } from "../localDb/feedback/feedback";
import { isAutomaticFeedbackPromptEligible } from "./automaticFeedbackPrompt";

const nowMillis = new Date("2026-04-18T09:00:00.000Z").getTime();
const settings = { enabled: true, minReviewsToday: 5, minReviewDays: 3, cooldownDays: 30 };

describe("automatic feedback prompt eligibility", () => {
  it("is ineligible while the last automatic showing is within the cooldown", () => {
    expect(isAutomaticFeedbackPromptEligible({
      settings,
      promptState: {
        ...emptyFeedbackPromptState,
        lastAutomaticFeedbackPromptShownAt: "2026-04-08T09:00:00.000Z",
      },
      nowMillis,
    })).toBe(false);
  });

  it("is locally eligible when there is a submission but no recorded showing", () => {
    expect(isAutomaticFeedbackPromptEligible({
      settings,
      promptState: {
        ...emptyFeedbackPromptState,
        lastFeedbackSubmittedAt: "2026-04-17T09:00:00.000Z",
      },
      nowMillis,
    })).toBe(true);
  });
});
