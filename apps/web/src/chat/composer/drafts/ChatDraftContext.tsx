import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { createBrowserUuidV4 } from "../../../browserUuid";
import { useAppData } from "../../../appData";
import { hasSavedBrowserGuestOwnership, readBrowserGuestState } from "../../../appData/session/guest/browserGuestStorage";
import { useI18n } from "../../../i18n";
import type { PendingAttachment } from "../../attachments/FileAttachment";
import {
  areChatDraftContentsEqual,
  checkoutChatDraftScope,
  clearStoredChatDraftForSessionIfUnchanged,
  createChatDraftContent,
  guestDraftContentHash,
  isMarkedGuestDraftId,
  loadChatDraftWorkspaceState,
  matchesStoredDraft,
  readGuestDraftsForSignIn,
  readScopedDraftChanges,
  readStoredChatDraftForSession,
  replaceChatDraftForSession,
  storeChatDraftWorkspaceState,
  subscribeToChatDraftWorkspaceStateChanges,
  toPersistableChatDraftContent,
  unmarkedGuestDraftId,
  type ChatDraftContent,
  type CheckoutChatDraft,
  type GuestChatDraftSelection,
  type StoredChatDraft,
} from "./chatDraftStorage";
import { useCheckoutChatDraft } from "./useCheckoutChatDraft";
import { readCheckoutChatTransfer } from "../../handoff/catalogChatHandoff";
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
  waitingCheckoutSessionId: string | null;
  composerSendPhase: ChatComposerSendPhase;
  focusComposerRequestVersion: number;
  isAiImportRestartRequired: boolean;
  isAiImportAutoSendPending: boolean;
  replaceInputText: (nextInputText: string) => void;
  updateInputText: (updateDraftText: (currentInputText: string) => string) => void;
  replacePendingAttachments: (nextPendingAttachments: ReadonlyArray<PendingAttachment>) => boolean;
  moveDraftToSession: (sourceSessionId: string | null, sourceDraftUpdatedAt: number | null, targetSessionId: string, nextDraft: ChatDraftContent) => number | null;
  readActiveDraft: () => ChatDraft;
  prepareGuestChatDraft: (userId: string, workspaceId: string) => GuestChatDraftSelection;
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
  const { t } = useI18n();
  const activeWorkspaceId = appData.activeWorkspace?.workspaceId ?? null;
  const accountId = appData.session?.canonicalAccountId ?? appData.session?.userId ?? null;
  const userId = appData.session?.userId ?? null;
  const ownerScope = userId !== null && activeWorkspaceId !== null ? checkoutChatDraftScope(userId, activeWorkspaceId) : null;
  const isGuest = appData.session?.browserGuestCapabilities?.isGuest === true || appData.session?.authTransport === "guest";
  const hadGuestOwner = useMemo(() => isGuest && hasSavedBrowserGuestOwnership(), [isGuest, ownerScope]);
  const registered = appData.session?.profile?.email != null && !isGuest;
  const checkoutScope = appData.isSessionVerified && registered ? ownerScope : null;
  const checkout = useCheckoutChatDraft(ownerScope, activeWorkspaceId, appData.isSessionVerified, registered,
    canWriteGuestDraft, (reason) => appData.setErrorMessage(t(reason === "ownership"
      ? "chatPanel.transientErrors.sessionRestoring" : "appError.storageUnavailable.title")));
  const [pausedCheckoutId, setPausedCheckoutId] = useState<string | null>(null);
  const accountScope = useMemo(() => ({ accountId, userId }), [accountId, userId]);
  const session = useOptionalChatSession();
  const activeSessionId = session?.currentSessionId ?? null;
  const isHistorySessionSelected = session?.isHistorySessionSelected === true;
  const guestTarget = useMemo(() => (
    appData.isSessionVerified && isGuest && ownerScope !== null ? { scope: ownerScope, sessionId: activeSessionId } : null
  ), [appData.isSessionVerified, isGuest, ownerScope, activeSessionId, isHistorySessionSelected]);
  const draftScopeRef = useRef({ accountScope, workspaceId: activeWorkspaceId, checkoutScope, guestTarget });
  useLayoutEffect(() => {
    draftScopeRef.current = { accountScope, workspaceId: activeWorkspaceId, checkoutScope, guestTarget };
    return () => {
      draftScopeRef.current.checkoutScope = null;
      draftScopeRef.current.guestTarget = null;
    };
  }, [accountScope, activeWorkspaceId, checkoutScope, guestTarget]);
  const [draftsBySessionId, setDraftsBySessionId] = useState<Record<string, StoredChatDraft>>(() =>
    loadChatDraftWorkspaceState(activeWorkspaceId));
  const draftsBySessionIdRef = useRef<Readonly<Record<string, StoredChatDraft>>>(draftsBySessionId);
  const importDraft = useSessionBoundImportDraft(accountId, activeWorkspaceId, activeSessionId);
  const isHistoryLoaded = session?.isHistoryLoaded === true;
  const firstSessionEditor = useRef<string | null>(null);
  const transientDraft = checkout.unresolved;
  const occupied = readStoredChatDraftForSession(draftsBySessionId, activeSessionId) !== null
    || checkout.current?.sessionId === activeSessionId;
  const activeTransientDraft = isHistorySessionSelected || importDraft.activeDraft !== null
    || (occupied && transientDraft?.sessionId !== checkout.editorId) ? null : transientDraft;
  const isFirstSessionDraft = activeSessionId === null && checkout.current === null
    && activeTransientDraft?.sessionId === firstSessionEditor.current;
  const [composerSendPhase, setComposerSendPhase] = useState<ChatComposerSendPhase>("idle");
  const [focusComposerRequestVersion, setFocusComposerRequestVersion] = useState<number>(0);
  const previousDraftTargetRef = useRef<DraftTarget>({
    workspaceId: activeWorkspaceId,
    sessionId: activeSessionId,
  });
  const suppressedDraftCarryoverRef = useRef<(DraftTarget & { reason: "reset" | "navigate" }) | null>(null);

  useLayoutEffect(() => {
    const nextDraftsBySessionId = loadChatDraftWorkspaceState(activeWorkspaceId);
    draftsBySessionIdRef.current = nextDraftsBySessionId;
    setDraftsBySessionId(nextDraftsBySessionId);
    setComposerSendPhase("idle");
  }, [accountScope, activeWorkspaceId]);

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
      } else if (appData.isSessionVerified && activeWorkspaceId !== null && activeSessionId !== null
        && previousDraftTarget.sessionId !== null && activeTransientDraft === null && !isHistorySessionSelected) {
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

  const draft = getActiveDraft(activeWorkspaceId, activeSessionId, appData.isSessionVerified ? draftsBySessionId : {},
    activeTransientDraft, importDraft.activeDraft, checkout.current);
  const editingCheckout = checkout.current !== null && draft.sessionId === checkout.current.sessionId
    && draft.catalogHandoffId === checkout.current.draft.catalogHandoffId && draft.updatedAt === checkout.current.draft.updatedAt;

  function readActiveDraft(): ChatDraft {
    const activeDraft = getActiveDraft(activeWorkspaceId, activeSessionId, appData.isSessionVerified ? draftsBySessionIdRef.current : {},
      activeTransientDraft, importDraft.activeDraft, checkout.current);
    if (!appData.isSessionVerified) return activeDraft;
    const previousTarget = previousDraftTargetRef.current;
    if (hasChatDraftContent(activeDraft.inputText, activeDraft.pendingAttachments)
      || previousTarget.workspaceId !== activeWorkspaceId || previousTarget.sessionId === activeSessionId
      || suppressedDraftCarryoverRef.current?.sessionId === previousTarget.sessionId) return activeDraft;
    return getActiveDraft(activeWorkspaceId, previousTarget.sessionId, draftsBySessionIdRef.current, transientDraft, null, checkout.current);
  }

  function canWriteGuestDraft(): boolean {
    if (!isGuest) return true;
    // Storage events can arrive after an input event in another tab.
    const state = readBrowserGuestState();
    // A standalone session can start without an owner record. A retired owner cannot resume writes.
    if (state === null) return !hadGuestOwner && appData.isSessionVerified;
    return state.status === "owned" && state.owner.userId === userId && state.owner.workspaceId === activeWorkspaceId
      && state.owner.pending === null;
  }

  function prepareGuestChatDraft(sourceUserId: string, sourceWorkspaceId: string): GuestChatDraftSelection {
    const conflict = (): Error => new Error(t("chatPanel.errors.currentChatDraftConflict"));
    if (sourceUserId !== userId || sourceWorkspaceId !== activeWorkspaceId || guestTarget === null
      || draftScopeRef.current.guestTarget !== guestTarget || !hasSavedBrowserGuestOwnership() || !canWriteGuestDraft()
      || readScopedDraftChanges(guestTarget.scope).length !== 0) throw conflict();

    const activeDraft = readActiveDraft();
    // A storage event can update the editor while sign-in waits for the chat lock.
    if (activeDraft.sessionId !== draft.sessionId || activeDraft.updatedAt !== draft.updatedAt
      || activeDraft.catalogHandoffId !== draft.catalogHandoffId || !areChatDraftContentsEqual(activeDraft, draft)) throw conflict();
    const stored = readGuestDraftsForSignIn(sourceWorkspaceId);
    const emptyChatSessionId = guestTarget.sessionId ?? undefined;
    const scoped = Object.entries(readGuestDraftsForSignIn(guestTarget.scope));
    if (scoped.length > 0 || activeTransientDraft !== null) {
      if (scoped.length !== 1 || activeDraft.sessionBoundDraftId !== null
        || readStoredChatDraftForSession(stored, guestTarget.sessionId) !== null
        || readStoredChatDraftForSession(draftsBySessionIdRef.current, guestTarget.sessionId) !== null) throw conflict();
      const [[sessionId, saved]] = scoped;
      const paused = checkout.preparePaused(sessionId, saved);
      const source = activeTransientDraft?.draft ?? paused;
      if (source === undefined || saved.catalogHandoffId !== undefined || !matchesStoredDraft(saved, source)) throw conflict();
      if (activeTransientDraft === null) {
        if (hasChatDraftContent(activeDraft.inputText, activeDraft.pendingAttachments)) throw conflict();
      } else if (paused !== undefined || activeTransientDraft.sessionId !== sessionId || activeDraft.sessionId !== guestTarget.sessionId
        || activeDraft.updatedAt !== source.updatedAt || !areChatDraftContentsEqual(activeDraft, source)) throw conflict();
      if (source.pendingAttachments.some((item) => item.type === "binary")) throw new Error(t("chatPanel.attachmentsStayHere"));
      return { emptyChatSessionId, chatDraft: { storage: "scoped", sessionId, updatedAt: saved.updatedAt, draftId: createBrowserUuidV4() } };
    }

    if (activeDraft.sessionBoundDraftId !== null || !hasChatDraftContent(activeDraft.inputText, activeDraft.pendingAttachments)) {
      if (readStoredChatDraftForSession(stored, guestTarget.sessionId) !== null) throw conflict();
      return { emptyChatSessionId };
    }
    if (activeDraft.pendingAttachments.some((item) => item.type === "binary")) throw new Error(t("chatPanel.attachmentsStayHere"));
    const sessionId = activeDraft.sessionId;
    if (sessionId === null || sessionId !== guestTarget.sessionId) throw conflict();
    const source = stored[sessionId];
    if (source === undefined || source.updatedAt !== activeDraft.updatedAt || source.catalogHandoffId !== activeDraft.catalogHandoffId
      || (source.catalogHandoffId !== undefined && !isMarkedGuestDraftId(source.catalogHandoffId))
      || !areChatDraftContentsEqual(source, activeDraft)) throw conflict();
    const hash = guestDraftContentHash(source);
    return { chatDraft: {
      storage: "workspace", sessionId, updatedAt: source.updatedAt,
      ...(source.catalogHandoffId === undefined
        ? { draftId: unmarkedGuestDraftId(sessionId, source.updatedAt), unmarkedContentHash: hash }
        : { draftId: source.catalogHandoffId, markedContentHash: hash }),
    } };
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
    if (!canWriteGuestDraft()) throw new Error(t("chatPanel.transientErrors.sessionRestoring"));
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

  function replaceDraftForSession(sessionId: string | null, nextDraft: ChatDraftContent): boolean {
    if (!canWriteGuestDraft()) {
      appData.setErrorMessage(t("chatPanel.transientErrors.sessionRestoring"));
      return false;
    }
    if (sessionId === null || !appData.isSessionVerified || (activeTransientDraft !== null && sessionId === activeSessionId)) {
      if (activeTransientDraft === null) {
        firstSessionEditor.current = appData.isSessionVerified && sessionId === null && checkout.current === null
          && userId !== null && activeWorkspaceId !== null && readCheckoutChatTransfer(userId, activeWorkspaceId) === null
          ? checkout.editorId : null;
      }
      return checkout.replace(activeTransientDraft, activeTransientDraft?.sessionId ?? checkout.editorId, nextDraft) !== null;
    }

    if (importDraft.replaceForSession(sessionId, nextDraft)) {
      return true;
    }

    if (editingCheckout && checkout.current?.sessionId === sessionId) {
      return draftScopeRef.current.checkoutScope === checkoutScope && checkout.replace(checkout.current, sessionId, nextDraft) !== null;
    }

    const nextDraftsBySessionId = replaceChatDraftForSession(
      draftsBySessionIdRef.current,
      sessionId,
      nextDraft,
    );
    draftsBySessionIdRef.current = nextDraftsBySessionId;
    storeChatDraftWorkspaceState(activeWorkspaceId, nextDraftsBySessionId);
    setDraftsBySessionId(nextDraftsBySessionId);
    return true;
  }

  function carryDraftToSession(
    sourceSessionId: string,
    targetSessionId: string,
  ): void {
    if (!canWriteGuestDraft() || importDraft.readForSession(sourceSessionId) !== null || importDraft.readForSession(targetSessionId) !== null) {
      return;
    }

    const currentDraftsBySessionId = draftsBySessionIdRef.current;
    const targetDraft = readStoredChatDraftForSession(currentDraftsBySessionId, targetSessionId);
    if (targetDraft !== null) {
      return;
    }

    if (checkout.current?.sessionId === sourceSessionId && currentDraftsBySessionId[sourceSessionId] === undefined) {
      if (loadChatDraftWorkspaceState(activeWorkspaceId)[targetSessionId] === undefined) {
        checkout.replace(checkout.current, targetSessionId, checkout.current.draft);
      }
      return;
    }

    const carriedDraft = readStoredChatDraftForSession(currentDraftsBySessionId, sourceSessionId);
    if (carriedDraft === null) {
      return;
    }

    const targetDraftsBySessionId = replaceChatDraftForSession(
      currentDraftsBySessionId,
      targetSessionId,
      carriedDraft,
    );
    const nextDraftsBySessionId = replaceChatDraftForSession(
      targetDraftsBySessionId,
      sourceSessionId,
      createChatDraftContent("", []),
    );

    draftsBySessionIdRef.current = nextDraftsBySessionId;
    storeChatDraftWorkspaceState(activeWorkspaceId, nextDraftsBySessionId);
    setDraftsBySessionId(nextDraftsBySessionId);
  }

  function moveDraftToSession(
    sourceSessionId: string | null,
    sourceDraftUpdatedAt: number | null,
    targetSessionId: string,
    nextDraft: ChatDraftContent,
  ): number | null {
    if (!canWriteGuestDraft()) return null;
    const currentDraftsBySessionId = mergeStoredAndInMemoryDrafts(
      loadChatDraftWorkspaceState(activeWorkspaceId),
      draftsBySessionIdRef.current,
    );
    const existingTargetDraft = readStoredChatDraftForSession(currentDraftsBySessionId, targetSessionId);
    if (activeTransientDraft !== null && (!isFirstSessionDraft || sourceSessionId === null)) {
      if (existingTargetDraft !== null || sourceDraftUpdatedAt !== activeTransientDraft.draft.updatedAt
        || !areChatDraftContentsEqual(activeTransientDraft.draft, nextDraft)) return null;
      if (isFirstSessionDraft) {
        commitCatalogDrafts({ ...currentDraftsBySessionId, [targetSessionId]: activeTransientDraft.draft });
        checkout.replace(activeTransientDraft, activeTransientDraft.sessionId, createChatDraftContent("", []));
      }
      return sourceDraftUpdatedAt;
    }
    if (editingCheckout) {
      const current = checkout.matching(sourceSessionId, sourceDraftUpdatedAt, nextDraft);
      if (draftScopeRef.current.checkoutScope !== checkoutScope || current === null || existingTargetDraft !== null) return null;
      return sourceSessionId === targetSessionId ? sourceDraftUpdatedAt : checkout.replace(current, targetSessionId, nextDraft);
    }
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
    const scopedDraft = editingCheckout ? checkout.current : activeTransientDraft;
    if (scopedDraft !== null && (!isFirstSessionDraft || sessionId === null)) {
      if (sessionId === activeSessionId) checkout.clearSent(scopedDraft, expectedUpdatedAt, expectedDraft);
      return;
    }
    if (scope.workspaceId === activeWorkspaceId && sessionId !== null) {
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

    clearStoredChatDraftForSessionIfUnchanged(activeWorkspaceId, sessionId, expectedDraft, expectedUpdatedAt);
  }

  function clearDraftForSession(sessionId: string | null): void {
    // The New Chat reset runs both before and after the conversation switch.
    if (sessionId === null || !appData.isSessionVerified || (activeTransientDraft !== null && sessionId !== activeSessionId)) return;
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
    return replaceDraftForSession(activeSessionId, {
      inputText: currentInputText,
      pendingAttachments: nextPendingAttachments,
      catalogHandoffId: draft.catalogHandoffId,
    });
  }

  function clearDraft(): void {
    replaceDraftForSession(activeSessionId, createChatDraftContent("", []));
  }

  function replaceComposerSendPhase(nextSendPhase: ChatComposerSendPhase): void {
    setComposerSendPhase(nextSendPhase);
  }

  function requestComposerFocus(): void {
    setFocusComposerRequestVersion((currentVersion) => currentVersion + 1);
  }

  function suppressNextSessionDraftCarryover(sourceSessionId: string | null): void {
    if (editingCheckout && sourceSessionId === draft.sessionId) setPausedCheckoutId(draft.catalogHandoffId ?? null);
    if (activeTransientDraft !== null && sourceSessionId === activeSessionId) checkout.pause(activeTransientDraft);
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
        waitingCheckoutSessionId: checkout.current !== null && !editingCheckout
          && checkout.current.draft.catalogHandoffId !== pausedCheckoutId ? checkout.current.sessionId : null,
        composerSendPhase,
        focusComposerRequestVersion,
        isAiImportRestartRequired: importDraft.isRestartRequired,
        isAiImportAutoSendPending: importDraft.isAutoSendPending,
        replaceInputText,
        updateInputText,
        replacePendingAttachments,
        moveDraftToSession,
        readActiveDraft,
        prepareGuestChatDraft,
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
  transientDraft: CheckoutChatDraft | null,
  sessionBoundDraft: SessionBoundDraft | null,
  checkoutDraft: CheckoutChatDraft | null,
): ChatDraft {
  if (workspaceId === null) {
    return createEmptyChatDraft(null);
  }

  if (sessionBoundDraft === null && transientDraft !== null) {
    return {
      workspaceId,
      sessionId,
      inputText: transientDraft.draft.inputText,
      pendingAttachments: transientDraft.draft.pendingAttachments,
      catalogHandoffId: transientDraft.draft.catalogHandoffId,
      updatedAt: transientDraft.draft.updatedAt,
      sessionBoundDraftId: null,
    };
  }

  const resolvedDraft = sessionBoundDraft?.draft ?? readStoredChatDraftForSession(draftsBySessionId, sessionId)
    ?? (checkoutDraft?.sessionId === sessionId ? checkoutDraft.draft : null);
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
