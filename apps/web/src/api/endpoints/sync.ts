import {
  parseSyncBootstrapPullResultResponse,
  parseSyncBootstrapPushResultResponse,
  parseSyncPullResultResponse,
  parseSyncPushResultResponse,
  parseSyncReviewHistoryImportResultResponse,
  parseSyncReviewHistoryPullResultResponse,
} from "../../apiContracts/sync";
import { bootstrapStudyBasis } from "../../localDb/sync/studySync";
import type { StudyPullRequest } from "../../types/studyActions";
import { isAutomationRun } from "../../automationRun";
import { readBrowserDeviceType } from "../../browserDevice";
import type {
  ReviewEvent,
  SyncBootstrapEntry,
  SyncBootstrapPullResult,
  SyncBootstrapPushResult,
  SyncPullResult,
  SyncPushOperation,
  SyncPushResult,
  SyncReviewHistoryImportResult,
  SyncReviewHistoryPullResult,
} from "../../types";
import { parseContractResponse } from "../transport/response";
import {
  allowAuthRecovery,
  allowAuthRecoveryWithTransientNetworkRetry,
  requestJson,
} from "../transport/transport";

class SyncPushBatchDiscardedError extends Error {}

export async function pushSyncOperations(
  workspaceId: string,
  installationId: string,
  platform: "web",
  appVersion: string,
  operations: ReadonlyArray<SyncPushOperation>,
  signal: AbortSignal,
  expectedUserId: string,
  sessionRefusal?: Readonly<{
    onDispatch: (attempt: number) => void;
    recordRefusal: () => Promise<void>;
    prepareRetryOperations: () => Promise<ReadonlyArray<SyncPushOperation>>;
  }>,
): Promise<SyncPushResult | null> {
  const metadata = { installationId, platform, appVersion, deviceType: readBrowserDeviceType(), isAutomation: isAutomationRun };
  const sessionRefusalBody = sessionRefusal === undefined ? undefined : {
    onDispatch: sessionRefusal.onDispatch,
    recordRefusal: sessionRefusal.recordRefusal,
    prepareRetryBody: async (): Promise<string> => {
      const eligibleOperations = await sessionRefusal.prepareRetryOperations();
      if (eligibleOperations.length === 0) {
        throw new SyncPushBatchDiscardedError("Guarded sync operations are no longer eligible");
      }
      return JSON.stringify({ ...metadata, operations: eligibleOperations });
    },
  };

  const path = `/workspaces/${workspaceId}/sync/push`;
  try {
    const response = await requestJson(path, {
      method: "POST",
      body: JSON.stringify({ ...metadata, operations }),
      signal,
    }, { ...allowAuthRecoveryWithTransientNetworkRetry, expectedUserId }, undefined, sessionRefusalBody);
    return parseContractResponse(response, `POST ${path}`, parseSyncPushResultResponse);
  } catch (error) {
    if (error instanceof SyncPushBatchDiscardedError) return null;
    throw error;
  }
}

export async function pullSyncChanges(
  workspaceId: string,
  installationId: string,
  platform: "web",
  appVersion: string,
  afterHotChangeId: number,
  limit: number,
  includeMediaAssets: boolean,
  signal: AbortSignal,
  expectedUserId: string,
  study?: StudyPullRequest,
): Promise<SyncPullResult> {
  return parseContractResponse(await requestJson(`/workspaces/${workspaceId}/sync/pull`, {
    method: "POST",
    body: JSON.stringify({
      installationId,
      platform,
      appVersion,
      deviceType: readBrowserDeviceType(),
      isAutomation: isAutomationRun,
      afterHotChangeId,
      study,
      limit,
      includeMediaAssets,
      includeReviewDeferrals: true,
    }),
    signal,
  }, { ...allowAuthRecoveryWithTransientNetworkRetry, expectedUserId }), `POST /workspaces/${workspaceId}/sync/pull`,
  (value, endpoint) => parseSyncPullResultResponse(value, endpoint, study === undefined ? undefined : { study, limit }));
}

export async function bootstrapPullSyncState(
  workspaceId: string,
  installationId: string,
  platform: "web",
  appVersion: string,
  cursor: string | null,
  limit: number,
  includeMediaAssets: boolean,
  signal: AbortSignal,
  expectedUserId: string,
  scope?: "reviewDeferralsOnly",
): Promise<SyncBootstrapPullResult> {
  return parseContractResponse(await requestJson(`/workspaces/${workspaceId}/sync/bootstrap`, {
    method: "POST",
    body: JSON.stringify({
      mode: "pull",
      installationId,
      platform,
      appVersion,
      deviceType: readBrowserDeviceType(),
      isAutomation: isAutomationRun,
      cursor,
      limit,
      includeMediaAssets,
      includeReviewDeferrals: true,
      ...(scope === "reviewDeferralsOnly" ? { reviewDeferralsOnly: true } : {}),
    }),
    signal,
  }, { ...allowAuthRecoveryWithTransientNetworkRetry, expectedUserId }), `POST /workspaces/${workspaceId}/sync/bootstrap`, parseSyncBootstrapPullResultResponse);
}

export async function bootstrapPushSyncState(
  workspaceId: string,
  installationId: string,
  platform: "web",
  appVersion: string,
  entries: ReadonlyArray<Exclude<SyncBootstrapEntry, { entityType: "review_deferral" }>>,
  includeMediaAssets: boolean,
  signal: AbortSignal,
  expectedUserId: string,
): Promise<SyncBootstrapPushResult> {
  return parseContractResponse(await requestJson(`/workspaces/${workspaceId}/sync/bootstrap`, {
    method: "POST",
    body: JSON.stringify({
      mode: "push",
      installationId,
      platform,
      appVersion,
      deviceType: readBrowserDeviceType(),
      isAutomation: isAutomationRun,
      entries: await bootstrapStudyBasis({ workspaceId, installationId, userId: expectedUserId, signal }, entries),
      includeMediaAssets,
    }),
    signal,
  }, { ...allowAuthRecovery, expectedUserId }), `POST /workspaces/${workspaceId}/sync/bootstrap`, parseSyncBootstrapPushResultResponse);
}

export async function pullReviewHistorySync(
  workspaceId: string,
  userId: string,
  installationId: string,
  platform: "web",
  appVersion: string,
  afterReviewSequenceId: number,
  afterPracticeSequenceId: number,
  limit: number,
  signal: AbortSignal,
): Promise<SyncReviewHistoryPullResult> {
  const path = `/workspaces/${workspaceId}/sync/review-history/pull`;
  const response = await requestJson(path, {
    method: "POST",
    body: JSON.stringify({
      installationId,
      platform,
      appVersion,
      deviceType: readBrowserDeviceType(),
      isAutomation: isAutomationRun,
      afterReviewSequenceId,
      afterPracticeSequenceId,
      limit,
    }),
    signal,
  }, { ...allowAuthRecoveryWithTransientNetworkRetry, expectedUserId: userId });
  return parseContractResponse(response, `POST ${path}`, parseSyncReviewHistoryPullResultResponse);
}

export async function importReviewHistorySync(
  workspaceId: string,
  installationId: string,
  platform: "web",
  appVersion: string,
  reviewEvents: ReadonlyArray<ReviewEvent>,
  signal: AbortSignal,
): Promise<SyncReviewHistoryImportResult> {
  return parseContractResponse(await requestJson(`/workspaces/${workspaceId}/sync/review-history/import`, {
    method: "POST",
    body: JSON.stringify({
      installationId,
      platform,
      appVersion,
      deviceType: readBrowserDeviceType(),
      isAutomation: isAutomationRun,
      reviewEvents: reviewEvents.filter((event) => !("provisionalStudy" in event && event.provisionalStudy === true)),
    }),
    signal,
  }, allowAuthRecovery), `POST /workspaces/${workspaceId}/sync/review-history/import`, parseSyncReviewHistoryImportResultResponse);
}
