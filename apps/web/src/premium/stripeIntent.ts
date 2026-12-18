import { createBrowserUuidV4 } from "../browserUuid";
import { isAnalyticsEnabledForCurrentRuntime, isAwaitingAnalyticsConsentDecision, isProductAnalyticsCollectionEnabled, type AnalyticsPaywallEntryPoint } from "../analytics";
import { ApiContractError, parseEnum, parseObject, parseString, type JsonObject } from "../apiContracts/core";
import { parseStripeSessionId, parseStripeUuid } from "../apiContracts/stripeBilling";
import { getAppConfig } from "../config";
import { validatedPricingCountry } from "./regionalCountry";
import { completedGuestStyleSource, finishGuestStyleTransfer } from "./stylePreview";
import type { SessionInfo } from "../types";
import type { AppThemeSelection } from "../types/account";

const intentKey = "flashcards-stripe-intent";
const invalidationKey = "flashcards-stripe-invalidation";
const invalidationEvent = "flashcards-stripe-invalidated";
let billingInvalidated = false;
let billingGeneration = 0;
let billingSession: Pick<SessionInfo, "userId" | "csrfToken"> | null = null;

export function readStripeBillingGeneration(): number {
  return billingGeneration;
}

export function activateVerifiedStripeBillingSession(session: Pick<SessionInfo, "userId" | "csrfToken">): void {
  // A rerender, preference update, or entitlement reset cannot re-arm the departing credential.
  if (billingSession?.userId === session.userId && billingSession.csrfToken === session.csrfToken) return;
  billingSession = { userId: session.userId, csrfToken: session.csrfToken };
  billingInvalidated = false;
}

export function isStripeBillingInvalidated(): boolean {
  return billingInvalidated;
}

export function invalidateStripeBilling(): void {
  billingInvalidated = true;
  billingGeneration += 1;
  window.dispatchEvent(new Event(invalidationEvent));
  try {
    clearStripeIntent();
    window.localStorage.setItem(invalidationKey, createBrowserUuidV4());
  } catch {
    // A blocked storage write must not prevent the already-requested sign-out.
    console.error("Stripe intent cleanup failed", { code: "STRIPE_INTENT_CLEANUP_FAILED" });
  }
}

export function subscribeToStripeBillingInvalidation(listener: () => void): () => void {
  window.addEventListener(invalidationEvent, listener);
  return (): void => window.removeEventListener(invalidationEvent, listener);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event: StorageEvent): void => {
    if (event.key !== invalidationKey || event.newValue === null) return;
    billingInvalidated = true;
    billingGeneration += 1;
    window.dispatchEvent(new Event(invalidationEvent));
  });
}

export function canCollectPaywallAnalytics(): boolean {
  return isAnalyticsEnabledForCurrentRuntime() && isProductAnalyticsCollectionEnabled();
}

export type PaywallPresentation = Readonly<{ presentationId: string; entryPoint: AnalyticsPaywallEntryPoint }>;

export function parsePaywallPresentation(presentationId: unknown, entryPoint: unknown): PaywallPresentation {
  const entries: ReadonlyArray<AnalyticsPaywallEntryPoint> = ["subscription_settings", "ai_limit", "accent_color", "theme", "review_animations", "ai_chat_suggestions", "app_icon", "guest_return", "review", "ai_low_balance"];
  if (typeof entryPoint !== "string" || !entries.includes(entryPoint as AnalyticsPaywallEntryPoint)) {
    throw new ApiContractError("Premium return", "entryPoint", "paywall entry point");
  }
  return { presentationId: parseStripeUuid(presentationId, "Premium return", "presentationId"), entryPoint: entryPoint as AnalyticsPaywallEntryPoint };
}

export function readPaywallReturn(query: URLSearchParams): PaywallPresentation | null {
  if (!canCollectPaywallAnalytics() || !query.has("premium_presentation_id")) return null;
  return parsePaywallPresentation(query.get("premium_presentation_id"), query.get("premium_entry_point"));
}

export type PremiumContinuation =
  | Readonly<{ accentColor: string; requiredRank: number }>
  | Readonly<{ theme: AppThemeSelection; requiredRank: number }>;

function parsePremiumContinuation(value: unknown): PremiumContinuation {
  const pending = parseObject(value, "Premium continuation", "continuation");
  if (pending.theme !== undefined) {
    const theme = parseEnum<AppThemeSelection>(pending.theme, "Premium continuation", "theme", ["dark", "light", "system"]);
    if (pending.requiredRank !== 20) {
      throw new ApiContractError("Premium continuation", "continuation", "theme Premium intent");
    }
    return { theme, requiredRank: 20 };
  }
  const color = parseString(pending.accentColor, "Premium continuation", "accentColor");
  if (!/^#[0-9A-F]{6}$/.test(color) || pending.requiredRank !== 20) {
    throw new ApiContractError("Premium continuation", "continuation", "accent color Premium intent");
  }
  return { accentColor: color, requiredRank: 20 };
}

export function isSamePremiumContinuation(left: PremiumContinuation | null, right: PremiumContinuation | null): boolean {
  if (left === null || right === null) return left === right;
  return left.requiredRank === right.requiredRank && ("accentColor" in left
    ? "accentColor" in right && left.accentColor === right.accentColor
    : "theme" in right && left.theme === right.theme);
}

export function readPremiumReturnContinuation(query: URLSearchParams): PremiumContinuation | null {
  return query.has("premium_accent_color")
    ? parsePremiumContinuation({ accentColor: query.get("premium_accent_color"), requiredRank: 20 }) : null;
}
export type StripeIntent = Readonly<{
  userId: string;
  checkoutAfterSignIn?: string | null;
  guestStyleSourceUserId?: string;
  country?: string | null;
  attemptId: string | null;
  sessionId: string | null;
  continuation: PremiumContinuation | null;
  presentation?: PaywallPresentation | null;
  // The `checkout:attemptId` return already reported as `purchase_finished` for this attempt.
  reportedReturn: string | null;
}>;

export function clearStripeIntent(): void {
  window.localStorage.removeItem(intentKey);
}

export function storeStripeIntent(intent: StripeIntent): void {
  window.localStorage.setItem(intentKey, JSON.stringify({
    ...intent,
    ...(intent.checkoutAfterSignIn == null ? {} : { guestApiBaseUrl: getAppConfig().apiBaseUrl }),
    presentation: canCollectPaywallAnalytics() && !isAwaitingAnalyticsConsentDecision() ? intent.presentation : null,
  }));
}

function readStripeIntentRecord<T>(read: (value: JsonObject) => T | null): T | null {
  const raw = window.localStorage.getItem(intentKey);
  if (raw === null) return null;
  let decoded: unknown;
  try { decoded = JSON.parse(raw) as unknown; } catch {
    clearStripeIntent();
    throw new ApiContractError("localStorage", "stripeIntent", "valid JSON");
  }
  try {
    return read(parseObject(decoded, "localStorage", "stripeIntent"));
  } catch (error) {
    clearStripeIntent();
    throw error;
  }
}

function isLegacyGuestCheckout(value: JsonObject): boolean {
  return value.checkoutAfterSignIn != null && value.guestApiBaseUrl === undefined && value.guestStyleSourceUserId === undefined
    && value.attemptId === null && value.sessionId === null && value.reportedReturn == null;
}

function readStoredStripeIntent(userId: string, conversionDestination?: string): StripeIntent | null {
  if (conversionDestination !== undefined && completedGuestStyleSource(conversionDestination) !== userId) return null;
  return readStripeIntentRecord((value) => {
    const legacyGuest = conversionDestination !== undefined && isLegacyGuestCheckout(value);
    if (value.checkoutAfterSignIn != null && value.guestApiBaseUrl !== getAppConfig().apiBaseUrl && !legacyGuest) return null;
    const owner = parseString(value.userId, "localStorage", "stripeIntent.userId");
    // A previous client may already have rebound this checkout before guest retirement was interrupted.
    const rebound = legacyGuest && owner === conversionDestination
      && typeof value.checkoutAfterSignIn === "string" && isCheckoutReturn(value.checkoutAfterSignIn);
    if (owner !== userId && !rebound) return null;
    let continuation: PremiumContinuation | null = null;
    if (value.continuation !== null) {
      continuation = parsePremiumContinuation(value.continuation);
    }
    return {
      userId: owner, continuation, country: validatedPricingCountry(value.country),
      ...(value.checkoutAfterSignIn == null || value.guestStyleSourceUserId === undefined ? {}
        : { guestStyleSourceUserId: parseString(value.guestStyleSourceUserId, "localStorage", "stripeIntent.guestStyleSourceUserId") }),
      checkoutAfterSignIn: value.checkoutAfterSignIn === undefined || value.checkoutAfterSignIn === null ? null
        : parseStripeUuid(value.checkoutAfterSignIn, "localStorage", "stripeIntent.checkoutAfterSignIn"),
      presentation: value.presentation === undefined || value.presentation === null || !canCollectPaywallAnalytics() ? null
        : parsePaywallPresentation(parseObject(value.presentation, "localStorage", "stripeIntent.presentation").presentationId,
          parseObject(value.presentation, "localStorage", "stripeIntent.presentation").entryPoint),
      attemptId: value.attemptId === null ? null : parseStripeUuid(value.attemptId, "localStorage", "stripeIntent.attemptId"),
      sessionId: value.sessionId === null ? null : parseStripeSessionId(value.sessionId, "localStorage", "stripeIntent.sessionId"),
      reportedReturn: value.reportedReturn === undefined || value.reportedReturn === null
        ? null : parseString(value.reportedReturn, "localStorage", "stripeIntent.reportedReturn"),
    };
  });
}

function isCheckoutReturn(token: string): boolean {
  const query = new URLSearchParams(window.location.search);
  return query.get("premium") === "checkout" && query.get("premium_checkout_token") === token;
}

export function readStripeIntent(userId: string): StripeIntent | null {
  const intent = readStoredStripeIntent(userId);
  if (intent?.guestStyleSourceUserId !== undefined && intent.checkoutAfterSignIn != null
    && !isCheckoutReturn(intent.checkoutAfterSignIn)) return null;
  return intent;
}

export function isCurrentStripeIntent(expected: StripeIntent): boolean {
  const current = readStripeIntent(expected.userId);
  return current !== null && current.attemptId === expected.attemptId && current.sessionId === expected.sessionId
    && (current.country ?? null) === (expected.country ?? null)
    && (current.checkoutAfterSignIn ?? null) === (expected.checkoutAfterSignIn ?? null)
    && isSamePremiumContinuation(current.continuation, expected.continuation);
}

export function consumeStripeIntent(expected: StripeIntent): StripeIntent | null {
  if (expected.checkoutAfterSignIn != null || !isCurrentStripeIntent(expected)) return null;
  clearStripeIntent();
  return expected;
}

export function consumeStripeContinuation(expected: StripeIntent): PremiumContinuation | null {
  if (expected.checkoutAfterSignIn != null || !isCurrentStripeIntent(expected)) return null;
  storeStripeIntent({ ...expected, continuation: null });
  return expected.continuation;
}

export function storeGuestStripeCheckout(userId: string, continuation: PremiumContinuation | null, presentation: PaywallPresentation | null, country: string | null): string {
  const token = createBrowserUuidV4();
  storeStripeIntent({ userId, checkoutAfterSignIn: token, continuation, presentation, country,
    attemptId: null, sessionId: null, reportedReturn: null });
  return token;
}

export function guestStripeCheckoutReturnUrl(sourceUserId: string): string | null {
  // Before conversion, only the matching guest's opaque token may leave a legacy record.
  const token = readStripeIntentRecord((value) => {
    if (value.userId !== sourceUserId || value.checkoutAfterSignIn == null) return null;
    if (value.guestApiBaseUrl !== getAppConfig().apiBaseUrl && !isLegacyGuestCheckout(value)) return null;
    const checkout = parseStripeUuid(value.checkoutAfterSignIn, "localStorage", "stripeIntent.checkoutAfterSignIn");
    return value.guestStyleSourceUserId === undefined || isCheckoutReturn(checkout) ? checkout : null;
  });
  if (token === null) return null;
  const url = new URL("/settings/subscription?premium=checkout", window.location.origin);
  url.searchParams.set("premium_checkout_token", token);
  return url.toString();
}

export function bindGuestStripeCheckout(sourceUserId: string, destinationUserId: string): boolean {
  // Any tab can retire the guest. Preserve the verified owner before the conversion record disappears.
  const intent = readStoredStripeIntent(sourceUserId, destinationUserId);
  if (intent?.checkoutAfterSignIn != null && intent.guestStyleSourceUserId === undefined) {
    storeStripeIntent({ ...intent, userId: destinationUserId,
      guestStyleSourceUserId: sourceUserId === destinationUserId ? undefined : sourceUserId });
  }
  if (new URLSearchParams(window.location.search).get("premium") !== "checkout") return true;
  const bound = readStoredStripeIntent(destinationUserId);
  return bound?.checkoutAfterSignIn != null && isCheckoutReturn(bound.checkoutAfterSignIn)
    && (sourceUserId === destinationUserId || bound.guestStyleSourceUserId === sourceUserId);
}

export function cancelGuestStripeCheckout(sourceUserId: string): void {
  const intent = readStripeIntent(sourceUserId);
  if (intent?.checkoutAfterSignIn == null) return;
  clearStripeIntent();
  const url = new URL(window.location.href);
  for (const key of ["premium", "premium_checkout_token", "premium_presentation_id", "premium_entry_point", "premium_accent_color"]) url.searchParams.delete(key);
  window.history.replaceState(window.history.state, "", url);
}

export function consumeGuestStripeCheckout(userId: string, token: string | null): StripeIntent | null {
  const intent = readStripeIntent(userId);
  if (token === null || !isCheckoutReturn(token) || intent?.checkoutAfterSignIn !== token) return null;
  finishGuestStyleTransfer(userId, intent.guestStyleSourceUserId ?? null);
  const consumed = { ...intent, checkoutAfterSignIn: null, guestStyleSourceUserId: undefined };
  storeStripeIntent(consumed);
  return consumed;
}
