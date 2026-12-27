import { createContext, useContext, type JSX } from "react";
import { FunnelsLink } from "../reports/funnels/FunnelsLink";
import {
  analyticsAreaLabels,
  analyticsAreas,
  chartAnnotationsPath,
  eventsPath,
  getAnalyticsAreaPath,
  isFunnelArea,
  usersPath,
  type AnalyticsArea,
} from "../routing";
import { AdminLink } from "./AdminLink";

export type AdminNavigationPage = AnalyticsArea | "users" | "events" | "chart-annotations";

const analyticsAreaTestIds: Readonly<Record<AnalyticsArea, string | undefined>> = {
  "level-1-metrics": "analytics-level-1-metrics-tab",
  general: undefined,
  "payment-paths": "analytics-payment-paths-tab",
  journeys: "analytics-journeys-tab",
  "user-paths": "analytics-user-paths-tab",
  "review-prompts": "analytics-review-prompts-tab",
  "study-depth": "analytics-study-depth-tab",
  audience: "analytics-audience-tab",
  "ai-usage": "analytics-ai-usage-tab",
  "agent-activity": "analytics-agent-activity-tab",
  mcp: "analytics-mcp-tab",
};

export const McpSearchContext = createContext("");

export function AdminNavigation(props: Readonly<{
  activePage: AdminNavigationPage;
  /** Appended to the Level 1 metrics tab's link: a Details page's selection, or empty. */
  levelOneMetricsSearch: string;
  onNavigate: (path: string) => void;
}>): JSX.Element {
  const mcpSearch = useContext(McpSearchContext);
  return (
    <nav className="analytics-navigation" aria-label="Admin sections">
      {analyticsAreas.map((area) => {
        const Link = isFunnelArea(props.activePage) && isFunnelArea(area) ? FunnelsLink : AdminLink;
        const search = area === "level-1-metrics" ? props.levelOneMetricsSearch : area === "mcp" ? mcpSearch : "";
        return (
          <Link
            key={area}
            testId={analyticsAreaTestIds[area]}
            className={props.activePage === area ? "active" : ""}
            path={`${getAnalyticsAreaPath(area)}${search}`}
            ariaCurrent={props.activePage === area ? "page" : undefined}
            onNavigate={props.onNavigate}
          >{analyticsAreaLabels[area]}</Link>
        );
      })}
      <AdminLink
        testId="admin-users-tab"
        className={props.activePage === "users" ? "active" : ""}
        path={usersPath}
        ariaCurrent={props.activePage === "users" ? "page" : undefined}
        onNavigate={props.onNavigate}
      >Users</AdminLink>
      <AdminLink
        testId="admin-events-tab"
        className={props.activePage === "events" ? "active" : ""}
        path={eventsPath}
        ariaCurrent={props.activePage === "events" ? "page" : undefined}
        onNavigate={props.onNavigate}
      >Events</AdminLink>
      <AdminLink
        testId="admin-chart-annotations-tab"
        className={props.activePage === "chart-annotations" ? "active" : ""}
        path={chartAnnotationsPath}
        ariaCurrent={props.activePage === "chart-annotations" ? "page" : undefined}
        onNavigate={props.onNavigate}
      >Chart annotations</AdminLink>
    </nav>
  );
}
