import type { DatabaseExecutor, WorkspaceDatabaseScope } from "../../database";
import { sanitizeBackendTelemetryValue } from "../../observability/sanitizer";
import type { PracticeAnswerInput } from "../../sync/contracts/input";
import { productAnalyticsReviewRatings } from "../catalog";
import { productAnalyticsMaxEventAgeMs } from "../validation";
import { getDeclaredReplicaAttribution } from "./contentWrites";
import type { PostCommitAnalyticsBudget } from "./postCommitBudget";
import {
  collectPostCommitFact,
  createPostCommitFactBuffer,
  emitPostCommitFactEvents,
  takePostCommitFacts,
} from "./postCommitFactLifecycle";
import type { WorkspaceReplicaAttribution } from "./replicaPlatforms";
import { deriveServerDerivedProductAnalyticsEventId, type ServerDerivedProductAnalyticsEvent } from "./serverEvents";

type PracticeAnswerFact = Readonly<{
  replicaId: string;
  attribution: WorkspaceReplicaAttribution | undefined;
  answer: PracticeAnswerInput;
  answeredAtServer: string;
}>;

const collectedPracticeAnswers = createPostCommitFactBuffer<PracticeAnswerFact>();

export function collectPracticeAnswer(
  executor: DatabaseExecutor,
  replicaId: string,
  answer: PracticeAnswerInput,
  answeredAtServer: string,
): void {
  // The installation can be reassigned before this transaction's post-commit drain.
  const attribution = getDeclaredReplicaAttribution(executor, replicaId);
  collectPostCommitFact(collectedPracticeAnswers, executor, { replicaId, attribution, answer, answeredAtServer });
}

function toPracticeAnsweredEvent(
  { answer, answeredAtServer }: PracticeAnswerFact,
  { userId, workspaceId }: WorkspaceDatabaseScope,
  { platform, osName, deviceType }: WorkspaceReplicaAttribution,
): ServerDerivedProductAnalyticsEvent {
  const serverReceivedAt = new Date(answeredAtServer);
  const answeredAt = new Date(answer.answeredAtClient);
  const ageMs = serverReceivedAt.getTime() - answeredAt.getTime();
  return {
    eventId: deriveServerDerivedProductAnalyticsEventId("practice_answered", [answer.attemptId.toLowerCase()]),
    eventName: "practice_answered",
    occurredAt: ageMs >= 0 && ageMs <= productAnalyticsMaxEventAgeMs ? answeredAt : serverReceivedAt,
    serverReceivedAt,
    userId,
    subjectUserId: userId,
    guestSessionId: null,
    workspaceId,
    anonymousId: null,
    platform,
    osName,
    deviceType,
    properties: {
      rating: productAnalyticsReviewRatings[answer.rating],
      delay_seconds: answer.delaySeconds,
      shown_early: answer.shownEarly,
    },
    details: null,
  };
}

export async function emitCollectedPracticeAnswers(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  budget: PostCommitAnalyticsBudget,
): Promise<void> {
  const facts = takePostCommitFacts(collectedPracticeAnswers, executor);
  if (facts === undefined) return;

  const observation = { domain: "backend", service: "backend-api", ...scope };
  const { replicaId, attribution } = facts[0];
  if (attribution === undefined) {
    console.warn(sanitizeBackendTelemetryValue({
      ...observation,
      action: "product_analytics_practice_answered_platform_resolution_failed",
      replicaId, skippedEventCount: facts.length,
    }));
    return;
  }
  if (attribution.isAutomation) {
    console.info(sanitizeBackendTelemetryValue({
      ...observation,
      action: "product_analytics_practice_answered_automation_suppressed",
      factCount: facts.length, suppressedFactCount: facts.length,
    }));
    return;
  }

  const outcome = await emitPostCommitFactEvents(facts, budget, (fact) =>
    toPracticeAnsweredEvent(fact, scope, attribution));
  if (outcome.status === "aborted" && outcome.skippedEventCount > 0) {
    console.warn(sanitizeBackendTelemetryValue({
      ...observation,
      action: "product_analytics_practice_answered_drain_aborted",
      ...outcome,
    }));
  }
}
