import {
  parseSyncBootstrapPullResultResponse,
  parseSyncBootstrapPushResultResponse,
  parseSyncPullResultResponse,
  parseSyncPushResultResponse,
  parseSyncReviewHistoryImportResultResponse,
  parseSyncReviewHistoryPullResultResponse,
} from "../../apiContracts/sync";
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
  sessionRefusal?: Readonly<{
    recordRefusal: () => Promise<void>;
    prepareRetryOperations: () => Promise<ReadonlyArray<SyncPushOperation>>;
  }>,
): Promise<SyncPushResult | null> {
  const metadata = { installationId, platform, appVersion, deviceType: readBrowserDeviceType(), isAutomation: isAutomationRun };
  const sessionRefusalBody = sessionRefusal === undefined ? undefined : {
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
    }, allowAuthRecoveryWithTransientNetworkRetry, undefined, sessionRefusalBody);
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
      limit,
      includeMediaAssets,
    }),
    signal,
  }, allowAuthRecoveryWithTransientNetworkRetry), `POST /workspaces/${workspaceId}/sync/pull`, parseSyncPullResultResponse);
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
    }),
    signal,
  }, allowAuthRecoveryWithTransientNetworkRetry), `POST /workspaces/${workspaceId}/sync/bootstrap`, parseSyncBootstrapPullResultResponse);
}

export async function bootstrapPushSyncState(
  workspaceId: string,
  installationId: string,
  platform: "web",
  appVersion: string,
  entries: ReadonlyArray<SyncBootstrapEntry>,
  includeMediaAssets: boolean,
  signal: AbortSignal,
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
      entries,
      includeMediaAssets,
    }),
    signal,
  }, allowAuthRecovery), `POST /workspaces/${workspaceId}/sync/bootstrap`, parseSyncBootstrapPushResultResponse);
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
      reviewEvents,
    }),
    signal,
  }, allowAuthRecovery), `POST /workspaces/${workspaceId}/sync/review-history/import`, parseSyncReviewHistoryImportResultResponse);
}
