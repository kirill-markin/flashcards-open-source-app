import { useId, type ReactElement } from "react";
import type { PremiumPeriod, StripeProduct } from "../apiContracts/stripeBilling";
import { useI18n } from "../i18n";
import type { StripeIntent } from "./stripeIntent";
import { availablePrice, premiumPlan } from "./stripePlans";
import { formatStripePrice, StripeAmount } from "./StripeSubscriptions";
import { hasPendingCheckout, useStripeBilling, type StripeBilling } from "./useStripeBilling";

type OfferAudience = "guest" | "account" | "preview";

export function isPeriodVerified(billing: StripeBilling, period: PremiumPeriod): boolean {
  const verified = billing.verifiedPrices;
  return verified.offer === "all" || (verified.offer === "premium" && verified.period === period);
}

export function comparablePeriodPrices(offer: StripeBilling["offer"]): boolean {
  const annual = offer?.annualOffer;
  const monthly = offer?.selectedOffer;
  return annual != null && monthly != null && annual.pricingBand === monthly.pricingBand
    && annual.basePrice.currency === monthly.basePrice.currency;
}

export function periodTrial(billing: StripeBilling, period: PremiumPeriod, audience: OfferAudience): boolean | null {
  if (audience !== "preview" && !isPeriodVerified(billing, period)) return null;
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
  const pairVerified = audience === "preview" || billing.verifiedPrices.offer === "all";
  const comparable = pairVerified && annual !== null && monthly !== null && comparablePeriodPrices(offer);
  const savings = comparable ? monthly.unitAmount * 12 - annual.unitAmount : 0;
  const percent = monthly !== null && savings > 0 ? Math.round(100 * savings / (monthly.unitAmount * 12)) : 0;
  const equivalent = name + "-equivalent";
  const perMonth = annual !== null && (audience === "preview" || isPeriodVerified(billing, "annual"))
    ? formatStripePrice({ ...annual, unitAmount: annual.unitAmount / 12 }, formatNumber) : null;
  const replacing = hasPendingCheckout(billing.details ?? offer);
  return <fieldset className="premium-choices premium-periods" data-testid="premium-periods" data-selected-period={period} disabled={billing.busy}>
    <legend className={replacing ? undefined : "premium-visually-hidden"}>{t(replacing ? "stripe.checkout.requote" : "stripe.offer.title")}</legend>
    {(["annual", "monthly"] as const).map((value) => {
      const yearly = value === "annual";
      const quote = yearly ? annual : monthly;
      const trial = periodTrial(billing, value, audience);
      return <div key={value} className="premium-choice" data-selected={period === value}>
        <label>
          <input type="radio" name={name} data-testid={`premium-period-${value}`} disabled={quote === null}
            checked={period === value} aria-describedby={yearly && perMonth !== null ? equivalent : undefined}
            onChange={() => { selectPeriod(value); onChange?.(); }} />
          <span className="premium-period-name">
            {t(yearly ? "paywall.annual" : "paywall.monthly")}
            {yearly && percent > 0 && annual !== null ? <span className="premium-saving"
              title={t("paywall.annualSavings", { price: formatStripePrice({ ...annual, unitAmount: savings }, formatNumber) })}>
              {t("paywall.savePercent", { percent: formatNumber(percent / 100, { style: "percent" }) })}
            </span> : null}
          </span>
          <span className="premium-period-cost">
            <strong className="premium-price">{quote === null ? t("common.unavailable")
              : <PeriodTotal period={value} quote={quote} trial={trial} />}</strong>
            {yearly && perMonth !== null ? <small aria-hidden="true">≈ {t("paywall.monthlyPrice", { price: perMonth })}</small> : null}
          </span>
        </label>
        {yearly && perMonth !== null ? <span className="premium-visually-hidden" id={equivalent}>
          {t("paywall.monthlyEquivalent", { price: perMonth })}
        </span> : null}
      </div>;
    })}
  </fieldset>;
}
