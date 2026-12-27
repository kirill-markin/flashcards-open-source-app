import { buildIncludedChargesCtesSql } from "../../../../backend/src/levelOneReports/payingAccounts";
import { buildReviewAnsweredEventFilterSql, buildExcludedActorSqlLines } from "../../../../backend/src/reviewMetricsSql";
import { runAdminQuery, type AdminQueryRow } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import { escapeSqlStringLiteral } from "../../sql";
import { readRowBoolean, readRowNullableString, readRowString } from "../../users/userPage/queryRowValues";
import { utcInstantSql } from "../../users/usersQuery";
import { paywallFirstPaymentWindowDays, paywallStepWindowDays } from "../paywallFunnel/attributionQuery";
import { assertValidDateRange } from "../reportValues";
import { buildDurablePayerSql, buildPaymentCoverageCtesSql, buildPaymentHistoryCtesSql } from "../whoPaidUs/paymentHistorySql";
import { buildAgentCallFilterSql, buildAgentCallsSql, buildAgentEffectJoinSql, buildAgentFactFilterSql, type AgentSelection } from "./activitySql";
import { parseSurface, type AgentSurface } from "./agentActivityUrl";

const label = "Agent conversion";
export const reviewDays = paywallStepWindowDays;
export const paymentDays = paywallFirstPaymentWindowDays;

export type ConversionPerson = Readonly<{
  actorId: string;
  surface: AgentSurface;
  eventId: string;
  firstAt: string;
  reviewAt: string | null;
  reviewId: string | null;
  trialAt: string | null;
  paymentEligibility: "eligible" | "prior" | "unknown";
  priorPaymentAt: string | null;
  subscriptionAt: string | null;
  reviewMature: boolean;
  paymentMature: boolean;
  reviewedInWindow: boolean;
  paidInWindow: boolean;
}>;

export type ConversionReport = Readonly<{
  people: ReadonlyArray<ConversionPerson>;
  sources: ReadonlyArray<Readonly<{
    source: string;
    status: string;
    from: string | null;
    to: string | null;
  }>>;
}>;

export function buildConversionSql(selection: AgentSelection): string {
  const { from, to } = assertValidDateRange(selection.filters.dateRange, label);
  const fromUtcSql = `${escapeSqlStringLiteral(from)}::date::timestamp AT TIME ZONE 'UTC'`;
  return `WITH agent_calls AS (
  ${buildAgentCallsSql(selection.filters)}
), first_success AS (
  SELECT DISTINCT ON (actor_id, surface) *
  FROM agent_calls WHERE outcome = 'success' AND occurred_at <= now()
  ORDER BY actor_id, surface, occurred_at, event_id
), cohort AS MATERIALIZED (
  SELECT c.actor_id, c.surface, c.event_id, c.occurred_at AS first_at,
    c.identity_state = 'active' AND ${buildDurablePayerSql("c.actor_id::text")} AS can_attribute,
    c.occurred_at + INTERVAL '${reviewDays * 24} hours' AS review_end,
    c.occurred_at + INTERVAL '${paymentDays * 24} hours' AS payment_end
  FROM first_success AS c
  WHERE c.occurred_at >= ${fromUtcSql}
    AND c.occurred_at < (${escapeSqlStringLiteral(to)}::date + 1)::timestamp AT TIME ZONE 'UTC'
    AND ${buildAgentCallFilterSql("c", selection)}
), app_reviews AS MATERIALIZED (
  SELECT r.actor_id, r.occurred_at, r.event_id
  FROM analytics.product_events_resolved AS r
  WHERE ${buildReviewAnsweredEventFilterSql("r")} AND ${buildAgentFactFilterSql("r")}
    AND r.event_properties->>'source' = 'app' AND r.platform IS DISTINCT FROM 'agent'
    AND (r.request_id IS NULL OR NOT EXISTS (SELECT 1 FROM agent_calls AS t WHERE ${buildAgentEffectJoinSql("r", "t")}))
    AND r.occurred_at > ${fromUtcSql} AND r.occurred_at <= now()
), first_review AS MATERIALIZED (
  SELECT DISTINCT ON (c.event_id) c.event_id, r.occurred_at AS review_at, r.event_id AS review_id
  FROM cohort AS c
  JOIN app_reviews AS r ON r.actor_id = c.actor_id AND r.occurred_at > c.first_at
  ORDER BY c.event_id, r.occurred_at, r.event_id
), trials AS (
  SELECT c.event_id, min(t.occurred_at) AS trial_at
  FROM cohort AS c
  JOIN analytics.product_events_resolved AS t ON t.actor_id = c.actor_id
    AND t.occurred_at > c.first_at AND t.occurred_at <= now()
  JOIN billing.purchases AS p ON p.provider = t.event_properties->>'provider'
    AND p.kind = 'subscription' AND p.environment = 'production' AND p.tier = 'premium'
    AND t.event_id = analytics.derive_server_event_id('trial_started', ARRAY[p.purchase_id::text])
  WHERE t.event_name = 'trial_started' AND t.origin = 'server' AND t.trust_level = 'server_derived'
    AND t.event_properties->>'tier' = 'premium'
  GROUP BY c.event_id
), ${buildPaymentHistoryCtesSql()},
${buildIncludedChargesCtesSql((ids) => buildExcludedActorSqlLines(`ANY(${ids})`).join("\n"))},
charges AS (
  SELECT provider, payment_id, event_at, actor_id, recorded_id, attributed, series
  FROM paid_charges WHERE actor_id IS NOT NULL AND event_at <= now()
  UNION ALL
  -- Native ownership without a transaction-specific proof can only make history uncertain.
  SELECT provider, payment_id, event_at, user_id, NULL, false, series
  FROM payment_events AS event
  WHERE provider IN ('apple', 'google') AND series <> 'trial' AND user_id IS NOT NULL AND event_at <= now()
    AND NOT EXISTS (SELECT 1 FROM paid_charges AS charge
      WHERE charge.provider = event.provider AND charge.payment_id = event.payment_id)
), payments AS (
  SELECT actor_id, min(event_at) AS earliest_at, min(event_at) FILTER (WHERE attributed) AS paid_at
  FROM charges GROUP BY actor_id
), positive_attachments AS (
  SELECT actor_id, min(observed_at) AS observed_at
  FROM native_attachments WHERE identified AND positive_purchase GROUP BY actor_id
), first_subscription AS (
  -- Rank before checking proof. Multiple Stripe payments on the same invoice fund one period.
  SELECT DISTINCT ON (actor_id) actor_id, event_at,
    count(DISTINCT (provider, payment_id)) = 1 AND bool_or(attributed AND series = 'first'
      AND NOT EXISTS (SELECT 1 FROM positive_attachments AS prior
        WHERE prior.actor_id IN (charge.actor_id, charge.recorded_id)
          AND prior.observed_at < charge.event_at)) AS verified
  FROM charges AS charge WHERE series IS DISTINCT FROM 'one_time'
  GROUP BY actor_id, event_at ORDER BY actor_id, event_at
)
SELECT c.actor_id, c.surface, c.event_id, ${utcInstantSql("c.first_at")} AS first_at,
  r.review_id, ${utcInstantSql("r.review_at")} AS review_at, ${utcInstantSql("t.trial_at")} AS trial_at,
  CASE WHEN p.paid_at <= c.first_at THEN ${utcInstantSql("p.paid_at")} END AS prior_payment_at,
  CASE WHEN p.paid_at <= c.first_at THEN 'prior'
    WHEN NOT c.can_attribute OR p.earliest_at <= c.first_at OR a.observed_at <= c.first_at
      OR ((s.event_at < c.payment_end OR a.observed_at < c.payment_end) AND s.verified IS NOT TRUE) THEN 'unknown'
    ELSE 'eligible' END AS payment_eligibility,
  CASE WHEN s.verified AND s.event_at > c.first_at THEN ${utcInstantSql("s.event_at")} END AS subscription_at,
  c.review_end <= now() AS review_mature, c.payment_end <= now() AS payment_mature,
  (r.review_at < c.review_end) IS TRUE AS reviewed_in_window,
  (s.verified AND s.event_at > c.first_at AND s.event_at < c.payment_end) IS TRUE AS paid_in_window
FROM cohort AS c
LEFT JOIN first_review AS r USING (event_id)
LEFT JOIN trials AS t USING (event_id)
LEFT JOIN payments AS p ON c.can_attribute AND p.actor_id = c.actor_id::text
LEFT JOIN positive_attachments AS a ON a.actor_id = c.actor_id::text
LEFT JOIN first_subscription AS s ON c.can_attribute AND s.actor_id = c.actor_id::text
ORDER BY c.first_at DESC, c.event_id;
WITH ${buildPaymentCoverageCtesSql()}
SELECT source, COALESCE(status, 'missing') AS status,
  ${utcInstantSql("covered_from")} AS covered_from, ${utcInstantSql("covered_to")} AS covered_to
FROM latest_sources ORDER BY source`;
}

function parsePerson(row: AdminQueryRow): ConversionPerson {
  const paymentEligibility = readRowString(row, "payment_eligibility", label);
  if (paymentEligibility !== "eligible" && paymentEligibility !== "prior" && paymentEligibility !== "unknown") {
    throw new Error(`Invalid agent payment eligibility ${paymentEligibility}.`);
  }
  return {
    paymentEligibility,
    actorId: readRowString(row, "actor_id", label),
    surface: parseSurface(readRowString(row, "surface", label)),
    eventId: readRowString(row, "event_id", label),
    firstAt: readRowString(row, "first_at", label),
    reviewAt: readRowNullableString(row, "review_at", label),
    reviewId: readRowNullableString(row, "review_id", label),
    trialAt: readRowNullableString(row, "trial_at", label),
    priorPaymentAt: readRowNullableString(row, "prior_payment_at", label),
    subscriptionAt: readRowNullableString(row, "subscription_at", label),
    reviewMature: readRowBoolean(row, "review_mature", label),
    paymentMature: readRowBoolean(row, "payment_mature", label),
    reviewedInWindow: readRowBoolean(row, "reviewed_in_window", label),
    paidInWindow: readRowBoolean(row, "paid_in_window", label),
  };
}

export async function loadConversion(
  config: AdminAppConfig, selection: AgentSelection, signal: AbortSignal,
): Promise<ConversionReport> {
  const response = await runAdminQuery(config, buildConversionSql(selection), signal);
  const [people, sources] = response.resultSets;
  if (response.resultSets.length !== 2 || sources.rows.length === 0) {
    throw new Error("Agent conversion requires people and payment import coverage.");
  }
  return {
    people: people.rows.map(parsePerson),
    sources: sources.rows.map((row) => ({
      source: readRowString(row, "source", label),
      status: readRowString(row, "status", label),
      from: readRowNullableString(row, "covered_from", label),
      to: readRowNullableString(row, "covered_to", label),
    })),
  };
}
