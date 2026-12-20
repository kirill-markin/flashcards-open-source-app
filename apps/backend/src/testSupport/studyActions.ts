import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { WorkspaceDatabaseScope } from "../database";
import { computeReviewSchedule, type ReviewRating } from "../scheduling";
import { defaultWorkspaceSchedulerConfig } from "../scheduling/workspaceConfig";
import { parseSyncPullInput, parseSyncPushInput, type SyncPushInput, type SyncPushOperation } from "../sync/contracts/input";
import type { SyncPushOperationResult } from "../sync/contracts/types";
import { processSyncPull } from "../sync/replication/hotPull";
import { processSyncPush } from "../sync/replication/push";
import type { StudyActionPayload, StudyPushOperation, StudySchedule } from "../sync/studyActions/contract";
import { createWorkspaceForUser } from "../workspaces";
import { withPostgresIntegrationFixture, type PostgresIntegrationFixture } from "./postgresIntegration";

export const newSchedule = {
  dueAt: null, reps: 0, lapses: 0, fsrsCardState: "new", fsrsStepIndex: null,
  fsrsStability: null, fsrsDifficulty: null, fsrsLastReviewedAt: null, fsrsScheduledDays: null,
} as const satisfies StudySchedule;

export function studyAction<P extends StudyActionPayload>(clientUpdatedAt: string, payload: P) {
  const operationId = randomUUID();
  return {
    entityType: "study_action", action: "append", entityId: operationId, operationId,
    clientUpdatedAt, dependsOnOperationId: null, payload,
  } as const;
}

export function review(cardId: string, at: string, rating: ReviewRating, beforeSchedule: StudySchedule) {
  const schedule = computeReviewSchedule({
    ...beforeSchedule, cardId,
    fsrsLastReviewedAt: beforeSchedule.fsrsLastReviewedAt === null ? null : new Date(beforeSchedule.fsrsLastReviewedAt),
  }, defaultWorkspaceSchedulerConfig, rating, new Date(at));
  if (schedule.fsrsCardState === "new") throw new Error("Expected a learned schedule");
  return studyAction(at, {
    version: 1, kind: "review_rating", cardId, filter: { kind: "allCards" }, maintenanceRevision: 0,
    rating, timeZone: "UTC", beforeSchedule,
    afterSchedule: {
      ...schedule, fsrsCardState: schedule.fsrsCardState,
      dueAt: schedule.dueAt.toISOString(), fsrsLastReviewedAt: schedule.fsrsLastReviewedAt.toISOString(),
    },
  });
}

export function practiceRating(cardId: string, at: string, rating: ReviewRating) {
  return studyAction(at, {
    version: 1, kind: "practice_rating", cardId, filter: { kind: "tags", tags: ["Travel"] },
    sessionId: randomUUID(), delaySeconds: 60, rating, timeZone: "UTC", shownEarly: true,
  });
}

export function undo(target: StudyPushOperation) {
  return {
    entityType: "study_undo", action: "append", entityId: target.operationId, operationId: randomUUID(),
    clientUpdatedAt: new Date().toISOString(), dependsOnOperationId: null,
    payload: { version: 1, targetActionId: target.operationId },
  } satisfies StudyPushOperation;
}

export function studyDevice() {
  return { installationId: randomUUID(), platform: "ios", isAutomation: true } as const;
}

type Device = ReturnType<typeof studyDevice>;

// Analytics stores UUID actors. Keep the fixture's original workspace for cross-scope references.
export async function withPushWorkspace(
  run: (scope: WorkspaceDatabaseScope, other: PostgresIntegrationFixture) => Promise<void>,
): Promise<void> {
  await withPostgresIntegrationFixture(async (other) => {
    const userId = randomUUID();
    const { workspaceId } = await createWorkspaceForUser(userId, "Offline review");
    try {
      await run({ userId, workspaceId }, other);
    } finally {
      await other.ownerPool.query("DELETE FROM analytics.product_events WHERE workspace_id = $1", [workspaceId]);
      await other.ownerPool.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [workspaceId]);
      await other.ownerPool.query("DELETE FROM sync.installations WHERE user_id IN ($1, $2)", [userId, other.userId]);
      await other.ownerPool.query("DELETE FROM org.user_settings WHERE user_id = $1", [userId]);
    }
  });
}

export async function push(
  scope: WorkspaceDatabaseScope,
  device: Omit<SyncPushInput, "operations">,
  operations: ReadonlyArray<SyncPushOperation>,
): Promise<ReadonlyArray<SyncPushOperationResult>> {
  const input = parseSyncPushInput({ ...device, operations });
  const result = await processSyncPush(scope.workspaceId, scope.userId, input);
  assert.deepEqual(Object.keys(result), ["operations"]);
  return result.operations;
}

export async function apply(scope: WorkspaceDatabaseScope, device: Device, operations: ReadonlyArray<SyncPushOperation>) {
  const results = await push(scope, device, operations);
  assert.deepEqual(results.map((result) => result.status), operations.map(() => "applied"), JSON.stringify(results));
  return results;
}

export async function pull(
  scope: WorkspaceDatabaseScope, device: Device, afterHotChangeId: number, afterCancellationSequenceId: number, limit: number,
) {
  const result = await processSyncPull(scope.workspaceId, scope.userId, parseSyncPullInput({
    ...device, afterHotChangeId, limit, includeReviewDeferrals: true,
    study: { version: 1, afterCancellationSequenceId },
  }));
  assert.ok(result.study);
  return { ...result, study: result.study };
}
