import { createBrowserUuidV4 } from "../browserUuid";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { reviewPromptConfig } from "../../../backend/src/reviewPrompts/reviewPromptConfig";
import { track, type AnalyticsPaywallEntryPoint } from "../analytics";
import { useAppData } from "../appData";
import type { PaywallState, ReviewPaywallTrigger } from "../apiContracts/paywallState";
import type { StripeProduct } from "../apiContracts/stripeBilling";
import { buildProgressDateContext } from "../progress/progressDates";
import { isKnownFreeEntitlement } from "./reviewPaywall/schedule";
import { useReviewPaywallState } from "./reviewPaywall/useReviewPaywallState";
import type { AiUsageStatus } from "../types";
import type { EntitlementSnapshot } from "../types/entitlement";
import { readEntitlementSnapshot, useEntitlementSnapshot } from "./entitlementStore";
import { useRegionalCountry, type RegionalCountry } from "./regionalCountry";
import { PremiumOffer } from "./PremiumOffer";
import { canOfferPremium, useStylePreview } from "./styleSettings";
import { changedStyleSettings, type StylePreview } from "./stylePreview";
import { StripeBillingContext, useAccountStripeBilling } from "./useStripeBilling";
import { canCollectPaywallAnalytics, isSamePremiumContinuation, isStripeBillingInvalidated, paywallContentVersion,
  readStripeBillingGeneration, subscribeToStripeBillingInvalidation, type PaywallPresentation, type PremiumContinuation, type StripeIntent } from "./stripeIntent";

export type PremiumRequest = Readonly<{ product?: StripeProduct; preview?: StylePreview | null }> & (
  | Readonly<{ reason: "offer"; isTestPreview?: true; entryPoint: AnalyticsPaywallEntryPoint | null; presentation?: PaywallPresentation | null;
    reviewTrigger?: ReviewPaywallTrigger; continuation?: PremiumContinuation | null; restoredIntent?: StripeIntent | null;
    onPriceVisible?: (presentationId: string) => void }>
  | Readonly<{ reason: "ai-limit"; isTestPreview?: true; entryPoint: AnalyticsPaywallEntryPoint | null; aiUsage: AiUsageStatus | null }>
  | Readonly<{
    reason: "feature";
    entryPoint: AnalyticsPaywallEntryPoint;
    requiredRank: number;
    continuation: PremiumContinuation | null;
    onResult: (result: "granted" | "dismissed") => void;
  }>);

type Presentation = Readonly<{ userId: string; billingGeneration: number; request: PremiumRequest; analytics: PaywallPresentation | null; functionalPresentationId: string; revision: number }>;
type PremiumPresenter = (request: PremiumRequest) => "granted" | "presented" | "unavailable";
const PremiumContext = createContext<PremiumPresenter | null>(null);
type ReviewPaywallPresenter = Readonly<{
  readState: () => PaywallState | null;
  isPresented: boolean;
  isBusy: () => boolean;
  present: (trigger: ReviewPaywallTrigger) => boolean;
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

export function PremiumProvider(props: Readonly<{ children: ReactNode }>): ReactElement {
  const userId = useAppData().session?.userId ?? null;
  const regional = useRegionalCountry();
  return <PremiumSession key={userId} regional={regional} {...props} />;
}

function PremiumSession(props: Readonly<{ children: ReactNode; regional: RegionalCountry }>): ReactElement {
  const { session } = useAppData();
  const userId = session?.userId ?? null;
  const billingGeneration = readStripeBillingGeneration();
  const entitlement = useEntitlementSnapshot(userId);
  const { active, expired } = useStylePreview();
  const [presentation, setPresentation] = useState<Presentation | null>(null);
  const pendingRef = useRef<Presentation | null>(null);
  const shownRef = useRef<Presentation | null>(null);
  const mountedRef = useRef<Presentation | null>(null);
  const pricedRef = useRef<Presentation | null>(null);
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
    if (pricedRef.current === current) pricedRef.current = updated;
    pendingRef.current = updated;
    setPresentation(updated);
  }, []);
  const request = presentation?.request;
  const billing = useAccountStripeBilling(consumePendingOfferContinuation, updateRestoredIntent, props.regional, request?.preview ?? null,
    request?.reason === "offer" ? request.restoredIntent ?? null : null);
  const displayedOfferType = billing.offer?.checkoutAvailable === true && billing.offer.basePrice !== null
    && billing.offer.trialEligible !== null && canOfferPremium(entitlement)
    ? billing.offer.trialEligible ? "free_trial" : "standard" : undefined;
  const paywallState = useReviewPaywallState();
  const billingBusyRef = useRef(billing.busy);
  billingBusyRef.current = billing.busy;

  const dismiss = useCallback((): void => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    setPresentation(null);
    if (pending?.userId === currentUserIdRef.current && pending.billingGeneration === readStripeBillingGeneration() && pending?.request.reason === "feature") {
      pending.request.onResult("dismissed");
    }
  }, []);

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
    const functionalPresentationId = supplied?.presentationId ?? createBrowserUuidV4();
    const analytics = isPreview || request.entryPoint === null || !canCollectPaywallAnalytics() ? null
      : supplied ?? { presentationId: functionalPresentationId, entryPoint: request.entryPoint, contentVersion: paywallContentVersion };
    if (keep && analytics !== null) {
      track({ name: "style_preview_keep_requested", previewId: selection.previewId, presentationId: analytics.presentationId });
    }
    revisionRef.current += 1;
    const next = { userId, billingGeneration, request: { ...request, product, preview }, analytics, functionalPresentationId, revision: revisionRef.current };
    shownRef.current = null;
    pendingRef.current = next;
    setPresentation(next);
    return request.reason === "offer" && !isPreview && hasPremiumAccess(entitlement, 20)
      && (product === "styles" || !canOfferPremium(entitlement)) ? "granted" : "presented";
  }, [active, billingGeneration, dismiss, entitlement, expired, userId]);

  function reportVisible(): void {
    const pending = pendingRef.current;
    if (pending === null || mountedRef.current !== pending || pricedRef.current !== pending || shownRef.current === pending
      || document.visibilityState !== "visible"
      || pending.userId !== currentUserIdRef.current || !canOfferPremium(entitlement) || billing.regional.country === null
      || pending.billingGeneration !== readStripeBillingGeneration() || isStripeBillingInvalidated()) return;
    if (pending.request.reason !== "feature" && pending.request.isTestPreview === true) return;
    shownRef.current = pending;
    const now = new Date();
    const { today: localDate, timeZone } = buildProgressDateContext(now);
    const reviewTrigger = pending.request.reason === "offer" ? pending.request.reviewTrigger ?? null : null;
    if (pending.request.entryPoint !== null) {
      if (pending.request.reason === "offer") pending.request.onPriceVisible?.(pending.functionalPresentationId);
      paywallState.recordVisible({ presentationId: pending.functionalPresentationId, shownAt: now.toISOString(),
        localDate, timeZone, reviewTrigger });
    }
    if (pending.analytics === null || !canCollectPaywallAnalytics()) return;
    if (pending.request.reason === "offer" && pending.request.presentation != null
      && (pending.request.restoredIntent != null || (pending.request.entryPoint !== "app_open" && pending.request.entryPoint !== "chat_result"))) return;
    track({ name: "paywall_shown", ...pending.analytics, localDate, timeZone,
      ...(reviewTrigger === null ? {} : { reviewTrigger, reviewPromptConfigVersion: reviewPromptConfig.version }),
      accountKind: session?.profile.email === null ? "guest" : "registered",
      ...(pending.request.product === "styles" || displayedOfferType === undefined ? {} : { offerType: displayedOfferType }) });
  }

  useEffect(() => {
    if (presentation === null || shownRef.current === presentation) return;
    reportVisible();
    document.addEventListener("visibilitychange", reportVisible);
    return () => document.removeEventListener("visibilitychange", reportVisible);
  }, [presentation, entitlement, billing.offer, billing.regional.quote, billing.regional.country]);

  const isReviewPaywallBusy = useCallback((): boolean => pendingRef.current !== null || billingBusyRef.current
    || isStripeBillingInvalidated() || document.querySelector("dialog[open]") !== null, []);

  const presentReviewPaywall = useCallback((reviewTrigger: ReviewPaywallTrigger): boolean => {
    if (isReviewPaywallBusy() || !isKnownFreeEntitlement(readEntitlementSnapshot(userId))) return false;
    return present({ reason: "offer", entryPoint: "review", reviewTrigger }) === "presented";
  }, [isReviewPaywallBusy, present, userId]);

  function reportChoice(outcome: "free" | StripeProduct | "dismissed"): void {
    const pending = pendingRef.current;
    if (pending?.analytics !== null && pending?.analytics !== undefined && shownRef.current === pending
      && pending.userId === currentUserIdRef.current && pending.billingGeneration === readStripeBillingGeneration()
      && canCollectPaywallAnalytics()) {
      track({ name: "paywall_choice", ...pending.analytics, outcome,
        ...(outcome === "styles" || displayedOfferType === undefined ? {} : { offerType: displayedOfferType }) });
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
    if (pending?.request.reason === "offer" && pending.request.isTestPreview !== true && pending.request.reviewTrigger !== undefined && !isKnownFreeEntitlement(entitlement)) {
      pendingRef.current = null;
      setPresentation(null);
      return;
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
  }, [billing.resumePremiumContinuation, entitlement, presentation, userId]);

  const testPreview = request?.reason !== "feature" && request?.isTestPreview === true;
  const allowsProduct = (product: StripeProduct): boolean => !testPreview && (request?.reason !== "ai-limit" || product === "premium");
  return (
    <StripeBillingContext.Provider value={billing}>
      <PremiumContext.Provider value={present}>
        <ReviewPaywallContext.Provider value={{ readState: paywallState.readState, isPresented: presentation !== null, isBusy: isReviewPaywallBusy, present: presentReviewPaywall }}>
          {props.children}
        </ReviewPaywallContext.Provider>
        {presentation !== null && presentation.userId === userId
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
              setPriceVisible: (visible) => {
                if (pendingRef.current !== presentation) return;
                pricedRef.current = visible ? presentation : null;
                if (visible) reportVisible();
              },
              choose: async (product) => {
                if (pendingRef.current !== presentation || billing.busy || !allowsProduct(product)) return;
                reportChoice(product);
                const continuation = presentation.request.reason === "ai-limit" ? null : presentation.request.continuation ?? null;
                await billing.purchase(continuation, presentation.analytics, product);
              },
            } }}>
            <PremiumOffer key={presentation.revision} request={presentation.request} entitlement={entitlement}
              presentation={presentation.analytics} onVisible={() => { mountedRef.current = presentation; reportVisible(); }}
              onDismiss={() => reportChoice("dismissed")} onContinueFree={() => reportChoice("free")} onChoosePremium={() => reportChoice("premium")} />
          </StripeBillingContext.Provider>
        ) : null}
      </PremiumContext.Provider>
    </StripeBillingContext.Provider>
  );
}
