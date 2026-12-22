import { useEffect, useSyncExternalStore } from "react";
import { track } from "../analytics";
import { withStylePreferenceWrite, type StylePreferenceField } from "../api/endpoints/account";
import { readAccountSession } from "../api/transport/transport";
import { useAppData } from "../appData";
import type { AppDataContextValue } from "../appData/context/types";
import {
  beginAccountPreferenceRead, beginAccountPreferenceWrite, finishAccountPreferenceWrite,
  isCurrentAccountPreferenceWrite, subscribeToAccountPreferenceWrites,
} from "../appData/session/accentColorWrite";
import { isDeviceChatSuggestionsOff } from "../chat/preferences/deviceChatSuggestions";
import type { SessionInfo } from "../types";
import type { AccountPreferences, AccountPreferencesUpdate } from "../types/account";
import type { EntitlementSnapshot } from "../types/entitlement";
import { hasPremiumAccess } from "./PremiumProvider";
import { readConfirmedEntitlementSnapshot, readEntitlementIdentityGeneration, readEntitlementSnapshot, useEntitlementSnapshot } from "./entitlementStore";
import { isKnownFreeEntitlement } from "./reviewPaywall/schedule";
import { canCollectPaywallAnalytics, isStripeBillingInvalidated, readStripeBillingGeneration } from "./stripeIntent";
import {
  consumeStylePreviewPurchase, subscribeToStylePurchaseEnd, updateStylePreview, useStoredStylePreview,
  type StylePreview, type StylePreviewChange,
} from "./stylePreview";
import { readThemePreferences, readThemeSelection, themeSelectionUpdate } from "./themeSelection";

export function canOfferPremium(entitlement: EntitlementSnapshot | null): boolean {
  return isKnownFreeEntitlement(entitlement)
    || (entitlement?.hasPremiumAi === false && (entitlement.ownsStyles === true || entitlement.tier === "styles")
      && hasPremiumAccess(entitlement, 20));
}

export function useCanCustomizeStyle(): boolean {
  const entitlement = useEntitlementSnapshot(useAppData().session?.userId ?? null);
  // Unknown access follows the cosmetic fail-open policy; a known free snapshot always gates it.
  return entitlement === null || hasPremiumAccess(entitlement, 20);
}

function changePreview(userId: string, action: StylePreviewChange | "expire" | "reset"): Promise<void> {
  const generation = readEntitlementIdentityGeneration();
  const isCurrent = (): boolean => !isStripeBillingInvalidated()
    && generation === readEntitlementIdentityGeneration() && isKnownFreeEntitlement(readEntitlementSnapshot(userId));
  return updateStylePreview(userId, isCurrent, action, (event) => {
    if (canCollectPaywallAnalytics()) track(event);
  });
}

export function useStylePreview(): Readonly<{
  isKnownFree: boolean;
  active: StylePreview | null;
  expired: StylePreview | null;
  change: (...change: StylePreviewChange) => Promise<void>;
  reset: () => Promise<void>;
}> {
  const { session, isSessionVerified } = useAppData();
  const userId = session?.userId ?? null;
  const isKnownFree = isKnownFreeEntitlement(useEntitlementSnapshot(userId));
  const preview = useStoredStylePreview(isKnownFree ? userId : null);
  const isActive = useSyncExternalStore(subscribeToPreviewDeadline, () => preview?.expiresAt != null && preview.expiresAt > Date.now());
  const active = isActive ? preview : null;
  const edit = async (action: StylePreviewChange | "reset"): Promise<void> => {
    if (userId === null || !isKnownFree || !isSessionVerified) {
      throw new Error("Style previews require a verified free account.");
    }
    await changePreview(userId, action);
  };
  return {
    isKnownFree, active, expired: active === null ? preview : null,
    change: (...change) => edit(change), reset: () => edit("reset"),
  };
}

const previewTick = "flashcards-style-preview-tick";
const previewDeadline = "flashcards-style-preview-deadline";

function subscribeToPreviewDeadline(listener: () => void): () => void {
  window.addEventListener(previewDeadline, listener);
  return () => window.removeEventListener(previewDeadline, listener);
}

function subscribeToPreviewTicks(listener: () => void): () => void {
  window.addEventListener(previewTick, listener);
  return () => window.removeEventListener(previewTick, listener);
}

export function useStylePreviewSecondsRemaining(): number {
  const expiresAt = useStylePreview().active?.expiresAt ?? 0;
  return useSyncExternalStore(subscribeToPreviewTicks, () => Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)));
}

/** Mount once above navigation. Only countdown labels subscribe to the per-second tick. */
export function useStylePreviewLifecycle(): void {
  const { session, isSessionVerified, setAccountPreferences } = useAppData();
  const userId = session?.userId ?? null;
  const free = isKnownFreeEntitlement(useEntitlementSnapshot(userId));
  const expiresAt = useStoredStylePreview(free ? userId : null)?.expiresAt;
  useEffect(() => {
    if (userId === null || !isSessionVerified) return;
    const controller = new AbortController();
    const identity = { userId, signal: controller.signal };
    const unsubscribe = subscribeToStylePurchaseEnd(userId, (fields) => {
      void refreshSavedStyles(identity, fields, setAccountPreferences).catch((error) => {
        if (!controller.signal.aborted) console.error("Could not load styles saved in another tab", { userId, error });
      });
    });
    return () => { controller.abort(); unsubscribe(); };
  }, [userId, isSessionVerified, setAccountPreferences]);
  useEffect(() => {
    if (userId === null || expiresAt == null) return;
    let timer: number;
    const wake = (): void => {
      window.clearTimeout(timer);
      const remaining = expiresAt - Date.now();
      window.dispatchEvent(new Event(previewTick));
      if (remaining > 0) timer = window.setTimeout(wake, remaining % 1000 || 1000);
      else {
        window.dispatchEvent(new Event(previewDeadline));
        void changePreview(userId, "expire").catch((error) => console.error("Could not expire style preview", { userId, error }));
      }
    };
    wake();
    window.addEventListener("pageshow", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [expiresAt, userId]);
}

export function useEffectiveReviewReactionAnimationsEnabled(): boolean {
  const session = useAppData().session;
  const canCustomize = useCanCustomizeStyle();
  const { active } = useStylePreview();
  return canCustomize ? session?.preferences.reviewReactionAnimationsEnabled !== false : active?.changes.review_animations ?? true;
}

/** An Off this browser still holds counts until the account has answered its upload. */
export function useEffectiveAIChatSuggestionsEnabled(): boolean {
  const session = useAppData().session;
  const canCustomize = useCanCustomizeStyle();
  const { active } = useStylePreview();
  const isDeviceOff = useSyncExternalStore(subscribeToAccountPreferenceWrites, isDeviceChatSuggestionsOff);
  return canCustomize
    ? session?.preferences.aiChatSuggestionsEnabled !== false && !isDeviceOff
    : active?.changes.ai_chat_suggestions ?? true;
}

function hasPendingStyleEdit(userId: string, fields: ReadonlyArray<StylePreferenceField>): boolean {
  const { pending, generation } = beginAccountPreferenceRead();
  return pending.some((write) => write.userId === userId && write.generation === generation
    && fields.some((field) => field === write.field));
}

function waitForStyleEdits(userId: string, fields: ReadonlyArray<StylePreferenceField>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const check = (): void => {
      if (!signal.aborted && hasPendingStyleEdit(userId, fields)) return;
      unsubscribe();
      signal.removeEventListener("abort", check);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    const unsubscribe = subscribeToAccountPreferenceWrites(check);
    signal.addEventListener("abort", check);
    check();
  });
}

type StyleIdentity = Readonly<{ userId: string; signal: AbortSignal }>;

function applyStyleFields(
  userId: string,
  fields: ReadonlyArray<StylePreferenceField>,
  preferences: AccountPreferences,
  setAccountPreferences: AppDataContextValue["setAccountPreferences"],
): void {
  for (const field of fields) {
    setAccountPreferences(userId, field === "theme" ? readThemePreferences(preferences) : { [field]: preferences[field] });
  }
}

async function refreshSavedStyles(
  identity: StyleIdentity,
  fields: ReadonlyArray<StylePreferenceField>,
  setAccountPreferences: AppDataContextValue["setAccountPreferences"],
): Promise<void> {
  const { userId } = identity;
  const generation = readEntitlementIdentityGeneration();
  const billing = readStripeBillingGeneration();
  const isCurrent = (): boolean => generation === readEntitlementIdentityGeneration() && billing === readStripeBillingGeneration()
    && !isStripeBillingInvalidated() && hasPremiumAccess(readEntitlementSnapshot(userId), 20);
  while (isCurrent()) {
    await waitForStyleEdits(userId, fields, identity.signal);
    const refreshed = await withStylePreferenceWrite(identity, async (_, signal) => {
      if (!isCurrent() || hasPendingStyleEdit(userId, fields)) return false;
      const { latest } = beginAccountPreferenceRead();
      const { preferences } = await readAccountSession(userId, signal);
      signal.throwIfAborted();
      const current = beginAccountPreferenceRead();
      if (!isCurrent() || fields.some((field) => latest[field] !== current.latest[field])) return false;
      const writes = fields.map((field) => beginAccountPreferenceWrite(userId, field));
      try {
        applyStyleFields(userId, fields, preferences, setAccountPreferences);
        return true;
      } finally {
        writes.forEach(finishAccountPreferenceWrite);
      }
    });
    if (refreshed) return;
  }
}

export async function applyConfirmedStylePreview(
  identity: StyleIdentity,
  captureId: string,
  setAccountPreferences: AppDataContextValue["setAccountPreferences"],
): Promise<boolean> {
  const { userId } = identity;
  const generation = readEntitlementIdentityGeneration();
  const billing = readStripeBillingGeneration();
  const requireCurrent = (): void => {
    identity.signal.throwIfAborted();
    if (generation !== readEntitlementIdentityGeneration() || billing !== readStripeBillingGeneration()
      || isStripeBillingInvalidated() || !hasPremiumAccess(readConfirmedEntitlementSnapshot(userId), 20)) {
      throw new Error("Refresh this account's style access before saving the preview.");
    }
  };
  let acknowledged: ReadonlyArray<StylePreferenceField> = [];
  const apply = () => withStylePreferenceWrite({ ...identity, beforeSend: async () => requireCurrent() }, (send, signal) => {
    requireCurrent();
    return consumeStylePreviewPurchase(userId, captureId, signal, async ({ changes }, fields, pending, acknowledge) => {
      requireCurrent();
      if (hasPendingStyleEdit(userId, fields)) return "pending";
      const theme = pending.includes("theme") ? changes.theme : undefined;
      const accentColor = pending.includes("accentColor") ? changes.accent_color : undefined;
      const reviewReactionAnimationsEnabled = pending.includes("reviewReactionAnimationsEnabled") ? changes.review_animations : undefined;
      const aiChatSuggestionsEnabled = pending.includes("aiChatSuggestionsEnabled") ? changes.ai_chat_suggestions : undefined;
      const update: AccountPreferencesUpdate = {
        ...(theme === undefined ? {} : themeSelectionUpdate(theme)),
        ...(accentColor === undefined ? {} : { accentColor }),
        ...(reviewReactionAnimationsEnabled === undefined ? {} : { reviewReactionAnimationsEnabled }),
        ...(aiChatSuggestionsEnabled === undefined ? {} : { aiChatSuggestionsEnabled }),
      };
      const writes = fields.map((field) => beginAccountPreferenceWrite(userId, field));
      try {
        const { preferences } = pending.length === 0 ? await readAccountSession(userId, signal) : await send(update);
        if ((theme !== undefined && readThemeSelection(preferences) !== theme)
          || (accentColor !== undefined && preferences.accentColor !== accentColor)
          || (reviewReactionAnimationsEnabled !== undefined && preferences.reviewReactionAnimationsEnabled !== reviewReactionAnimationsEnabled)
          || (aiChatSuggestionsEnabled !== undefined && preferences.aiChatSuggestionsEnabled !== aiChatSuggestionsEnabled)) {
          throw new Error("The server did not confirm the requested style preferences.");
        }
        acknowledge();
        signal.throwIfAborted();
        requireCurrent();
        if (!writes.every(isCurrentAccountPreferenceWrite)) {
          acknowledged = fields;
          return "pending";
        }
        applyStyleFields(userId, fields, preferences, setAccountPreferences);
        return "saved";
      } finally {
        writes.forEach(finishAccountPreferenceWrite);
      }
    });
  });
  let result = await apply();
  while (typeof result !== "boolean") {
    // A debounced edit needs the same preference lock to reach the server.
    await waitForStyleEdits(userId, result.pending, identity.signal);
    result = await apply();
  }
  if (!result && acknowledged.length > 0) {
    // Another tab consumed the capture while this tab was waiting for a manual edit.
    requireCurrent();
    await refreshSavedStyles(identity, acknowledged, setAccountPreferences);
  }
  return result;
}

/** Binds a paywall result to the account and billing state that opened the paywall. */
export function createPremiumContinuationGuard(
  initiatingSession: SessionInfo,
  readCurrentSession: () => SessionInfo | null,
): () => boolean {
  const { userId, csrfToken } = initiatingSession;
  const generation = readEntitlementIdentityGeneration();
  const billingGeneration = readStripeBillingGeneration();
  return (): boolean => {
    const currentSession = readCurrentSession();
    return !isStripeBillingInvalidated()
      && generation === readEntitlementIdentityGeneration()
      && billingGeneration === readStripeBillingGeneration()
      && currentSession?.userId === userId && currentSession.csrfToken === csrfToken;
  };
}
