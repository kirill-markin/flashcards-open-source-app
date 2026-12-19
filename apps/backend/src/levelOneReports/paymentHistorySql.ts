import type { ReviewEventPlatform } from "./reportFilters";
import { buildExcludedActorSqlLines } from "../reviewMetricsSql";
import { escapeSqlStringLiteral } from "./sql";
import type { PaymentProvider } from "./whoPaidUs";

/** The platform of a payment is the store it went through; no provider stands for agent or unattributed. */
export const paymentProviderPlatforms = {
  apple: "ios", google: "android", stripe: "web",
} as const satisfies Readonly<Record<PaymentProvider, ReviewEventPlatform>>;

// Styles products were created on this UTC day. Server facts have no completeness watermark.
export const oneTimeSalesPossibleFrom = "2026-12-18";

export function buildPaymentProviderPlatformSql(providerSqlExpression: string): string {
  const branches = Object.entries(paymentProviderPlatforms)
    .map(([provider, platform]) => `WHEN ${escapeSqlStringLiteral(provider)} THEN ${escapeSqlStringLiteral(platform)}`);
  return `CASE ${providerSqlExpression} ${branches.join(" ")} END`;
}

export function buildStripePositiveInvoicePaymentsCteSql(): string {
  return `stripe_positive_invoice_payments AS (
  SELECT payment.invoice_id, invoice.subscription_id, payment.subject_id,
    invoice.invoice_id IS NOT NULL AS invoice_known,
    payment.native_fields->'payment'->>'type' AS payment_type,
    to_timestamp((payment.native_fields->'status_transitions'->>'paid_at')::double precision) AS paid_at
  FROM billing.stripe_payments AS payment
  LEFT JOIN billing.stripe_invoices AS invoice
    ON payment.environment = invoice.environment AND payment.invoice_id = invoice.invoice_id
  WHERE payment.environment = 'production'
    AND payment.status = 'paid' AND (payment.native_fields->>'amount_paid')::numeric > 0
    AND payment.native_fields->'status_transitions'->>'paid_at' IS NOT NULL
    AND (invoice.invoice_id IS NULL OR invoice.subscription_id IS NOT NULL)
)`;
}

export function buildGoogleSubscriptionOrdersCteSql(): string {
  return `google_subscription_orders AS (
  SELECT orders.order_id, orders.subject_id, orders.native_fields,
    (orders.native_fields->'orderHistory'->'processedEvent'->>'eventTime')::timestamptz AS paid_at,
    CASE WHEN orders.native_fields ? 'total' THEN
      COALESCE((orders.native_fields->'total'->>'units')::numeric, 0)
        + COALESCE((orders.native_fields->'total'->>'nanos')::numeric, 0) / 1000000000 END AS amount
  FROM billing.google_orders AS orders
  WHERE orders.environment = 'production'
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(orders.native_fields->'lineItems') AS item
      WHERE item ? 'subscriptionDetails')
)`;
}

export function buildDurablePayerSql(actorIdSql: string): string {
  // Retired shells and erased accounts cannot establish eligibility.
  return `(EXISTS (
      SELECT 1 FROM auth.user_identities AS identity WHERE lower(identity.user_id) = ${actorIdSql}
    ) OR EXISTS (
      SELECT 1 FROM org.workspace_memberships AS membership WHERE lower(membership.user_id) = ${actorIdSql}
    ))`;
}

// Stripe follows the account. Only an account union moves an attached native purchase without
// recording a previous holder. A guest may upgrade into a different account after Restore.
export function buildPaymentFactActorSql(): string {
  return `CROSS JOIN LATERAL (
    SELECT recorded.id AS recorded_id,
      CASE WHEN lower(purchase.user_id) <> recorded.id AND purchase.account_deleted_at IS NULL
        AND fact.identity_state = 'active' AND fact.user_id IS NOT NULL
        AND (purchase.provider = 'stripe' OR (purchase.previous_user_id IS NULL AND recorded.id = fact.user_id::text
          AND EXISTS (SELECT 1 FROM org.user_settings AS profile WHERE lower(profile.user_id) = recorded.id)
          AND NOT ${buildDurablePayerSql("recorded.id")}))
      THEN lower(purchase.user_id) ELSE recorded.id END AS id,
      purchase.previous_user_id IS NULL OR EXISTS (
        SELECT 1 FROM auth.guest_upgrade_history AS upgrade
        WHERE upgrade.source_guest_user_id = purchase.previous_user_id
          AND lower(upgrade.target_user_id) = recorded.id
          AND lower(purchase.user_id) = recorded.id
      ) AS no_transfer
    FROM (SELECT COALESCE((
      SELECT lower(target_user_id) FROM auth.guest_upgrade_history
      WHERE lower(source_guest_user_id) = fact.user_id::text ORDER BY merged_at DESC LIMIT 1
    ), fact.actor_id::text) AS id) AS recorded
  ) AS fact_actor`;
}

// A guest upgrade may be present only in auth history. A later account merge can change the payer again.
export const paymentFactActorIdsSql = "ARRAY[fact.user_id::text, fact.actor_id::text, fact_actor.recorded_id, fact_actor.id]";

export function buildOneTimePaymentEventsCteSql(): string {
  // Join before excluding so a refund cannot reappear as an orphan of an excluded sale.
  // The unqualified one_time_evidence binds to billing.purchases when present, otherwise to
  // the outer NULL on pre-0282 databases. Reporting has column grants only.
  return `one_time_facts AS (
  SELECT fact.event_id, fact.event_name, fact.occurred_at AS event_at, fact_actor.id AS user_id,
    fact_actor.recorded_id, ${paymentFactActorIdsSql} AS actor_ids,
    fact.identity_state = 'active' AND fact.user_id IS NOT NULL
      AND ${buildDurablePayerSql("fact_actor.id")} AS identified,
    fact.event_properties->>'provider' AS provider, fact.event_properties->>'purchase_id' AS purchase_id,
    COALESCE(original.micros, purchase.money->>'amountMicros')::numeric AS amount_micros,
    COALESCE(original.currency, purchase.money->>'currency') AS currency
  FROM analytics.product_events_resolved AS fact
  CROSS JOIN (SELECT NULL::jsonb AS one_time_evidence) AS legacy
  LEFT JOIN LATERAL (
    SELECT provider, user_id, previous_user_id, account_deleted_at,
      CASE WHEN one_time_evidence->>'productId' = fact.event_properties->>'product_id' THEN
        CASE fact.event_name WHEN 'purchase_completed' THEN one_time_evidence->'price'
          WHEN 'purchase_revoked' THEN one_time_evidence#>'{revocation,refund}' END
      END AS money
    FROM billing.purchases
    WHERE purchase_id::text = fact.event_properties->>'purchase_id'
      AND provider = fact.event_properties->>'provider' AND environment = 'production'
      AND kind = 'one_time' AND tier = 'styles'
  ) AS purchase ON true
  LEFT JOIN LATERAL (VALUES
    ('purchase_completed', fact.event_properties->>'price_amount_micros', fact.event_properties->>'price_currency'),
    ('purchase_revoked', fact.event_properties->>'refund_amount_micros', fact.event_properties->>'refund_currency')
  ) AS original(event_name, micros, currency) ON original.event_name = fact.event_name
    AND original.micros IS NOT NULL AND original.currency IS NOT NULL
  ${buildPaymentFactActorSql()}
  WHERE fact.origin = 'server' AND fact.trust_level = 'server_derived'
    AND fact.event_name IN ('purchase_completed', 'purchase_revoked')
    AND fact.event_properties->>'kind' = 'one_time' AND fact.event_properties->>'tier' = 'styles'
    AND fact.event_properties->>'environment' = 'production'
    AND fact.event_id = analytics.derive_server_event_id(fact.event_name, ARRAY[fact.event_properties->>'purchase_id'])
    AND ((fact.event_properties->>'provider' IN ('apple', 'google') AND fact.event_properties->>'product_id' = 'styles_lifetime')
      OR (fact.event_properties->>'provider' = 'stripe' AND fact.event_properties->>'product_id' ~ '^prod_[A-Za-z0-9]+$'))
), one_time_events AS (
  SELECT event.event_id, event.event_name, event.event_at, event.provider, event.purchase_id,
    event.amount_micros, event.currency, COALESCE(sale.user_id, event.user_id) AS user_id,
    COALESCE(sale.identified, event.identified) AS identified,
    COALESCE(sale.recorded_id, event.recorded_id) AS recorded_id
  FROM one_time_facts AS event
  LEFT JOIN one_time_facts AS sale ON event.event_name = 'purchase_revoked'
    AND sale.event_name = 'purchase_completed' AND sale.purchase_id = event.purchase_id AND sale.provider = event.provider
  WHERE true
${buildExcludedActorSqlLines("ANY(event.actor_ids || sale.actor_ids)").join("\n")}
)`;
}

// Only final events drop excluded people; unlinked payers count, and erasure alone never drops one. Classification uses all retained chronology.
// Google orders of one subscription are `<root>`, `<root>..0`, `<root>..1`, ...; one is classified only
// when the root and every earlier suffix are retained with known charge evidence, and after a free-trial
// root the first positive suffix, even `..0`, is the first payment. Protobuf omits a zero `units`/`nanos`, read as 0, while an
// absent `total` is unknown.
export function buildPaymentHistoryCtesSql(): string {
  return `history_runs AS (
  SELECT run_id, provider, source, scope_kind, subject_id, requested_from, requested_to,
    started_at, finished_at, status, covered_from, covered_to, failure_code
  FROM billing.history_import_runs WHERE environment = 'production'
), apple_periods AS (
  SELECT transaction_id, original_transaction_id, subject_id, purchased_at,
    (native_fields->>'price')::numeric AS price,
    native_fields->>'offerDiscountType' = 'FREE_TRIAL' AS is_trial,
    native_fields->>'transactionReason' AS native_reason
  FROM billing.apple_transactions
  WHERE environment = 'production'
    AND native_fields->>'type' = 'Auto-Renewable Subscription'
    AND native_fields->>'inAppOwnershipType' IS DISTINCT FROM 'FAMILY_SHARED'
), apple_events AS (
  SELECT 'apple'::text AS provider, period.subject_id, period.purchased_at AS event_at,
    CASE WHEN period.is_trial AND period.price = 0 THEN 'trial'
      WHEN period.price > 0 THEN
        CASE WHEN EXISTS (
          SELECT 1 FROM history_runs AS run
          WHERE run.source = 'apple_transactions' AND run.scope_kind = 'subject'
            AND run.subject_id = period.subject_id AND run.status = 'succeeded'
            AND run.covered_from <= '1970-01-01'::timestamptz
            AND run.covered_to > period.purchased_at
        ) AND EXISTS (
          SELECT 1 FROM apple_periods AS root
          WHERE root.transaction_id = period.original_transaction_id
            AND root.subject_id = period.subject_id
        ) AND NOT EXISTS (
          SELECT 1 FROM apple_periods AS previous
          WHERE previous.subject_id = period.subject_id
            AND previous.purchased_at <= period.purchased_at AND previous.price IS NULL
        ) THEN CASE WHEN EXISTS (
          SELECT 1 FROM apple_periods AS previous
          WHERE previous.subject_id = period.subject_id AND previous.price > 0
            AND (previous.purchased_at, previous.transaction_id) < (period.purchased_at, period.transaction_id)
        ) THEN 'recurring' ELSE 'first' END ELSE 'unclassified' END
    END AS series,
    period.native_reason = 'PURCHASE' AS native_purchase, period.transaction_id AS payment_id
  FROM apple_periods AS period
  WHERE period.price > 0 OR (period.is_trial AND period.price = 0)
), ${buildGoogleSubscriptionOrdersCteSql()}, google_periods AS (
  SELECT orders.order_id, orders.subject_id,
    regexp_replace(orders.order_id, '\\.\\.[0-9]+$', '') AS root_id,
    CASE WHEN orders.order_id ~ '\\.\\.[0-9]+$'
      THEN substring(orders.order_id FROM '\\.\\.([0-9]+)$')::bigint ELSE -1 END AS period_index,
    orders.paid_at, orders.amount, trial.trial_at
  FROM google_subscription_orders AS orders
  LEFT JOIN LATERAL (
    SELECT MIN((item->'subscriptionDetails'->>'servicePeriodStartTime')::timestamptz) AS trial_at
    FROM jsonb_array_elements(orders.native_fields->'lineItems') AS item
    WHERE item->'subscriptionDetails'->>'offerPhase' = 'FREE_TRIAL'
      OR item->'subscriptionDetails'->'offerPhaseDetails' ? 'freeTrialDetails'
  ) AS trial ON true
), google_events AS (
  SELECT 'google'::text AS provider, subject_id, trial_at AS event_at, 'trial'::text AS series, false AS native_purchase,
    NULL::text AS payment_id
  FROM (
    SELECT root_id, subject_id, MIN(trial_at) AS trial_at
    FROM google_periods WHERE trial_at IS NOT NULL AND amount = 0
    GROUP BY root_id, subject_id
  ) AS trials
  UNION ALL
  SELECT 'google', period.subject_id, period.paid_at,
    CASE WHEN (
      SELECT COUNT(*) FROM google_periods AS previous
      WHERE previous.root_id = period.root_id AND previous.subject_id = period.subject_id
        AND previous.period_index BETWEEN -1 AND period.period_index
        AND ((previous.amount = 0 AND (previous.paid_at IS NOT NULL OR previous.trial_at IS NOT NULL))
          OR (previous.amount > 0 AND previous.paid_at IS NOT NULL))
    ) = period.period_index + 2 THEN CASE WHEN EXISTS (
      SELECT 1 FROM google_periods AS previous
      WHERE previous.root_id = period.root_id AND previous.subject_id = period.subject_id
        AND previous.amount > 0 AND previous.paid_at IS NOT NULL
        AND (previous.paid_at, previous.order_id) < (period.paid_at, period.order_id)
    ) THEN 'recurring' ELSE 'first' END ELSE 'unclassified' END,
    false, period.order_id
  FROM google_periods AS period WHERE period.amount > 0 AND period.paid_at IS NOT NULL
), ${buildStripePositiveInvoicePaymentsCteSql()}, stripe_paid_periods AS (
  SELECT invoice_id, subscription_id, subject_id, MIN(paid_at) AS paid_at
  FROM stripe_positive_invoice_payments
  GROUP BY invoice_id, subscription_id, subject_id
), stripe_events AS (
  SELECT 'stripe'::text AS provider, subject_id,
    to_timestamp((native_fields->>'trial_start')::double precision) AS event_at,
    'trial'::text AS series, false AS native_purchase, NULL::text AS payment_id
  FROM billing.stripe_subscriptions WHERE environment = 'production'
    AND native_fields->>'trial_start' IS NOT NULL
  UNION ALL
  SELECT 'stripe', period.subject_id, period.paid_at,
    CASE WHEN NOT EXISTS (
      SELECT 1 FROM (VALUES ('stripe_subscriptions'), ('stripe_invoices'), ('stripe_payments')) AS required(source)
      WHERE NOT EXISTS (
        SELECT 1 FROM history_runs AS run
        WHERE run.source = required.source AND run.scope_kind = 'provider' AND run.status = 'succeeded'
          AND run.covered_from <= '1970-01-01'::timestamptz AND run.covered_to > period.paid_at
      )
    ) AND EXISTS (
      SELECT 1 FROM billing.stripe_subscriptions AS subscription
      WHERE subscription.environment = 'production' AND subscription.subscription_id = period.subscription_id
    ) THEN CASE WHEN EXISTS (
      SELECT 1 FROM stripe_paid_periods AS previous
      WHERE previous.subscription_id = period.subscription_id
        AND (previous.paid_at, previous.invoice_id) < (period.paid_at, period.invoice_id)
    ) THEN 'recurring' ELSE 'first' END ELSE 'unclassified' END,
    false, period.invoice_id
  FROM stripe_paid_periods AS period
), subscription_events AS (
  SELECT provider, subject_id, event_at, series, native_purchase, payment_id FROM apple_events
  UNION ALL SELECT provider, subject_id, event_at, series, native_purchase, payment_id FROM google_events
  UNION ALL SELECT provider, subject_id, event_at, series, native_purchase, payment_id FROM stripe_events
), ${buildOneTimePaymentEventsCteSql()}, payment_events AS (
  SELECT events.provider, events.event_at, events.series, events.native_purchase,
    pg_catalog.lower(subjects.user_id) AS user_id, events.payment_id
  FROM subscription_events AS events
  JOIN billing.history_subjects AS subjects ON subjects.subject_id = events.subject_id
  WHERE subjects.environment = 'production'
${buildExcludedActorSqlLines("pg_catalog.lower(subjects.user_id)").join("\n")}
  UNION ALL
  SELECT provider, event_at, 'one_time', false, user_id, event_id::text
  FROM one_time_events WHERE event_name = 'purchase_completed' AND amount_micros > 0
)`;
}

export function buildPaymentCoverageCtesSql(): string {
  // One supported provider scope per source is declared by the collectors. scope_hash is private.
  return `required_sources(provider, source) AS (
  VALUES ('apple', 'apple_transactions'), ('google', 'google_orders'),
    ('stripe', 'stripe_subscriptions'), ('stripe', 'stripe_invoices'),
    ('stripe', 'stripe_payments')
), latest_sources AS (
  SELECT required.provider, required.source, run.status, run.started_at, run.finished_at,
    run.requested_from, run.requested_to, run.covered_from, run.covered_to, run.failure_code
  FROM required_sources AS required
  LEFT JOIN LATERAL (
    SELECT status, started_at, finished_at, requested_from, requested_to,
      covered_from, covered_to, failure_code
    FROM billing.history_import_runs
    WHERE environment = 'production' AND scope_kind = 'provider' AND source = required.source
    ORDER BY started_at DESC, run_id DESC LIMIT 1
  ) AS run ON true
)`;
}
