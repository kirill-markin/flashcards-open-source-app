import { createContext, useCallback, useContext, useLayoutEffect, useRef, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { isBrowserGuestSessionVerified, readBrowserGuestVerificationGeneration, subscribeToBrowserGuestVerification } from "../../api/transport/transport";
import type { ChatFileUploadAccount } from "../../api/endpoints/chatFileUploads";
import { useAppData } from "../../appData";
import { useRecordRecentTagBadges } from "../../appData/context/recentTagBadges";
import { normalizeTagKey } from "../../appData/domain";
import { loadCardsByIds } from "../../localDb/cards/cards";
import type { CommittedTagChange } from "../../localDb/cards/tags/recentTagBadges";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import { bindSessionIdentitySignal } from "../../api";
import { hasUnexpiredChatTagBadgeOutputs, readConfirmedCardInserts, type ChatTagBadgeRun } from "./snapshotSync/toolCardAddition";
import { isSyncFailurePresentedByCaller } from "../../appData/sync/observation/syncErrorObservation";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../appError/AppErrorContext";
import { useI18n } from "../../i18n";
import {
  formatStandaloneGuestChatRefusal,
  localizeStandaloneGuestChatRefusal,
} from "../shared/chatAiLimitPolicy";
import { formatChatAttachmentLimitMessages } from "../shared/chatSizePolicy";
import { localizeChatTerminalError } from "../shared/chatTerminalErrorPolicy";
import {
  useChatSessionController,
  type ChatSessionController,
} from "./useController";

type Props = Readonly<{
  children: ReactNode;
}>;

type ChatSessionContextValue = ChatSessionController & Readonly<{
  presentAiLimitOnce: (updatedAt: number | null, present: () => boolean) => void;
}>;

const ChatSessionControllerContext = createContext<ChatSessionContextValue | null>(null);
const chatTagBadgeCardPageSize = 32;

function scheduleTagBadges(
  tagBadgeRun: ChatTagBadgeRun,
  installationId: string,
  lifetime: AbortSignal,
  recordRecentTagBadges: ReturnType<typeof useRecordRecentTagBadges>,
): void {
  const binding = bindSessionIdentitySignal(lifetime);
  const reportBadgeFailure = (error: unknown): void => {
    if (binding.signal.aborted) return;
    captureAppOperationError(error, {
      feature: "settings",
      operation: "tags_load",
      userId: tagBadgeRun.account.userId,
      workspaceId: tagBadgeRun.workspaceId,
      installationId,
      entityId: null,
    });
  };
  void (async () => {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    if (binding.signal.aborted || !hasUnexpiredChatTagBadgeOutputs(tagBadgeRun)) return;
    const confirmationByCardId = new Map<string, number>();
    for (const output of tagBadgeRun.outputs.values()) {
      try {
        const ids = readConfirmedCardInserts(output.json, tagBadgeRun.workspaceId);
        for (const cardId of ids) {
          confirmationByCardId.set(cardId, Math.min(confirmationByCardId.get(cardId) ?? Infinity, output.confirmedAtMs));
        }
      } catch (error) {
        reportBadgeFailure(error);
      }
    }
    const cardIds = [...confirmationByCardId.keys()];
    const additions: Array<CommittedTagChange> = [];
    let latestConfirmationMs = -Infinity;
    for (let offset = 0; offset < cardIds.length; offset += chatTagBadgeCardPageSize) {
      // Give waiting saves, ratings, and session changes a task boundary between transactions.
      if (offset > 0) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      }
      if (binding.signal.aborted || !hasUnexpiredChatTagBadgeOutputs(tagBadgeRun)) return;
      const cards = await loadCardsByIds(
        tagBadgeRun.workspaceId,
        cardIds.slice(offset, offset + chatTagBadgeCardPageSize),
      );
      if (binding.signal.aborted) return;
      for (const card of cards.values()) {
        // Creation timestamps match until a newer card snapshot is applied.
        const observedAtMs = confirmationByCardId.get(card.cardId);
        if (observedAtMs === undefined || card.createdAt !== card.clientUpdatedAt) continue;
        const createdAtMs = Date.parse(card.createdAt);
        if (!Number.isFinite(createdAtMs)) {
          reportBadgeFailure(new Error(`Invalid creation timestamp for chat-inserted card ${card.cardId}: ${card.createdAt}`));
          continue;
        }
        const confirmedAtMs = Math.min(observedAtMs, createdAtMs);
        latestConfirmationMs = Math.max(latestConfirmationMs, confirmedAtMs);
        additions.push({ cardId: card.cardId, addedTagKeys: card.tags.map(normalizeTagKey), confirmedAtMs });
      }
    }
    if (additions.length === 0 || binding.signal.aborted || !hasUnexpiredChatTagBadgeOutputs(tagBadgeRun)) return;
    recordRecentTagBadges({
      userId: tagBadgeRun.account.userId,
      workspaceId: tagBadgeRun.workspaceId,
      confirmedAtMs: latestConfirmationMs,
      cards: additions,
    });
  })().catch(reportBadgeFailure).finally(binding.dispose);
}

export function ChatSessionControllerProvider(props: Props): ReactElement {
  const { children } = props;
  const appData = useAppData();
  const { indexedDbOpenRecoveryState } = useAppErrorDialog();
  const { locale, t, formatNumber } = useI18n();
  const activeWorkspaceId = appData.activeWorkspace?.workspaceId ?? null;
  const accountId = appData.sessionVerificationState === "verified"
    ? appData.session?.canonicalAccountId ?? appData.session?.userId ?? null
    : null;
  const runSync = appData.runSync;
  const recordRecentTagBadges = useRecordRecentTagBadges();
  const setAppErrorMessage = appData.setErrorMessage;
  const guestUserId = appData.session?.browserGuestCapabilities?.isGuest === true ? appData.session.userId : null;
  const readGuestGeneration = useCallback((): number | null => guestUserId === null
    || activeWorkspaceId === null || !isBrowserGuestSessionVerified(guestUserId, activeWorkspaceId)
    ? null : readBrowserGuestVerificationGeneration(guestUserId), [activeWorkspaceId, guestUserId]);
  const guestGeneration = useSyncExternalStore(subscribeToBrowserGuestVerification, readGuestGeneration);
  const userId = appData.session?.userId ?? null;
  const uploadAccount: ChatFileUploadAccount | null = accountId === null || userId === null
    || (guestUserId !== null && guestGeneration === null) ? null : {
      accountId,
      userId,
      auth: guestGeneration === null ? { kind: "registered" } : { kind: "guest", generation: guestGeneration },
    };

  const installationId = appData.cloudSettings?.linkedUserId === userId ? appData.cloudSettings?.installationId ?? null : null;
  const badgeLifetime = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const lifetime = new AbortController();
    badgeLifetime.current = lifetime;
    return () => lifetime.abort();
  }, [accountId, activeWorkspaceId, guestGeneration, installationId, userId]);

  const reconcileCardAdditionOnboarding = appData.reconcileCardAdditionOnboarding;
  const handlePossibleCardAddition = useCallback((): void => {
    if (userId !== null && installationId !== null) reconcileCardAdditionOnboarding({ userId, installationId });
  }, [installationId, reconcileCardAdditionOnboarding, userId]);

  const handleToolRunPostSyncRequested = useCallback(async (badgeRuns: ReadonlyArray<ChatTagBadgeRun>): Promise<void> => {
    const lifetime = badgeLifetime.current?.signal;
    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      await runSync();
      indexedDbOpenRecoveryState.throwIfFailed();
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        indexedDbOpenRecoveryState.throwIfFailed();
      }
      if (isSyncFailurePresentedByCaller(error) === false) {
        const message = error instanceof Error ? error.message : String(error);
        setAppErrorMessage(`Chat sync failed. ${message}`);
      }
      throw error;
    }

    if (installationId === null || lifetime === undefined || lifetime.aborted) return;
    for (const run of badgeRuns) {
      if (run.account.userId !== userId || run.workspaceId !== activeWorkspaceId || run.account.accountId !== accountId
        || (run.account.auth.kind === "guest" ? run.account.auth.generation !== guestGeneration : guestGeneration !== null)) continue;
      scheduleTagBadges(run, installationId, lifetime, recordRecentTagBadges);
    }
  }, [accountId, activeWorkspaceId, guestGeneration, indexedDbOpenRecoveryState, installationId, recordRecentTagBadges,
    runSync, setAppErrorMessage, userId]);

  const controller = useChatSessionController({
    indexedDbOpenRecoveryState,
    workspaceId: activeWorkspaceId,
    accountId,
    uploadAccount,
    isRemoteReady: appData.sessionVerificationState === "verified" && (guestUserId === null || guestGeneration !== null),
    uiLocale: locale,
    onToolRunPostSyncRequested: handleToolRunPostSyncRequested,
    onPossibleCardAddition: handlePossibleCardAddition,
    uiMessages: {
      activeChatChanged: t("workspaceImport.ai.chatChanged"),
      activeRunInProgress: t("chatPanel.errors.activeRunInProgress"),
      currentChatRecovered: t("chatPanel.currentChatRecovered"),
      currentChatDraftConflict: t("chatPanel.errors.currentChatDraftConflict"),
      attachmentLimits: formatChatAttachmentLimitMessages({ t, formatNumber }),
      attachmentUnsupported: t("chatPanel.alerts.attachmentUnsupported"),
      standaloneGuestUnavailable: (canSignIn) =>
        formatStandaloneGuestChatRefusal("chatPanel.alerts.standaloneGuestUnavailable", canSignIn, t),
      standaloneGuestTextOnly: t("chatPanel.alerts.standaloneGuestTextOnly"),
      localizeStandaloneGuestChatRefusal: (error) => localizeStandaloneGuestChatRefusal(error, t),
      attachmentUploadFailed: t("chatPanel.alerts.attachmentUploadFailed"),
      errorFallbacks: {
        emptyBackendResponse: t("chatPanel.errors.emptyBackendResponse"),
        upstreamHtmlResponse: t("chatPanel.errors.upstreamHtmlResponse"),
      },
      genericChatFailed: t("chatPanel.errors.genericFailure"),
      liveStreamEndedBeforeCompletion: t("chatPanel.errors.liveStreamEndedBeforeCompletion"),
      localizeChatTerminalError: (errorCode, storedText) => localizeChatTerminalError(errorCode, storedText, t),
      newChatFailedPrefix: t("chatPanel.errors.newChatFailedPrefix"),
      ownOpenAIKeyErrorPrefix: t("chatPanel.errors.ownOpenAIKeyPrefix"),
      refreshFailedPrefix: t("chatPanel.errors.refreshFailedPrefix"),
      remoteNotReady: t("chatPanel.transientErrors.remoteNotReady"),
      requestFailedPrefix: t("chatPanel.errors.requestFailedPrefix"),
      requestTooLarge: t("chatPanel.alerts.attachmentLimit"),
      stopFailedPrefix: t("chatPanel.errors.stopFailedPrefix"),
      transcriptionUnexpectedSessionId: t("chatPanel.errors.transcriptionUnexpectedSessionId"),
      unexpectedSessionId: t("chatPanel.errors.unexpectedSessionId"),
      workspaceRequired: t("chatPanel.transientErrors.workspaceRequired"),
    },
  });

  const presentedDrafts = useRef(new Map<string, number | null>());
  function presentAiLimitOnce(updatedAt: number | null, present: () => boolean): void {
    if (accountId === null || activeWorkspaceId === null) return;
    const key = "flashcards-chat-limit::" + JSON.stringify([userId, accountId, activeWorkspaceId, controller.currentSessionId]);
    if (presentedDrafts.current.get(key) === updatedAt) return;
    const revision = updatedAt === null || controller.currentSessionId === null ? null : String(updatedAt);
    if (revision !== null) {
      try {
        if (window.sessionStorage.getItem(key) === revision) return;
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "SecurityError")) throw error;
      }
    }
    if (!present()) return;
    presentedDrafts.current.set(key, updatedAt);
    if (revision !== null) {
      try {
        window.sessionStorage.setItem(key, revision);
      } catch (error) {
        if (!(error instanceof DOMException && (error.name === "SecurityError" || error.name === "QuotaExceededError"))) throw error;
      }
    }
  }

  return (
    <ChatSessionControllerContext.Provider value={{ ...controller, presentAiLimitOnce }}>
      {children}
    </ChatSessionControllerContext.Provider>
  );
}

export function useChatSession(): ChatSessionContextValue {
  const context = useContext(ChatSessionControllerContext);
  if (context === null) {
    throw new Error("useChatSession must be used within ChatSessionControllerProvider");
  }

  return context;
}

export function useOptionalChatSession(): ChatSessionController | null {
  return useContext(ChatSessionControllerContext);
}
