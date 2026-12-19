import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { createBrowserUuidV4 } from "../../../browserUuid";
import { useAppData } from "../../../appData";
import {
  hasSavedBrowserGuestOwnership, holdGuestChatDraftInTab, readBrowserGuestState,
  readPendingGuestConversion, subscribeToBrowserGuestChanges, type GuestChatDraftBlocker,
} from "../../../appData/session/guest/browserGuestStorage";
import { useI18n } from "../../../i18n";
import { readCatalogChatGuestSignInUserId, subscribeToCatalogChatHandoff, readCheckoutChatTransfer } from "../../handoff/catalogChatHandoff";
import type { ChatDraftFileContent } from "../../attachments/ChatDraftFile";
import type { BinaryPendingAttachment, PendingAttachment } from "../../attachments/FileAttachment";
import {
  areChatDraftContentsEqual,
  arePersistableChatDraftsSaved,
  buildChatDraftSessionKey,
  checkoutChatDraftScope,
  clearStoredChatDraftForSessionIfUnchanged,
  createChatDraftContent,
  createUpdatedChatDraft,
  guestDraftContentHash,
  isChatDraftStorageError,
  isMarkedGuestDraftId,
  isMovedCheckoutSource,
  loadChatDraftWorkspaceState,
  loadStoredChatDraftForSession,
  matchesStoredDraft,
  persistableDraft,
  readGuestDraftsForSignIn,
  readScopedDraftChanges,
  readStoredChatDraftForSession,
  replaceChatDraftForSession,
  sameChatDraftRevision,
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

type DictationHold = Readonly<{ onHeld: (() => void) | undefined }>;

type DraftRecovery = Readonly<{
  attachment: ChatDraftFileContent;
  isCurrent: () => boolean;
  remove: () => void;
}>;

// Partial dismissal must not change the revision used for retries and late acceptance.
type ScopedRequest = CheckoutChatDraft & Readonly<{ remaining: ReadonlyArray<ChatDraftFileContent> }>;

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
  moveDraftToSession: (
    sourceSessionId: string | null, sourceDraftUpdatedAt: number | null, targetSessionId: string, nextDraft: ChatDraftContent,
    onMoved?: (target: StoredChatDraft) => void, expectedSource?: StoredChatDraft,
  ) => number | null;
  readActiveDraft: () => ChatDraft;
  requireGuestDraftReady: () => void;
  prepareGuestChatDraft: (userId: string, workspaceId: string) => GuestChatDraftSelection;
  guestSignInPending: boolean;
  setDictationHold: (hold: DictationHold | null) => void;
  otherDraftFiles: ReadonlyArray<DraftRecovery>;
  beginAttachmentPreparation: () => (() => void) | null;
  getDraftNavigationBlocker: () => GuestChatDraftBlocker | null;
  stageCatalogDraftForSession: (sessionId: string, draft: ChatDraftContent, source: StoredChatDraftTarget | null) => void;
  replaceDraftForSession: (sessionId: string | null, nextDraft: ChatDraftContent) => boolean;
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
    sessionId: string | null, expectedDraft: ChatDraftContent, expectedUpdatedAt: number | null, moved?: StoredChatDraft,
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
type WorkspaceDrafts = Readonly<Record<string, StoredChatDraft>>;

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
  const guestUserId = appData.session?.browserGuestCapabilities?.isGuest === true ? appData.session.userId : null;
  const heldUserId = useSyncExternalStore(subscribeToCatalogChatHandoff, readCatalogChatGuestSignInUserId);
  const guestConversionPending = useSyncExternalStore(subscribeToBrowserGuestChanges, isConvertingGuest);
  const guestSignInPending = guestUserId !== null && (heldUserId === guestUserId || guestConversionPending);
  const [dictationHold, setDictationHold] = useState<DictationHold | null>(null);
  const preparingFiles = useRef(0);
  const [isPreparingFiles, setPreparingFiles] = useState(false);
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
  // Only this editor owns the binary files when a protected draft is paused or replaced.
  const [scopedFiles, setScopedFiles] = useState<ReadonlyArray<BinaryPendingAttachment>>([]);
  const [scopedRequests, setScopedRequests] = useState<ReadonlyArray<ScopedRequest>>([]);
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
  const [draftsBySessionId, setDraftsBySessionId] = useState<WorkspaceDrafts>(() =>
    loadChatDraftWorkspaceState(activeWorkspaceId));
  const draftsBySessionIdRef = useRef<WorkspaceDrafts>(draftsBySessionId);
  const localDraftRevisions = useRef(new WeakMap<StoredChatDraft, StoredChatDraft | null>());
  const interruptedMoves = useRef(new WeakMap<StoredChatDraft, StoredChatDraftTarget>());
  const localImportPrompts = useRef(new WeakMap<StoredChatDraft, "original" | "edited">());
  const clearedImportSessionId = useRef<string | null>(null);
  useLayoutEffect(() => {
    clearedImportSessionId.current = null;
  }, [accountId, activeWorkspaceId, activeSessionId]);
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
    setWorkspaceDrafts(loadChatDraftWorkspaceState(activeWorkspaceId));
    setScopedFiles([]);
    setScopedRequests([]);
    setComposerSendPhase("idle");
  }, [accountScope, activeWorkspaceId]);

  function reconcileWorkspaceDrafts(stored: WorkspaceDrafts, local: WorkspaceDrafts, moving?: StoredChatDraft): WorkspaceDrafts {
    const retained = { ...local };
    for (const [id, draft] of Object.entries(local)) {
      if (draft === moving || !draft.parkedImportText || draft.pendingAttachments.some((item) => item.type === "binary")
        || matchesStoredDraft(stored[id], draft)) continue;
      if (activeWorkspaceId !== null && isMovedCheckoutSource(activeWorkspaceId, id, draft)) {
        delete retained[id];
      } else if (localImportPrompts.current.get(draft) === "edited" && !localDraftRevisions.current.has(draft)) {
        // Only edits made in this tab pin a parked prompt. A failed save already remembers its predecessor.
        localDraftRevisions.current.set(draft, persistableDraft(draft));
      }
    }
    return mergeStoredAndInMemoryDrafts(stored, retained, localDraftRevisions.current);
  }

  useEffect(() => {
    function reconcileDrafts(): void {
      setWorkspaceDrafts(reconcileWorkspaceDrafts(loadChatDraftWorkspaceState(activeWorkspaceId), draftsBySessionIdRef.current));
    }
    // A hold can start and end before React renders either state.
    let held = isGuestSignInHeld();
    const unsubscribeStorage = subscribeToChatDraftWorkspaceStateChanges((changedWorkspaceId) => {
      if (changedWorkspaceId !== activeWorkspaceId) return;
      held = isGuestSignInHeld();
      if (!held) reconcileDrafts();
    });
    if (guestUserId === null) return unsubscribeStorage;
    function onHoldChange(): void {
      const previous = held;
      held = isGuestSignInHeld();
      if (previous && !held) reconcileDrafts();
    }
    const unsubscribeGuest = subscribeToBrowserGuestChanges(onHoldChange);
    const unsubscribeHandoff = subscribeToCatalogChatHandoff(onHoldChange);
    return () => {
      unsubscribeStorage();
      unsubscribeGuest();
      unsubscribeHandoff();
    };
  }, [activeWorkspaceId, guestUserId]);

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
        if (suppression.reason === "reset") {
          importDraft.pauseForNavigation(previousDraftTarget.sessionId);
          importDraft.dismissRestart();
        }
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

  function requireGuestDraftReady(): void {
    const blocker = getDraftNavigationBlocker();
    if (blocker === "dictation") throw new Error(t("chatPanel.finishDictation"));
    if (blocker === "files") throw new Error(t("chatPanel.guestAttachmentSignIn"));
    if (blocker !== null || composerSendPhase !== "idle") throw new Error(t("chatPanel.errors.draftSaveFailed"));
  }

  function prepareGuestChatDraft(sourceUserId: string, sourceWorkspaceId: string): GuestChatDraftSelection {
    const conflict = (): Error => new Error(t("chatPanel.errors.currentChatDraftConflict"));
    if (sourceUserId !== userId || sourceWorkspaceId !== activeWorkspaceId || guestTarget === null
      || draftScopeRef.current.guestTarget !== guestTarget || !hasSavedBrowserGuestOwnership() || !canWriteGuestDraft()
      || readScopedDraftChanges(guestTarget.scope).length !== 0) throw conflict();

    requireGuestDraftReady();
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
      return { emptyChatSessionId, chatDraft: { storage: "scoped", sessionId, updatedAt: saved.updatedAt, draftId: createBrowserUuidV4() } };
    }

    if (activeDraft.sessionBoundDraftId !== null) throw conflict();
    if (!hasChatDraftContent(activeDraft.inputText, activeDraft.pendingAttachments)) {
      if (readStoredChatDraftForSession(stored, guestTarget.sessionId) !== null) throw conflict();
      return { emptyChatSessionId };
    }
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

  function lastSavedRevision(draft: StoredChatDraft | undefined): StoredChatDraft | null {
    if (draft === undefined) return null;
    const saved = localDraftRevisions.current.get(draft);
    return saved === undefined ? persistableDraft(draft) : saved;
  }

  function setWorkspaceDrafts(drafts: WorkspaceDrafts): void {
    draftsBySessionIdRef.current = drafts;
    setDraftsBySessionId(drafts);
  }

  function saveWorkspaceDrafts(
    previous: WorkspaceDrafts, next: WorkspaceDrafts, releasedImport?: SessionBoundDraft | null,
    moveTarget?: Readonly<{ sessionId: string; expected: StoredChatDraft | null }>,
  ): Readonly<{ drafts: WorkspaceDrafts; saved: boolean }> {
    const memory = { ...next };
    const changedIds = [...new Set([...Object.keys(previous), ...Object.keys(next)])]
      .filter((id) => previous[id] !== next[id]);
    const changes: Record<string, StoredChatDraft | undefined> = {};
    const revisions: Record<string, StoredChatDraft | null> = {};
    try {
      const stored = { ...previous };
      for (const id of changedIds) {
        const before = previous[id];
        const after = next[id];
        const releasing = releasedImport?.sessionId === id;
        const retyping = clearedImportSessionId.current === id && before === undefined;
        if (after !== undefined && (releasing || before?.parkedImportText || retyping)) {
          memory[id] = { ...after, parkedImportText: true };
        }
        const expected = releasing ? null : lastSavedRevision(before);
        const current = loadStoredChatDraftForSession(activeWorkspaceId, id, moveTarget === undefined ? expected : undefined);
        if (moveTarget?.sessionId === id) {
          const { expected } = moveTarget;
          const matches = expected === null ? current === null : current !== null && sameChatDraftRevision(current, expected);
          if (!matches) return { drafts: previous, saved: false };
        }
        if (retyping) clearedImportSessionId.current = null;
        if (current === null) delete stored[id];
        else stored[id] = current;
        const content = persistableDraft(memory[id]);
        const fileOnly = !releasing && samePersistedContent(before, memory[id]);
        if (fileOnly && before !== undefined && after !== undefined) {
          // Binary files live only in this tab, so the saved revision and its recovery state stay the same.
          memory[id] = { ...memory[id], updatedAt: before.updatedAt };
          const savedRevision = localDraftRevisions.current.get(before);
          if (savedRevision !== undefined) localDraftRevisions.current.set(memory[id], savedRevision);
          const interrupted = interruptedMoves.current.get(before);
          if (interrupted !== undefined) interruptedMoves.current.set(memory[id], interrupted);
          const prompt = localImportPrompts.current.get(before);
          if (prompt !== undefined) localImportPrompts.current.set(memory[id], prompt);
        } else if (content?.parkedImportText && moveTarget?.sessionId !== id) {
          const original = releasing && content.pendingAttachments.length === 0
            && content.inputText.trim() === releasedImport.originalContent.inputText;
          localImportPrompts.current.set(memory[id], original ? "original" : "edited");
        }
        const ownsCurrent = current !== null && expected !== null && sameChatDraftRevision(current, expected);
        const changedElsewhere = current === null ? expected !== null : !ownsCurrent;
        if (content !== null && changedElsewhere) {
          if (localImportPrompts.current.get(memory[id]) === "original") continue;
          // Preserve this tab's text until it is sent or discarded. Never adopt the peer's revision.
          if (releasing || before === undefined || !localDraftRevisions.current.has(before)) {
            appData.setErrorMessage(t("chatPanel.errors.currentChatDraftConflict"));
          }
          localDraftRevisions.current.set(memory[id], null);
          continue;
        }
        if (fileOnly) continue;
        if (content === null) {
          if (!ownsCurrent) continue;
          delete stored[id];
        } else {
          stored[id] = memory[id];
        }
        changes[id] = memory[id];
        revisions[id] = current;
      }
      if (moveTarget !== undefined && moveTarget.expected !== null) {
        changes[moveTarget.sessionId] = moveTarget.expected;
        revisions[moveTarget.sessionId] = moveTarget.expected;
      }
      if (Object.keys(changes).length === 0 || storeChatDraftWorkspaceState(activeWorkspaceId, changes, revisions)) {
        for (const id of Object.keys(changes)) {
          if (stored[id] !== undefined) continue;
          const remaining = loadStoredChatDraftForSession(activeWorkspaceId, id);
          if (remaining !== null) stored[id] = remaining;
        }
        return { drafts: mergeStoredAndInMemoryDrafts(stored, memory, localDraftRevisions.current), saved: true };
      }
    } catch (error) {
      if (!isChatDraftStorageError(error)) throw error;
    }
    appData.setErrorMessage(t("chatPanel.errors.draftSaveFailed"));
    for (const id of changedIds) {
      if (previous[id] !== undefined && persistableDraft(memory[id]) === null) memory[id] = previous[id];
      else localDraftRevisions.current.set(memory[id], lastSavedRevision(previous[id]));
    }
    return { drafts: memory, saved: false };
  }

  function isConvertingGuest(): boolean {
    return guestUserId !== null && readPendingGuestConversion()?.sourceUserId === guestUserId;
  }

  function isGuestSignInHeld(): boolean {
    return guestUserId !== null && (readCatalogChatGuestSignInUserId() === guestUserId || isConvertingGuest());
  }

  function beginAttachmentPreparation(): (() => void) | null {
    if (isGuestSignInHeld() || !canWriteGuestDraft()) return null;
    preparingFiles.current += 1;
    setPreparingFiles(true);
    return () => {
      preparingFiles.current -= 1;
      if (preparingFiles.current === 0) setPreparingFiles(false);
    };
  }

  function isDisplaced({ sessionId, draft: submitted }: ScopedRequest): boolean {
    return !(transientDraft !== null && matchesStoredDraft(submitted, transientDraft.draft))
      && !(checkout.current !== null && matchesStoredDraft(submitted, checkout.current.draft))
      && !arePersistableChatDraftsSaved(ownerScope, { [sessionId]: submitted });
  }

  const displacedRequests = scopedRequests.filter(isDisplaced);

  function getDraftNavigationBlocker(): GuestChatDraftBlocker | null {
    if (dictationHold !== null) return "dictation";
    const drafts = draftsBySessionIdRef.current;
    if (preparingFiles.current > 0 || importDraft.hasDrafts || scopedFiles.length > 0
      || Object.values(drafts).some((entry) => entry.pendingAttachments.some((item) => item.type === "binary"))) {
      return "files";
    }
    return displacedRequests.length === 0 && arePersistableChatDraftsSaved(activeWorkspaceId, drafts) ? null : "unsaved";
  }

  const draftBlocker = useMemo(getDraftNavigationBlocker,
    [activeWorkspaceId, draftsBySessionId, scopedFiles, displacedRequests.length, importDraft.hasDrafts, isPreparingFiles, dictationHold]);
  useLayoutEffect(() => {
    if (draftBlocker === null) return;
    function confirmUnload(event: BeforeUnloadEvent): void {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", confirmUnload);
    return () => window.removeEventListener("beforeunload", confirmUnload);
  }, [draftBlocker]);

  useLayoutEffect(() => {
    if (guestUserId === null || activeWorkspaceId === null || draftBlocker === null
      || typeof navigator.locks?.request !== "function") return;
    return holdGuestChatDraftInTab(guestUserId, activeWorkspaceId, draftBlocker, dictationHold?.onHeld);
  }, [guestUserId, activeWorkspaceId, draftBlocker, dictationHold]);

  function commitCatalogDraft(sessionId: string, draft: StoredChatDraft, source: StoredChatDraftTarget | null): void {
    try {
      const changes: Record<string, StoredChatDraft | undefined> = { [buildChatDraftSessionKey(sessionId)]: draft };
      const expected: Record<string, StoredChatDraft | null> = { [sessionId]: null };
      if (source !== null) {
        changes[source.sessionId] = undefined;
        expected[source.sessionId] = source.draft;
      }
      if (!storeChatDraftWorkspaceState(activeWorkspaceId, changes, expected)) {
        throw new Error(t("chatPanel.errors.draftSaveFailed"));
      }
      const stored = loadChatDraftWorkspaceState(activeWorkspaceId);
      if (source !== null && stored[source.sessionId] !== undefined) throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
      const local = { ...draftsBySessionIdRef.current };
      if (source !== null && local[source.sessionId] !== undefined && sameChatDraftRevision(local[source.sessionId], source.draft)) {
        delete local[source.sessionId];
      }
      setWorkspaceDrafts(reconcileWorkspaceDrafts(stored, local));
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
      throw new Error(t("chatPanel.errors.draftSaveFailed"), { cause: error });
    }
  }

  function stageCatalogDraftForSession(
    sessionId: string,
    nextDraft: ChatDraftContent,
    source: StoredChatDraftTarget | null,
  ): void {
    if (isGuestSignInHeld() || !canWriteGuestDraft()) throw new Error(t("chatPanel.transientErrors.sessionRestoring"));
    const currentDrafts = loadChatDraftWorkspaceState(activeWorkspaceId);
    if (currentDrafts[sessionId] !== undefined || draftsBySessionIdRef.current[sessionId] !== undefined) {
      throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
    }
    if (source !== null) {
      if (!matchesStoredDraft(currentDrafts[source.sessionId], source.draft)) {
        throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
      }
    }
    commitCatalogDraft(sessionId, createUpdatedChatDraft(nextDraft), source);
  }

  function replaceScopedFiles(previous: ReadonlyArray<PendingAttachment>, next: ReadonlyArray<PendingAttachment>): void {
    if (previous === next) return;
    const added = next.filter((item) => item.type === "binary");
    if (added.length > 0 || previous.some((item) => item.type === "binary")) {
      setScopedFiles((files) => [...files.filter((item) => !previous.includes(item)), ...added]);
    }
  }

  function forgetScopedRequest(draft: StoredChatDraft): void {
    setScopedRequests((requests) => requests.filter((item) => !matchesStoredDraft(item.draft, draft)));
  }

  function removeScopedPart(request: ScopedRequest, index: number): void {
    setScopedRequests((requests) => requests.flatMap((item) => {
      if (item !== request) return [item];
      const remaining = item.remaining.filter((_, position) => position !== index);
      return remaining.length === 0 ? [] : [{ ...item, remaining }];
    }));
  }

  function replaceScopedDraft(previous: CheckoutChatDraft | null, sessionId: string, next: ChatDraftContent): number | null {
    const revision = checkout.replace(previous, sessionId, next);
    if (revision !== null) {
      if (previous !== null && scopedRequests.length > 0) forgetScopedRequest(previous.draft);
      replaceScopedFiles(previous?.draft.pendingAttachments ?? [], next.pendingAttachments);
    }
    return revision;
  }

  function replaceDraftForSession(sessionId: string | null, nextDraft: ChatDraftContent): boolean {
    if (isGuestSignInHeld()) return false;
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
      return replaceScopedDraft(activeTransientDraft, activeTransientDraft?.sessionId ?? checkout.editorId, nextDraft) !== null;
    }

    const previous = draftsBySessionIdRef.current;
    const previousImport = importDraft.readForSession(sessionId);
    if (sessionId === activeSessionId && (previousImport !== null || previous[sessionId]?.parkedImportText)) {
      clearedImportSessionId.current = hasChatDraftContent(nextDraft.inputText, nextDraft.pendingAttachments) ? null : sessionId;
    }
    if (importDraft.replaceForSession(sessionId, nextDraft)) return true;

    if (editingCheckout && checkout.current?.sessionId === sessionId) {
      return draftScopeRef.current.checkoutScope === checkoutScope && replaceScopedDraft(checkout.current, sessionId, nextDraft) !== null;
    }

    const next = replaceChatDraftForSession(previous, sessionId, nextDraft);
    const result = saveWorkspaceDrafts(previous, next, previousImport);
    setWorkspaceDrafts(result.drafts);
    return result.saved || result.drafts[sessionId] !== previous[sessionId];
  }

  function carryDraftToSession(
    sourceSessionId: string,
    targetSessionId: string,
  ): void {
    if (isGuestSignInHeld() || !canWriteGuestDraft() || importDraft.readForSession(sourceSessionId) !== null
      || importDraft.readForSession(targetSessionId) !== null) {
      return;
    }

    const currentDraftsBySessionId = draftsBySessionIdRef.current;
    const targetDraft = readStoredChatDraftForSession(currentDraftsBySessionId, targetSessionId);
    if (targetDraft !== null || checkout.current?.sessionId === targetSessionId) {
      return;
    }

    if (checkout.current?.sessionId === sourceSessionId && currentDraftsBySessionId[sourceSessionId] === undefined) {
      if (loadChatDraftWorkspaceState(activeWorkspaceId)[targetSessionId] === undefined) {
        checkout.replace(checkout.current, targetSessionId, checkout.current.draft);
      }
      return;
    }

    const carriedDraft = currentDraftsBySessionId[sourceSessionId];
    if (carriedDraft !== undefined) {
      moveDraftToSession(sourceSessionId, carriedDraft.updatedAt, targetSessionId, carriedDraft, undefined, carriedDraft);
    }
  }

  function moveDraftToSession(
    sourceSessionId: string | null,
    sourceDraftUpdatedAt: number | null,
    targetSessionId: string,
    nextDraft: ChatDraftContent,
    onMoved?: (target: StoredChatDraft) => void, expectedSource?: StoredChatDraft,
  ): number | null {
    if (isGuestSignInHeld() || !canWriteGuestDraft()) return null;
    const storedDrafts = loadChatDraftWorkspaceState(activeWorkspaceId);
    const local = draftsBySessionIdRef.current;
    const source = sourceSessionId === null ? undefined : local[sourceSessionId];
    const moving = source?.updatedAt === sourceDraftUpdatedAt && areChatDraftContentsEqual(source, nextDraft) ? source : undefined;
    const currentDraftsBySessionId = reconcileWorkspaceDrafts(storedDrafts, local, moving);
    const existingTargetDraft = readStoredChatDraftForSession(currentDraftsBySessionId, targetSessionId);
    if (activeTransientDraft !== null && (!isFirstSessionDraft || sourceSessionId === null)) {
      if (existingTargetDraft !== null || sourceDraftUpdatedAt !== activeTransientDraft.draft.updatedAt
        || !areChatDraftContentsEqual(activeTransientDraft.draft, nextDraft)) return null;
      if (isFirstSessionDraft) {
        const result = saveWorkspaceDrafts(currentDraftsBySessionId,
          { ...currentDraftsBySessionId, [targetSessionId]: activeTransientDraft.draft }, null,
          { sessionId: targetSessionId, expected: null });
        if (!result.saved) return null;
        setWorkspaceDrafts(result.drafts);
        if (replaceScopedDraft(activeTransientDraft, activeTransientDraft.sessionId, createChatDraftContent("", [])) === null) return null;
        onMoved?.(result.drafts[targetSessionId]);
      }
      return sourceDraftUpdatedAt;
    }
    if (editingCheckout) {
      const current = checkout.matching(sourceSessionId, sourceDraftUpdatedAt, nextDraft);
      if (draftScopeRef.current.checkoutScope !== checkoutScope || current === null || existingTargetDraft !== null) return null;
      return sourceSessionId === targetSessionId ? sourceDraftUpdatedAt : checkout.replace(current, targetSessionId, nextDraft);
    }
    const sourceDraft = sourceSessionId === null ? undefined : currentDraftsBySessionId[buildChatDraftSessionKey(sourceSessionId)];
    const submitted = expectedSource ?? (sourceSessionId === null ? undefined : draftsBySessionId[sourceSessionId]);
    const matchesSourceRevision = sourceDraft !== undefined && submitted !== undefined
      && submitted.revisionId === sourceDraft.revisionId
      && sourceDraft.updatedAt === sourceDraftUpdatedAt
      && areChatDraftContentsEqual(toPersistableChatDraftContent(sourceDraft), toPersistableChatDraftContent(nextDraft));
    const matchesSourceAndFiles = matchesSourceRevision && areChatDraftContentsEqual(sourceDraft, nextDraft);
    const movingImport = matchesSourceRevision && sourceDraft.parkedImportText === true;
    const interrupted = sourceDraft === undefined ? undefined : interruptedMoves.current.get(sourceDraft);
    if (sourceSessionId === targetSessionId) return matchesSourceAndFiles ? sourceDraft.updatedAt : null;
    if (matchesSourceRevision && !matchesSourceAndFiles) return null;
    if (interrupted?.sessionId === targetSessionId) {
      const savedTarget = storedDrafts[targetSessionId];
      if (!matchesSourceAndFiles || savedTarget === undefined || !sameChatDraftRevision(savedTarget, interrupted.draft)
        || existingTargetDraft === null || !sameChatDraftRevision(existingTargetDraft, interrupted.draft)) return null;
    } else if (existingTargetDraft !== null || storedDrafts[targetSessionId] !== undefined) {
      // Equal text alone does not identify a copy created by this move.
      return null;
    }
    const catalogHandoffId = existingTargetDraft?.catalogHandoffId
      ?? (matchesSourceRevision ? sourceDraft.catalogHandoffId : undefined);
    const targetDraftsBySessionId = replaceChatDraftForSession(
      currentDraftsBySessionId,
      targetSessionId,
      catalogHandoffId === undefined ? nextDraft : { ...nextDraft, catalogHandoffId },
    );
    const nextDraftsBySessionId = { ...targetDraftsBySessionId };
    if (matchesSourceRevision) {
      delete nextDraftsBySessionId[buildChatDraftSessionKey(sourceSessionId)];
      if (movingImport) {
        nextDraftsBySessionId[targetSessionId] = { ...targetDraftsBySessionId[targetSessionId], parkedImportText: true };
      }
    }
    const result = saveWorkspaceDrafts(currentDraftsBySessionId, nextDraftsBySessionId, null, {
      sessionId: targetSessionId, expected: storedDrafts[targetSessionId] ?? null,
    });
    if (!result.saved) {
      // The destination can be durable even when deleting the source fails.
      const copy = persistableDraft(result.drafts[targetSessionId]);
      if (matchesSourceRevision && existingTargetDraft === null && copy !== null
        && arePersistableChatDraftsSaved(activeWorkspaceId, { [targetSessionId]: copy })) {
        interruptedMoves.current.set(sourceDraft, { sessionId: targetSessionId, draft: copy });
      }
      return null;
    }
    const target = result.drafts[targetSessionId];
    if (target !== undefined && matchesSourceRevision && localDraftRevisions.current.has(sourceDraft)) {
      localDraftRevisions.current.set(target, persistableDraft(target));
    }
    const prompt = movingImport ? localImportPrompts.current.get(sourceDraft) : undefined;
    if (target !== undefined && prompt !== undefined) localImportPrompts.current.set(target, prompt);
    setWorkspaceDrafts(result.drafts);
    if (target !== undefined) onMoved?.(target);
    return target?.updatedAt ?? null;
  }

  function clearSentDraftIfUnchanged(
    sessionId: string | null,
    expectedDraft: ChatDraftContent,
    expectedUpdatedAt: number | null,
    moved?: StoredChatDraft,
  ): void {
    const scope = draftScopeRef.current;
    if (scope.accountScope !== accountScope) return;
    const scopedDraft = editingCheckout ? checkout.current : activeTransientDraft;
    if (scopedDraft !== null && (!isFirstSessionDraft || sessionId === null)) {
      if (sessionId === activeSessionId && scopedDraft.draft.updatedAt === expectedUpdatedAt
        && areChatDraftContentsEqual(scopedDraft.draft, expectedDraft)) {
        checkout.clearSent(scopedDraft, expectedUpdatedAt, expectedDraft);
        forgetScopedRequest(scopedDraft.draft);
        replaceScopedFiles(expectedDraft.pendingAttachments, []);
      }
      return;
    }
    if (sessionId === null) return;

    // The send callback closes over the submitted render. The live editor may
    // already contain a different revision with exactly the same timestamp and text.
    const submitted = moved ?? draftsBySessionId[sessionId];
    if (submitted === undefined || submitted.updatedAt !== expectedUpdatedAt
      || !areChatDraftContentsEqual(submitted, expectedDraft)) return;
    const sameWorkspace = scope.workspaceId === activeWorkspaceId;
    const memory = (sameWorkspace ? draftsBySessionIdRef.current : draftsBySessionId)[sessionId];
    if (memory !== undefined && memory.updatedAt === expectedUpdatedAt && !sameChatDraftRevision(memory, submitted)) return;
    const saved = lastSavedRevision(submitted);
    const result = clearStoredChatDraftForSessionIfUnchanged(
      activeWorkspaceId, sessionId, saved ?? expectedDraft, saved?.updatedAt ?? null,
    );
    if (result.status === "failed") {
      appData.setErrorMessage(t("chatPanel.errors.draftSaveFailed"));
      return;
    }
    if (!sameWorkspace || memory === undefined || !sameChatDraftRevision(memory, submitted)) return;

    const nextDrafts = { ...draftsBySessionIdRef.current };
    if (result.remaining === null) delete nextDrafts[sessionId];
    else nextDrafts[sessionId] = result.remaining;
    setWorkspaceDrafts(nextDrafts);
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
    if (isGuestSignInHeld()) return false;
    const currentSessionBoundDraft = importDraft.readForSession(activeSessionId);
    if (draft.sessionBoundDraftId !== null && currentSessionBoundDraft?.id !== draft.sessionBoundDraftId) {
      return false;
    }

    const current = currentSessionBoundDraft?.draft ?? activeTransientDraft?.draft
      ?? readStoredChatDraftForSession(draftsBySessionIdRef.current, activeSessionId) ?? draft;
    return replaceDraftForSession(activeSessionId, {
      inputText: current.inputText,
      pendingAttachments: nextPendingAttachments,
      catalogHandoffId: current.catalogHandoffId,
    });
  }

  const ownsRecovery = useSyncExternalStore(subscribeToBrowserGuestChanges, () =>
    appData.isSessionVerified && ownerScope !== null && canWriteGuestDraft());
  const currentRecoveries = useRef<ReadonlyArray<DraftRecovery> | null>(null);
  const otherDraftFiles: Array<DraftRecovery> = [];
  useLayoutEffect(() => {
    currentRecoveries.current = otherDraftFiles;
    return () => { currentRecoveries.current = null; };
  }, [otherDraftFiles]);

  function addRecovery(attachment: ChatDraftFileContent, remove: () => void, matchesEntry?: () => boolean): void {
    const isCurrent = (): boolean => currentRecoveries.current === otherDraftFiles && !isGuestSignInHeld()
      && canWriteGuestDraft() && matchesEntry?.() !== false;
    otherDraftFiles.push({ attachment, isCurrent, remove: () => { if (isCurrent()) remove(); } });
  }

  function addSessionRecovery(sessionId: string, entry: StoredChatDraft): void {
    if (sessionId === activeSessionId) return;
    const matchesEntry = (): boolean =>
      (importDraft.readForSession(sessionId)?.draft ?? draftsBySessionIdRef.current[sessionId]) === entry;
    const recoverPrompt = entry.parkedImportText || localDraftRevisions.current.has(entry);
    for (const [index, attachment] of entry.pendingAttachments.entries()) {
      if (attachment.type === "card" && !recoverPrompt) continue;
      addRecovery(attachment, () => replaceDraftForSession(sessionId, {
        ...entry, pendingAttachments: entry.pendingAttachments.filter((_, position) => position !== index),
      }), matchesEntry);
    }
    if (recoverPrompt && entry.inputText.trim() !== "" && !entry.pendingAttachments.some((item) => item.type === "binary")) {
      addRecovery({ type: "text", inputText: entry.inputText },
        () => replaceDraftForSession(sessionId, { ...entry, inputText: "" }), matchesEntry);
    }
  }

  if (ownsRecovery && draftScopeRef.current.accountScope === accountScope && draftScopeRef.current.workspaceId === activeWorkspaceId) {
    for (const [id, entry] of Object.entries(draftsBySessionId)) addSessionRecovery(id, entry);
    for (const entry of importDraft.otherDrafts) addSessionRecovery(entry.sessionId, entry.draft);
    for (const request of displacedRequests) {
      for (const [index, attachment] of request.remaining.entries()) {
        addRecovery(attachment, () => removeScopedPart(request, index), () => isDisplaced(request));
      }
    }
    for (const attachment of scopedFiles) {
      if (draft.pendingAttachments.includes(attachment)) continue;
      addRecovery(attachment, () => {
        const hidden = [transientDraft, checkout.current].find((item) => item?.draft.pendingAttachments.includes(attachment));
        if (hidden == null) replaceScopedFiles([attachment], []);
        else replaceScopedDraft(hidden, hidden.sessionId, {
          ...hidden.draft, pendingAttachments: hidden.draft.pendingAttachments.filter((item) => item !== attachment),
        });
      });
    }
  }

  function clearDraft(): void {
    replaceDraftForSession(activeSessionId, createChatDraftContent("", []));
  }

  function replaceComposerSendPhase(nextSendPhase: ChatComposerSendPhase): void {
    // A refusal can arrive on either side of a storage event.
    const scoped = editingCheckout ? checkout.current : activeTransientDraft;
    if (nextSendPhase === "preparingSend" && scoped !== null) {
      const submitted = persistableDraft(scoped.draft);
      if (submitted !== null) {
        const remaining: Array<ChatDraftFileContent> = [...submitted.pendingAttachments];
        if (submitted.inputText.trim() !== "") remaining.push({ type: "text", inputText: submitted.inputText });
        setScopedRequests((requests) => requests.some((item) => sameChatDraftRevision(item.draft, submitted))
          ? requests : [...requests, { sessionId: scoped.sessionId, draft: submitted, remaining }]);
      }
    } else if (nextSendPhase === "preparingSend" && draft.sessionBoundDraftId === null && activeSessionId !== null) {
      const sent = draftsBySessionIdRef.current[activeSessionId];
      if (sent !== undefined && localImportPrompts.current.get(sent) !== "original"
        && sent.updatedAt === draft.updatedAt && areChatDraftContentsEqual(sent, draft)) {
        localDraftRevisions.current.set(sent, lastSavedRevision(sent));
      }
    }
    setComposerSendPhase(nextSendPhase);
  }

  function requestComposerFocus(): void {
    setFocusComposerRequestVersion((currentVersion) => currentVersion + 1);
  }

  function suppressNextSessionDraftCarryover(sourceSessionId: string | null): void {
    if (editingCheckout && sourceSessionId === draft.sessionId) setPausedCheckoutId(draft.catalogHandoffId ?? null);
    if (activeTransientDraft !== null && sourceSessionId === activeSessionId) {
      checkout.pause({ ...activeTransientDraft, draft: {
        ...activeTransientDraft.draft, ...toPersistableChatDraftContent(activeTransientDraft.draft),
      } });
    }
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
        requireGuestDraftReady,
        prepareGuestChatDraft,
        guestSignInPending,
        setDictationHold,
        otherDraftFiles,
        beginAttachmentPreparation,
        getDraftNavigationBlocker,
        stageCatalogDraftForSession,
        replaceDraftForSession,
        stageAiImportDraft: (sessionId, content) => !isGuestSignInHeld() && canWriteGuestDraft() && importDraft.stage(sessionId, content),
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

function samePersistedContent(before: StoredChatDraft | undefined, after: StoredChatDraft | undefined): boolean {
  const left = toPersistableChatDraftContent(before ?? createChatDraftContent("", []));
  const right = toPersistableChatDraftContent(after ?? createChatDraftContent("", []));
  if (!hasChatDraftContent(left.inputText, left.pendingAttachments)
    && !hasChatDraftContent(right.inputText, right.pendingAttachments)) return true;
  return before?.parkedImportText === after?.parkedImportText
    && left.catalogHandoffId === right.catalogHandoffId && areChatDraftContentsEqual(left, right);
}

function mergeStoredAndInMemoryDrafts(
  storedDraftsBySessionId: Readonly<Record<string, StoredChatDraft>>,
  memoryDraftsBySessionId: Readonly<Record<string, StoredChatDraft>>,
  localDraftRevisions: WeakMap<StoredChatDraft, StoredChatDraft | null>,
): Record<string, StoredChatDraft> {
  const nextDraftsBySessionId = { ...storedDraftsBySessionId };
  for (const [sessionId, memoryDraft] of Object.entries(memoryDraftsBySessionId)) {
    // Another tab can clear the saved text without ever seeing this tab's file or latest edit.
    if (localDraftRevisions.has(memoryDraft) || memoryDraft.pendingAttachments.some((item) => item.type === "binary")) {
      nextDraftsBySessionId[sessionId] = memoryDraft;
      continue;
    }
    const storedDraft = storedDraftsBySessionId[sessionId];
    if (storedDraft !== undefined && sameChatDraftRevision(storedDraft, memoryDraft)) {
      nextDraftsBySessionId[sessionId] = memoryDraft;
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
