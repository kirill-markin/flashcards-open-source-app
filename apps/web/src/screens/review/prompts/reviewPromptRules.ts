import type {
  ReviewPromptConfig,
  ReviewPromptId,
  ReviewPromptSettings,
} from "../../../../../backend/src/reviewPrompts/reviewPromptConfig";

const postReviewPromptIds = [
  "hard-reminder",
  "web-mobile-app-promo",
  "guest-sign-in",
  "automatic-feedback",
] as const satisfies ReadonlyArray<ReviewPromptId>;

export type PostReviewPromptId = (typeof postReviewPromptIds)[number];
// The old ids remain available to the settings previews only.
const webReviewPromptIds = [...postReviewPromptIds, "paywall-initial", "paywall-second", "paywall-periodic"] as const;
export type WebReviewPromptId = (typeof webReviewPromptIds)[number];

export type ReviewPromptCounters = Readonly<{
  totalReviews: number;
  reviewsToday: number;
  reviewDays: number;
}>;

const dayMillis = 24 * 60 * 60 * 1000;

function isWebReviewPromptId(promptId: ReviewPromptId): promptId is WebReviewPromptId {
  return (webReviewPromptIds as ReadonlyArray<ReviewPromptId>).includes(promptId);
}

export function listWebReviewPromptOrder(config: ReviewPromptConfig): ReadonlyArray<WebReviewPromptId> {
  return config.order.filter(isWebReviewPromptId);
}

export function listPostReviewPromptOrder(config: ReviewPromptConfig): ReadonlyArray<PostReviewPromptId> {
  return config.order.filter((id): id is PostReviewPromptId => (postReviewPromptIds as ReadonlyArray<ReviewPromptId>).includes(id));
}

// The largest `minReviewDays` an enabled web prompt compares against.
export function getReviewPromptDayLimit(config: ReviewPromptConfig): number {
  return listPostReviewPromptOrder(config).reduce((limit, promptId) => {
    const settings = config.prompts[promptId];
    return settings.enabled && settings.minReviewDays !== undefined ? Math.max(limit, settings.minReviewDays) : limit;
  }, 0);
}

export function hasReviewPromptCounterConditions(settings: ReviewPromptSettings): boolean {
  return settings.minTotalReviews !== undefined
    || settings.minReviewsToday !== undefined
    || settings.minReviewDays !== undefined;
}

export function passesReviewPromptCounterConditions(
  settings: ReviewPromptSettings,
  counters: ReviewPromptCounters,
): boolean {
  return (settings.minTotalReviews === undefined || counters.totalReviews >= settings.minTotalReviews)
    && (settings.minReviewsToday === undefined || counters.reviewsToday >= settings.minReviewsToday)
    && (settings.minReviewDays === undefined || counters.reviewDays >= settings.minReviewDays);
}

export function isReviewPromptCooldownElapsed(
  settings: ReviewPromptSettings,
  lastShownAtMillis: number | null,
  nowMillis: number,
): boolean {
  return settings.cooldownDays === undefined
    || lastShownAtMillis === null
    || nowMillis - lastShownAtMillis >= settings.cooldownDays * dayMillis;
}

export function parseReviewPromptShownAt(shownAt: string | null, fieldName: string): number | null {
  if (shownAt === null) {
    return null;
  }

  const shownAtMillis = new Date(shownAt).getTime();
  if (Number.isNaN(shownAtMillis)) {
    throw new Error(`Invalid review prompt state: ${fieldName} must be an ISO timestamp`);
  }

  return shownAtMillis;
}
