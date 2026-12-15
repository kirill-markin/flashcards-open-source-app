import { randomUUID } from "node:crypto";
import { listWorkspaceTagsMatchingKeys } from "../cards";
import type { CardStatus, ReviewResult } from "../cards";
import { submitReviewInExecutor } from "../cards/review/reviews";
import {
  deferredReviewCardsSql,
  excludeDeferredCardsSql,
  liveReviewDeferralSql,
} from "../cards/reviewDeferralsSql";
import {
  queryWithWorkspaceScopeReadOnly,
  transactionWithWorkspaceScope,
  transactionWithWorkspaceScopeReadOnly,
  type DatabaseExecutor,
} from "../database";
import { getDeck } from "../decks";
import { createPostCommitAnalyticsBudget } from "../productAnalytics/serverFacts/postCommitBudget";
import {
  runTransactionReportingReviewAnswers,
  type AiChatRunClientDevice,
} from "../productAnalytics/serverFacts/reviewAnswers";
import type { FsrsCardState, ReviewRating } from "../scheduling";
import { HttpError, type ReviewScheduleErrorDetails } from "../shared/errors";
import { normalizeTagKey } from "../shared/tagKey";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../sync/replication/changes";
import { ensureAgentSyncReplica } from "./syncIdentity";
import {
  parseReviewRequest,
  submitReviewSchema,
  type AgentReviewCardFilter,
  type AgentReviewInput,
} from "./reviewContract";

export type AgentReviewContext = Readonly<{
  userId: string;
  workspaceId: string;
  connectionId: string;
}>;

/**
 * Which sync replica a review event is stored against. The review write does not choose it, because
 * it names the calling surface's own sync actor: an agent connection on MCP and the agent REST API,
 * the workspace's AI-chat replica in the in-app chat, which has no connection to attribute to.
 */
export type AgentReviewReplicaResolver = (
  context: AgentReviewContext,
) => Promise<string>;

/** The review write with its replica resolver already supplied, which is what a tool surface reaches. */
export type BoundAgentReviewSubmit = (
  context: AgentReviewContext,
  request: AgentReviewInput,
) => Promise<AgentReviewResult>;

export type AgentReviewResult = Readonly<{
  workspaceId: string;
  cardId: string;
  reviewId: string;
  reviewEventId: string;
  rating: AgentReviewInput["rating"];
  reviewedAt: string;
  dueAt: string;
  /** The exact delay from the review to `dueAt`, learning steps included. */
  intervalSeconds: number;
  /** The scheduler's stored day interval, which can be zero for a minutes-long learning step. */
  scheduledDays: number;
  state: FsrsCardState;
  reps: number;
  lapses: number;
}>;

type CardScheduleRow = Readonly<{
  status: CardStatus;
  due_at: Date | null;
  reps: number;
  lapses: number;
  fsrs_card_state: FsrsCardState;
  fsrs_scheduled_days: number | null;
  fsrs_last_reviewed_at: Date | null;
}>;

const ratings: Readonly<Record<AgentReviewInput["rating"], ReviewRating>> = {
  Again: 0,
  Hard: 1,
  Good: 2,
  Easy: 3,
};

/** Names enough of the unresolved tags for the caller to act on without letting the request body
 * decide how large the error body grows. */
const unresolvedTagsNamedInError = 5;

function describeUnresolvedTags(unresolvedTags: ReadonlyArray<string>): string {
  const named = unresolvedTags.slice(0, unresolvedTagsNamedInError).join(", ");
  const remaining = unresolvedTags.length - unresolvedTagsNamedInError;
  return remaining > 0 ? `${named} and ${remaining} more` : named;
}

/** The spellings the workspace's cards store for the given names, beside the names nothing stored
 * matched, since the queue query matches stored spellings byte for byte. */
async function resolveTagsToStoredSpellings(
  context: AgentReviewContext,
  requestedTags: ReadonlyArray<string>,
): Promise<
  Readonly<{
    storedTags: ReadonlyArray<string>;
    unresolvedTags: ReadonlyArray<string>;
  }>
> {
  const requestedByKey = new Map(
    requestedTags.map(
      (tag) => [normalizeTagKey(tag), tag] as const,
    ),
  );
  const storedTags = await listWorkspaceTagsMatchingKeys(
    context.userId,
    context.workspaceId,
    [...requestedByKey.keys()],
  );
  const resolvedKeys = new Set(storedTags.map((stored) => stored.tagKey));
  return {
    storedTags: storedTags.map((stored) => stored.tag),
    unresolvedTags: [...requestedByKey]
      .filter(([key]) => !resolvedKeys.has(key))
      .map(([, tag]) => tag),
  };
}

/** A caller has no tag picker to constrain it, so a name no card carries is refused here instead of
 * reaching the queue as a predicate that cannot match, which reads back as nothing to review. */
async function resolveRequestedTags(
  context: AgentReviewContext,
  requestedTags: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> {
  const resolved = await resolveTagsToStoredSpellings(context, requestedTags);
  if (resolved.unresolvedTags.length > 0) {
    const named = describeUnresolvedTags(
      resolved.unresolvedTags.map((tag) => `"${tag}"`),
    );
    throw new HttpError(
      400,
      `This workspace has no cards tagged ${named}. Tag names are matched case-insensitively, so there is nothing to review under this filter.`,
      "REVIEW_INPUT_INVALID",
    );
  }

  return resolved.storedTags;
}

/** Resolves the requested filter to the tag list the card query must match, or null for every card.
 * A deck carries no cards: content.decks.filter_definition is a saved tag filter, and an empty one
 * selects the whole workspace, while an explicitly empty tags request selects nothing. */
async function resolveReviewFilterTags(
  context: AgentReviewContext,
  filter: AgentReviewCardFilter,
): Promise<ReadonlyArray<string> | null> {
  if (filter.kind === "allCards") {
    return null;
  }

  if (filter.kind === "tags") {
    return filter.tags.length === 0
      ? filter.tags
      : resolveRequestedTags(context, filter.tags);
  }

  const deck = await getDeck(context.userId, context.workspaceId, filter.deckId);
  if (deck.filterDefinition.tags.length === 0) {
    return null;
  }

  // An unmatched name is not refused the way a caller-typed one is: a renamed or deleted tag would
  // otherwise turn every deck saved under the old name into a hard 400. Every saved name must keep
  // reaching the query, an invariant no test pins: an unmatched one still matches a card that
  // stores it byte for byte, and contributes nothing otherwise, so the deck never widens.
  const resolved = await resolveTagsToStoredSpellings(
    context,
    deck.filterDefinition.tags,
  );
  return [...new Set([...deck.filterDefinition.tags, ...resolved.storedTags])];
}

const recentlyReviewedWindow =
  "fsrs_last_reviewed_at BETWEEN now() - INTERVAL '1 hour' AND now()";

const dueNow = "due_at <= now()";

/** The review queue in presentation order: due cards reviewed within the last hour, then the other
 * due cards, then new cards. Keep the ranks, the one-hour window and the tie-breaks in sync with
 * apps/web/src/localDb/reviews/reviews.ts, apps/ios/.../CardStore+ReadSQL.swift and
 * apps/android/.../ReviewCardSelectionDao.kt, and with docs/fsrs-scheduling-logic.md. */
const reviewQueueBuckets: ReadonlyArray<
  Readonly<{ condition: string; tieBreaks: string }>
> = [
  {
    condition: `${dueNow} AND ${recentlyReviewedWindow}`,
    tieBreaks: "due_at ASC, created_at ASC, card_id ASC",
  },
  {
    condition: `${dueNow} AND (fsrs_last_reviewed_at IS NULL OR NOT (${recentlyReviewedWindow}))`,
    tieBreaks: "due_at ASC, created_at ASC, card_id ASC",
  },
  {
    condition: "due_at IS NULL",
    tieBreaks: "created_at ASC, card_id ASC",
  },
];

/** Reads every bucket as its own LIMIT 1 query, the way the clients read theirs.
 * idx_cards_workspace_due_active bounds both due buckets and supplies their leading due_at order.
 * UNION ALL evaluates the new-card bucket even when a due bucket already has a candidate. Its scan
 * runs to the first accepted new card in a later created_at group, else through every live card;
 * a rare tag switches it to a due_at bitmap over every new card. That bucket has no partial index
 * on purpose: measured as reporting_readonly, either plan's worst case is cheap even on the largest
 * workspace, but as backend_app the RLS qual runs per visited row at an unmeasured cost. Measure
 * as backend_app before adding (workspace_id, created_at, card_id) WHERE deleted_at IS NULL AND
 * due_at IS NULL, and only once a workspace's accepted new cards are sparse. */
function buildNextReviewCardQuery(cardFilter: string): string {
  const bucketQueries = reviewQueueBuckets.map((bucket, rank) =>
    [
      `(SELECT ${rank} AS bucket, card_id, front_text FROM content.cards`,
      "WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active'",
      `AND ${bucket.condition}`,
      cardFilter,
      `ORDER BY ${bucket.tieBreaks} LIMIT 1)`,
    ].join(" "),
  );

  return [
    "SELECT card_id, front_text FROM (",
    bucketQueries.join(" UNION ALL "),
    ") AS bucket_candidates ORDER BY bucket ASC LIMIT 1",
  ].join(" ");
}

const futureCardsSql = [
  "FROM content.cards",
  "WHERE workspace_id = $1 AND deleted_at IS NULL AND status = 'active'",
  `AND due_at IS NOT NULL AND NOT (${dueNow})`,
].join(" ");

type NextReviewCardResult = Readonly<{
  workspaceId: string;
  card: Readonly<{ cardId: string; frontText: string }> | null;
  nextDueAt: string | null;
}>;

export async function nextReviewCardInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  filterTags: ReadonlyArray<string> | null,
): Promise<NextReviewCardResult> {
  const probe = await executor.query<{ has_deferrals: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM content.review_deferrals AS deferral WHERE ${liveReviewDeferralSql}) AS has_deferrals`,
    [workspaceId],
  );
  const hasDeferrals = probe.rows[0].has_deferrals;
  const tagFilter = filterTags === null ? "" : "AND tags && $2::text[]";
  const cardFilter = hasDeferrals ? `${tagFilter} ${excludeDeferredCardsSql}` : tagFilter;
  const params = filterTags === null ? [workspaceId] : [workspaceId, filterTags];
  const result = await executor.query<{
    card_id: string;
    front_text: string;
  }>(buildNextReviewCardQuery(cardFilter), params);
  const card = result.rows[0];
  if (card !== undefined) {
    return {
      workspaceId,
      card: { cardId: card.card_id, frontText: card.front_text },
      nextDueAt: null,
    };
  }

  // With the anti-join PostgreSQL cannot optimize MIN into an index stop.
  // Only held cards need GREATEST, which ignores a new card's null due_at.
  const nextAvailable = hasDeferrals
    ? [
      "SELECT LEAST(",
      `  (SELECT due_at ${futureCardsSql} ${cardFilter} ORDER BY due_at LIMIT 1),`,
      "  (SELECT MIN(GREATEST(cards.due_at, deferral.deferred_until))",
      `   ${deferredReviewCardsSql} ${tagFilter})) AS next_due_at`,
    ].join(" ")
    : `SELECT MIN(due_at) AS next_due_at ${futureCardsSql} ${tagFilter}`;
  const nextDue = await executor.query<{ next_due_at: Date | null }>(nextAvailable, params);
  const nextDueAt = nextDue.rows[0].next_due_at;
  return {
    workspaceId,
    card: null,
    nextDueAt: nextDueAt === null ? null : new Date(nextDueAt).toISOString(),
  };
}

/** Stateless on purpose: no reservation, lease or cursor, so a reconnecting voice client has no
 * session to lose and a repeated read can return the same card. */
export async function nextReviewCard(
  context: AgentReviewContext,
  filter: AgentReviewCardFilter,
): Promise<NextReviewCardResult> {
  const filterTags = await resolveReviewFilterTags(context, filter);
  return transactionWithWorkspaceScopeReadOnly(context, (executor) =>
    nextReviewCardInExecutor(executor, context.workspaceId, filterTags),
  );
}

/** An explicit step of the review flow, not an authorization boundary: SQL reads return both sides. */
export async function revealAnswer(
  context: AgentReviewContext,
  cardId: string,
): Promise<
  Readonly<{
    workspaceId: string;
    cardId: string;
    backText: string;
  }>
> {
  const result = await queryWithWorkspaceScopeReadOnly<{ back_text: string }>(
    context,
    "SELECT back_text FROM content.cards WHERE workspace_id = $1 AND card_id = $2 AND deleted_at IS NULL",
    [context.workspaceId, cardId],
  );
  const card = result.rows[0];
  if (card === undefined) throw new HttpError(404, "Card not found");
  return { workspaceId: context.workspaceId, cardId, backText: card.back_text };
}

function toReviewScheduleDetails(
  cardId: string,
  card: CardScheduleRow,
): ReviewScheduleErrorDetails {
  const dueAt = card.due_at === null ? null : new Date(card.due_at);
  const lastReviewedAt =
    card.fsrs_last_reviewed_at === null
      ? null
      : new Date(card.fsrs_last_reviewed_at);
  return {
    cardId,
    dueAt: dueAt === null ? null : dueAt.toISOString(),
    // A stored review instant later than due_at describes no interval, so the field stays null
    // instead of reporting a negative delay beside a correct future dueAt.
    intervalSeconds:
      dueAt === null ||
      lastReviewedAt === null ||
      lastReviewedAt.getTime() > dueAt.getTime()
        ? null
        : (dueAt.getTime() - lastReviewedAt.getTime()) / 1000,
    scheduledDays: card.fsrs_scheduled_days,
    state: card.fsrs_card_state,
    reps: card.reps,
    lapses: card.lapses,
  };
}

/** The contractual duplicate answer: the review is refused and the card's stored schedule travels
 * with it, so a retry whose review already landed can report when the card is next due. */
function createReviewEventConflictError(
  cardId: string,
  card: CardScheduleRow,
  cause: unknown,
): HttpError {
  return new HttpError(
    409,
    "This review was already recorded. The card's current schedule is in details.reviewSchedule.",
    "REVIEW_EVENT_CONFLICT",
    { reviewSchedule: toReviewScheduleDetails(cardId, card) },
    cause,
  );
}

/** The refusal a reviewId reused on a second card earns. Without it the reuse answers the
 * duplicate-retry contract above, which reports the requested card's untouched schedule and tells
 * the caller the review was already recorded, so the learner's rating is dropped in silence. */
function createReviewIdCardMismatchError(
  requestedCardId: string,
  storedCardId: string,
  cause: unknown,
): HttpError {
  return new HttpError(
    409,
    `This reviewId already identifies the recorded review of card ${storedCardId}, so no review was recorded for card ${requestedCardId}. Generate a new reviewId for this review; reuse a reviewId only to retry the same card's submission.`,
    "REVIEW_ID_CARD_MISMATCH",
    undefined,
    cause,
  );
}

/** The card whose review already occupies this reviewId's dedup key, or null while the key is free. */
async function findReviewEventCardIdInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  replicaId: string,
  clientEventId: string,
): Promise<string | null> {
  const result = await executor.query<{ card_id: string }>(
    "SELECT card_id FROM content.review_events WHERE workspace_id = $1 AND replica_id = $2 AND client_event_id = $3",
    [workspaceId, replicaId, clientEventId],
  );
  return result.rows[0]?.card_id ?? null;
}

/** The replica an agent connection's writes carry, for the surfaces that authenticate as one. */
export async function resolveAgentConnectionReviewReplica(
  context: AgentReviewContext,
): Promise<string> {
  return ensureAgentSyncReplica(
    context.workspaceId,
    context.userId,
    context.connectionId,
  );
}

/** The review event, schedule, progress facts, and hot change commit together.
 * Retry safety is the UNIQUE (workspace_id, replica_id, client_event_id) constraint on
 * content.review_events: a repeated reviewId dedupes there and never advances the schedule, and
 * a reviewId the caller reused on another card is refused outright rather than read as that retry.
 * The replica half of that key comes from resolveReplicaId, so each surface dedupes within its own
 * sync actor. aiChatClient is the device the in-app chat run submitting this review was
 * started from; the surfaces that write through an agent connection pass null. */
export async function submitAgentReview(
  context: AgentReviewContext,
  request: AgentReviewInput,
  resolveReplicaId: AgentReviewReplicaResolver,
  aiChatClient: AiChatRunClientDevice | null,
): Promise<AgentReviewResult> {
  const input = parseReviewRequest(submitReviewSchema, request);
  if (
    input.workspaceId !== undefined &&
    input.workspaceId !== context.workspaceId
  ) {
    throw new HttpError(
      400,
      "workspaceId does not match the resolved workspace",
      "REVIEW_INPUT_INVALID",
    );
  }
  const replicaId = await resolveReplicaId(context);
  const clientEventId = `agent-review:${input.reviewId}`;
  return runTransactionReportingReviewAnswers(
    createPostCommitAnalyticsBudget(),
    aiChatClient,
    (runInTransaction) =>
      transactionWithWorkspaceScope(context, runInTransaction),
    async (executor) => {
      const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(
        executor,
        context.workspaceId,
      );
      // This surface is online only, so the server owns the review instant, like every other agent
      // write. Stamping under the lock means no writer can move fsrs_last_reviewed_at between this
      // stamp and the locked read below. Nothing bounds that column by server time, though: a
      // client-stamped review can store an instant ahead of this stamp.
      const reviewedAt = new Date();
      const reviewedAtIso = reviewedAt.toISOString();
      const cardResult = await executor.query<CardScheduleRow>(
        "SELECT status, due_at, reps, lapses, fsrs_card_state, fsrs_scheduled_days, fsrs_last_reviewed_at FROM content.cards WHERE workspace_id = $1 AND card_id = $2 AND deleted_at IS NULL FOR UPDATE",
        [context.workspaceId, input.cardId],
      );
      const current = cardResult.rows[0];
      if (current === undefined) throw new HttpError(404, "Card not found");
      if (
        current.status === "suspended" ||
        (current.fsrs_last_reviewed_at !== null &&
          reviewedAt.getTime() <= new Date(current.fsrs_last_reviewed_at).getTime())
      ) {
        // A retry still owes the caller its schedule after suspension or a later device review.
        const storedCardId = await findReviewEventCardIdInExecutor(
          executor,
          context.workspaceId,
          replicaId,
          clientEventId,
        );
        if (storedCardId === input.cardId) {
          throw createReviewEventConflictError(input.cardId, current, undefined);
        }
        if (storedCardId !== null) {
          throw createReviewIdCardMismatchError(input.cardId, storedCardId, undefined);
        }

        if (current.status === "suspended") {
          throw new HttpError(409, "This card is suspended. Select another card to review.", "CARD_SUSPENDED");
        }

        throw new HttpError(
          409,
          "The card's stored review time is at or after the current server time, so it cannot be reviewed again until server time passes that instant.",
          "REVIEW_STALE",
        );
      }
      const reviewEventId = randomUUID();
      let reviewed: ReviewResult;
      try {
        reviewed = await submitReviewInExecutor(
          executor,
          context.workspaceId,
          replicaId,
          {
            cardId: input.cardId,
            rating: ratings[input.rating],
            reviewedAtClient: reviewedAtIso,
            reviewedTimeZone: input.reviewedTimeZone,
            reviewEventId,
            clientEventId,
          },
          {
            clientUpdatedAt: reviewedAtIso,
            lastModifiedByReplicaId: replicaId,
            lastOperationId: clientEventId,
          },
          lock,
        );
      } catch (error) {
        if (error instanceof HttpError && error.code === "REVIEW_EVENT_CONFLICT") {
          const storedCardId = await findReviewEventCardIdInExecutor(
            executor,
            context.workspaceId,
            replicaId,
            clientEventId,
          );
          if (storedCardId !== null && storedCardId !== input.cardId) {
            throw createReviewIdCardMismatchError(input.cardId, storedCardId, error);
          }
          throw createReviewEventConflictError(input.cardId, current, error);
        }
        throw error;
      }
      if (reviewed.card.fsrsScheduledDays === null) {
        throw new Error("Review scheduling did not return scheduled days");
      }
      return {
        workspaceId: context.workspaceId,
        cardId: input.cardId,
        reviewId: input.reviewId,
        reviewEventId,
        rating: input.rating,
        reviewedAt: reviewedAtIso,
        dueAt: reviewed.nextDueAt,
        intervalSeconds:
          (new Date(reviewed.nextDueAt).getTime() - reviewedAt.getTime()) / 1000,
        scheduledDays: reviewed.card.fsrsScheduledDays,
        state: reviewed.card.fsrsCardState,
        reps: reviewed.card.reps,
        lapses: reviewed.card.lapses,
      };
    },
  );
}
