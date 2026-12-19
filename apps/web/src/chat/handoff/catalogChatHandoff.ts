import { isWorkspaceId } from "../../../../backend/src/workspaces/identity";
import { getAppConfig } from "../../config";
import { chatRoute, normalizeRoutePath, splitWorkspaceRoutePath } from "../../routes";
import { areChatDraftContentsEqual, loadChatDraftWorkspaceState, type StoredChatDraft } from "../composer/drafts/chatDraftStorage";

const fragmentPrefix = "#catalog-topic=";
const storageKey = "flashcards-catalog-chat-handoff";
const checkoutKeyPrefix = `${storageKey}:checkout:`;

export type CatalogChatDraftTransfer = Readonly<{
  draftId: string;
  sourceWorkspaceId: string;
  destinationWorkspaceId: string | null;
}>;

export type CatalogChatHandoff = Readonly<{
  userId: string | null;
  topic: string | null;
  transfer: CatalogChatDraftTransfer | null;
  checkout?: true;
}>;

let handoff: CatalogChatHandoff | null = null;
let guestSignInUserId: string | null = null;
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
      return true;
    }
    const raw = JSON.stringify(next);
    window.sessionStorage.setItem(storageKey, raw);
    return window.sessionStorage.getItem(storageKey) === raw;
  } catch (error) {
    if (!isBlockedStorage(error)) throw error;
    return false;
  }
}

function storeCatalogChatHandoff(nextHandoff: CatalogChatHandoff | null): void {
  handoff = nextHandoff?.topic === null && nextHandoff.transfer === null ? null : nextHandoff;
  writeCatalogChatHandoff(handoff);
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
      || !isNonEmptyString(transfer.sourceWorkspaceId)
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

function hasUnambiguousCheckoutDraft(transfer: CatalogChatDraftTransfer): boolean {
  const { sourceWorkspaceId, destinationWorkspaceId, draftId } = transfer;
  const matches = (id: string): Array<StoredChatDraft> =>
    Object.values(loadChatDraftWorkspaceState(id)).filter((draft) => draft.catalogHandoffId === draftId);
  const source = matches(sourceWorkspaceId);
  const destination = destinationWorkspaceId === null || sourceWorkspaceId === destinationWorkspaceId ? [] : matches(destinationWorkspaceId);
  // A tab can close after staging the copy but before clearing the source.
  return source.length + destination.length === 1 || (source.length === 1 && destination.length === 1
    && areChatDraftContentsEqual(source[0], destination[0]));
}

export function persistCheckoutChatTransfer(userId: string, transfer: CatalogChatDraftTransfer): boolean {
  if (handoff !== null && handoff.userId !== userId) return false;
  const previous = handoff?.transfer;
  if (previous != null && (previous.draftId !== transfer.draftId || previous.sourceWorkspaceId !== transfer.sourceWorkspaceId
    || (previous.destinationWorkspaceId !== null && previous.destinationWorkspaceId !== transfer.destinationWorkspaceId))) return false;
  const next: CatalogChatHandoff = { userId, topic: handoff?.topic ?? null, transfer, checkout: true };
  if (!hasUnambiguousCheckoutDraft(transfer) || !writeCatalogChatHandoff(next)) return false;
  handoff = next;
  notifyCatalogChatHandoffChanged();
  return true;
}

export function hasStoredCheckoutChatTransfer(userId: string, transfer: CatalogChatDraftTransfer): boolean {
  const stored = loadCatalogChatHandoff();
  return stored?.checkout === true && stored.userId === userId && stored.transfer?.draftId === transfer.draftId
    && stored.transfer.sourceWorkspaceId === transfer.sourceWorkspaceId
    && stored.transfer.destinationWorkspaceId === transfer.destinationWorkspaceId && hasUnambiguousCheckoutDraft(transfer);
}

function checkoutKey(userId: string, workspaceId: string): string {
  return checkoutKeyPrefix + JSON.stringify([getAppConfig().apiBaseUrl, userId, workspaceId]);
}

function checkoutTransferValue({ draftId, sourceWorkspaceId, destinationWorkspaceId }: CatalogChatDraftTransfer): string {
  return JSON.stringify({ draftId, sourceWorkspaceId, destinationWorkspaceId });
}

// A tab restored from an older version may still hold a second copy of this exact claim.
function reconcileCheckoutTabCopy(key: string, raw: string | null): void {
  const transfer = handoff?.transfer;
  if (handoff?.userId != null && transfer?.destinationWorkspaceId != null
    && checkoutKey(handoff.userId, transfer.destinationWorkspaceId) === key && checkoutTransferValue(transfer) === raw) {
    consumeCatalogChatDraftTransfer(handoff);
  } else notifyCatalogChatHandoffChanged();
}

// Only the completed guest conversion knows both workspaces. Payment and its tab can end before chat opens.
export function saveVerifiedCheckoutChatTransfer(userId: string, transfer: CatalogChatDraftTransfer): void {
  const { sourceWorkspaceId, destinationWorkspaceId } = transfer;
  if (destinationWorkspaceId === null || !isWorkspaceId(destinationWorkspaceId) || !isWorkspaceId(sourceWorkspaceId)) {
    throw new Error("Invalid verified chat draft workspace.");
  }
  const key = checkoutKey(userId, destinationWorkspaceId);
  const raw = checkoutTransferValue(transfer);
  const previous = window.localStorage.getItem(key);
  if (previous !== null && previous !== raw) throw new Error("Another guest chat draft is waiting in the destination workspace.");
  if (previous === null) {
    window.localStorage.setItem(key, raw);
    if (window.localStorage.getItem(key) !== raw) throw new Error("The browser did not retain the verified chat draft transfer.");
  }
  reconcileCheckoutTabCopy(key, raw);
}

export function readCheckoutChatTransfer(userId: string, workspaceId: string): string | null {
  try {
    return window.localStorage.getItem(checkoutKey(userId, workspaceId));
  } catch (error) {
    if (isBlockedStorage(error)) return null;
    throw error;
  }
}

export function acceptCheckoutChatTransfer(
  userId: string, workspaceId: string, expected: string, accept: (transfer: CatalogChatDraftTransfer) => boolean,
): void {
  const key = checkoutKey(userId, workspaceId);
  if (window.localStorage.getItem(key) !== expected) return;
  const transfer: Partial<CatalogChatDraftTransfer> | null = JSON.parse(expected);
  if (transfer?.destinationWorkspaceId !== workspaceId || !isNonEmptyString(transfer.draftId)
    || typeof transfer.sourceWorkspaceId !== "string" || !isWorkspaceId(transfer.sourceWorkspaceId)) {
    throw new Error("The saved chat draft transfer is invalid.");
  }
  const verified = { draftId: transfer.draftId, sourceWorkspaceId: transfer.sourceWorkspaceId, destinationWorkspaceId: workspaceId };
  if (!hasUnambiguousCheckoutDraft(verified) || !accept(verified)) return;
  if (window.localStorage.getItem(key) === expected) window.localStorage.removeItem(key);
  notifyCatalogChatHandoffChanged();
}

export function subscribeToCatalogChatHandoff(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function bindCatalogChatHandoffOwner(userId: string): void {
  if (handoff === null || handoff.userId === userId) return;
  storeCatalogChatHandoff(handoff.userId === null ? { ...handoff, userId } : null);
}

export function clearCatalogChatHandoff(): void {
  guestSignInUserId = null;
  storeCatalogChatHandoff(null);
}

export function readCatalogChatGuestSignInUserId(): string | null {
  return guestSignInUserId;
}

export function holdCatalogChatDuringGuestSignIn(userId: string): boolean {
  if (guestSignInUserId === userId) return false;
  guestSignInUserId = userId;
  notifyCatalogChatHandoffChanged();
  return true;
}

export function consumeCatalogChatTopic(expected: CatalogChatHandoff): void {
  if (handoff === expected) storeCatalogChatHandoff({ ...expected, topic: null });
}

export function consumeCatalogChatDraftTransfer(expected: CatalogChatHandoff): void {
  if (handoff === expected) storeCatalogChatHandoff({ ...expected, transfer: null });
}

export function cancelCatalogChatDraftTransfer(userId: string, workspaceId: string): void {
  const wasSignInInProgress = guestSignInUserId === userId;
  if (wasSignInInProgress) guestSignInUserId = null;
  if (handoff?.userId === userId && handoff.transfer?.sourceWorkspaceId === workspaceId
    && handoff.transfer.destinationWorkspaceId === null) {
    consumeCatalogChatDraftTransfer(handoff);
  } else if (wasSignInInProgress) {
    notifyCatalogChatHandoffChanged();
  }
}

export function carryCatalogChatHandoffThroughGuestConversion(
  sourceUserId: string,
  sourceWorkspaceId: string,
  destinationUserId: string,
  destinationWorkspaceId: string,
): void {
  if (handoff === null || handoff.userId !== sourceUserId) return;
  if (guestSignInUserId === sourceUserId) guestSignInUserId = null;
  // A Checkout transfer has one shared claim, never a second claim in the sign-in tab.
  const transfer = !handoff.checkout && handoff.transfer?.sourceWorkspaceId === sourceWorkspaceId
    ? { ...handoff.transfer, destinationWorkspaceId } : null;
  storeCatalogChatHandoff({
    topic: handoff.topic,
    userId: destinationUserId,
    transfer: transfer !== null && readCheckoutChatTransfer(destinationUserId, destinationWorkspaceId) === checkoutTransferValue(transfer)
      ? null : transfer,
  });
}

function findLatestMarkedCatalogDraftId(workspaceId: string): string | null {
  let latestDraft: StoredChatDraft | null = null;
  for (const draft of Object.values(loadChatDraftWorkspaceState(workspaceId))) {
    if (draft.catalogHandoffId === undefined) continue;
    if (latestDraft === null || latestDraft.updatedAt < draft.updatedAt) latestDraft = draft;
  }
  return latestDraft?.catalogHandoffId ?? null;
}

export function prepareCatalogChatGuestSignIn(
  userId: string,
  workspaceId: string,
  markActiveDraftForTransfer: (() => string | null) | undefined,
): string | undefined {
  const { origin, pathname, search, hash } = window.location;
  const route = splitWorkspaceRoutePath(pathname);
  const canReturnToCatalogChat = hash === "" && normalizeRoutePath(route.appPath) === chatRoute
    && route.workspaceId === workspaceId.toLowerCase();
  const topic = handoff?.userId === userId ? handoff.topic : null;
  const activeDraftId = topic !== null ? markActiveDraftForTransfer?.() : null;
  const draftId = activeDraftId ?? findLatestMarkedCatalogDraftId(workspaceId);
  if (draftId === null && topic === null) return undefined;
  storeCatalogChatHandoff({
    userId,
    topic,
    transfer: draftId === null ? null : { draftId, sourceWorkspaceId: workspaceId, destinationWorkspaceId: null },
  });
  return canReturnToCatalogChat ? origin + chatRoute + search : undefined;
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
    reconcileCheckoutTabCopy(checkoutKey(handoff.userId, destination), readCheckoutChatTransfer(handoff.userId, destination));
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
