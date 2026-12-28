import { createBrowserUuidV4 } from "../browserUuid";
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { reviewPromptConfig } from "../../../backend/src/reviewPrompts/reviewPromptConfig";
import { track, type AnalyticsEvent, type AnalyticsPaywallEntryPoint } from "../analytics";
import { isAnalyticsConsentBannerVisible, subscribeToAnalyticsConsent } from "../analytics/consent";
import { getCachedSessionAccountId, getCachedSessionAuthKind } from "../api/transport/transport";
import { useAppData } from "../appData";
import type { ReviewPaywallTrigger } from "../apiContracts/paywallState";
import type { PremiumPeriod, StripeProduct } from "../apiContracts/stripeBilling";
import { buildProgressDateContext } from "../progress/progressDates";
import { appOpenAnalytics, type AppOpenBlocker } from "./reviewPaywall/appOpenAnalytics";
import { canShowAutomaticPaywall, isKnownFreeEntitlement } from "./reviewPaywall/schedule";
import { useReviewPaywallState, type PaywallReservation, type PaywallStateAccess } from "./reviewPaywall/useReviewPaywallState";
import type { AiUsageStatus } from "../types";
import type { EntitlementSnapshot } from "../types/entitlement";
import { useEntitlementSnapshot } from "./entitlementStore";
import { useRegionalCountry, type RegionalCountry } from "./regionalCountry";
import { PremiumOffer } from "./PremiumOffer";
import { isStripeOfferLoading } from "./StripeOfferContent";
import { periodPrice, stripeOfferPrices } from "./StripePeriods";
import { canOfferPremium, useStylePreview } from "./styleSettings";
import { changedStyleSettings, type StylePreview } from "./stylePreview";
import { hasPendingCheckout, StripeBillingContext, useAccountStripeBilling, type DisplayedStripePrice } from "./useStripeBilling";
import { canCollectPaywallAnalytics, isSamePremiumContinuation, isStripeBillingInvalidated, paywallContentVersion,
  readStripeBillingGeneration, subscribeToStripeBillingInvalidation, type PaywallPresentation, type PremiumContinuation, type StripeIntent } from "./stripeIntent";

type AppOpenClaim = PaywallReservation & Readonly<{ tryAttach: () => boolean }>;

export type PremiumRequest = Readonly<{
  product?: StripeProduct;
  preview?: StylePreview | null;
  chatDraftTab?: "current" | "other";
}> & (
  | Readonly<{ reason: "offer"; isTestPreview?: true; entryPoint: AnalyticsPaywallEntryPoint | null; presentation?: PaywallPresentation | null;
    settingsPresentationId?: string;
    reviewTrigger?: ReviewPaywallTrigger; continuation?: PremiumContinuation | null; restoredIntent?: StripeIntent | null;
    appOpenClaim?: AppOpenClaim; onPriceVisible?: (presentationId: string) => void }>
  | Readonly<{ reason: "ai-limit"; isTestPreview?: true; entryPoint: AnalyticsPaywallEntryPoint | null; aiUsage: AiUsageStatus | null }>
  | Readonly<{
    reason: "feature";
    entryPoint: AnalyticsPaywallEntryPoint;
    requiredRank: number;
    continuation: PremiumContinuation | null;
    onResult: (result: "granted" | "dismissed") => void;
  }>);

type Presentation = Readonly<{
  userId: string;
  billingGeneration: number;
  request: PremiumRequest;
  analytics: PaywallPresentation | null;
  functionalPresentationId: string;
  revision: number;
  onOpened: (() => void) | null;
}>;
type PremiumPresenter = (request: PremiumRequest) => "granted" | "presented" | "unavailable";
const PremiumContext = createContext<PremiumPresenter | null>(null);
type ReviewPaywallPresenter = Readonly<{
  reserve: PaywallStateAccess["reserve"];
  appOpenStatus: "loading" | "ready" | "unavailable";
  appOpenBlocker: AppOpenBlocker;
  premiumAiMonthlyMessages: number | null;
  isPresented: boolean;
  isTestOfferPreviewOpen: boolean;
  setTestOfferPreviewOpen: (open: boolean) => void;
  isBusy: () => boolean;
  hasConsentPrompt: boolean;
  presentAppOpen: (claim: AppOpenClaim) => boolean;
  recordRecoveryPrice: (entryPoint: "subscription_settings" | "guest_return", price: DisplayedStripePrice) => boolean;
  confirmHint: (claim: PaywallReservation, createdCardCount: number) => boolean;
}>;
const ReviewPaywallContext = createContext<ReviewPaywallPresenter | null>(null);

export function useReviewPaywallPresenter(): ReviewPaywallPresenter | null {
  return useContext(ReviewPaywallContext);
}

export function hasPremiumAccess(entitlement: EntitlementSnapshot | null, requiredRank: number): boolean {
  return entitlement !== null && entitlement.status !== "none" && entitlement.tierRank >= requiredRank;
}

export function usePremiumPresenter(): PremiumPresenter | null {
  return useContext(PremiumContext);
}

export function createSettingsPremiumOffer(): PremiumRequest {
  const presentationId = createBrowserUuidV4();
  const entryPoint = "subscription_settings";
  if (canCollectPaywallAnalytics()) {
    track({ name: "premium_settings_tapped", screen: "settings", entryPoint, presentationId, contentVersion: paywallContentVersion });
  }
  return { reason: "offer", entryPoint, product: "premium", settingsPresentationId: presentationId };
}

export function PremiumProvider(props: Readonly<{ children: ReactNode }>): ReactElement {
  const userId = useAppData().session?.userId ?? null;
  const regional = useRegionalCountry();
  return <PremiumSession key={userId} regional={regional} {...props} />;
}

function offerMetadata(price: DisplayedStripePrice | undefined): Readonly<{ offerType?: "free_trial" | "standard" }> {
  if (price?.product !== "premium" || price.trialEligible == null) return {};
  return { offerType: price.trialEligible ? "free_trial" : "standard" };
}

function shownMetadata(price: DisplayedStripePrice | undefined) {
  if (price?.product !== "premium") return {};
  const { period, monthlyPriceMicros, annualPriceMicros, priceCurrency } = price;
  return { period, monthlyPriceMicros, annualPriceMicros, priceCurrency, ...offerMetadata(price) };
}

// A return URL can carry any original entry point. Match live claims before a visible price consumes them.
function paywallOpenedEvent(
  request: PremiumRequest, analytics: PaywallPresentation | null, confirmedHint: PaywallPresentation | null,
): AnalyticsEvent | null {
  if (analytics === null || request.entryPoint !== analytics.entryPoint
    || (request.reason === "offer" && (request.restoredIntent != null || request.reviewTrigger !== undefined))) return null;
  const { entryPoint, presentationId, contentVersion } = analytics;
  switch (entryPoint) {
    case "subscription_settings":
      return request.reason === "offer" && request.settingsPresentationId === presentationId
        ? { name: "paywall_opened", screen: "settings", entryPoint, presentationId, contentVersion } : null;
    case "app_open":
      if (request.reason !== "offer" || request.appOpenClaim?.presentation !== analytics) return null;
      break;
    case "chat_result":
      if (request.reason !== "offer" || confirmedHint !== analytics) return null;
      break;
    case "ai_limit":
      if (request.reason !== "ai-limit" && (request.reason !== "offer" || request.presentation != null)) return null;
      break;
    case "guest_return":
    case "review":
    case "ai_low_balance":
      return null;
    default:
      if (request.reason !== "feature") return null;
  }
  return { name: "paywall_opened", entryPoint, presentationId, contentVersion };
}

function PremiumSession(props: Readonly<{ children: ReactNode; regional: RegionalCountry }>): ReactElement {
  const { session, isSessionVerified } = useAppData();
  const userId = session?.userId ?? null;
  const billingGeneration = readStripeBillingGeneration();
  const entitlement = useEntitlementSnapshot(userId);
  const { active, expired } = useStylePreview();
  const [isTestOfferPreviewOpen, setTestOfferPreviewOpen] = useState(false);
  const [presentation, setPresentation] = useState<Presentation | null>(null);
  const pendingRef = useRef<Presentation | null>(null);
  const openedIdRef = useRef<string | null>(null);
  const shownRef = useRef<Presentation | null>(null);
  const confirmedHintRef = useRef<PaywallPresentation | null>(null);
  const mountedRef = useRef<Presentation | null>(null);
  const pricedRef = useRef<Readonly<{ presentation: Presentation; price: DisplayedStripePrice | undefined }> | null>(null);
  const revisionRef = useRef(0);
  const currentUserIdRef = useRef(userId);
  currentUserIdRef.current = userId;

  const consumePendingOfferContinuation = useCallback((continuation: PremiumContinuation): void => {
    const pending = pendingRef.current;
    if (pending === null || pending.userId !== currentUserIdRef.current
      || pending.billingGeneration !== readStripeBillingGeneration()
      || pending.request.reason !== "offer" || !isSamePremiumContinuation(pending.request.continuation ?? null, continuation)) return;
    pendingRef.current = null;
    setPresentation(null);
  }, []);
  const updateRestoredIntent = useCallback((previous: StripeIntent, next: StripeIntent): void => {
    const current = pendingRef.current;
    if (previous.intentId === null || current?.request.reason !== "offer" || current.userId !== previous.userId
      || current.request.restoredIntent?.intentId !== previous.intentId) return;
    const updated = { ...current, request: { ...current.request, product: next.product, restoredIntent: next } };
    // This is the same visible offer, even when its draft moved out of the sign-in slot.
    if (shownRef.current === current) shownRef.current = updated;
    if (mountedRef.current === current) mountedRef.current = updated;
    if (pricedRef.current?.presentation === current) pricedRef.current = { ...pricedRef.current, presentation: updated };
    pendingRef.current = updated;
    setPresentation(updated);
  }, []);
  const request = presentation?.request;
  const billing = useAccountStripeBilling(consumePendingOfferContinuation, updateRestoredIntent, props.regional, request?.preview ?? null,
    request?.reason === "offer" ? request.restoredIntent ?? null : null, presentation?.analytics ?? null);
  const paywallState = useReviewPaywallState();
  const hasConsentPrompt = useSyncExternalStore(subscribeToAnalyticsConsent, isAnalyticsConsentBannerVisible);
  const registered = session !== null && session.profile.email !== null && session.browserGuestCapabilities?.isGuest !== true;
  const automaticAccess = isSessionVerified && !billing.accountChanged && registered && canShowAutomaticPaywall(entitlement);
  const prices = stripeOfferPrices(billing, "account");
  const appOpenStatus = isStripeOfferLoading(billing) || billing.busy ? "loading"
    : automaticAccess && billing.error === null && !hasPendingCheckout(billing.details ?? billing.offer)
      && (prices.premium !== null || prices.styles !== null
        || periodPrice(billing, billing.period === "annual" ? "monthly" : "annual", "account") !== null) ? "ready" : "unavailable";
  function unavailableReason(): AppOpenBlocker {
    if (billing.accountChanged || isStripeBillingInvalidated()) return "interrupted";
    if (!isSessionVerified || session === null) return "not_ready";
    if (!registered || (entitlement !== null && !automaticAccess)) return "access";
    if (billing.error !== null) return "price";
    if (hasPendingCheckout(billing.details ?? billing.offer)) return "other_prompt";
    if (billing.regional.error !== null || billing.offer?.premiumPriceUnavailable
      || billing.offer?.styles?.salesUnavailableReason === "price_unavailable") return "price";
    return "not_ready";
  }
  const appOpenBlocker = appOpenStatus === "unavailable" ? unavailableReason() : "not_ready";
  const appOpenClaimStatus = useCallback((claim: AppOpenClaim): ReviewPaywallPresenter["appOpenStatus"] =>
    claim.isValid() ? appOpenStatus : "unavailable", [appOpenStatus]);
  const appOpenClaim = request?.reason === "offer" ? request.appOpenClaim : undefined;
  const billingBusyRef = useRef(billing.busy);
  billingBusyRef.current = billing.busy;

  const dismiss = useCallback((): void => {
    const pending = pendingRef.current;
    if (pending?.request.reason === "offer") pending.request.appOpenClaim?.release();
    pendingRef.current = null;
    setPresentation(null);
    if (pending?.userId === currentUserIdRef.current && pending.billingGeneration === readStripeBillingGeneration() && pending?.request.reason === "feature") {
      pending.request.onResult("dismissed");
    }
  }, []);

  useEffect(() => {
    if (appOpenClaim === undefined) return;
    const skipUnpriced = (event?: Event): void => {
      const current = pendingRef.current;
      if (current?.request.reason === "offer" && current.request.appOpenClaim === appOpenClaim && shownRef.current !== current) {
        appOpenAnalytics.finish(event === undefined ? "expired" : "interrupted");
        dismiss();
      }
    };
    const expiry = window.setTimeout(skipUnpriced, Math.max(0, appOpenClaim.expiresAt - Date.now()));
    // Queue the interruption before analytics flushes its final batch.
    window.addEventListener("pagehide", skipUnpriced, true);
    document.addEventListener("visibilitychange", skipUnpriced, true);
    return () => {
      window.clearTimeout(expiry);
      window.removeEventListener("pagehide", skipUnpriced, true);
      document.removeEventListener("visibilitychange", skipUnpriced, true);
      appOpenClaim.release();
    };
  }, [appOpenClaim, dismiss]);

  const present = useCallback((request: PremiumRequest): "granted" | "presented" | "unavailable" => {
    if (isStripeBillingInvalidated() || billingGeneration !== readStripeBillingGeneration() || userId === null || userId !== currentUserIdRef.current) {
      return "unavailable";
    }
    dismiss();
    if (request.reason === "feature" && hasPremiumAccess(entitlement, request.requiredRank)) {
      request.onResult("granted");
      return "granted";
    }
    const isPreview = request.reason !== "feature" && request.isTestPreview === true;
    const selection = active ?? expired;
    const keep = request.reason === "feature" && request.requiredRank === 20 && request.continuation === null
      && selection !== null && changedStyleSettings(selection).some((field) => field === request.entryPoint);
    const product = request.reason === "ai-limit" ? "premium" : keep ? "styles" : request.product ?? "premium";
    const preview = keep ? selection : request.preview
      ?? (request.reason === "ai-limit" || (request.reason === "offer" && request.restoredIntent == null) ? active : null);
    const supplied = request.reason === "offer" ? request.presentation : null;
    const functionalPresentationId = supplied?.presentationId
      ?? (request.reason === "offer" ? request.settingsPresentationId : undefined) ?? createBrowserUuidV4();
    const analytics = isPreview || request.entryPoint === null || !canCollectPaywallAnalytics() ? null
      : supplied ?? { presentationId: functionalPresentationId, entryPoint: request.entryPoint, contentVersion: paywallContentVersion };
    if (keep && analytics !== null) {
      track({ name: "style_preview_keep_requested", previewId: selection.previewId, presentationId: analytics.presentationId });
    }
    const opening = paywallOpenedEvent(request, analytics, confirmedHintRef.current);
    const onOpened = opening === null ? null : (): void => {
      if (pendingRef.current?.analytics !== analytics || openedIdRef.current === functionalPresentationId
        || billingGeneration !== readStripeBillingGeneration() || isStripeBillingInvalidated()) return;
      openedIdRef.current = functionalPresentationId;
      if (canCollectPaywallAnalytics()) track(opening);
    };
    revisionRef.current += 1;
    const next = { userId, billingGeneration, request: { ...request, product, preview }, analytics,
      functionalPresentationId, revision: revisionRef.current, onOpened };
    shownRef.current = null;
    pendingRef.current = next;
    setPresentation(next);
    return request.reason === "offer" && !isPreview && hasPremiumAccess(entitlement, 20)
      && (product === "styles" || !canOfferPremium(entitlement)) ? "granted" : "presented";
  }, [active, billingGeneration, dismiss, entitlement, expired, userId]);

  function beforeOpen(): boolean {
    if (appOpenClaim === undefined) return true;
    if (pendingRef.current !== presentation) return false;
    if (mountedRef.current === presentation || (appOpenClaim.tryAttach() && appOpenClaimStatus(appOpenClaim) === "ready")) return true;
    appOpenAnalytics.finish(appOpenBlocker);
    dismiss();
    return false;
  }

  function recordRecoveryPrice(entryPoint: "subscription_settings" | "guest_return", price: DisplayedStripePrice): boolean {
    if (pendingRef.current !== null || document.visibilityState !== "visible" || !isSessionVerified || session?.profile.email == null
      || billing.accountChanged || billingGeneration !== readStripeBillingGeneration() || isStripeBillingInvalidated()
      || getCachedSessionAuthKind() !== "registered" || getCachedSessionAccountId() !== (session.canonicalAccountId ?? session.userId)
      || !canOfferPremium(entitlement)) return false;
    const presentationId = createBrowserUuidV4();
    const now = new Date();
    const { today: localDate, timeZone } = buildProgressDateContext(now);
    paywallState.recordVisible({ presentationId, shownAt: now.toISOString(), localDate, timeZone, reviewTrigger: null });
    if (canCollectPaywallAnalytics()) {
      track({ name: "paywall_shown", presentationId, entryPoint, contentVersion: paywallContentVersion,
        localDate, timeZone, accountKind: "registered", ...shownMetadata(price) });
    }
    return true;
  }

  function reportVisible(): void {
    const pending = pendingRef.current;
    if (pending === null || mountedRef.current !== pending || pricedRef.current?.presentation !== pending || shownRef.current === pending
      || document.visibilityState !== "visible"
      || !isSessionVerified || billing.accountChanged || pending.userId !== currentUserIdRef.current || !canOfferPremium(entitlement)
      || (billing.regional.country === null && billing.reservation === null)
      || pending.billingGeneration !== readStripeBillingGeneration() || isStripeBillingInvalidated()) return;
    if (pending.request.reason !== "feature" && pending.request.isTestPreview === true) return;
    const claim = pending.request.reason === "offer" ? pending.request.appOpenClaim : undefined;
    if (claim !== undefined) {
      const status = appOpenClaimStatus(claim);
      if (status !== "ready") {
        // An attached dialog can refresh before its first price scrolls into view.
        pricedRef.current = null;
        if (status === "unavailable") {
          appOpenAnalytics.finish(appOpenBlocker);
          dismiss();
        }
        return;
      }
    }
    shownRef.current = pending;
    if (claim !== undefined) appOpenAnalytics.shown();
    const now = new Date();
    const { today: localDate, timeZone } = buildProgressDateContext(now);
    const reviewTrigger = pending.request.reason === "offer" ? pending.request.reviewTrigger ?? null : null;
    if (pending.request.entryPoint !== null) {
      if (pending.request.reason === "offer") pending.request.onPriceVisible?.(pending.functionalPresentationId);
      paywallState.recordVisible({ presentationId: pending.functionalPresentationId, shownAt: now.toISOString(),
        localDate, timeZone, reviewTrigger: claim === undefined ? reviewTrigger : "app_open" });
    }
    if (pending.request.reason === "offer" && pending.request.presentation != null && claim === undefined) {
      // A return can carry the same entry point as the original hint or launch.
      if (pending.request.restoredIntent != null || pending.request.presentation !== confirmedHintRef.current) return;
      confirmedHintRef.current = null;
    }
    if (pending.analytics === null || !canCollectPaywallAnalytics()) return;
    track({ name: "paywall_shown", ...pending.analytics, localDate, timeZone,
      ...(reviewTrigger === null ? {} : { reviewTrigger, reviewPromptConfigVersion: reviewPromptConfig.version }),
      accountKind: session?.profile.email === null ? "guest" : "registered",
      ...shownMetadata(pricedRef.current.price) });
  }

  useEffect(() => {
    if (presentation === null || shownRef.current === presentation) return;
    reportVisible();
    document.addEventListener("visibilitychange", reportVisible);
    return () => document.removeEventListener("visibilitychange", reportVisible);
  }, [presentation, entitlement, billing.offer, billing.regional.quote, billing.regional.country, appOpenClaimStatus]);

  const isReviewPaywallBusy = useCallback((): boolean => pendingRef.current !== null || billingBusyRef.current
    || isStripeBillingInvalidated() || document.querySelector('dialog[open], [aria-modal="true"]') !== null, []);

  const presentAppOpen = useCallback((claim: AppOpenClaim): boolean => {
    if (isReviewPaywallBusy()) {
      appOpenAnalytics.finish(isStripeBillingInvalidated() ? "interrupted" : "other_prompt");
      return false;
    }
    if (appOpenClaimStatus(claim) !== "ready" || claim.presentation.entryPoint !== "app_open") return false;
    return present({ reason: "offer", entryPoint: "app_open", presentation: claim.presentation,
      appOpenClaim: claim, onPriceVisible: claim.confirm }) === "presented";
  }, [appOpenClaimStatus, isReviewPaywallBusy, present]);

  const confirmHint = useCallback((claim: PaywallReservation, createdCardCount: number): boolean => {
    if (isReviewPaywallBusy() || !claim.isValid() || claim.presentation.entryPoint !== "chat_result") return false;
    const { presentationId, contentVersion } = claim.presentation;
    claim.confirm();
    confirmedHintRef.current = claim.presentation;
    const now = new Date();
    const { today: localDate, timeZone } = buildProgressDateContext(now);
    paywallState.recordVisible({ presentationId, shownAt: now.toISOString(), localDate, timeZone, reviewTrigger: "chat_result" });
    if (canCollectPaywallAnalytics()) track({ name: "paywall_hint_shown", presentationId, contentVersion, createdCardCount });
    return true;
  }, [isReviewPaywallBusy, paywallState.recordVisible]);

  function reportChoice(outcome: "free" | StripeProduct | "dismissed", trialEligible?: boolean | null, period?: PremiumPeriod): void {
    const pending = pendingRef.current;
    if (pending?.analytics !== null && pending?.analytics !== undefined && shownRef.current === pending
      && pending.userId === currentUserIdRef.current && pending.billingGeneration === readStripeBillingGeneration()
      && canCollectPaywallAnalytics()) {
      const price = outcome === "styles" || outcome === "premium" ? { product: outcome, trialEligible: trialEligible ?? null }
        : pricedRef.current?.presentation === pending ? pricedRef.current.price : undefined;
      track({ name: "paywall_choice", ...pending.analytics, outcome, period, ...offerMetadata(price) });
    }
    if (outcome === "dismissed" || outcome === "free") {
      if (pending?.request.reason === "offer" && pending.request.restoredIntent != null) {
        void billing.dismissCheckout(pending.request.restoredIntent);
      }
      dismiss();
    }
  }

  useEffect(() => subscribeToStripeBillingInvalidation(() => {
    pendingRef.current = null;
    setPresentation(null);
  }), []);

  useEffect(() => {
    const pending = pendingRef.current;
    if (pending !== null && (pending.userId !== userId || isStripeBillingInvalidated() || pending.billingGeneration !== readStripeBillingGeneration())) {
      pendingRef.current = null;
      setPresentation(null);
      return;
    }
    if (pending?.request.reason === "offer" && pending.request.isTestPreview !== true) {
      const claim = pending.request.appOpenClaim;
      if ((pending.request.reviewTrigger !== undefined && !isKnownFreeEntitlement(entitlement))
        || (claim !== undefined && (!automaticAccess || (shownRef.current !== pending && appOpenClaimStatus(claim) === "unavailable")))) {
        if (claim !== undefined) appOpenAnalytics.finish(unavailableReason());
        dismiss();
        return;
      }
    }
    if (pending?.request.reason === "offer" && pending.request.isTestPreview !== true && hasPremiumAccess(entitlement, 20)
      && (pending.request.product === "styles" || !canOfferPremium(entitlement))) {
      pendingRef.current = null;
      setPresentation(null);
      if (pending.request.restoredIntent == null && pending.request.continuation != null) {
        billing.resumePremiumContinuation(pending.request.continuation);
      }
      return;
    }
    if (pending?.request.reason === "feature" && hasPremiumAccess(entitlement, pending.request.requiredRank)) {
      // Consume before invoking the continuation, including when effects replay in StrictMode.
      pendingRef.current = null;
      setPresentation(null);
      pending.request.onResult("granted");
    }
  }, [appOpenClaimStatus, automaticAccess, billing.resumePremiumContinuation, dismiss, entitlement, hasConsentPrompt, presentation, session?.canonicalAccountId, userId]);

  const testPreview = request?.reason !== "feature" && request?.isTestPreview === true;
  const allowsProduct = (product: StripeProduct): boolean => !testPreview && (product === "premium"
    || (request?.reason !== "ai-limit" && request?.entryPoint !== "ai_limit" && request?.entryPoint !== "ai_low_balance"));
  const continuation = request?.reason === "ai-limit" ? null : request?.continuation ?? null;
  async function confirmChoice(product: StripeProduct, trialEligible: boolean | null, period: PremiumPeriod | undefined, run: () => Promise<void>): Promise<void> {
    if (presentation === null || pendingRef.current !== presentation || billing.busy || !allowsProduct(product)) return;
    reportChoice(product, trialEligible, period);
    await run();
  }
  return (
    <StripeBillingContext.Provider value={billing}>
      <PremiumContext.Provider value={present}>
        <ReviewPaywallContext.Provider value={{
          reserve: paywallState.reserve, isPresented: presentation !== null, isBusy: isReviewPaywallBusy,
          isTestOfferPreviewOpen, setTestOfferPreviewOpen,
          appOpenStatus, appOpenBlocker,
          premiumAiMonthlyMessages: automaticAccess && !billing.busy && billing.offer?.premiumAiMonthlyMessages != null
            && billing.offer.premiumAiMonthlyMessages > 0 ? billing.offer.premiumAiMonthlyMessages : null,
          hasConsentPrompt, presentAppOpen, confirmHint, recordRecoveryPrice,
        }}>
          {props.children}
        </ReviewPaywallContext.Provider>
        {presentation !== null && presentation.userId === userId && (appOpenClaim === undefined || automaticAccess)
          && (presentation.request.reason !== "offer" || presentation.request.isTestPreview === true || ((!hasPremiumAccess(entitlement, 20)
            || (presentation.request.product === "premium" && canOfferPremium(entitlement)))
            && (presentation.request.reviewTrigger === undefined || isKnownFreeEntitlement(entitlement)))) ? (
          <StripeBillingContext.Provider value={{ ...billing,
            purchase: async (continuation, analytics, product = "premium") => {
              if (allowsProduct(product)) await billing.purchase(continuation, analytics, product);
            },
            recoveries: billing.recoveries.filter(({ intent }) => allowsProduct(intent.product)),
            retryCheckout: billing.retryCheckout !== null && allowsProduct(billing.retryCheckout.product) ? billing.retryCheckout : null,
            selection: testPreview ? null : {
              product: presentation.request.product ?? "premium",
              setPriceVisible: (visible, price) => {
                if (pendingRef.current !== presentation) return;
                pricedRef.current = visible && price !== undefined && allowsProduct(price.product) ? { presentation, price } : null;
                if (visible) reportVisible();
              },
              currentLook: request?.preview == null && continuation === null ? null : { preview: request?.preview ?? null, continuation },
              confirm: confirmChoice,
              choose: (product, trialEligible) => confirmChoice(product, trialEligible ?? null, product === "premium" ? billing.period : undefined,
                () => billing.purchase(continuation, presentation.analytics, product)),
            } }}>
            <PremiumOffer key={presentation.revision} request={presentation.request} entitlement={entitlement}
              onOpened={presentation.onOpened} beforeOpen={beforeOpen} onVisible={() => { mountedRef.current = presentation; reportVisible(); }}
              onDismiss={() => reportChoice("dismissed")} onContinueFree={() => reportChoice("free")} />
          </StripeBillingContext.Provider>
        ) : null}
      </PremiumContext.Provider>
    </StripeBillingContext.Provider>
  );
}
