import { type DatabaseExecutor } from "../database";
import {
  ensurePublicProfileIdForCurrentUserInExecutor,
  type CurrentUserPublicProfileId,
} from "./publicProfiles";

export const QUALIFIED_REVIEWS_METRIC_VERSION = "qualified_reviews_v1";

export const REVIEW_ACTIVITY_EXCLUSION_REASON_AGAIN = "again";

export type ReviewActivityFactClassification = Readonly<{
  metricVersion: string;
  isCountable: boolean;
  exclusionReason: string | null;
}>;

export type ReviewActivityFactInput = Readonly<{
  reviewEventId: string;
  rating: number;
  reviewedAtClient: string;
  reviewedAtServer: string;
}>;

export function classifyQualifiedReviewActivity(rating: number): ReviewActivityFactClassification {
  if (rating === 0) {
    return {
      metricVersion: QUALIFIED_REVIEWS_METRIC_VERSION,
      isCountable: false,
      exclusionReason: REVIEW_ACTIVITY_EXCLUSION_REASON_AGAIN,
    };
  }

  return {
    metricVersion: QUALIFIED_REVIEWS_METRIC_VERSION,
    isCountable: true,
    exclusionReason: null,
  };
}

const insertActivityFactsSql = [
  "INSERT INTO community.public_review_activity_facts",
  "(review_event_id, metric_version, public_profile_id, reviewed_by_user_id, rating,",
  "reviewed_at_client, reviewed_at_server, is_countable, exclusion_reason)",
].join(" ");
const deduplicateActivityFactsSql = "ON CONFLICT (review_event_id, metric_version) DO NOTHING";

export async function recordQualifiedReviewActivityFactsInExecutor(
  executor: DatabaseExecutor,
  reviewedBy: CurrentUserPublicProfileId,
  events: ReadonlyArray<ReviewActivityFactInput>,
): Promise<void> {
  const facts = events.map((event) => {
    const classification = classifyQualifiedReviewActivity(event.rating);
    return {
      review_event_id: event.reviewEventId,
      metric_version: classification.metricVersion,
      rating: event.rating,
      reviewed_at_client: event.reviewedAtClient,
      reviewed_at_server: event.reviewedAtServer,
      is_countable: classification.isCountable,
      exclusion_reason: classification.exclusionReason,
    };
  });
  await executor.query(
    `${insertActivityFactsSql}
     SELECT review_event_id, metric_version, $1, $2, rating, reviewed_at_client, reviewed_at_server,
       is_countable, exclusion_reason
     FROM jsonb_to_recordset($3::jsonb) AS facts(
       review_event_id uuid, metric_version text, rating int, reviewed_at_client timestamptz,
       reviewed_at_server timestamptz, is_countable boolean, exclusion_reason text
     )
     ${deduplicateActivityFactsSql}`,
    [reviewedBy.publicProfileId, reviewedBy.userId, JSON.stringify(facts)],
  );
}

export type CurrentUserPublicProfileResolver = () => Promise<CurrentUserPublicProfileId>;

/**
 * Resolves and memoizes the scoped user's public profile id once per executor, so a
 * batch of review writes (sync push, review-history import, guest merge) ensures the
 * profile a single time instead of once per event. Resolution stays lazy: callers
 * invoke it only when a review event is actually stored, so a batch with no stored
 * review event never creates a public profile.
 */
export function createCurrentUserPublicProfileResolver(
  executor: DatabaseExecutor,
): CurrentUserPublicProfileResolver {
  let resolvedProfile: Promise<CurrentUserPublicProfileId> | null = null;
  return () => {
    if (resolvedProfile === null) {
      resolvedProfile = ensurePublicProfileIdForCurrentUserInExecutor(executor);
    }

    return resolvedProfile;
  };
}

export async function recordQualifiedReviewActivityFactInExecutor(
  executor: DatabaseExecutor,
  reviewedBy: CurrentUserPublicProfileId,
  input: ReviewActivityFactInput,
): Promise<void> {
  const classification = classifyQualifiedReviewActivity(input.rating);
  await executor.query(
    `${insertActivityFactsSql} VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ${deduplicateActivityFactsSql}`,
    [
      input.reviewEventId,
      classification.metricVersion,
      reviewedBy.publicProfileId,
      reviewedBy.userId,
      input.rating,
      input.reviewedAtClient,
      input.reviewedAtServer,
      classification.isCountable,
      classification.exclusionReason,
    ],
  );
}
