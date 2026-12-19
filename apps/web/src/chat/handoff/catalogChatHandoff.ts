import { isWorkspaceId } from "../../../../backend/src/workspaces/identity";
import { chatRoute, normalizeRoutePath, splitWorkspaceRoutePath } from "../../routes";
import {
  areChatDraftContentsEqual,
  checkoutChatDraftScope,
  guestDraftContentHash,
  guestSignInDraftPrefix,
  isMarkedGuestDraftId,
  loadChatDraftWorkspaceState,
  matchesStoredDraft,
  readCheckoutChatDraft,
  readGuestDraftsForSignIn,
  readScopedDraftChanges,
  replaceCheckoutChatDraft,
  retireCheckoutChatDraftSource,
  unmarkedGuestDraftId,
  type CheckoutChatDraft,
  type GuestChatDraftReference,
  type GuestChatDraftSelection,
  type StoredChatDraft,
} from "../composer/drafts/chatDraftStorage";

const fragmentPrefix = "#catalog-topic=";
const storageKey = "flashcards-catalog-chat-handoff";
const checkoutKeyPrefix = `${storageKey}:checkout:`;

export type CatalogChatDraftTransfer = Readonly<{
  draftId: string;
  sourceWorkspaceId: string;
  scopedSource?: Readonly<{ userId: string; sessionId: string; updatedAt: number }>;
  workspaceSource?: Readonly<{ sessionId: string; updatedAt: number; contentHash: number }>;
  destinationWorkspaceId: string | null;
}>;

export type CatalogChatHandoff = Readonly<{
  userId: string | null;
  topic: string | null;
  transfer: CatalogChatDraftTransfer | null;
  checkout?: true;
}>;

let handoff: CatalogChatHandoff | null = null;
let guestSignInHold: Readonly<{ userId: string }> | null = null;
let chatSignInDestination: Readonly<{ userId: string; workspaceId: string }> | null = null;
const listeners = new Set<() => void>();

function isBlockedStorage(error: unknown): boolean {
  return error instanceof DOMException && (error.name === "SecurityError" || error.name === "QuotaExceededError");
}

function notifyCatalogChatHandoffChanged(): void {
  for (const listener of listeners) listener();
}

function writeCatalogChatHandoff(next: CatalogChatHandoff | null): boolean {
  try {
    if (next === null) {
      window.sessionStorage.removeItem(storageKey);
      return window.sessionStorage.getItem(storageKey) === null;
    }
    const raw = JSON.stringify(next);
    window.sessionStorage.setItem(storageKey, raw);
    return window.sessionStorage.getItem(storageKey) === raw;
  } catch (error) {
    if (!isBlockedStorage(error)) throw error;
    return false;
  }
}

function storeCatalogChatHandoff(nextHandoff: CatalogChatHandoff | null, storageError?: string): void {
  const next = nextHandoff?.topic === null && nextHandoff.transfer === null ? null : nextHandoff;
  // Initial capture can stay in memory. An auth handoff must be durable before its owner changes.
  if (!writeCatalogChatHandoff(next) && storageError !== undefined) throw new Error(storageError);
  handoff = next;
  notifyCatalogChatHandoffChanged();
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function loadCatalogChatHandoff(): CatalogChatHandoff | null {
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (raw === null) return null;
    const stored: Partial<CatalogChatHandoff> | null = JSON.parse(raw);
    if (stored === null || (stored.userId !== null && !isNonEmptyString(stored.userId))
      || (stored.topic !== null && !isNonEmptyString(stored.topic))) return null;
    const transfer = stored.transfer;
    if (transfer !== null && (!isNonEmptyString(stored.userId) || !isNonEmptyString(transfer?.draftId)
      || !isNonEmptyString(transfer.sourceWorkspaceId) || transfer.scopedSource !== undefined || transfer.workspaceSource !== undefined
      || (transfer.destinationWorkspaceId !== null && !isNonEmptyString(transfer.destinationWorkspaceId)))) return null;
    if (stored.topic === null && transfer === null) return null;
    return { userId: stored.userId, topic: stored.topic, transfer, checkout: stored.checkout === true ? true : undefined };
  } catch (error) {
    if (isBlockedStorage(error) || error instanceof SyntaxError) return null;
    throw error;
  }
}

export function readCatalogChatHandoff(): CatalogChatHandoff | null {
  return handoff;
}

export function findCatalogDraft(workspaceId: string, draftId: string): Readonly<{ sessionId: string; draft: StoredChatDraft }> | null {
  for (const [sessionId, draft] of Object.entries(readGuestDraftsForSignIn(workspaceId))) {
    if (draft.catalogHandoffId === draftId) return { sessionId, draft };
  }
  return null;
}

export function chatTransferSource(transfer: CatalogChatDraftTransfer): string {
  return transfer.scopedSource === undefined ? transfer.sourceWorkspaceId
    : checkoutChatDraftScope(transfer.scopedSource.userId, transfer.sourceWorkspaceId);
}

function matchesWorkspaceRevision(transfer: CatalogChatDraftTransfer, draft: StoredChatDraft): boolean {
  const { workspaceSource } = transfer;
  return workspaceSource === undefined
    || (workspaceSource.updatedAt === draft.updatedAt && workspaceSource.contentHash === guestDraftContentHash(draft));
}

export function readChatTransferSource(transfer: CatalogChatDraftTransfer): CheckoutChatDraft | null {
  const source = transfer.scopedSource ?? transfer.workspaceSource;
  if (source === undefined) return findCatalogDraft(transfer.sourceWorkspaceId, transfer.draftId);
  const draft = readGuestDraftsForSignIn(chatTransferSource(transfer))[source.sessionId];
  const marker = transfer.workspaceSource !== undefined && isMarkedGuestDraftId(transfer.draftId) ? transfer.draftId : undefined;
  return draft?.updatedAt === source.updatedAt && draft.catalogHandoffId === marker
    && matchesWorkspaceRevision(transfer, draft)
    ? { sessionId: source.sessionId, draft } : null;
}

function hasUnambiguousCheckoutDraft(transfer: CatalogChatDraftTransfer): boolean {
  const { sourceWorkspaceId, destinationWorkspaceId, draftId, workspaceSource } = transfer;
  if (transfer.scopedSource !== undefined || (workspaceSource !== undefined && !isMarkedGuestDraftId(draftId))) {
    return readChatTransferSource(transfer) !== null
      && (destinationWorkspaceId === null || findCatalogDraft(destinationWorkspaceId, draftId) === null);
  }
  const matches = (id: string): Array<CheckoutChatDraft> =>
    Object.entries(readGuestDraftsForSignIn(id)).flatMap(([sessionId, draft]) =>
      draft.catalogHandoffId === draftId ? [{ sessionId, draft }] : []);
  const source = matches(sourceWorkspaceId);
  if (workspaceSource !== undefined && (source[0]?.sessionId !== workspaceSource.sessionId
    || !matchesWorkspaceRevision(transfer, source[0].draft))) return false;
  const destination = destinationWorkspaceId === null || sourceWorkspaceId === destinationWorkspaceId ? [] : matches(destinationWorkspaceId);
  // A tab can close after staging the copy but before clearing the source.
  return source.length + destination.length === 1 || (source.length === 1 && destination.length === 1
    && matchesWorkspaceRevision(transfer, destination[0].draft) && areChatDraftContentsEqual(source[0].draft, destination[0].draft));
}

function checkoutScopeKey(scope: string): string {
  return storageKey + ":" + scope;
}

export function checkoutChatTransferKey(userId: string, workspaceId: string): string {
  return checkoutScopeKey(checkoutChatDraftScope(userId, workspaceId));
}

function parsePendingTransfer(raw: string | null): Partial<CatalogChatDraftTransfer> | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // The handoff consumer reports malformed claims.
    return null;
  }
}

function readPendingTransfer(scope: string): Partial<CatalogChatDraftTransfer> | null {
  return parsePendingTransfer(window.localStorage.getItem(checkoutScopeKey(scope)));
}

export function isCheckoutChatDraftAwaitingClaim(scope: string, draftId: string): boolean {
  return readPendingTransfer(scope)?.draftId === draftId;
}

// A new account can keep both guest IDs. Reserve the unassigned slot until the editor accepts it.
export function reservedGuestEditorId(scope: string): string | undefined {
  const transfer = readPendingTransfer(scope);
  const source = transfer?.scopedSource;
  return source != null && transfer?.sourceWorkspaceId !== undefined
    && checkoutChatDraftScope(source.userId, transfer.sourceWorkspaceId) === scope ? source.sessionId : undefined;
}

function checkoutTransferValue({ draftId, sourceWorkspaceId, destinationWorkspaceId, scopedSource, workspaceSource }: CatalogChatDraftTransfer): string {
  return JSON.stringify({ draftId, sourceWorkspaceId, destinationWorkspaceId, scopedSource, workspaceSource });
}

function isWorkspaceRevision(source: NonNullable<CatalogChatDraftTransfer["workspaceSource"]>): boolean {
  return isNonEmptyString(source?.sessionId) && Number.isSafeInteger(source.updatedAt) && source.updatedAt >= 0
    && Number.isSafeInteger(source.contentHash) && source.contentHash >= 0 && source.contentHash <= 0xffffffff;
}

// A tab knows the catalog marker, but only the shared claim carries the selected revision.
function isSharedCatalogTransfer(transfer: CatalogChatDraftTransfer, raw: string | null): boolean {
  const shared = parsePendingTransfer(raw);
  return shared?.draftId === transfer.draftId && shared.sourceWorkspaceId === transfer.sourceWorkspaceId
    && shared.destinationWorkspaceId === transfer.destinationWorkspaceId && shared.scopedSource === undefined
    && (shared.workspaceSource === undefined || (isMarkedGuestDraftId(transfer.draftId) && isWorkspaceRevision(shared.workspaceSource)));
}

function reconcileCheckoutTabCopy(key: string, raw: string | null): void {
  const transfer = handoff?.transfer;
  if (handoff?.userId != null && transfer?.destinationWorkspaceId != null
    && checkoutChatTransferKey(handoff.userId, transfer.destinationWorkspaceId) === key && isSharedCatalogTransfer(transfer, raw)) {
    consumeCatalogChatDraftTransfer(handoff);
  } else notifyCatalogChatHandoffChanged();
}

// Publish only the revision selected before the guest was drained. A scoped editor
// keeps its own slot until verification, even if the initiating tab has closed.
export function saveVerifiedGuestChatDraft(
  sourceUserId: string, sourceWorkspaceId: string, reference: GuestChatDraftReference,
  destinationUserId: string, destinationWorkspaceId: string,
): void {
  const { draftId, sessionId, updatedAt } = reference;
  const guestScope = checkoutChatDraftScope(sourceUserId, sourceWorkspaceId);
  const scopedSource = reference.storage === "scoped" ? { userId: sourceUserId, sessionId, updatedAt } : undefined;
  const contentHash = reference.unmarkedContentHash ?? reference.markedContentHash;
  const workspaceSource = contentHash === undefined ? undefined : { sessionId, updatedAt, contentHash };
  const transfer = { draftId, sourceWorkspaceId, destinationWorkspaceId, scopedSource, workspaceSource };
  const source = readChatTransferSource(transfer);
  const scoped = loadChatDraftWorkspaceState(guestScope);
  const destinationScope = checkoutChatDraftScope(destinationUserId, destinationWorkspaceId);
  const settled = readScopedDraftChanges(guestScope).length === 0;
  if (source === null && settled) {
    // The previous retirement can have moved the source before the tab closed.
    const received = readCheckoutChatDraft(destinationScope);
    if (received?.draft.catalogHandoffId === draftId && received.draft.updatedAt === updatedAt
      && matchesWorkspaceRevision(transfer, received.draft)
      && Object.keys(scoped).length === (guestScope === destinationScope ? 1 : 0)) return;
  }
  // An in-place upgrade can stop between staging the verified copy and retiring the workspace source.
  const staged = guestScope === destinationScope && scopedSource === undefined && source !== null
    && matchesStoredDraft(scoped[sessionId], { ...source.draft, catalogHandoffId: draftId })
    && readCheckoutChatTransfer(destinationUserId, destinationWorkspaceId) === checkoutTransferValue(transfer);
  if (!settled || source?.sessionId !== sessionId || source.draft.updatedAt !== updatedAt
    || Object.keys(scoped).length !== (scopedSource !== undefined || staged ? 1 : 0) || !hasUnambiguousCheckoutDraft(transfer)) {
    throw new Error("The saved guest chat draft changed before conversion. Its local data was preserved.");
  }
  saveVerifiedCheckoutChatTransfer(destinationUserId, transfer);
}

// Only the completed guest conversion knows both workspaces. Payment and its tab can end before chat opens.
export function saveVerifiedCheckoutChatTransfer(userId: string, transfer: CatalogChatDraftTransfer): void {
  const { sourceWorkspaceId, destinationWorkspaceId } = transfer;
  if (destinationWorkspaceId === null || !isWorkspaceId(destinationWorkspaceId) || !isWorkspaceId(sourceWorkspaceId)) {
    throw new Error("Invalid verified chat draft workspace.");
  }
  const key = checkoutChatTransferKey(userId, destinationWorkspaceId);
  const raw = checkoutTransferValue(transfer);
  const previous = window.localStorage.getItem(key);
  if (previous !== null && previous !== raw) throw new Error("Another guest chat draft is waiting in the destination workspace.");
  if (previous === null) {
    window.localStorage.setItem(key, raw);
    if (window.localStorage.getItem(key) !== raw) throw new Error("The browser did not retain the verified chat draft transfer.");
  }
  // Conversion can keep the guest workspace. Its warmed session must no longer expose
  // this draft through the unverified workspace map, even before Chat mounts.
  const source = transfer.workspaceSource === undefined ? null : readChatTransferSource(transfer);
  if (transfer.workspaceSource !== undefined && source === null) {
    if (previous === null && window.localStorage.getItem(key) === raw) window.localStorage.removeItem(key);
    throw new Error("The saved guest chat draft changed before conversion. Its local data was preserved.");
  }
  const destination = source !== null && sourceWorkspaceId === destinationWorkspaceId
    ? source : findCatalogDraft(destinationWorkspaceId, transfer.draftId);
  if (destination !== null) {
    const scope = checkoutChatDraftScope(userId, destinationWorkspaceId);
    const draft = { ...destination.draft, catalogHandoffId: transfer.draftId };
    if (readCheckoutChatDraft(scope) === null && hasUnambiguousCheckoutDraft(transfer)) {
      replaceCheckoutChatDraft(scope, null, { sessionId: destination.sessionId, draft });
    }
    const saved = readCheckoutChatDraft(scope);
    if (saved?.draft.catalogHandoffId !== transfer.draftId || !areChatDraftContentsEqual(saved.draft, draft)
      || (source !== null && (saved.sessionId !== destination.sessionId || !matchesWorkspaceRevision(transfer, saved.draft)))) {
      throw new Error("The browser did not retain the verified chat draft transfer.");
    }
    retireCheckoutChatDraftSource(destinationWorkspaceId, transfer.draftId, destination);
  }
  reconcileCheckoutTabCopy(key, raw);
}

export function readCheckoutChatTransfer(userId: string, workspaceId: string): string | null {
  try {
    return window.localStorage.getItem(checkoutChatTransferKey(userId, workspaceId));
  } catch (error) {
    if (isBlockedStorage(error)) return null;
    throw error;
  }
}

export function acceptCheckoutChatTransfer(
  userId: string, workspaceId: string, expected: string, accept: (transfer: CatalogChatDraftTransfer) => boolean,
): void {
  const key = checkoutChatTransferKey(userId, workspaceId);
  if (window.localStorage.getItem(key) !== expected) return;
  const transfer: Partial<CatalogChatDraftTransfer> | null = JSON.parse(expected);
  if (transfer?.destinationWorkspaceId !== workspaceId || !isNonEmptyString(transfer.draftId)
    || typeof transfer.sourceWorkspaceId !== "string" || !isWorkspaceId(transfer.sourceWorkspaceId)
    || (transfer.scopedSource !== undefined && (!isNonEmptyString(transfer.scopedSource?.userId)
      || !isNonEmptyString(transfer.scopedSource.sessionId) || !Number.isSafeInteger(transfer.scopedSource.updatedAt)))
    || (transfer.workspaceSource !== undefined && (transfer.scopedSource !== undefined || !isWorkspaceRevision(transfer.workspaceSource)
      || (!isMarkedGuestDraftId(transfer.draftId)
        && transfer.draftId !== unmarkedGuestDraftId(transfer.workspaceSource.sessionId, transfer.workspaceSource.updatedAt))))) {
    throw new Error("The saved chat draft transfer is invalid.");
  }
  const verified = { draftId: transfer.draftId, sourceWorkspaceId: transfer.sourceWorkspaceId, destinationWorkspaceId: workspaceId,
    scopedSource: transfer.scopedSource, workspaceSource: transfer.workspaceSource };
  const received = readCheckoutChatDraft(checkoutChatDraftScope(userId, workspaceId));
  if (received === null ? !hasUnambiguousCheckoutDraft(verified)
    : received.draft.catalogHandoffId !== transfer.draftId || !matchesWorkspaceRevision(verified, received.draft)) return;
  if (!accept(verified)) return;
  if (window.localStorage.getItem(key) === expected) window.localStorage.removeItem(key);
  notifyCatalogChatHandoffChanged();
}

export function subscribeToCatalogChatHandoff(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function bindCatalogChatHandoffOwner(userId: string): void {
  if (chatSignInDestination?.userId !== userId) chatSignInDestination = null;
  if (handoff === null || handoff.userId === userId) return;
  storeCatalogChatHandoff(handoff.userId === null ? { ...handoff, userId } : null);
}

export function clearCatalogChatHandoff(): void {
  guestSignInHold = null;
  chatSignInDestination = null;
  storeCatalogChatHandoff(null);
}

export function takeChatSignInBalance(userId: string, workspaceId: string): boolean {
  if (chatSignInDestination?.userId !== userId || chatSignInDestination.workspaceId !== workspaceId) return false;
  chatSignInDestination = null;
  return true;
}

export function readCatalogChatGuestSignInUserId(): string | null {
  return guestSignInHold?.userId ?? null;
}

export function holdCatalogChatDuringGuestSignIn(userId: string): (() => void) | null {
  if (guestSignInHold?.userId === userId) return null;
  const hold = { userId };
  guestSignInHold = hold;
  notifyCatalogChatHandoffChanged();
  return () => {
    if (guestSignInHold !== hold) return;
    guestSignInHold = null;
    notifyCatalogChatHandoffChanged();
  };
}

export function consumeCatalogChatTopic(expected: CatalogChatHandoff): void {
  if (handoff === expected) storeCatalogChatHandoff({ ...expected, topic: null });
}

export function consumeCatalogChatDraftTransfer(expected: CatalogChatHandoff): void {
  if (handoff === expected) storeCatalogChatHandoff({ ...expected, transfer: null });
}

export function carryCatalogChatHandoffThroughGuestConversion(
  sourceUserId: string,
  sourceWorkspaceId: string,
  destinationUserId: string,
  destinationWorkspaceId: string,
  chatDraftId: string | undefined,
  storageError: string,
): void {
  if (handoff?.userId === sourceUserId) {
    // A Checkout transfer has one shared claim, never a second claim in the sign-in tab.
    const transfer = !handoff.checkout && handoff.transfer?.sourceWorkspaceId === sourceWorkspaceId && handoff.transfer.draftId !== chatDraftId
      ? { ...handoff.transfer, destinationWorkspaceId } : null;
    const independent = transfer !== null && !isSharedCatalogTransfer(transfer, readCheckoutChatTransfer(destinationUserId, destinationWorkspaceId))
      ? transfer : null;
    storeCatalogChatHandoff({ topic: handoff.topic, userId: destinationUserId, transfer: independent }, storageError);
  }
  if (normalizeRoutePath(splitWorkspaceRoutePath(window.location.pathname).appPath) === chatRoute) {
    chatSignInDestination = { userId: destinationUserId, workspaceId: destinationWorkspaceId };
  }
}

function findIndependentCatalogDraftId(
  workspaceId: string, selectedDraftId: string | undefined, preferredId: string | undefined,
): string | null {
  let latestDraft: StoredChatDraft | null = null;
  for (const draft of Object.values(readGuestDraftsForSignIn(workspaceId))) {
    const id = draft.catalogHandoffId;
    if (id === undefined || id === selectedDraftId || id.startsWith(guestSignInDraftPrefix)) continue;
    if (id === preferredId) return id;
    if (latestDraft === null || latestDraft.updatedAt < draft.updatedAt) latestDraft = draft;
  }
  return latestDraft?.catalogHandoffId ?? null;
}

// The selected draft travels with the conversion. Only an independent catalog request stays tab-local.
export function preserveCatalogChatForSignIn(
  userId: string, workspaceId: string, selectedDraftId: string | undefined, storageErrorMessage: string,
): boolean {
  if (handoff !== null && handoff.userId !== userId) throw new Error(storageErrorMessage);
  const topic = handoff?.topic ?? null;
  const prior = handoff?.checkout ? null : handoff?.transfer;
  if (prior != null && (prior.sourceWorkspaceId !== workspaceId || prior.destinationWorkspaceId !== null)) {
    throw new Error(storageErrorMessage);
  }
  const draftId = findIndependentCatalogDraftId(workspaceId, selectedDraftId, prior?.draftId);
  if (draftId === null && topic === null && selectedDraftId === undefined) return false;
  const transfer = draftId === null ? null : { draftId, sourceWorkspaceId: workspaceId, destinationWorkspaceId: null };
  if (transfer !== null && !hasUnambiguousCheckoutDraft(transfer)) throw new Error(storageErrorMessage);
  const next = transfer === null && topic === null ? null : { userId, topic, transfer };
  storeCatalogChatHandoff(next, next !== null || prior != null ? storageErrorMessage : undefined);
  return true;
}

export function prepareCatalogChatGuestSignIn(
  userId: string,
  workspaceId: string,
  prepareGuestChatDraft: ((userId: string, workspaceId: string) => GuestChatDraftSelection) | undefined,
  storageErrorMessage: string,
): GuestChatDraftSelection & Readonly<{ returnUrl?: string }> {
  const { origin, pathname, search, hash } = window.location;
  const route = splitWorkspaceRoutePath(pathname);
  const canReturnToCatalogChat = hash === "" && normalizeRoutePath(route.appPath) === chatRoute
    && route.workspaceId === workspaceId.toLowerCase();
  if (handoff?.checkout) throw new Error(storageErrorMessage);
  const selection = prepareGuestChatDraft?.(userId, workspaceId) ?? {};
  if (!preserveCatalogChatForSignIn(userId, workspaceId, selection.chatDraft?.draftId, storageErrorMessage)) return selection;
  return { ...selection, returnUrl: canReturnToCatalogChat ? origin + chatRoute + search : undefined };
}

function captureCatalogChatHandoff(): void {
  const { pathname, search, hash } = window.location;
  const rawTopic = hash.startsWith(fragmentPrefix) ? hash.slice(fragmentPrefix.length) : null;
  if (pathname === chatRoute && rawTopic !== null && !/[&#]/u.test(rawTopic)) {
    window.history.replaceState(window.history.state, "", pathname + search);
    try {
      const topic = decodeURIComponent(rawTopic).trim();
      if (topic !== "") {
        storeCatalogChatHandoff({ userId: null, topic, transfer: null });
        return;
      }
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
  }

  handoff = loadCatalogChatHandoff();
  const destination = handoff?.transfer?.destinationWorkspaceId;
  if (handoff?.userId != null && destination != null) {
    reconcileCheckoutTabCopy(checkoutChatTransferKey(handoff.userId, destination), readCheckoutChatTransfer(handoff.userId, destination));
  }
}

// Imported before observability so the topic never enters the initial page URL telemetry or auth return URL.
if (typeof window !== "undefined") {
  captureCatalogChatHandoff();
  window.addEventListener("storage", (event) => {
    if (event.key === null) notifyCatalogChatHandoffChanged();
    else if (event.key.startsWith(checkoutKeyPrefix)) reconcileCheckoutTabCopy(event.key, event.newValue ?? event.oldValue);
  });
}
