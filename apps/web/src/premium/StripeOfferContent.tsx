import { useEffect, useRef, useState, type ReactElement } from "react";
import { Link } from "react-router";
import type { StripeProduct } from "../apiContracts/stripeBilling";
import { useAppData } from "../appData";
import { useI18n } from "../i18n";
import { settingsSubscriptionRoute } from "../routes";
import { useWorkspacePath } from "../useWorkspacePath";
import { ExampleCard } from "./ExampleCard";
import type { PremiumRequest } from "./PremiumProvider";
import { PriceCountry } from "./PriceCountry";
import { OfferSignIn, selectedStyleChanges, StripeBillingFeedback, StyleSelection } from "./StripeBillingFeedback";
import { formatStripePrice, StripeAmount, StripeLegal, StripePriceTerms } from "./StripeSubscriptions";
import { periodPrice, periodTrial, PeriodTotal, StripePeriods, stripeOfferPrices } from "./StripePeriods";
import { premiumPlan, premiumTermsChanged } from "./stripePlans";
import { hasPendingCheckout, useStripeBilling, type StripeBilling } from "./useStripeBilling";
import { useStripePriceVisibility } from "./useStripePriceVisibility";

type StripeOfferContentProps = Readonly<{
  request: PremiumRequest;
  product: StripeProduct;
  heading: ReactElement;
  chat?: Readonly<{ usage: ReactElement; alternatives: ReactElement }>;
  onSwitch?: (product: StripeProduct) => void;
  refreshUsage?: () => void;
  onDismiss: () => void;
}>;

export function isStripeOfferLoading({ offerPending, regional }: StripeBilling): boolean {
  return offerPending || (regional.country === null && regional.loading);
}

export function StripeOfferContent({ request, product, heading, chat, onSwitch, onDismiss, refreshUsage }: StripeOfferContentProps): ReactElement {
  const { t, formatNumber, formatPluralMessage, messages, locale } = useI18n();
  const { session, activeWorkspace, isSessionVerified } = useAppData();
  const workspacePath = useWorkspacePath();
  const billing = useStripeBilling();
  const { offer, details, selection, regional } = billing;
  const content = useRef<HTMLElement | null>(null);
  const purchasePending = useRef(false);
  const [countryOpen, setCountryOpen] = useState(false);
  const [previewMessage, setPreviewMessage] = useState(false);
  const preview = request.reason !== "feature" && request.isTestPreview === true;
  const countryDisabled = preview || (billing.busy && billing.status !== "loading");
  const guest = !preview && session?.profile.email === null;
  const ai = chat !== undefined;
  const styles = product === "styles";
  const alternative = styles ? "premium" : "styles";
  const restoring = request.reason === "offer" ? request.restoredIntent : null;
  const continuation = request.reason === "ai-limit" ? null : request.continuation ?? null;
  const changes = selectedStyleChanges(request.preview ?? null, continuation);
  const pending = hasPendingCheckout(details ?? offer);
  const needsDetails = pending || (offer?.checkoutUnavailableReason === "existing_subscription"
    && offer.styles?.salesUnavailableReason === "checkout_pending");
  const pendingStyles = ai && details !== null && (details.pendingStylesCheckouts.length > 0
    || details.unpricedPendingCheckouts.some((attempt) => attempt.product === "styles"));
  const retry = billing.retryCheckout?.product === product;
  const recovering = !preview && (retry || billing.recoveries.some(({ intent }) => intent.product === product)
    || hasPendingCheckout(details));
  const audience = preview ? "preview" : guest ? "guest" : "account";
  const prices = stripeOfferPrices(billing, audience);
  const plan = premiumPlan(offer, billing.period);
  const bothPeriods = offer?.annualOffer !== undefined;
  const missingPeriod = bothPeriods && (periodPrice(billing, "annual", audience) === null || periodPrice(billing, "monthly", audience) === null);
  const price = prices[product] === null ? null : formatStripePrice(prices[product], formatNumber);
  const alternativePrice = prices[alternative] === null ? null : formatStripePrice(prices[alternative], formatNumber);
  const reason = styles ? offer?.styles?.salesUnavailableReason : plan.reason;
  const trial = periodTrial(billing, billing.period, audience);
  const trialEligible = styles ? null : trial;
  const loading = isStripeOfferLoading(billing);
  const canPurchase = (preview || isSessionVerified) && !billing.busy && !loading && price !== null && (preview || selection !== null);
  const guestPurchase = guest && !preview && !recovering && selection !== null && price !== null;
  const restoreBySignIn = guestPurchase && activeWorkspace !== null;
  const needsRetry = billing.error !== null || regional.error !== null || price === null || missingPeriod;
  const limit = offer?.premiumAiMonthlyMessages;

  useEffect(() => {
    if (!preview && needsDetails && !guest && isSessionVerified && !billing.busy && details === null && billing.error === null) {
      void billing.refresh();
    }
  }, [preview, needsDetails, guest, isSessionVerified, billing.busy, details, billing.error, billing.refresh]);

  useStripePriceVisibility(content, product, ai, preview || countryOpen ? undefined : selection?.setPriceVisible);

  function chooseProduct(): void {
    if (purchasePending.current || !canPurchase) return;
    if (preview) { setPreviewMessage(true); return; }
    if (selection === null) return;
    purchasePending.current = true;
    void selection.choose(product, trialEligible).finally(() => { purchasePending.current = false; });
  }

  function refresh(): void {
    if (billing.busy) return;
    refreshUsage?.();
    regional.retry();
    void billing.refresh();
  }

  const returnQuery = new URLSearchParams({ locale });
  if (regional.country !== null) returnQuery.set("pricing_country", regional.country);
  if (styles) returnQuery.set("offer", "styles");
  else if (bothPeriods) returnQuery.set("premiumPeriod", billing.period);
  const showAlternative = onSwitch !== undefined && (styles || (offer?.styles?.salesUnavailableReason !== "already_owned"
    && (offer === null || offer.styles !== null || request.product === "styles")));
  return <section ref={content} className="premium-offer" data-testid="stripe-offer">
    <div className="premium-intro">
      {ai || recovering ? null : styles || changes !== null
        ? <ExampleCard isTestPreview={preview} changes={changes} />
        : <img className="premium-art" src="/premium-orange.svg" alt="" width="310" height="150" />}
      {ai ? <svg className="premium-chat-icon" aria-hidden="true" viewBox="0 0 24 24">
        <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2Z M8 9h8 M8 13h5" />
      </svg> : null}
      {heading}
      {styles && !recovering ? <p className="premium-benefits">
        {t("themeSettings.title")} · {t("accentColorSettings.title")} · {t("reviewAnimationsSettings.title")} · {t("aiChatSuggestionsSettings.title")}
      </p> : null}
      {!recovering && !styles ? <div className="premium-benefits">
        {limit == null ? null : <p>{formatPluralMessage(limit, messages.paywall.premiumMessages)}</p>}
        {onSwitch === undefined ? null : <p>{t("paywall.stylesIncluded")}</p>}
      </div> : null}
      {!ai && !recovering && changes !== null ? <StyleSelection preview={request.preview ?? null} continuation={continuation} /> : null}
      {chat?.usage}
    </div>
    <div className="premium-checkout">
      {!preview ? <StripeBillingFeedback product={product} allowPurchase={!pendingStyles} allowStyles={onSwitch !== undefined}
        renderStyleExample={!ai ? (changes) => <ExampleCard changes={changes} /> : undefined}
        restoredIntent={restoring} onDismiss={onDismiss} /> : null}
      {!preview && pendingStyles && billing.status !== "delayed" ? <p role="status">{t("stripe.checkout.delayed")}</p> : null}
      {recovering ? null : <section className="premium-plan premium-purchase" aria-live="polite"
        data-selected-period={!styles && bothPeriods ? billing.period : undefined}>
        {premiumTermsChanged(restoring ?? null, prices[product], regional.country, guest || styles ? trialEligible : plan.trialEligible, limit)
          ? <p role="status" data-testid="stripe-offer-changed">{t("paywall.offerChanged")}</p> : null}
        {styles || !bothPeriods ? null : <StripePeriods audience={audience} onChange={() => setPreviewMessage(false)} />}
        {price !== null ? <StripePriceTerms product={product} price={price} trialEligible={trialEligible}
          quote={prices[product]} showHeading={styles || !bothPeriods} />
          : styles || !bothPeriods ? <strong>{t(styles ? "paywall.lifetimeStyles" : "stripe.offer.title")}</strong> : null}
        {guest && price !== null ? <p>{t("stripe.offer.guestExplanation")}</p> : null}
        {loading || price !== null ? (
          <button type="button" className="premium-plan-button premium-paid-button"
            disabled={!canPurchase} aria-busy={loading || billing.status === "opening"}
            data-testid={loading ? "premium-purchase-loading" : styles ? "stripe-buy-styles" : "premium-purchase"} onClick={chooseProduct}>
            {loading || price === null ? t("common.loading")
              : billing.status === "opening" ? t(guestPurchase ? "common.loading" : "stripe.checkout.opening")
              : guestPurchase ? t("paywall.signInAndContinue")
              : !styles && trialEligible === null ? t("common.continue")
              : trialEligible ? t("paywall.startTrial") : <span><StripeAmount product={product} quote={prices[product]} price={price} trialEligible={trialEligible}>
                {t(styles ? "paywall.buyStyles" : "paywall.subscribe", { price })}
              </StripeAmount></span>}
          </button>
        ) : <p data-testid="premium-purchase-unavailable" role="status">
          {t(regional.country === null ? "stripe.offer.chooseCountry" : reason === "checkout_pending" ? "stripe.checkout.delayed"
            : reason === "existing_subscription" ? "stripe.portal.headline" : reason === "already_owned" ? "paywall.stylesPurchased" : "common.unavailable")}
        </p>}
        {previewMessage ? <p role="status" data-testid="premium-preview-message">{t("premium.previewNoPurchase")}</p> : null}
      </section>}
      {showAlternative ? (
        <button type="button" className="premium-plan-button premium-free-button" data-testid="premium-switch-product"
          data-selected-period={styles && bothPeriods ? billing.period : undefined}
          disabled={billing.busy && billing.status !== "loading"} onClick={() => { setPreviewMessage(false); onSwitch(alternative); }}>
          <span>{styles ? <>{t("premium.offer")} · {t("paywall.stylesIncluded")}</> : t("paywall.stylesOnly")}</span>
          {styles && bothPeriods && !pending && !loading ? (["annual", "monthly"] as const).map((period) => (
            <strong key={period}><PeriodTotal period={period} quote={periodPrice(billing, period, audience)}
              trial={periodTrial(billing, period, audience)} /></strong>
          )) : alternativePrice !== null ? <strong><StripeAmount product={alternative} quote={prices[alternative]}
            price={alternativePrice} trialEligible={styles ? trial : null}>
            {styles ? t("stripe.offer.price", { price: alternativePrice }) : alternativePrice}
          </StripeAmount></strong> : loading || recovering || pending ? null : <span>{t("common.unavailable")}</span>}
        </button>
      ) : null}
      {chat?.alternatives}
    </div>
    <footer className="premium-footer">
      <p>{t("stripe.checkout.restoreAccess")}</p>
      <div className="premium-utilities" inert={billing.busy && billing.status === "opening"}>
        <button type="button" className="ghost-btn" data-testid="premium-country" aria-haspopup="dialog"
          disabled={countryDisabled} onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            setCountryOpen(true);
          }}>{t(regional.country === null ? "stripe.offer.chooseCountry" : "stripe.offer.changeCountry")}</button>
        {!restoreBySignIn || needsRetry ? <button type="button" className="ghost-btn" data-testid="premium-refresh" disabled={preview || !isSessionVerified}
          aria-disabled={billing.busy} aria-busy={billing.busy} onClick={refresh}>{t(needsRetry ? "common.retry" : "stripe.subscription.refresh")}</button> : null}
        {preview || activeWorkspace === null || (guest && billing.busy) ? null : guest ? (
          <OfferSignIn label={t(restoreBySignIn ? "stripe.subscription.refresh" : "guest.signIn")} returnPath={`${settingsSubscriptionRoute}?${returnQuery}`} onDismiss={onDismiss} />
        ) : <Link className="ghost-btn" to={workspacePath(settingsSubscriptionRoute)}
          onClick={onDismiss} data-testid="premium-subscription-settings">{t("premium.subscription")}</Link>}
      </div>
      <StripeLegal isTestPreview={preview || undefined} />
    </footer>
    {countryOpen ? <PriceCountry disabled={countryDisabled} onClose={() => setCountryOpen(false)} /> : null}
  </section>;
}
