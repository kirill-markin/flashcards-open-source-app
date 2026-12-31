import { buildStudyAnsweredEventsFilterSql } from "../../../../backend/src/reviewMetricsSql";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import { buildEventPlatformsFilterSql, buildTrustedActorRowsFilterSql } from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { assertValidDateRange } from "../reportValues";
import { reviewEventIdSql, studyDepthDayStartHour } from "../studyDepth/query";
import { buildOneTimePaymentEventsCteSql, buildPaymentProviderPlatformSql } from "../whoPaidUs/paymentHistorySql";
import { appOpenDecisionsSql, appOpenOutcomesSql } from "./appOpenDecisions";
import {
  buildMergedGuestExclusionSql,
  buildPaywallActorFiltersSql,
  buildPaywallEventCtes,
  buildPaywallExclusionSql,
  paywallContentVersion,
  paywallStepWindowDays,
} from "./attributionQuery";
import { openingCountsSql, playLaunchesSql, trackedStepsSql } from "./paymentPathStepsSql";
import { buildFreeChatCtes, styleEntryPoints } from "./query";

export const paymentPathsReportLabel = "Payment paths";
const stepWindow = `INTERVAL '${paywallStepWindowDays * 24} hours'`;
const dayBoundary = `INTERVAL '${studyDepthDayStartHour} hours'`;

function buildActivityCtes(rangeStart: string, rangeEnd: string): string {
  return `${trackedStepsSql}, offer_rollout AS MATERIALIZED (
  SELECT platform, date_trunc('day', min(occurred_at), 'UTC') AS begins_at
  FROM (
    SELECT platform, occurred_at FROM event_rows
    WHERE origin = 'client' AND platform IN ('ios', 'android', 'web')
      AND (event_name = 'style_preview_started' OR (event_name IN ('paywall_shown', 'paywall_hint_shown')
        AND content_version = '${paywallContentVersion}' AND presentation_id IS NOT NULL AND entry_point <> 'review'))
    UNION ALL
    SELECT platform, occurred_at FROM tracked_steps WHERE entry_point <> 'subscription_settings'
  ) AS evidence GROUP BY platform
), settings_events AS MATERIALIZED (
  SELECT actor_id, platform, app_version, presentation_id, event_name, occurred_at
  FROM event_rows
  WHERE event_name IN ('premium_settings_tapped', 'paywall_opened') AND origin = 'client'
    AND platform IN ('ios', 'android', 'web') AND screen = 'settings' AND entry_point = 'subscription_settings'
    AND content_version = '${paywallContentVersion}' AND pg_catalog.pg_input_is_valid(presentation_id, 'uuid')
), settings_rollout AS (
  SELECT platform, min(begins_at) AS begins_at FROM (
    SELECT * FROM offer_rollout
    UNION ALL
    SELECT platform, date_trunc('day', min(occurred_at), 'UTC') FROM settings_events GROUP BY platform
  ) AS evidence GROUP BY platform
), settings_tracking AS (
  -- Different web builds can share a version, so only observed counts are reliable there.
  SELECT platform, app_version,
    min(occurred_at) FILTER (WHERE event_name = 'premium_settings_tapped') AS tap_at,
    min(occurred_at) FILTER (WHERE event_name = 'paywall_opened') AS open_at
  FROM settings_events WHERE platform <> 'web' AND app_version <> ''
  GROUP BY platform, app_version
), style_openings AS MATERIALIZED (
  SELECT actor_id, platform, occurred_at FROM event_rows
  WHERE event_name = 'style_settings_opened' AND origin = 'client'
    AND platform IN ('ios', 'android', 'web') AND entry_point IN ${styleEntryPoints}
), style_rollout AS (
  SELECT platform, date_trunc('day', min(occurred_at), 'UTC') AS begins_at
  FROM style_openings GROUP BY platform
), ${appOpenDecisionsSql}, coverage AS (
  SELECT 'offer' AS source, * FROM offer_rollout
  UNION ALL
  -- A signed-in refusal has no device. Keep it in Unresolved, without guessing from a later price.
  SELECT 'offer', 'unattributed', min(begins_at) FROM offer_rollout
  UNION ALL
  SELECT 'settings', platform, begins_at FROM settings_rollout
  UNION ALL
  SELECT 'settings', 'unattributed', min(begins_at) FROM offer_rollout
  UNION ALL
  SELECT 'app_open', * FROM app_open_rollout
  UNION ALL
  SELECT 'app_open', 'unattributed', min(begins_at) FROM app_open_rollout
), activity AS MATERIALIZED (
  SELECT COALESCE(merged.account_id, event.actor_id::text) AS actor_id, event.platform,
    event.event_name, event.occurred_at, event.timezone, event.event_id, event.session_id,
    event.user_id, event.trust_level, event.request_id, event.app_version,
    event.event_properties->>'launch_type' AS launch_type
  FROM analytics.product_events_resolved AS event
  LEFT JOIN merged_guests AS merged ON merged.guest_id = event.actor_id::text
  WHERE event.user_id IS NOT NULL AND ${buildTrustedActorRowsFilterSql("event.trust_level")}
    AND event.occurred_at >= ${rangeStart} AND event.occurred_at >= (SELECT min(begins_at) FROM coverage)
    AND event.occurred_at < ${rangeEnd} + ${stepWindow}
    AND event.occurred_at <= now()
    AND ((event.origin = 'client' AND (event.platform <> 'web' OR event.app_version IS NOT NULL)
      AND (event.event_name = 'app_opened' OR (event.event_name = 'screen_viewed' AND event.screen = 'settings')))
      OR (event.event_name = 'ai_limit_reached' AND event.origin = 'server' AND event.trust_level = 'server_derived'
        AND event.event_properties->>'tier' IN ('free', 'styles')))
), funded_turns AS (
  -- The UTC counter includes earlier tiers, devices and workspaces, even before the selected range.
  SELECT DISTINCT ON (actor_id, usage_month, usage.request_id)
    COALESCE(merged.account_id, lower(usage.user_id)) AS actor_id,
    date_trunc('month', usage.occurred_at, 'UTC') AS usage_month,
    usage.request_id, usage.workspace_id, usage.occurred_at, usage.tier_at_call
  FROM ai.usage_events AS usage LEFT JOIN merged_guests AS merged ON merged.guest_id = lower(usage.user_id)
  WHERE usage.surface = 'chat' AND NOT usage.user_supplied_key AND usage.request_id IS NOT NULL
    AND usage.occurred_at >= date_trunc('month', ${rangeStart}, 'UTC')
    AND usage.occurred_at < ${rangeEnd} + ${stepWindow} AND usage.occurred_at <= now()
  ORDER BY actor_id, usage_month, usage.request_id, usage.occurred_at, usage.usage_event_id
), monthly_turns AS MATERIALIZED (
  SELECT turn.*, row_number() OVER (
    PARTITION BY actor_id, usage_month ORDER BY occurred_at, request_id
  ) AS messages
  FROM funded_turns AS turn
), exhausted AS (
  -- Usage has no allowance snapshot. Apply the v1 limits only with a known credential at send time.
  SELECT turn.actor_id, run.client_platform AS platform, turn.occurred_at
  FROM monthly_turns AS turn
  JOIN run_candidates AS run ON run.actor_id = turn.actor_id AND run.workspace_id = turn.workspace_id
    AND run.request_id = turn.request_id AND run.matches = 1
  JOIN analytics.product_events_resolved AS sent ON sent.event_id = analytics.derive_server_event_id(
    'ai_message_sent', ARRAY[run.workspace_id::text, run.run_id::text])
    AND sent.event_name = 'ai_message_sent' AND sent.origin = 'server' AND sent.trust_level = 'server_derived'
  WHERE turn.tier_at_call IN ('free', 'styles')
    AND ((sent.guest_session_id IS NULL AND turn.messages = 7)
      OR (sent.guest_session_id IS NOT NULL AND run.client_platform IN ('ios', 'android') AND turn.messages = 3))
), answer_zones AS (
  SELECT ${reviewEventIdSql} AS event_id,
    reviewed_time_zone AS zone FROM content.review_events WHERE reviewed_time_zone IS NOT NULL
  UNION ALL
  SELECT analytics.derive_server_event_id('practice_answered', ARRAY[attempt_id::text]), time_zone
  FROM content.practice_answers
), answers AS (
  SELECT COALESCE(merged.account_id, answer.actor_id::text) AS actor_id, answer.platform, answer.occurred_at,
    ((answer.occurred_at AT TIME ZONE COALESCE(zones.zone, 'UTC')) - ${dayBoundary})::date AS study_day
  FROM analytics.product_events_resolved AS answer
  LEFT JOIN merged_guests AS merged ON merged.guest_id = answer.actor_id::text
  LEFT JOIN answer_zones AS zones USING (event_id)
  WHERE ${buildStudyAnsweredEventsFilterSql("answer")}
    AND answer.actor_id IS NOT NULL AND ${buildTrustedActorRowsFilterSql("answer.trust_level")}
    AND answer.occurred_at < ${rangeEnd} AND answer.occurred_at <= now()
), study_days AS (
  -- Earlier study can establish the first day, independently of platform and the selected dates.
  SELECT DISTINCT ON (actor_id, study_day) actor_id, platform, occurred_at, study_day,
    min(study_day) OVER (PARTITION BY actor_id ORDER BY occurred_at GROUPS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS first_day
  FROM answers ORDER BY actor_id, study_day, occurred_at, platform
)`;
}

function buildEntryCtes(filters: AnalyticsFilterState, rangeStart: string, rangeEnd: string): string {
  return `opportunities AS (
  SELECT CASE event_name WHEN 'ai_limit_reached' THEN 'ai_limit' ELSE 'subscription_settings' END AS path,
    actor_id, platform, occurred_at, NULL::date AS study_day, NULL::bigint AS cards, app_version
  FROM activity WHERE event_name IN ('ai_limit_reached', 'screen_viewed')
  UNION ALL
  SELECT 'ai_limit', actor_id, platform, occurred_at, NULL, NULL, NULL FROM exhausted
  UNION ALL
  SELECT 'app_open', actor_id, platform, occurred_at, study_day, NULL, NULL
  FROM study_days WHERE study_day > first_day
  UNION ALL
  SELECT 'chat_result', actor_id, platform, finished_at, NULL, cards, NULL
  FROM free_chats WHERE cards >= 5 AND finished_at <= now()
  UNION ALL
  SELECT 'styles', actor_id, platform, occurred_at, NULL, NULL, NULL FROM style_openings
), eligible AS MATERIALIZED (
  SELECT candidate.* FROM opportunities AS candidate
  LEFT JOIN coverage ON coverage.platform = COALESCE(candidate.platform, 'unattributed')
    AND coverage.source = CASE candidate.path WHEN 'app_open' THEN 'app_open'
      WHEN 'subscription_settings' THEN 'settings' ELSE 'offer' END
  WHERE candidate.occurred_at >= ${rangeStart} AND candidate.occurred_at < ${rangeEnd} + ${stepWindow}
    AND (candidate.path = 'styles' OR candidate.occurred_at >= coverage.begins_at)
    AND ${buildEventPlatformsFilterSql("COALESCE(candidate.platform, 'unattributed')", filters.eventPlatforms)}
    ${buildPaywallActorFiltersSql(filters, "candidate")}
    ${buildPaywallExclusionSql("candidate.actor_id")}
), entries AS MATERIALIZED (
  SELECT path, actor_id, min(occurred_at) AS entered_at, min(occurred_at) + ${stepWindow} AS closes_at
  FROM eligible WHERE occurred_at < ${rangeEnd} GROUP BY path, actor_id
), settings_visits AS MATERIALIZED (
  SELECT actor_id, platform, app_version, occurred_at, closes_at
  FROM entries JOIN eligible USING (path, actor_id)
  WHERE path = 'subscription_settings' AND occurred_at < closes_at
), visit_coverage AS (
  SELECT count(*) AS settings_visits,
    count(*) FILTER (WHERE occurred_at >= tap_at) AS tap_covered_visits,
    count(*) FILTER (WHERE occurred_at >= tap_at AND occurred_at >= open_at) AS opening_covered_visits
  FROM settings_visits LEFT JOIN settings_tracking USING (platform, app_version)
), settings_counts AS (
  SELECT count(DISTINCT tap.actor_id) AS tapped, count(DISTINCT opened.actor_id) AS opened
  FROM (
    SELECT actor_id, platform, min(occurred_at) AS visited_at, closes_at
    FROM settings_visits GROUP BY actor_id, platform, closes_at
  ) AS visit
  JOIN settings_events AS tap ON tap.actor_id = visit.actor_id AND tap.platform = visit.platform
    AND tap.event_name = 'premium_settings_tapped' AND tap.occurred_at >= visit.visited_at AND tap.occurred_at < visit.closes_at
  LEFT JOIN settings_events AS opened ON opened.actor_id = tap.actor_id AND opened.platform = tap.platform
    AND opened.presentation_id = tap.presentation_id AND opened.event_name = 'paywall_opened'
    AND opened.occurred_at >= tap.occurred_at AND opened.occurred_at < visit.closes_at
), style_previews AS MATERIALIZED (
  SELECT preview.actor_id, preview.platform, preview.preview_id, preview.occurred_at, entries.closes_at
  FROM entries JOIN event_rows AS preview USING (actor_id)
  WHERE entries.path = 'styles' AND preview.event_name = 'style_preview_started' AND preview.origin = 'client'
    AND preview.occurred_at < entries.closes_at AND EXISTS (
      SELECT 1 FROM eligible AS opened WHERE opened.path = 'styles' AND opened.actor_id = preview.actor_id
        AND opened.platform = preview.platform AND opened.occurred_at <= preview.occurred_at
    )
), launches AS (
  SELECT entries.entered_at, activity.actor_id, activity.platform, activity.occurred_at, activity.event_id, activity.session_id,
    activity.user_id, activity.trust_level, activity.request_id, activity.launch_type, activity.app_version,
    count(*) OVER (
      PARTITION BY activity.user_id, activity.platform, activity.session_id, activity.request_id,
        (activity.launch_type IS DISTINCT FROM 'warm')
    ) AS request_opens,
    lead(activity.occurred_at) OVER (
      -- A claim can finish after a warm return to the same session.
      PARTITION BY activity.actor_id, activity.platform, activity.session_id, (activity.launch_type IS DISTINCT FROM 'warm')
      ORDER BY activity.occurred_at, activity.event_id
    ) AS next_open,
    ((activity.occurred_at AT TIME ZONE COALESCE(zone.name, 'UTC')) - ${dayBoundary})::date AS launch_day
  FROM entries JOIN activity USING (actor_id)
  LEFT JOIN pg_catalog.pg_timezone_names AS zone ON zone.name = activity.timezone
  WHERE entries.path = 'app_open' AND activity.event_name = 'app_opened'
    AND activity.occurred_at > entries.entered_at AND activity.occurred_at < entries.closes_at
), later_opens AS MATERIALIZED (
  SELECT opened.* FROM launches AS opened JOIN eligible AS candidate USING (actor_id)
  WHERE candidate.path = 'app_open' AND candidate.occurred_at = opened.entered_at
    AND opened.launch_day > candidate.study_day
), cues AS MATERIALIZED (
  -- Repeated previews and chats may lead to different presentations, all on the original clock.
  SELECT path, actor_id, candidate.platform, candidate.occurred_at, NULL::text AS presentation_id,
    candidate.app_version, NULL::uuid AS launch_id, NULL::timestamptz AS client_occurred_at
  FROM entries JOIN eligible AS candidate USING (path, actor_id)
  WHERE path IN ('ai_limit', 'subscription_settings') AND candidate.occurred_at < closes_at
  UNION ALL
  SELECT 'app_open', actor_id, platform, occurred_at, NULL, app_version, event_id, NULL FROM later_opens
  UNION ALL
  SELECT path, actor_id, cue.platform, cue.occurred_at, cue.presentation_id, cue.app_version, NULL, cue.client_occurred_at
  FROM entries JOIN eligible AS candidate USING (path, actor_id)
  JOIN event_rows AS cue USING (actor_id)
  WHERE path = 'chat_result' AND cue.origin = 'client' AND cue.platform = candidate.platform
    AND cue.occurred_at >= candidate.occurred_at AND cue.occurred_at < closes_at
    AND cue.event_name = 'paywall_hint_shown' AND cue.entry_point = 'chat_result'
    AND cue.content_version = '${paywallContentVersion}' AND cue.created_card_count = candidate.cards::text
  UNION ALL
  SELECT 'styles', actor_id, platform, kept.occurred_at, kept.presentation_id, kept.app_version, NULL, kept.client_occurred_at
  FROM style_previews AS preview JOIN event_rows AS kept USING (actor_id, platform, preview_id)
  WHERE kept.event_name = 'style_preview_keep_requested' AND kept.origin = 'client'
    AND kept.occurred_at >= preview.occurred_at AND kept.occurred_at < preview.closes_at
), price_candidates AS MATERIALIZED (
  SELECT * FROM impressions WHERE price_visible AND entry_point <> 'review' AND review_stage IS NULL
), path_prices AS (
  SELECT DISTINCT cue.path, cue.actor_id, shown.event_id
  FROM cues AS cue JOIN entries USING (path, actor_id)
  LEFT JOIN price_candidates AS shown ON shown.actor_id = cue.actor_id
    -- The monthly balance follows the person across devices.
    AND (cue.path = 'ai_limit' OR cue.platform IS NULL OR cue.platform = shown.platform)
    AND shown.shown_at >= cue.occurred_at AND shown.shown_at < closes_at
    AND (cue.path NOT IN ('styles', 'chat_result') OR shown.presentation_id = cue.presentation_id)
    AND (shown.entry_point = cue.path OR (cue.path = 'styles'
      AND shown.entry_point IN ${styleEntryPoints}))
)`;
}

function buildConfirmationCtes(): string {
  return `${buildOneTimePaymentEventsCteSql()}, confirmations AS (
  SELECT fact.event_id, fact.actor_id, fact.provider, fact.occurred_at, 'subscription' AS kind
  FROM event_rows AS fact JOIN billing.purchases AS purchase ON purchase.provider = fact.provider
    AND purchase.environment = 'production' AND purchase.kind = 'subscription' AND purchase.tier = 'premium'
    AND fact.event_id = analytics.derive_server_event_id('trial_started', ARRAY[purchase.purchase_id::text])
  WHERE fact.event_name = 'trial_started' AND fact.origin = 'server' AND fact.trust_level = 'server_derived'
    AND fact.tier = 'premium'
  UNION ALL
  SELECT sale.event_id, sale.user_id, sale.provider, sale.event_at, 'one_time'
  FROM one_time_events AS sale
  WHERE sale.event_name = 'purchase_completed' AND sale.amount_micros > 0 AND sale.identified AND sale.event_at <= now()
    ${buildMergedGuestExclusionSql("sale.user_id")}
    ${buildMergedGuestExclusionSql("sale.recorded_id")}
), requests AS (
  SELECT request.*, lead(occurred_at) OVER (
    PARTITION BY actor_id, platform, presentation_id, kind ORDER BY occurred_at, event_id
  ) AS next_request
  FROM event_rows AS request WHERE event_name = 'purchase_started' AND origin = 'client'
), possible_requests AS (
  -- A Stripe cancel redirect can leave Checkout open. Without a session ID even a later
  -- completion cannot distinguish retries, so keep every such request in the uniqueness check.
  SELECT request.* FROM requests AS request
  WHERE NOT EXISTS (
    SELECT 1 FROM event_rows AS finish
    WHERE finish.event_name = 'purchase_finished' AND finish.origin = 'client'
      AND finish.actor_id = request.actor_id AND finish.platform = request.platform
      AND finish.presentation_id = request.presentation_id AND finish.kind = request.kind
      AND finish.entry_point IS NOT DISTINCT FROM request.entry_point
      AND finish.content_version IS NOT DISTINCT FROM request.content_version
      AND (finish.outcome = 'failed' OR (finish.outcome = 'cancelled' AND request.platform <> 'web'))
      AND finish.occurred_at >= request.occurred_at
      AND (request.next_request IS NULL OR finish.occurred_at < request.next_request)
  )
), matches AS (
  -- Include unlinked requests and all dates before deciding whether attribution is unique in both directions.
  SELECT request.event_id, fact.kind, fact.occurred_at AS confirmed_at,
    count(*) OVER (PARTITION BY fact.event_id) AS requests,
    count(*) OVER (PARTITION BY request.event_id) AS results
  FROM confirmations AS fact JOIN possible_requests AS request ON request.actor_id = fact.actor_id
    AND request.platform = ${buildPaymentProviderPlatformSql("fact.provider")}
    AND (request.kind = fact.kind OR request.kind IS NULL)
    AND (fact.kind <> 'subscription' OR request.offer_type IS DISTINCT FROM 'standard')
    AND fact.occurred_at >= request.occurred_at AND fact.occurred_at < request.occurred_at + ${stepWindow}
  WHERE NOT EXISTS (
    SELECT 1 FROM event_rows AS recovery WHERE recovery.event_name = 'purchase_restore_finished'
      AND recovery.actor_id = request.actor_id AND recovery.platform = request.platform
      AND recovery.outcome = 'restored' AND recovery.occurred_at BETWEEN request.occurred_at AND fact.occurred_at
  )
), ${playLaunchesSql}, actions AS MATERIALIZED (
  SELECT flow.shown_event_id, flow.kind, flow.occurred_at, flow.chose_product, flow.checkout, matched.confirmed_at,
    flow.event_id, flow.offer_type, flow.platform, play.launched_at, play.launch_covered
  FROM linked_flow AS flow
  LEFT JOIN play_launches AS play ON play.event_id = flow.event_id
  LEFT JOIN matches AS matched ON matched.event_id = flow.event_id AND matched.kind = flow.kind
    AND matched.requests = 1 AND matched.results = 1
  WHERE flow.origin = 'client' AND flow.presentation_id IS NOT NULL AND flow.review_stage IS NULL
    AND (flow.chose_product OR flow.checkout)
)`;
}

export function buildPaymentPathsSql(filters: AnalyticsFilterState): string {
  const { from, to } = assertValidDateRange(filters.dateRange, paymentPathsReportLabel);
  const rangeStart = `(${escapeSqlStringLiteral(from)}::date)::timestamp AT TIME ZONE 'UTC'`;
  const rangeEnd = `(${escapeSqlStringLiteral(to)}::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC'`;
  return `WITH ${buildPaywallEventCtes(filters, "now()")}, ${buildFreeChatCtes(`${rangeEnd} + ${stepWindow}`)},
${buildActivityCtes(rangeStart, rangeEnd)}, ${buildEntryCtes(filters, rangeStart, rangeEnd)},
${openingCountsSql}, ${buildConfirmationCtes()}, paths(path, entry_path, kind) AS (
  VALUES ('ai_limit', 'ai_limit', 'subscription'),
    ('app_open', 'app_open', 'subscription'),
    ('chat_result', 'chat_result', 'subscription'),
    ('subscription_settings', 'subscription_settings', 'subscription'),
    ('settings_styles', 'subscription_settings', 'one_time'),
    ('styles', 'styles', 'one_time')
), people AS (
  SELECT paths.path, actor_id, closes_at,
    bool_or(price.actor_id IS NOT NULL) AS advanced, bool_or(price.event_id IS NOT NULL) AS priced,
    bool_or(action.chose_product) AS chosen, bool_or(action.checkout) AS checkout,
    bool_or(action.checkout AND action.confirmed_at < closes_at) AS confirmed,
    bool_or(action.platform = 'android') FILTER (WHERE action.checkout) AS android_checkout,
    bool_or(action.launched_at >= entered_at AND action.launched_at < closes_at) FILTER (WHERE action.checkout) AS launched,
    bool_or(action.launch_covered IS TRUE) FILTER (WHERE action.checkout) AS any_launch_covered,
    bool_and(action.launch_covered IS TRUE) FILTER (WHERE action.checkout) AS all_launch_covered,
    -- Keep the matched trial's request, including an unknown offer, ahead of any later retries.
    (array_agg(CASE WHEN action.offer_type IN ('free_trial', 'standard') THEN action.offer_type ELSE 'unknown' END
      ORDER BY (action.confirmed_at < closes_at) IS TRUE DESC, action.occurred_at DESC, action.event_id DESC)
      FILTER (WHERE action.checkout AND paths.kind = 'subscription'))[1] AS offer
  FROM entries LEFT JOIN path_prices AS price USING (path, actor_id)
  JOIN paths ON paths.entry_path = entries.path
  LEFT JOIN actions AS action ON action.shown_event_id = price.event_id AND action.occurred_at < closes_at
    AND action.kind = paths.kind
  GROUP BY paths.path, actor_id, closes_at
), ${appOpenOutcomesSql}, counts AS (
  SELECT paths.path, count(actor_id) AS entered, count(*) FILTER (WHERE closes_at > now()) AS maturing,
    count(*) FILTER (WHERE advanced) AS advanced, count(*) FILTER (WHERE priced) AS priced,
    count(*) FILTER (WHERE chosen) AS chosen, count(*) FILTER (WHERE checkout) AS checkout,
    count(*) FILTER (WHERE confirmed) AS confirmed,
    count(*) FILTER (WHERE android_checkout) AS android_checkout,
    CASE WHEN bool_or(launched OR any_launch_covered) THEN count(*) FILTER (WHERE launched) END AS checkout_launched,
    count(*) FILTER (WHERE checkout AND NOT all_launch_covered) > 0 AS launch_partial,
    count(*) FILTER (WHERE offer = 'free_trial') AS free_trial_checkout,
    count(*) FILTER (WHERE offer = 'free_trial' AND confirmed) AS free_trial_confirmed,
    count(*) FILTER (WHERE offer = 'standard') AS standard_checkout,
    count(*) FILTER (WHERE offer = 'unknown') AS unknown_checkout,
    count(*) FILTER (WHERE offer = 'unknown' AND confirmed) AS unknown_confirmed
  FROM paths LEFT JOIN people USING (path) GROUP BY paths.path
), path_summary AS (
  SELECT counts.*, openings.hint_tapped, openings.paywall_opened,
    COALESCE(openings.tap_partial, false) AS tap_partial,
    COALESCE(openings.opening_partial, false) AS opening_partial
  FROM counts LEFT JOIN opening_counts AS openings USING (path)
), direct AS (
  SELECT count(DISTINCT shown.actor_id) AS buyers FROM price_candidates AS shown
  JOIN actions AS action ON action.shown_event_id = shown.event_id AND action.kind = 'one_time' AND action.checkout
  WHERE shown.entry_point IN ('subscription_settings', 'app_open', 'chat_result')
    AND action.confirmed_at >= ${rangeStart} AND action.confirmed_at < ${rangeEnd}
    AND action.confirmed_at < shown.shown_at + ${stepWindow}
    AND ${buildEventPlatformsFilterSql("shown.platform", filters.eventPlatforms)}
    ${buildPaywallActorFiltersSql(filters, "shown")}
    AND NOT EXISTS (
      SELECT 1 FROM event_rows AS kept WHERE kept.event_name = 'style_preview_keep_requested'
        AND kept.actor_id = shown.actor_id AND kept.presentation_id = shown.presentation_id
    )
)
SELECT (SELECT jsonb_object_agg(path, path_summary) FROM path_summary) AS paths, direct.buyers AS direct_styles_buyers,
  settings_counts.tapped AS settings_tapped, settings_counts.opened AS settings_opened,
  (SELECT jsonb_object_agg(platform, to_char(begins_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')) FROM settings_rollout) AS settings_coverage,
  visit_coverage.settings_visits, visit_coverage.tap_covered_visits, visit_coverage.opening_covered_visits,
  (SELECT count(*) FROM open_outcomes WHERE eligible) AS eligible_without_price,
  COALESCE((SELECT jsonb_object_agg(reason, people) FROM open_reasons), '{}'::jsonb) AS open_reasons,
  (SELECT jsonb_object_agg(platform, to_char(begins_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')) FROM app_open_rollout) AS open_coverage,
  (SELECT count(DISTINCT actor_id) FROM style_previews) AS style_previewers,
  (SELECT jsonb_object_agg(platform, to_char(begins_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')) FROM offer_rollout) AS coverage,
  (SELECT jsonb_object_agg(platform, to_char(begins_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')) FROM style_rollout) AS style_coverage
FROM direct CROSS JOIN settings_counts CROSS JOIN visit_coverage`;
}
