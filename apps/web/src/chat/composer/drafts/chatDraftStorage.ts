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
  revisionId?: string;
  parkedImportText?: true;
}>;

type SessionRecord = Readonly<{
  draft: StoredChatDraft;
  revisionKey: string | null;
  supersedes?: string | StoredChatDraft;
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
const MOVE_PREFIX = CHAT_DRAFT_STORAGE_KEY_PREFIX + "moving:";
const RELEASE_PREFIX = CHAT_DRAFT_STORAGE_KEY_PREFIX + "release:";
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

function parseStoredChatDraft(value: unknown): StoredChatDraft | null {
  if (!isRecord(value) || typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) return null;
  const draft = parseChatDraftContent(value);
  if (draft === null || isDraftEmpty(draft)) return null;
  return {
    ...draft,
    updatedAt: value.updatedAt,
    ...(typeof value.revisionId === "string" && value.revisionId !== "" ? { revisionId: value.revisionId } : {}),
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

  const releasePrefix = RELEASE_PREFIX + CHAT_DRAFT_STORAGE_KEY_PREFIX;
  if (storageKey.startsWith(releasePrefix)) {
    return normalizeWorkspaceId(storageKey.slice(releasePrefix.length).split("::", 1)[0]);
  }
  for (const prefix of [MOVE_PREFIX, RETIRED_DRAFT_PREFIX, CHECKOUT_SOURCE_PREFIX]) {
    if (storageKey.startsWith(prefix)) return normalizeWorkspaceId(storageKey.slice(prefix.length).split(":", 1)[0]);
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
  const source = [workspaceId, sessionId, draft.updatedAt, draft.catalogHandoffId, guestDraftContentHash(draft)];
  if (draft.revisionId !== undefined) source.push(draft.revisionId);
  return JSON.stringify(source);
}

// An old tab can still hold the guest map when conversion keeps its workspace.
export function isMovedCheckoutSource(
  workspaceId: string, sessionId: string, draft: StoredChatDraft, storage: Storage = window.localStorage,
): boolean {
  const id = draft.catalogHandoffId ?? unmarkedGuestDraftId(sessionId, draft.updatedAt);
  const moved = storage.getItem(checkoutSourceKey(workspaceId, id)) ?? storage.getItem(CHECKOUT_SOURCE_PREFIX + id);
  return moved === workspaceId || (moved !== null && moved === movedSourceRevision(workspaceId, sessionId, draft));
}

// Neither the legacy workspace map nor the mutable session slot can be removed
// conditionally. An old tab may replace either one between a read and a delete.
function retirementKey(workspaceId: string, sessionId: string, draft: StoredChatDraft): string {
  return RETIRED_DRAFT_PREFIX + workspaceId + ":" + JSON.stringify([
    sessionId, draft.updatedAt, draft.catalogHandoffId, draft.parkedImportText, draft.revisionId ?? guestDraftContentHash(draft),
  ]);
}

function retirementValue(draft: StoredChatDraft): string {
  return draft.revisionId === undefined ? JSON.stringify(persistableDraft(draft)) : String(guestDraftContentHash(draft));
}

function isRetiredDraft(storage: Storage, workspaceId: string, sessionId: string, draft: StoredChatDraft): boolean {
  const marker = storage.getItem(retirementKey(workspaceId, sessionId, draft));
  return (marker !== null && marker === retirementValue(draft))
    || isMovedCheckoutSource(workspaceId, sessionId, draft, storage);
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
  return { ...content, updatedAt: draft.updatedAt, revisionId: draft.revisionId, parkedImportText: draft.parkedImportText };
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
  return left.revisionId === right.revisionId && left.updatedAt === right.updatedAt
    && left.catalogHandoffId === right.catalogHandoffId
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
      return saved != null && sameChatDraftRevision(saved, draft);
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

function parseWorkspaceDraftSnapshot(raw: string | null): Record<string, StoredChatDraft> | null {
  if (raw === null) return {};
  try {
    return parseStoredChatDraftWorkspaceState(JSON.parse(raw))?.draftsBySessionId ?? null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function readWorkspaceDrafts(storage: Storage, workspaceId: string): Record<string, StoredChatDraft> {
  const drafts = parseWorkspaceDraftSnapshot(storage.getItem(resolveWorkspaceStorageKey(workspaceId)));
  if (drafts === null) throw new Error("The saved chat draft revision is invalid.");
  return drafts;
}

function readSessionRecord(raw: string, revisionKey: string | null, strict: boolean): SessionRecord | null {
  if (raw === "null") return null;
  try {
    const value: unknown = JSON.parse(raw);
    const draft = parseStoredChatDraft(value);
    if (draft === null || !isRecord(value)) {
      if (strict) throw new Error("The saved chat draft revision is invalid.");
      return null;
    }
    const previous = revisionKey === null ? undefined : value.supersedes;
    const supersedes = typeof previous === "string" && previous !== "" && !previous.includes("::")
      ? previous : parseStoredChatDraft(previous) ?? undefined;
    if (strict && previous !== undefined && supersedes === undefined) throw new Error("The saved chat draft revision is invalid.");
    return { draft, revisionKey, supersedes };
  } catch (error) {
    if (!strict && error instanceof SyntaxError) return null;
    throw error;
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
  const id = normalizeWorkspaceId(workspaceId);
  if (id === null) return {};
  const storage = getBrowserStorage();
  if (storage === null) return {};
  if (id.startsWith(CHECKOUT_SCOPE_PREFIX)) return readWorkspaceDrafts(storage, id);
  const legacy = parseWorkspaceDraftSnapshot(storage.getItem(resolveWorkspaceStorageKey(id))) ?? {};
  return readSessionDrafts(storage, id, legacy, false);
}

// A sign-in snapshot must never rewrite the legacy map or prune a competing edit.
export function readGuestDraftsForSignIn(workspaceId: string): Readonly<Record<string, StoredChatDraft>> {
  const storage = window.localStorage;
  const drafts = readWorkspaceDrafts(storage, workspaceId);
  return workspaceId.startsWith(CHECKOUT_SCOPE_PREFIX) ? drafts : readSessionDrafts(storage, workspaceId, drafts, true);
}

function revisionStorageKey(workspaceId: string, sessionId: string, revisionId: string): string {
  return resolveWorkspaceStorageKey(workspaceId) + "::" + sessionId + "::" + revisionId;
}

// Interrupted moves can leave the revision under its recovery key.
function moveCopyKey(key: string): string {
  const offset = key.lastIndexOf("::") + 2;
  const suffix = key.slice(offset);
  return key.slice(0, offset) + (suffix.startsWith("move:") ? suffix.slice(5) : "move:" + suffix);
}

function readSessionRecords(
  storage: Storage, workspaceId: string, legacy: Record<string, StoredChatDraft>, strict: boolean,
  onlySessionId?: string, excludeKey?: string, snapshot?: ReadonlyArray<string>,
): Map<string, SessionRecord> {
  const records = new Map<string, SessionRecord>();
  const keys = snapshot ?? readDraftKeys(storage);
  const moves = readMoves(storage, workspaceId, keys);
  for (const [sessionId, draft] of Object.entries(legacy)) {
    if (onlySessionId !== undefined && sessionId !== onlySessionId) continue;
    if (!isRetiredDraft(storage, workspaceId, sessionId, draft)
      && !isLegacyReleased(storage, moves, workspaceId, sessionId, draft)) records.set(sessionId, { draft, revisionKey: null });
  }
  const prefix = resolveWorkspaceStorageKey(workspaceId) + "::";
  for (const key of keys) {
    if (!key.startsWith(prefix) || key === excludeKey) continue;
    const suffix = key.slice(prefix.length);
    const separator = suffix.lastIndexOf("::");
    const sessionId = separator < 0 ? suffix : suffix.slice(0, separator);
    if (onlySessionId !== undefined && sessionId !== onlySessionId) continue;
    const raw = storage.getItem(key);
    if (raw === null) continue;
    const revisionKey = separator < 0 ? null : key;
    const record = readSessionRecord(raw, revisionKey, strict);
    if (record === null) continue;
    const { draft } = record;
    if (revisionKey !== null && draft.revisionId !== suffix.slice(separator + 2).replace(/^move:/u, "")) {
      if (strict) throw new Error("The saved chat draft revision is invalid.");
      continue;
    }
    const previous = records.get(sessionId);
    if (previous !== undefined && !preferRecord(record, previous)) continue;
    if (revisionKey === null) {
      if (isLegacyReleased(storage, moves, workspaceId, sessionId, draft)) continue;
      if (isRetiredDraft(storage, workspaceId, sessionId, draft)
        || (draft.revisionId !== undefined && isMovedCheckoutSource(workspaceId, sessionId, { ...draft, revisionId: undefined }, storage))) {
        if (previous?.revisionKey === null && previous.draft.updatedAt < draft.updatedAt) records.delete(sessionId);
        continue;
      }
    } else if (isReleased(storage, moves, revisionKey) || isMovedCheckoutSource(workspaceId, sessionId, draft, storage)) continue;
    records.set(sessionId, record);
  }
  return records;
}

function supersedesRecord(current: SessionRecord, other: SessionRecord): boolean {
  const previous = current.supersedes;
  if (previous === undefined) return false;
  return typeof previous === "string" ? other.revisionKey !== null && previous === other.draft.revisionId
    : other.revisionKey === null && sameChatDraftRevision(previous, other.draft);
}

function preferRecord(candidate: SessionRecord, current: SessionRecord): boolean {
  if (supersedesRecord(candidate, current)) return true;
  if (supersedesRecord(current, candidate)) return false;
  if (candidate.draft.updatedAt !== current.draft.updatedAt) return candidate.draft.updatedAt > current.draft.updatedAt;
  if (current.revisionKey === null) return true;
  if (candidate.revisionKey === null) return false;
  if (candidate.draft.revisionId === current.draft.revisionId) return !candidate.revisionKey.includes("::move:");
  return candidate.revisionKey > current.revisionKey;
}

function readSessionDrafts(
  storage: Storage, workspaceId: string, legacy: Record<string, StoredChatDraft>, strict: boolean,
): Readonly<Record<string, StoredChatDraft>> {
  const records = readSessionRecords(storage, workspaceId, legacy, strict);
  return Object.fromEntries(Array.from(records, ([sessionId, record]) => [sessionId, record.draft]));
}

function readCurrentRecord(
  storage: Storage, workspaceId: string, sessionId: string, excludeKey?: string, keys?: ReadonlyArray<string>,
): SessionRecord | null {
  const workspaceKey = resolveWorkspaceStorageKey(workspaceId);
  function read(raw: string | null, snapshot?: ReadonlyArray<string>): SessionRecord | null {
    const legacy = parseWorkspaceDraftSnapshot(raw) ?? {};
    return readSessionRecords(storage, workspaceId, legacy, false, sessionId, excludeKey, snapshot).get(sessionId) ?? null;
  }
  const snapshot = storage.getItem(workspaceKey);
  const record = read(snapshot, keys);
  // Enumeration is not a snapshot. A peer can replace the legacy map or
  // remove the selected key and shift its replacement past the cursor.
  const removed = record?.revisionKey != null && storage.getItem(record.revisionKey) === null;
  const latest = storage.getItem(workspaceKey);
  return removed || latest !== snapshot ? read(latest) : record;
}

// A send can finish while another revision is visible, even as a move rolls back.
function readExpectedSource(
  storage: Storage, workspaceId: string, sessionId: string, expected: StoredChatDraft | null | undefined,
): SessionRecord | null {
  if (expected == null) return readCurrentRecord(storage, workspaceId, sessionId);
  if (expected.revisionId !== undefined && !expected.revisionId.includes("::")) {
    const original = revisionStorageKey(workspaceId, sessionId, expected.revisionId);
    for (const key of [original, moveCopyKey(original)]) {
      const raw = storage.getItem(key);
      if (raw === null) continue;
      const record = readSessionRecord(raw, key, false);
      if (record !== null && sameChatDraftRevision(record.draft, expected)
        && !isMovedCheckoutSource(workspaceId, sessionId, expected, storage)) return record;
    }
  }
  // A move's temporary release cannot acknowledge an independent send.
  const workspace = resolveWorkspaceStorageKey(workspaceId);
  const legacy = parseWorkspaceDraftSnapshot(storage.getItem(workspace))?.[sessionId];
  const slot = storage.getItem(workspace + "::" + sessionId);
  const matchesSlot = slot !== null && matchesRevision(readSessionRecord(slot, null, false), expected)
    && (expected.revisionId === undefined || !isMovedCheckoutSource(workspaceId, sessionId, { ...expected, revisionId: undefined }, storage));
  if ((matchesStoredDraft(legacy, expected) || matchesSlot) && !isRetiredDraft(storage, workspaceId, sessionId, expected)) {
    return { draft: expected, revisionKey: null };
  }
  return readCurrentRecord(storage, workspaceId, sessionId);
}

export function loadStoredChatDraftForSession(
  workspaceId: string | null, sessionId: string, expected?: StoredChatDraft | null,
): StoredChatDraft | null {
  const id = normalizeWorkspaceId(workspaceId);
  if (id === null) return null;
  const storage = getBrowserStorage();
  if (storage === null) return null;
  const sessionKey = buildChatDraftSessionKey(sessionId);
  if (id.startsWith(CHECKOUT_SCOPE_PREFIX)) return readWorkspaceDrafts(storage, id)[sessionKey] ?? null;
  const current = readCurrentRecord(storage, id, sessionKey);
  if (expected == null || matchesRevision(current, expected)) return current?.draft ?? null;
  const moves = readMoves(storage, id);
  const released = expected.revisionId !== undefined
    && (current === null || isReleased(storage, moves, revisionStorageKey(id, sessionKey, expected.revisionId)));
  if (released || isLegacyReleased(storage, moves, id, sessionKey, expected)) {
    return readExpectedSource(storage, id, sessionKey, expected)?.draft ?? null;
  }
  return current?.draft ?? null;
}

function removeVerified(storage: Storage, key: string): boolean {
  storage.removeItem(key);
  return storage.getItem(key) === null;
}

function retireLegacyDraft(storage: Storage, workspaceId: string, sessionId: string, draft: StoredChatDraft): boolean {
  const key = retirementKey(workspaceId, sessionId, draft);
  const marker = retirementValue(draft);
  if (storage.getItem(key) !== marker) storage.setItem(key, marker);
  return storage.getItem(key) === marker;
}

function releaseKey(key: string): string {
  return RELEASE_PREFIX + (key.includes("::move:") ? moveCopyKey(key) : key);
}

type DraftMove = Readonly<{
  operation: string;
  source: string;
  legacyMarker?: string;
  destinations: ReadonlyArray<string>;
}>;

function readStorageKeys(storage: Storage): string[] {
  const keys: string[] = [];
  const length = storage.length;
  for (let index = 0; index < length; index += 1) {
    const key = storage.key(index);
    if (key !== null) keys.push(key);
  }
  return keys;
}

// A removal can shift a move or a competing revision behind the cursor.
function stableStorageKeys(storage: Storage): string[] | null {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const keys = readStorageKeys(storage);
    if (keys.every((key, index) => storage.key(index) === key) && storage.length === keys.length) return keys;
  }
  return null;
}

function readDraftKeys(storage: Storage): string[] {
  // Under sustained churn, ask the browser for the key list in one operation
  // rather than combining indices from different versions of the storage area.
  return stableStorageKeys(storage) ?? Object.getOwnPropertyNames(storage);
}

function readMoves(storage: Storage, workspaceId: string, keys?: ReadonlyArray<string>): DraftMove[] {
  const prefix = MOVE_PREFIX + workspaceId + ":";
  const moves: DraftMove[] = [];
  for (const operation of keys ?? readDraftKeys(storage)) {
    if (!operation.startsWith(prefix) || operation.slice(prefix.length).includes(":")) continue;
    const raw = storage.getItem(operation);
    if (raw === null) continue;
    const move: unknown = JSON.parse(raw);
    if (!isRecord(move) || typeof move.source !== "string" || !Array.isArray(move.destinations)
      || !move.destinations.every((key) => typeof key === "string")) continue;
    const legacyMarker = typeof move.legacyMarker === "string" ? move.legacyMarker : undefined;
    moves.push({ operation, source: move.source, legacyMarker, destinations: move.destinations });
  }
  return moves;
}

function moveReleaseKey(source: string, operation: string): string {
  return source + ":" + operation.slice(operation.lastIndexOf(":") + 1);
}

function isAcknowledged(storage: Storage, operation: string): boolean {
  return storage.getItem(operation + ":pending") === null && storage.getItem(operation + ":unconfirmed") === null
    && storage.getItem(operation) !== null;
}

function hasRelease(storage: Storage, move: DraftMove): boolean {
  return (storage.getItem(moveReleaseKey(move.source, move.operation)) === move.operation
    && storage.getItem(move.operation + ":permission") !== null) || isAcknowledged(storage, move.operation);
}

function isLegacyReleased(
  storage: Storage, moves: ReadonlyArray<DraftMove>, workspaceId: string, sessionId: string, draft: StoredChatDraft,
): boolean {
  return moves.some((move) => move.source === retirementKey(workspaceId, sessionId, draft)
    && move.legacyMarker === retirementValue(draft) && hasRelease(storage, move));
}

function isReleased(storage: Storage, moves: ReadonlyArray<DraftMove>, key: string): boolean {
  const source = releaseKey(key);
  const operation = storage.getItem(source);
  return (operation !== null && operation.startsWith(MOVE_PREFIX) && storage.getItem(operation) !== null)
    || moves.some((move) => move.source === source && hasRelease(storage, move));
}

function hasUncontestedDestination(storage: Storage, workspaceId: string, key: string): boolean {
  const prefix = resolveWorkspaceStorageKey(workspaceId) + "::";
  if (!key.startsWith(prefix)) return false;
  const separator = key.lastIndexOf("::");
  if (separator <= prefix.length) return false;
  const sessionId = key.slice(prefix.length, separator);
  const keys = stableStorageKeys(storage);
  return keys !== null && readCurrentRecord(storage, workspaceId, sessionId, key, keys) === null
    && storage.getItem(key) !== null && !isReleased(storage, readMoves(storage, workspaceId, keys), key);
}

function prepareDestinationChange(storage: Storage, workspaceId: string, destination: SessionRecord): boolean {
  if (destination.revisionKey === null) return true;
  const keys = stableStorageKeys(storage);
  if (keys === null) return false;
  for (const move of readMoves(storage, workspaceId, keys)) {
    if (!move.destinations.includes(destination.revisionKey)) continue;
    const { operation } = move;
    const release = moveReleaseKey(move.source, operation);
    const permission = operation + ":permission";
    if (isAcknowledged(storage, operation)) continue;
    if (storage.getItem(release) !== operation || storage.getItem(permission) === null) {
      if (!removeVerified(storage, permission)) return false;
      continue;
    }
    if (!move.destinations.every((key) => hasUncontestedDestination(storage, workspaceId, key))) {
      if (!isAcknowledged(storage, operation)) return false;
      continue;
    }
    // Reserve before rechecking the release. Rollback cannot discard a
    // reserved decision, and a late reservation alone never commits it.
    if (!removeVerified(storage, operation + ":pending")
      || storage.getItem(release) !== operation || storage.getItem(permission) === null
      || !removeVerified(storage, operation + ":unconfirmed")) return false;
  }
  return true;
}

function removeRevision(storage: Storage, key: string): boolean {
  const copy = moveCopyKey(key);
  return (storage.getItem(copy) === null || removeVerified(storage, copy))
    && (storage.getItem(key) === null || removeVerified(storage, key));
}

// Finish an interrupted publication before deleting or replacing its successor.
// Each write settles the preceding edge first, so the chain stays bounded.
function finishPublication(storage: Storage, workspaceId: string, sessionId: string, record: SessionRecord): boolean {
  const previous = record.supersedes;
  if (previous === undefined) return true;
  return typeof previous === "string" ? removeRevision(storage, revisionStorageKey(workspaceId, sessionId, previous))
    : retireLegacyDraft(storage, workspaceId, sessionId, previous);
}

function prepareSessionChange(storage: Storage, workspaceId: string, sessionId: string, record: SessionRecord): boolean {
  return prepareDestinationChange(storage, workspaceId, record) && finishPublication(storage, workspaceId, sessionId, record);
}

function retireSessionRecord(storage: Storage, workspaceId: string, sessionId: string, record: SessionRecord): boolean {
  if (!prepareSessionChange(storage, workspaceId, sessionId, record)) return false;
  return record.revisionKey === null ? retireLegacyDraft(storage, workspaceId, sessionId, record.draft)
    : removeRevision(storage, record.revisionKey);
}

function matchesRevision(current: SessionRecord | null, expected: StoredChatDraft | null): boolean {
  return expected === null ? current === null : current !== null && sameChatDraftRevision(current.draft, expected);
}

function publishSessionDraft(
  storage: Storage, workspaceId: string, sessionId: string, content: StoredChatDraft, previous: SessionRecord | null,
): StoredChatDraft | null {
  if (previous !== null && !prepareSessionChange(storage, workspaceId, sessionId, previous)) return null;
  const revisionId = content.revisionId === undefined || content.revisionId === previous?.draft.revisionId
    || content.revisionId === previous?.supersedes ? createBrowserUuidV4() : content.revisionId;
  const draft = { ...content, revisionId };
  const key = revisionStorageKey(workspaceId, sessionId, revisionId);
  if (storage.getItem(key) !== null || storage.getItem(moveCopyKey(key)) !== null) return null;
  const supersedes = previous?.revisionKey === null ? previous.draft : previous?.draft.revisionId;
  const raw = JSON.stringify({ ...draft, supersedes });
  storage.setItem(key, raw);
  if (storage.getItem(key) !== raw) return null;
  const competing = readCurrentRecord(storage, workspaceId, sessionId, key);
  try {
    if (matchesRevision(competing, previous?.draft ?? null)
      && finishPublication(storage, workspaceId, sessionId, { draft, revisionKey: key, supersedes })) return draft;
  } catch (error) {
    if (!isQuotaExceededError(error)) throw error;
  }
  storage.removeItem(key);
  return null;
}

function confirmMoveDestinations(
  storage: Storage, workspaceId: string, published: Record<string, StoredChatDraft>, operation?: string,
): boolean {
  return Object.entries(published).every(([sessionId, draft]) => {
    if (draft.revisionId === undefined) return false;
    const key = revisionStorageKey(workspaceId, sessionId, draft.revisionId);
    const keys = stableStorageKeys(storage);
    if (keys === null || isReleased(storage, readMoves(storage, workspaceId, keys), key)
      || isMovedCheckoutSource(workspaceId, sessionId, draft, storage)) return false;
    const competing = readCurrentRecord(storage, workspaceId, sessionId, key, keys);
    const raw = storage.getItem(key);
    if (raw === null || !matchesRevision(readSessionRecord(raw, key, false), draft)) return false;
    if (competing === null || (operation !== undefined && isAcknowledged(storage, operation))) return true;
    // A concurrent first write may sort behind our copy. Leave the peer visible.
    if (competing.revisionKey !== moveCopyKey(key)) {
      storage.removeItem(key);
    }
    return false;
  });
}

function retireMovedSource(
  storage: Storage, workspaceId: string, sessionId: string, source: SessionRecord, published: Record<string, StoredChatDraft>,
): boolean {
  if (!prepareSessionChange(storage, workspaceId, sessionId, source)
    || !confirmMoveDestinations(storage, workspaceId, published)) return false;
  const key = source.revisionKey;
  if (key !== null && (source.draft.revisionId === undefined || storage.getItem(key) === null)) return false;
  const moveDestinations: string[] = [];
  for (const [id, draft] of Object.entries(published)) {
    if (draft.revisionId === undefined) return false;
    moveDestinations.push(revisionStorageKey(workspaceId, id, draft.revisionId));
  }
  const operation = MOVE_PREFIX + workspaceId + ":" + createBrowserUuidV4();
  const pending = operation + ":pending";
  const unconfirmed = operation + ":unconfirmed";
  const permission = operation + ":permission";
  const sourceKey = key === null ? retirementKey(workspaceId, sessionId, source.draft) : releaseKey(key);
  const release = moveReleaseKey(sourceKey, operation);
  const raw = JSON.stringify({
    source: sourceKey, destinations: moveDestinations,
    legacyMarker: key === null ? retirementValue(source.draft) : undefined,
  });
  let retired = false;
  try {
    // Preallocate both steps so a destination clear still works at quota.
    storage.setItem(pending, "1");
    storage.setItem(unconfirmed, "1");
    storage.setItem(permission, "1");
    if (storage.getItem(unconfirmed) !== "1" || storage.getItem(pending) !== "1" || storage.getItem(permission) !== "1") return false;
    storage.setItem(operation, raw);
    if (storage.getItem(operation) !== raw || !confirmMoveDestinations(storage, workspaceId, published)) return false;
    storage.setItem(release, operation);
    if (storage.getItem(release) !== operation) return false;
    // A publisher that began before registration could have missed the veto.
    const confirmed = confirmMoveDestinations(storage, workspaceId, published, operation);
    if ((!confirmed || storage.getItem(permission) === null) && !isAcknowledged(storage, operation)) return false;
    retired = key === null ? retireLegacyDraft(storage, workspaceId, sessionId, source.draft) : removeRevision(storage, key);
    return retired;
  } finally {
    try {
      storage.removeItem(release);
    } finally {
      storage.removeItem(permission);
      const reserved = !retired && storage.getItem(pending) === null && storage.getItem(operation) !== null;
      if (!reserved && removeVerified(storage, operation)) {
        storage.removeItem(pending);
        storage.removeItem(unconfirmed);
      }
    }
  }
}

// Publish the destination first. A failed source retirement leaves the verified copy available for retry.
export function storeChatDraftWorkspaceState(
  workspaceId: string | null,
  changes: Readonly<Record<string, StoredChatDraft | undefined>>,
  expected?: Readonly<Record<string, StoredChatDraft | null>>,
): boolean {
  const id = normalizeWorkspaceId(workspaceId);
  if (id === null || id.startsWith(CHECKOUT_SCOPE_PREFIX)) return false;
  const storage = getBrowserStorage();
  if (storage === null) return false;
  const published: Record<string, StoredChatDraft> = {};
  const removals: string[] = [];
  try {
    for (const [session, draft] of Object.entries(changes)) {
      const sessionId = buildChatDraftSessionKey(session);
      const content = persistableDraft(draft);
      if (content === null) {
        removals.push(sessionId);
        continue;
      }
      const before = expected?.[sessionId];
      const previous = readCurrentRecord(storage, id, sessionId);
      if (before !== undefined && !matchesRevision(previous, before)) return false;
      const saved = before != null && sameChatDraftRevision(before, content) ? before
        : publishSessionDraft(storage, id, sessionId, content, previous);
      if (saved === null) return false;
      published[sessionId] = saved;
    }
    const moving = Object.keys(published).length > 0;
    for (const sessionId of removals) {
      const before = expected?.[sessionId];
      const current = readExpectedSource(storage, id, sessionId, moving ? undefined : before);
      if (before !== undefined && !matchesRevision(current, before)) return false;
      if (current === null) {
        if (moving && !confirmMoveDestinations(storage, id, published)) return false;
        continue;
      }
      if (moving) {
        if (!retireMovedSource(storage, id, sessionId, current, published)) return false;
      } else if (!retireSessionRecord(storage, id, sessionId, current)) return false;
    }
    return removals.length > 0 || arePersistableChatDraftsSaved(id, published);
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
  const storage = window.localStorage;
  const legacy = readWorkspaceDrafts(storage, workspaceId);
  const current = readSessionRecords(storage, workspaceId, legacy, true).get(sessionId);
  if (current === undefined || !matchesStoredDraft(current.draft, draft)) return;
  const key = checkoutSourceKey(workspaceId, draftId);
  const revision = movedSourceRevision(workspaceId, sessionId, draft);
  if (!prepareSessionChange(storage, workspaceId, sessionId, current)) {
    throw new Error("Could not retire the copied chat draft in this browser.");
  }
  storage.setItem(key, revision);
  if (storage.getItem(key) !== revision
    || (current.revisionKey !== null && !removeRevision(storage, current.revisionKey))) {
    throw new Error("Could not retire the copied chat draft in this browser.");
  }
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
    const expected = expectedUpdatedAt === null ? null : persistableDraft({ ...expectedDraft, updatedAt: expectedUpdatedAt });
    const id = normalizeWorkspaceId(workspaceId);
    if (id === null) return { status: "ok", remaining: null };
    const storage = getBrowserStorage();
    if (storage === null) return { status: "ok", remaining: null };
    const sessionKey = buildChatDraftSessionKey(sessionId);
    if (id.startsWith(CHECKOUT_SCOPE_PREFIX)) {
      const remaining = readWorkspaceDrafts(storage, id)[sessionKey] ?? null;
      return expected !== null && remaining !== null && sameChatDraftRevision(remaining, expected)
        ? { status: "failed" } : { status: "ok", remaining };
    }
    const current = readExpectedSource(storage, id, sessionKey, expected);
    if (current === null || expected === null || !sameChatDraftRevision(current.draft, expected)) {
      return { status: "ok", remaining: current?.draft ?? null };
    }
    if (!retireSessionRecord(storage, id, sessionKey, current)) return { status: "failed" };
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

  const previous = draftsBySessionId[sessionKey];
  // A file-only edit keeps the identity of the persisted text and cards.
  const fileOnly = previous !== undefined && previous.catalogHandoffId === draft.catalogHandoffId
    && areChatDraftContentsEqual(toPersistableChatDraftContent(previous), toPersistableChatDraftContent(draft));
  nextDraftsBySessionId[sessionKey] = fileOnly
    ? { ...previous, pendingAttachments: draft.pendingAttachments }
    : createUpdatedChatDraft(draft, previous?.updatedAt);
  return nextDraftsBySessionId;
}

export function createUpdatedChatDraft(draft: ChatDraftContent, previous?: number): StoredChatDraft {
  return {
    inputText: draft.inputText,
    pendingAttachments: draft.pendingAttachments,
    ...readCatalogHandoffId(draft.catalogHandoffId),
    updatedAt: createNextDraftUpdatedAt(previous),
    revisionId: createBrowserUuidV4(),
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

  return draftsBySessionId[buildChatDraftSessionKey(sessionId)] ?? null;
}
