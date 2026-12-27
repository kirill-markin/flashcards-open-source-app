import type {
  ProductAnalyticsAutorenewDisabledReason,
  ProductAnalyticsBillingEnvironment,
  ProductAnalyticsBillingPeriodType,
  ProductAnalyticsBillingProvider,
  ProductAnalyticsCancellationSurveyReason,
  ProductAnalyticsEntitlementSource,
  ProductAnalyticsEntitlementStatus,
  ProductAnalyticsEntitlementTier,
  ProductAnalyticsSubscriptionPeriod,
  ProductAnalyticsSubscriptionRevokedReason,
} from "../catalog";
import {
  deriveServerDerivedProductAnalyticsEventId,
  emitServerDerivedProductAnalyticsEvent,
} from "./serverEvents";

// THE OFF SWITCH DOES NOT APPLY, ON PURPOSE. This is the implementation of that exemption, so a later
// reader does not take it for an oversight and "fix" it. Nothing below reads
// org.user_settings.product_analytics_enabled, and the switch itself is applied to client batches in
// apps/backend/src/routes/productAnalytics.ts, which these facts never pass through. They establish
// what we sold and when we granted or withdrew access, which accounting and support need whatever a
// person's analytics preference says. That is the whole of the exemption: no further billing event
// may be added to this file to route ordinary product analytics around the switch.
//
// AN AUTOMATION INSTALLATION IS NOT SUPPRESSED HERE, ALSO ON PURPOSE, and this is the other default
// a reader might expect from the neighbouring producers. ./contentWrites.ts and ./reviewAnswers.ts
// drop the facts of an installation that declared itself automation
// (db/migrations/0141_sync_installation_automation_marker.sql), because a card a script wrote and a
// review a script answered are that installation's own actions and counting them would smear the
// product metrics with synthetic activity. A billing transition is not an action of any installation:
// it happens at a provider or at an operator's hand, and the only thing a device does is be the next
// one to sync, which is what makes the change visible at all. Suppressing by the marker would
// therefore not drop a synthetic fact, it would lose a real one twice over: the fact would depend on
// which of a person's devices reached the pull first, and once the snapshot row is refreshed no later
// pull reports the change again, so it would be lost for good on an append-only table. These
// producers consequently read no installation and no replica, and pass no platform for the same
// reason.
//
// Every producer emits after the write it reports has committed, and none of them is on a path whose
// failure a person can see: a dropped emission is reported as a warning by the shared emitter and the
// billing operation stands.

export type EntitlementChangedFact = Readonly<{
  // The person whose access moved. It is written into both identity columns, because the account
  // deletion sweep matches on user_id and rewrites subject_user_id blind, so a person reachable only
  // through subject_user_id would outlive a deletion that believed it had covered them
  // (db/migrations/0120_backfill_product_analytics_server_facts.sql).
  userId: string;
  fromTier: ProductAnalyticsEntitlementTier;
  toTier: ProductAnalyticsEntitlementTier;
  fromStatus: ProductAnalyticsEntitlementStatus;
  toStatus: ProductAnalyticsEntitlementStatus;
  // Which kind of row the person's entitlement now rests on, never why it moved.
  source: ProductAnalyticsEntitlementSource;
  // The provider behind the purchase that now grants, absent when a grant or nothing does.
  provider: ProductAnalyticsBillingProvider | null;
  // That purchase's store environment, absent exactly when `provider` is.
  environment: ProductAnalyticsBillingEnvironment | null;
  // The clock the resolution that discovered the change used, which is also the clock its snapshot
  // row was stored under.
  discoveredAt: Date;
}>;

/**
 * Reports one person's effective entitlement moving to a different tier or status.
 *
 * Both timestamps are the discovery clock, and they are equal because there is no second one to
 * record: the refresh runs on that person's next authenticated sync pull, right after a billing rail
 * commits a purchase transition and on the AI cap check; the change itself happened at a provider or
 * at an operator's hand at an instant nothing at the call site can read; and the purchase row's own
 * dates describe the access period rather than when the answer moved. A reader of
 * this series therefore measures when we knew; for a change only a pull discovers, such as an expiry
 * the provider never notifies about or an operator's grant, that is arbitrarily later than when it
 * changed for a person who stops opening the app.
 *
 * The event id is derived from the person and that same clock, which separates the resolutions that
 * actually stored a row rather than collapsing them: the upsert applies only while its clock is newer
 * than the stored one, so two stored writes for one person never share it. That is a separation and not
 * a deduplication, and nothing here can dedupe one transition reported twice - the ids would differ.
 * What keeps that from happening is upstream: the caller reads the state it replaced under the write's
 * own row lock, so two racing pulls report two different transitions or one of them reports nothing
 * (../../billing/snapshot.ts). A pull retried after the row was stored finds the cached answer
 * unchanged and reaches neither the write nor this producer.
 *
 * The derivation is reproducible and this repository is public, so the second half of the key has to
 * be something a client cannot hold in advance. A person knows their own user id; the millisecond a
 * future resolution of theirs will run on is the server's, which is what keeps them from sending an
 * ordinary event carrying this row's id and suppressing it on an append-only table.
 */
export async function recordEntitlementChangedAnalytics(
  fact: EntitlementChangedFact,
): Promise<void> {
  const provider = fact.provider;
  const environment = fact.environment;
  await emitServerDerivedProductAnalyticsEvent({
    eventId: deriveServerDerivedProductAnalyticsEventId(
      "entitlement_changed",
      [fact.userId, fact.discoveredAt.toISOString()],
    ),
    eventName: "entitlement_changed",
    occurredAt: fact.discoveredAt,
    serverReceivedAt: fact.discoveredAt,
    userId: fact.userId,
    subjectUserId: fact.userId,
    // The billing layer resolves an account and knows nothing about the session or the workspace the
    // pull that triggered it came through.
    guestSessionId: null,
    workspaceId: null,
    anonymousId: null,
    platform: null,
    osName: null,
    deviceType: null,
    properties: {
      from_tier: fact.fromTier,
      to_tier: fact.toTier,
      from_status: fact.fromStatus,
      to_status: fact.toStatus,
      source: fact.source,
      ...(provider === null ? {} : { provider }),
      ...(environment === null ? {} : { environment }),
    },
    details: null,
  });
}

// What every provider-driven fact below carries, because each is read off the same two rows: the
// purchase the provider is talking about, and the notification that said so.
type ProviderPurchaseFact = Readonly<{
  userId: string;
  // billing.purchases.purchase_id, our own key for the provider-side purchase. Every fact here is
  // keyed on it, so a provider redelivering the notification it was read from collides on event_id
  // and is counted once.
  purchaseId: string;
  tier: ProductAnalyticsEntitlementTier;
  provider: ProductAnalyticsBillingProvider;
  // When the provider says it happened, and when we stored the notification. They differ by the
  // delivery lag, which stays recoverable as their difference; a provider that supplies no time of
  // its own leaves the two equal.
  occurredAt: Date;
  receivedAt: Date;
}>;

export type TrialStartedFact = ProviderPurchaseFact & Readonly<{
  period?: ProductAnalyticsSubscriptionPeriod | null;
}>;

/**
 * Reports one provider-granted free trial starting, keyed on the purchase that carries it.
 *
 * A purchase has at most one trial: the stores grant one introductory offer per store account and
 * decide eligibility themselves, so a second period on the same purchase row is a paid one and is
 * reported by the purchase fact below instead.
 */
export async function recordTrialStartedAnalytics(fact: TrialStartedFact): Promise<void> {
  const period = fact.period;
  await emitServerDerivedProductAnalyticsEvent({
    eventId: deriveServerDerivedProductAnalyticsEventId("trial_started", [fact.purchaseId]),
    eventName: "trial_started",
    occurredAt: fact.occurredAt,
    serverReceivedAt: fact.receivedAt,
    userId: fact.userId,
    subjectUserId: fact.userId,
    guestSessionId: null,
    workspaceId: null,
    anonymousId: null,
    platform: null,
    osName: null,
    deviceType: null,
    properties: {
      tier: fact.tier,
      provider: fact.provider,
      ...(period === undefined || period === null ? {} : { period }),
    },
    details: null,
  });
}

// The local-currency amount the provider reports, in millionths of the currency's major unit.
export type PurchasePrice = Readonly<{
  amountMicros: number;
  // ISO 4217, uppercase.
  currency: string;
}>;

type OneTimePurchaseFact = ProviderPurchaseFact & Readonly<{
  identityState?: "anonymized";
  environment: ProductAnalyticsBillingEnvironment;
  productId: string;
}>;

export type PurchaseCompletedFact = Readonly<{ price: PurchasePrice | null }> & (
  | (ProviderPurchaseFact & Readonly<{
    kind: "subscription";
    period: ProductAnalyticsSubscriptionPeriod | null;
    productId: string;
    resubscribeTransactionId: string | null;
  }>)
  | (OneTimePurchaseFact & Readonly<{
    kind: "one_time";
    period: null;
    resubscribeTransactionId: null;
  }>)
);

/**
 * Reports one purchase decision the person paid for, keyed on the purchase so a renewal of it is
 * never a second row here: the provider charging again on schedule is `subscription_renewed`. A
 * resubscribe after the purchase lapsed is a new decision on the same purchase, so its transaction
 * joins the key and each one is a row of its own.
 */
export async function recordPurchaseCompletedAnalytics(
  fact: PurchaseCompletedFact,
): Promise<void> {
  if (fact.kind === "one_time" && fact.environment !== "production") return;
  const period = fact.period;
  const price = fact.price;
  await emitServerDerivedProductAnalyticsEvent({
    eventId: deriveServerDerivedProductAnalyticsEventId(
      "purchase_completed",
      fact.resubscribeTransactionId === null
        ? [fact.purchaseId]
        : [fact.purchaseId, fact.resubscribeTransactionId],
    ),
    eventName: "purchase_completed",
    occurredAt: fact.occurredAt,
    serverReceivedAt: fact.receivedAt,
    userId: fact.userId,
    subjectUserId: fact.userId,
    identityState: fact.kind === "one_time" ? fact.identityState : undefined,
    guestSessionId: null,
    workspaceId: null,
    anonymousId: null,
    platform: null,
    osName: null,
    deviceType: null,
    properties: {
      tier: fact.tier,
      provider: fact.provider,
      kind: fact.kind,
      ...(fact.kind === "one_time" ? { purchase_id: fact.purchaseId, environment: fact.environment } : {}),
      ...(period === null ? {} : { period }),
      product_id: fact.productId,
      ...(price === null ? {} : { price_amount_micros: price.amountMicros, price_currency: price.currency }),
    },
    details: null,
  });
}

export type OneTimePurchaseRevokedFact = OneTimePurchaseFact & Readonly<{
  reason: ProductAnalyticsSubscriptionRevokedReason;
  // Only money the provider confirms was returned, never the original price by inference.
  refund: PurchasePrice | null;
}>;

export async function recordOneTimePurchaseRevokedAnalytics(
  fact: OneTimePurchaseRevokedFact,
): Promise<void> {
  if (fact.environment !== "production") return;
  await emitServerDerivedProductAnalyticsEvent({
    eventId: deriveServerDerivedProductAnalyticsEventId("purchase_revoked", [fact.purchaseId]),
    eventName: "purchase_revoked",
    occurredAt: fact.occurredAt,
    serverReceivedAt: fact.receivedAt,
    userId: fact.userId,
    subjectUserId: fact.userId,
    identityState: fact.identityState,
    guestSessionId: null,
    workspaceId: null,
    anonymousId: null,
    platform: null,
    osName: null,
    deviceType: null,
    properties: {
      tier: fact.tier,
      provider: fact.provider,
      environment: fact.environment,
      kind: "one_time",
      purchase_id: fact.purchaseId,
      product_id: fact.productId,
      reason: fact.reason,
      ...(fact.refund === null ? {} : { refund_amount_micros: fact.refund.amountMicros, refund_currency: fact.refund.currency }),
    },
    details: null,
  });
}

export type SubscriptionRenewedFact = ProviderPurchaseFact & Readonly<{
  kind: "subscription";
  period: ProductAnalyticsSubscriptionPeriod | null;
  productId: string;
  price: PurchasePrice | null;
  // The provider's own id for this renewal's charge: an Apple transaction, a Play order or a Stripe
  // invoice.
  renewalTransactionId: string;
}>;

/**
 * Reports the provider charging a held subscription again on schedule, one row per paid period after
 * the first. The first paid period, including the first charge after a trial, is `purchase_completed`
 * only. The renewal's own charge joins the key, so a redelivery collapses and every period is a row.
 */
export async function recordSubscriptionRenewedAnalytics(
  fact: SubscriptionRenewedFact,
): Promise<void> {
  const period = fact.period;
  const price = fact.price;
  await emitServerDerivedProductAnalyticsEvent({
    eventId: deriveServerDerivedProductAnalyticsEventId(
      "subscription_renewed",
      [fact.purchaseId, fact.renewalTransactionId],
    ),
    eventName: "subscription_renewed",
    occurredAt: fact.occurredAt,
    serverReceivedAt: fact.receivedAt,
    userId: fact.userId,
    subjectUserId: fact.userId,
    guestSessionId: null,
    workspaceId: null,
    anonymousId: null,
    platform: null,
    osName: null,
    deviceType: null,
    properties: {
      tier: fact.tier,
      provider: fact.provider,
      kind: fact.kind,
      ...(period === null ? {} : { period }),
      product_id: fact.productId,
      ...(price === null ? {} : { price_amount_micros: price.amountMicros, price_currency: price.currency }),
    },
    details: null,
  });
}

export type SubscriptionRevokedFact = ProviderPurchaseFact & Readonly<{
  reason: ProductAnalyticsSubscriptionRevokedReason;
}>;

/**
 * An expiry is not reported here. Access ending because a paid-through date passed is nobody taking
 * anything back, and it is already visible as the entitlement change it produces.
 */
export async function recordSubscriptionRevokedAnalytics(
  fact: SubscriptionRevokedFact,
): Promise<void> {
  await emitServerDerivedProductAnalyticsEvent({
    eventId: deriveServerDerivedProductAnalyticsEventId("subscription_revoked", [fact.purchaseId]),
    eventName: "subscription_revoked",
    occurredAt: fact.occurredAt,
    serverReceivedAt: fact.receivedAt,
    userId: fact.userId,
    subjectUserId: fact.userId,
    guestSessionId: null,
    workspaceId: null,
    anonymousId: null,
    platform: null,
    osName: null,
    deviceType: null,
    properties: {
      tier: fact.tier,
      provider: fact.provider,
      reason: fact.reason,
    },
    details: null,
  });
}

type ProviderRenewalSignalFact = ProviderPurchaseFact & Readonly<{
  // billing.provider_events.event_id, the provider's own delivery id for the notification this was
  // read from. It is part of the key because a signal can recur on one purchase - renewal turned off,
  // back on and off again, or a charge failing, recovering and failing again - so the purchase alone
  // would count only the first of those while the provider's id still collapses a redelivery of each.
  providerEventId: string;
}>;

export type AutorenewDisabledFact = ProviderRenewalSignalFact & Readonly<{
  reason: ProductAnalyticsAutorenewDisabledReason;
  periodType: ProductAnalyticsBillingPeriodType;
  surveyReason: ProductAnalyticsCancellationSurveyReason | null;
}>;

/**
 * Reports auto-renewal turned off on a subscription the person still holds.
 *
 * Nothing about their access changes at that moment, which is why this is a fact of its own and why
 * it is the earliest churn signal we have. With reason `billing_error` the provider gave up on a
 * failed charge instead, and access has typically already ended. It is emitted only by the writer
 * that records the provider's cancellation signal, never from the snapshot refresh: the cached row's
 * `will_renew` eventually flips there too, and reporting both would count one cancellation twice, a
 * pull later than the provider said it.
 */
export async function recordAutorenewDisabledAnalytics(
  fact: AutorenewDisabledFact,
): Promise<void> {
  const surveyReason = fact.surveyReason;
  await emitServerDerivedProductAnalyticsEvent({
    eventId: deriveServerDerivedProductAnalyticsEventId(
      "autorenew_disabled",
      [fact.purchaseId, fact.providerEventId],
    ),
    eventName: "autorenew_disabled",
    occurredAt: fact.occurredAt,
    serverReceivedAt: fact.receivedAt,
    userId: fact.userId,
    subjectUserId: fact.userId,
    guestSessionId: null,
    workspaceId: null,
    anonymousId: null,
    platform: null,
    osName: null,
    deviceType: null,
    properties: {
      tier: fact.tier,
      provider: fact.provider,
      reason: fact.reason,
      period_type: fact.periodType,
      ...(surveyReason === null ? {} : { survey_reason: surveyReason }),
    },
    details: null,
  });
}

export type AutorenewEnabledFact = ProviderRenewalSignalFact;

/**
 * Reports auto-renewal turned back on, before access ended, on a subscription whose renewal had been
 * turned off, so that earlier `autorenew_disabled` reads as a changed mind rather than as churn. It
 * follows the same rules as that fact: only the writer that records the provider's signal emits it,
 * and the provider's id joins the key because renewal can flip back and forth on one purchase.
 */
export async function recordAutorenewEnabledAnalytics(
  fact: AutorenewEnabledFact,
): Promise<void> {
  await emitServerDerivedProductAnalyticsEvent({
    eventId: deriveServerDerivedProductAnalyticsEventId(
      "autorenew_enabled",
      [fact.purchaseId, fact.providerEventId],
    ),
    eventName: "autorenew_enabled",
    occurredAt: fact.occurredAt,
    serverReceivedAt: fact.receivedAt,
    userId: fact.userId,
    subjectUserId: fact.userId,
    guestSessionId: null,
    workspaceId: null,
    anonymousId: null,
    platform: null,
    osName: null,
    deviceType: null,
    properties: {
      tier: fact.tier,
      provider: fact.provider,
    },
    details: null,
  });
}

export type BillingIssueStartedFact = ProviderRenewalSignalFact & Readonly<{
  periodType: ProductAnalyticsBillingPeriodType;
}>;

/**
 * Reports a renewal charge failing, when the provider first enters its payment-failure state from a
 * state that was not one. A retry within the same failure is not a new row; a later failure after a
 * recovery is, which is why the per-occurrence id joins the key. Like the renewal signals above, only
 * the writer that records the provider's transition emits it.
 */
export async function recordBillingIssueStartedAnalytics(
  fact: BillingIssueStartedFact,
): Promise<void> {
  await emitServerDerivedProductAnalyticsEvent({
    eventId: deriveServerDerivedProductAnalyticsEventId(
      "billing_issue_started",
      [fact.purchaseId, fact.providerEventId],
    ),
    eventName: "billing_issue_started",
    occurredAt: fact.occurredAt,
    serverReceivedAt: fact.receivedAt,
    userId: fact.userId,
    subjectUserId: fact.userId,
    guestSessionId: null,
    workspaceId: null,
    anonymousId: null,
    platform: null,
    osName: null,
    deviceType: null,
    properties: {
      tier: fact.tier,
      provider: fact.provider,
      period_type: fact.periodType,
    },
    details: null,
  });
}
