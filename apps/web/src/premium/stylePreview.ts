import { useMemo, useSyncExternalStore } from "react";
import type { AnalyticsEvent } from "../analytics/events";
import { readAccountSession } from "../api/transport/transport";
import { stylePreferenceRevisionKey, stylePreferenceScope, type StylePreferenceField } from "../api/endpoints/account";
import { ApiContractError, parseBoolean, parseEnum, parseNonNegativeInteger, parseNullableString, parseObject, parseString } from "../apiContracts/core";
import { parseStripeUuid } from "../apiContracts/stripeBilling";
import { readBrowserGuestState } from "../appData/session/guest/browserGuestStorage";
import { createBrowserUuidV4 } from "../browserUuid";
import { getAppConfig } from "../config";
import {
  accentTextColors, defaultAccentColor, defaultAccentTextColor, defaultAppTheme, type AccentTextColor, type AppThemeSelection,
} from "../types/account";
import { legacySuggestionsUnchanged } from "./legacyChatSuggestions";
import { appThemeSelections } from "./themeSelection";

const previewEvent = "flashcards-style-preview";
export const previewDurationMs = 300_000;

function ownerKey(userId: string): string {
  return JSON.stringify([getAppConfig().apiBaseUrl, userId]);
}

function previewKey(userId: string): string {
  return `${previewEvent}:${ownerKey(userId)}`;
}

function purchasePrefix(userId: string): string {
  return `flashcards-style-purchase:${ownerKey(userId)}:`;
}

function purchaseKey(userId: string, captureId: string): string {
  return purchasePrefix(userId) + parseStripeUuid(captureId, "stylePurchase", "captureId");
}

type StyleValues = {
  theme: AppThemeSelection;
  accent_color: string;
  accent_text_color: AccentTextColor;
  review_animations: boolean;
  ai_chat_suggestions: boolean;
};

export type StyleSetting = keyof StyleValues;
const defaults: StyleValues = {
  theme: defaultAppTheme,
  accent_color: defaultAccentColor,
  accent_text_color: defaultAccentTextColor,
  review_animations: true,
  ai_chat_suggestions: true,
};

export type StylePreview = Readonly<{
  previewId: string;
  /** Null retains the expired selection for a voluntary purchase. */
  expiresAt: number | null;
  changes: Readonly<Partial<StyleValues>>;
}>;

export function changedStyleSettings(preview: StylePreview): ReadonlyArray<StyleSetting> {
  return Object.keys(preview.changes) as Array<StyleSetting>;
}

function decodePreview(input: unknown): StylePreview {
  const endpoint = "localStorage";
  const value = parseObject(input, endpoint, "stylePreview");
  const changes = parseObject(value.changes, endpoint, "stylePreview.changes");
  const parsed: Partial<StyleValues> = {};
  if (changes.theme !== undefined) parsed.theme = parseEnum(changes.theme, endpoint, "theme", appThemeSelections);
  if (changes.accent_color !== undefined) {
    const color = parseString(changes.accent_color, endpoint, "accent_color");
    if (!/^#[0-9A-F]{6}$/.test(color)) throw new ApiContractError(endpoint, "accent_color", "uppercase #RRGGBB");
    parsed.accent_color = color;
  }
  if (changes.accent_text_color !== undefined) {
    parsed.accent_text_color = parseEnum(changes.accent_text_color, endpoint, "accent_text_color", accentTextColors);
  }
  for (const key of ["review_animations", "ai_chat_suggestions"] as const) {
    if (changes[key] !== undefined) parsed[key] = parseBoolean(changes[key], endpoint, key);
  }
  const keys = Object.keys(parsed) as Array<StyleSetting>;
  if (keys.length === 0 || keys.some((key) => parsed[key] === defaults[key])) {
    throw new ApiContractError(endpoint, "stylePreview.changes", "non-default style choices");
  }
  return {
    previewId: parseStripeUuid(value.previewId, endpoint, "previewId"),
    expiresAt: value.expiresAt === null ? null : parseNonNegativeInteger(value.expiresAt, endpoint, "expiresAt"),
    changes: parsed,
  };
}

function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key.startsWith(previewEvent + ":")) listener();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener("pageshow", listener);
  document.addEventListener("visibilitychange", listener);
  window.addEventListener(previewEvent, listener);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("pageshow", listener);
    document.removeEventListener("visibilitychange", listener);
    window.removeEventListener(previewEvent, listener);
  };
}

export function useStoredStylePreview(userId: string | null): StylePreview | null {
  const raw = useSyncExternalStore(subscribe, () => {
    if (userId === null) return null;
    try {
      return window.localStorage.getItem(previewKey(userId));
    } catch (error) {
      console.error("Could not read the local style preview", { userId, error });
      return null;
    }
  });
  return useMemo(() => {
    if (raw === null) return null;
    try {
      return decodePreview(JSON.parse(raw));
    } catch (error) {
      console.error("Invalid local style preview", { userId, error });
      return null;
    }
  }, [raw, userId]);
}

function persistSelection(key: string, value: string): void {
  window.localStorage.setItem(key, value);
  if (window.localStorage.getItem(key) !== value) throw new Error("The browser did not retain the selected styles.");
}

function storePreview(userId: string, preview: StylePreview | null): void {
  if (preview === null) window.localStorage.removeItem(previewKey(userId));
  else persistSelection(previewKey(userId), JSON.stringify(preview));
  window.dispatchEvent(new Event(previewEvent));
}

function transferKey(userId: string): string {
  return `flashcards-style-transfer:${ownerKey(userId)}`;
}

function frozenKeys(userId: string): ReadonlyArray<string> {
  const prefix = purchasePrefix(userId);
  const keys: Array<string> = [];
  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index);
    if (key?.startsWith(prefix) && !key.endsWith(":cloud")) keys.push(key);
  }
  return keys;
}

export function completedGuestStyleSource(userId: string): string | null {
  const state = readBrowserGuestState();
  if (state?.status !== "owned") return null;
  const { pending } = state.owner;
  if (pending?.phase !== "completed" || pending.result === null || !pending.guestWorkspaceSyncedAndOutboxDrained
    || pending.sourceUserId !== state.owner.userId || pending.sourceWorkspaceId !== state.owner.workspaceId
    || pending.destinationUserId !== userId) return null;
  return pending.sourceUserId;
}

export function finishGuestStyleTransfer(userId: string, checkoutSource: string | null): void {
  const storage = window.localStorage;
  const saved = storage.getItem(transferKey(userId));
  if (saved !== null && checkoutSource !== null && saved !== checkoutSource) {
    throw new Error("The checkout and the saved style transfer belong to different guests.");
  }
  const source = saved ?? checkoutSource;
  if (source === null) return;
  if (source === userId || source === "") throw new Error("The saved style transfer has an invalid guest owner.");
  for (const key of frozenKeys(source)) {
    const target = purchaseKey(userId, key.slice(purchasePrefix(source).length));
    const raw = storage.getItem(key);
    if (raw === null) continue;
    const existing = storage.getItem(target);
    if (existing === null) {
      if (storage.getItem(key + ":cloud") !== null && storage.getItem(target + ":cloud") === null) {
        captureCloudRevisions(userId, target, decodePurchase(raw).preview);
      }
      persistSelection(target, raw);
    } else if (existing !== raw) {
      throw new Error("The destination already has another selection for this checkout.");
    }
    storage.removeItem(key);
    storage.removeItem(key + ":cloud");
  }
  const draft = storage.getItem(previewKey(source));
  if (draft !== null) {
    persistSelection(previewKey(userId), draft);
    storage.removeItem(previewKey(source));
    window.dispatchEvent(new Event(previewEvent));
  }
  storage.removeItem(transferKey(userId));
}

export function carryCompletedGuestStylePreview(userId: string): void {
  const source = completedGuestStyleSource(userId);
  const previous = window.localStorage.getItem(transferKey(userId));
  if (previous !== null) finishGuestStyleTransfer(userId, null);
  if (source !== null && source !== userId && source !== previous
    && (window.localStorage.getItem(previewKey(source)) !== null || frozenKeys(source).length > 0)) {
    persistSelection(transferKey(userId), source);
    finishGuestStyleTransfer(userId, source);
  }
}

export type StylePreviewChange = {
  [K in StyleSetting]: readonly [K, StyleValues[K]];
}[StyleSetting];

function editStylePreview(current: StylePreview | null, change: StylePreviewChange, now: number): StylePreview | null {
  const [key, value] = change;
  if (key === "accent_color" && !/^#[0-9a-fA-F]{6}$/.test(value)) {
    throw new Error("Style preview requires an opaque #RRGGBB accent color.");
  }
  const selection = key === "accent_color" ? value.toUpperCase() : value;
  if ((current?.changes[key] ?? defaults[key]) === selection) return current;
  const changes = { ...current?.changes, [key]: selection };
  if (selection === defaults[key]) delete changes[key];
  if (Object.keys(changes).length === 0) return null;
  return { previewId: current?.previewId ?? createBrowserUuidV4(), expiresAt: current?.expiresAt ?? now + previewDurationMs, changes };
}

// Read inside the lock. A tab can be behind a storage notification or have slept past the deadline.
export async function updateStylePreview(
  userId: string,
  isCurrent: () => boolean,
  action: StylePreviewChange | "reset" | "expire",
  report: (event: Extract<AnalyticsEvent, { name: "style_preview_started" | "style_preview_expired" }>) => void,
): Promise<void> {
  await navigator.locks.request(previewKey(userId), async () => {
    if (!isCurrent()) return;
    const raw = window.localStorage.getItem(previewKey(userId));
    const stored = raw === null ? null : decodePreview(JSON.parse(raw));
    const now = Date.now();
    const active = stored?.expiresAt != null && stored.expiresAt > now ? stored : null;
    if (stored?.expiresAt != null && active === null) {
      storePreview(userId, { ...stored, expiresAt: null });
      report({ name: "style_preview_expired", previewId: stored.previewId });
    }
    if (action === "expire") return;
    if (action === "reset") {
      storePreview(userId, null);
      return;
    }
    const next = editStylePreview(active, action, now);
    if (next !== active) storePreview(userId, next);
    if (active === null && next !== null) {
      report({ name: "style_preview_started", previewId: next.previewId, entryPoint: action[0] });
    }
  });
}

type FrozenPurchase = Readonly<{
  preview: StylePreview;
  suggestionsRevision?: string | null;
  expectedSuggestionsRevision?: string;
}>;

function decodePurchase(raw: string): FrozenPurchase {
  const value = parseObject(JSON.parse(raw), "localStorage", "stylePurchase");
  const preview = decodePreview(value.preview);
  if ("expectedSuggestionsRevision" in value) {
    return { preview, expectedSuggestionsRevision: parseStripeUuid(value.expectedSuggestionsRevision, "localStorage", "expectedSuggestionsRevision") };
  }
  if (!("suggestionsRevision" in value)) return { preview };
  return { preview, suggestionsRevision: parseNullableString(value.suggestionsRevision, "localStorage", "suggestionsRevision") };
}

function readPurchase(key: string): FrozenPurchase | null {
  const raw = window.localStorage.getItem(key);
  return raw === null ? null : decodePurchase(raw);
}

export function sameSelection(a: StylePreview, b: StylePreview): boolean {
  return a.previewId === b.previewId
    && (Object.keys(defaults) as Array<StyleSetting>).every((key) => a.changes[key] === b.changes[key]);
}

export function readFrozenStylePreview(userId: string, captureId: string): StylePreview | null {
  return readPurchase(purchaseKey(userId, captureId))?.preview ?? null;
}

function cloudFields({ changes }: StylePreview): ReadonlyArray<StylePreferenceField> {
  const fields: Array<StylePreferenceField> = [];
  if (changes.theme !== undefined) fields.push("theme");
  if (changes.accent_color !== undefined) fields.push("accentColor");
  if (changes.accent_text_color !== undefined) fields.push("accentTextColor");
  if (changes.review_animations !== undefined) fields.push("reviewReactionAnimationsEnabled");
  if (changes.ai_chat_suggestions !== undefined) fields.push("aiChatSuggestionsEnabled");
  return fields;
}

// Reserve revisions before purchase. Confirmation only removes keys, even when storage is full.
function captureCloudRevisions(userId: string, key: string, preview: StylePreview): void {
  const fields = cloudFields(preview);
  if (fields.length === 0) return;
  const scope = stylePreferenceScope(userId);
  const revisions: Partial<Record<StylePreferenceField, string>> = {};
  for (const field of fields) {
    const revisionKey = stylePreferenceRevisionKey(scope, field);
    const current = window.localStorage.getItem(revisionKey);
    const revision = current === null ? createBrowserUuidV4() : parseStripeUuid(current, "localStorage", field);
    if (current === null) persistSelection(revisionKey, revision);
    revisions[field] = revision;
  }
  persistSelection(key + ":cloud", JSON.stringify({ scope, ...revisions }));
}

function pendingCloudFields(
  userId: string, key: string, fields: ReadonlyArray<StylePreferenceField>, suggestionsRevision: string | null | undefined,
): ReadonlyArray<StylePreferenceField> {
  const raw = window.localStorage.getItem(key + ":cloud");
  const revisions = raw === null ? null : parseObject(JSON.parse(raw), "localStorage", "stylePurchase.cloud");
  const scope = stylePreferenceScope(userId);
  if (revisions !== null && revisions.scope !== scope) throw new Error("The account changed before saving the selected styles.");
  return fields.filter((field) => {
    // Device-only captures have no cloud entry, even for an Off that is still owed.
    if (field === "aiChatSuggestionsEnabled" && suggestionsRevision !== undefined) {
      return legacySuggestionsUnchanged(suggestionsRevision);
    }
    return revisions !== null && parseStripeUuid(revisions[field], "localStorage", field)
      === window.localStorage.getItem(stylePreferenceRevisionKey(scope, field));
  });
}

export async function freezeStylePreview(userId: string, preview: StylePreview, signal: AbortSignal): Promise<string> {
  const expectedSuggestionsRevision = preview.changes.ai_chat_suggestions === false
    ? (await readAccountSession(userId, signal)).preferences.aiChatSuggestionsRevision ?? undefined
    : undefined;
  return navigator.locks.request(previewKey(userId), { signal }, async () => {
    const raw = window.localStorage.getItem(previewKey(userId));
    const stored = raw === null ? null : decodePreview(JSON.parse(raw));
    if (stored === null || !sameSelection(stored, preview)) {
      throw new Error("The style preview changed. Reopen the current selection before purchasing.");
    }
    const captureId = createBrowserUuidV4();
    const key = purchaseKey(userId, captureId);
    try {
      captureCloudRevisions(userId, key, stored);
      persistSelection(key, JSON.stringify({ preview: stored, expectedSuggestionsRevision }));
    } catch (error) {
      window.localStorage.removeItem(key + ":cloud");
      throw error;
    }
    return captureId;
  });
}

export async function cloneStylePreviewPurchase(userId: string, captureId: string, signal: AbortSignal): Promise<string> {
  const source = purchaseKey(userId, captureId);
  return navigator.locks.request(source, { signal }, async () => {
    const purchase = readPurchase(source);
    if (purchase === null) throw new Error("The original style selection is unavailable. Reopen the current preview.");
    // Keep the original revisions. A later manual preference write still supersedes this purchase.
    const revisions = window.localStorage.getItem(source + ":cloud");
    if (revisions !== null) pendingCloudFields(userId, source, cloudFields(purchase.preview), purchase.suggestionsRevision);
    const id = createBrowserUuidV4();
    const target = purchaseKey(userId, id);
    try {
      if (revisions !== null) persistSelection(target + ":cloud", revisions);
      persistSelection(target, JSON.stringify(purchase));
    } catch (error) {
      window.localStorage.removeItem(target + ":cloud");
      throw error;
    }
    return id;
  });
}

export async function discardStylePreviewPurchase(userId: string, captureId: string): Promise<void> {
  const key = purchaseKey(userId, captureId);
  await navigator.locks.request(key, async () => {
    window.localStorage.removeItem(key);
    window.localStorage.removeItem(key + ":cloud");
  });
}

export function subscribeToStylePurchaseEnd(
  userId: string, listener: (fields: ReadonlyArray<StylePreferenceField>) => void,
): () => void {
  const prefix = purchasePrefix(userId);
  const onStorage = (event: StorageEvent): void => {
    if (!event.key?.startsWith(prefix) || !event.key.endsWith(":cloud") || event.newValue !== null || event.oldValue === null) return;
    try {
      const revisions = parseObject(JSON.parse(event.oldValue), "localStorage", "stylePurchase.cloud");
      const fields = (["theme", "accentColor", "accentTextColor", "reviewReactionAnimationsEnabled", "aiChatSuggestionsEnabled"] as const)
        .filter((field) => revisions[field] !== undefined);
      if (fields.length > 0) listener(fields);
    } catch (error) {
      console.error("Could not read the fields saved in another tab", { userId, error });
    }
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

export async function consumeStylePreviewPurchase(
  userId: string,
  captureId: string,
  signal: AbortSignal,
  saveCloud: (
    purchase: FrozenPurchase, fields: ReadonlyArray<StylePreferenceField>, pending: ReadonlyArray<StylePreferenceField>,
    acknowledge: () => void,
  ) => Promise<"pending" | "saved">,
): Promise<boolean | Readonly<{ pending: ReadonlyArray<StylePreferenceField> }>> {
  const key = purchaseKey(userId, captureId);
  return navigator.locks.request(key, { signal }, async () => {
    const purchase = readPurchase(key);
    if (purchase === null) return false;
    const { preview } = purchase;
    const fields = cloudFields(preview);
    if (fields.length > 0) {
      const pending = pendingCloudFields(userId, key, fields, purchase.suggestionsRevision);
      const result = await saveCloud(purchase, fields, pending, () => window.localStorage.removeItem(key + ":cloud"));
      if (result === "pending") return { pending: fields };
    }
    signal.throwIfAborted();
    await navigator.locks.request(previewKey(userId), { signal }, async () => {
      const current = window.localStorage.getItem(previewKey(userId));
      if (current !== null && sameSelection(decodePreview(JSON.parse(current)), preview)) storePreview(userId, null);
      window.localStorage.removeItem(key);
    });
    return true;
  });
}
