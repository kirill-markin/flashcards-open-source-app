import { transactionWithWorkspaceScopeDeadline, type DatabaseExecutor } from "../../database";
import { getDatabaseErrorFields } from "../../database/transient";
// Report through `observability/runtime`, never through `observability/sentry`. This is the shared
// discipline for product analytics producers, spelled out at length in contentWrites.ts:
// `entrypoints/directImageIngestion/lambda.test.ts` walks the direct image ingestion Lambda's
// runtime import graph and fails the build if it reaches an `observability/sentry/capture`, `config`
// or `tracing` module. That graph already holds ./serverEvents.ts, which the drain below calls, so a
// producer that reaches for the Sentry barrel leaves the build one new import away from breaking,
// and checking for a module cycle is not the same check. It costs the handlers that do initialize
// Sentry nothing: `initializeBackendSentry` installs `captureBackendWarning` as the runtime sink, so
// the warning below is the same Sentry warning there and the same structured CloudWatch record in
// the lean handler.
import {
  addBackendRuntimeBreadcrumb,
  captureBackendRuntimeWarning,
  createBackendObservationScope,
} from "../../observability/runtime";
import type { WorkspaceReplicaActorKind } from "../../sync/identity/replica";
import type {
  ProductAnalyticsClientReportablePlatform,
  ProductAnalyticsDeviceType,
  ProductAnalyticsOsName,
  ProductAnalyticsPlatform,
  productAnalyticsEventCatalog,
} from "../catalog";
import { productAnalyticsMaxEventAgeMs } from "../validation";
import { drainAgentToolEffects, getAgentToolEffect, type AgentToolEffect } from "./agentToolCalls";
import type { PostCommitAnalyticsBudget } from "./postCommitBudget";
import {
  collectPostCommitFact,
  createPostCommitFactBuffer,
  emitPostCommitFactEvents,
  runTransactionWithPostCommitDrain,
  takePostCommitFacts,
  type PostCommitFactEmissionAbortedOutcome,
} from "./postCommitFactLifecycle";
import {
  toWorkspaceReplicaRowAttribution,
  type WorkspaceReplicaPlatformRow,
} from "./replicaPlatforms";
import {
  deriveServerDerivedProductAnalyticsEventId,
  type ServerDerivedProductAnalyticsEvent,
} from "./serverEvents";

// db/migrations/0001_initial_schema.sql declares content.review_events.rating as
// SMALLINT NOT NULL CHECK (rating BETWEEN 0 AND 3), and its column comment names the four values:
// 0 = again, 1 = hard, 2 = good, 3 = easy. The catalog takes the name rather than the integer,
// because a stored integer is unreadable in a query five months later. The index is always in range
// because the rating collected below is read back out of that column by the insert's RETURNING
// clause and never taken from a request body.
const reviewAnsweredRatingNames = ["again", "hard", "good", "easy"] as const;

type ReviewAnsweredSource =
  (typeof productAnalyticsEventCatalog)["review_answered"]["properties"]["source"]["values"][number];

// The channel a review came through, read from the replica's actor kind and never from its platform
// column. workspace_seed and workspace_reset are no channel a person reviews through, so they map to
// null and the row omits `source`, as it does for an actor kind this table does not know: a guess
// could never be corrected on an append-only table. Keyed by every WorkspaceReplicaActorKind, so a
// new actor kind does not compile until it is answered here.
const reviewAnsweredSourceByActorKind = {
  client_installation: "app",
  ai_chat: "ai_chat",
  agent_connection: "agent",
  workspace_seed: null,
  workspace_reset: null,
} as const satisfies Readonly<Record<WorkspaceReplicaActorKind, ReviewAnsweredSource | null>>;

function toReviewAnsweredSource(actorKind: string): ReviewAnsweredSource | null {
  return Object.hasOwn(reviewAnsweredSourceByActorKind, actorKind)
    ? reviewAnsweredSourceByActorKind[actorKind as WorkspaceReplicaActorKind]
    : null;
}

/**
 * The device an in-app chat run was started from, as its ai.chat_runs row stores it. A chat review
 * takes it from the run, because the ai_chat replica the review is written through names no device.
 */
export type AiChatRunClientDevice = Readonly<{
  platform: ProductAnalyticsClientReportablePlatform | null;
  osName: ProductAnalyticsOsName | null;
  deviceType: ProductAnalyticsDeviceType | null;
}>;

// What one drain resolved from a single replica row. A replica it did not resolve has no entry.
type ReviewAnswerReplicaAttribution = Readonly<{
  platform: ProductAnalyticsPlatform | null;
  osName: ProductAnalyticsOsName | null;
  deviceType: ProductAnalyticsDeviceType | null;
  source: ReviewAnsweredSource | null;
  // The installation behind the replica declared itself automation, so its answers are never
  // reported. This is read back from sync.installations on every drain rather than taken from the
  // request, which is what makes it hold for the synced review of an installation whose own request
  // said nothing - the shape of every server-derived review_answered.
  isAutomation: boolean;
}>;

/**
 * Where the reviewed_at_server stored with this review came from, named by the caller because only
 * the caller knows.
 *
 * content.review_events.reviewed_at_server is not a moment the backend observed on every path. The
 * direct review and the sync push stamp it with `new Date()` in the request that stores the row, so
 * those two are server clock readings. The review history import takes it from the request body
 * instead: `reviewEventImportPayloadSchema` (apps/backend/src/sync/contracts/input.ts) accepts any
 * RFC 3339 instant with no bound of any kind, reviewHistory.ts forwards it verbatim, the insert
 * stores it through COALESCE($8, now()), and RETURNING hands the client's own value straight back to
 * this producer.
 *
 * The value carries no evidence of its own origin, so this is a required argument rather than
 * something derived from it. Bounding one client timestamp against another bounds nothing: iOS
 * builds reviewed_at_client and reviewed_at_server from the same device clock, so a device whose
 * clock is wrong ships a self-consistent pair, and an entire imported history would be filed on an
 * arbitrary past day, permanently, on an append-only table. `client_supplied` therefore drops the
 * claimed value and anchors on a clock this invocation read itself.
 *
 * The guest merge is neither of those. It copies the column out of the guest workspace's own
 * content.review_events rows, and reading a value back out of our own table is not the same as the
 * backend having stamped it: the import route above accepts guest transport (it refuses only *web*
 * guests, apps/backend/src/routes/sync/guestPlatform.ts), and the iOS guest cloud bootstrap uses it
 * whenever local review events exist, so a guest workspace really can hold rows whose
 * reviewed_at_server is a device claim. `stored_unverified` names exactly that: legitimately old, and
 * therefore never pulled forward to merge day, but bounded above by a clock this invocation reads so
 * a claimed future instant cannot place a row on a day that has not happened.
 *
 * `server_stamped` stays for the two paths that did the stamping in the request at hand, where the
 * value is a reading by construction and needs no bound.
 */
export type ReviewAnsweredServerAnchor = "server_stamped" | "stored_unverified" | "client_supplied";

/**
 * One graded answer that a product transaction appended to content.review_events.
 *
 * Every field is read back from the inserted row rather than from the request that carried it, so
 * what is reported is what the workspace actually kept.
 */
export type ReviewAnswer = Readonly<{
  reviewEventId: string;
  workspaceId: string;
  // content.review_events.replica_id as stored, which is the one thing on the row that can name the
  // device the answer was given on. It is carried as the id rather than as a platform because the
  // replica row lives in another table: resolving it is one lookup for a whole drain instead of one
  // per answer on the review write. See resolveReviewAnswerReplicas.
  replicaId: string;
  // security.current_user_id(), which is the identity every statement of the review write already
  // runs as.
  reviewedByUserId: string;
  // content.review_events.rating as stored, 0..3.
  rating: number;
  reviewedAtClient: string;
  reviewedAtServer: string;
  serverAnchor: ReviewAnsweredServerAnchor;
}>;

// Reporting inline would hold the product's hottest write path across a second database transaction
// per answer, and a failed sync push, history import or guest merge could leave analytics rows for a
// product transaction that rolled back. The shared lifecycle waits for the commit before draining.
type CollectedReviewAnswer = ReviewAnswer & Readonly<{ toolEffect: AgentToolEffect | null }>;
const collectedReviewAnswers = createPostCommitFactBuffer<CollectedReviewAnswer>();

/**
 * Records that this transaction appended one review event, to be reported once it commits.
 *
 * Called only from the branch of appendReviewEventSnapshotInExecutor where the
 * `ON CONFLICT DO NOTHING ... RETURNING` insert returned a row. That is the single replay gate this
 * producer has, and it adds none of its own. It covers the two paths differently. A retried sync
 * push re-sends the same review_event_id into the same workspace, so the row conflicts, no row is
 * returned and nothing reaches here at all. The guest merge does reach here for every review it
 * carries: mergeGuestWorkspaceIntoTargetInExecutor deletes the guest workspace's content before
 * re-inserting it into the target precisely so the global review_event_id is free again, so the
 * insert genuinely inserts and RETURNING hands back a row. What dedupes that path is the second
 * gate instead - the event id derived below from the review event id alone, which the guest's own
 * write already used, so the writer conflicts on event_id and stores nothing a second time.
 *
 * The answers only reach analytics through a transaction opened by
 * runTransactionReportingReviewAnswers. A transaction opened any other way collects them and drops
 * them with its executor, silently. Nothing warns about that, and nothing could: at this point the
 * drain has not run, and no state here can distinguish a transaction that will be drained from one
 * that will not, so there is no moment at which a warning would know it had something to report.
 * What makes the drop safe rather than merely quiet is that it is only ever a drop - the buffer dies
 * with the per-transaction executor and no wrong row can be written - and that the required
 * serverAnchor argument on appendReviewEventSnapshotInExecutor puts a compile-time stop in front of
 * any new caller, which is where a fifth review write path is caught.
 */
export function collectReviewAnswer(executor: DatabaseExecutor, answer: ReviewAnswer): void {
  collectPostCommitFact(collectedReviewAnswers, executor, { ...answer, toolEffect: getAgentToolEffect() });
}

/**
 * The moment the backend observed this review, which is what the device clock is corrected against.
 *
 * A `client_supplied` anchor is discarded outright rather than clamped: the only bound a claimed
 * value can be given is a clock the backend read itself, and this drain's clock is exactly that.
 * A `server_stamped` anchor is used as stored, however old, because it already is such a reading.
 *
 * A `stored_unverified` anchor is used as stored too, but never past this drain's clock. That is a
 * ceiling and deliberately not a floor: the dangerous direction is a claimed instant in the future,
 * which would file a permanent row on a day that has not happened and corrupt "today" for every
 * chart reading this table, while an old value is what a guest who studied offline for months
 * actually has and flooring it would collapse that history onto merge day. What the ceiling does not
 * fix is a device clock that ran *behind*, which can still file a merged row earlier than it
 * happened. That is a property of the value the import route already stored, not something this
 * producer introduces, and repairing it belongs to a backfill that reads the rows offline.
 */
function resolveReviewAnsweredServerAnchor(answer: ReviewAnswer, recordedAt: Date): Date {
  if (answer.serverAnchor === "client_supplied") {
    return recordedAt;
  }

  const reviewedAtServerMs = new Date(answer.reviewedAtServer).getTime();
  if (Number.isNaN(reviewedAtServerMs)) {
    return recordedAt;
  }

  if (answer.serverAnchor === "stored_unverified" && reviewedAtServerMs > recordedAt.getTime()) {
    return recordedAt;
  }

  return new Date(reviewedAtServerMs);
}

/**
 * The moment the person answered, corrected for the device clock that reported it.
 *
 * content.review_events.reviewed_at_client carries no constraint of any kind and an offline-first
 * review can legitimately be days older than the sync that carried it, so the value is kept only
 * where it is plausible: within the same 30-day window the live client ingest accepts, and never
 * after the anchor. Outside it the anchor is used instead, which is the same rule the content
 * writes producer applies to client_updated_at.
 *
 * A value outside the window is dropped rather than pulled to the nearest edge, because an edge
 * value still claims a day the answer did not happen on.
 *
 * What this costs is worth naming: on the review history import the anchor is this drain's own
 * clock, so a genuinely old imported history collapses onto the day it was imported. That is the
 * price of an anchor no client can move, and reconstructing history for real belongs to a backfill,
 * which reads the same rows offline with no request clock to defend.
 */
function resolveReviewAnsweredOccurredAt(reviewedAtClient: string, serverAnchor: Date): Date {
  const reviewedAtClientMs = new Date(reviewedAtClient).getTime();
  if (Number.isNaN(reviewedAtClientMs)) {
    return serverAnchor;
  }

  if (reviewedAtClientMs > serverAnchor.getTime()) {
    return serverAnchor;
  }

  if (reviewedAtClientMs < serverAnchor.getTime() - productAnalyticsMaxEventAgeMs) {
    return serverAnchor;
  }

  return new Date(reviewedAtClientMs);
}

// The most one drain may spend resolving its replicas, including the product connection it checks
// out to do it.
//
// The read is a single primary-key lookup on a handful of ids, so nothing healthy approaches this;
// it is a ceiling for a degraded pool. It sits below the ~4s per-operation figure
// PostCommitAnalyticsBudget derives its tail from, so gating this read on the same budget as a chunk
// leaves the guaranteed tail exactly where ./postCommitBudget.ts states it, rather than adding the
// main pool's own 5s checkout timeout and an unbounded statement on top of it.
const reviewAnswerPlatformResolutionTimeoutMs = 2_000;

/**
 * Resolves the replicas of one drain to the platform and the source each of their reviews was
 * answered through.
 *
 * An ai_chat replica's platform column describes no device, so its reviews take aiChatClient
 * instead, which only the opener of the transaction can name: the device an in-app chat run was
 * started from when that run's review write opened it, and null otherwise.
 *
 * One query for the whole drain, after the product transaction committed. That is what makes the
 * derivation affordable at all: the answers were collected per transaction, so the review write
 * itself pays nothing for this, and a batch of any size - a sync push, a whole-history import, a
 * guest merge - resolves through the same single indexed lookup rather than one query per review.
 *
 * The read is scoped with the first answer's own identity and workspace, which is the scope the
 * review write ran under and the only one the RLS policy on sync.workspace_replicas admits
 * (workspace_replicas_scoped_select_runtime: the request-scoped workspace must match the row's and
 * the row's user_id must be the request's). Every path that reaches this producer writes its reviews
 * into one workspace as one identity, so that scope covers the whole drain; were that ever to stop
 * being true, the same policy would filter the answers that no longer belong to it and they would be
 * filed with a null platform rather than with another workspace's.
 *
 * Best effort, and it must be: the reviews are committed and this producer may not raise into a
 * caller whose transaction is already closed. A read that fails, a budget that is already spent, a
 * replica the scoped read does not reach - each leaves its answers out of the map, and out of a
 * per-platform breakdown, rather than guessing at a platform the append-only table could never be
 * corrected of.
 */
async function resolveReviewAnswerReplicas(
  answers: ReadonlyArray<ReviewAnswer>,
  budget: PostCommitAnalyticsBudget,
  aiChatClient: AiChatRunClientDevice | null,
): Promise<ReadonlyMap<string, ReviewAnswerReplicaAttribution>> {
  const attributionByReplicaId = new Map<string, ReviewAnswerReplicaAttribution>();
  const scopingAnswer = answers[0];
  // The budget is checked here for the same reason a chunk checks it: this runs after COMMIT on the
  // request's own clock. A drain that finds it spent resolves nothing and the loop below then stops
  // on the same check, so the request pays for neither.
  if (scopingAnswer === undefined || !budget.hasTimeForAnotherOperation()) {
    return attributionByReplicaId;
  }

  const replicaIds = [...new Set(answers.map((answer) => answer.replicaId))];
  const resolutionScope = createBackendObservationScope(
    "backend-api",
    null,
    null,
    null,
    scopingAnswer.reviewedByUserId,
    scopingAnswer.workspaceId,
    null,
    null,
    null,
    null,
    null,
  );
  try {
    const replicas = await transactionWithWorkspaceScopeDeadline(
      { userId: scopingAnswer.reviewedByUserId, workspaceId: scopingAnswer.workspaceId },
      Date.now() + reviewAnswerPlatformResolutionTimeoutMs,
      async (executor) => {
        const result = await executor.query<WorkspaceReplicaPlatformRow>(
          [
            // The automation marker lives on the installation rather than on the replica, so it is
            // joined rather than selected: sync.installations is the row the client declared it on and
            // the only place it is ever stored. A replica with no installation behind it - every actor
            // kind but client_installation - joins to no row and is no automation.
            "SELECT replicas.replica_id, replicas.actor_kind, replicas.platform,",
            "installations.os_name, installations.device_type,",
            "COALESCE(installations.is_automation, FALSE) AS is_automation",
            "FROM sync.workspace_replicas AS replicas",
            "LEFT JOIN sync.installations AS installations",
            "ON installations.installation_id = replicas.installation_id",
            "WHERE replicas.replica_id = ANY($1::uuid[])",
          ].join(" "),
          [replicaIds],
        );
        return result.rows;
      },
    );
    if (replicas.length < replicaIds.length) {
      // The read succeeded without matching every replica it asked about, so nothing throws and the
      // answers behind the missing rows go on to be stored with a null platform. replicaIds is
      // deduplicated and replica_id is the primary key of sync.workspace_replicas, so the read can
      // only come back short, never long, and the shortfall is exactly what is reported here.
      //
      // Guarded on the shortfall rather than on a zero-row read, because a partial one is the same
      // fault seen through fewer answers and is the harder of the two to notice: the reviews it
      // silences arrive mixed in with resolved ones, so the per-platform chart stays lit and only
      // undercounts. Nothing here makes it ordinary either. content.review_events.replica_id
      // references sync.workspace_replicas (db/migrations/0037_workspace_delete_schema_cleanup.sql),
      // so the row cannot have been deleted while the review naming it exists - what a missing row
      // means is that this scoped read no longer reaches it. The policy admits a row only where the
      // request's workspace scope reaches it and its user_id is the request's own
      // (workspace_replicas_scoped_select_runtime,
      // db/migrations/0035_sync_installations_and_workspace_replicas.sql), and that user_id is
      // rewritten to the registering identity every time a replica re-registers
      // (apps/backend/src/sync/identity/replica.ts), so one replica can drop out of a read the rest
      // of the drain sails through.
      //
      // The zero-row case is the same record with matchedReplicaCount at 0, not a second action: it
      // is this fault reaching every replica of the drain at once, and reading "0 of 4" and "3 of 4"
      // off one record is what makes the difference between them visible.
      captureBackendRuntimeWarning({
        action: "product_analytics_review_answered_platform_resolution_incomplete",
        scope: resolutionScope,
        details: {
          replicaIdCount: replicaIds.length,
          matchedReplicaCount: replicas.length,
          answerCount: answers.length,
        },
      });
    }
    for (const replica of replicas) {
      const attribution = toWorkspaceReplicaRowAttribution(replica);
      const isAiChat = replica.actor_kind === "ai_chat";
      attributionByReplicaId.set(replica.replica_id, {
        platform: isAiChat ? (aiChatClient?.platform ?? null) : attribution.platform,
        osName: isAiChat ? (aiChatClient?.osName ?? null) : attribution.osName,
        deviceType: isAiChat ? (aiChatClient?.deviceType ?? null) : attribution.deviceType,
        source: toReviewAnsweredSource(replica.actor_kind),
        isAutomation: attribution.isAutomation,
      });
    }
  } catch (error) {
    // Reported rather than swallowed. The events themselves are unaffected and still worth storing,
    // so nothing here stops the drain - but a resolution that fails for every drain is otherwise
    // invisible, because the rows keep arriving and only the platform quietly stops being on them.
    const errorDetails = getDatabaseErrorFields(error);
    captureBackendRuntimeWarning({
      action: "product_analytics_review_answered_platform_resolution_failed",
      scope: resolutionScope,
      details: {
        replicaIdCount: replicaIds.length,
        answerCount: answers.length,
        sqlState: errorDetails.sqlState,
        errorClass: errorDetails.errorClass,
        errorMessage: errorDetails.errorMessage,
      },
    });
  }

  return attributionByReplicaId;
}

function toReviewAnsweredEvent(
  answer: CollectedReviewAnswer,
  recordedAt: Date,
  platform: ProductAnalyticsPlatform | null,
  osName: ProductAnalyticsOsName | null,
  deviceType: ProductAnalyticsDeviceType | null,
  source: ReviewAnsweredSource | null,
): ServerDerivedProductAnalyticsEvent {
  const serverAnchor = resolveReviewAnsweredServerAnchor(answer, recordedAt);
  return {
    // Keyed on the review event id alone. There is only ever one answer per review event, so every
    // path that can reach this producer again for the same one derives the same id and conflicts on
    // event_id in the writer instead of counting a second answer: a retried sync push re-sends the
    // same review_event_id, and the guest merge re-inserts the guest's row into the target workspace
    // under that same id.
    eventId: deriveServerDerivedProductAnalyticsEventId("review_answered", [answer.reviewEventId]),
    eventName: "review_answered",
    requestId: answer.toolEffect?.requestId ?? null,
    occurredAt: resolveReviewAnsweredOccurredAt(answer.reviewedAtClient, serverAnchor),
    // When the backend learned of the answer, kept apart from occurredAt so the device skew and the
    // offline interval stay recoverable as the difference between the two - which is the whole
    // reason a review answered offline is worth reporting at its own moment. For a guest merge this
    // is the reviewed_at_server the guest's workspace already carried, which is genuinely when the
    // backend received it and not the day the person signed in - except where that stored value
    // claimed a future instant, which the anchor above replaces with this drain's own clock.
    serverReceivedAt: serverAnchor,
    // The identity the review write ran as, resolved by that write and not looked up again here.
    //
    // It is written into both identity columns. For a guest that is exactly what a guest-transport
    // ingest request stores, and it is what lets a guest's reviews follow the account afterwards:
    // analytics.product_events_resolved reads the guest upgrade link through subject_user_id, so
    // without it every review answered before signing up would stay stranded on the guest identity.
    // For an account this names the authoritative user id where the ingest route would carry the
    // Cognito subject, which is a deliberate divergence shared with the content writes producer:
    // the only link keyed on subject_user_id is a guest upgrade, and no account's authoritative id
    // is ever a merged-away guest user id, so no attribution changes. A query that reads this column
    // as a Cognito subject, or that treats subject_user_id <> user_id as "this row came from a
    // mapped account", silently excludes every review_answered row.
    userId: answer.reviewedByUserId,
    subjectUserId: answer.reviewedByUserId,
    guestSessionId: answer.toolEffect?.guestSessionId ?? null,
    workspaceId: answer.workspaceId,
    anonymousId: null,
    // Derived from sync.workspace_replicas for the replica that recorded the review and resolved
    // once for the whole drain by resolveReviewAnswerReplicas.
    //
    // The column may never be read without actor_kind on the same row. That is what the resolution
    // keeps rather than what it works around - it selects both columns on one row and reads
    // platform only for a client_installation on ios, android or web, so the workspace_seed and
    // workspace_reset replicas storing 'system' arrive here as null, an agent_connection replica
    // resolves to agent from its actor kind instead of from that column, and the ai_chat replica
    // storing a hardcoded 'web' that describes no device arrives as the device its chat run was
    // started from, or as null where the transaction's opener named none.
    //
    // One query per review on the product's hottest write path is not affordable, but that is what
    // reading the replica inline would have cost, and this producer does not emit inline: answers
    // are collected per transaction and drained after COMMIT, so a whole drain's platforms cost
    // one indexed lookup that the review write never waits for.
    //
    // Null stays the answer for everything else - a replica the guard turns down, a replica the
    // scoped read did not reach, a resolution the drain could not make - because a guess would file
    // the review under a platform it never had, permanently, on an append-only table, while null
    // only leaves it out of a per-platform breakdown.
    platform,
    // The stored device facts of the same source as platform, under the same rule: the
    // installation behind a client_installation replica, or the chat run for an ai_chat one.
    osName,
    deviceType,
    properties: {
      rating: reviewAnsweredRatingNames[answer.rating],
      ...(source === null ? {} : { source }),
    },
    // Provenance about how a row was produced belongs to the backfill that reconstructs history. An
    // answer observed as it happens has none.
    details: null,
  };
}

/**
 * Names the answers the drain gave up on, so an aborted drain is legible rather than silent.
 *
 * The reason says which of the two stop rules fired, because they call for opposite responses:
 * "writer_refused" means the analytics writer turned a chunk down and is degraded or down, while
 * "budget_exhausted" means every chunk it answered was stored and the request's post-commit
 * analytics clock ran out. That clock is shared with every other analytics stage of the request, so
 * a "budget_exhausted" stop here does not have to mean this drain was the large one: on a sync push
 * or a guest upgrade the content writes drain runs first and can spend it. Only "writer_refused"
 * has a paired product_analytics_server_event_write_failed carrying the error, and only it reports a
 * non-zero failedEventCount.
 *
 * The skip guard only ever fires for a refusal: a budget stop is decided before an unreached chunk,
 * so it always has something to name. A refusal of the last chunk abandoned nothing, and the write
 * failure that chunk already raised is the whole story, so a single review - which is what
 * submitReview always drains - still produces exactly one warning for one refusal.
 */
function reportAbandonedReviewAnswers(
  abandoned: PostCommitFactEmissionAbortedOutcome & Readonly<{
    reviewedByUserId: string | null;
    workspaceId: string | null;
  }>,
): void {
  if (abandoned.skippedEventCount <= 0) {
    return;
  }

  captureBackendRuntimeWarning({
    action: "product_analytics_review_answered_drain_aborted",
    scope: createBackendObservationScope(
      "backend-api",
      null,
      null,
      null,
      abandoned.reviewedByUserId,
      abandoned.workspaceId,
      null,
      null,
      null,
      null,
      null,
    ),
    details: {
      reason: abandoned.reason,
      storedEventCount: abandoned.storedEventCount,
      failedEventCount: abandoned.failedEventCount,
      skippedEventCount: abandoned.skippedEventCount,
    },
  });
}

/**
 * Keeps only the answers of replicas that may be reported at all.
 *
 * An installation that declared itself automation produces no product analytics, and its answers are
 * dropped whole rather than stored with a null platform: the marker says the actor is not a person,
 * not that the device is unknown. This is the rule that reaches the review_answered rows a synthetic
 * run produces without sending a single client event, because the backend derives them from the
 * reviews that run synced. A replica the resolution did not reach carries no marker either way and
 * is reported as it always was.
 *
 * The drop is recorded rather than silent, so a run that produces nothing is legible as this rule
 * firing instead of as a producer that stopped working.
 */
function dropAutomationReviewAnswers(
  answers: ReadonlyArray<CollectedReviewAnswer>,
  attributionByReplicaId: ReadonlyMap<string, ReviewAnswerReplicaAttribution>,
): ReadonlyArray<CollectedReviewAnswer> {
  const reportable = answers.filter(
    (answer) => attributionByReplicaId.get(answer.replicaId)?.isAutomation !== true,
  );
  const suppressed = answers.length - reportable.length;
  if (suppressed === 0) {
    return reportable;
  }

  addBackendRuntimeBreadcrumb({
    action: "product_analytics_review_answered_automation_suppressed",
    scope: createBackendObservationScope(
      "backend-api",
      null,
      null,
      null,
      answers[0]?.reviewedByUserId ?? null,
      answers[0]?.workspaceId ?? null,
      null,
      null,
      null,
      null,
      null,
    ),
    details: {
      factCount: answers.length,
      suppressedFactCount: suppressed,
    },
  });

  return reportable;
}

/**
 * Reports one committed transaction's answers after resolving its replica platforms. Review history
 * imports, sync pushes and guest merges are unbounded by an analytics batch size, so the shared
 * lifecycle bounds and partitions their sequential writer work. The platform lookup is released
 * before emission starts, so a drain still holds at most one database connection at once.
 */
async function emitCollectedReviewAnswers(
  executor: DatabaseExecutor,
  budget: PostCommitAnalyticsBudget,
  aiChatClient: AiChatRunClientDevice | null,
): Promise<void> {
  const collected = takePostCommitFacts(collectedReviewAnswers, executor);
  if (collected === undefined) {
    return;
  }

  // The server clock every anchor of this drain is resolved against: it replaces a client_supplied
  // value outright and caps a stored_unverified one. The drain's stop clock is no longer read here:
  // it belongs to the request rather than to this drain, so it is the budget's.
  const recordedAt = new Date();
  // One read of the product database for the whole drain, before the first chunk and after the
  // commit that released this transaction's connection. Answers whose replica it does not resolve
  // keep the null platform they always had; nothing here can fail the drain.
  const attributionByReplicaId = await resolveReviewAnswerReplicas(
    collected,
    budget,
    aiChatClient,
  );
  const reportable = dropAutomationReviewAnswers(collected, attributionByReplicaId);
  if (reportable.length === 0) {
    return;
  }

  const outcome = await emitPostCommitFactEvents(
    reportable,
    budget,
    (answer) => {
      const attribution = attributionByReplicaId.get(answer.replicaId);
      return toReviewAnsweredEvent(
        answer,
        recordedAt,
        attribution?.platform ?? null,
        attribution?.osName ?? null,
        attribution?.deviceType ?? null,
        attribution?.source ?? null,
      );
    },
  );
  if (outcome.status === "aborted") {
    const firstUnstored = reportable[outcome.storedEventCount];
    reportAbandonedReviewAnswers({
      ...outcome,
      // For either stop this is the first event not stored, and for a refusal it is also the event
      // named by the writer's failure warning.
      reviewedByUserId: firstUnstored?.reviewedByUserId ?? null,
      workspaceId: firstUnstored?.workspaceId ?? null,
    });
  }
}

// Exported because it appears in the wrapper signature; callers do not have to name it.
export type CommittedReviewTransaction<Result> = Readonly<{
  executor: DatabaseExecutor;
  result: Result;
}>;

/**
 * Opens one product transaction through the caller's own opener and reports the review events it
 * appended.
 *
 * Every transaction that can reach appendReviewEventSnapshotInExecutor must be opened through this,
 * otherwise its answers are collected and then dropped. The opener is injected rather than chosen
 * here because the four review write paths do not share one: a direct review and a review history
 * import open a plain workspace-scoped transaction, a sync push opens the content writes wrapper,
 * and the guest upgrade opens the privileged one. Opening it here rather than trusting a callback to
 * have opened it is what makes the drain provably post-commit - the transaction returns only after
 * its COMMIT succeeded, so a transaction that threw never reaches the drain and its buffer is
 * dropped with its executor.
 *
 * Where the opener is a content writes wrapper, that wrapper's own drain runs inside
 * openTransaction and therefore strictly before this one. The shared lifecycle's no-rejection
 * contract keeps the later answer drain reachable after the product transaction has committed.
 *
 * budget is the post-commit analytics clock the whole request shares, so that this drain, the
 * content writes drain nested inside openTransaction, and anything the caller reports after this
 * returns are bounded together rather than each on its own. It is required rather than optional
 * because two of the four review write paths already run other post-commit stages, and there are
 * only four call sites: making each one name the request's own clock is cheaper than leaving a
 * default that a fifth path could quietly inherit and re-break the bound with.
 *
 * aiChatClient is the device stored on the in-app chat run whose review write opens this
 * transaction, and null from every other opener.
 */
export async function runTransactionReportingReviewAnswers<Result>(
  budget: PostCommitAnalyticsBudget,
  aiChatClient: AiChatRunClientDevice | null,
  openTransaction: (
    body: (executor: DatabaseExecutor) => Promise<CommittedReviewTransaction<Result>>,
  ) => Promise<CommittedReviewTransaction<Result>>,
  body: (executor: DatabaseExecutor) => Promise<Result>,
): Promise<Result> {
  return runTransactionWithPostCommitDrain(
    openTransaction,
    body,
    (committed) => drainAgentToolEffects(budget, (sharedBudget) =>
      emitCollectedReviewAnswers(committed.executor, sharedBudget, aiChatClient)),
  );
}
