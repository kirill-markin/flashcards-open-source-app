import {
  parseFeedbackPromptEventResponse,
  parseFeedbackStateEnvelopeResponse,
  parseFeedbackSubmissionResponse,
} from "../../apiContracts/feedback";
import type {
  FeedbackPromptEventRequest,
  FeedbackState,
  FeedbackSubmissionRequest,
} from "../../types";
import { parseContractResponse } from "../transport/response";
import {
  allowAuthRecovery,
  allowAuthRecoveryWithTransientNetworkRetry,
  bindSessionIdentitySignal,
  requestAccountCleanup,
  requestJson,
  type ExpectedAuth,
} from "../transport/transport";

export async function loadFeedbackState(): Promise<FeedbackState> {
  return parseContractResponse(
    await requestJson("/feedback/state", { method: "GET" }, allowAuthRecoveryWithTransientNetworkRetry),
    "GET /feedback/state",
    parseFeedbackStateEnvelopeResponse,
  ).feedbackState;
}

export type FeedbackPromptAccount = Readonly<{
  accountId: string;
  userId: string;
  auth: ExpectedAuth;
}>;

export async function recordFeedbackPromptEvent(
  input: FeedbackPromptEventRequest,
  account: FeedbackPromptAccount,
  signal: AbortSignal,
): Promise<FeedbackState> {
  const identity = bindSessionIdentitySignal(signal);
  try {
    return parseContractResponse(
      await requestJson("/feedback/prompt-events", {
        method: "POST",
        body: JSON.stringify(input),
        signal: identity.signal,
      }, { ...allowAuthRecovery, expectedUserId: account.userId, expectedAuth: account.auth }, account.accountId),
      "POST /feedback/prompt-events",
      parseFeedbackPromptEventResponse,
    ).feedbackState;
  } finally {
    identity.dispose();
  }
}

export async function cancelFeedbackPromptClaim(
  claim: FeedbackPromptEventRequest,
  account: FeedbackPromptAccount,
): Promise<void> {
  await requestAccountCleanup(
    "/feedback/prompt-events",
    account.accountId,
    account.auth,
    JSON.stringify({ ...claim, eventType: "automatic_prompt_claim_cancelled" }),
  );
}

export async function submitFeedback(input: FeedbackSubmissionRequest): Promise<FeedbackState> {
  return parseContractResponse(
    await requestJson("/feedback/submissions", {
      method: "POST",
      body: JSON.stringify(input),
    }, allowAuthRecovery),
    "POST /feedback/submissions",
    parseFeedbackSubmissionResponse,
  ).feedbackState;
}
