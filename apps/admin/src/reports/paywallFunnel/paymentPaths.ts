import { isObjectValue } from "../../../../backend/src/levelOneReports/reportValues";
import { runAdminQuery, type AdminQueryRow, type AdminQueryValue } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import { parseActivityCount, parseActivityDate } from "../reportValues";
import { errorReasons, skipReasons } from "./appOpenDecisions";
import { buildPaymentPathsSql, paymentPathsReportLabel } from "./paymentPathsSql";

export { buildPaymentPathsSql } from "./paymentPathsSql";

export const paymentPlatforms = ["ios", "android", "web"] as const;

function count(row: AdminQueryRow, field: string): number {
  const value = parseActivityCount(row[field] ?? null, paymentPathsReportLabel, field);
  if (value === null) throw new Error(`${paymentPathsReportLabel} requires a count for ${field}.`);
  return value;
}

function readPath(paths: AdminQueryRow, name: string) {
  const row = paths[name];
  if (!isObjectValue(row)) throw new Error(`${paymentPathsReportLabel} requires the ${name} path.`);
  return {
    entered: count(row, "entered"), maturing: count(row, "maturing"), advanced: count(row, "advanced"),
    priced: count(row, "priced"), chosen: count(row, "chosen"), checkout: count(row, "checkout"),
    confirmed: count(row, "confirmed"),
  };
}

function readCoverage(row: AdminQueryRow, field: string) {
  const coverage = row[field];
  if (coverage !== null && !isObjectValue(coverage)) {
    throw new Error(`${paymentPathsReportLabel} requires platform dates for ${field}.`);
  }
  const firstDay = (platform: string): string | null => {
    const value = coverage?.[platform];
    return value === undefined ? null : parseActivityDate(value, paymentPathsReportLabel, platform);
  };
  return { ios: firstDay("ios"), android: firstDay("android"), web: firstDay("web") };
}

function trialSteps(path: ReturnType<typeof readPath>) {
  const { entered, maturing, priced, chosen, checkout, confirmed } = path;
  return { entered, maturing, priced, chosePremium: chosen, checkout, trial: confirmed };
}

function readSettings(row: AdminQueryRow, path: ReturnType<typeof readPath>) {
  const tapped = count(row, "settings_tapped");
  const paywallOpened = count(row, "settings_opened");
  if (paywallOpened > tapped || tapped > path.entered) {
    throw new Error(`${paymentPathsReportLabel} requires Settings visits before taps and matching taps before openings.`);
  }
  const visits = count(row, "settings_visits");
  const tapCoveredVisits = count(row, "tap_covered_visits");
  const openingCoveredVisits = count(row, "opening_covered_visits");
  if (openingCoveredVisits > tapCoveredVisits || tapCoveredVisits > visits || visits < path.entered) {
    throw new Error(`${paymentPathsReportLabel} returned inconsistent tracking coverage for Settings visits.`);
  }
  return {
    ...trialSteps(path), tapped, paywallOpened,
    tapAvailable: tapped > 0 || tapCoveredVisits > 0,
    openingAvailable: paywallOpened > 0 || openingCoveredVisits > 0,
    partial: openingCoveredVisits < visits,
    coverage: readCoverage(row, "settings_coverage"),
  };
}

function readOpenReasons(reasons: AdminQueryValue, withoutPrice: number) {
  if (!isObjectValue(reasons)) throw new Error(`${paymentPathsReportLabel} requires app open reasons.`);
  const groups = [
    { label: "Skipped", labels: { warm: "Only returned from background", ...skipReasons } },
    { label: "Errors", labels: errorReasons },
    { label: "Unknown", labels: { unknown: "Older app or missing decision", missing_outcome: "Eligible, outcome missing" } },
  ].map(({ label, labels }) => {
    const details = Object.entries(labels).flatMap(([reason, name]) =>
      reasons[reason] === undefined ? [] : [{ name, people: count(reasons, reason) }]);
    return { label, details, total: details.reduce((sum, item) => sum + item.people, 0) };
  });
  if (groups.reduce((sum, group) => sum + group.total, 0) !== withoutPrice) {
    throw new Error(`${paymentPathsReportLabel} app open reasons must account for each return without a price.`);
  }
  return groups;
}

export type PaymentPathsReport = Awaited<ReturnType<typeof loadPaymentPathsReport>>;

export async function loadPaymentPathsReport(
  config: AdminAppConfig,
  filters: AnalyticsFilterState,
  signal: AbortSignal,
) {
  const response = await runAdminQuery(config, buildPaymentPathsSql(filters), signal);
  const row = response.resultSets[0]?.rows[0];
  if (response.resultSets.length !== 1 || response.resultSets[0]?.rows.length !== 1 || row === undefined
    || !isObjectValue(row.paths)) {
    throw new Error(`${paymentPathsReportLabel} requires one summary row with paths and coverage.`);
  }

  const appOpen = readPath(row.paths, "app_open");
  const chatResult = readPath(row.paths, "chat_result");
  const styles = readPath(row.paths, "styles");
  return {
    generatedAtUtc: response.executedAtUtc,
    coverage: readCoverage(row, "coverage"),
    styleCoverage: readCoverage(row, "style_coverage"),
    aiLimit: trialSteps(readPath(row.paths, "ai_limit")),
    appOpen: {
      ...trialSteps(appOpen), opened: appOpen.advanced,
      eligible: appOpen.priced + count(row, "eligible_without_price"),
      reasons: readOpenReasons(row.open_reasons, appOpen.advanced - appOpen.priced),
      coverage: readCoverage(row, "open_coverage"),
    },
    chatResult: { ...trialSteps(chatResult), hint: chatResult.advanced },
    settings: readSettings(row, readPath(row.paths, "subscription_settings")),
    styles: {
      entered: styles.entered, maturing: styles.maturing, previewed: count(row, "style_previewers"),
      kept: styles.advanced, priced: styles.priced,
      choseStyles: styles.chosen, checkout: styles.checkout, paid: styles.confirmed,
    },
    // The standalone count uses the UTC charge date, not the funnel entry date.
    directStylesBuyers: count(row, "direct_styles_buyers"),
  };
}
