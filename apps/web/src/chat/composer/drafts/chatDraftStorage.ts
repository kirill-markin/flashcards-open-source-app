import { createBrowserUuidV4 } from "../../../browserUuid";
import { getAppConfig } from "../../../config";
import type { CardPendingAttachment, PendingAttachment } from "../../attachments/FileAttachment";
import type { LegacyEffortLevel } from "../../../types";
import { appendLegacyEffortTag } from "../../../legacyEffort";

export type ChatDraftContent = Readonly<{
  inputText: string;
  pendingAttachments: ReadonlyArray<PendingAttachment>;
  catalogHandoffId?: string;
}>;

export type StoredChatDraft = ChatDraftContent & Readonly<{
  updatedAt: number;
}>;

type StoredChatDraftWorkspaceState = Readonly<{
  version: 1;
  draftsBySessionId: Record<string, StoredChatDraft>;
}>;

type ChatDraftWorkspaceStateChangeListener = (workspaceId: string | null) => void;

type ChatDraftWorkspaceStateChangedDetail = Readonly<{
  workspaceId: string | null;
}>;

const CHAT_DRAFT_STORAGE_KEY_PREFIX = "flashcards-chat-drafts::";
const CHECKOUT_SOURCE_PREFIX = `${CHAT_DRAFT_STORAGE_KEY_PREFIX}checkout-source:`;
const CHAT_DRAFT_STORAGE_CHANGED_EVENT = "flashcards-chat-draft-storage-changed";
const CHAT_DRAFT_STORAGE_VERSION = 1;
let chatDraftUpdateSequence = Date.now();

function getBrowserStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }

  const storageValue = window.localStorage;
  if (
    typeof storageValue?.getItem !== "function"
    || typeof storageValue?.setItem !== "function"
    || typeof storageValue?.removeItem !== "function"
  ) {
    return null;
  }

  return storageValue;
}

function getBrowserWindow(): Window | null {
  if (typeof window === "undefined") {
    return null;
  }

  return window;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Array.isArray(value) === false;
}

function parseLegacyEffortLevel(value: unknown): LegacyEffortLevel | null {
  if (value === "fast" || value === "medium" || value === "long") {
    return value;
  }

  return null;
}

function parsePendingAttachment(value: unknown): PendingAttachment | null {
  if (isRecord(value) === false || typeof value.type !== "string") {
    return null;
  }

  if (value.type === "binary") {
    return null;
  }

  if (value.type === "card") {
    const tagsValue = value.tags;
    if (
      typeof value.attachmentId !== "string"
      || typeof value.cardId !== "string"
      || typeof value.frontText !== "string"
      || typeof value.backText !== "string"
      || Array.isArray(tagsValue) === false
    ) {
      return null;
    }

    const tags = tagsValue.every((tag) => typeof tag === "string") ? tagsValue as ReadonlyArray<string> : null;
    if (tags === null) {
      return null;
    }

    return {
      type: "card",
      attachmentId: value.attachmentId,
      cardId: value.cardId,
      frontText: value.frontText,
      backText: value.backText,
      tags: appendLegacyEffortTag(tags, parseLegacyEffortLevel(value.effortLevel) ?? undefined),
    };
  }

  return null;
}

function parseChatDraftContent(value: unknown): ChatDraftContent | null {
  if (isRecord(value) === false || typeof value.inputText !== "string" || Array.isArray(value.pendingAttachments) === false) {
    return null;
  }

  const pendingAttachments = value.pendingAttachments
    .map((attachment) => parsePendingAttachment(attachment))
    .filter((attachment): attachment is PendingAttachment => attachment !== null);

  return {
    inputText: value.inputText,
    pendingAttachments,
    ...readCatalogHandoffId(value.catalogHandoffId),
  };
}

function readCatalogHandoffId(value: unknown): Pick<ChatDraftContent, "catalogHandoffId"> {
  return typeof value === "string" && value !== "" ? { catalogHandoffId: value } : {};
}

function hasPersistedBinaryPendingAttachment(value: unknown): boolean {
  if (isRecord(value) === false || isRecord(value.draftsBySessionId) === false) {
    return false;
  }

  return Object.values(value.draftsBySessionId).some((draftValue) => {
    if (isRecord(draftValue) === false || Array.isArray(draftValue.pendingAttachments) === false) {
      return false;
    }

    return draftValue.pendingAttachments.some((attachmentValue) =>
      isRecord(attachmentValue) && attachmentValue.type === "binary");
  });
}

function parseStoredChatDraftWorkspaceState(value: unknown): StoredChatDraftWorkspaceState | null {
  if (isRecord(value) === false || value.version !== CHAT_DRAFT_STORAGE_VERSION) {
    return null;
  }

  if (isRecord(value.draftsBySessionId) === false) {
    return null;
  }

  const draftsBySessionId: Record<string, StoredChatDraft> = {};
  for (const [sessionId, draftValue] of Object.entries(value.draftsBySessionId)) {
    if (isRecord(draftValue) === false || typeof draftValue.updatedAt !== "number" || Number.isFinite(draftValue.updatedAt) === false) {
      continue;
    }

    const parsedDraft = parseChatDraftContent(draftValue);
    if (parsedDraft === null) {
      continue;
    }

    const persistableDraft = toPersistableChatDraftContent(parsedDraft);
    if (isDraftEmpty(persistableDraft)) {
      continue;
    }

    draftsBySessionId[sessionId] = {
      ...persistableDraft,
      updatedAt: draftValue.updatedAt,
    };
  }

  return {
    version: CHAT_DRAFT_STORAGE_VERSION,
    draftsBySessionId,
  };
}

function resolveWorkspaceStorageKey(workspaceId: string): string {
  return `${CHAT_DRAFT_STORAGE_KEY_PREFIX}${workspaceId}`;
}

function parseWorkspaceIdFromStorageKey(storageKey: string | null): string | null {
  if (storageKey === null || storageKey.startsWith(CHAT_DRAFT_STORAGE_KEY_PREFIX) === false) {
    return null;
  }

  if (storageKey.startsWith(CHECKOUT_SOURCE_PREFIX)) {
    return normalizeWorkspaceId(storageKey.slice(CHECKOUT_SOURCE_PREFIX.length).split(":", 1)[0]);
  }
  return normalizeWorkspaceId(storageKey.slice(CHAT_DRAFT_STORAGE_KEY_PREFIX.length));
}

function normalizeWorkspaceId(workspaceId: string | null): string | null {
  if (workspaceId === null) {
    return null;
  }

  const trimmedWorkspaceId = workspaceId.trim();
  return trimmedWorkspaceId === "" ? null : trimmedWorkspaceId;
}

// An interrupted catalog transfer can leave the same ID in both workspaces.
function checkoutSourceKey(workspaceId: string, draftId: string): string {
  return `${CHECKOUT_SOURCE_PREFIX}${workspaceId}:${draftId}`;
}

function movedSourceRevision(workspaceId: string, sessionId: string, draft: StoredChatDraft): string {
  return JSON.stringify([workspaceId, sessionId, draft.updatedAt, draft.catalogHandoffId, guestDraftContentHash(draft)]);
}

// An old tab can still hold the guest map when conversion keeps its workspace.
function omitMovedCheckoutSources(storage: Storage, workspaceId: string, drafts: Record<string, StoredChatDraft>): void {
  for (const [sessionId, draft] of Object.entries(drafts)) {
    const id = draft.catalogHandoffId ?? unmarkedGuestDraftId(sessionId, draft.updatedAt);
    const moved = storage.getItem(checkoutSourceKey(workspaceId, id)) ?? storage.getItem(CHECKOUT_SOURCE_PREFIX + id);
    if (moved === workspaceId || (moved !== null && moved === movedSourceRevision(workspaceId, sessionId, draft))) {
      delete drafts[sessionId];
    }
  }
}

function isDraftEmpty(draft: ChatDraftContent): boolean {
  return draft.inputText.trim() === "" && draft.pendingAttachments.length === 0;
}

function isPersistablePendingAttachment(attachment: PendingAttachment): attachment is CardPendingAttachment {
  return attachment.type === "card";
}

export function toPersistableChatDraftContent(draft: ChatDraftContent): ChatDraftContent {
  return {
    inputText: draft.inputText,
    pendingAttachments: draft.pendingAttachments.filter(isPersistablePendingAttachment),
    ...readCatalogHandoffId(draft.catalogHandoffId),
  };
}

function toPersistableDraftsBySessionId(
  draftsBySessionId: Readonly<Record<string, StoredChatDraft>>,
): Record<string, StoredChatDraft> {
  const nextDraftsBySessionId: Record<string, StoredChatDraft> = {};
  for (const [sessionId, draft] of Object.entries(draftsBySessionId)) {
    const persistableDraft = toPersistableChatDraftContent(draft);
    if (isDraftEmpty(persistableDraft)) {
      continue;
    }

    nextDraftsBySessionId[sessionId] = {
      ...persistableDraft,
      updatedAt: draft.updatedAt,
    };
  }

  return nextDraftsBySessionId;
}

function isQuotaExceededError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "QuotaExceededError";
}

function createNextDraftUpdatedAt(previous?: number): number {
  const nextUpdatedAt = Math.max(Date.now(), chatDraftUpdateSequence + 1, (previous ?? 0) + 1);
  chatDraftUpdateSequence = nextUpdatedAt;
  return nextUpdatedAt;
}

function areStringArraysEqual(
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>,
): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function arePendingAttachmentsEqual(
  left: PendingAttachment,
  right: PendingAttachment,
): boolean {
  if (left.type !== right.type) {
    return false;
  }

  if (left.type === "binary") {
    return right.type === "binary"
      && left.fileName === right.fileName
      && left.mediaType === right.mediaType
      && left.blob === right.blob;
  }

  return right.type === "card"
    && left.attachmentId === right.attachmentId
    && left.cardId === right.cardId
    && left.frontText === right.frontText
    && left.backText === right.backText
    && areStringArraysEqual(left.tags, right.tags);
}

export function areChatDraftContentsEqual(
  left: ChatDraftContent,
  right: ChatDraftContent,
): boolean {
  return left.inputText === right.inputText
    && left.pendingAttachments.length === right.pendingAttachments.length
    && left.pendingAttachments.every((attachment, index) => {
      const rightAttachment = right.pendingAttachments[index];
      return rightAttachment !== undefined && arePendingAttachmentsEqual(attachment, rightAttachment);
    });
}

function parseChatDraftWorkspaceStateChangedDetail(value: unknown): ChatDraftWorkspaceStateChangedDetail | null {
  if (isRecord(value) === false) {
    return null;
  }

  const workspaceIdValue = value.workspaceId;
  if (workspaceIdValue !== null && typeof workspaceIdValue !== "string") {
    return null;
  }

  return {
    workspaceId: normalizeWorkspaceId(workspaceIdValue),
  };
}

export function notifyChatDraftWorkspaceStateChanged(workspaceId: string | null): void {
  const windowValue = getBrowserWindow();
  if (windowValue === null) {
    return;
  }

  windowValue.dispatchEvent(new CustomEvent<ChatDraftWorkspaceStateChangedDetail>(
    CHAT_DRAFT_STORAGE_CHANGED_EVENT,
    {
      detail: {
        workspaceId: normalizeWorkspaceId(workspaceId),
      },
    },
  ));
}

function parseWorkspaceDraftSnapshot(raw: string | null): Readonly<{
  state: StoredChatDraftWorkspaceState;
  needsCleanup: boolean;
}> | null {
  if (raw === null) return { state: { version: CHAT_DRAFT_STORAGE_VERSION, draftsBySessionId: {} }, needsCleanup: false };
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  const state = parseStoredChatDraftWorkspaceState(value);
  return state === null ? null : { state, needsCleanup: hasPersistedBinaryPendingAttachment(value) };
}

function loadWorkspaceDraftState(workspaceId: string | null): StoredChatDraftWorkspaceState {
  const normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
  const storage = normalizedWorkspaceId === null ? null : getBrowserStorage();
  if (normalizedWorkspaceId === null || storage === null) {
    return { version: CHAT_DRAFT_STORAGE_VERSION, draftsBySessionId: {} };
  }

  const key = resolveWorkspaceStorageKey(normalizedWorkspaceId);
  const snapshot = parseWorkspaceDraftSnapshot(storage.getItem(key));
  if (snapshot === null) {
    storage.removeItem(key);
    return { version: CHAT_DRAFT_STORAGE_VERSION, draftsBySessionId: {} };
  }
  if (snapshot.needsCleanup) storeWorkspaceDraftState(normalizedWorkspaceId, snapshot.state);
  return snapshot.state;
}

// Sign-in cannot clean up a legacy map while another guest tab can still edit it.
export function readGuestDraftsForSignIn(workspaceId: string): Readonly<Record<string, StoredChatDraft>> {
  const storage = window.localStorage;
  const snapshot = parseWorkspaceDraftSnapshot(storage.getItem(resolveWorkspaceStorageKey(workspaceId)));
  if (snapshot === null) throw new Error("The saved chat draft revision is invalid.");
  const { draftsBySessionId } = snapshot.state;
  omitMovedCheckoutSources(storage, workspaceId, draftsBySessionId);
  return draftsBySessionId;
}

function storeWorkspaceDraftState(
  workspaceId: string | null,
  state: StoredChatDraftWorkspaceState,
): boolean {
  const normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
  if (normalizedWorkspaceId === null) {
    return false;
  }

  const storage = getBrowserStorage();
  if (storage === null) {
    return false;
  }

  const storageKey = resolveWorkspaceStorageKey(normalizedWorkspaceId);
  const nextDraftsBySessionId = toPersistableDraftsBySessionId(state.draftsBySessionId);
  omitMovedCheckoutSources(storage, normalizedWorkspaceId, nextDraftsBySessionId);

  if (Object.keys(nextDraftsBySessionId).length === 0) {
    storage.removeItem(storageKey);
    return true;
  }

  try {
    storage.setItem(
      storageKey,
      JSON.stringify({
        version: CHAT_DRAFT_STORAGE_VERSION,
        draftsBySessionId: nextDraftsBySessionId,
      }),
    );
    return true;
  } catch (error) {
    if (isQuotaExceededError(error) === false) {
      throw error;
    }

    return false;
  }
}

export function buildChatDraftSessionKey(sessionId: string | null): string {
  if (sessionId === null) {
    throw new Error("Chat draft sessionId is required");
  }

  const trimmedSessionId = sessionId.trim();
  if (trimmedSessionId === "") {
    throw new Error("Chat draft sessionId must not be empty");
  }

  return trimmedSessionId;
}

export function createChatDraftContent(
  inputText: string,
  pendingAttachments: ReadonlyArray<PendingAttachment>,
): ChatDraftContent {
  return {
    inputText,
    pendingAttachments,
  };
}

export function loadChatDraftWorkspaceState(workspaceId: string | null): Readonly<Record<string, StoredChatDraft>> {
  const { draftsBySessionId } = loadWorkspaceDraftState(workspaceId);
  const storage = getBrowserStorage();
  if (storage !== null && workspaceId !== null) omitMovedCheckoutSources(storage, workspaceId, draftsBySessionId);
  return draftsBySessionId;
}

export function storeChatDraftWorkspaceState(
  workspaceId: string | null,
  draftsBySessionId: Readonly<Record<string, StoredChatDraft>>,
): boolean {
  return storeWorkspaceDraftState(workspaceId, {
    version: CHAT_DRAFT_STORAGE_VERSION,
    draftsBySessionId: { ...draftsBySessionId },
  });
}

export type CheckoutChatDraft = Readonly<{ sessionId: string; draft: StoredChatDraft }>;

export type GuestChatDraftReference = Readonly<{
  storage: "workspace" | "scoped";
  sessionId: string;
  updatedAt: number;
  draftId: string;
  unmarkedContentHash?: number;
  markedContentHash?: number;
}>;

export type GuestChatDraftSelection = Readonly<{
  chatDraft?: GuestChatDraftReference;
  emptyChatSessionId?: string;
}>;

export const guestSignInDraftPrefix = "guest-sign-in:";

export function isMarkedGuestDraftId(draftId: string): boolean {
  const marker = draftId.startsWith(guestSignInDraftPrefix) ? draftId.slice(guestSignInDraftPrefix.length) : draftId;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(marker);
}

// A stale tab can write the same workspace map again. Identify the retired revision
// without writing a marker into the guest's draft or treating it as a catalog request.
export function unmarkedGuestDraftId(sessionId: string, updatedAt: number): string {
  return `${guestSignInDraftPrefix}${sessionId}:${updatedAt}`;
}

// Two tabs can produce the same millisecond revision. Compare a local checksum
// at the synchronous redirect guard without storing the message in the conversion.
export function guestDraftContentHash(draft: StoredChatDraft): number {
  const cards = draft.pendingAttachments.filter(isPersistablePendingAttachment)
    .map((card) => [card.attachmentId, card.cardId, card.frontText, card.backText, card.tags]);
  const content = JSON.stringify([draft.inputText, cards]);
  let hash = 2166136261;
  for (let index = 0; index < content.length; index += 1) hash = Math.imul(hash ^ content.charCodeAt(index), 16777619);
  return hash >>> 0;
}

// Checkout and unresolved edits stay outside the workspace map, which an older tab can replace.
export function checkoutChatDraftScope(userId: string, workspaceId: string): string {
  return "checkout:" + JSON.stringify([getAppConfig().apiBaseUrl, userId, workspaceId]);
}

export function readCheckoutChatDraft(scope: string | null): CheckoutChatDraft | null {
  if (scope === null) return null;
  const entries = Object.entries(loadChatDraftWorkspaceState(scope)).filter(([, draft]) => draft.catalogHandoffId !== undefined);
  if (entries.length === 0) return null;
  const [[sessionId, draft]] = entries;
  if (entries.length !== 1 || !sessionId.trim() || !draft.catalogHandoffId) {
    throw new Error("The saved Checkout chat draft is invalid.");
  }
  return { sessionId, draft };
}

export function matchesStoredDraft(saved: StoredChatDraft | undefined, expected: StoredChatDraft): boolean {
  return saved !== undefined && saved.updatedAt === expected.updatedAt && saved.catalogHandoffId === expected.catalogHandoffId
    && areChatDraftContentsEqual(saved, toPersistableChatDraftContent(expected));
}

// Callers hold the same lock as Checkout acceptance, including when retiring an accepted send.
export function replaceCheckoutChatDraft(
  scope: string, expected: CheckoutChatDraft | null, next: CheckoutChatDraft | null,
): boolean {
  const drafts = { ...loadChatDraftWorkspaceState(scope) };
  if (expected !== null) {
    if (!matchesStoredDraft(drafts[expected.sessionId], expected.draft)) return false;
    delete drafts[expected.sessionId];
  }
  if (next !== null) {
    // An in-place guest upgrade may assign a marker to the same revision, never replace one.
    if (expected !== null && next.draft.catalogHandoffId !== expected.draft.catalogHandoffId
      && (expected.draft.catalogHandoffId !== undefined || next.draft.updatedAt !== expected.draft.updatedAt
        || !areChatDraftContentsEqual(next.draft, expected.draft))) {
      throw new Error("The receiving chat draft identity changed.");
    }
    if (drafts[next.sessionId] !== undefined || (next.draft.catalogHandoffId !== undefined
      && Object.values(drafts).some((draft) => draft.catalogHandoffId !== undefined))) return false;
    drafts[next.sessionId] = next.draft;
  }
  if (!storeChatDraftWorkspaceState(scope, drafts)) throw new Error("Could not save the chat draft in this browser.");
  notifyChatDraftWorkspaceStateChanged(scope);
  return true;
}

type ScopedDraftChange = Readonly<{
  expected: CheckoutChatDraft | null;
  next: CheckoutChatDraft | null;
  recoveryId: string;
  revision: number;
}>;

function changePrefix(scope: string): string {
  return resolveWorkspaceStorageKey(scope) + ":change:";
}

export function isPendingScopedDraftChange(scope: string, changed: string | null): boolean {
  if (changed === null) return false;
  const key = resolveWorkspaceStorageKey(changed);
  return key.startsWith(changePrefix(scope)) && window.localStorage.getItem(key) !== null;
}

function persistableTarget(target: CheckoutChatDraft | null): CheckoutChatDraft | null {
  if (target === null) return null;
  const content = toPersistableChatDraftContent(target.draft);
  return isDraftEmpty(content) ? null : { sessionId: target.sessionId, draft: { ...content, updatedAt: target.draft.updatedAt } };
}

// Each edit gets its own key. Closing the tab before Web Locks schedules the writer cannot lose it.
export function stageScopedDraftChange(scope: string, change: ScopedDraftChange): string | null {
  const expected = persistableTarget(change.expected);
  const next = persistableTarget(change.next);
  if (expected === null && next === null) return null;
  const key = changePrefix(scope) + createBrowserUuidV4();
  window.localStorage.setItem(key, JSON.stringify({ ...change, expected, next }));
  return key;
}

function parseScopedDraftTarget(value: unknown): CheckoutChatDraft | null {
  if (value === null) return null;
  if (isRecord(value) && typeof value.sessionId === "string" && value.sessionId.trim()
    && isRecord(value.draft) && typeof value.draft.updatedAt === "number" && Number.isFinite(value.draft.updatedAt)) {
    const content = parseChatDraftContent(value.draft);
    if (content !== null && !isDraftEmpty(content)) {
      return { sessionId: value.sessionId, draft: { ...content, updatedAt: value.draft.updatedAt } };
    }
  }
  throw new Error("The saved chat draft revision is invalid.");
}

export function readScopedDraftChanges(scope: string): ReadonlyArray<ScopedDraftChange & { key: string }> {
  const prefix = changePrefix(scope);
  const changes: Array<ScopedDraftChange & { key: string }> = [];
  const storage = window.localStorage;
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key === null || !key.startsWith(prefix)) continue;
    const raw = storage.getItem(key);
    if (raw === null) continue;
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || typeof value.recoveryId !== "string" || !value.recoveryId.trim()
      || typeof value.revision !== "number" || !Number.isFinite(value.revision)) {
      throw new Error("The saved chat draft edit is invalid.");
    }
    changes.push({ key, recoveryId: value.recoveryId, revision: value.revision,
      expected: parseScopedDraftTarget(value.expected), next: parseScopedDraftTarget(value.next) });
  }
  return changes.sort((left, right) => left.revision - right.revision);
}

// Ordinary writers do not take the handoff lock. Retire only the copied revision,
// even after the receiver clears it. The next workspace save omits it.
export function retireCheckoutChatDraftSource(workspaceId: string, draftId: string, source: CheckoutChatDraft): void {
  const { sessionId, draft } = source;
  if (!matchesStoredDraft(readGuestDraftsForSignIn(workspaceId)[sessionId], draft)) return;
  window.localStorage.setItem(checkoutSourceKey(workspaceId, draftId), movedSourceRevision(workspaceId, sessionId, draft));
  notifyChatDraftWorkspaceStateChanged(workspaceId);
}

export function clearStoredChatDraftForSessionIfUnchanged(
  workspaceId: string | null,
  sessionId: string | null,
  expectedDraft: ChatDraftContent,
  expectedUpdatedAt: number | null,
): void {
  if (sessionId === null || expectedUpdatedAt === null) {
    return;
  }

  const currentState = loadWorkspaceDraftState(workspaceId);
  const currentDraft = readStoredChatDraftForSession(currentState.draftsBySessionId, sessionId);
  const persistableExpectedDraft = toPersistableChatDraftContent(expectedDraft);
  if (
    currentDraft === null
    || currentDraft.updatedAt !== expectedUpdatedAt
    || (expectedDraft.catalogHandoffId !== undefined && currentDraft.catalogHandoffId !== expectedDraft.catalogHandoffId)
    || areChatDraftContentsEqual(currentDraft, persistableExpectedDraft) === false
  ) {
    return;
  }

  const nextDraftsBySessionId = replaceChatDraftForSession(
    currentState.draftsBySessionId,
    sessionId,
    createChatDraftContent("", []),
  );
  if (!storeWorkspaceDraftState(workspaceId, {
    version: CHAT_DRAFT_STORAGE_VERSION,
    draftsBySessionId: { ...nextDraftsBySessionId },
  })) return;
  notifyChatDraftWorkspaceStateChanged(workspaceId);
}

export function subscribeToChatDraftWorkspaceStateChanges(
  listener: ChatDraftWorkspaceStateChangeListener,
): () => void {
  const windowValue = getBrowserWindow();
  if (windowValue === null) {
    return () => undefined;
  }

  const handleEvent = (event: Event): void => {
    if (event instanceof CustomEvent === false) {
      return;
    }

    const detail = parseChatDraftWorkspaceStateChangedDetail(event.detail);
    if (detail === null) {
      return;
    }

    listener(detail.workspaceId);
  };

  const handleStorageEvent = (event: StorageEvent): void => {
    const changedWorkspaceId = parseWorkspaceIdFromStorageKey(event.key);
    if (changedWorkspaceId === null) {
      return;
    }

    listener(changedWorkspaceId);
  };

  windowValue.addEventListener(CHAT_DRAFT_STORAGE_CHANGED_EVENT, handleEvent);
  windowValue.addEventListener("storage", handleStorageEvent);
  return () => {
    windowValue.removeEventListener(CHAT_DRAFT_STORAGE_CHANGED_EVENT, handleEvent);
    windowValue.removeEventListener("storage", handleStorageEvent);
  };
}

export function replaceChatDraftForSession(
  draftsBySessionId: Readonly<Record<string, StoredChatDraft>>,
  sessionId: string | null,
  draft: ChatDraftContent,
): Readonly<Record<string, StoredChatDraft>> {
  if (sessionId === null) {
    return draftsBySessionId;
  }

  const sessionKey = buildChatDraftSessionKey(sessionId);
  const nextDraftsBySessionId = { ...draftsBySessionId };

  if (isDraftEmpty(draft)) {
    delete nextDraftsBySessionId[sessionKey];
    return nextDraftsBySessionId;
  }

  nextDraftsBySessionId[sessionKey] = createUpdatedChatDraft(draft);
  return nextDraftsBySessionId;
}

export function createUpdatedChatDraft(draft: ChatDraftContent, previous?: number): StoredChatDraft {
  return {
    inputText: draft.inputText,
    pendingAttachments: draft.pendingAttachments,
    ...readCatalogHandoffId(draft.catalogHandoffId),
    updatedAt: createNextDraftUpdatedAt(previous),
  };
}

export function readChatDraftForSession(
  draftsBySessionId: Readonly<Record<string, StoredChatDraft>>,
  sessionId: string | null,
): ChatDraftContent | null {
  const storedDraft = readStoredChatDraftForSession(draftsBySessionId, sessionId);
  if (storedDraft === null) {
    return null;
  }

  return {
    inputText: storedDraft.inputText,
    pendingAttachments: storedDraft.pendingAttachments,
    ...readCatalogHandoffId(storedDraft.catalogHandoffId),
  };
}

export function readStoredChatDraftForSession(
  draftsBySessionId: Readonly<Record<string, StoredChatDraft>>,
  sessionId: string | null,
): StoredChatDraft | null {
  if (sessionId === null) {
    return null;
  }

  const draft = draftsBySessionId[buildChatDraftSessionKey(sessionId)];
  if (draft === undefined) {
    return null;
  }

  return {
    inputText: draft.inputText,
    pendingAttachments: draft.pendingAttachments,
    ...readCatalogHandoffId(draft.catalogHandoffId),
    updatedAt: draft.updatedAt,
  };
}
