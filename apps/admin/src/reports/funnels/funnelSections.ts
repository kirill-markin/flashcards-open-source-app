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
import { JourneysFirstLaunchFunnelSection } from "../firstLaunchFunnel/DefaultFirstLaunchFunnelSection";
import { firstLaunchFunnelAnchor } from "../firstLaunchFunnel/firstLaunchFunnelAnchor";
import { paymentPathCharts } from "../paywallFunnel/paymentPathCharts";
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
  Section: JourneysFirstLaunchFunnelSection,
};

export const otherFunnelSections: ReadonlyArray<FunnelSectionDefinition> = [
  { anchor: catalogInstallFunnelAnchor, Section: CatalogInstallFunnelSection },
  { anchor: blogPlatformChoiceFunnelAnchor, Section: BlogPlatformChoiceFunnelSection },
  { anchor: signInFunnelAnchor, Section: SignInFunnelSection },
];

export const funnelAnchors: ReadonlyArray<FunnelAnchor<string>> = [
  firstLaunchFunnelSection.anchor,
  ...otherFunnelSections.map((section) => section.anchor),
  ...paymentPathCharts.map((chart) => chart.anchor),
];
