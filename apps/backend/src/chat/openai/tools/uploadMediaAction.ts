import type { AgentToolActions } from "../../../aiTools/toolRegistry/types";
import { loadChatAttachmentImage } from "../../../chatFiles";
import { transactionWithWorkspaceScopeDeadline } from "../../../database";
import {
  lockActiveChatRunClaimNowaitWithExecutor,
  readActiveChatRunClaimWithoutRowLocksWithExecutor,
} from "../../runs/claimFence";
import { CHAT_WORKER_PRE_TIMEOUT_BUFFER_MS } from "../../runtime/control";
import type { OpenAIToolContext, OpenAIToolDependencies } from "./tools";

const maximumChatUploadMediaDurationMs = 27_000;

export function bindChatUploadMedia(
  context: OpenAIToolContext,
  dependencies: OpenAIToolDependencies,
): AgentToolActions["uploadMedia"] {
  return (resolveScope, operation) => dependencies.uploadMedia(resolveScope, operation, {
    deadlineAtMs: Math.min(
      Date.now() + maximumChatUploadMediaDurationMs,
      context.workerDeadlineAtMs - CHAT_WORKER_PRE_TIMEOUT_BUFFER_MS,
    ),
    getRemainingInvocationTimeMs: () => context.workerDeadlineAtMs - Date.now(),
    signal: context.signal ?? new AbortController().signal,
    observationScope: (scope) => ({ ...context.generatedImageObservationContext.scope, workspaceId: scope.workspaceId }),
    resolveReplicaId: (scope, deadlineAtMs, signal) =>
      dependencies.ensureAIChatSyncReplicaWithDeadline(scope.workspaceId, scope.userId, "web", signal, deadlineAtMs),
    assertActive: (deadlineAtMs) =>
      transactionWithWorkspaceScopeDeadline(context, deadlineAtMs, async (executor) => {
        await readActiveChatRunClaimWithoutRowLocksWithExecutor(executor, context);
      }),
    loadAttachment: async (path, signal) =>
      (await loadChatAttachmentImage(context, context.sessionId, path, signal)).bytes,
    onApply: async (scope, executor) => {
      context.signal?.throwIfAborted();
      await lockActiveChatRunClaimNowaitWithExecutor(executor, context, scope);
      context.signal?.throwIfAborted();
    },
  });
}
