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

function flag(row: AdminQueryRow, field: string): boolean {
  const value = row[field];
  if (typeof value !== "boolean") throw new Error(`${paymentPathsReportLabel} requires a boolean for ${field}.`);
  return value;
}

function readOffers(row: AdminQueryRow, name: string, checkout: number, confirmed: number) {
  const eligible = count(row, "free_trial_checkout");
  const eligibleTrials = count(row, "free_trial_confirmed");
  const standard = count(row, "standard_checkout");
  const unknown = count(row, "unknown_checkout");
  const unknownTrials = count(row, "unknown_confirmed");
  if (eligible + standard + unknown !== checkout || eligibleTrials + unknownTrials !== confirmed
    || eligibleTrials > eligible || unknownTrials > unknown) {
    throw new Error(`${paymentPathsReportLabel} offer groups must account for each checkout and trial for ${name}.`);
  }
  return { eligible, eligibleTrials, standard, unknown };
}

function readPath(paths: AdminQueryRow, name: string) {
  const row = paths[name];
  if (!isObjectValue(row)) throw new Error(`${paymentPathsReportLabel} requires the ${name} path.`);
  const entered = count(row, "entered");
  const advanced = count(row, "advanced");
  const checkout = count(row, "checkout");
  const confirmed = count(row, "confirmed");
  const androidCheckout = count(row, "android_checkout");
  const checkoutLaunched = parseActivityCount(row.checkout_launched, paymentPathsReportLabel, "checkout_launched");
  const hintTapped = parseActivityCount(row.hint_tapped, paymentPathsReportLabel, "hint_tapped");
  const paywallOpened = parseActivityCount(row.paywall_opened, paymentPathsReportLabel, "paywall_opened");
  if (androidCheckout > checkout || (checkoutLaunched !== null && (androidCheckout === 0 || checkoutLaunched > androidCheckout))) {
    throw new Error(`${paymentPathsReportLabel} returned inconsistent Play checkout counts for ${name}.`);
  }
  if ((hintTapped !== null && hintTapped > advanced) || (paywallOpened !== null && paywallOpened > advanced)
    || (name === "chat_result" && (paywallOpened ?? 0) > (hintTapped ?? 0))) {
    throw new Error(`${paymentPathsReportLabel} returned inconsistent tap or opening counts for ${name}.`);
  }
  return {
    entered, maturing: count(row, "maturing"), advanced, priced: count(row, "priced"), chosen: count(row, "chosen"),
    hintTapped, tapPartial: flag(row, "tap_partial"), paywallOpened, openingPartial: flag(row, "opening_partial"),
    checkout, androidCheckout, checkoutLaunched, launchPartial: flag(row, "launch_partial"), confirmed,
    offers: name === "styles" || name === "settings_styles" ? null : readOffers(row, name, checkout, confirmed),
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

export type PaymentPathCounts = ReturnType<typeof readPath>;

function trialSteps(path: PaymentPathCounts) {
  return { ...path, chosePremium: path.chosen, trial: path.confirmed };
}

function stylesSteps(path: PaymentPathCounts) {
  return { ...path, choseStyles: path.chosen, paid: path.confirmed };
}

function readSettingsSteps(row: AdminQueryRow, path: PaymentPathCounts) {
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
    tapped: tapped > 0 || tapCoveredVisits > 0 ? tapped : null,
    paywallOpened: paywallOpened > 0 || openingCoveredVisits > 0 ? paywallOpened : null,
    tapPartial: tapCoveredVisits < visits,
    openingPartial: openingCoveredVisits < visits,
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
  const settings = readPath(row.paths, "subscription_settings");
  const settingsSteps = readSettingsSteps(row, settings);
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
    settings: { ...trialSteps(settings), ...settingsSteps },
    settingsStyles: { ...stylesSteps(readPath(row.paths, "settings_styles")), ...settingsSteps },
    styles: {
      ...stylesSteps(styles), previewed: count(row, "style_previewers"), kept: styles.advanced,
    },
    // The standalone count uses the UTC charge date, not the funnel entry date.
    directStylesBuyers: count(row, "direct_styles_buyers"),
  };
}
