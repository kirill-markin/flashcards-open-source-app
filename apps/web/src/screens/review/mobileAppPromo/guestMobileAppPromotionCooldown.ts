import type { ReviewPromptSettings } from "../../../../../backend/src/reviewPrompts/reviewPromptConfig";
import { isReviewPromptCooldownElapsed } from "../prompts/reviewPromptRules";

const shownAtByIdentity = new Map<string, number>();

export function isGuestMobileAppPromotionCoolingDown(
  settings: ReviewPromptSettings,
  identityKey: string,
): boolean {
  const shownAtMillis = shownAtByIdentity.get(identityKey);
  if (shownAtMillis === undefined) {
    return false;
  }
  if (!isReviewPromptCooldownElapsed(settings, shownAtMillis, Date.now())) {
    return true;
  }
  shownAtByIdentity.delete(identityKey);
  return false;
}

export function recordGuestMobileAppPromotionShown(identityKey: string, shownAtMillis: number): void {
  shownAtByIdentity.set(identityKey, shownAtMillis);
}

export function clearGuestMobileAppPromotionCooldowns(): void {
  shownAtByIdentity.clear();
}
