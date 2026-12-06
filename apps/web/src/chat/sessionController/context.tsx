import { createContext, useCallback, useContext, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { isBrowserGuestSessionVerified, readBrowserGuestVerificationGeneration, subscribeToBrowserGuestVerification } from "../../api/transport/transport";
import type { ChatFileUploadAccount } from "../../api/endpoints/chatFileUploads";
import { useAppData } from "../../appData";
import { isSyncFailurePresentedByCaller } from "../../appData/sync/observation/syncErrorObservation";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../appError/AppErrorContext";
import { useI18n } from "../../i18n";
import {
  formatAiLimitReachedMessageForHeldUsage,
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

const ChatSessionControllerContext = createContext<ChatSessionController | null>(null);

export function ChatSessionControllerProvider(props: Props): ReactElement {
  const { children } = props;
  const appData = useAppData();
  const { indexedDbOpenRecoveryState } = useAppErrorDialog();
  const { locale, t, formatDate, formatNumber } = useI18n();
  const activeWorkspaceId = appData.activeWorkspace?.workspaceId ?? null;
  const accountId = appData.sessionVerificationState === "verified"
    ? appData.session?.canonicalAccountId ?? appData.session?.userId ?? null
    : null;
  const runSync = appData.runSync;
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
  const reconcileCardAdditionOnboarding = appData.reconcileCardAdditionOnboarding;
  const handlePossibleCardAddition = useCallback((): void => {
    if (userId !== null && installationId !== null) reconcileCardAdditionOnboarding({ userId, installationId });
  }, [installationId, reconcileCardAdditionOnboarding, userId]);

  const handleToolRunPostSyncRequested = useCallback(async (): Promise<void> => {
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
  }, [indexedDbOpenRecoveryState, runSync, setAppErrorMessage]);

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
      formatAiLimitReached: (aiUsage) => formatAiLimitReachedMessageForHeldUsage({ aiUsage, t, formatDate }),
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

  return (
    <ChatSessionControllerContext.Provider value={controller}>
      {children}
    </ChatSessionControllerContext.Provider>
  );
}

export function useChatSession(): ChatSessionController {
  const context = useContext(ChatSessionControllerContext);
  if (context === null) {
    throw new Error("useChatSession must be used within ChatSessionControllerProvider");
  }

  return context;
}

export function useOptionalChatSession(): ChatSessionController | null {
  return useContext(ChatSessionControllerContext);
}
