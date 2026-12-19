import { useLayoutEffect, useMemo, useReducer, useSyncExternalStore } from "react";
import { createBrowserUuidV4 } from "../../../browserUuid";
import { isCheckoutChatDraftAwaitingClaim, reservedGuestEditorId, subscribeToCatalogChatHandoff } from "../../handoff/catalogChatHandoff";
import { withChatSessionWarmStartLock } from "../../sessionController/lifecycle/warmStart";
import { hasChatDraftContent } from "../chatComposerState";
import {
  areChatDraftContentsEqual,
  createChatDraftContent,
  createUpdatedChatDraft,
  isPendingScopedDraftChange,
  loadChatDraftWorkspaceState,
  matchesStoredDraft,
  readCheckoutChatDraft,
  readScopedDraftChanges,
  replaceCheckoutChatDraft,
  stageScopedDraftChange,
  subscribeToChatDraftWorkspaceStateChanges,
  toPersistableChatDraftContent,
  type ChatDraftContent,
  type CheckoutChatDraft,
  type StoredChatDraft,
} from "./chatDraftStorage";

// Every writer takes the handoff lock. A stale edit forks into this editor's own
// session. Further edits and an accepted send can only change that exact fork.
function publishChanges(scope: string, workspaceId: string): void {
  for (const change of readScopedDraftChanges(scope)) {
    const { key, recoveryId } = change;
    let { expected, next } = change;
    const draftId = expected?.draft.catalogHandoffId ?? next?.draft.catalogHandoffId;
    if (draftId !== undefined && isCheckoutChatDraftAwaitingClaim(scope, draftId)) continue;
    const move = next !== null && expected !== null && expected.sessionId !== next.sessionId;
    if (!move && draftId !== undefined && expected !== null) {
      // Rebinding a conversation does not change the revision an edit or acceptance refers to.
      const saved = readCheckoutChatDraft(scope);
      if (saved !== null && matchesStoredDraft(saved.draft, expected.draft)) {
        expected = saved;
        if (next !== null) next = { ...next, sessionId: saved.sessionId };
      }
    }
    if (move && next !== null) {
      if (loadChatDraftWorkspaceState(workspaceId)[next.sessionId] === undefined) {
        replaceCheckoutChatDraft(scope, expected, next);
      }
    } else if (!replaceCheckoutChatDraft(scope, expected, next)) {
      const drafts = loadChatDraftWorkspaceState(scope);
      const previous = drafts[recoveryId];
      const recovered = next === null ? null : {
        sessionId: recoveryId, draft: { ...next.draft, catalogHandoffId: undefined },
      };
      if (expected !== null && matchesStoredDraft(previous, { ...expected.draft, catalogHandoffId: undefined })) {
        replaceCheckoutChatDraft(scope, { sessionId: recoveryId, draft: previous }, recovered);
      } else if (next !== null && recovered !== null && !matchesStoredDraft(drafts[next.sessionId], next.draft)
        && !matchesStoredDraft(previous, recovered.draft) && !replaceCheckoutChatDraft(scope, null, recovered)) {
        throw new Error("Could not save a competing chat draft in this browser.");
      }
    }
    window.localStorage.removeItem(key);
  }
}

function keepLocalAttachments(saved: CheckoutChatDraft | null, local: CheckoutChatDraft | null): CheckoutChatDraft | null {
  if (local === null) return saved;
  if (saved !== null) {
    return saved.sessionId === local.sessionId && matchesStoredDraft(saved.draft, local.draft) ? local : saved;
  }
  const content = toPersistableChatDraftContent(local.draft);
  return hasChatDraftContent(content.inputText, content.pendingAttachments) ? null : local;
}

function pausedGuestDraftKey(scope: string, sessionId: string): string {
  return `flashcards-chat-paused:${scope}:${sessionId}`;
}

export function useCheckoutChatDraft(
  scope: string | null, workspaceId: string | null, verified: boolean, registered: boolean,
  canWrite: () => boolean, reportFailure: (reason: "storage" | "ownership") => void,
) {
  const coordinated = typeof navigator.locks?.request === "function";
  const state = useMemo(() => ({
    current: null as CheckoutChatDraft | null,
    unresolved: null as CheckoutChatDraft | null,
    editorId: createBrowserUuidV4(),
    recoveryId: createBrowserUuidV4(),
    paused: new Map<string, StoredChatDraft>(),
    privateKey: null as string | null,
    pending: 0,
    active: false,
    verified: false,
  }), [scope]);
  const draftId = state.current?.draft.catalogHandoffId;
  const recoveryId = state.recoveryId;
  const awaitingClaim = useSyncExternalStore(subscribeToCatalogChatHandoff, () =>
    scope !== null && draftId !== undefined && isCheckoutChatDraftAwaitingClaim(scope, draftId));
  const [, update] = useReducer((version: number) => version + 1, 0);

  function readPaused(sessionId: string, saved: StoredChatDraft): StoredChatDraft | undefined {
    const local = state.paused.get(sessionId);
    if (registered || scope === null || local?.updatedAt === saved.updatedAt) return local;
    return window.sessionStorage.getItem(pausedGuestDraftKey(scope, sessionId)) === String(saved.updatedAt) ? saved : undefined;
  }

  function saveGuestPause(sessionId: string, updatedAt: number): boolean {
    if (registered || scope === null) return true;
    try {
      const key = pausedGuestDraftKey(scope, sessionId);
      const revision = String(updatedAt);
      if (window.sessionStorage.getItem(key) !== revision) window.sessionStorage.setItem(key, revision);
      return true;
    } catch (error) {
      reportStorageFailure(error);
      return false;
    }
  }

  function preparePaused(sessionId: string, saved: StoredChatDraft): StoredChatDraft | undefined {
    const paused = readPaused(sessionId, saved);
    return paused !== undefined && saveGuestPause(sessionId, paused.updatedAt) ? paused : undefined;
  }

  function reload(): void {
    if (!state.active || !state.verified || scope === null || state.pending > 0) return;
    if (!coordinated) {
      if (registered && readCheckoutChatDraft(scope) !== null) reportFailure("storage");
      return;
    }
    const drafts = loadChatDraftWorkspaceState(scope);
    state.current = keepLocalAttachments(registered ? readCheckoutChatDraft(scope) : null, state.current);
    if (drafts[state.recoveryId] !== undefined) {
      state.editorId = state.recoveryId;
      state.recoveryId = createBrowserUuidV4();
    }
    const reserved = registered ? reservedGuestEditorId(scope) : undefined;
    const sessionId = drafts[state.editorId] !== undefined && state.editorId !== reserved ? state.editorId
      : Object.keys(drafts).find((id) => id !== reserved && drafts[id].catalogHandoffId === undefined
        && readPaused(id, drafts[id]) === undefined);
    state.unresolved = keepLocalAttachments(sessionId === undefined ? null : { sessionId, draft: drafts[sessionId] }, state.unresolved);
    update();
  }

  function reportStorageFailure(error: unknown): void {
    console.error("Could not save chat draft changes", { workspaceId, error });
    if (state.active) reportFailure("storage");
  }

  function publish(): void {
    if (scope === null || workspaceId === null || !verified || !coordinated) return;
    state.privateKey = null;
    state.pending += 1;
    void withChatSessionWarmStartLock(() => {
      if (canWrite()) publishChanges(scope, workspaceId);
    }).then(() => {
      state.pending -= 1;
      reload();
    }, (error: unknown) => {
      state.pending -= 1;
      reportStorageFailure(error);
    });
  }

  useLayoutEffect(() => {
    state.active = true;
    if (state.verified && !verified) {
      // A peer may now own the last published revision. Start private typing in a fresh slot.
      state.editorId = createBrowserUuidV4();
      state.recoveryId = createBrowserUuidV4();
      state.privateKey = null;
      update();
    }
    state.verified = verified;
    const unsubscribe = subscribeToChatDraftWorkspaceStateChanges((changed) => {
      if (changed === scope) reload();
      else if (verified && coordinated && scope !== null && isPendingScopedDraftChange(scope, changed)) publish();
    });
    try {
      if (verified && coordinated && scope !== null && readScopedDraftChanges(scope).length > 0) publish();
      else reload();
    } catch (error) {
      reportStorageFailure(error);
    }
    return () => {
      state.active = false;
      unsubscribe();
    };
  }, [scope, state, verified, registered, coordinated, awaitingClaim]);

  function replace(expected: CheckoutChatDraft | null, sessionId: string, content: ChatDraftContent): number | null {
    if (scope === null || workspaceId === null) return null;
    const checkout = expected?.draft.catalogHandoffId !== undefined;
    if (checkout && (!verified || !registered || !coordinated)) return null;
    const current = checkout ? state.current : state.unresolved;
    const isCurrent = expected === null || (current?.sessionId === expected.sessionId
      && current.draft.catalogHandoffId === expected.draft.catalogHandoffId && current.draft.updatedAt === expected.draft.updatedAt
      && areChatDraftContentsEqual(current.draft, expected.draft));
    const hasContent = hasChatDraftContent(content.inputText, content.pendingAttachments);
    // An accepted send can outlive this editor. Its deletion still compares the captured revision under the lock.
    if (!isCurrent && (hasContent || !verified || !coordinated)) return null;
    const edit = createUpdatedChatDraft({ ...content, catalogHandoffId: expected?.draft.catalogHandoffId }, expected?.draft.updatedAt);
    const draft = expected !== null && expected.sessionId !== sessionId ? expected.draft : edit;
    const next = hasContent ? { sessionId, draft } : null;
    try {
      // A verified peer can publish any revision, even while this editor awaits verification.
      const privateKey = coordinated ? null : state.privateKey;
      const previous = privateKey !== null && window.localStorage.getItem(privateKey) !== null ? null : expected;
      const key = stageScopedDraftChange(scope, { expected: previous, next, recoveryId, revision: edit.updatedAt });
      // Staging is synchronous so a closing tab cannot lose text. If a peer drained while
      // this writer was suspended, withdraw only this unaccepted edit, never its predecessor.
      if (!canWrite()) {
        if (key !== null) window.localStorage.removeItem(key);
        if (state.active) reportFailure("ownership");
        return null;
      }
      if (privateKey !== null) window.localStorage.removeItem(privateKey);
      state.privateKey = coordinated ? null : key;
    } catch (error) {
      reportStorageFailure(error);
      return null;
    }
    if (isCurrent) {
      if (checkout) state.current = next;
      else state.unresolved = next;
      if (state.active) update();
    }
    publish();
    return draft.updatedAt;
  }

  function pause(draft: CheckoutChatDraft): void {
    if (state.unresolved?.sessionId !== draft.sessionId) return;
    // The auth gate unmounts this editor. Only the pause belongs to this tab.
    state.paused.set(draft.sessionId, draft.draft);
    saveGuestPause(draft.sessionId, draft.draft.updatedAt);
    state.unresolved = null;
    state.editorId = createBrowserUuidV4();
    state.privateKey = null;
    update();
    reload();
  }

  function matching(sessionId: string | null, updatedAt: number | null, content: ChatDraftContent): CheckoutChatDraft | null {
    const current = state.current;
    return current !== null && current.draft.catalogHandoffId === draftId
      && current.sessionId === sessionId && current.draft.updatedAt === updatedAt
      && areChatDraftContentsEqual(current.draft, content) ? current : null;
  }

  function clearSent(source: CheckoutChatDraft, updatedAt: number | null, content: ChatDraftContent): void {
    if (source.draft.updatedAt === updatedAt && areChatDraftContentsEqual(source.draft, content)) {
      replace(source, source.sessionId, createChatDraftContent("", []));
    }
  }

  return {
    current: verified && registered && coordinated && !awaitingClaim ? state.current : null,
    unresolved: verified || (!state.verified && state.unresolved?.sessionId === state.editorId) ? state.unresolved : null,
    editorId: state.editorId,
    preparePaused,
    matching,
    pause,
    clearSent,
    replace,
  };
}
