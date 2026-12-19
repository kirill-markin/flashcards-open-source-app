import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { Link } from "react-router";
import type { StripeProduct } from "../apiContracts/stripeBilling";
import { useAppData } from "../appData";
import { useI18n } from "../i18n";
import { settingsSubscriptionRoute } from "../routes";
import { defaultAccentColor, defaultAppTheme } from "../types/account";
import { useWorkspacePath } from "../useWorkspacePath";
import { displayedAccentColor } from "./accentColor";
import type { PremiumRequest } from "./PremiumProvider";
import { pricingCountryCodes } from "./regionalCountry";
import { currentStripePrice, OfferSignIn, selectedStyleChanges, StripeBillingFeedback, StyleSelection } from "./StripeBillingFeedback";
import { formatStripePrice, StripeAmount, StripeLegal, StripePriceTerms } from "./StripeSubscriptions";
import type { StylePreview } from "./stylePreview";
import type { StripeIntent } from "./stripeIntent";
import { hasPendingCheckout, useStripeBilling, type StripeBilling } from "./useStripeBilling";

type StripeOfferContentProps = Readonly<{
  request: PremiumRequest;
  product: StripeProduct;
  onSwitch?: (product: StripeProduct) => void;
  refreshUsage?: () => void;
  onDismiss: () => void;
}>;

function ExampleCard({ changes }: Readonly<{ changes: StylePreview["changes"] | null }>): ReactElement {
  const { t } = useI18n();
  const showRating = changes?.review_animations === false;
  const showComposer = changes?.ai_chat_suggestions === false;
  const showCard = !showComposer || showRating || changes?.theme !== undefined || changes?.accent_color !== undefined;
  const color = changes?.accent_color ?? defaultAccentColor;
  const theme = changes === null ? undefined : changes.theme ?? defaultAppTheme;
  const style = changes === null ? undefined : {
    "--example-dark": color,
    "--example-light": displayedAccentColor(color, "light"),
  } as CSSProperties;
  return <div className="premium-example" data-example-theme={theme} style={style} data-testid="premium-example">
    {showCard ? <div className="premium-example-card">
      <svg aria-hidden="true" viewBox="0 0 64 64" fill="none" stroke="currentColor" strokeWidth="1.5">
        <circle cx="32" cy="32" r="11" fill="currentColor" />
        <circle cx="32" cy="32" r="21" opacity=".65" />
        <circle cx="32" cy="32" r="30" opacity=".3" />
        <circle cx="47" cy="17" r="4" fill="currentColor" />
      </svg>
      <div><p>{t("paywall.exampleFront")}</p><strong>{t("paywall.exampleBack")}</strong></div>
    </div> : null}
    {showRating ? <div className="premium-example-ratings" data-testid="premium-example-rating">
      <span>{t("reviewScreen.ratings.again")}</span><span>{t("reviewScreen.ratings.hard")}</span>
      <span className="premium-example-rated">✓ {t("reviewScreen.ratings.good")}</span><span>{t("reviewScreen.ratings.easy")}</span>
    </div> : null}
    {showComposer ? <div className="premium-example-composer" data-testid="premium-example-composer">
      <span>{t("chatPanel.composerPlaceholder")}</span>
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        <path d="M12 19V5m-6 6 6-6 6 6" />
      </svg>
    </div> : null}
  </div>;
}

function PriceCountry(): ReactElement {
  const { t, locale } = useI18n();
  const { regional, busy, status } = useStripeBilling();
  const countries = useMemo(() => {
    const names = new Intl.DisplayNames([locale], { type: "region" });
    const collator = new Intl.Collator(locale);
    return pricingCountryCodes.map((code) => ({ code, name: names.of(code) ?? code }))
      .sort((left, right) => collator.compare(left.name, right.name));
  }, [locale]);
  return <label className="premium-country" data-testid="premium-country">
    <span>{t(regional.country === null ? "stripe.offer.chooseCountry" : "stripe.offer.changeCountry")}</span>
    <select className="settings-input" data-testid="premium-country-select" value={regional.country ?? ""}
      disabled={busy && status !== "loading"} onChange={(event) => regional.select(event.target.value)}>
      <option value="" disabled>{t("stripe.offer.chooseCountry")}</option>
      {countries.map((entry) => <option key={entry.code} value={entry.code}>{entry.name}</option>)}
    </select>
  </label>;
}

export function isStripeOfferLoading({ offerPending, regional }: StripeBilling): boolean {
  return offerPending || (regional.country === null && regional.loading);
}

export function stripeOfferPrices(billing: StripeBilling, audience: "account" | "guest" | "preview"): Readonly<Record<StripeProduct, StripeIntent["price"]>> {
  const { offer } = billing;
  const premium = offer?.checkoutAvailable === true && (audience === "guest" || offer.trialEligible !== null);
  return {
    premium: audience === "preview" || premium ? currentStripePrice(billing, "premium") : null,
    styles: audience === "preview" || offer?.styles?.salesAvailable === true ? currentStripePrice(billing, "styles") : null,
  };
}

export function StripeOfferContent({ request, product, onSwitch, onDismiss, refreshUsage }: StripeOfferContentProps): ReactElement {
  const { t, formatNumber, formatPluralMessage, messages } = useI18n();
  const { session, activeWorkspace, isSessionVerified } = useAppData();
  const workspacePath = useWorkspacePath();
  const billing = useStripeBilling();
  const { offer, details, selection, regional } = billing;
  const content = useRef<HTMLElement | null>(null);
  const purchasePending = useRef(false);
  const [previewMessage, setPreviewMessage] = useState(false);
  const preview = request.reason !== "feature" && request.isTestPreview === true;
  const guest = session?.profile.email === null;
  const ai = request.reason === "ai-limit" || request.entryPoint === "ai_limit" || request.entryPoint === "ai_low_balance";
  const styles = product === "styles";
  const alternative = styles ? "premium" : "styles";
  const restoring = request.reason === "offer" ? request.restoredIntent : null;
  const continuation = request.reason === "ai-limit" ? null : request.continuation ?? null;
  const hasStyleSelection = request.preview != null || continuation !== null;
  const pending = hasPendingCheckout(details ?? offer);
  const retry = billing.retryCheckout?.product === product;
  const recovering = !preview && (retry || billing.recoveries.some(({ intent }) => intent.product === product)
    || (details !== null && details.pendingCheckouts.length + details.pendingStylesCheckouts.length + details.unpricedPendingCheckouts.length > 0));
  const prices = stripeOfferPrices(billing, preview ? "preview" : guest ? "guest" : "account");
  const price = prices[product] === null ? null : formatStripePrice(prices[product], formatNumber);
  const alternativePrice = prices[alternative] === null ? null : formatStripePrice(prices[alternative], formatNumber);
  const reason = styles ? offer?.styles?.salesUnavailableReason : offer?.checkoutUnavailableReason;
  const trialEligible = styles || guest ? null : offer?.trialEligible ?? null;
  const loading = isStripeOfferLoading(billing);
  const canPurchase = isSessionVerified && !billing.busy && !loading && price !== null && (preview || selection !== null);
  const limit = offer?.premiumAiMonthlyMessages;

  useEffect(() => {
    if (!preview && pending && !guest && isSessionVerified && !billing.busy && details === null && billing.error === null) {
      void billing.refresh();
    }
  }, [preview, pending, guest, isSessionVerified, billing.busy, details, billing.error, billing.refresh]);

  // A quote can arrive below the fold. Observe the actual amounts, including those in action labels.
  useLayoutEffect(() => {
    const root = content.current;
    if (selection === null || root === null) return;
    const visible = new Set<Element>();
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (!active) return;
      for (const entry of entries) {
        if (root.contains(entry.target) && entry.isIntersecting && entry.intersectionRatio >= 1) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      const amounts = [...visible];
      const selected = amounts.filter((node) => node.getAttribute("data-paywall-price") === product);
      const amount = selected.find((node) => node.hasAttribute("data-paywall-trial")) ?? selected[0] ?? amounts[0];
      if (amount === undefined || document.visibilityState !== "visible" || root.closest("dialog[open]") === null) {
        selection.setPriceVisible(false);
        return;
      }
      const displayedProduct = amount.getAttribute("data-paywall-price") === "styles" ? "styles" : "premium";
      const trial = amount.getAttribute("data-paywall-trial");
      selection.setPriceVisible(true, {
        product: displayedProduct,
        trialEligible: product === "premium" && displayedProduct === product && (trial === "true" || trial === "false")
          ? trial === "true" : null,
      });
    }, { threshold: 1 });
    function observe(): void {
      observer.disconnect();
      visible.clear();
      selection?.setPriceVisible(false);
      if (document.visibilityState === "visible") root?.querySelectorAll("[data-paywall-price]").forEach((node) => observer.observe(node));
    }
    const updates = new MutationObserver(observe);
    updates.observe(root, { subtree: true, childList: true, characterData: true,
      attributeFilter: ["data-paywall-price", "data-paywall-trial"] });
    observe();
    document.addEventListener("visibilitychange", observe);
    return () => {
      active = false;
      updates.disconnect();
      observer.disconnect();
      document.removeEventListener("visibilitychange", observe);
      selection.setPriceVisible(false);
    };
  }, [selection, product, recovering]);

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

  const showAlternative = onSwitch !== undefined && (styles || (offer?.styles?.salesUnavailableReason !== "already_owned"
    && (offer === null || offer.styles !== null || request.product === "styles")));
  return <section ref={content} className="premium-offer" data-testid="stripe-offer">
    {!ai && !recovering ? <>
      <ExampleCard changes={selectedStyleChanges(request.preview ?? null, continuation)} />
      {hasStyleSelection ? <StyleSelection preview={request.preview ?? null} continuation={continuation} /> : null}
    </> : null}
    {!styles && !recovering ? <ul className="premium-benefits">
      {limit == null ? null : <li>{formatPluralMessage(limit, messages.paywall.premiumMessages)}</li>}
      {onSwitch === undefined ? null : <li>{t("paywall.stylesIncluded")}</li>}
    </ul> : null}
    {!preview ? <StripeBillingFeedback product={product} allowStyles={onSwitch !== undefined}
      renderStyleExample={!ai && hasStyleSelection ? (changes) => <ExampleCard changes={changes} /> : undefined}
      restoredIntent={restoring} onDismiss={onDismiss} /> : null}
    {recovering ? null : <section className="premium-plan" aria-live="polite">
      {price === null ? <strong>{t(styles ? "paywall.lifetimeStyles" : "stripe.offer.title")}</strong> : (
        <StripePriceTerms product={product} price={price} trialEligible={trialEligible} />
      )}
      {guest && price !== null ? <p>{t("stripe.offer.guestExplanation")}</p> : null}
      {loading || price !== null ? (
        <button type="button" className="premium-plan-button premium-paid-button"
          disabled={!canPurchase} aria-busy={loading || billing.status === "opening"}
          data-testid={loading ? "premium-purchase-loading" : styles ? "stripe-buy-styles" : "premium-purchase"} onClick={chooseProduct}>
          {loading || price === null ? t("common.loading") : billing.status === "opening" ? t("stripe.checkout.opening")
            : trialEligible ? t("paywall.startTrial") : <span><StripeAmount product={product} price={price} trialEligible={trialEligible}>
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
        disabled={billing.busy && billing.status !== "loading"} onClick={() => onSwitch(alternative)}>
        <span>{t(styles ? "paywall.stylesIncluded" : "paywall.stylesOnly")}</span>
        {alternativePrice !== null ? <strong><StripeAmount product={alternative} price={alternativePrice}>
          {styles ? t("stripe.offer.price", { price: alternativePrice }) : alternativePrice}
        </StripeAmount></strong> : loading || recovering || pending ? null : <span>{t("common.unavailable")}</span>}
      </button>
    ) : null}
    <footer className="premium-footer">
      <PriceCountry />
      <p>{t("stripe.checkout.restoreAccess")}</p>
      <div className="premium-utilities" inert={billing.busy && billing.status === "opening"}>
        <button type="button" className="ghost-btn" data-testid="premium-refresh" disabled={preview || !isSessionVerified}
          aria-disabled={billing.busy} aria-busy={billing.busy} onClick={refresh}>{t(billing.error !== null || regional.error !== null || price === null ? "common.retry" : "stripe.subscription.refresh")}</button>
        {preview || activeWorkspace === null || (guest && billing.busy) ? null : guest ? (
          <OfferSignIn label={t("guest.signIn")} returnPath={settingsSubscriptionRoute} onDismiss={onDismiss} />
        ) : <Link className="ghost-btn" to={workspacePath(settingsSubscriptionRoute)}
          onClick={onDismiss} data-testid="premium-subscription-settings">{t("premium.subscription")}</Link>}
      </div>
      <StripeLegal />
    </footer>
  </section>;
}
