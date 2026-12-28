import { createContext, useCallback, useContext, useEffect, useRef, useState, type RefObject } from "react";
import { useNavigate } from "react-router";
import { combineAbortSignals } from "../abortSignals";
import { isAwaitingAnalyticsConsentDecision, track, type AnalyticsPurchaseErrorCode, type AnalyticsPurchaseOutcome } from "../analytics";
import { ApiError, buildLoginUrl, isAuthRedirectError, updateAccountPreferences } from "../api";
import {
  createStripeCheckout, createStripePortal, loadPublicRegionalOffer, loadStripeOffer, loadStripeSubscriptions,
  reconcileStripeCheckoutReturn, requoteStripeCheckout, type StripeRequestIdentity,
} from "../api/endpoints/stripeBilling";
import { pricePeriod, type PremiumPeriod, parseStripeProduct, parseStripeSessionId, parseStripeUuid, type StripeCheckout, type StripeCheckoutReturn,
  type PublicRegionalOffer, type StripeDetails, type StripeOffer, type StripePendingCheckout, type StripeProduct, type StripeReservedOffer } from "../apiContracts/stripeBilling";
import { useAppData } from "../appData";
import { beginGuestSignIn, isReadyForGuestAuth, resumeGuestAfterCancelledSignIn } from "../appData/session/guest/browserGuestConversion";
import { readPendingGuestConversion } from "../appData/session/guest/browserGuestStorage";
import { isChatDraftStorageError, type GuestChatDraftSelection } from "../chat/composer/drafts/chatDraftStorage";
import { holdCatalogChatDuringGuestSignIn, preserveCatalogChatForSignIn } from "../chat/handoff/catalogChatHandoff";
import { withChatSessionWarmStartLock } from "../chat/sessionController/lifecycle/warmStart";
import { useI18n } from "../i18n";
import { createBrowserUuidV4 } from "../browserUuid";
import { normalizeRoutePath, settingsSubscriptionRoute, splitWorkspaceRoutePath } from "../routes";
import { beginAccountPreferenceWrite, finishAccountPreferenceWrite, isCurrentAccountPreferenceWrite, queueAccentColorWrite } from "../appData/session/accentColorWrite";
import type { AccountPreferences, AppThemeSelection, SessionInfo } from "../types/account";
import type { EntitlementSnapshot } from "../types/entitlement";
import { allowsRegionalSale, availablePrice, needsRequote, premiumPlan, purchaseFor } from "./stripePlans";
import { readPricingCountry, type RegionalCountry } from "./regionalCountry";
import { applyConfirmedStylePreview, canOfferPremium } from "./styleSettings";
import { cloneStylePreviewPurchase, discardStylePreviewPurchase, freezeStylePreview, readFrozenStylePreview, sameSelection, type StylePreview } from "./stylePreview";
import { readThemePreferences, themeSelectionPreferences, themeSelectionUpdate } from "./themeSelection";
import { readConfirmedEntitlementSnapshot, readEntitlementIdentityGeneration, readEntitlementSnapshot, subscribeToEntitlement } from "./entitlementStore";
import {
  activateVerifiedStripeBillingSession, cancelGuestStripeCheckout, clearStripeEntryParams, consumeStripeIntent, guestStripeCheckoutReturnUrl,
  hasStripeRecovery, isCurrentStripeIntent, isStripeBillingInvalidated, readStripeAttempts, readStripeBillingGeneration, readStripeDrafts,
  readStripeIntent, readVerifiedGuestStripeCheckout, rememberStripeCheckoutLocale, replaceStripeIntent, sameStripePrice, storeGuestStripeCheckout,
  storeStripeIntent, subscribeToStripeBillingInvalidation, withStripeCheckoutLock,
  type PaywallPresentation, type PremiumContinuation, type StripeIntent,
} from "./stripeIntent";

type BillingIdentity = StripeRequestIdentity & Readonly<{ entitlementGeneration: number; billingGeneration: number }>;
type CheckoutAction = Readonly<{ type: "buy" }> | Readonly<{ type: "resume"; attempt: StripePendingCheckout; newLook?: CheckoutLook }>
  | Readonly<{ type: "requote"; attemptId: string; pendingProduct: StripeProduct }>;

type CheckoutEntry = Readonly<{
  stillHere: () => boolean;
  afterSignInCleanup: (href: string) => void;
}>;

type RecoveryDraft = Readonly<{ intent: StripeIntent; preview: StylePreview | null; action: CheckoutAction }>;
type ReservedSelection = Readonly<{ attemptId: string; intent: StripeIntent | null; preview: StylePreview | null; trialEligible: boolean | null }>;
type CheckoutLook = Readonly<{ preview: StylePreview | null; continuation: PremiumContinuation | null }>;
type PendingChoice = "reserved" | CheckoutLook;
type CheckoutRecovery = RecoveryDraft & Readonly<{
  country: string | null; price: NonNullable<StripeIntent["price"]>; trialEligible: boolean | null; premiumAiMonthlyMessages: number | null;
}>;

function rememberCheckoutLocation(href: string): () => boolean {
  const key = window.history.state?.key;
  return () => window.location.href === href && window.history.state?.key === key;
}

function pricedAttempts(details: StripeDetails): ReadonlyArray<StripePendingCheckout> {
  return [...details.pendingCheckouts, ...details.pendingStylesCheckouts];
}

function referencesReservation(saved: Pick<StripeIntent, "attemptId" | "sessionId">, attempt: Pick<StripePendingCheckout, "attemptId" | "sessionId">): boolean {
  return saved.attemptId === attempt.attemptId || (attempt.sessionId !== null && saved.sessionId === attempt.sessionId);
}

function hasExactReservation(details: StripeDetails, attempt: StripePendingCheckout): boolean {
  const pending = [...pricedAttempts(details), ...details.unpricedPendingCheckouts];
  const [current] = pending;
  return pending.length === 1 && current !== undefined && "offer" in current && current.attemptId === attempt.attemptId
    && current.sessionId === attempt.sessionId && current.identityId === attempt.identityId && current.expiresAt === attempt.expiresAt
    && current.trialDays === attempt.trialDays && Date.parse(current.expiresAt) > Date.now() && sameReservation(current.offer, attempt.offer);
}

export function hasPendingCheckout(offer: StripeOffer | StripeDetails | null): boolean {
  if (offer === null) return false;
  if ("pendingCheckouts" in offer) {
    return offer.pendingCheckouts.length + offer.pendingStylesCheckouts.length + offer.unpricedPendingCheckouts.length > 0;
  }
  // Styles can also report checkout_pending for a completed session awaiting settlement.
  return offer.checkoutUnavailableReason === "checkout_pending" || offer.annualCheckoutUnavailableReason === "checkout_pending";
}

function canRecoverReservation(intent: StripeIntent, attempt: StripePendingCheckout): boolean {
  return intent.attemptId === null && intent.sessionId === null && intent.stage !== "apply"
    && intent.product === attempt.offer.product && intent.replacementFor !== attempt.attemptId
    && (intent.pendingAttemptId === undefined || intent.pendingAttemptId === attempt.attemptId);
}

function readReservedSelection(userId: string, details: StripeDetails): ReservedSelection | null {
  const pending = [...pricedAttempts(details), ...details.unpricedPendingCheckouts];
  if (pending.length !== 1) return null;
  const [attempt] = pending;
  const saved = readStripeAttempts(userId).filter((item) => referencesReservation(item, attempt));
  const intent = saved.at(0) ?? null;
  if (saved.length > 1 || (intent !== null && (intent.attemptId !== attempt.attemptId
    || intent.product !== pendingProduct(details, attempt.attemptId)
    || (intent.sessionId !== null && intent.sessionId !== attempt.sessionId)
    || ("offer" in attempt && intent.price !== null && (intent.country !== attempt.offer.selectedCountry
      || !sameStripePrice(intent.price, attempt.offer.basePrice)))))) return null;
  const preview = intent?.captureId == null ? null : readFrozenStylePreview(userId, intent.captureId);
  if (intent?.captureId != null && preview === null) return null;
  if (intent === null && "offer" in attempt && readStripeDrafts(userId).some((draft) => canRecoverReservation(draft, attempt)
    && draft.captureId !== null && readFrozenStylePreview(userId, draft.captureId) === null)) return null;
  const trialEligible = "offer" in attempt && attempt.offer.product === "premium" && attempt.trialDays !== undefined
    ? attempt.trialDays === 7 : null;
  return { attemptId: attempt.attemptId, intent, preview, trialEligible };
}

function readRecoveryDrafts(userId: string, details: StripeDetails, country: string | null): ReadonlyArray<RecoveryDraft> {
  const pending = [...pricedAttempts(details), ...details.unpricedPendingCheckouts];
  if (pending.length > 1) return [];
  const saved = readStripeAttempts(userId);
  return readStripeDrafts(userId).flatMap((intent) => {
    if (intent.stage === "apply") return [];
    const preview = intent.captureId === null ? null : readFrozenStylePreview(userId, intent.captureId);
    if (intent.captureId !== null && preview === null) return [];
    const actions: Array<CheckoutAction> = [];
    if (!hasPendingCheckout(details) && intent.stage !== "confirm") actions.push({ type: "buy" });
    // The API does not echo the browser intent ID. Only a specific, visible choice can pair a draft with a reservation.
    for (const attempt of pending) {
      if (Date.parse(attempt.expiresAt) <= Date.now()) continue;
      if ("offer" in attempt && canRecoverReservation(intent, attempt) && hasExactReservation(details, attempt)
        && !saved.some((item) => referencesReservation(item, attempt))) {
        actions.push({ type: "resume", attempt });
      }
      if (country === null) continue;
      const requote = { type: "requote", attemptId: attempt.attemptId,
        pendingProduct: "offer" in attempt ? attempt.offer.product : attempt.product } as const;
      actions.push(requote);
    }
    return actions.map((action) => ({ intent, preview, action }));
  });
}

function hasProduct(access: EntitlementSnapshot, product: StripeProduct): boolean {
  if (access.status === "none") return false;
  return product === "styles" ? access.ownsStyles === true
    : access.hasPremiumAi ?? (access.tier === "premium" || access.tier === "lifetime");
}

export function alreadyHasAccess(access: EntitlementSnapshot, product: StripeProduct): boolean {
  return product === "styles" ? access.status !== "none" && access.tierRank >= 20 : hasProduct(access, product);
}

function sameReservation(left: StripeReservedOffer, right: StripeReservedOffer): boolean {
  return left.product === right.product && left.selectedCountry === right.selectedCountry && left.pricingBand === right.pricingBand
    && (left.product !== "premium" || (right.product === "premium" && left.premiumAiMonthlyMessages === right.premiumAiMonthlyMessages))
    && left.priceId === right.priceId && left.checkoutMode === right.checkoutMode && sameStripePrice(left.basePrice, right.basePrice);
}

function sameOffer(intent: StripeIntent, offer: StripeOffer, country: string | null, action: Exclude<CheckoutAction, { type: "resume" }>,
  regionalQuote: PublicRegionalOffer | null): boolean {
  const period = pricePeriod(intent.price) ?? "monthly";
  return country !== null && intent.country === country
    && sameStripePrice(intent.price, availablePrice(offer, intent.product, period, country, action.type, regionalQuote))
    && (intent.product === "styles" || (intent.trialEligible !== null && intent.trialEligible === premiumPlan(offer, period).trialEligible
      && intent.premiumAiMonthlyMessages === offer.premiumAiMonthlyMessages));
}

function pendingProduct(details: StripeDetails | null, attemptId: string): StripeProduct | undefined {
  if (details === null || details.pendingCheckouts.length + details.pendingStylesCheckouts.length + details.unpricedPendingCheckouts.length !== 1) return undefined;
  return details.pendingCheckouts.find((attempt) => attempt.attemptId === attemptId)?.offer.product
    ?? details.pendingStylesCheckouts.find((attempt) => attempt.attemptId === attemptId)?.offer.product
    ?? details.unpricedPendingCheckouts.find((attempt) => attempt.attemptId === attemptId)?.product;
}

async function discardIntent(intent: StripeIntent): Promise<void> {
  if (!isCurrentStripeIntent(intent)) return;
  if (intent.captureId !== null) await discardStylePreviewPurchase(intent.userId, intent.captureId);
  consumeStripeIntent(intent);
}

async function retirePredecessor(intent: StripeIntent): Promise<void> {
  if (intent.replacementFor === undefined || intent.attemptId === null || intent.replacementFor === intent.attemptId) return;
  const previous = readStripeAttempts(intent.userId).find((saved) => saved.attemptId === intent.replacementFor);
  if (previous !== undefined) await discardIntent(previous);
}

function purchaseKind(product: StripeProduct): "one_time" | "subscription" {
  return product === "styles" ? "one_time" : "subscription";
}

// The collector rejects the whole event when the code breaks the catalog pattern, so every branch
// passes a non-empty value and the result is sanitized and capped to `[A-Za-z0-9_.-]{1,96}`.
function toPurchaseErrorCode(caught: unknown): AnalyticsPurchaseErrorCode {
  const code = caught instanceof ApiError && caught.code !== null && caught.code !== "" ? caught.code
    : caught instanceof ApiError ? `http_${caught.statusCode}`
      : caught instanceof Error && caught.name !== "" ? caught.name : typeof caught;
  return `app:${code.replace(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 96)}`;
}

type BillingOwner = Readonly<{ userId: string; canonicalAccountId: string }>;
type BillingAccountCheck = Readonly<{ invalidate: () => void; confirm: () => void }>;

function matchesBillingOwner(owner: BillingOwner, session: Pick<SessionInfo, "userId" | "canonicalAccountId"> | null): boolean {
  return session?.userId === owner.userId && (session.canonicalAccountId ?? session.userId) === owner.canonicalAccountId;
}

type BillingStatus = "idle" | "loading" | "opening" | "confirming" | "confirmed" | "delayed" | "interrupted";
type CheckoutReplacement = Readonly<{
  intentId: string | null; attemptId: string; pendingProduct: StripeProduct; product: StripeProduct; offer: StripeReservedOffer | null;
  trialDays: 0 | 7 | null; sessionId: string | null;
}>;
type VerifiedPrices = Readonly<{ offer: "all" | StripeProduct | null; period?: PremiumPeriod; reservation: boolean }>;
const allPricesVerified: VerifiedPrices = { offer: "all", reservation: true };
const noPricesVerified: VerifiedPrices = { offer: null, reservation: false };
type StripeQuote = Readonly<{
  country: string | null; offer: StripeOffer; details: StripeDetails | null; reserved?: ReservedSelection | null;
  verifiedPrices: VerifiedPrices;
}>;

// Refreshing catalog prices does not invalidate an independently frozen Checkout.
function invalidateOffer(saved: StripeQuote | null): StripeQuote | null {
  return saved === null || saved.verifiedPrices.offer === null ? saved
    : { ...saved, verifiedPrices: { offer: null, reservation: saved.verifiedPrices.reservation } };
}

export type DisplayedStripePrice = Readonly<{
  product: StripeProduct; trialEligible: boolean | null; period?: PremiumPeriod;
  monthlyPriceMicros?: number; annualPriceMicros?: number; priceCurrency?: string;
}>;
export type StripeBilling = Readonly<{
  offer: StripeOffer | null; details: StripeDetails | null; error: unknown;
  verifiedPrices: VerifiedPrices;
  period: PremiumPeriod;
  selectPeriod: (period: PremiumPeriod) => void;
  accountChanged: boolean;
  beginAccountCheck: (owner: BillingOwner) => BillingAccountCheck;
  // True only while an offer load for the current country is running or about to start.
  offerPending: boolean;
  status: BillingStatus; busy: boolean; regional: RegionalCountry;
  selection: Readonly<{
    product: StripeProduct;
    choose: (product: StripeProduct, trialEligible?: boolean | null) => Promise<void>;
    setPriceVisible: (visible: boolean, price?: DisplayedStripePrice) => void;
    currentLook: CheckoutLook | null;
    confirm: (product: StripeProduct, trialEligible: boolean | null, period: PremiumPeriod | undefined, run: () => Promise<void>) => Promise<void>;
  }> | null;
  prepareGuestDraft: RefObject<((userId: string, workspaceId: string) => GuestChatDraftSelection) | null>;
  canLeaveChat: RefObject<(() => boolean) | null>;
  replacement: CheckoutReplacement | null;
  reservation: ReservedSelection | null;
  checkTrial: (attempt: StripePendingCheckout) => Promise<void>;
  recoveries: ReadonlyArray<CheckoutRecovery>;
  confirmRecovery: (recovery: CheckoutRecovery) => Promise<void>;
  dismissCheckout: (intent: StripeIntent) => Promise<void>;
  retryCheckout: Readonly<{
    product: StripeProduct; action: CheckoutAction["type"]; intent: StripeIntent; preview: StylePreview | null; run: () => Promise<void>;
  }> | null;
  requote: (attemptId: string, product?: StripeProduct, choice?: PendingChoice) => Promise<void>;
  resumeCheckout: (attempt: StripePendingCheckout, choice?: PendingChoice) => Promise<void>;
  continueAfterSignIn: (token: string | null, confirm: (intent: StripeIntent | null) => void, onRead: () => void) => Promise<void>;
  refresh: () => Promise<void>;
  resumePremiumContinuation: (continuation: PremiumContinuation) => void;
  purchase: (continuation: PremiumContinuation | null, presentation: PaywallPresentation | null, product?: StripeProduct) => Promise<void>;
  manage: (identityId: string) => Promise<void>;
}>;
export const StripeBillingContext = createContext<StripeBilling | null>(null);

export function useStripeBilling(): StripeBilling {
  const billing = useContext(StripeBillingContext);
  if (billing === null) throw new Error("Stripe billing requires PremiumProvider");
  return billing;
}

function readPeriodPreference(key: string): PremiumPeriod | null {
  try {
    const saved = window.sessionStorage.getItem(key);
    return saved === "monthly" || saved === "annual" ? saved : null;
  } catch (error) {
    console.error("Could not read the Premium period in this tab", { error });
    return null;
  }
}

export function useAccountStripeBilling(consumePendingOfferContinuation: (continuation: PremiumContinuation) => void,
  updateRestoredIntent: (previous: StripeIntent, next: StripeIntent) => void,
  regional: RegionalCountry, preview: StylePreview | null, restored: StripeIntent | null, activePresentation: PaywallPresentation | null): StripeBilling {
  const { session, activeWorkspace, isSessionVerified, runSync, drainGuestWorkspace, setAccountPreferences, setErrorMessage } = useAppData();
  const { locale, localePreference, t } = useI18n();
  const prepareGuestDraft = useRef<StripeBilling["prepareGuestDraft"]["current"]>(null);
  const canLeaveChat = useRef<StripeBilling["canLeaveChat"]["current"]>(null);
  const country = regional.country;
  const regionalQuote = regional.loading ? null : regional.quote;
  const countryRef = useRef(country);
  countryRef.current = country;
  const restoredCountryRef = useRef(false);
  const guestSignInRef = useRef({ activeWorkspace, drainGuestWorkspace, locale, setErrorMessage, t });
  guestSignInRef.current = { activeWorkspace, drainGuestWorkspace, locale, setErrorMessage, t };
  const userId = session?.userId ?? null;
  const csrfToken = session?.csrfToken ?? null;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [accountMismatch, setAccountMismatch] = useState<BillingOwner | null>(null);
  const accountChanged = accountMismatch !== null && matchesBillingOwner(accountMismatch, session);
  const canLoad = isSessionVerified && session !== null && !accountChanged;
  const isRegistered = session !== null && session.profile.email !== null;
  const [quote, setQuote] = useState<StripeQuote | null>(null);
  // The styles price remains country-specific even when the monthly price lookup failed.
  const offer = quote?.country === country ? quote.offer : null;
  const details = quote?.country === country ? quote.details : null;
  const preferenceKey = `flashcards-premium-period:${userId}`;
  const [preferred, setPreferred] = useState(() => readPeriodPreference(preferenceKey));
  const rememberPeriod = useCallback((value: PremiumPeriod, checkoutToken: string | null): void => {
    setPreferred(value);
    try {
      if (checkoutToken !== null) window.sessionStorage.setItem(`${preferenceKey}:${checkoutToken}`, value);
      window.sessionStorage.setItem(preferenceKey, value);
    } catch (error) {
      console.error("Could not remember the Premium period in this tab", { error });
    }
  }, [preferenceKey]);
  const confirmationToken = restored?.checkoutAfterSignIn ?? null;
  const selectPeriod = useCallback((value: PremiumPeriod) => rememberPeriod(value, confirmationToken), [confirmationToken, rememberPeriod]);
  const [error, setError] = useState<unknown>(null);
  const [status, setStatus] = useState<BillingStatus>("idle");
  const [replacement, setReplacement] = useState<CheckoutReplacement | null>(null);
  const [drafts, setDrafts] = useState<ReadonlyArray<RecoveryDraft>>([]);
  const [retry, setRetry] = useState<RecoveryDraft | null>(null);
  const reservation = details === null ? null : quote?.reserved ?? null;
  const annual = premiumPlan(offer, "annual");
  const defaultAnnual = annual.selection?.selectedCountry === country && (annual.available || annual.reason === "checkout_pending")
    && (!isRegistered || annual.trialEligible !== null);
  const pendingPrice = details?.pendingCheckouts[0]?.offer.basePrice ?? null;
  const unpriced = details?.unpricedPendingCheckouts[0];
  const period = offer?.annualOffer === undefined ? "monthly"
    : preferred ?? pricePeriod(drafts[0]?.intent.price ?? pendingPrice)
      ?? (unpriced?.product === "premium" ? unpriced.period : defaultAnnual ? "annual" : "monthly");
  const [busy, setBusy] = useState(false);
  const operationRef = useRef<AbortController | null>(null);
  const generationRef = useRef(readEntitlementIdentityGeneration());
  const activeRef = useRef(false);
  const canLoadRef = useRef(canLoad);
  canLoadRef.current = canLoad;
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const syncRef = useRef(runSync);
  syncRef.current = runSync;
  const reportedReturns = useRef(new Set<string>());

  const isCurrent = useCallback((identity: BillingIdentity): boolean => activeRef.current && !isStripeBillingInvalidated() && canLoadRef.current
    && identity.userId === userId && !identity.signal.aborted
    && identity.entitlementGeneration === readEntitlementIdentityGeneration()
    && identity.billingGeneration === readStripeBillingGeneration(), [userId]);

  function beginAccountCheck(owner: BillingOwner): BillingAccountCheck {
    // Each mismatch has a fresh identity, even when Settings and the dialog check the same owner.
    const observed = matchesBillingOwner(owner, accountMismatch) ? accountMismatch : null;
    return {
      invalidate: () => {
        if (matchesBillingOwner(owner, sessionRef.current)) setAccountMismatch({ ...owner });
      },
      confirm: () => {
        if (observed === null || !matchesBillingOwner(owner, sessionRef.current)) return;
        setAccountMismatch((current) => current === observed ? null : current);
      },
    };
  }

  function report(errorValue: unknown, showError = true): void {
    if (isAuthRedirectError(errorValue)) return;
    console.error("Stripe billing operation failed", {
      code: errorValue instanceof ApiError ? errorValue.code : "STRIPE_WEB_OPERATION_FAILED",
      requestId: errorValue instanceof ApiError ? errorValue.requestId : null,
    });
    if (showError) setError(errorValue);
  }

  function interruptCheckout(): void {
    setRetry(null);
    setStatus("interrupted");
    setQuote((saved) => saved === null ? null : { ...saved, details: null });
  }

  const runOperation = useCallback(async (
    nextStatus: BillingStatus, operation: (identity: BillingIdentity) => Promise<void>, stillOnEntry?: () => boolean,
  ): Promise<void> => {
    if (isStripeBillingInvalidated() || !canLoadRef.current || userId === null || !activeRef.current || operationRef.current !== null
      || generationRef.current !== readEntitlementIdentityGeneration()) return;
    const controller = new AbortController();
    const identity = { userId, signal: controller.signal,
      entitlementGeneration: readEntitlementIdentityGeneration(), billingGeneration: readStripeBillingGeneration() };
    operationRef.current = controller;
    setBusy(true);
    setError(null);
    setRetry(null);
    setStatus(nextStatus);
    try {
      await withStripeCheckoutLock(identity.userId, identity.signal, async () => {
        if (isCurrent(identity)) await operation(identity);
      });
    } catch (caught) {
      if (!isCurrent(identity)) return;
      const showError = stillOnEntry?.() !== false;
      report(caught, showError);
      if (showError) setStatus("idle");
      else interruptCheckout();
    } finally {
      if (operationRef.current === controller) operationRef.current = null;
      if (isCurrent(identity)) setBusy(false);
    }
  }, [isCurrent, userId]);

  const applyThemeContinuation = useCallback(async (identity: BillingIdentity, selection: AppThemeSelection, previousPreferences: AccountPreferences): Promise<void> => {
    const write = beginAccountPreferenceWrite(identity.userId, "theme");
    const controller = new AbortController();
    const unsubscribe = subscribeToStripeBillingInvalidation(() => controller.abort());
    setAccountPreferences(identity.userId, themeSelectionPreferences(selection));
    try {
      const response = await updateAccountPreferences(themeSelectionUpdate(selection), { userId: identity.userId, signal: controller.signal });
      if (isCurrent(identity) && isCurrentAccountPreferenceWrite(write)) setAccountPreferences(identity.userId, readThemePreferences(response.preferences));
    } catch (caught) {
      if (!isCurrent(identity) || !isCurrentAccountPreferenceWrite(write)) return;
      setAccountPreferences(identity.userId, readThemePreferences(previousPreferences));
      report(caught);
    } finally {
      unsubscribe();
      finishAccountPreferenceWrite(write);
    }
  }, [isCurrent, setAccountPreferences]);

  const applyPremiumContinuation = useCallback((identity: BillingIdentity, continuation: PremiumContinuation): void => {
    const entitlement = readEntitlementSnapshot(identity.userId);
    const currentSession = sessionRef.current;
    if (!isCurrent(identity) || entitlement === null || entitlement.status === "none"
      || entitlement.tierRank < continuation.requiredRank || currentSession?.userId !== identity.userId) return;
    consumePendingOfferContinuation(continuation);
    if ("theme" in continuation) {
      void applyThemeContinuation(identity, continuation.theme, currentSession.preferences);
      return;
    }
    queueAccentColorWrite(identity.userId, continuation.accentColor, currentSession.preferences.accentColor, {
      apply: (accentColor): void => { if (isCurrent(identity)) setAccountPreferences(identity.userId, { accentColor }); },
      save: async (accentColor, signal): Promise<string> => {
        if (!isCurrent(identity)) throw new DOMException("Billing identity changed", "AbortError");
        const controller = new AbortController();
        const unsubscribe = subscribeToStripeBillingInvalidation(() => controller.abort());
        const combined = combineAbortSignals([signal, controller.signal]);
        try {
          const response = await updateAccountPreferences({ accentColor }, { userId: identity.userId, signal: combined.signal });
          if (!isCurrent(identity)) throw new DOMException("Billing identity changed", "AbortError");
          return response.preferences.accentColor;
        } finally {
          combined.dispose();
          unsubscribe();
        }
      },
      onError: (caught): void => { if (isCurrent(identity)) report(caught); },
    });
  }, [applyThemeContinuation, consumePendingOfferContinuation, isCurrent, setAccountPreferences]);

  const resumePremiumContinuation = useCallback((continuation: PremiumContinuation): void => {
    if (userId === null || generationRef.current !== readEntitlementIdentityGeneration()) return;
    applyPremiumContinuation({ userId, signal: new AbortController().signal,
      entitlementGeneration: readEntitlementIdentityGeneration(), billingGeneration: readStripeBillingGeneration() }, continuation);
  }, [applyPremiumContinuation, userId]);

  const finishConfirmed = useCallback(async (identity: BillingIdentity, intent: StripeIntent): Promise<void> => {
    if (!isCurrent(identity) || !isCurrentStripeIntent(intent)) return;
    const applying = intent.attemptId !== null || intent.stage === "apply" ? intent : { ...intent, stage: "apply" as const };
    if (applying !== intent) replaceStripeIntent(intent, applying);
    if (applying.captureId !== null) await applyConfirmedStylePreview(identity, applying.captureId, setAccountPreferences);
    if (!isCurrent(identity) || consumeStripeIntent(applying) === null) return;
    if (applying.continuation !== null) applyPremiumContinuation(identity, applying.continuation);
  }, [applyPremiumContinuation, isCurrent, setAccountPreferences]);

  const reportReturn = useCallback((intent: StripeIntent, outcome: Exclude<AnalyticsPurchaseOutcome, "failed">): void => {
    const key = `${outcome}:${intent.attemptId}`;
    const current = readStripeAttempts(intent.userId).find((attempt) => attempt.attemptId === intent.attemptId);
    if (current === undefined || !isCurrentStripeIntent(intent) || reportedReturns.current.has(key) || current.reportedReturn === key
      || current.reportedReturn === `completed:${intent.attemptId}` || current.reportedReturn === `success:${intent.attemptId}`) return;
    reportedReturns.current.add(key);
    try {
      if (!isAwaitingAnalyticsConsentDecision()) storeStripeIntent({ ...current, reportedReturn: key });
    } catch (error) {
      console.error("Could not persist Stripe return analytics", { attemptId: intent.attemptId, outcome, error });
    }
    track({ name: "purchase_finished", outcome, kind: purchaseKind(intent.product), period: pricePeriod(current.price), ...current.presentation });
  }, []);

  const loadOwnedDetails = useCallback(async (identity: BillingIdentity): Promise<StripeDetails | null> => {
    const next = await loadStripeSubscriptions(identity, country);
    if (!isCurrent(identity)) return null;
    setQuote({ country, verifiedPrices: allPricesVerified, offer: next, details: next, reserved: readReservedSelection(identity.userId, next) });
    setReplacement((saved) => {
      if (saved === null || pendingProduct(next, saved.attemptId) !== saved.pendingProduct) return null;
      if (saved.trialDays === null) return saved;
      const [attempt] = pricedAttempts(next);
      return attempt !== undefined && attempt.sessionId === saved.sessionId && saved.offer !== null
        && sameReservation(attempt.offer, saved.offer) ? saved : null;
    });
    return next;
  }, [country, isCurrent]);

  const refreshOwned = useCallback(async (identity: BillingIdentity): Promise<void> => {
    setQuote(invalidateOffer);
    const stillHere = rememberCheckoutLocation(window.location.href);
    const query = new URLSearchParams(window.location.search);
    const onSubscription = window.location.pathname.endsWith(settingsSubscriptionRoute);
    const cancelled = onSubscription && query.get("checkout") === "cancelled";
    const returned = onSubscription && (query.get("checkout") === "success" || cancelled);
    const attempts = readStripeAttempts(identity.userId);
    for (const attempt of attempts) {
      await retirePredecessor(attempt);
      if (!isCurrent(identity)) return;
    }
    const results: Array<Readonly<{ result: StripeCheckoutReturn; intent: StripeIntent | null }>> = [];
    let returnError: unknown = null;
    try {
      const requested = returned ? parseStripeUuid(query.get("checkout_attempt_id"), "Checkout return", "attemptId") : null;
      const targets = requested === null ? attempts : [attempts.find((attempt) => attempt.attemptId === requested) ?? null];
      for (const intent of targets) {
        if (intent !== null && !isCurrentStripeIntent(intent)) continue;
        const attemptId = requested ?? intent?.attemptId;
        const sessionId = returned && !cancelled
          ? parseStripeSessionId(query.get("checkout_session_id"), "Checkout return", "sessionId") : intent?.sessionId;
        const product = returned ? parseStripeProduct(query.get("product") ?? "premium", "Checkout return", "product") : intent?.product;
        if (attemptId == null || sessionId == null || product === undefined) continue;
        if (intent !== null && (intent.sessionId !== sessionId || intent.product !== product)) {
          throw new Error("Checkout return does not match the saved purchase.");
        }
        const result = await reconcileStripeCheckoutReturn(identity, attemptId, sessionId, product).catch((caught: unknown) => {
          if (!isCurrent(identity) || isAuthRedirectError(caught)) throw caught;
          // A stale reservation cannot block recovery of a separate paid Session.
          returnError ??= caught;
          return null;
        });
        if (!isCurrent(identity)) return;
        if (result === null) continue;
        if (result.attemptId !== attemptId || result.sessionId !== sessionId || result.product !== product) {
          throw new Error("Checkout return identity mismatch.");
        }
        if (result.status !== "open") {
          setQuote((saved) => saved?.reserved?.attemptId === result.attemptId ? { ...saved, verifiedPrices: noPricesVerified } : saved);
        }
        results.push({ result, intent });
      }
    } catch (caught) {
      if (!isCurrent(identity) || isAuthRedirectError(caught)) throw caught;
      returnError = caught;
    }
    const next = await loadOwnedDetails(identity);
    if (next === null) return;
    await syncRef.current();
    if (!isCurrent(identity)) return;
    const access = readConfirmedEntitlementSnapshot(identity.userId);
    let status: BillingStatus = hasPendingCheckout(next) ? "delayed" : "idle";
    if (cancelled) status = "interrupted";
    for (const { result, intent } of results) {
      if (result.status === "complete" && access !== null && hasProduct(access, result.product)) {
        if (intent !== null) {
          reportReturn(intent, "completed");
          await finishConfirmed(identity, intent);
          if (!isCurrent(identity)) return;
        }
        status = "confirmed";
      } else if (result.status === "expired") {
        const replaced = readStripeDrafts(identity.userId).some((draft) => draft.replacementFor === result.attemptId);
        if (intent !== null) {
          if (cancelled && !replaced) reportReturn(intent, "cancelled");
          await discardIntent(intent);
          if (!isCurrent(identity)) return;
        }
        if (!replaced && status !== "confirmed") status = "interrupted";
      } else {
        // A cancel redirect can leave an open Session. Only Stripe can establish that it expired.
        const interrupted = cancelled && result.status === "open";
        if (intent !== null && (returned || result.status === "complete")) reportReturn(intent, interrupted ? "cancelled" : "pending");
        if (status !== "confirmed") status = interrupted ? "interrupted" : "delayed";
      }
    }
    for (const draft of readStripeDrafts(identity.userId)) {
      if (draft.stage !== "apply" || draft.checkoutAfterSignIn != null || access === null || !alreadyHasAccess(access, draft.product)) continue;
      await finishConfirmed(identity, draft);
      if (!isCurrent(identity)) return;
      status = "confirmed";
    }
    setDrafts(readRecoveryDrafts(identity.userId, next, country));
    if (returnError !== null) throw returnError;
    setStatus(status);
    if (onSubscription && stillHere() && ((returned && (status === "confirmed" || status === "interrupted")) || query.get("portal") === "returned")) {
      for (const key of ["checkout", "checkout_attempt_id", "checkout_session_id", "product", "portal"]) query.delete(key);
      void navigateRef.current({ pathname: window.location.pathname, search: query.toString(), hash: window.location.hash }, { replace: true });
    }
  }, [country, finishConfirmed, isCurrent, loadOwnedDetails, reportReturn]);

  const refresh = useCallback((): Promise<void> => runOperation("confirming", async (identity) => {
    if (sessionRef.current?.profile.email != null) {
      await refreshOwned(identity);
    } else {
      setQuote(invalidateOffer);
      const next = await loadStripeOffer(identity, country);
      if (isCurrent(identity)) { setQuote({ country, verifiedPrices: allPricesVerified, offer: next, details: null }); setStatus("idle"); }
    }
  }), [country, isCurrent, refreshOwned, runOperation]);

  const updateDraft = useCallback((previous: StripeIntent, next: StripeIntent): void => {
    replaceStripeIntent(previous, next);
    rememberStripeCheckoutLocale(next);
    setDrafts((saved) => saved.filter((draft) => draft.intent.intentId !== previous.intentId));
    updateRestoredIntent(previous, next);
  }, [updateRestoredIntent]);

  const prepareLookCapture = useCallback((identity: BillingIdentity, { preview }: CheckoutLook): (() => Promise<string | null>) => {
    if (preview === null) return () => Promise.resolve(null);
    if (restored?.captureId == null) return () => freezeStylePreview(identity.userId, preview, identity.signal);
    const captureId = restored.captureId;
    const frozen = readFrozenStylePreview(identity.userId, captureId);
    if (!isCurrentStripeIntent(restored) || frozen === null || !sameSelection(frozen, preview)) {
      throw new Error("The restored style selection changed. Refresh the current offer.");
    }
    return () => cloneStylePreviewPurchase(identity.userId, captureId, identity.signal);
  }, [restored]);

  const captureLook = useCallback((identity: BillingIdentity, look: CheckoutLook): Promise<string | null> =>
    prepareLookCapture(identity, look)(), [prepareLookCapture]);

  const canNavigateToStripe = useCallback((): boolean => {
    if (canLeaveChat.current?.()) return true;
    setStatus("interrupted");
    return false;
  }, []);

  const openCheckout = useCallback(async (identity: BillingIdentity, intent: StripeIntent, action: CheckoutAction,
    stillOnEntry: () => boolean): Promise<void> => {
    const stopOpening = (): boolean => {
      if (!isCurrent(identity)) return true;
      if (stillOnEntry()) return false;
      interruptCheckout();
      return true;
    };
    if (stopOpening() || !canNavigateToStripe()) return;
    setQuote(invalidateOffer);
    const { product, presentation } = intent;
    if (intent.attemptId === null || action.type === "resume") {
      const frozen = intent.captureId === null ? null : readFrozenStylePreview(identity.userId, intent.captureId);
      if (intent.captureId === null || frozen !== null) setRetry({ intent, action, preview: frozen });
    }
    await syncRef.current();
    if (stopOpening()) return;
    if (!isCurrentStripeIntent(intent)) throw new Error("The purchase choice changed. Refresh the current offer.");
    const access = readConfirmedEntitlementSnapshot(identity.userId);
    if (access === null) throw new Error("Refresh the account entitlement before opening Stripe Checkout.");
    if (alreadyHasAccess(access, product)) {
      if (action.type === "resume") return refreshOwned(identity);
      await finishConfirmed(identity, intent);
      if (isCurrent(identity)) setStatus("confirmed");
      return;
    }
    if (!canOfferPremium(access)) throw new Error("Refresh this account's access before purchasing.");
    if (intent.captureId !== null && readFrozenStylePreview(identity.userId, intent.captureId) === null) {
      throw new Error("The frozen selection is missing. Review the current preview before purchasing.");
    }

    // Checkout can create a new reservation when the displayed one expired, even on Resume.
    const [current, region] = await Promise.all([
      loadStripeSubscriptions(identity, country),
      action.type === "requote" && offer?.environment === "production" ? loadPublicRegionalOffer(country, identity.signal) : null,
    ]);
    if (stopOpening()) return;
    setQuote((saved) => {
      if (saved?.details == null) return saved;
      const [frozen] = pricedAttempts(saved.details);
      return { ...saved, verifiedPrices: { offer: null, reservation: frozen !== undefined && hasExactReservation(current, frozen) } };
    });
    if (!isCurrentStripeIntent(intent)) throw new Error("The purchase changed before opening Checkout.");
    if (action.type === "resume") {
      const { attempt } = action;
      if (!hasExactReservation(current, attempt) || attempt.offer.product !== product || attempt.offer.selectedCountry !== intent.country
        || !sameStripePrice(attempt.offer.basePrice, intent.price)) {
        await refreshOwned(identity);
        return;
      }
    } else if (country !== countryRef.current || current.environment !== offer?.environment
      || !sameOffer(intent, current, country, action, region)
      || (action.type === "buy" ? hasPendingCheckout(current) : pendingProduct(current, action.attemptId) !== action.pendingProduct)) {
      if (action.type === "requote" && current.environment === "production" && country !== null
        && !allowsRegionalSale(current, region, country, product, pricePeriod(intent.price) ?? "monthly")) regional.retry();
      await refreshOwned(identity);
      return;
    }
    if (action.type !== "resume") {
      // Requoting can expire the old Checkout even if creating its replacement fails.
      setQuote((saved) => saved === null ? null : {
        ...saved, verifiedPrices: {
          offer: product, period: pricePeriod(intent.price), reservation: action.type !== "requote" && saved.verifiedPrices.reservation,
        },
      });
    }
    // A guest return URL can disappear during the POST. Validate the frozen selection while it still owns the page.
    const newLook = action.type === "resume" ? action.newLook : undefined;
    const captureAfterConfirmation = newLook === undefined ? null : prepareLookCapture(identity, newLook);
    let result: StripeCheckout;
    try {
      if (product === "styles") {
        track({ name: "purchase_started", kind: "one_time", ...presentation });
      } else {
        track({ name: "purchase_started", kind: "subscription", period: pricePeriod(intent.price), ...presentation,
          ...(intent.trialEligible === null ? {} : { offerType: intent.trialEligible ? "free_trial" : "standard" }) });
      }
      if (action.type === "requote") {
        if (intent.country === null) throw new Error("Replacing Checkout requires a country.");
        result = await requoteStripeCheckout(identity, action.attemptId, intent.country, purchaseFor(intent));
      } else {
        result = await createStripeCheckout(identity, intent.country, purchaseFor(intent));
      }
    } catch (caught) {
      if (!isCurrent(identity) || isAuthRedirectError(caught)) throw caught;
      if (stillOnEntry() && action.type === "resume" && intent.attemptId !== null && intent.sessionId !== null) {
        await refreshOwned(identity);
        if (!isCurrent(identity) || !isCurrentStripeIntent(intent)) return;
      }
      track({ name: "purchase_finished", outcome: "failed",
        kind: purchaseKind(product), period: pricePeriod(intent.price), errorCode: toPurchaseErrorCode(caught), ...presentation });
      throw caught;
    }
    if (!isCurrent(identity)) return;
    setQuote((saved) => {
      if (saved === null) return null;
      const frozen = saved.details === null ? undefined : pricedAttempts(saved.details)[0];
      const retained = result.outcome === "requote" && result.offer !== null && frozen !== undefined
        && frozen.attemptId === result.attemptId && sameReservation(frozen.offer, result.offer);
      return { ...saved, verifiedPrices: { offer: null, reservation: retained && saved.verifiedPrices.reservation } };
    });
    if (!isCurrentStripeIntent(intent)) throw new Error("The purchase choice changed. Refresh the current offer.");
    // A successful POST can commit while the user leaves. Save its exact reservation before stopping.
    if (result.outcome === "requote") {
      if (intent.attemptId === null) updateDraft(intent, { ...intent, pendingAttemptId: result.attemptId });
      if (stopOpening()) return;
      setReplacement({ intentId: intent.intentId, attemptId: result.attemptId, pendingProduct: result.pendingProduct,
        offer: result.offer, product, trialDays: null, sessionId: null });
      await refreshOwned(identity);
      return;
    }
    if (result.outcome !== "checkout" && stopOpening()) return;
    if (result.outcome !== "existing_subscription" && (result.outcome === "checkout" ? result.offer.product : result.product) !== product) {
      throw new Error("Stripe returned a different product. Review the current offer.");
    }
    if (result.outcome === "existing_access" || result.outcome === "existing_subscription") {
      await refreshOwned(identity);
      if (!isCurrent(identity)) return;
      const updated = readConfirmedEntitlementSnapshot(identity.userId);
      if (updated !== null && alreadyHasAccess(updated, product)) {
        if (intent.attemptId === null && action.type !== "resume") await finishConfirmed(identity, intent);
        if (isCurrent(identity)) setStatus("confirmed");
      } else setStatus("interrupted");
      return;
    }
    if (action.type === "resume" && (result.attemptId !== action.attempt.attemptId
      || (action.attempt.sessionId !== null && result.sessionId !== action.attempt.sessionId))) {
      // Expiry can race the POST. Keep the selection unbound until the replacement is explicitly confirmed.
      if (result.outcome === "checkout" && result.attemptId !== action.attempt.attemptId) {
        if (intent.attemptId === null) updateDraft(intent, { ...intent, pendingAttemptId: result.attemptId });
        else {
          const captureId = intent.captureId === null ? null : await cloneStylePreviewPurchase(identity.userId, intent.captureId, identity.signal);
          if (!isCurrent(identity) || !isCurrentStripeIntent(intent)) {
            if (captureId !== null) await discardStylePreviewPurchase(identity.userId, captureId);
            return;
          }
          storeStripeIntent({ ...intent, intentId: createBrowserUuidV4(), captureId, stage: "reserve",
            replacementFor: intent.attemptId, pendingAttemptId: result.attemptId,
            attemptId: null, sessionId: null, expiresAt: null, reportedReturn: null });
        }
      }
      if (stopOpening()) return;
      await refreshOwned(identity);
      if (!stopOpening()) throw new Error("The displayed Checkout expired or changed. Review the refreshed offer.");
      return;
    }
    const previous = readStripeAttempts(identity.userId).find((attempt) => attempt.attemptId === result.attemptId);
    if (previous !== undefined && (previous.product !== product || (previous.sessionId !== null && previous.sessionId !== result.sessionId))) {
      throw new Error("The saved Checkout belongs to a different product or session.");
    }
    if (result.outcome === "complete") {
      if (previous === undefined && action.type !== "resume") {
        // This payment predates this choice. It cannot inherit the new preview or analytics.
        const observed = await reconcileStripeCheckoutReturn(identity, result.attemptId, result.sessionId, product);
        if (!isCurrent(identity)) return;
        if (observed.attemptId !== result.attemptId || observed.sessionId !== result.sessionId || observed.product !== product) {
          throw new Error("Checkout return identity mismatch.");
        }
      } else {
        const owner = previous ?? intent;
        updateDraft(owner, { ...owner, attemptId: result.attemptId, sessionId: result.sessionId,
          stage: undefined, pendingAttemptId: undefined });
      }
      await refreshOwned(identity);
      return;
    }
    // A retired catalog price can still be resumed after confirming its exact frozen reservation.
    const changed = (action.type === "resume" ? !sameReservation(result.offer, action.attempt.offer) : result.requoteRequired)
      || result.offer.selectedCountry !== intent.country || !sameStripePrice(result.offer.basePrice, intent.price)
      || (result.offer.product === "premium" && ((result.trialDays === 7) !== intent.trialEligible
        || result.offer.premiumAiMonthlyMessages !== intent.premiumAiMonthlyMessages))
      || (previous !== undefined && previous.intentId !== intent.intentId)
      || Date.parse(result.expiresAt) <= Date.now();
    if (changed) {
      if (intent.attemptId === null) updateDraft(intent, { ...intent, pendingAttemptId: result.attemptId });
      if (stopOpening()) return;
      setReplacement({ intentId: intent.intentId, attemptId: result.attemptId, pendingProduct: product,
        offer: result.offer, product, trialDays: result.trialDays, sessionId: result.sessionId });
      await refreshOwned(identity);
      return;
    }
    // Until Stripe confirms the same open Session, the prior selection still owns any payment.
    const captureId = captureAfterConfirmation === null ? intent.captureId : await captureAfterConfirmation();
    if (newLook !== undefined && (!isCurrent(identity) || !isCurrentStripeIntent(intent))) {
      if (captureId !== null) await discardStylePreviewPurchase(identity.userId, captureId);
      return;
    }
    const reserved = { ...intent, attemptId: result.attemptId, sessionId: result.sessionId, captureId,
      continuation: newLook === undefined ? intent.continuation : newLook.continuation,
      expiresAt: result.expiresAt, stage: undefined, pendingAttemptId: undefined };
    updateDraft(intent, reserved);
    if (newLook !== undefined && intent.captureId !== null) await discardStylePreviewPurchase(identity.userId, intent.captureId);
    if (stopOpening()) return;
    await retirePredecessor(reserved);
    if (stopOpening() || !isCurrentStripeIntent(reserved)) return;
    setReplacement(null);
    setRetry(null);
    if (!canNavigateToStripe()) return;
    window.location.assign(result.url);
  }, [canNavigateToStripe, country, finishConfirmed, isCurrent, offer?.environment, prepareLookCapture, refreshOwned, regional.retry, updateDraft]);

  const signIn = useCallback(async (
    identity: BillingIdentity, intent: StripeIntent, stillHere: () => boolean, newCaptureId: string | null,
  ): Promise<void> => {
    const guest = guestSignInRef.current;
    const workspaceId = guest.activeWorkspace?.workspaceId;
    const prepare = prepareGuestDraft.current;
    const canSignIn = sessionRef.current?.browserGuestCapabilities?.isGuest === true && workspaceId !== undefined
      && readPendingGuestConversion() === null && prepare !== null;
    const blocked = !canNavigateToStripe();
    const release = canSignIn && !blocked ? holdCatalogChatDuringGuestSignIn(identity.userId) : null;
    if (!canSignIn || release === null) {
      if (newCaptureId !== null) await discardStylePreviewPurchase(identity.userId, newCaptureId);
      if (blocked) return;
      throw new Error("Checkout requires a verified guest workspace without a pending sign-in.");
    }
    let token: string | null = null;
    try {
      const conflict = guest.t("chatPanel.errors.currentChatDraftConflict");
      const { selection, guestChatTransfer } = await withChatSessionWarmStartLock(() => {
        if (!stillHere() || !isCurrent(identity) || prepareGuestDraft.current === null) {
          throw new DOMException("Guest Checkout was interrupted.", "AbortError");
        }
        const selection = prepare(identity.userId, workspaceId);
        const { chatDraft } = selection;
        const guestChatTransfer = chatDraft?.storage === "workspace" && chatDraft.unmarkedContentHash === undefined
          ? { draftId: chatDraft.draftId, sourceWorkspaceId: workspaceId, destinationWorkspaceId: null } : undefined;
        preserveCatalogChatForSignIn(identity.userId, workspaceId, chatDraft?.draftId, guest.t("chatPanel.errors.draftSaveFailed"));
        return { selection, guestChatTransfer };
      });
      token = storeGuestStripeCheckout({ ...intent, guestChatTransfer });
      const returnUrl = guestStripeCheckoutReturnUrl(identity.userId);
      if (returnUrl === null) throw new Error("The sign-in choice could not be saved. Retry sign-in.");
      const saved = { ...intent, checkoutAfterSignIn: token, guestChatTransfer };
      const ownsCheckout = (): boolean => !isStripeBillingInvalidated() && identity.billingGeneration === readStripeBillingGeneration()
        && isCurrentStripeIntent(saved);
      const ready = await beginGuestSignIn(identity.userId, workspaceId, guest.drainGuestWorkspace, guest.t, selection,
        { token, stillHere: () => stillHere() && ownsCheckout() });
      if (!stillHere()) {
        await resumeGuestAfterCancelledSignIn(ready);
        throw new DOMException("Guest Checkout was interrupted.", "AbortError");
      }
      const loginUrl = buildLoginUrl(returnUrl, guest.locale);
      // The conversion gate unmounts this provider after draining. Recheck the saved attempt itself.
      if (!stillHere() || !ownsCheckout() || !isReadyForGuestAuth(ready, conflict)) {
        throw new Error("The checkout owner changed. Resume the current guest conversion.");
      }
      window.location.assign(loginUrl);
    } catch (caught) {
      release();
      if (stillHere()) guest.setErrorMessage(isChatDraftStorageError(caught) ? guest.t("chatPanel.errors.draftSaveFailed")
        : caught instanceof Error ? caught.message : String(caught));
      const pending = readPendingGuestConversion();
      // Another tab can win the guest lock after this tab has acquired its local chat hold.
      if (token === null || pending?.checkoutToken !== token) {
        if (token !== null) cancelGuestStripeCheckout(identity.userId, token, () => pending === null && stillHere());
        else if (newCaptureId !== null) await discardStylePreviewPurchase(identity.userId, newCaptureId);
      }
      throw caught;
    } finally {
      release();
    }
  }, [canNavigateToStripe, isCurrent]);

  const clearSignIn = useCallback((intent: StripeIntent): string | null => {
    const cleaned = new URL(window.location.href);
    if (intent.checkoutAfterSignIn == null || cleaned.searchParams.get("premium_checkout_token") !== intent.checkoutAfterSignIn) return null;
    cleaned.search = clearStripeEntryParams(cleaned.searchParams).toString();
    void navigateRef.current({ pathname: cleaned.pathname, search: cleaned.search, hash: cleaned.hash }, { replace: true });
    return cleaned.href;
  }, []);

  const dismissCheckout = useCallback(async (intent: StripeIntent): Promise<void> => {
    if (intent.userId !== userId || !activeRef.current) return;
    try {
      await withStripeCheckoutLock(intent.userId, new AbortController().signal, async () => {
        if (!activeRef.current || isStripeBillingInvalidated() || intent.attemptId !== null) return;
        await discardIntent(intent);
        setDrafts((saved) => saved.filter((draft) => draft.intent.intentId !== intent.intentId));
        clearSignIn(intent);
      });
    } catch (caught) { report(caught); }
  }, [clearSignIn, userId]);

  const saveDraft = useCallback((intent: StripeIntent, previous: StripeIntent | null, entry: CheckoutEntry): StripeIntent => {
    const draft: StripeIntent = { ...intent, intentId: intent.intentId ?? createBrowserUuidV4(),
      stage: intent.attemptId === null ? "reserve" : undefined,
      checkoutAfterSignIn: null, guestStyleSourceUserId: undefined, guestChatTransfer: undefined };
    if (previous === null) {
      storeStripeIntent(draft);
      rememberStripeCheckoutLocale(draft);
    } else {
      updateDraft(previous, draft);
      const cleaned = clearSignIn(previous);
      if (cleaned !== null) entry.afterSignInCleanup(cleaned);
    }
    return draft;
  }, [clearSignIn, updateDraft]);

  const runCheckout = useCallback((status: "opening" | "confirming",
    operation: (identity: BillingIdentity, entry: CheckoutEntry) => Promise<void>): Promise<void> => {
    let atEntry = rememberCheckoutLocation(window.location.href);
    const workspaceId = guestSignInRef.current.activeWorkspace?.workspaceId;
    // Back can restore the same URL and history key while a request is in flight.
    let departed = false;
    const leave = (): void => { departed = true; };
    window.addEventListener("popstate", leave);
    window.addEventListener("pagehide", leave);
    const stillHere = (): boolean => !departed && atEntry() && guestSignInRef.current.activeWorkspace?.workspaceId === workspaceId;
    return runOperation(status, async (identity) => {
      if (!stillHere()) {
        setStatus("idle");
        return;
      }
      await operation(identity, {
        stillHere,
        afterSignInCleanup: (href) => { atEntry = rememberCheckoutLocation(href); },
      });
    }, stillHere).finally(() => {
      window.removeEventListener("popstate", leave);
      window.removeEventListener("pagehide", leave);
    });
  }, [runOperation]);

  const continueAfterSignIn = useCallback((token: string | null, confirm: (intent: StripeIntent | null) => void, clearEntry: () => void): Promise<void> =>
    runCheckout("confirming", async (identity, entry) => {
      const query = new URLSearchParams(window.location.search);
      const route = splitWorkspaceRoutePath(window.location.pathname);
      const workspaceId = guestSignInRef.current.activeWorkspace?.workspaceId;
      if (normalizeRoutePath(route.appPath) !== settingsSubscriptionRoute
        || (route.workspaceId !== null && route.workspaceId !== workspaceId?.toLowerCase())
        || query.get("premium") !== "checkout" || query.get("premium_checkout_token") !== token) {
        setStatus("idle");
        return;
      }
      if (sessionRef.current?.profile.email == null || details === null || country !== countryRef.current) {
        throw new Error("Refresh the signed-in offer before continuing.");
      }
      const intent = await withChatSessionWarmStartLock(() => isCurrent(identity) && entry.stillHere()
        ? readVerifiedGuestStripeCheckout(identity.userId, token) : null);
      if (!isCurrent(identity)) return;
      if (!entry.stillHere()) {
        setStatus("idle");
        return;
      }
      if (intent === null) {
        clearEntry();
        setStatus("idle");
        confirm(null);
        return;
      }
      const access = readConfirmedEntitlementSnapshot(identity.userId);
      if (access === null) throw new Error("Refresh this account's access before continuing Checkout.");
      if (alreadyHasAccess(access, intent.product)) {
        await finishConfirmed(identity, intent);
        if (isCurrent(identity)) {
          if (entry.stillHere()) clearEntry();
          setStatus("confirmed");
        }
        return;
      }
      const guestPeriod = pricePeriod(intent.price);
      if (guestPeriod !== undefined && token !== null) {
        rememberPeriod(readPeriodPreference(`${preferenceKey}:${token}`) ?? guestPeriod, token);
      }
      if (intent.stage === "apply") throw new Error("Refresh this account's access before saving the selected styles.");
      if (!canNavigateToStripe()) {
        confirm(intent);
        return;
      }
      const action = { type: "buy" } as const;
      if (intent.stage === "confirm" || !sameOffer(intent, details, country, action, null)) {
        const pending = { ...intent, intentId: intent.intentId ?? createBrowserUuidV4(), stage: "confirm" as const };
        replaceStripeIntent(intent, pending);
        setDrafts(readRecoveryDrafts(identity.userId, details, country));
        setStatus("idle");
        confirm(pending);
        return;
      }
      setStatus("opening");
      const checkoutLocale = localePreference === "auto" ? intent.locale ?? locale : localePreference;
      const draft = saveDraft({ ...intent, locale: checkoutLocale }, intent, entry);
      await openCheckout(identity, draft, action, entry.stillHere);
    }), [canNavigateToStripe, country, details, finishConfirmed, isCurrent, locale, localePreference, openCheckout, preferenceKey, rememberPeriod, runCheckout, saveDraft]);

  const chooseOffer = useCallback((action: Exclude<CheckoutAction, { type: "resume" }>, product: StripeProduct,
    continuation: PremiumContinuation | null, presentation: PaywallPresentation | null, staged: StripeIntent | null, choice?: PendingChoice): Promise<void> =>
    runCheckout("opening", async (identity, entry) => {
      if (sessionRef.current === null || country === null || country !== countryRef.current || offer === null) {
        throw new Error("Choose a country and wait for its offer before continuing.");
      }
      const price = availablePrice(offer, product, period, country, action.type, regionalQuote);
      const trialEligible = product === "premium" && isRegistered ? premiumPlan(offer, period).trialEligible : null;
      if (price === null || (product === "premium" && isRegistered && trialEligible === null)) {
        throw new Error("Refresh the selected offer before opening Checkout.");
      }
      if (staged !== null && (staged.userId !== identity.userId || !isCurrentStripeIntent(staged) || staged.attemptId !== null)) {
        throw new Error("The purchase choice changed. Reopen the current offer.");
      }
      const original = action.type === "requote"
        ? readStripeAttempts(identity.userId).find((attempt) => attempt.attemptId === action.attemptId) : undefined;
      if (action.type === "requote" && (!isRegistered || pendingProduct(details, action.attemptId) !== action.pendingProduct
        || reservation?.attemptId !== action.attemptId || (reservation.intent === null ? original !== undefined : !isCurrentStripeIntent(reservation.intent))
        || (original !== undefined && original.product !== action.pendingProduct))) {
        throw new Error("Refresh the pending Checkout before replacing it.");
      }
      if (action.type === "requote" && staged === null && choice === undefined && original?.product !== product
        && readStripeDrafts(identity.userId).some((draft) => draft.product === product && draft.stage !== "apply")) {
        await refreshOwned(identity);
        return;
      }
      if (!canNavigateToStripe()) return;
      const look = choice === "reserved" ? undefined : choice;
      const source = staged ?? original;
      const captureId = staged !== null ? staged.captureId
        : look !== undefined ? await captureLook(identity, look)
          : original?.captureId != null ? await cloneStylePreviewPurchase(identity.userId, original.captureId, identity.signal)
            : action.type === "buy" && preview !== null ? await freezeStylePreview(identity.userId, preview, identity.signal) : null;
      if (!isCurrent(identity) || !entry.stillHere() || (isRegistered && !canNavigateToStripe())) {
        if (isCurrent(identity) && !entry.stillHere()) setStatus("idle");
        if (captureId !== null && staged === null) await discardStylePreviewPurchase(identity.userId, captureId);
        return;
      }
      const intent: StripeIntent = { userId: identity.userId, intentId: staged?.intentId ?? createBrowserUuidV4(), country,
        locale: localePreference === "auto" ? source?.locale ?? locale : localePreference,
        product, price, trialEligible,
        premiumAiMonthlyMessages: product === "premium" ? offer.premiumAiMonthlyMessages : undefined,
        presentation: source === undefined ? presentation : source.presentation, captureId,
        continuation: look === undefined ? source?.continuation ?? continuation : look.continuation,
        replacementFor: action.type === "requote" ? action.attemptId : undefined,
        attemptId: null, sessionId: null, expiresAt: null, reportedReturn: null };
      if (!isRegistered) return signIn(identity, intent, entry.stillHere, staged === null ? captureId : null);
      await openCheckout(identity, saveDraft(intent, staged, entry), action, entry.stillHere);
    }), [canNavigateToStripe, captureLook, country, details, isCurrent, isRegistered, locale, localePreference, offer, openCheckout, period, preview, refreshOwned, regionalQuote, reservation, runCheckout, saveDraft, signIn]);

  const purchase = useCallback((continuation: PremiumContinuation | null, presentation: PaywallPresentation | null, product?: StripeProduct) =>
    chooseOffer({ type: "buy" }, product ?? "premium", continuation, presentation, restored), [chooseOffer, restored]);

  const retryCheckout = retry === null || error === null || (retry.intent.product === "premium"
    && retry.action.type !== "resume" && pricePeriod(retry.intent.price) !== period) ? null : {
    product: retry.intent.product, action: retry.action.type, intent: retry.intent,
    preview: retry.preview, run: () => runCheckout("confirming", async (identity, entry) => {
    const { intent, action } = retry;
    if (!isRegistered || identity.userId !== intent.userId || intent.intentId === null || !isCurrentStripeIntent(intent)
      || (action.type !== "resume" && (offer === null || countryRef.current !== country || !sameOffer(intent, offer, country, action, regionalQuote)))) {
      await refreshOwned(identity);
      return;
    }
    setStatus("opening");
    await openCheckout(identity, intent, action, entry.stillHere);
  }) };

  const checkTrial = useCallback((attempt: StripePendingCheckout) => runOperation("confirming", async (identity) => {
    if (!isRegistered || attempt.offer.product !== "premium") return;
    setQuote(invalidateOffer);
    const current = await loadOwnedDetails(identity);
    if (current === null) return;
    setDrafts(readRecoveryDrafts(identity.userId, current, country));
    if (attempt.trialDays === undefined && hasExactReservation(current, attempt)) {
      throw new Error(`Premium reservation ${attempt.attemptId} is missing trialDays. Check the trial and payment terms again.`);
    }
    setStatus(hasPendingCheckout(current) ? "delayed" : "idle");
  }), [country, isRegistered, loadOwnedDetails, runOperation]);

  const resume = useCallback((attempt: StripePendingCheckout, staged: StripeIntent | null, choice?: PendingChoice): Promise<void> =>
    runCheckout("opening", async (identity, entry) => {
      if (!isRegistered || details === null || !hasExactReservation(details, attempt) || reservation?.attemptId !== attempt.attemptId) {
        await refreshOwned(identity);
        return;
      }
      const { product, basePrice, selectedCountry } = attempt.offer;
      const matching = readStripeAttempts(identity.userId).filter((saved) => referencesReservation(saved, attempt));
      if (matching.length > 1) throw new Error("More than one saved Checkout matches this reservation. Refresh its status.");
      const previous = matching.at(0);
      if ((reservation.intent === null ? previous !== undefined : !isCurrentStripeIntent(reservation.intent))
        || (previous !== undefined && staged !== null)) {
        throw new Error("The selected Checkout no longer matches the saved attempt.");
      }
      if (staged !== null && (staged.userId !== identity.userId || !canRecoverReservation(staged, attempt) || !isCurrentStripeIntent(staged))) {
        throw new Error("The interrupted purchase changed. Refresh and confirm the current selection.");
      }
      if (choice === undefined && staged === null && previous === undefined && readStripeDrafts(identity.userId).some((draft) => canRecoverReservation(draft, attempt))) {
        // The server does not echo the browser's intent ID. Only the explicit preview and price confirmation can pair them.
        await refreshOwned(identity);
        return;
      }
      if (!canNavigateToStripe()) return;
      const look = choice === "reserved" ? undefined : choice;
      const source = previous ?? staged;
      const trialEligible = product === "styles" ? null : reservation.trialEligible;
      if (product === "premium" && trialEligible === null) throw new Error("Check the reserved trial terms before resuming Checkout.");
      const newDraft = look !== undefined && previous === undefined;
      const captureId = newDraft ? await captureLook(identity, look) : source?.captureId ?? null;
      if (!isCurrent(identity) || !entry.stillHere() || !canNavigateToStripe()) {
        if (isCurrent(identity) && !entry.stillHere()) setStatus("idle");
        if (newDraft && captureId !== null) await discardStylePreviewPurchase(identity.userId, captureId);
        return;
      }
      const intent: StripeIntent = { userId: identity.userId, reportedReturn: null, ...source, intentId: source?.intentId ?? createBrowserUuidV4(),
        captureId, continuation: newDraft ? look.continuation : source?.continuation ?? null,
        presentation: source === null ? activePresentation : source.presentation,
        country: selectedCountry, product,
        locale: localePreference === "auto" ? source?.locale ?? locale : localePreference,
        // Persist the confirmed pair before sync or a lost POST can make this reservation disappear.
        premiumAiMonthlyMessages: attempt.offer.product === "premium" ? attempt.offer.premiumAiMonthlyMessages : undefined,
        price: basePrice, trialEligible, attemptId: attempt.sessionId === null ? previous?.attemptId ?? null : attempt.attemptId,
        sessionId: attempt.sessionId, expiresAt: attempt.expiresAt,
        pendingAttemptId: attempt.sessionId === null && previous === undefined ? attempt.attemptId : undefined };
      const saved = saveDraft(intent, source, entry);
      const reserved = readReservedSelection(identity.userId, details);
      setQuote((quote) => quote === null ? null : { ...quote, reserved });
      await openCheckout(identity, saved, { type: "resume", attempt, newLook: newDraft ? undefined : look }, entry.stillHere);
    }), [activePresentation, canNavigateToStripe, captureLook, country, details, isCurrent, isRegistered, locale, localePreference, openCheckout, refreshOwned, reservation, runCheckout, saveDraft]);

  const resumeCheckout = useCallback((attempt: StripePendingCheckout, choice?: PendingChoice) => resume(attempt, null, choice), [resume]);

  const requote = useCallback((attemptId: string, product?: StripeProduct, choice?: PendingChoice): Promise<void> => {
    const pending = pendingProduct(details, attemptId);
    if (pending === undefined) return refresh();
    const requested = product ?? pending;
    const look = choice === "reserved" ? undefined : choice;
    return chooseOffer({ type: "requote", attemptId, pendingProduct: pending }, requested, look?.continuation ?? null,
      activePresentation, look === undefined ? null : restored, choice);
  }, [activePresentation, chooseOffer, details, refresh, restored]);

  const recoveries: ReadonlyArray<CheckoutRecovery> = details === null || (hasPendingCheckout(details) && reservation === null) ? [] : drafts.flatMap(({ intent, action, preview }) => {
    if ((action.type === "resume" && (reservation?.intent !== null || !hasExactReservation(details, action.attempt)))
      || (action.type === "requote" && pendingProduct(details, action.attemptId) !== action.pendingProduct)
      || (action.type === "buy" && hasPendingCheckout(details))) return [];
    const attempt = action.type === "resume" ? action.attempt : null;
    const price = action.type === "resume" ? action.attempt.offer.basePrice
      : availablePrice(details, intent.product, period, country, action.type, regionalQuote);
    if (price === null) return [];
    if (action.type === "requote") {
      const original = pricedAttempts(details).find((item) => item.attemptId === action.attemptId);
      if (!needsRequote(original?.offer ?? null, intent.product, price, country, details)) return [];
    }
    const trialEligible = intent.product === "styles" ? null
      : attempt !== null ? reservation?.trialEligible ?? null : premiumPlan(details, period).trialEligible;
    if (intent.product === "premium" && trialEligible === null) return [];
    const premiumAiMonthlyMessages = attempt?.offer.product === "premium"
      ? attempt.offer.premiumAiMonthlyMessages : details.premiumAiMonthlyMessages;
    return [{ intent, action, preview, price, country: attempt === null ? country : attempt.offer.selectedCountry, trialEligible, premiumAiMonthlyMessages }];
  });

  function confirmRecovery({ intent, action }: CheckoutRecovery): Promise<void> {
    return action.type === "resume" ? resume(action.attempt, intent)
      : chooseOffer(action, intent.product, intent.continuation, intent.presentation, intent);
  }

  const manage = useCallback((identityId: string): Promise<void> => runOperation("loading", async (identity) => {
    if (!canNavigateToStripe()) return;
    const result = await createStripePortal(identity, identityId);
    if (!isCurrent(identity) || !canNavigateToStripe()) return;
    track({ name: "subscription_management_opened", destination: "stripe_portal" });
    window.location.assign(result.url);
  }), [canNavigateToStripe, isCurrent, runOperation]);

  useEffect(() => {
    activeRef.current = true;
    generationRef.current = readEntitlementIdentityGeneration();
    if (isSessionVerified && userId !== null) activateVerifiedStripeBillingSession({ userId, csrfToken });
    const resetBilling = (): void => {
      operationRef.current?.abort();
      operationRef.current = null;
      setQuote(null);
      setReplacement(null);
      setDrafts([]);
      setRetry(null);
      setError(null);
      setStatus("idle");
      setBusy(false);
    };
    const unsubscribe = subscribeToEntitlement(() => {
      if (generationRef.current !== readEntitlementIdentityGeneration()) resetBilling();
    });
    const unsubscribeInvalidation = subscribeToStripeBillingInvalidation(resetBilling);
    if (accountChanged) resetBilling();
    if (canLoad) {
      setQuote(invalidateOffer);
      void runOperation("loading", async (identity) => {
        const saved = readStripeIntent(identity.userId);
        if (!restoredCountryRef.current) {
          restoredCountryRef.current = true;
          if (saved?.checkoutAfterSignIn != null && saved.country != null && saved.country !== country
            && readPricingCountry(new URLSearchParams(window.location.search)) === null) {
            regional.restore(saved.country);
            return;
          }
        }
        if (isRegistered && (window.location.pathname.endsWith(settingsSubscriptionRoute) || hasStripeRecovery(identity.userId))) {
          await refreshOwned(identity);
        } else {
          const next = await loadStripeOffer(identity, country);
          if (isCurrent(identity)) { setQuote({ country, verifiedPrices: allPricesVerified, offer: next, details: null }); setStatus("idle"); }
        }
      });
    }
    return (): void => {
      activeRef.current = false;
      operationRef.current?.abort();
      operationRef.current = null;
      unsubscribe();
      unsubscribeInvalidation();
    };
  }, [accountChanged, canLoad, country, csrfToken, isCurrent, isRegistered, isSessionVerified, refreshOwned, runOperation, userId]);

  useEffect(() => {
    if (!isRegistered || userId === null) return;
    const recover = (): void => {
      if (document.visibilityState === "visible" && hasStripeRecovery(userId)) void refresh();
    };
    window.addEventListener("pageshow", recover);
    document.addEventListener("visibilitychange", recover);
    return () => {
      window.removeEventListener("pageshow", recover);
      document.removeEventListener("visibilitychange", recover);
    };
  }, [isRegistered, refresh, userId]);

  const offerPending = canLoad && !isStripeBillingInvalidated() && offer === null && error === null;
  return { offer, period, selectPeriod, details, error, accountChanged, beginAccountCheck, offerPending, status, busy, regional,
    verifiedPrices: quote?.country === country ? quote.verifiedPrices : noPricesVerified,
    selection: null, replacement, requote, reservation, checkTrial,
    prepareGuestDraft, canLeaveChat, recoveries, confirmRecovery, dismissCheckout, retryCheckout, resumeCheckout,
    refresh, resumePremiumContinuation, continueAfterSignIn, purchase, manage };
}
