import { buildStudyAnsweredEventsFilterSql } from "../../../../backend/src/reviewMetricsSql";
import { buildInPredicateSql } from "../../filters/filterSql";
import { userPathEvents } from "./events";
import type { UserPathsOptions } from "./query";

// Count every screen and foreground interaction even when hidden. Background work such as
// scheduling notifications, sync failures and analytics delivery cannot restart the clock.
const clientActivity = [
  ...userPathEvents.map(({ id }) => id).filter((id) =>
    !id.startsWith("screen:") && id !== "inactive" && id !== "review_answered"),
  "screen_viewed", "permission_prompt_answered", "media_attached", "consent_prompt_shown",
  "consent_granted", "consent_declined", "signin_code_requested", "auth_code_form_shown",
  "auth_code_submitted", "auth_code_resend_requested", "auth_provider_requested",
  "first_review_onboarding_reset", "review_answer_failed", "review_menu_action", "review_menu_closed",
  "review_mode_selected", "review_queue_closed", "review_later_toggled", "review_timing_saved",
  "review_action_failed", "practice_card_shown", "style_settings_opened", "style_preview_started",
  "style_preview_keep_requested", "catalog_ai_deck_clicked", "catalog_install_clicked",
  "catalog_install_landed", "catalog_install_signin_started", "catalog_install_signin_code_requested",
  "catalog_install_signin_succeeded", "store_link_clicked", "store_qr_shown",
];

// The clients rotate sessions after 30 minutes of silence. Require exactly one candidate on the
// action's platform within that window, with no known device or OS conflicts.
// An unassigned action still interrupts silence but cannot supply a path step or own a gap.
function buildActivitySql(rangeStart: string, rangeEnd: string): string {
  return `observations AS (
  SELECT actor_id, platform, session_id, occurred_at, step, device_type, os_name
  FROM app_events
  WHERE occurred_at >= ${rangeStart} - INTERVAL '30 minutes'
    AND ${buildInPredicateSql("event_name", clientActivity)}
  UNION ALL
  SELECT actor_id, platform, NULL, occurred_at, event_name, device_type, os_name
  FROM analytics.product_events_resolved AS action
  WHERE origin = 'server' AND trust_level = 'server_derived' AND actor_id IS NOT NULL
    AND occurred_at >= ${rangeStart} AND occurred_at < ${rangeEnd}
    AND (event_name = 'ai_message_sent' OR (
      platform IN ('ios', 'android', 'web')
      AND ${buildStudyAnsweredEventsFilterSql("action")}
      AND (event_name = 'practice_answered' OR event_properties ->> 'source' = 'app')
    ))
), attributed AS (
  SELECT actor_id, platform, occurred_at, step,
    COALESCE(session_id, CASE WHEN MIN(session_id) OVER recent = MAX(session_id) OVER recent
      AND (device_type = MIN(device_type) FILTER (WHERE session_id IS NOT NULL) OVER recent) IS NOT FALSE
      AND (device_type = MAX(device_type) FILTER (WHERE session_id IS NOT NULL) OVER recent) IS NOT FALSE
      AND (os_name = MIN(os_name) FILTER (WHERE session_id IS NOT NULL) OVER recent) IS NOT FALSE
      AND (os_name = MAX(os_name) FILTER (WHERE session_id IS NOT NULL) OVER recent) IS NOT FALSE
      THEN MIN(session_id) OVER recent END) AS session_id
  FROM observations
  WINDOW recent AS (PARTITION BY actor_id, platform ORDER BY occurred_at
    RANGE BETWEEN INTERVAL '30 minutes' PRECEDING AND CURRENT ROW)
), activity AS (
  SELECT * FROM attributed WHERE occurred_at >= ${rangeStart}
)`;
}

export function buildPathStepsSql(options: UserPathsOptions, rangeStart: string, rangeEnd: string): string {
  const inactivity = options.eventIds.includes("inactive");
  if (!inactivity && !options.eventIds.includes("review_answered")) {
    return `steps AS (
  SELECT actor_id, platform, session_id, occurred_at, step, FALSE AS returned
  FROM app_events WHERE occurred_at >= ${rangeStart}
)`;
  }

  const activity = buildActivitySql(rangeStart, rangeEnd);
  const recorded = "SELECT actor_id, platform, session_id, occurred_at, step, FALSE AS returned FROM activity";
  if (!inactivity) return `${activity}, steps AS (\n  ${recorded}\n)`;

  // Silence and subsequent activity belong to a person, even in session mode. Apply the filters
  // to the session owning the last activity only after measuring the gap on every platform.
  return `${activity}, gaps AS (
  SELECT actor_id, MIN(platform) AS platform,
    CASE WHEN MIN(platform) = MAX(platform) AND MIN(session_id) = MAX(session_id)
      AND COUNT(session_id) = COUNT(*) THEN MIN(session_id) END AS session_id,
    occurred_at + INTERVAL '${options.inactiveMinutes} minutes' AS inactive_at,
    LEAD(occurred_at) OVER (PARTITION BY actor_id ORDER BY occurred_at) AS resumed_at
  FROM activity
  GROUP BY actor_id, occurred_at
), steps AS (
  ${recorded}
  UNION ALL
  SELECT actor_id, platform, session_id, inactive_at, 'inactive', resumed_at IS NOT NULL
  FROM gaps
  WHERE inactive_at < ${rangeEnd} AND (resumed_at IS NULL OR inactive_at <= resumed_at)
)`;
}
