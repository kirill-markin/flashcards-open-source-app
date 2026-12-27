import { isWorkspaceId } from "../../../backend/src/workspaces/identity";
import { createBrowserUuidV4 } from "../browserUuid";
import { isAnalyticsEnabledForCurrentRuntime, isAwaitingAnalyticsConsentDecision, isProductAnalyticsCollectionEnabled, type AnalyticsPaywallEntryPoint } from "../analytics";
import { analyticsPaywallEntryPoints } from "../analytics/events";
import { ApiContractError, parseEnum, parseNonNegativeInteger, parseNullableBoolean, parseObject, parseString, type JsonObject } from "../apiContracts/core";
import { parseStripePrice, parseStripeProduct, parseStripeSessionId, parseStripeStylesPrice, parseStripeUuid,
  type StripePrice, type StripeProduct, type StripeStylesPrice } from "../apiContracts/stripeBilling";
import { readPendingGuestConversion, type PendingGuestConversion } from "../appData/session/guest/browserGuestStorage";
import { guestSignInDraftPrefix } from "../chat/composer/drafts/chatDraftStorage";
import { saveVerifiedCheckoutChatTransfer, type CatalogChatDraftTransfer } from "../chat/handoff/catalogChatHandoff";
import { getAppConfig } from "../config";
import { resolveSupportedLocale } from "../i18n/locales";
import { rememberCheckoutLocale } from "../i18n/runtime";
import type { Locale } from "../i18n/types";
import { settingsSubscriptionRoute } from "../routes";
import { validatedPricingCountry } from "./regionalCountry";
import { completedGuestStyleSource, discardStylePreviewPurchase, finishGuestStyleTransfer } from "./stylePreview";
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

export const paywallContentVersion = "premium-styles-v1";
export type PaywallPresentation = Readonly<{ presentationId: string; entryPoint: AnalyticsPaywallEntryPoint; contentVersion: string }>;

export function parsePaywallPresentation(presentationId: unknown, entryPoint: unknown, contentVersion?: unknown): PaywallPresentation {
  const version = contentVersion === undefined ? "union-v1" : parseString(contentVersion, "Premium return", "contentVersion");
  if (!/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/u.test(version)) {
    throw new ApiContractError("Premium return", "contentVersion", "paywall version");
  }
  return { presentationId: parseStripeUuid(presentationId, "Premium return", "presentationId"),
    entryPoint: parseEnum(entryPoint, "Premium return", "entryPoint", analyticsPaywallEntryPoints),
    contentVersion: version };
}

export function readPaywallReturn(query: URLSearchParams): PaywallPresentation | null {
  if (!canCollectPaywallAnalytics() || !query.has("premium_presentation_id")) return null;
  return parsePaywallPresentation(query.get("premium_presentation_id"), query.get("premium_entry_point"), query.get("premium_content_version") ?? undefined);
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
  intentId: string | null;
  product: StripeProduct;
  captureId: string | null;
  price: StripePrice | StripeStylesPrice | null;
  trialEligible: boolean | null;
  premiumAiMonthlyMessages?: number | null;
  locale: Locale | null;
  checkoutAfterSignIn?: string | null;
  guestStyleSourceUserId?: string;
  guestChatTransfer?: CatalogChatDraftTransfer;
  stage?: "confirm" | "reserve" | "apply";
  replacementFor?: string;
  pendingAttemptId?: string;
  country: string | null;
  attemptId: string | null;
  sessionId: string | null;
  expiresAt: string | null;
  continuation: PremiumContinuation | null;
  presentation: PaywallPresentation | null;
  reportedReturn: string | null;
}>;

function attemptPrefix(userId: string): string {
  return `${intentKey}:${JSON.stringify([getAppConfig().apiBaseUrl, userId])}:`;
}

function storageKey(intent: StripeIntent): string {
  if (intent.intentId === null || intent.checkoutAfterSignIn != null) return intentKey;
  if (intent.attemptId !== null) return attemptPrefix(intent.userId) + intent.attemptId;
  // Drafts from before per-intent storage, including interrupted POSTs, still occupy the legacy slot.
  return intent.stage === undefined ? intentKey : attemptPrefix(intent.userId) + "draft:" + intent.intentId;
}

export function rememberStripeCheckoutLocale(intent: StripeIntent): void {
  if (intent.intentId !== null && intent.locale !== null) rememberCheckoutLocale(storageKey(intent), intent.userId, intent.intentId);
}

export function withStripeCheckoutLock<T>(userId: string, signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  return navigator.locks.request(attemptPrefix(userId), { signal }, operation);
}

export function sameStripePrice(left: StripeIntent["price"], right: StripeIntent["price"]): boolean {
  return left !== null && right !== null && left.currency === right.currency && left.unitAmount === right.unitAmount
    && left.taxBehavior === right.taxBehavior && ("interval" in left ? "interval" in right && left.interval === right.interval : !("interval" in right));
}

export function clearStripeIntent(): void {
  for (const key of Object.keys(window.localStorage)) {
    if (key === intentKey || key.startsWith(`${intentKey}:`)) window.localStorage.removeItem(key);
  }
}

export function storeStripeIntent(intent: StripeIntent): void {
  if (intent.attemptId === null && storageKey(intent) === intentKey) {
    const previous = readStoredStripeIntent(intentKey, intent.userId);
    if (previous?.attemptId != null) {
      // Older versions kept a single reservation in the same slot used for the next sign-in.
      storeStripeIntent({ ...previous, intentId: previous.intentId ?? createBrowserUuidV4() });
    }
  }
  const key = storageKey(intent);
  const raw = JSON.stringify({
    ...intent,
    guestApiBaseUrl: getAppConfig().apiBaseUrl,
    presentation: canCollectPaywallAnalytics() && !isAwaitingAnalyticsConsentDecision() ? intent.presentation : null,
  });
  window.localStorage.setItem(key, raw);
  if (window.localStorage.getItem(key) !== raw) throw new Error("The browser did not retain the selected Checkout.");
}

function readStripeIntentRecord<T>(key: string, read: (value: JsonObject) => T | null): T | null {
  const raw = window.localStorage.getItem(key);
  if (raw === null) return null;
  let decoded: unknown;
  try { decoded = JSON.parse(raw) as unknown; } catch {
    window.localStorage.removeItem(key);
    throw new ApiContractError("localStorage", "stripeIntent", "valid JSON");
  }
  try {
    return read(parseObject(decoded, "localStorage", "stripeIntent"));
  } catch (error) {
    window.localStorage.removeItem(key);
    throw error;
  }
}

function isGuestDraft(value: JsonObject): boolean {
  return value.checkoutAfterSignIn != null && value.attemptId === null && value.sessionId === null && value.reportedReturn == null;
}

function isLegacyGuestCheckout(value: JsonObject): boolean {
  return isGuestDraft(value) && value.guestApiBaseUrl === undefined && value.guestStyleSourceUserId === undefined
    && value.intentId == null && value.captureId == null && value.price == null;
}

function parseGuestChatTransfer(value: JsonObject): CatalogChatDraftTransfer | undefined {
  if (value.guestChatTransfer === undefined) return undefined;
  const transfer = parseObject(value.guestChatTransfer, "localStorage", "stripeIntent.guestChatTransfer");
  const { sourceWorkspaceId, destinationWorkspaceId } = transfer;
  if (!isGuestDraft(value) || value.guestApiBaseUrl === undefined
    || typeof sourceWorkspaceId !== "string" || !isWorkspaceId(sourceWorkspaceId)
    || (destinationWorkspaceId !== null && (typeof destinationWorkspaceId !== "string" || !isWorkspaceId(destinationWorkspaceId)))
    || (value.guestStyleSourceUserId === undefined) !== (destinationWorkspaceId === null)) {
    throw new ApiContractError("localStorage", "stripeIntent.guestChatTransfer", "guest Checkout workspace mapping");
  }
  const draftId = parseString(transfer.draftId, "localStorage", "guestChatTransfer.draftId");
  parseStripeUuid(draftId.startsWith(guestSignInDraftPrefix) ? draftId.slice(guestSignInDraftPrefix.length) : draftId,
    "localStorage", "guestChatTransfer.draftId");
  return {
    draftId,
    sourceWorkspaceId,
    destinationWorkspaceId,
  };
}

function readStoredStripeIntent(key: string, userId: string, conversionDestination?: string): StripeIntent | null {
  if (conversionDestination !== undefined && completedGuestStyleSource(conversionDestination) !== userId) return null;
  return readStripeIntentRecord(key, (value) => {
    const legacyGuest = conversionDestination !== undefined && isLegacyGuestCheckout(value);
    if (value.checkoutAfterSignIn != null && !isGuestDraft(value)) return null;
    if ((value.guestApiBaseUrl !== undefined || value.checkoutAfterSignIn != null || value.intentId != null || value.captureId != null)
      && value.guestApiBaseUrl !== getAppConfig().apiBaseUrl && !legacyGuest) return null;
    const owner = parseString(value.userId, "localStorage", "stripeIntent.userId");
    // A tab without the redirect can be the last one to see proof of a legacy guest's destination.
    if (owner !== userId && !(legacyGuest && owner === conversionDestination)) return null;
    const product = value.product === undefined ? "premium" : parseStripeProduct(value.product, "localStorage", "stripeIntent.product");
    const presentation = value.presentation == null || !canCollectPaywallAnalytics() ? null
      : parseObject(value.presentation, "localStorage", "stripeIntent.presentation");
    return {
      userId: owner, product, country: validatedPricingCountry(value.country),
      guestChatTransfer: parseGuestChatTransfer(value),
      intentId: value.intentId == null ? null : parseStripeUuid(value.intentId, "localStorage", "stripeIntent.intentId"),
      captureId: value.captureId == null ? null : parseStripeUuid(value.captureId, "localStorage", "stripeIntent.captureId"),
      price: value.price == null ? null : (product === "styles" ? parseStripeStylesPrice : parseStripePrice)(value.price, "localStorage", "stripeIntent.price"),
      locale: value.locale == null ? null : resolveSupportedLocale(parseString(value.locale, "localStorage", "stripeIntent.locale")),
      premiumAiMonthlyMessages: value.premiumAiMonthlyMessages == null ? value.premiumAiMonthlyMessages
        : parseNonNegativeInteger(value.premiumAiMonthlyMessages, "localStorage", "stripeIntent.premiumAiMonthlyMessages"),
      trialEligible: parseNullableBoolean(value.trialEligible ?? null, "localStorage", "stripeIntent.trialEligible"),
      expiresAt: value.expiresAt == null ? null : parseString(value.expiresAt, "localStorage", "stripeIntent.expiresAt"),
      continuation: value.continuation === null ? null : parsePremiumContinuation(value.continuation),
      ...(value.checkoutAfterSignIn == null || value.guestStyleSourceUserId === undefined ? {}
        : { guestStyleSourceUserId: parseString(value.guestStyleSourceUserId, "localStorage", "stripeIntent.guestStyleSourceUserId") }),
      ...(value.stage === undefined ? {} : {
        stage: parseEnum(value.stage, "localStorage", "stripeIntent.stage", ["confirm", "reserve", "apply"] as const),
      }),
      ...(value.replacementFor === undefined ? {}
        : value.stage === undefined && value.attemptId === null
          ? { pendingAttemptId: parseStripeUuid(value.replacementFor, "localStorage", "stripeIntent.replacementFor") }
          : { replacementFor: parseStripeUuid(value.replacementFor, "localStorage", "stripeIntent.replacementFor") }),
      ...(value.pendingAttemptId === undefined ? {}
        : { pendingAttemptId: parseStripeUuid(value.pendingAttemptId, "localStorage", "stripeIntent.pendingAttemptId") }),
      checkoutAfterSignIn: value.checkoutAfterSignIn === undefined || value.checkoutAfterSignIn === null ? null
        : parseStripeUuid(value.checkoutAfterSignIn, "localStorage", "stripeIntent.checkoutAfterSignIn"),
      presentation: presentation === null ? null
        : parsePaywallPresentation(presentation.presentationId, presentation.entryPoint, presentation.contentVersion),
      attemptId: value.attemptId === null ? null : parseStripeUuid(value.attemptId, "localStorage", "stripeIntent.attemptId"),
      sessionId: value.sessionId === null ? null : parseStripeSessionId(value.sessionId, "localStorage", "stripeIntent.sessionId"),
      reportedReturn: value.reportedReturn === undefined || value.reportedReturn === null
        ? null : parseString(value.reportedReturn, "localStorage", "stripeIntent.reportedReturn"),
    };
  });
}

function isCheckoutReturn(token: string): boolean {
  const query = new URLSearchParams(window.location.search);
  return window.location.pathname.endsWith(settingsSubscriptionRoute)
    && query.getAll("premium").length === 1 && query.get("premium") === "checkout"
    && query.getAll("premium_checkout_token").length === 1 && query.get("premium_checkout_token") === token;
}

export function readStripeIntent(userId: string): StripeIntent | null {
  const intent = readStoredStripeIntent(intentKey, userId);
  if (intent?.guestStyleSourceUserId !== undefined && intent.checkoutAfterSignIn != null
    && !isCheckoutReturn(intent.checkoutAfterSignIn)) return null;
  return intent;
}

function savedIntents(userId: string): ReadonlyArray<StripeIntent> {
  const prefix = attemptPrefix(userId);
  const keys = [intentKey, ...Object.keys(window.localStorage).filter((key) => key.startsWith(prefix))];
  const records = keys.flatMap((key) => {
    const intent = key === intentKey ? readStripeIntent(userId) : readStoredStripeIntent(key, userId);
    return intent !== null && storageKey(intent) === key ? [intent] : [];
  });
  // Promotion writes the destination first. A tab can close before the old key is removed.
  return records.filter((intent) => intent.intentId === null || intent.attemptId !== null
    || !records.some((other) => other.intentId === intent.intentId && (other.attemptId !== null
      || (intent.checkoutAfterSignIn != null && other.checkoutAfterSignIn == null))));
}

export function hasStripeRecovery(userId: string): boolean {
  return savedIntents(userId).some((intent) => intent.attemptId !== null || intent.intentId !== null);
}

export function readStripeAttempts(userId: string): ReadonlyArray<StripeIntent> {
  return savedIntents(userId).filter((intent) => intent.attemptId !== null);
}

export function readStripeDrafts(userId: string): ReadonlyArray<StripeIntent> {
  return savedIntents(userId).filter((intent) => intent.intentId !== null && intent.attemptId === null && intent.sessionId === null
    && (intent.checkoutAfterSignIn == null || (intent.guestStyleSourceUserId !== undefined && intent.stage === "confirm")));
}

export function isCurrentStripeIntent(expected: StripeIntent): boolean {
  const current = readStoredStripeIntent(storageKey(expected), expected.userId);
  return current !== null && current.attemptId === expected.attemptId && current.sessionId === expected.sessionId
    && current.locale === expected.locale && current.stage === expected.stage && current.pendingAttemptId === expected.pendingAttemptId
    && (current.guestStyleSourceUserId === undefined || (current.checkoutAfterSignIn != null && isCheckoutReturn(current.checkoutAfterSignIn)))
    && current.intentId === expected.intentId && current.product === expected.product && current.captureId === expected.captureId
    && current.country === expected.country && current.guestStyleSourceUserId === expected.guestStyleSourceUserId
    && current.guestChatTransfer?.draftId === expected.guestChatTransfer?.draftId
    && current.guestChatTransfer?.sourceWorkspaceId === expected.guestChatTransfer?.sourceWorkspaceId
    && current.guestChatTransfer?.destinationWorkspaceId === expected.guestChatTransfer?.destinationWorkspaceId
    && current.replacementFor === expected.replacementFor
    && current.premiumAiMonthlyMessages === expected.premiumAiMonthlyMessages
    && current.trialEligible === expected.trialEligible && current.expiresAt === expected.expiresAt
    && (current.price === expected.price || sameStripePrice(current.price, expected.price))
    && (current.checkoutAfterSignIn ?? null) === (expected.checkoutAfterSignIn ?? null)
    && isSamePremiumContinuation(current.continuation, expected.continuation);
}

export function consumeStripeIntent(expected: StripeIntent): StripeIntent | null {
  if ((expected.checkoutAfterSignIn != null && expected.guestStyleSourceUserId === undefined) || !isCurrentStripeIntent(expected)) return null;
  const key = storageKey(expected);
  if (expected.intentId !== null && expected.checkoutAfterSignIn == null) {
    // Drop a superseded source before the last proof of its promotion disappears.
    const sources = [intentKey];
    if (expected.attemptId !== null) sources.push(attemptPrefix(expected.userId) + "draft:" + expected.intentId);
    for (const source of sources) {
      if (source === key) continue;
      const previous = readStoredStripeIntent(source, expected.userId);
      if (previous?.intentId === expected.intentId && previous.attemptId === null && previous.captureId === expected.captureId) {
        window.localStorage.removeItem(source);
      }
    }
  }
  window.localStorage.removeItem(key);
  return expected;
}

export function replaceStripeIntent(previous: StripeIntent, next: StripeIntent): void {
  if (previous.userId !== next.userId || !isCurrentStripeIntent(previous)) {
    throw new Error("The saved purchase changed. Refresh the current offer.");
  }
  storeStripeIntent(next);
  if (storageKey(previous) !== storageKey(next)) consumeStripeIntent(previous);
}

export function storeGuestStripeCheckout(intent: StripeIntent): string {
  const token = createBrowserUuidV4();
  storeStripeIntent({ ...intent, checkoutAfterSignIn: token });
  return token;
}

function matchesGuestCheckout(conversion: PendingGuestConversion | null, sourceUserId: string, token: string): boolean {
  // Older saved conversions predate both attempt identifiers.
  return conversion === null || (conversion.sourceUserId === sourceUserId && conversion.signInId === undefined
    && (conversion.checkoutToken === undefined || conversion.checkoutToken === token));
}

export function guestStripeCheckoutReturnUrl(sourceUserId: string): string | null {
  const draft = readStripeIntentRecord(intentKey, (value) => {
    if (value.userId !== sourceUserId || !isGuestDraft(value)) return null;
    if (value.guestApiBaseUrl !== getAppConfig().apiBaseUrl && !isLegacyGuestCheckout(value)) return null;
    const checkout = parseStripeUuid(value.checkoutAfterSignIn, "localStorage", "stripeIntent.checkoutAfterSignIn");
    if (value.guestStyleSourceUserId !== undefined && !isCheckoutReturn(checkout)) return null;
    return { checkout, locale: typeof value.locale === "string" ? resolveSupportedLocale(value.locale) : null,
      country: validatedPricingCountry(value.country), product: value.product };
  });
  if (draft === null || !matchesGuestCheckout(readPendingGuestConversion(), sourceUserId, draft.checkout)) return null;
  const url = new URL(settingsSubscriptionRoute, window.location.origin);
  url.searchParams.set("premium", "checkout");
  url.searchParams.set("premium_checkout_token", draft.checkout);
  if (draft.locale !== null) url.searchParams.set("locale", draft.locale);
  if (draft.country !== null) url.searchParams.set("pricing_country", draft.country);
  if (draft.product === "styles") url.searchParams.set("offer", "styles");
  return url.toString();
}

export function bindGuestStripeCheckout(sourceUserId: string, destinationUserId: string): boolean {
  // Any tab can retire the guest. Preserve the verified owner before the conversion record disappears.
  const intent = readStoredStripeIntent(intentKey, sourceUserId, destinationUserId);
  if (intent?.checkoutAfterSignIn != null && intent.guestStyleSourceUserId === undefined) {
    const transfer = intent.guestChatTransfer;
    const conversion = readPendingGuestConversion();
    if (!matchesGuestCheckout(conversion, sourceUserId, intent.checkoutAfterSignIn)) return false;
    const destinationWorkspaceId = conversion?.result?.workspace.workspaceId;
    if (transfer !== undefined) {
      if (conversion?.phase !== "completed" || conversion.sourceUserId !== sourceUserId
        || conversion.sourceWorkspaceId !== transfer.sourceWorkspaceId || conversion.destinationUserId !== destinationUserId
        || (conversion.chatDraft !== undefined && (conversion.chatDraft.storage !== "workspace" || conversion.chatDraft.draftId !== transfer.draftId))
        || destinationWorkspaceId === undefined) {
        throw new Error("The chat draft does not match the confirmed guest workspace transfer. Retry sign-in.");
      }
      // Only legacy conversions rely on the payment intent to publish the draft.
      if (conversion.chatDraft === undefined) saveVerifiedCheckoutChatTransfer(destinationUserId, { ...transfer, destinationWorkspaceId });
    }
    storeStripeIntent({ ...intent, userId: destinationUserId, guestStyleSourceUserId: sourceUserId, guestChatTransfer: undefined });
  }
  if (new URLSearchParams(window.location.search).get("premium") !== "checkout") return true;
  const bound = readStoredStripeIntent(intentKey, destinationUserId);
  return bound?.checkoutAfterSignIn != null && isCheckoutReturn(bound.checkoutAfterSignIn)
    && bound.guestStyleSourceUserId === sourceUserId;
}

export function clearStripeEntryParams(query: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(query);
  for (const key of ["offer", "pricing_country", "premiumPeriod", "premium", "premium_checkout_token", "premium_presentation_id",
    "premium_entry_point", "premium_content_version", "premium_accent_color"]) next.delete(key);
  return next;
}

export function cancelGuestStripeCheckout(sourceUserId: string, expectedToken: string, canClearEntry?: () => boolean): void {
  const cancelled = readStripeIntentRecord(intentKey, (value) => {
    if (value.userId !== sourceUserId || !isGuestDraft(value) || value.guestStyleSourceUserId !== undefined
      || value.checkoutAfterSignIn !== expectedToken
      || (value.guestApiBaseUrl !== getAppConfig().apiBaseUrl && !isLegacyGuestCheckout(value))) return null;
    return { captureId: value.captureId == null ? null : parseStripeUuid(value.captureId, "localStorage", "stripeIntent.captureId") };
  });
  if (cancelled === null) return;
  window.localStorage.removeItem(intentKey);
  if (cancelled.captureId !== null) {
    void discardStylePreviewPurchase(sourceUserId, cancelled.captureId).catch((error) =>
      console.error("Could not discard the cancelled style purchase", { sourceUserId, error }));
  }
  if (canClearEntry?.() === false) return;
  const url = new URL(window.location.href);
  const entryToken = url.searchParams.get("premium_checkout_token");
  if (entryToken !== null && entryToken !== expectedToken) return;
  url.search = clearStripeEntryParams(url.searchParams).toString();
  window.history.replaceState(window.history.state, "", url);
}

export function readVerifiedGuestStripeCheckout(userId: string, token: string | null): StripeIntent | null {
  const intent = readStripeIntent(userId);
  if (token === null || !isCheckoutReturn(token) || intent?.checkoutAfterSignIn !== token || intent.guestStyleSourceUserId === undefined) return null;
  const requested = new URLSearchParams(window.location.search).getAll("offer");
  if (requested.length > 1 || (requested.length === 1 && requested[0] !== intent.product)) return null;
  if (intent.intentId !== null && savedIntents(userId).some((other) => other.intentId === intent.intentId && other.checkoutAfterSignIn == null)) {
    consumeStripeIntent(intent);
    return null;
  }
  if (intent.guestChatTransfer !== undefined) {
    saveVerifiedCheckoutChatTransfer(userId, intent.guestChatTransfer);
    storeStripeIntent({ ...intent, guestChatTransfer: undefined });
  }
  finishGuestStyleTransfer(userId, intent.guestStyleSourceUserId === userId ? null : intent.guestStyleSourceUserId);
  return { ...intent, guestChatTransfer: undefined };
}
