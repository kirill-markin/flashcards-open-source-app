import { appOpenLaunchMatchSql } from "./appOpenDecisions";
import { paywallContentVersion } from "./attributionQuery";
import { styleEntryPoints } from "./query";

export const trackedStepsSql = `tracked_steps AS MATERIALIZED (
  SELECT * FROM event_rows
  WHERE origin = 'client' AND platform IN ('ios', 'android', 'web') AND review_stage IS NULL
    AND content_version = '${paywallContentVersion}' AND pg_catalog.pg_input_is_valid(presentation_id, 'uuid')
    AND (entry_point IN ('ai_limit', 'app_open', 'chat_result', 'subscription_settings')
      OR entry_point IN ${styleEntryPoints})
    AND ((event_name = 'paywall_hint_tapped' AND entry_point = 'chat_result' AND screen = 'ai')
      OR (event_name = 'paywall_opened' AND entry_point <> 'subscription_settings')
      OR (event_name = 'checkout_launched' AND platform = 'android' AND kind IN ('subscription', 'one_time')))
)`;

export const openingCountsSql = `opening_tracking AS (
  SELECT platform, app_version, entry_point,
    min(occurred_at) FILTER (WHERE event_name = 'paywall_hint_tapped') AS tap_at,
    min(occurred_at) FILTER (WHERE event_name = 'paywall_opened') AS open_at
  -- A server-side limit can lead to any device. Web releases can share a version.
  FROM tracked_steps WHERE platform <> 'web' AND app_version <> '' AND entry_point <> 'ai_limit'
  GROUP BY platform, app_version, entry_point
), opening_links AS (
  -- A presentation stays on one device. Independent batch corrections can reverse its steps.
  SELECT cue.path, cue.actor_id, cue.occurred_at, tracking.tap_at, tracking.open_at,
    opened.session_id, tap.event_id IS NOT NULL AS tapped, wall.event_id IS NOT NULL AS opened,
    -- A tap can confirm its own hint in the same handler and millisecond.
    tap.event_id IS NULL OR tap.client_occurred_at >= cue.client_occurred_at AS tap_ordered,
    wall.event_id IS NULL OR CASE cue.path
      WHEN 'chat_result' THEN wall.client_occurred_at > tap.client_occurred_at
      WHEN 'styles' THEN wall.client_occurred_at > cue.client_occurred_at
      ELSE true END AS opening_ordered
  FROM cues AS cue JOIN entries USING (path, actor_id)
  LEFT JOIN later_opens AS opened ON opened.event_id = cue.launch_id
  LEFT JOIN tracked_steps AS tap ON cue.path = 'chat_result' AND tap.event_name = 'paywall_hint_tapped'
    AND tap.actor_id = cue.actor_id AND tap.platform = cue.platform AND tap.presentation_id = cue.presentation_id
    AND tap.occurred_at >= entries.entered_at AND tap.occurred_at < entries.closes_at
  LEFT JOIN tracked_steps AS wall ON wall.event_name = 'paywall_opened' AND wall.actor_id = cue.actor_id
    AND wall.occurred_at >= entries.entered_at AND wall.occurred_at < entries.closes_at
    AND (cue.path = 'ai_limit' OR wall.platform = cue.platform)
    AND ((cue.path = 'ai_limit' AND wall.entry_point = 'ai_limit' AND wall.occurred_at >= cue.occurred_at)
      OR (cue.path = 'chat_result' AND wall.entry_point = 'chat_result'
        AND wall.presentation_id = tap.presentation_id)
      OR (cue.path = 'styles' AND wall.entry_point IN ${styleEntryPoints} AND wall.presentation_id = cue.presentation_id)
      OR (cue.path = 'app_open' AND wall.entry_point = 'app_open' AND ${appOpenLaunchMatchSql("wall")}))
  -- Keep has no route. Only the matching presentation can identify which style was offered.
  LEFT JOIN price_candidates AS style ON cue.path = 'styles' AND style.entry_point IN ${styleEntryPoints}
    AND style.actor_id = cue.actor_id AND style.platform = cue.platform AND style.presentation_id = cue.presentation_id
    AND style.shown_at >= entries.entered_at AND style.shown_at < entries.closes_at
    AND style.client_occurred_at > cue.client_occurred_at
  LEFT JOIN opening_tracking AS tracking ON tracking.platform = cue.platform AND tracking.app_version = cue.app_version
    AND tracking.entry_point = CASE WHEN cue.path = 'styles' THEN COALESCE(wall.entry_point, style.entry_point) ELSE cue.path END
  WHERE cue.path <> 'subscription_settings' AND (cue.path <> 'app_open' OR opened.launch_type IS DISTINCT FROM 'warm')
), opening_evidence AS (
  SELECT path, actor_id, tapped AND tap_ordered AS tapped, opened AND tap_ordered AND opening_ordered AS opened,
    (tap_ordered AND occurred_at >= tap_at) IS TRUE AS tap_covered,
    (tap_ordered AND opening_ordered AND occurred_at >= open_at
      AND (path <> 'app_open' OR session_id IS NOT NULL)
      AND (path <> 'chat_result' OR occurred_at >= tap_at)) IS TRUE AS opening_covered
  FROM opening_links
), opening_counts AS (
  SELECT path,
    CASE WHEN path = 'chat_result' AND bool_or(tapped OR tap_covered)
      THEN count(DISTINCT actor_id) FILTER (WHERE tapped) END AS hint_tapped,
    CASE WHEN bool_or(opened OR opening_covered) THEN count(DISTINCT actor_id) FILTER (WHERE opened) END AS paywall_opened,
    path = 'chat_result' AND NOT bool_and(tap_covered) AS tap_partial,
    NOT bool_and(opening_covered) AS opening_partial
  FROM opening_evidence GROUP BY path
)`;

export const playLaunchesSql = `play_tracking AS (
  SELECT app_version, entry_point, kind, min(occurred_at) AS launch_at
  FROM tracked_steps WHERE event_name = 'checkout_launched' AND app_version <> ''
  GROUP BY app_version, entry_point, kind
), play_requests AS (
  -- Keep the corrected retry clock for historical confirmations separate from Play ordering.
  SELECT request.*, row_number() OVER attempts = 1 AS first_start, lead(client_occurred_at) OVER attempts AS next_start,
    count(*) OVER (attempts RANGE BETWEEN CURRENT ROW AND CURRENT ROW) = 1 AS unique_start
  FROM requests AS request WHERE platform = 'android'
  WINDOW attempts AS (PARTITION BY actor_id, presentation_id, kind ORDER BY client_occurred_at)
), play_links AS (
  SELECT request.event_id, play.occurred_at AS launched_at,
    request.occurred_at >= tracking.launch_at AS covered,
    CASE
      WHEN NOT request.unique_start OR request.client_occurred_at IS NULL THEN false
      WHEN play.event_id IS NULL THEN true
      WHEN play.client_occurred_at IS NULL OR play.client_occurred_at <= request.client_occurred_at
        OR play.client_occurred_at = request.next_start THEN false
      ELSE NOT EXISTS (
        SELECT 1 FROM event_rows AS finish WHERE finish.event_name = 'purchase_finished' AND finish.origin = 'client'
          AND finish.actor_id = request.actor_id AND finish.platform = request.platform
          AND finish.presentation_id = request.presentation_id AND finish.kind = request.kind
          AND finish.entry_point = request.entry_point AND finish.content_version = request.content_version
          AND (finish.client_occurred_at BETWEEN request.client_occurred_at AND play.client_occurred_at
            OR finish.client_occurred_at IS NULL)
      )
    END AS ordered
  FROM play_requests AS request
  LEFT JOIN play_tracking AS tracking USING (app_version, entry_point, kind)
  LEFT JOIN tracked_steps AS play ON play.event_name = 'checkout_launched'
    AND play.actor_id = request.actor_id AND play.platform = request.platform
    AND play.presentation_id = request.presentation_id AND play.kind = request.kind AND play.entry_point = request.entry_point
    -- Retain ties on both sides of a retry so neither attempt can report a certain zero.
    AND (request.first_start OR play.client_occurred_at >= request.client_occurred_at) IS NOT FALSE
    AND (play.client_occurred_at <= request.next_start) IS NOT FALSE
  WHERE request.content_version = '${paywallContentVersion}'
), play_launches AS (
  SELECT event_id, bool_and(covered AND ordered) AS launch_covered,
    min(launched_at) FILTER (WHERE ordered) AS launched_at
  FROM play_links GROUP BY event_id
)`;
