import type Stripe from "stripe";
import type { RegionalPricingBand } from "../regionalPricing/offers";
import type {
  ProductAnalyticsAutorenewDisabledReason, ProductAnalyticsCancellationSurveyReason,
} from "../../productAnalytics/catalog";
import type { PurchasePrice } from "../../productAnalytics/serverFacts/billingFacts";
import type { PurchaseStatus } from "../resolver";

export type StripePremiumPeriod = "monthly" | "annual";
export type StripeEnvironment = "production" | "sandbox";
export type StripeEnvironmentSecret = Readonly<{ apiKey: string; webhookSigningSecret: string }>;
export type StripeBillingSecret = Readonly<{
  sandbox?: StripeEnvironmentSecret;
  production?: StripeEnvironmentSecret;
}>;
export type StripeBillingErrorCode =
  | "STRIPE_BILLING_UNAVAILABLE" | "STRIPE_CONFIGURATION_INVALID" | "STRIPE_PROVIDER_FAILED"
  | "STRIPE_RESPONSE_INVALID" | "STRIPE_SIGNATURE_INVALID" | "STRIPE_IDENTITY_MISMATCH"
  | "STRIPE_ACCOUNT_RETIRED" | "STRIPE_EMAIL_REQUIRED" | "STRIPE_RECOVERY_REQUIRED"
  | "STRIPE_STORAGE_CONFLICT" | "STRIPE_EMAIL_DATA_INVALID"
  | "STRIPE_COUNTRY_INVALID" | "STRIPE_COUNTRY_UNAVAILABLE"
  | "STRIPE_EMAIL_FAILED" | "STRIPE_EMAIL_RECOVERY_REQUIRED";

export class StripeBillingError extends Error {
  constructor(readonly code: StripeBillingErrorCode, readonly retryable: boolean, message: string) {
    super(message);
    this.name = "StripeBillingError";
  }
}

export type StripeCustomerIdentity = Readonly<{
  identityId: string;
  environment: StripeEnvironment;
  userId: string;
  customerId: string | null;
  isPrimary: boolean;
  createdAt: Date;
  accountDeletedAt: Date | null;
}>;
export type StripeCheckoutStatus = "pending" | "open" | "complete" | "expired" | "abandoned";
export type StripeCheckoutProduct = "premium" | "styles";
// Server-created, persisted before the first provider call; never populated from a client body.
export type StripeCheckoutAttempt = Readonly<{
  attemptId: string;
  identityId: string;
  environment: StripeEnvironment;
  userId: string;
  customerId: string;
  sessionId: string | null;
  status: StripeCheckoutStatus;
  product: StripeCheckoutProduct;
  trialDays: 0 | 7;
  selectedCountry: string | null;
  pricingBand: RegionalPricingBand;
  priceId: string;
  checkoutMode: "legacy" | "managed";
  locale: Stripe.Checkout.SessionCreateParams.Locale;
  expiresAt: Date;
  createdAt: Date;
  accountDeletedAt: Date | null;
}>;

export type StripeInvoiceFinancialState = Readonly<{
  invoice: Stripe.Invoice | null;
  firstPaidAt: Date | null;
  firstPaidInvoiceId: string | null;
  payments: ReadonlyArray<Readonly<{
    payment: Stripe.InvoicePayment;
    charge: Stripe.Charge;
    refunds: ReadonlyArray<Stripe.Refund>;
    disputes: ReadonlyArray<Stripe.Dispute>;
  }>>;
}>;

export type StripePurchaseState = Readonly<{
  subscriptionCreatedAt: Date;
  checkoutAttemptId: string | null;
  subscriptionId: string;
  customerId: string;
  environment: StripeEnvironment;
  status: PurchaseStatus;
  providerStatus: string;
  isTrial: boolean;
  willRenew: boolean;
  until: Date;
  trialStartedAt: Date | null;
  firstPaidAt: Date | null;
  productId: string;
  priceId: string;
  period: StripePremiumPeriod;
  firstPaidInvoiceIsCurrent: boolean;
  // What the first paid invoice charged, known only while that invoice is the current one.
  firstPaidPrice: PurchasePrice | null;
  // The current invoice when it is a paid scheduled renewal after the first paid one, otherwise null.
  renewal: Readonly<{ invoiceId: string; paidAt: Date; price: PurchasePrice | null }> | null;
  canceledAt: Date | null;
  // Read only once renewal is off; `unknown` unless Stripe reports a customer request or a failed payment.
  autorenewDisabledReason: ProductAnalyticsAutorenewDisabledReason;
  // The Customer Portal survey answer; null when none was given.
  cancellationSurveyReason: ProductAnalyticsCancellationSurveyReason | null;
  revokedReason: "refund" | "chargeback" | null;
  verifiedAt: Date;
}>;

export type StripeLifecycleResult = Readonly<{
  outcome: "processed" | "ignored" | "duplicate";
  subscriptionIds: ReadonlyArray<string>;
}>;
