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
  parkedImportText?: true;
}>;

type SessionRecord = Readonly<{ draft: StoredChatDraft; revisionId: string | null }>;

type StoredChatDraftWorkspaceState = Readonly<{
  version: 1;
  draftsBySessionId: Record<string, StoredChatDraft>;
}>;

type ChatDraftWorkspaceStateChangeListener = (workspaceId: string | null) => void;

type ChatDraftWorkspaceStateChangedDetail = Readonly<{
  workspaceId: string | null;
}>;

const CHAT_DRAFT_STORAGE_KEY_PREFIX = "flashcards-chat-drafts::";
const RETIRED_DRAFT_PREFIX = `${CHAT_DRAFT_STORAGE_KEY_PREFIX}retired:`;
const CHECKOUT_SCOPE_PREFIX = "checkout:";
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

function parseStoredChatDraft(value: unknown): StoredChatDraft | null {
  if (!isRecord(value) || typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) return null;
  const draft = parseChatDraftContent(value);
  if (draft === null || isDraftEmpty(draft)) return null;
  return {
    ...draft,
    updatedAt: value.updatedAt,
    ...(value.parkedImportText === true ? { parkedImportText: true } : {}),
  };
}

function parseStoredChatDraftWorkspaceState(value: unknown): StoredChatDraftWorkspaceState | null {
  if (!isRecord(value) || value.version !== CHAT_DRAFT_STORAGE_VERSION || !isRecord(value.draftsBySessionId)) return null;
  const draftsBySessionId: Record<string, StoredChatDraft> = {};
  for (const [sessionId, draftValue] of Object.entries(value.draftsBySessionId)) {
    const draft = parseStoredChatDraft(draftValue);
    if (draft !== null) draftsBySessionId[sessionId] = draft;
  }
  return { version: CHAT_DRAFT_STORAGE_VERSION, draftsBySessionId };
}

function resolveWorkspaceStorageKey(workspaceId: string): string {
  return `${CHAT_DRAFT_STORAGE_KEY_PREFIX}${workspaceId}`;
}

function parseWorkspaceIdFromStorageKey(storageKey: string | null): string | null {
  if (storageKey === null || storageKey.startsWith(CHAT_DRAFT_STORAGE_KEY_PREFIX) === false) {
    return null;
  }

  if (storageKey.startsWith(RETIRED_DRAFT_PREFIX)) {
    return normalizeWorkspaceId(storageKey.slice(RETIRED_DRAFT_PREFIX.length).split(":", 1)[0]);
  }
  if (storageKey.startsWith(CHECKOUT_SOURCE_PREFIX)) {
    return normalizeWorkspaceId(storageKey.slice(CHECKOUT_SOURCE_PREFIX.length).split(":", 1)[0]);
  }
  const id = storageKey.slice(CHAT_DRAFT_STORAGE_KEY_PREFIX.length);
  return normalizeWorkspaceId(id.startsWith(CHECKOUT_SCOPE_PREFIX) ? id : id.split("::", 1)[0]);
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
export function isMovedCheckoutSource(
  workspaceId: string, sessionId: string, draft: StoredChatDraft, storage: Storage = window.localStorage,
): boolean {
  const id = draft.catalogHandoffId ?? unmarkedGuestDraftId(sessionId, draft.updatedAt);
  const moved = storage.getItem(checkoutSourceKey(workspaceId, id)) ?? storage.getItem(CHECKOUT_SOURCE_PREFIX + id);
  return moved === workspaceId || (moved !== null && moved === movedSourceRevision(workspaceId, sessionId, draft));
}

// A synchronous writer can replace the session key at any point during cleanup.
// New writes have a unique ID. Older records need the full revision to disambiguate equal timestamps.
function retirementKey(workspaceId: string, sessionId: string, { draft, revisionId }: SessionRecord): string {
  return RETIRED_DRAFT_PREFIX + workspaceId + ":" + JSON.stringify([
    sessionId, draft.updatedAt, draft.catalogHandoffId, draft.parkedImportText, revisionId ?? guestDraftContentHash(draft),
  ]);
}

function retirementValue({ draft, revisionId }: SessionRecord): string {
  return revisionId === null ? JSON.stringify(persistableDraft(draft)) : String(guestDraftContentHash(draft));
}

function isRetiredDraft(storage: Storage, workspaceId: string, sessionId: string, record: SessionRecord): boolean {
  const marker = storage.getItem(retirementKey(workspaceId, sessionId, record));
  return (marker !== null && marker === retirementValue(record))
    || isMovedCheckoutSource(workspaceId, sessionId, record.draft, storage);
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

export function persistableDraft(draft: StoredChatDraft | undefined): StoredChatDraft | null {
  if (draft === undefined) return null;
  const content = toPersistableChatDraftContent(draft);
  if (isDraftEmpty(content)) return null;
  return { ...content, updatedAt: draft.updatedAt, parkedImportText: draft.parkedImportText };
}

function isQuotaExceededError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "QuotaExceededError";
}

export function isChatDraftStorageError(error: unknown): boolean {
  return error instanceof DOMException && (error.name === "SecurityError" || isQuotaExceededError(error));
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

export function sameChatDraftRevision(left: StoredChatDraft, right: StoredChatDraft): boolean {
  return left.updatedAt === right.updatedAt && left.catalogHandoffId === right.catalogHandoffId
    && left.parkedImportText === right.parkedImportText && areChatDraftContentsEqual(left, right);
}

export function arePersistableChatDraftsSaved(
  workspaceId: string | null,
  drafts: Readonly<Record<string, StoredChatDraft>>,
): boolean {
  try {
    return Object.entries(drafts).every(([sessionId, entry]) => {
      const draft = persistableDraft(entry);
      if (draft === null) return true;
      const saved = loadStoredChatDraftForSession(workspaceId, sessionId);
      return saved !== null && sameChatDraftRevision(saved, draft);
    });
  } catch (error) {
    if (isChatDraftStorageError(error)) return false;
    throw error;
  }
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

function readWorkspaceDrafts(storage: Storage, workspaceId: string): Record<string, StoredChatDraft> {
  const snapshot = parseWorkspaceDraftSnapshot(storage.getItem(resolveWorkspaceStorageKey(workspaceId)));
  if (snapshot === null) throw new Error("The saved chat draft revision is invalid.");
  return snapshot.state.draftsBySessionId;
}

function readSessionRecord(raw: string, strict = false): SessionRecord | null {
  if (raw === "null") return null;
  try {
    const value: unknown = JSON.parse(raw);
    const draft = parseStoredChatDraft(value);
    if (draft === null && strict) throw new Error("The saved chat draft revision is invalid.");
    const revisionId = isRecord(value) && typeof value.revisionId === "string" ? value.revisionId : null;
    return draft === null ? null : { draft, revisionId };
  } catch (error) {
    if (!strict && error instanceof SyntaxError) return null;
    throw error;
  }
}

function loadLegacyWorkspaceDrafts(storage: Storage, storageKey: string): Record<string, StoredChatDraft> {
  const raw = storage.getItem(storageKey);
  const snapshot = parseWorkspaceDraftSnapshot(raw);
  if (snapshot === null) {
    if (storage.getItem(storageKey) === raw) storage.removeItem(storageKey);
    return {};
  }
  const { state } = snapshot;
  if (snapshot.needsCleanup && storage.getItem(storageKey) === raw) {
    if (Object.keys(state.draftsBySessionId).length === 0) storage.removeItem(storageKey);
    else {
      try {
        storage.setItem(storageKey, JSON.stringify(state));
      } catch (error) {
        if (!isQuotaExceededError(error)) throw error;
      }
    }
  }
  return state.draftsBySessionId;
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
  const id = normalizeWorkspaceId(workspaceId);
  if (id === null) return {};
  const storage = getBrowserStorage();
  if (storage === null) return {};
  if (id.startsWith(CHECKOUT_SCOPE_PREFIX)) return readWorkspaceDrafts(storage, id);
  return readSessionDrafts(storage, id, loadLegacyWorkspaceDrafts(storage, resolveWorkspaceStorageKey(id)));
}

// A sign-in snapshot must never rewrite the legacy map or prune a competing edit.
export function readGuestDraftsForSignIn(workspaceId: string): Readonly<Record<string, StoredChatDraft>> {
  const storage = window.localStorage;
  const drafts = readWorkspaceDrafts(storage, workspaceId);
  return workspaceId.startsWith(CHECKOUT_SCOPE_PREFIX) ? drafts : readSessionDrafts(storage, workspaceId, drafts, true);
}

function readSessionDrafts(
  storage: Storage, workspaceId: string, drafts: Record<string, StoredChatDraft>, strict = false,
): Readonly<Record<string, StoredChatDraft>> {
  for (const [sessionId, draft] of Object.entries(drafts)) {
    if (isRetiredDraft(storage, workspaceId, sessionId, { draft, revisionId: null })) delete drafts[sessionId];
  }
  const prefix = resolveWorkspaceStorageKey(workspaceId) + "::";
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix)) continue;
    const sessionId = key.slice(prefix.length);
    const raw = storage.getItem(key);
    if (raw === null) continue;
    const record = readSessionRecord(raw, strict);
    if (record === null || isRetiredDraft(storage, workspaceId, sessionId, record)) delete drafts[sessionId];
    else drafts[sessionId] = record.draft;
  }
  return drafts;
}

function readCurrentRecord(storage: Storage, workspaceId: string, sessionId: string): SessionRecord | null {
  const raw = storage.getItem(resolveWorkspaceStorageKey(workspaceId) + "::" + sessionId);
  const record = raw === null ? { draft: readWorkspaceDrafts(storage, workspaceId)[sessionId], revisionId: null }
    : readSessionRecord(raw);
  return record?.draft === undefined || isRetiredDraft(storage, workspaceId, sessionId, record) ? null : record;
}

export function loadStoredChatDraftForSession(workspaceId: string | null, sessionId: string): StoredChatDraft | null {
  const id = normalizeWorkspaceId(workspaceId);
  if (id === null) return null;
  const storage = getBrowserStorage();
  if (storage === null) return null;
  const sessionKey = buildChatDraftSessionKey(sessionId);
  if (id.startsWith(CHECKOUT_SCOPE_PREFIX)) return readWorkspaceDrafts(storage, id)[sessionKey] ?? null;
  return readCurrentRecord(storage, id, sessionKey)?.draft ?? null;
}

// Only the named sessions change. Write a move's destination before removing its source.
export function storeChatDraftWorkspaceState(
  workspaceId: string | null,
  changes: Readonly<Record<string, StoredChatDraft | undefined>>,
  expected?: Readonly<Record<string, StoredChatDraft | null>>,
): boolean {
  const id = normalizeWorkspaceId(workspaceId);
  if (id === null || id.startsWith(CHECKOUT_SCOPE_PREFIX)) return false;
  const storage = getBrowserStorage();
  if (storage === null) return false;
  const workspaceKey = resolveWorkspaceStorageKey(id);
  const prefix = workspaceKey + "::";
  const legacyRaw = storage.getItem(workspaceKey);
  const snapshot = parseWorkspaceDraftSnapshot(legacyRaw);
  if (snapshot === null) return false;
  const legacy = snapshot.state.draftsBySessionId;
  function unchanged(sessionId: string): boolean {
    const before = expected?.[sessionId];
    if (before === undefined) return true;
    const current = loadStoredChatDraftForSession(id, sessionId);
    return before === null ? current === null : current !== null && sameChatDraftRevision(before, current);
  }
  const removals = new Set<string>();
  try {
    for (const [sessionId, draft] of Object.entries(changes)) {
      const content = persistableDraft(draft);
      if (content === null) {
        removals.add(buildChatDraftSessionKey(sessionId));
        continue;
      }
      const key = prefix + buildChatDraftSessionKey(sessionId);
      const raw = JSON.stringify({ ...content, revisionId: createBrowserUuidV4() });
      const previous = expected?.[sessionId] === null ? storage.getItem(key) : null;
      if (!unchanged(sessionId)) return false;
      storage.setItem(key, raw);
      if (storage.getItem(key) !== raw) return false;
      // Only the marker for the overwritten revision can be reclaimed safely.
      const replaced = previous === null ? null : readSessionRecord(previous);
      if (replaced?.revisionId != null) storage.removeItem(retirementKey(id, sessionId, replaced));
    }
    const legacyIds = Object.keys(legacy);
    for (const sessionId of removals) {
      const current = readCurrentRecord(storage, id, sessionId);
      const before = expected?.[sessionId];
      if (current === null) {
        if (before != null) return false;
        continue;
      }
      if (before === null || (before !== undefined && !sameChatDraftRevision(before, current.draft))) return false;
      // Ordinary writers never target the legacy map, so its sole entry can be removed even at quota.
      if (legacyIds.length === 1 && legacy[sessionId] !== undefined && storage.getItem(prefix + sessionId) === null
        && sameChatDraftRevision(legacy[sessionId], current.draft) && storage.getItem(workspaceKey) === legacyRaw) {
        storage.removeItem(workspaceKey);
        if (storage.getItem(workspaceKey) !== null) return false;
      } else {
        const key = retirementKey(id, sessionId, current);
        const marker = retirementValue(current);
        storage.setItem(key, marker);
        if (storage.getItem(key) !== marker) return false;
      }
    }
    return true;
  } catch (error) {
    if (!isQuotaExceededError(error)) throw error;
    return false;
  }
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
  return CHECKOUT_SCOPE_PREFIX + JSON.stringify([getAppConfig().apiBaseUrl, userId, workspaceId]);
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
  const content = persistableDraft(expected);
  return saved !== undefined && content !== null && sameChatDraftRevision(saved, content);
}

// Callers hold the same lock as Checkout acceptance, including when retiring an accepted send.
export function replaceCheckoutChatDraft(
  scope: string, expected: CheckoutChatDraft | null, next: CheckoutChatDraft | null,
): boolean {
  if (!scope.startsWith(CHECKOUT_SCOPE_PREFIX)) throw new Error("A protected chat draft scope is required.");
  const storage = window.localStorage;
  const key = resolveWorkspaceStorageKey(scope);
  const drafts = readWorkspaceDrafts(storage, scope);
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
    const draft = persistableDraft(next.draft);
    if (draft !== null) drafts[next.sessionId] = draft;
  }
  const raw = Object.keys(drafts).length === 0 ? null
    : JSON.stringify({ version: CHAT_DRAFT_STORAGE_VERSION, draftsBySessionId: drafts });
  if (raw === null) storage.removeItem(key);
  else storage.setItem(key, raw);
  if (storage.getItem(key) !== raw) throw new Error("Could not save the chat draft in this browser.");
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
  const draft = persistableDraft(target.draft);
  return draft === null ? null : { sessionId: target.sessionId, draft };
}

// Each edit gets its own key. Closing the tab before Web Locks schedules the writer cannot lose it.
export function stageScopedDraftChange(scope: string, change: ScopedDraftChange): string | null {
  const expected = persistableTarget(change.expected);
  const next = persistableTarget(change.next);
  if (expected === null && next === null) return null;
  const key = changePrefix(scope) + createBrowserUuidV4();
  const raw = JSON.stringify({ ...change, expected, next });
  window.localStorage.setItem(key, raw);
  if (window.localStorage.getItem(key) !== raw) throw new Error("Could not save the chat draft in this browser.");
  return key;
}

function parseScopedDraftTarget(value: unknown): CheckoutChatDraft | null {
  if (value === null) return null;
  if (isRecord(value) && typeof value.sessionId === "string" && value.sessionId.trim()) {
    const draft = parseStoredChatDraft(value.draft);
    if (draft !== null) return { sessionId: value.sessionId, draft };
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
// even after the receiver clears it or another tab saves the workspace again.
export function retireCheckoutChatDraftSource(workspaceId: string, draftId: string, source: CheckoutChatDraft): void {
  const { sessionId, draft } = source;
  if (!matchesStoredDraft(readGuestDraftsForSignIn(workspaceId)[sessionId], draft)) return;
  const key = checkoutSourceKey(workspaceId, draftId);
  const revision = movedSourceRevision(workspaceId, sessionId, draft);
  window.localStorage.setItem(key, revision);
  if (window.localStorage.getItem(key) !== revision) throw new Error("Could not retire the copied chat draft in this browser.");
  notifyChatDraftWorkspaceStateChanged(workspaceId);
}

export function clearStoredChatDraftForSessionIfUnchanged(
  workspaceId: string | null,
  sessionId: string | null,
  expectedDraft: ChatDraftContent,
  expectedUpdatedAt: number | null,
): Readonly<{ status: "failed" }> | Readonly<{ status: "ok"; remaining: StoredChatDraft | null }> {
  if (sessionId === null) return { status: "ok", remaining: null };
  try {
    const current = loadStoredChatDraftForSession(workspaceId, sessionId);
    const expected = expectedUpdatedAt === null ? null : persistableDraft({ ...expectedDraft, updatedAt: expectedUpdatedAt });
    if (current === null || expected === null || !sameChatDraftRevision(current, expected)) {
      return { status: "ok", remaining: current };
    }
    if (!storeChatDraftWorkspaceState(workspaceId, { [sessionId]: undefined }, { [sessionId]: current })) return { status: "failed" };
    notifyChatDraftWorkspaceStateChanged(workspaceId);
    return { status: "ok", remaining: loadStoredChatDraftForSession(workspaceId, sessionId) };
  } catch (error) {
    if (isChatDraftStorageError(error)) return { status: "failed" };
    throw error;
  }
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

  nextDraftsBySessionId[sessionKey] = createUpdatedChatDraft(draft, draftsBySessionId[sessionKey]?.updatedAt);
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
    ...(draft.parkedImportText === true ? { parkedImportText: true } : {}),
  };
}
