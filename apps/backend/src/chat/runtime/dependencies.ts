import {
  generateFollowUpChatComposerSuggestions,
} from "../composerSuggestions";
import {
  startOpenAILoop,
} from "../openai/loop";
import {
  assertActiveChatRunClaimWithExecutor,
  completeClaimedChatRun,
  persistClaimedChatRunCancelled,
  persistClaimedChatRunTerminalError,
  reconcileInactiveClaimedChatRun,
  recordAiRunFailedAnalytics,
  touchClaimedChatRunHeartbeat,
} from "../runs";
import type { ChatRunClaimFenceParams } from "../runs/claimFence";
import { assertAiConsentReceiptActiveInExecutor } from "../../aiConsent";
import { transactionWithWorkspaceScope } from "../../database";
import { assertGuestChatInstructionsAccessInExecutor, isEligibleChatGuestInExecutor } from "../customInstructions";
import {
  updateChatItemWithExecutor,
  updateAssistantMessageItem,
  updateAssistantMessageItemAndInvalidateMainContent,
} from "../store";
import type { ContentPart } from "../types";

async function reconcileChatModelRetry(
  params: ChatRunClaimFenceParams & Readonly<{
    aiConsentId: string | null;
    guestInstructionsSessionId: string | null;
    assistantItemId: string;
    content: ReadonlyArray<ContentPart> | null;
  }>,
): Promise<void> {
  await transactionWithWorkspaceScope(params, async (executor) => {
    // Guest conversion takes account and credential locks before reaching chat rows.
    const guestEligible = params.guestInstructionsSessionId === null ? null
      : await isEligibleChatGuestInExecutor(executor, params.userId, { sessionId: params.guestInstructionsSessionId });
    await assertActiveChatRunClaimWithExecutor(executor, params);
    if (params.content !== null) {
      await updateChatItemWithExecutor(executor, params, {
        itemId: params.assistantItemId,
        content: params.content,
        state: "in_progress",
      });
    }
    if (guestEligible !== null) {
      await assertGuestChatInstructionsAccessInExecutor(executor, params.workspaceId, guestEligible);
    }
    // A withdrawal can commit while admission waits on chat rows.
    if (params.aiConsentId !== null) {
      await assertAiConsentReceiptActiveInExecutor(executor, params.aiConsentId);
    }
  });
}

export type ChatRuntimeDependencies = Readonly<{
  startOpenAILoop: typeof startOpenAILoop;
  reconcileChatModelRetry: typeof reconcileChatModelRetry;
  generateFollowUpChatComposerSuggestions: typeof generateFollowUpChatComposerSuggestions;
  completeChatRun: typeof completeClaimedChatRun;
  persistAssistantCancelled: typeof persistClaimedChatRunCancelled;
  persistAssistantTerminalError: typeof persistClaimedChatRunTerminalError;
  recordAiRunFailedAnalytics: typeof recordAiRunFailedAnalytics;
  reconcileInactiveChatRun: typeof reconcileInactiveClaimedChatRun;
  touchChatRunHeartbeat: typeof touchClaimedChatRunHeartbeat;
  updateAssistantMessageItem: typeof updateAssistantMessageItem;
  updateAssistantMessageItemAndInvalidateMainContent: typeof updateAssistantMessageItemAndInvalidateMainContent;
  beginTaskProtection: () => Promise<void>;
  endTaskProtection: () => Promise<void>;
}>;

export const DEFAULT_CHAT_RUNTIME_DEPENDENCIES: ChatRuntimeDependencies = {
  startOpenAILoop,
  reconcileChatModelRetry,
  generateFollowUpChatComposerSuggestions,
  completeChatRun: completeClaimedChatRun,
  persistAssistantCancelled: persistClaimedChatRunCancelled,
  persistAssistantTerminalError: persistClaimedChatRunTerminalError,
  recordAiRunFailedAnalytics,
  reconcileInactiveChatRun: reconcileInactiveClaimedChatRun,
  touchChatRunHeartbeat: touchClaimedChatRunHeartbeat,
  updateAssistantMessageItem,
  updateAssistantMessageItemAndInvalidateMainContent,
  beginTaskProtection: async (): Promise<void> => undefined,
  endTaskProtection: async (): Promise<void> => undefined,
};
