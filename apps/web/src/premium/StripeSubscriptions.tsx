import type { ReactElement } from "react";
import { track } from "../analytics";
import { pricePeriod, type StripeProduct } from "../apiContracts/stripeBilling";
import { useAppData } from "../appData";
import { useI18n } from "../i18n";
import type { EntitlementSnapshot } from "../types/entitlement";
import type { StripeIntent } from "./stripeIntent";
import { useStripeBilling } from "./useStripeBilling";

export function formatStripePrice(price: NonNullable<StripeIntent["price"]>, formatNumber: ReturnType<typeof useI18n>["formatNumber"]): string {
  const total = formatNumber(price.unitAmount / 100, { style: "currency", currency: price.currency.toUpperCase(), currencyDisplay: "code" });
  return `\u2068${total}\u2069`;
}

export function StripeAmount({ price, children, product, trialEligible, quote }: Readonly<{
  quote: StripeIntent["price"]; price: string; children: string; product: StripeProduct; trialEligible?: boolean | null;
}>): ReactElement {
  const offset = children.indexOf(price);
  if (offset < 0) throw new Error("The localized Stripe price is missing its amount.");
  return <>{children.slice(0, offset)}<span data-paywall-price={product}
    data-paywall-period={pricePeriod(quote)} data-paywall-amount={quote?.unitAmount} data-paywall-currency={quote?.currency}
    data-paywall-trial={product === "premium" ? trialEligible ?? undefined : undefined}>{price}</span>{children.slice(offset + price.length)}</>;
}

function AnnualTrial({ price, quote, date }: Readonly<{
  price: string;
  quote: StripeIntent["price"];
  date: string;
}>): ReactElement {
  const { t } = useI18n();
  return <ol className="premium-timeline" data-testid="premium-annual-trial">
    <li>
      <svg aria-hidden="true" viewBox="0 0 24 24">
        <path d="M6 10h12v11H6z M9 10V7a4 4 0 1 1 8 0M12 15v2" />
      </svg>
      <div><strong>{t("progressScreen.reviewSchedule.buckets.today")} · {t("premium.freeTrial")}</strong>
        <p>{t("paywall.trialStart")}</p></div>
    </li>
    <li>
      <svg aria-hidden="true" viewBox="0 0 24 24">
        <path d="M3 6h18v15H3z M7 3v6m10-6v6M3 11h18 M8 16h3" />
      </svg>
      <div><strong>{date} · <StripeAmount quote={quote} product="premium" price={price} trialEligible>
        {t("stripe.offer.annualPrice", { price })}
      </StripeAmount></strong>
        <p>{t("paywall.trialCancel")}</p></div>
    </li>
  </ol>;
}

export function StripePriceTerms({ product, price, trialEligible, quote, allowance, showHeading }: Readonly<{
  product: StripeProduct;
  quote: StripeIntent["price"];
  allowance?: number | null;
  showHeading: boolean;
  price: string;
  trialEligible: boolean | null;
}>): ReactElement {
  const { t, formatDate, formatNumber } = useI18n();
  const annual = pricePeriod(quote) === "annual";
  const styles = product === "styles";
  const firstCharge = trialEligible ? formatDate(new Date(Date.now() + 7 * 86_400_000), { dateStyle: "long" }) : null;
  return <>
    {showHeading ? <div className="premium-price" data-testid="premium-price">
      <strong>{t(styles ? "paywall.lifetimeStyles" : "stripe.offer.title")}</strong>
      <strong><StripeAmount quote={quote} product={product} price={price} trialEligible={trialEligible}>
        {styles ? price : t(annual ? "stripe.offer.annualPrice" : "stripe.offer.price", { price })}
      </StripeAmount></strong>
    </div> : null}
    <div className="premium-disclosures">
      {styles ? <>
        <p><StripeAmount quote={quote} product={product} price={price}>{t("stripe.offer.chargeToday", { price })}</StripeAmount></p>
        <p>{t("stripe.offer.stylesDisclosure")}</p>
      </> : <>
        {annual && firstCharge !== null ? <AnnualTrial price={price} quote={quote} date={firstCharge} />
          : trialEligible === null ? null : <p><StripeAmount quote={quote} product={product} price={price} trialEligible={trialEligible}>
          {t(trialEligible ? "stripe.offer.trialDisclosure"
            : annual ? "stripe.offer.annualChargeToday" : "stripe.offer.chargeToday", { price })}
        </StripeAmount></p>}
        {!annual && firstCharge !== null ? <p>{t("paywall.estimatedChargeDate", { date: firstCharge })}</p> : null}
        <p>{t(annual ? "stripe.offer.annualRenewalDisclosure" : "stripe.offer.renewalDisclosure")}</p>
        {allowance == null ? null : <p>{t("stripe.offer.aiBenefit", { count: formatNumber(allowance) })}</p>}
        <p>{t("stripe.offer.allowanceWindow")}</p>
      </>}
      <p>{t("stripe.offer.taxDisclosure")} {t("paywall.checkoutPrice")}</p>
    </div>
  </>;
}

export function StripeLegal({ isTestPreview }: Readonly<{ isTestPreview?: boolean }>): ReactElement {
  const { t } = useI18n();
  return <nav className="premium-legal">
    <a aria-disabled={isTestPreview} href={isTestPreview ? undefined : "https://nibomo.com/terms/"} target="_blank" rel="noreferrer" data-testid="premium-terms">{t("stripe.legal.terms")}</a>
    <a aria-disabled={isTestPreview} href={isTestPreview ? undefined : "https://nibomo.com/privacy/"} target="_blank" rel="noreferrer" data-testid="premium-privacy">{t("stripe.legal.privacy")}</a>
  </nav>;
}

export function SubscriptionStatus({ entitlement, accountChanged, remaining }: Readonly<{
  entitlement: EntitlementSnapshot | null;
  accountChanged: boolean;
  remaining: number | null;
}>): ReactElement {
  const { t, formatDate, formatNumber, messages, formatCount } = useI18n();
  return (
    <article className="content-card content-card-section" data-testid="subscription-status">
      {accountChanged ? <p className="error-banner" role="alert">{t("stripe.subscription.accountChanged")}</p>
        : entitlement === null ? <p className="subtitle">{t("premium.unknown")}</p> : (
        <>
          <h2 className="panel-subtitle">{entitlement.tier === "styles" ? t("paywall.stylesPurchased") : entitlement.tierDisplayName}</h2>
          {entitlement.ownsStyles && entitlement.tier !== "styles" ? <p className="subtitle">{t("paywall.stylesPurchased")}</p> : null}
          <p className="subtitle">
            {entitlement.status === "none" ? t("premium.statusNone")
              : entitlement.status === "in_grace" ? t("premium.grace") : t("common.active")}
          </p>
          {entitlement.isTrial ? <p className="subtitle">{t("premium.trial")}</p> : null}
          {entitlement.status === "none" ? null : entitlement.until !== null ? (
            <p className="subtitle">
              {t(entitlement.willRenew && entitlement.status === "active" ? "premium.renews" : "premium.until", {
                date: formatDate(entitlement.until, { dateStyle: "long" }),
              })}
            </p>
          ) : entitlement.status === "active" ? <p className="subtitle">{t("premium.noExpiry")}</p> : null}
          {entitlement.limits.aiMonthlyMessages !== null ? (
            <p className="subtitle">
              {t("premium.monthlyMessages", { count: formatNumber(entitlement.limits.aiMonthlyMessages) })}
            </p>
          ) : null}
        </>
      )}
      {remaining === null ? null : <p className="subtitle">{t("chatPanel.aiUsage.remaining", {
        count: formatCount(remaining, messages.chatPanel.aiUsage.countLabels.aiMessage),
      })}</p>}
      <p className="subtitle">{t("stripe.offer.allowanceWindow")}</p>
    </article>
  );
}

export function StripeSubscriptions(props: Readonly<{ entitlement: EntitlementSnapshot | null; isTestPreview?: true }>): ReactElement {
  const { t, formatDate, formatNumber } = useI18n();
  const billing = useStripeBilling();
  const { isSessionVerified } = useAppData();
  const details = billing.details;
  const hasSubscription = details?.customers.some((customer) => customer.subscriptions.some((subscription) => !subscription.invalidated
    && (subscription.status === "active" || subscription.status === "in_grace"))) === true;
  return <section className="premium-subscriptions" data-testid="stripe-subscriptions">
    {props.entitlement?.tier === "lifetime" && hasSubscription ? <p className="subtitle">
      {t("stripe.subscription.lifetimeWithSubscription")}
    </p> : null}
    {details?.customers.filter((customer) => customer.subscriptions.length > 0).map((customer) => <article className="content-card content-card-section" key={customer.identityId}
      data-testid="stripe-customer" data-identity-id={customer.identityId}>
      <h3 className="panel-subtitle">{t("stripe.subscription.stripeLabel")}</h3>
      {customer.subscriptions.map((subscription) => <div key={subscription.subscriptionId} data-testid="stripe-subscription">
        <p className="subtitle">
          {t(subscription.invalidated || subscription.status === "revoked" ? "common.revoked"
            : subscription.status === "expired" ? "stripe.subscription.expired"
              : subscription.status === "in_grace" ? "premium.grace" : "common.active")}
        </p>
        {["past_due", "unpaid", "incomplete", "paused"].includes(subscription.providerStatus) ? <p className="subtitle">
          {t("stripe.subscription.paymentProblem")}
        </p> : null}
        {!subscription.invalidated && (subscription.status === "active" || subscription.status === "in_grace") ? (
          <p>{t(subscription.basePrice.interval === "year" ? "stripe.offer.annualPrice" : "stripe.offer.price",
            { price: formatStripePrice(subscription.basePrice, formatNumber) })}</p>
        ) : null}
        {!subscription.invalidated && subscription.status === "active" && subscription.isTrial && subscription.trialEnd !== null ? <p className="subtitle">
          {t("stripe.subscription.trialEnd", { date: formatDate(subscription.trialEnd, { dateStyle: "long" }) })}
        </p> : null}
        {!subscription.invalidated && subscription.status === "active" ? <p className="subtitle">
          {t(subscription.willRenew ? "stripe.subscription.renewal" : "stripe.subscription.cancelledRenewal", {
            date: formatDate(subscription.until, { dateStyle: "long" }),
          })}
        </p> : null}
      </div>)}
      <button type="button" className="ghost-btn" data-testid="stripe-manage" disabled={props.isTestPreview || billing.busy || !isSessionVerified || !customer.managementAvailable}
        onClick={() => void billing.manage(customer.identityId)}>{t("stripe.subscription.manage")}</button>
    </article>)}
    {props.isTestPreview ? null : <nav className="premium-legal" aria-label={t("stripe.subscription.manage")} data-testid="subscription-mobile-management">
      <a href="https://apps.apple.com/account/subscriptions" target="_blank" rel="noreferrer"
        onClick={() => track({ name: "subscription_management_opened", destination: "app_store" })}>App Store</a>
      <a href="https://play.google.com/store/account/subscriptions" target="_blank" rel="noreferrer"
        onClick={() => track({ name: "subscription_management_opened", destination: "google_play" })}>Google Play</a>
    </nav>}
  </section>;
}
