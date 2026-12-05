// The closed domain of `analytics.product_events.platform`, plus the bucket that stands for "the row
// carries no platform". The dashboard splits on this and never sums over it.
//
// `agent` exists so machine-API activity stays visible as its own series: a scheduled MCP client
// merged into `web` would read as a person using the site. `unattributed` is where every row whose
// platform column is NULL lands, which means the row carries no resolved device fact - either the
// actor behind it is not a device or no device could be resolved for it - so it stays its own bucket
// and is never guessed at.
export const reviewEventPlatforms = ["web", "android", "ios", "agent", "unattributed"] as const;

export type ReviewEventPlatform = (typeof reviewEventPlatforms)[number];

// Every stored `analytics.product_events.device_type` (`productAnalyticsDeviceTypes` in
// `apps/backend/src/productAnalytics/catalog.ts`), plus `unknown` for a NULL one.
// Selecting all of them means no filter, so it must stay complete.
export const productEventDeviceTypes = ["phone", "tablet", "desktop", "tv", "watch", "unknown"] as const;

export type ProductEventDeviceType = (typeof productEventDeviceTypes)[number];

export const siteDeviceCategories = ["desktop", "mobile", "tablet", "unknown"] as const;
export const siteSources = ["direct", "search", "social", "ai_assistant", "referral", "internal", "unknown"] as const;

export type SiteDeviceCategory = (typeof siteDeviceCategories)[number];
export type SiteSource = (typeof siteSources)[number];

export type AnalyticsDateRange = Readonly<{
  from: string;
  to: string;
}>;

/** First page view dimensions by which marketing-site visitors can be narrowed. */
export type SiteVisitorFilterState = Readonly<{
  siteDeviceCategories: ReadonlyArray<SiteDeviceCategory>;
  siteSources: ReadonlyArray<SiteSource>;
  siteCountries: ReadonlyArray<string>;
  siteBrowserLanguages: ReadonlyArray<string>;
  sitePageKinds: ReadonlyArray<string>;
}>;

export const defaultSiteVisitorFilterState: SiteVisitorFilterState = {
  siteDeviceCategories: [],
  siteSources: [],
  siteCountries: [],
  siteBrowserLanguages: [],
  sitePageKinds: [],
};
