import { createBrowserUuidV4 } from "../../../browserUuid";
import type { BrowserGuestUpgradeResult, GuestUpgradeSelection } from "../../../apiContracts/guestAuth";
import { parseBrowserGuestUpgradeResult } from "../../../apiContracts/guestAuth";
import { ApiContractError, parseBoolean, parseEnum, parseNonNegativeInteger, parseNullableString, parseObject, parseString } from "../../../apiContracts/core";
import { isMarkedGuestDraftId, unmarkedGuestDraftId, type GuestChatDraftReference, type GuestChatDraftSelection } from "../../../chat/composer/drafts/chatDraftStorage";

export const browserGuestStorageKey = "flashcards-browser-guest-owner";
export const browserGuestLockName = "flashcards-browser-guest-lifecycle";
const browserGuestOwnershipGenerationKey = "flashcards-browser-guest-ownership-generation";
export type PendingGuestConversion = GuestChatDraftSelection & Readonly<{
  phase: "draining" | "awaiting_auth" | "prepared" | "completing" | "completed";
  signInId?: string;
  checkoutToken?: string;
  sourceUserId: string;
  sourceWorkspaceId: string;
  chatDraftId?: string;
  guestWorkspaceSyncedAndOutboxDrained: boolean;
  destinationUserId: string | null;
  completionSessionHash?: string;
  completionFailureId?: string;
  selection: GuestUpgradeSelection | null;
  // After a demo-only refusal the transfer needs an explicit choice (docs/demo-card.md#guest-upgrade).
  selectionRequired: boolean;
  result: BrowserGuestUpgradeResult | null;
}>;
export type BrowserGuestOwner = Readonly<{
  userId: string;
  workspaceId: string;
  initialSeedAllowed: boolean;
  pending: PendingGuestConversion | null;
}>;
export type BrowserGuestStoredState = Readonly<{ status: "creating"; attemptId?: string }> | Readonly<{ status: "owned"; owner: BrowserGuestOwner }>;
let drainingInThisTab = false;

function parseGuestChatDraftReference(value: unknown): GuestChatDraftReference {
  const endpoint = "browser guest storage";
  const draft = parseObject(value, endpoint, "chatDraft");
  const sessionId = parseString(draft.sessionId, endpoint, "chatDraft.sessionId");
  const draftId = parseString(draft.draftId, endpoint, "chatDraft.draftId");
  if (!sessionId.trim() || !draftId.trim()) throw new ApiContractError(endpoint, "chatDraft", "non-empty session and draft IDs");
  const storage = parseEnum(draft.storage, endpoint, "chatDraft.storage", ["workspace", "scoped"] as const);
  const updatedAt = parseNonNegativeInteger(draft.updatedAt, endpoint, "chatDraft.updatedAt");
  const reference = { storage, sessionId, draftId, updatedAt };
  if (draft.unmarkedContentHash === undefined && draft.markedContentHash === undefined) return reference;
  const marked = draft.markedContentHash !== undefined;
  const field = marked ? "markedContentHash" : "unmarkedContentHash";
  const hash = parseNonNegativeInteger(draft[field], endpoint, "chatDraft." + field);
  if (storage !== "workspace" || hash > 0xffffffff || (marked
    ? draft.unmarkedContentHash !== undefined || !isMarkedGuestDraftId(draftId)
    : draftId !== unmarkedGuestDraftId(sessionId, updatedAt))) {
    throw new ApiContractError(endpoint, "chatDraft", "workspace draft revision");
  }
  return { ...reference, [field]: hash };
}

export function readBrowserGuestState(): BrowserGuestStoredState | null {
  const raw = window.localStorage.getItem(browserGuestStorageKey);
  if (raw === null) return null;
  const value = parseObject(JSON.parse(raw) as unknown, "browser guest storage", "");
  if (value.status === "creating") {
    return value.attemptId === undefined ? { status: "creating" }
      : { status: "creating", attemptId: parseString(value.attemptId, "browser guest storage", "attemptId") };
  }
  if (value.status !== "owned") throw new Error("Browser guest ownership metadata is invalid; preserve local data before recovery");
  const owner = parseObject(value.owner, "browser guest storage", "owner");
  let pending: PendingGuestConversion | null = null;
  if (owner.pending !== null) {
    const saved = parseObject(owner.pending, "browser guest storage", "owner.pending");
    let selection: GuestUpgradeSelection | null = null;
    if (saved.selection !== null) {
      const selected = parseObject(saved.selection, "browser guest storage", "selection");
      const type = parseEnum(selected.type, "browser guest storage", "selection.type", ["existing", "create_new"] as const);
      selection = type === "existing" ? {
        type, workspaceId: parseString(selected.workspaceId, "browser guest storage", "selection.workspaceId"),
        ...(selected.discardDemoOnly === undefined ? {} : { discardDemoOnly: parseBoolean(selected.discardDemoOnly, "browser guest storage", "selection.discardDemoOnly") }),
      } : { type, ...(selected.name === undefined ? {} : { name: parseString(selected.name, "browser guest storage", "selection.name") }) };
      if ((selection.type === "existing" && selection.workspaceId.trim() === "")
        || (selection.type === "create_new" && (selected.discardDemoOnly !== undefined || selection.name?.trim() === ""))) {
        throw new ApiContractError("browser guest storage", "selection", "existing non-empty workspace ID or create_new with an optional non-empty name and without demo disposal");
      }
    }
    pending = {
      phase: parseEnum(saved.phase, "browser guest storage", "phase", ["draining", "awaiting_auth", "prepared", "completing", "completed"] as const),
      ...(saved.signInId === undefined ? {} : { signInId: parseString(saved.signInId, "browser guest storage", "signInId") }),
      ...(saved.checkoutToken === undefined ? {} : { checkoutToken: parseString(saved.checkoutToken, "browser guest storage", "checkoutToken") }),
      ...(saved.chatDraft === undefined ? {} : { chatDraft: parseGuestChatDraftReference(saved.chatDraft) }),
      ...(saved.emptyChatSessionId === undefined ? {} : {
        emptyChatSessionId: parseString(saved.emptyChatSessionId, "browser guest storage", "emptyChatSessionId"),
      }),
      sourceUserId: parseString(saved.sourceUserId, "browser guest storage", "sourceUserId"),
      sourceWorkspaceId: parseString(saved.sourceWorkspaceId, "browser guest storage", "sourceWorkspaceId"),
      ...(saved.chatDraftId === undefined ? {} : { chatDraftId: parseString(saved.chatDraftId, "browser guest storage", "chatDraftId") }),
      guestWorkspaceSyncedAndOutboxDrained: parseBoolean(saved.guestWorkspaceSyncedAndOutboxDrained, "browser guest storage", "guestWorkspaceSyncedAndOutboxDrained"),
      destinationUserId: parseNullableString(saved.destinationUserId, "browser guest storage", "destinationUserId"),
      ...(saved.completionSessionHash === undefined ? {} : {
        completionSessionHash: parseString(saved.completionSessionHash, "browser guest storage", "completionSessionHash"),
      }),
      ...(saved.completionFailureId === undefined ? {} : {
        completionFailureId: parseString(saved.completionFailureId, "browser guest storage", "completionFailureId"),
      }),
      selection,
      selectionRequired: saved.selectionRequired === undefined ? false : parseBoolean(saved.selectionRequired, "browser guest storage", "selectionRequired"),
      result: saved.result === null ? null : parseBrowserGuestUpgradeResult(saved.result, "browser guest storage"),
    };
    if (pending.chatDraftId !== undefined && (pending.chatDraftId.trim() === "" || pending.sourceUserId !== owner.userId
      || pending.sourceWorkspaceId !== owner.workspaceId || (pending.phase !== "draining" && !pending.guestWorkspaceSyncedAndOutboxDrained))) {
      throw new ApiContractError("browser guest storage", "chatDraftId", "a checked guest draft in the original workspace");
    }
  }
  return { status: "owned", owner: {
    userId: parseString(owner.userId, "browser guest storage", "owner.userId"),
    workspaceId: parseString(owner.workspaceId, "browser guest storage", "owner.workspaceId"),
    initialSeedAllowed: parseBoolean(owner.initialSeedAllowed, "browser guest storage", "owner.initialSeedAllowed"),
    pending,
  } };
}

export function writeBrowserGuestState(state: BrowserGuestStoredState): void {
  window.localStorage.setItem(browserGuestStorageKey, JSON.stringify(state));
  window.dispatchEvent(new Event(browserGuestStorageKey));
}

export function clearBrowserGuestCreatingMarker(): void {
  if (readBrowserGuestState()?.status !== "creating") throw new Error("Only the browser guest creation marker can be cleared.");
  window.localStorage.removeItem(browserGuestStorageKey);
  window.dispatchEvent(new Event(browserGuestStorageKey));
}

export function readBrowserGuestOwnershipGeneration(): string | null {
  return window.localStorage.getItem(browserGuestOwnershipGenerationKey);
}

export function invalidateBrowserGuestOwnership(): void {
  window.localStorage.setItem(browserGuestOwnershipGenerationKey, createBrowserUuidV4());
  window.dispatchEvent(new Event(browserGuestStorageKey));
}

export function hasSavedBrowserGuestOwnership(): boolean {
  try { return window.localStorage.getItem(browserGuestStorageKey) !== null; }
  catch { return true; }
}

export function readPendingGuestConversion(): PendingGuestConversion | null {
  const state = readBrowserGuestState();
  return state?.status === "owned" ? state.owner.pending : null;
}

export function requireBrowserGuestWritesReady(userId: string): void {
  const state = readBrowserGuestState();
  if (state?.status !== "owned" || state.owner.userId !== userId || state.owner.pending !== null) {
    throw new Error("Browser guest ownership changed or sign-in is pending. Resume the saved session before writing.");
  }
}

export function requireBrowserGuestSyncReady(userId: string): void {
  const state = readBrowserGuestState();
  if (state?.status !== "owned" || state.owner.userId !== userId
    || (state.owner.pending !== null && !(drainingInThisTab && state.owner.pending.phase === "draining"))) {
    // A browser-level storage wipe fires no `storage` event; let this tab's listeners retire syncs and re-verify.
    window.dispatchEvent(new Event(browserGuestStorageKey));
    throw new Error("Browser guest ownership changed or is being converted; sync is paused.");
  }
}

const guestDraftBlockers = ["dictation", "files", "unsaved"] as const;
export type GuestChatDraftBlocker = typeof guestDraftBlockers[number];

function guestDraftLock(userId: string, workspaceId: string, blocker: GuestChatDraftBlocker): string {
  return browserGuestLockName + ":draft:" + JSON.stringify([userId, workspaceId, blocker]);
}

// Conversion replaces the composer in every tab, including tabs that did not start sign-in.
// A shared lock lasts exactly as long as the tab needs its in-memory draft.
export function holdGuestChatDraftInTab(
  userId: string, workspaceId: string, blocker: GuestChatDraftBlocker, onHeld: (() => void) | undefined,
): () => void {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  void navigator.locks.request(guestDraftLock(userId, workspaceId, blocker), { mode: "shared" }, () => {
    onHeld?.();
    return held;
  });
  return release;
}

export function startGuestChatDictation(
  userId: string, workspaceId: string, start: () => Promise<void>,
): Promise<boolean> {
  return navigator.locks.request(guestDraftLock(userId, workspaceId, "dictation"), { mode: "shared", ifAvailable: true }, async (lock) => {
    const state = readBrowserGuestState();
    if (lock === null || state?.status !== "owned" || state.owner.userId !== userId
      || state.owner.workspaceId !== workspaceId || state.owner.pending !== null) return false;
    await start();
    return true;
  });
}

// Keep each successful probe until publication. A microphone click must not start recording between probes.
export function runWithGuestChatDraftCheck(
  userId: string, workspaceId: string, publish: () => void,
): Promise<GuestChatDraftBlocker | null> {
  async function check(index: number): Promise<GuestChatDraftBlocker | null> {
    const reason = guestDraftBlockers[index];
    if (reason === undefined) {
      publish();
      return null;
    }
    return navigator.locks.request(guestDraftLock(userId, workspaceId, reason),
      { ifAvailable: true }, (lock) => lock === null ? reason : check(index + 1));
  }
  return check(0);
}

export function supportsBrowserGuestLock(): boolean {
  return typeof navigator.locks?.request === "function";
}

export async function runWithBrowserGuestLock<T>(mode: LockMode, action: () => Promise<T>): Promise<T> {
  if (!supportsBrowserGuestLock()) {
    throw new Error("This browser cannot coordinate guest ownership between tabs (Web Locks unavailable).");
  }
  return navigator.locks.request(browserGuestLockName, { mode }, action);
}

export async function runWithBrowserGuestWorkLock<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
  if (!supportsBrowserGuestLock()) {
    throw new Error("This browser cannot coordinate guest ownership between tabs (Web Locks unavailable).");
  }
  return navigator.locks.request(browserGuestLockName, { mode: "shared", signal }, action);
}

export function isDrainingBrowserGuestInThisTab(): boolean { return drainingInThisTab; }

export async function drainBrowserGuestInThisTab(action: () => Promise<void>): Promise<void> {
  drainingInThisTab = true;
  try { await action(); } finally { drainingInThisTab = false; }
}

export function subscribeToBrowserGuestChanges(listener: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === browserGuestStorageKey || event.key === browserGuestOwnershipGenerationKey || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(browserGuestStorageKey, listener);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(browserGuestStorageKey, listener);
  };
}
