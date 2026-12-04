import type { JSX } from "react";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import {
  BlogPlatformChoiceFunnelSection,
  blogPlatformChoiceFunnelAnchor,
} from "../blogFunnels/BlogPlatformChoiceFunnelSection";
import {
  CatalogInstallFunnelSection,
  catalogInstallFunnelAnchor,
} from "../catalogInstallFunnel/CatalogInstallFunnelSection";
import { FirstLaunchFunnelSection } from "../firstLaunchFunnel/FirstLaunchFunnelSection";
import { firstLaunchFunnelAnchor } from "../firstLaunchFunnel/firstLaunchFunnelAnchor";
import {
  PaywallFunnelSection,
  paywallFunnelAnchor,
} from "../paywallFunnel/PaywallFunnelSection";
import {
  SignInFunnelSection,
  signInFunnelAnchor,
} from "../signInFunnel/SignInFunnelSection";
import type { FunnelAnchor } from "./funnelAnchorUrl";

export type FunnelReportProps = Readonly<{
  config: AdminAppConfig;
  /** The selection the Journeys area applies; each funnel applies the fields it can answer and says which it cannot. */
  filters: AnalyticsFilterState;
  /** The shared selection is still settling after a filter change; a funnel waits it out rather than querying per click. */
  isRangeLoading: boolean;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>;

export type FunnelSectionProps = FunnelReportProps & Readonly<{
  /** Follows the card's Details link; `null` on the funnel's own Details page, which draws no Details button. */
  onDetailsNavigate: ((path: string) => void) | null;
}>;

export type FunnelSectionDefinition = Readonly<{
  anchor: FunnelAnchor<string>;
  Section: (props: FunnelSectionProps) => JSX.Element;
}>;

export const firstLaunchFunnelSection: FunnelSectionDefinition = {
  anchor: firstLaunchFunnelAnchor,
  Section: FirstLaunchFunnelSection,
};

export const otherFunnelSections: ReadonlyArray<FunnelSectionDefinition> = [
  { anchor: catalogInstallFunnelAnchor, Section: CatalogInstallFunnelSection },
  { anchor: blogPlatformChoiceFunnelAnchor, Section: BlogPlatformChoiceFunnelSection },
  { anchor: signInFunnelAnchor, Section: SignInFunnelSection },
  { anchor: paywallFunnelAnchor, Section: PaywallFunnelSection },
];

/**
 * A FUNNEL EXISTS FOR ONE MAIN USER FLOW, and each of its steps is written as the designed path rather
 * than as a union of every way that step could be reached. Where a flow genuinely splits, it becomes
 * its own funnel with its own first step.
 *
 * Each funnel also counts entries only from a fixed start date in its query, so no selection shows a
 * partial first day, and a funnel with a seven-day window warns while some entries are still inside it.
 */
export const funnelSections: ReadonlyArray<FunnelSectionDefinition> = [
  firstLaunchFunnelSection,
  ...otherFunnelSections,
];
