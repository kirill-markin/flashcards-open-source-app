import { reviewPromptIds, type ReviewPromptId } from "./reports/reviewPrompts/reviewPromptDefinitions";

export const analyticsAreas = [
  "level-1-metrics",
  "payment-paths",
  "journeys",
  "user-paths",
  "review-prompts",
  "study-depth",
  "general",
  "audience",
  "ai-usage",
  "agent-activity",
  "mcp",
] as const;

export type AnalyticsArea = (typeof analyticsAreas)[number];

/** Where `/` and `/analytics` land. */
export const defaultAnalyticsArea: AnalyticsArea = "level-1-metrics";

export const analyticsAreaLabels: Readonly<Record<AnalyticsArea, string>> = {
  "level-1-metrics": "Level 1 metrics",
  general: "General",
  "payment-paths": "Payment paths",
  journeys: "General journeys",
  "user-paths": "User paths",
  "review-prompts": "Review prompts",
  "study-depth": "Study depth",
  audience: "Audience",
  "ai-usage": "Study vs AI",
  "agent-activity": "Agent activity",
  mcp: "MCP",
};

/** The Level 1 charts that have a Details page, by the slug of its path. */
export const levelOneMetricDetails = ["first-launch", "who-saw-us", "who-opened-the-app", "who-studied", "who-paid-us"] as const;

export type LevelOneMetricDetail = (typeof levelOneMetricDetails)[number];

export const funnelDetails = ["first-launch", "paywall"] as const;

export type FunnelDetail = (typeof funnelDetails)[number];

/** The Who saw us datasets with a page of their own under its Details picker, by the slug of its path. */
export const whoSawUsDatasets = ["web", "app-store", "google-play"] as const;

export type WhoSawUsDataset = (typeof whoSawUsDatasets)[number];

export const userPageTabs = ["profile", "activity", "chats", "cards"] as const;

export type UserPageTab = (typeof userPageTabs)[number];

export const userPageTabLabels: Readonly<Record<UserPageTab, string>> = {
  profile: "Profile",
  activity: "Activity",
  chats: "Chats",
  cards: "Cards",
};

export type AdminRoute =
  | Readonly<{ kind: "analyticsArea"; area: AnalyticsArea }>
  | Readonly<{ kind: "levelOneMetricDetails"; metric: LevelOneMetricDetail }>
  | Readonly<{ kind: "whoSawUsDataset"; dataset: WhoSawUsDataset }>
  /** Per-listing App Store product page views and first-time downloads, under the App Store dataset page. */
  | Readonly<{ kind: "appStoreProductPages" }>
  | Readonly<{ kind: "funnelDetails"; funnelId: FunnelDetail }>
  | Readonly<{ kind: "retentionDetails" }>
  | Readonly<{ kind: "reviewPromptDetails"; promptId: ReviewPromptId }>
  | Readonly<{ kind: "users" }>
  | Readonly<{ kind: "user"; userId: string; tab: UserPageTab }>
  /** One chat opened from the Chats tab, a path of its own so Back returns to the list. */
  | Readonly<{ kind: "userChat"; userId: string; sessionId: string }>
  | Readonly<{ kind: "events" }>
  | Readonly<{ kind: "event"; eventId: string }>
  | Readonly<{ kind: "chartAnnotations" }>
  | Readonly<{ kind: "notFound"; pathname: string }>;

const rootPath = "/";

const analyticsIndexPath = "/analytics";

export const usersPath = "/users";

export const eventsPath = "/events";

export const chartAnnotationsPath = "/chart-annotations";

export function getAnalyticsAreaPath(area: AnalyticsArea): string {
  return `${analyticsIndexPath}/${area}`;
}

export function getLevelOneMetricDetailsPath(metric: LevelOneMetricDetail): string {
  return `${getAnalyticsAreaPath("level-1-metrics")}/${metric}`;
}

export function getWhoSawUsDatasetPath(dataset: WhoSawUsDataset): string {
  return `${getLevelOneMetricDetailsPath("who-saw-us")}/${dataset}`;
}

export const appStoreProductPagesPath = `${getWhoSawUsDatasetPath("app-store")}/product-pages`;

export type FunnelArea = "payment-paths" | "journeys";

export function isFunnelArea(area: string): area is FunnelArea {
  return area === "payment-paths" || area === "journeys";
}

export function getFunnelDetailsArea(funnelId: FunnelDetail): FunnelArea {
  return funnelId === "paywall" ? "payment-paths" : "journeys";
}

export function getFunnelDetailsPath(funnelId: FunnelDetail): string {
  return `${getAnalyticsAreaPath(getFunnelDetailsArea(funnelId))}/${funnelId}`;
}

export const retentionDetailsPath = `${getAnalyticsAreaPath("journeys")}/retention`;

export function getReviewPromptDetailsPath(promptId: ReviewPromptId): string {
  return `${getAnalyticsAreaPath("review-prompts")}/${promptId}`;
}

/** The funnel's Details page id, or `undefined` for a funnel that has none. */
export function findFunnelDetail(funnelId: string): FunnelDetail | undefined {
  return funnelDetails.find((candidateFunnelId) => candidateFunnelId === funnelId);
}

/** `userId` is a raw `org.user_settings.user_id` or an analytics `actor_id`, encoded as one segment. */
export function getUserPath(userId: string, tab: UserPageTab): string {
  return `${usersPath}/${encodeURIComponent(userId)}/${tab}`;
}

export function getUserChatPath(userId: string, sessionId: string): string {
  return `${getUserPath(userId, "chats")}/${encodeURIComponent(sessionId)}`;
}

/** `eventId` is an `analytics.product_events_resolved.event_id`, encoded as one segment. */
export function getEventPath(eventId: string): string {
  return `${eventsPath}/${encodeURIComponent(eventId)}`;
}

/**
 * Canonical path of a route. An unknown path is its own canonical form, so a not-found URL is shown
 * as the visitor typed it instead of being rewritten.
 */
export function getAdminRoutePath(route: AdminRoute): string {
  switch (route.kind) {
    case "analyticsArea":
      return getAnalyticsAreaPath(route.area);
    case "levelOneMetricDetails":
      return getLevelOneMetricDetailsPath(route.metric);
    case "whoSawUsDataset":
      return getWhoSawUsDatasetPath(route.dataset);
    case "appStoreProductPages":
      return appStoreProductPagesPath;
    case "funnelDetails":
      return getFunnelDetailsPath(route.funnelId);
    case "retentionDetails":
      return retentionDetailsPath;
    case "reviewPromptDetails":
      return getReviewPromptDetailsPath(route.promptId);
    case "users":
      return usersPath;
    case "user":
      return getUserPath(route.userId, route.tab);
    case "userChat":
      return getUserChatPath(route.userId, route.sessionId);
    case "events":
      return eventsPath;
    case "event":
      return getEventPath(route.eventId);
    case "chartAnnotations":
      return chartAnnotationsPath;
    case "notFound":
      return route.pathname;
  }
}

function stripTrailingSlashes(pathname: string): string {
  const trimmedPathname = pathname.replace(/\/+$/u, "");
  return trimmedPathname === "" ? rootPath : trimmedPathname;
}

const userPathPattern = /^\/users\/([^/]+)(?:\/([^/]+))?$/u;

const userChatPathPattern = /^\/users\/([^/]+)\/chats\/([^/]+)$/u;

/** A user path without a tab opens the Profile tab, whose path is then the canonical one. */
function parseUserRoute(normalizedPathname: string): AdminRoute | null {
  try {
    const chatMatch = userChatPathPattern.exec(normalizedPathname);
    if (chatMatch !== null) {
      return { kind: "userChat", userId: decodeURIComponent(chatMatch[1]), sessionId: decodeURIComponent(chatMatch[2]) };
    }
    const match = userPathPattern.exec(normalizedPathname);
    if (match === null) {
      return null;
    }
    const tab = match[2] === undefined ? "profile" : userPageTabs.find((candidateTab) => candidateTab === match[2]);
    if (tab === undefined) {
      return null;
    }
    return { kind: "user", userId: decodeURIComponent(match[1]), tab };
  } catch (error) {
    if (error instanceof URIError) {
      return null;
    }
    throw error;
  }
}

const eventPathPattern = /^\/events\/([^/]+)$/u;

function parseEventRoute(normalizedPathname: string): AdminRoute | null {
  const match = eventPathPattern.exec(normalizedPathname);
  if (match === null) {
    return null;
  }
  try {
    return { kind: "event", eventId: decodeURIComponent(match[1]) };
  } catch (error) {
    if (error instanceof URIError) {
      return null;
    }
    throw error;
  }
}

const legacyJourneysPathPattern = /^\/analytics\/funnels(?=\/|$)/u;
const legacyPaywallDetailsPath = `${getAnalyticsAreaPath("journeys")}/paywall`;
const legacyRetentionDetailsPath = `${getAnalyticsAreaPath("level-1-metrics")}/who-came-back`;

export function parseAdminRoute(pathname: string): AdminRoute {
  const strippedPathname = stripTrailingSlashes(pathname)
    .replace(legacyJourneysPathPattern, getAnalyticsAreaPath("journeys"));
  if (strippedPathname === legacyPaywallDetailsPath) {
    return { kind: "funnelDetails", funnelId: "paywall" };
  }
  const normalizedPathname = strippedPathname === legacyRetentionDetailsPath ? retentionDetailsPath : strippedPathname;

  if (normalizedPathname === rootPath || normalizedPathname === analyticsIndexPath) {
    return { kind: "analyticsArea", area: defaultAnalyticsArea };
  }

  if (normalizedPathname === usersPath) {
    return { kind: "users" };
  }

  const userRoute = parseUserRoute(normalizedPathname);
  if (userRoute !== null) {
    return userRoute;
  }

  if (normalizedPathname === eventsPath) {
    return { kind: "events" };
  }

  const eventRoute = parseEventRoute(normalizedPathname);
  if (eventRoute !== null) {
    return eventRoute;
  }

  if (normalizedPathname === chartAnnotationsPath) {
    return { kind: "chartAnnotations" };
  }

  const area = analyticsAreas.find(
    (candidateArea) => getAnalyticsAreaPath(candidateArea) === normalizedPathname,
  );
  if (area !== undefined) {
    return { kind: "analyticsArea", area };
  }

  const metric = levelOneMetricDetails.find(
    (candidateMetric) => getLevelOneMetricDetailsPath(candidateMetric) === normalizedPathname,
  );
  if (metric !== undefined) {
    return { kind: "levelOneMetricDetails", metric };
  }

  const dataset = whoSawUsDatasets.find(
    (candidateDataset) => getWhoSawUsDatasetPath(candidateDataset) === normalizedPathname,
  );
  if (dataset !== undefined) {
    return { kind: "whoSawUsDataset", dataset };
  }

  if (normalizedPathname === appStoreProductPagesPath) {
    return { kind: "appStoreProductPages" };
  }

  if (normalizedPathname === retentionDetailsPath) {
    return { kind: "retentionDetails" };
  }

  const funnelId = funnelDetails.find(
    (candidateFunnelId) => getFunnelDetailsPath(candidateFunnelId) === normalizedPathname,
  );
  if (funnelId !== undefined) {
    return { kind: "funnelDetails", funnelId };
  }

  const promptId = reviewPromptIds.find(
    (candidatePromptId) => getReviewPromptDetailsPath(candidatePromptId) === normalizedPathname,
  );
  if (promptId !== undefined) {
    return { kind: "reviewPromptDetails", promptId };
  }

  return { kind: "notFound", pathname };
}
