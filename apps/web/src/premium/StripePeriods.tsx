import { useId, type ReactElement } from "react";
import type { PremiumPeriod, StripeProduct } from "../apiContracts/stripeBilling";
import { useI18n } from "../i18n";
import type { StripeIntent } from "./stripeIntent";
import { availablePrice, premiumPlan } from "./stripePlans";
import { formatStripePrice, StripeAmount } from "./StripeSubscriptions";
import { hasPendingCheckout, useStripeBilling, type StripeBilling } from "./useStripeBilling";

type OfferAudience = "guest" | "account" | "preview";

export function periodTrial(billing: StripeBilling, period: PremiumPeriod, audience: OfferAudience): boolean | null {
  if (audience === "guest") return period === "monthly" && billing.offer?.annualOffer !== undefined ? false : null;
  return premiumPlan(billing.offer, period).trialEligible;
}

export function periodPrice(billing: StripeBilling, period: PremiumPeriod, audience: OfferAudience): StripeIntent["price"] {
  const { offer, regional } = billing;
  if (audience !== "guest" && premiumPlan(offer, period).trialEligible === null) return null;
  return availablePrice(offer, "premium", period, regional.country, hasPendingCheckout(billing.details ?? offer) ? "requote" : "buy",
    regional.loading ? null : regional.quote);
}

export function stripeOfferPrices(billing: StripeBilling, audience: OfferAudience): Readonly<Record<StripeProduct, StripeIntent["price"]>> {
  const { offer, regional, period } = billing;
  return {
    premium: hasPendingCheckout(billing.details ?? offer) ? null : periodPrice(billing, period, audience),
    styles: availablePrice(offer, "styles", period, regional.country, "buy", null),
  };
}

export function PeriodTotal({ period, quote, trial }: Readonly<{
  period: PremiumPeriod; quote: StripeIntent["price"]; trial: boolean | null;
}>): ReactElement {
  const { t, formatNumber } = useI18n();
  const yearly = period === "annual";
  if (quote === null) return <>{t(yearly ? "paywall.annual" : "paywall.monthly")} · {t("common.unavailable")}</>;
  const price = formatStripePrice(quote, formatNumber);
  return <StripeAmount product="premium" price={price} quote={quote} trialEligible={trial}>
    {t(yearly ? "stripe.offer.annualPrice" : "stripe.offer.price", { price })}
  </StripeAmount>;
}

export function StripePeriods({ audience, onChange }: Readonly<{
  audience: OfferAudience;
  onChange?: () => void;
}>): ReactElement | null {
  const { t, formatNumber } = useI18n();
  const billing = useStripeBilling();
  const { offer, period, selectPeriod } = billing;
  const name = useId();
  if (offer?.annualOffer === undefined) return null;
  const annual = periodPrice(billing, "annual", audience);
  const monthly = periodPrice(billing, "monthly", audience);
  const comparable = annual !== null && monthly !== null && annual.currency === monthly.currency
    && offer.annualOffer?.pricingBand === offer.selectedOffer?.pricingBand;
  const savings = comparable ? monthly.unitAmount * 12 - annual.unitAmount : 0;
  const equivalent = name + "-equivalent";
  const replacing = hasPendingCheckout(billing.details ?? offer);
  return <fieldset className="premium-choices premium-periods" data-testid="premium-periods" data-selected-period={period} disabled={billing.busy}>
    <legend>{t(replacing ? "stripe.checkout.requote" : "stripe.offer.title")}</legend>
    {(["annual", "monthly"] as const).map((value) => {
      const yearly = value === "annual";
      const quote = yearly ? annual : monthly;
      const trial = periodTrial(billing, value, audience);
      return <div key={value} className="premium-choice" data-selected={period === value}>
        <label>
          <input type="radio" name={name} data-testid={`premium-period-${value}`} disabled={quote === null}
            checked={period === value} aria-describedby={yearly && annual !== null ? equivalent : undefined}
            onChange={() => { selectPeriod(value); onChange?.(); }} />
          <strong className="premium-price"><PeriodTotal period={value} quote={quote} trial={trial} /></strong>
        </label>
        {yearly && annual !== null ? <div id={equivalent}>
          <p>{t("paywall.monthlyEquivalent", { price: formatStripePrice({ ...annual, unitAmount: annual.unitAmount / 12 }, formatNumber) })}</p>
          {savings > 0 ? <p>{t("paywall.annualSavings", { price: formatStripePrice({ ...annual, unitAmount: savings }, formatNumber) })}</p> : null}
        </div> : null}
      </div>;
    })}
  </fieldset>;
}
