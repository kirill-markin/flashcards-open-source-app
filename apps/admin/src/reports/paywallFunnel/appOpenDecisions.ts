import { buildTrustedActorRowsFilterSql } from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { buildPaywallExclusionSql, paywallContentVersion } from "./attributionQuery";

export const skipReasons = {
  navigation: "Navigation or reload",
  interaction: "Already interacting",
  review_active: "Review in progress",
  other_prompt: "Another prompt",
  offline: "Offline",
  access: "Already has access or access unknown",
  cooldown: "Cooldown",
  server_declined: "Server declined",
  not_ready: "App not ready",
  expired: "Opportunity expired",
  interrupted: "Interrupted",
};

export const errorReasons = {
  state: "Checking offer status",
  claim: "Reserving the offer",
  price: "Loading prices",
  presentation: "Displaying the offer",
};

export const appOpenDecisionsSql = `app_open_decisions AS MATERIALIZED (
  SELECT COALESCE(merged.account_id, event.actor_id::text) AS actor_id, event.platform, event.session_id,
    event.user_id, event.trust_level, event.request_id, event.event_id, event.event_name, event.occurred_at,
    lower(event.event_properties->>'presentation_id') AS presentation_id,
    event.event_properties->>'reason' AS reason
  FROM analytics.product_events_resolved AS event
  LEFT JOIN merged_guests AS merged ON merged.guest_id = event.actor_id::text
  WHERE event.user_id IS NOT NULL AND ${buildTrustedActorRowsFilterSql("event.trust_level")}
    ${buildPaywallExclusionSql("COALESCE(merged.account_id, event.actor_id::text)")}
    AND event.origin = 'client' AND event.platform IN ('ios', 'android', 'web') AND event.occurred_at <= now()
    AND event.event_properties->>'entry_point' = 'app_open'
    AND event.event_properties->>'content_version' = '${paywallContentVersion}'
    AND (event.event_properties->>'presentation_id' IS NULL
      OR pg_catalog.pg_input_is_valid(event.event_properties->>'presentation_id', 'uuid'))
    AND ((event.event_name = 'paywall_eligible' AND event.event_properties->>'presentation_id' IS NOT NULL
        AND event.event_properties->>'reason' IS NULL)
      OR (event.event_name = 'paywall_skipped'
        AND event.event_properties->>'reason' IN (${Object.keys(skipReasons).map(escapeSqlStringLiteral).join(", ")}))
      OR (event.event_name = 'paywall_failed'
        AND event.event_properties->>'reason' IN (${Object.keys(errorReasons).map(escapeSqlStringLiteral).join(", ")})))
), app_open_rollout AS (
  SELECT platform, min(begins_at) AS begins_at FROM (
    SELECT * FROM offer_rollout
    UNION ALL
    SELECT platform, date_trunc('day', min(occurred_at), 'UTC') FROM app_open_decisions GROUP BY platform
  ) AS evidence GROUP BY platform
)`;

export function appOpenLaunchMatchSql(event: string): string {
  return `(${event}.session_id = opened.session_id OR (
      opened.platform = 'web' AND opened.session_id IS NULL AND ${event}.session_id IS NULL
      AND opened.trust_level = 'authenticated_client' AND ${event}.trust_level = 'authenticated_client'
      AND ${event}.user_id = opened.user_id AND opened.request_opens = 1
      AND opened.request_id ~ '[^[:space:]]' AND ${event}.request_id = opened.request_id
    ))
    AND opened.launch_type IS DISTINCT FROM 'warm'
    AND ${event}.occurred_at >= opened.occurred_at
    AND (opened.next_open IS NULL OR ${event}.occurred_at < opened.next_open)`;
}

export const appOpenOutcomesSql = `launch_evidence AS (
  SELECT opened.actor_id, opened.launch_type, decision.event_id, decision.occurred_at,
    decision.reason, decision.presentation_id,
    first_value(CASE WHEN decision.event_name = 'paywall_eligible' THEN decision.presentation_id END) OVER launch AS grant_id,
    first_value(CASE WHEN decision.event_name = 'paywall_eligible' THEN decision.occurred_at END) OVER launch AS granted_at
  FROM later_opens AS opened
  JOIN people ON people.actor_id = opened.actor_id AND people.path = 'app_open' AND NOT people.priced
  LEFT JOIN app_open_decisions AS decision ON decision.actor_id = opened.actor_id
    AND decision.platform = opened.platform
    AND ${appOpenLaunchMatchSql("decision")} AND decision.occurred_at < people.closes_at
  WINDOW launch AS (
    PARTITION BY opened.event_id
    ORDER BY (decision.event_name = 'paywall_eligible') DESC, decision.occurred_at DESC, decision.event_id
  )
), open_outcomes AS (
  SELECT DISTINCT ON (actor_id) actor_id, grant_id IS NOT NULL AS eligible,
    CASE WHEN reason IS NOT NULL THEN reason
      WHEN grant_id IS NOT NULL THEN 'missing_outcome'
      WHEN launch_type = 'warm' THEN 'warm'
      ELSE 'unknown' END AS reason
  FROM launch_evidence
  -- A pending claim can be interrupted before its grant arrives.
  WHERE grant_id IS NULL OR presentation_id = grant_id OR (presentation_id IS NULL AND occurred_at >= granted_at)
  ORDER BY actor_id, granted_at DESC NULLS LAST, (reason IS NOT NULL) DESC, occurred_at DESC NULLS LAST,
    (launch_type IS DISTINCT FROM 'warm') DESC, event_id
), open_reasons AS (
  SELECT reason, count(*) AS people FROM open_outcomes GROUP BY reason
)`;
