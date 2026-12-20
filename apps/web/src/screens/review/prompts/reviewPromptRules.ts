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

export function getReviewPromptLimits(config: ReviewPromptConfig): ReviewPromptCounters {
  let totalReviews = 0;
  let reviewsToday = 0;
  let reviewDays = 0;
  for (const promptId of listPostReviewPromptOrder(config)) {
    const settings = config.prompts[promptId];
    if (!settings.enabled) continue;
    totalReviews = Math.max(totalReviews, settings.minTotalReviews ?? 0);
    reviewsToday = Math.max(reviewsToday, settings.minReviewsToday ?? 0);
    reviewDays = Math.max(reviewDays, settings.minReviewDays ?? 0);
  }
  return { totalReviews, reviewsToday, reviewDays };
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
