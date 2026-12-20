import { ApiContractError } from "../../apiContracts/core";
import {
  parseProgressLeaderboardProfileResponse,
  parseProgressLeaderboardResponse,
  parseProgressReviewScheduleResponse,
  parseProgressSeriesResponse,
  parseProgressStreakLeaderboardResponse,
  parseProgressSummaryResponse,
} from "../../apiContracts/progress";
import type {
  ProgressLeaderboard,
  ProgressLeaderboardProfile,
  ProgressReviewSchedule,
  ProgressReviewScheduleInput,
  ProgressSeries,
  ProgressSeriesInput,
  ProgressStreakLeaderboard,
  ProgressSummaryInput,
  ProgressSummaryPayload,
} from "../../types";
import { parseContractResponse, type ParsedResponsePayload } from "../transport/response";
import {
  allowAuthRecoveryWithTransientNetworkRetry,
  bindSessionIdentitySignal,
  readAccountSession,
  requestJson,
  type RequestOptions,
} from "../transport/transport";
import { ApiError } from "../transport/errors";
import { SyncCacheOwnerChangedError } from "../../localDb/sync/cloudSettings";

type ProgressRequestOwner = Readonly<{
  userId: string;
  canonicalAccountId: string;
  signal: AbortSignal;
  requireCurrent: () => Promise<void>;
}>;

async function requestPrivateProgress(
  owner: ProgressRequestOwner | undefined,
  request: (init: RequestInit, options: RequestOptions) => Promise<ParsedResponsePayload>,
): Promise<ParsedResponsePayload> {
  if (owner === undefined) return request({ method: "GET" }, allowAuthRecoveryWithTransientNetworkRetry);
  const binding = bindSessionIdentitySignal(owner.signal);
  try {
    const report = await request({ method: "GET", signal: binding.signal }, {
      ...allowAuthRecoveryWithTransientNetworkRetry, expectedUserId: owner.userId, beforeSend: owner.requireCurrent,
    });
    // These GETs return no user ID. Another tab can replace the cookie without updating this tab's session.
    const session = await readAccountSession(owner.userId, binding.signal).catch((error: unknown) => {
      if (binding.signal.aborted || error instanceof ApiError) throw error;
      throw new SyncCacheOwnerChangedError("Cannot verify the account for this progress report. Reload the page.", { cause: error });
    });
    binding.signal.throwIfAborted();
    if ((session.canonicalAccountId ?? session.userId) !== owner.canonicalAccountId) {
      throw new SyncCacheOwnerChangedError("The account changed during the progress request. Reload the page.");
    }
    return report;
  } finally {
    binding.dispose();
  }
}

export async function loadProgressSummary(
  input: ProgressSummaryInput,
  owner?: ProgressRequestOwner,
): Promise<ProgressSummaryPayload> {
  const searchParams = new URLSearchParams({
    timeZone: input.timeZone,
  });

  return parseContractResponse(
    await requestPrivateProgress(owner, (init, options) =>
      requestJson(`/me/progress/summary?${searchParams.toString()}`, init, options)),
    "GET /me/progress/summary",
    parseProgressSummaryResponse,
  );
}

export async function loadProgressSeries(
  input: ProgressSeriesInput,
  owner?: ProgressRequestOwner,
): Promise<ProgressSeries> {
  const searchParams = new URLSearchParams({
    timeZone: input.timeZone,
    from: input.from,
    to: input.to,
  });

  return parseContractResponse(
    await requestPrivateProgress(owner, (init, options) =>
      requestJson(`/me/progress/series?${searchParams.toString()}`, init, options)),
    "GET /me/progress/series",
    parseProgressSeriesResponse,
  );
}

export async function loadProgressLeaderboard(owner?: ProgressRequestOwner): Promise<ProgressLeaderboard> {
  return parseContractResponse(
    await requestPrivateProgress(owner, (init, options) => requestJson("/me/progress/leaderboard", init, options)),
    "GET /me/progress/leaderboard",
    parseProgressLeaderboardResponse,
  );
}

export async function loadProgressStreakLeaderboard(owner?: ProgressRequestOwner): Promise<ProgressStreakLeaderboard> {
  return parseContractResponse(
    await requestPrivateProgress(owner, (init, options) => requestJson("/me/progress/leaderboards/streak", init, options)),
    "GET /me/progress/leaderboards/streak",
    parseProgressStreakLeaderboardResponse,
  );
}

export async function loadProgressLeaderboardProfile(publicProfileId: string): Promise<ProgressLeaderboardProfile> {
  const endpoint = "GET /me/progress/leaderboards/profiles/{publicProfileId}";
  return parseContractResponse(
    await requestJson(`/me/progress/leaderboards/profiles/${encodeURIComponent(publicProfileId)}`, {
      method: "GET",
    }, allowAuthRecoveryWithTransientNetworkRetry),
    endpoint,
    (value: unknown, parseEndpoint: string): ProgressLeaderboardProfile => {
      const profile = parseProgressLeaderboardProfileResponse(value, parseEndpoint);
      if (profile.status === "ready" && profile.publicProfileId !== publicProfileId) {
        throw new ApiContractError(parseEndpoint, "publicProfileId", JSON.stringify(publicProfileId));
      }

      return profile;
    },
  );
}

export async function loadProgressReviewSchedule(
  input: ProgressReviewScheduleInput,
): Promise<ProgressReviewSchedule> {
  const searchParams = new URLSearchParams({
    timeZone: input.timeZone,
  });
  const endpoint = "GET /me/progress/review-schedule";
  return parseContractResponse(
    await requestJson(`/me/progress/review-schedule?${searchParams.toString()}`, {
      method: "GET",
    }, allowAuthRecoveryWithTransientNetworkRetry),
    endpoint,
    (value: unknown, parseEndpoint: string): ProgressReviewSchedule => {
      const schedule = parseProgressReviewScheduleResponse(value, parseEndpoint);
      if (schedule.timeZone !== input.timeZone) {
        throw new ApiContractError(parseEndpoint, "timeZone", JSON.stringify(input.timeZone));
      }

      return schedule;
    },
  );
}
