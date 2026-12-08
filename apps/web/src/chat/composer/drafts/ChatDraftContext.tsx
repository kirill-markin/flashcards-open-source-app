import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { createBrowserUuidV4 } from "../../../browserUuid";
import { useAppData } from "../../../appData";
import type { PendingAttachment } from "../../attachments/FileAttachment";
import {
  areChatDraftContentsEqual,
  buildChatDraftSessionKey,
  clearStoredChatDraftForSessionIfUnchanged,
  createChatDraftContent,
  loadChatDraftWorkspaceState,
  readStoredChatDraftForSession,
  replaceChatDraftForSession,
  storeChatDraftWorkspaceState,
  subscribeToChatDraftWorkspaceStateChanges,
  toPersistableChatDraftContent,
  type ChatDraftContent,
  type StoredChatDraft,
} from "./chatDraftStorage";
import { useOptionalChatSession } from "../../sessionController";
import { hasChatDraftContent } from "../chatComposerState";
import {
  useSessionBoundImportDraft,
  type AiImportSendReadiness,
  type SessionBoundDraft,
} from "./useSessionBoundImportDraft";

export type ChatDraft = Readonly<{
  workspaceId: string | null;
  sessionId: string | null;
  inputText: string;
  pendingAttachments: ReadonlyArray<PendingAttachment>;
  catalogHandoffId: string | undefined;
  updatedAt: number | null;
  sessionBoundDraftId: symbol | null;
}>;

export type ChatComposerSendPhase = "idle" | "preparingSend" | "startingRun";

type ChatDraftContextValue = Readonly<{
  draft: ChatDraft;
  composerSendPhase: ChatComposerSendPhase;
  focusComposerRequestVersion: number;
  isAiImportRestartRequired: boolean;
  isAiImportAutoSendPending: boolean;
  replaceInputText: (nextInputText: string) => void;
  updateInputText: (updateDraftText: (currentInputText: string) => string) => void;
  replacePendingAttachments: (nextPendingAttachments: ReadonlyArray<PendingAttachment>) => boolean;
  moveDraftToSession: (sourceSessionId: string | null, sourceDraftUpdatedAt: number | null, targetSessionId: string, nextDraft: ChatDraftContent) => number | null;
  readActiveDraft: () => ChatDraft;
  markActiveDraftForCatalogTransfer: () => string | null;
  stageCatalogDraftForSession: (sessionId: string, draft: ChatDraftContent, source: StoredChatDraftTarget | null) => void;
  replaceDraftForSession: (sessionId: string | null, nextDraft: ChatDraftContent) => void;
  stageAiImportDraft: (sessionId: string, draft: ChatDraftContent) => boolean;
  claimAiImportAutoSend: (readiness: AiImportSendReadiness) => string | null;
  getSessionBoundRequestIdForSend: (content: ChatDraftContent) => string | null;
  clearSessionBoundDraftIfUnchanged: (sessionId: string | null, expectedUpdatedAt: number | null) => void;
  dismissAiImportRestart: () => void;
  replaceComposerSendPhase: (nextSendPhase: ChatComposerSendPhase) => void;
  requestComposerFocus: () => void;
  suppressNextSessionDraftCarryover: (sourceSessionId: string | null) => void;
  preserveDraftOnSessionSwitch: (sourceSessionId: string | null) => void;
  clearSentDraftIfUnchanged: (
    sessionId: string | null, expectedDraft: ChatDraftContent, expectedUpdatedAt: number | null,
  ) => void;
  clearDraft: () => void;
  clearDraftForSession: (sessionId: string | null) => void;
}>;

type Props = Readonly<{
  children: ReactNode;
}>;

type TransientChatDraft = Readonly<{
  workspaceId: string | null;
  draft: ChatDraftContent;
}>;

type DraftTarget = Readonly<{
  workspaceId: string | null;
  sessionId: string | null;
}>;

type StoredChatDraftTarget = Readonly<{ sessionId: string; draft: StoredChatDraft }>;

const ChatDraftContext = createContext<ChatDraftContextValue | null>(null);

function createEmptyChatDraft(workspaceId: string | null): ChatDraft {
  return {
    workspaceId,
    sessionId: null,
    inputText: "",
    pendingAttachments: [],
    catalogHandoffId: undefined,
    updatedAt: null,
    sessionBoundDraftId: null,
  };
}

export function ChatDraftProvider(props: Props): ReactElement {
  const { children } = props;
  const appData = useAppData();
  const activeWorkspaceId = appData.activeWorkspace?.workspaceId ?? null;
  const accountId = appData.session?.canonicalAccountId ?? appData.session?.userId ?? null;
  const accountScope = useMemo(() => ({ accountId }), [accountId]);
  const draftScopeRef = useRef({ accountScope, workspaceId: activeWorkspaceId });
  useLayoutEffect(() => {
    draftScopeRef.current = { accountScope, workspaceId: activeWorkspaceId };
  }, [accountScope, activeWorkspaceId]);
  const session = useOptionalChatSession();
  const activeSessionId = session?.currentSessionId ?? null;
  const isHistorySessionSelected = session?.isHistorySessionSelected === true;
  const [draftsBySessionId, setDraftsBySessionId] = useState<Record<string, StoredChatDraft>>(() =>
    loadChatDraftWorkspaceState(activeWorkspaceId));
  const draftsBySessionIdRef = useRef<Readonly<Record<string, StoredChatDraft>>>(draftsBySessionId);
  const importDraft = useSessionBoundImportDraft(accountId, activeWorkspaceId, activeSessionId);
  const isHistoryLoaded = session?.isHistoryLoaded === true;
  const [transientDraft, setTransientDraft] = useState<TransientChatDraft | null>(null);
  const activeTransientDraft = isHistorySessionSelected ? null : transientDraft;
  const [composerSendPhase, setComposerSendPhase] = useState<ChatComposerSendPhase>("idle");
  const [focusComposerRequestVersion, setFocusComposerRequestVersion] = useState<number>(0);
  const previousDraftTargetRef = useRef<DraftTarget>({
    workspaceId: activeWorkspaceId,
    sessionId: activeSessionId,
  });
  const suppressedDraftCarryoverRef = useRef<(DraftTarget & { reason: "reset" | "navigate" }) | null>(null);

  useEffect(() => {
    const nextDraftsBySessionId = loadChatDraftWorkspaceState(activeWorkspaceId);
    draftsBySessionIdRef.current = nextDraftsBySessionId;
    setDraftsBySessionId(nextDraftsBySessionId);
    setTransientDraft(null);
    setComposerSendPhase("idle");
  }, [activeWorkspaceId]);

  useEffect(() => {
    draftsBySessionIdRef.current = draftsBySessionId;
  }, [draftsBySessionId]);

  useEffect(() => {
    return subscribeToChatDraftWorkspaceStateChanges((changedWorkspaceId) => {
      if (changedWorkspaceId !== activeWorkspaceId) {
        return;
      }

      const nextDraftsBySessionId = mergeStoredAndInMemoryDrafts(
        loadChatDraftWorkspaceState(activeWorkspaceId),
        draftsBySessionIdRef.current,
      );
      draftsBySessionIdRef.current = nextDraftsBySessionId;
      setDraftsBySessionId(nextDraftsBySessionId);
    });
  }, [activeWorkspaceId]);

  useEffect(() => {
    if (activeWorkspaceId === null || activeSessionId === null || activeTransientDraft === null) {
      return;
    }

    if (activeTransientDraft.workspaceId !== activeWorkspaceId) {
      return;
    }

    const nextDraftsBySessionId = replaceChatDraftForSession(
      draftsBySessionIdRef.current,
      activeSessionId,
      activeTransientDraft.draft,
    );
    draftsBySessionIdRef.current = nextDraftsBySessionId;
    storeChatDraftWorkspaceState(activeWorkspaceId, nextDraftsBySessionId);
    setDraftsBySessionId(nextDraftsBySessionId);
    setTransientDraft(null);
  }, [activeSessionId, activeWorkspaceId, activeTransientDraft]);

  useEffect(() => {
    const previousDraftTarget = previousDraftTargetRef.current;

    if (previousDraftTarget.workspaceId !== activeWorkspaceId) {
      previousDraftTargetRef.current = {
        workspaceId: activeWorkspaceId,
        sessionId: activeSessionId,
      };
      suppressedDraftCarryoverRef.current = null;
      return;
    }

    if (previousDraftTarget.sessionId !== activeSessionId) {
      const suppression = suppressedDraftCarryoverRef.current;
      suppressedDraftCarryoverRef.current = null;
      if (suppression?.workspaceId === previousDraftTarget.workspaceId && suppression.sessionId === previousDraftTarget.sessionId) {
        if (suppression.reason === "reset") importDraft.discardAfterSuppressedCarryover(previousDraftTarget.sessionId);
      } else if (activeWorkspaceId !== null && activeSessionId !== null) {
        carryDraftToSession(previousDraftTarget.sessionId, activeSessionId);
      }

      previousDraftTargetRef.current = {
        workspaceId: activeWorkspaceId,
        sessionId: activeSessionId,
      };
    }

    if (isHistoryLoaded) {
      importDraft.requireRestartIfSessionChanged();
    }
  }, [activeSessionId, activeWorkspaceId, isHistoryLoaded, transientDraft]);

  const draft = getActiveDraft(activeWorkspaceId, activeSessionId, draftsBySessionId, activeTransientDraft, importDraft.activeDraft);

  function readActiveDraft(): ChatDraft {
    const activeDraft = getActiveDraft(activeWorkspaceId, activeSessionId, draftsBySessionIdRef.current,
      activeTransientDraft, importDraft.activeDraft);
    const previousTarget = previousDraftTargetRef.current;
    if (hasChatDraftContent(activeDraft.inputText, activeDraft.pendingAttachments)
      || previousTarget.workspaceId !== activeWorkspaceId || previousTarget.sessionId === activeSessionId
      || suppressedDraftCarryoverRef.current?.sessionId === previousTarget.sessionId) return activeDraft;
    return getActiveDraft(activeWorkspaceId, previousTarget.sessionId, draftsBySessionIdRef.current, transientDraft, null);
  }

  function markActiveDraftForCatalogTransfer(): string | null {
    const activeDraft = readActiveDraft();
    if (activeDraft.sessionId === null || activeDraft.sessionBoundDraftId !== null) return null;
    const currentDraftsBySessionId = mergeStoredAndInMemoryDrafts(
      loadChatDraftWorkspaceState(activeWorkspaceId),
      draftsBySessionIdRef.current,
    );
    const storedDraft = readStoredChatDraftForSession(currentDraftsBySessionId, activeDraft.sessionId);
    if (storedDraft === null || storedDraft.updatedAt !== activeDraft.updatedAt) return null;
    if (storedDraft.catalogHandoffId !== undefined) return storedDraft.catalogHandoffId;

    const catalogHandoffId = createBrowserUuidV4();
    const nextDraftsBySessionId = {
      ...currentDraftsBySessionId,
      [buildChatDraftSessionKey(activeDraft.sessionId)]: { ...storedDraft, catalogHandoffId },
    };
    commitCatalogDrafts(nextDraftsBySessionId);
    return catalogHandoffId;
  }

  function commitCatalogDrafts(nextDraftsBySessionId: Readonly<Record<string, StoredChatDraft>>): void {
    if (!storeChatDraftWorkspaceState(activeWorkspaceId, nextDraftsBySessionId)) {
      throw new Error("Could not save the catalog chat draft in this browser.");
    }
    draftsBySessionIdRef.current = nextDraftsBySessionId;
    setDraftsBySessionId(nextDraftsBySessionId);
  }

  function stageCatalogDraftForSession(
    sessionId: string,
    nextDraft: ChatDraftContent,
    source: StoredChatDraftTarget | null,
  ): void {
    const currentDrafts = mergeStoredAndInMemoryDrafts(
      loadChatDraftWorkspaceState(activeWorkspaceId),
      draftsBySessionIdRef.current,
    );
    let nextDrafts = replaceChatDraftForSession(currentDrafts, sessionId, nextDraft);
    if (source !== null) {
      const currentSource = readStoredChatDraftForSession(currentDrafts, source.sessionId);
      if (currentSource?.updatedAt !== source.draft.updatedAt
        || currentSource.catalogHandoffId !== source.draft.catalogHandoffId) {
        throw new Error("The catalog chat draft changed in this browser. Reopen AI chat to try again.");
      }
      nextDrafts = replaceChatDraftForSession(nextDrafts, source.sessionId, createChatDraftContent("", []));
    }
    commitCatalogDrafts(nextDrafts);
  }

  function replaceDraftForSession(sessionId: string | null, nextDraft: ChatDraftContent): void {
    if (sessionId === null) {
      setTransientDraft(hasChatDraftContent(nextDraft.inputText, nextDraft.pendingAttachments)
        ? { workspaceId: activeWorkspaceId, draft: nextDraft }
        : null);
      return;
    }

    if (activeTransientDraft !== null && activeTransientDraft.workspaceId === activeWorkspaceId) {
      setTransientDraft(null);
    }

    if (importDraft.replaceForSession(sessionId, nextDraft)) {
      return;
    }

    const nextDraftsBySessionId = replaceChatDraftForSession(
      draftsBySessionIdRef.current,
      sessionId,
      nextDraft,
    );
    draftsBySessionIdRef.current = nextDraftsBySessionId;
    storeChatDraftWorkspaceState(activeWorkspaceId, nextDraftsBySessionId);
    setDraftsBySessionId(nextDraftsBySessionId);
  }

  function carryDraftToSession(
    sourceSessionId: string | null,
    targetSessionId: string,
  ): void {
    if (importDraft.readForSession(sourceSessionId) !== null || importDraft.readForSession(targetSessionId) !== null) {
      return;
    }

    const currentDraftsBySessionId = draftsBySessionIdRef.current;
    const targetDraft = readStoredChatDraftForSession(currentDraftsBySessionId, targetSessionId);
    if (targetDraft !== null) {
      return;
    }

    const carriedDraft = readDraftContentForCarryover(
      currentDraftsBySessionId,
      sourceSessionId,
      activeWorkspaceId,
      transientDraft,
    );
    if (carriedDraft === null) {
      return;
    }

    const targetDraftsBySessionId = replaceChatDraftForSession(
      currentDraftsBySessionId,
      targetSessionId,
      carriedDraft,
    );
    const nextDraftsBySessionId = sourceSessionId === null
      ? targetDraftsBySessionId
      : replaceChatDraftForSession(
        targetDraftsBySessionId,
        sourceSessionId,
        createChatDraftContent("", []),
      );

    draftsBySessionIdRef.current = nextDraftsBySessionId;
    storeChatDraftWorkspaceState(activeWorkspaceId, nextDraftsBySessionId);
    setDraftsBySessionId(nextDraftsBySessionId);
    if (sourceSessionId === null) {
      setTransientDraft(null);
    }
  }

  function moveDraftToSession(
    sourceSessionId: string | null,
    sourceDraftUpdatedAt: number | null,
    targetSessionId: string,
    nextDraft: ChatDraftContent,
  ): number | null {
    const currentDraftsBySessionId = mergeStoredAndInMemoryDrafts(
      loadChatDraftWorkspaceState(activeWorkspaceId),
      draftsBySessionIdRef.current,
    );
    const existingTargetDraft = readStoredChatDraftForSession(currentDraftsBySessionId, targetSessionId);
    if (sourceSessionId === targetSessionId) {
      if (
        existingTargetDraft === null
        || existingTargetDraft.updatedAt !== sourceDraftUpdatedAt
        || areChatDraftContentsEqual(toPersistableChatDraftContent(existingTargetDraft), toPersistableChatDraftContent(nextDraft)) === false
      ) {
        return null;
      }
      if (areChatDraftContentsEqual(existingTargetDraft, nextDraft)) {
        return existingTargetDraft.updatedAt;
      }
    } else if (existingTargetDraft !== null && areChatDraftContentsEqual(existingTargetDraft, nextDraft) === false) {
      return null;
    }
    const sourceDraft = readStoredChatDraftForSession(currentDraftsBySessionId, sourceSessionId);
    const isSourceDraftUnchanged = sourceDraft !== null
      && sourceDraftUpdatedAt !== null
      && sourceDraft.updatedAt === sourceDraftUpdatedAt
      && areChatDraftContentsEqual(toPersistableChatDraftContent(sourceDraft), toPersistableChatDraftContent(nextDraft));
    const catalogHandoffId = existingTargetDraft?.catalogHandoffId
      ?? (isSourceDraftUnchanged ? sourceDraft.catalogHandoffId : undefined);
    const targetDraftsBySessionId = replaceChatDraftForSession(
      currentDraftsBySessionId,
      targetSessionId,
      catalogHandoffId === undefined ? nextDraft : { ...nextDraft, catalogHandoffId },
    );
    const targetDraft = readStoredChatDraftForSession(targetDraftsBySessionId, targetSessionId);
    const nextDraftsBySessionId = !isSourceDraftUnchanged || sourceSessionId === targetSessionId
      ? targetDraftsBySessionId
      : replaceChatDraftForSession(
        targetDraftsBySessionId,
        sourceSessionId,
        createChatDraftContent("", []),
      );
    storeChatDraftWorkspaceState(activeWorkspaceId, nextDraftsBySessionId);
    draftsBySessionIdRef.current = nextDraftsBySessionId;
    if (transientDraft !== null && transientDraft.workspaceId === activeWorkspaceId) {
      setTransientDraft(null);
    }
    setDraftsBySessionId(nextDraftsBySessionId);
    return targetDraft?.updatedAt ?? null;
  }

  function clearSentDraftIfUnchanged(
    sessionId: string | null,
    expectedDraft: ChatDraftContent,
    expectedUpdatedAt: number | null,
  ): void {
    const scope = draftScopeRef.current;
    if (scope.accountScope !== accountScope) return;

    if (scope.workspaceId === activeWorkspaceId) {
      if (sessionId === null) {
        setTransientDraft((current) => current?.workspaceId === activeWorkspaceId
          && areChatDraftContentsEqual(current.draft, expectedDraft) ? null : current);
      } else {
        const memoryDraft = readStoredChatDraftForSession(draftsBySessionIdRef.current, sessionId);
        if (memoryDraft !== null && memoryDraft.updatedAt === expectedUpdatedAt
          && areChatDraftContentsEqual(memoryDraft, expectedDraft)) {
          const nextDrafts = replaceChatDraftForSession(
            draftsBySessionIdRef.current, sessionId, createChatDraftContent("", []),
          );
          draftsBySessionIdRef.current = nextDrafts;
          setDraftsBySessionId(nextDrafts);
        }
      }
    }

    clearStoredChatDraftForSessionIfUnchanged(activeWorkspaceId, sessionId, expectedDraft, expectedUpdatedAt);
  }

  function clearDraftForSession(sessionId: string | null): void {
    if (sessionId === null) {
      setTransientDraft(null);
      return;
    }

    replaceDraftForSession(sessionId, createChatDraftContent("", []));
  }

  function replaceInputText(nextInputText: string): void {
    replaceDraftForSession(activeSessionId, {
      inputText: nextInputText,
      pendingAttachments: draft.pendingAttachments,
      catalogHandoffId: draft.catalogHandoffId,
    });
  }

  function updateInputText(updateDraftText: (currentInputText: string) => string): void {
    replaceInputText(updateDraftText(draft.inputText));
  }

  function replacePendingAttachments(nextPendingAttachments: ReadonlyArray<PendingAttachment>): boolean {
    const currentSessionBoundDraft = importDraft.readForSession(activeSessionId);
    if (draft.sessionBoundDraftId !== null && currentSessionBoundDraft?.id !== draft.sessionBoundDraftId) {
      return false;
    }

    const currentInputText = currentSessionBoundDraft?.draft.inputText ?? draft.inputText;
    replaceDraftForSession(activeSessionId, {
      inputText: currentInputText,
      pendingAttachments: nextPendingAttachments,
      catalogHandoffId: draft.catalogHandoffId,
    });
    return true;
  }

  function clearDraft(): void {
    clearDraftForSession(activeSessionId);
  }

  function replaceComposerSendPhase(nextSendPhase: ChatComposerSendPhase): void {
    setComposerSendPhase(nextSendPhase);
  }

  function requestComposerFocus(): void {
    setFocusComposerRequestVersion((currentVersion) => currentVersion + 1);
  }

  function suppressNextSessionDraftCarryover(sourceSessionId: string | null): void {
    suppressedDraftCarryoverRef.current = {
      workspaceId: activeWorkspaceId,
      sessionId: sourceSessionId,
      reason: "reset",
    };
  }

  function preserveDraftOnSessionSwitch(sourceSessionId: string | null): void {
    suppressedDraftCarryoverRef.current = {
      workspaceId: activeWorkspaceId,
      sessionId: sourceSessionId,
      reason: "navigate",
    };
    importDraft.pauseForNavigation(sourceSessionId);
  }

  return (
    <ChatDraftContext.Provider
      value={{
        draft,
        composerSendPhase,
        focusComposerRequestVersion,
        isAiImportRestartRequired: importDraft.isRestartRequired,
        isAiImportAutoSendPending: importDraft.isAutoSendPending,
        replaceInputText,
        updateInputText,
        replacePendingAttachments,
        moveDraftToSession,
        readActiveDraft,
        markActiveDraftForCatalogTransfer,
        stageCatalogDraftForSession,
        replaceDraftForSession,
        stageAiImportDraft: importDraft.stage,
        claimAiImportAutoSend: importDraft.claimAutoSend,
        getSessionBoundRequestIdForSend: importDraft.getRequestIdForSend,
        clearSessionBoundDraftIfUnchanged: importDraft.clearIfUnchanged,
        dismissAiImportRestart: importDraft.dismissRestart,
        replaceComposerSendPhase,
        requestComposerFocus,
        suppressNextSessionDraftCarryover,
        preserveDraftOnSessionSwitch,
        clearSentDraftIfUnchanged,
        clearDraft,
        clearDraftForSession,
      }}
    >
      {children}
    </ChatDraftContext.Provider>
  );
}

function mergeStoredAndInMemoryDrafts(
  storedDraftsBySessionId: Readonly<Record<string, StoredChatDraft>>,
  memoryDraftsBySessionId: Readonly<Record<string, StoredChatDraft>>,
): Record<string, StoredChatDraft> {
  const nextDraftsBySessionId = { ...storedDraftsBySessionId };
  for (const [sessionId, memoryDraft] of Object.entries(memoryDraftsBySessionId)) {
    const storedDraft = storedDraftsBySessionId[sessionId];
    const persistableMemoryDraft = toPersistableChatDraftContent(memoryDraft);
    if (
      (storedDraft !== undefined
        && storedDraft.updatedAt === memoryDraft.updatedAt
        && areChatDraftContentsEqual(storedDraft, persistableMemoryDraft))
      || (storedDraft === undefined && !hasChatDraftContent(persistableMemoryDraft.inputText, persistableMemoryDraft.pendingAttachments))
    ) {
      nextDraftsBySessionId[sessionId] = storedDraft === undefined || storedDraft.catalogHandoffId === memoryDraft.catalogHandoffId
        ? memoryDraft
        : { ...memoryDraft, catalogHandoffId: storedDraft.catalogHandoffId };
    }
  }
  return nextDraftsBySessionId;
}

function getActiveDraft(
  workspaceId: string | null,
  sessionId: string | null,
  draftsBySessionId: Readonly<Record<string, StoredChatDraft>>,
  transientDraft: TransientChatDraft | null,
  sessionBoundDraft: SessionBoundDraft | null,
): ChatDraft {
  if (workspaceId === null) {
    return createEmptyChatDraft(null);
  }

  if (sessionBoundDraft === null && transientDraft !== null && transientDraft.workspaceId === workspaceId) {
    return {
      workspaceId,
      sessionId,
      inputText: transientDraft.draft.inputText,
      pendingAttachments: transientDraft.draft.pendingAttachments,
      catalogHandoffId: transientDraft.draft.catalogHandoffId,
      updatedAt: null,
      sessionBoundDraftId: null,
    };
  }

  const resolvedDraft = sessionBoundDraft?.draft ?? readStoredChatDraftForSession(draftsBySessionId, sessionId);
  if (resolvedDraft !== null) {
    return {
      workspaceId,
      sessionId,
      inputText: resolvedDraft.inputText,
      pendingAttachments: resolvedDraft.pendingAttachments,
      catalogHandoffId: resolvedDraft.catalogHandoffId,
      updatedAt: resolvedDraft.updatedAt,
      sessionBoundDraftId: sessionBoundDraft?.id ?? null,
    };
  }

  return createEmptyChatDraft(workspaceId);
}

function readDraftContentForCarryover(
  draftsBySessionId: Readonly<Record<string, StoredChatDraft>>,
  sourceSessionId: string | null,
  workspaceId: string | null,
  transientDraft: TransientChatDraft | null,
): ChatDraftContent | null {
  const carriedDraft = sourceSessionId === null
    ? readTransientDraftContentForCarryover(workspaceId, transientDraft)
    : readStoredChatDraftForSession(draftsBySessionId, sourceSessionId);

  if (carriedDraft === null || !hasChatDraftContent(carriedDraft.inputText, carriedDraft.pendingAttachments)) {
    return null;
  }

  return carriedDraft;
}

function readTransientDraftContentForCarryover(
  workspaceId: string | null,
  transientDraft: TransientChatDraft | null,
): ChatDraftContent | null {
  if (transientDraft === null || transientDraft.workspaceId !== workspaceId) {
    return null;
  }

  return transientDraft.draft;
}

export function useChatDraft(): ChatDraftContextValue {
  const context = useContext(ChatDraftContext);
  if (context === null) {
    throw new Error("useChatDraft must be used within ChatDraftProvider");
  }

  return context;
}

export function useOptionalChatDraft(): ChatDraftContextValue | null {
  return useContext(ChatDraftContext);
}
