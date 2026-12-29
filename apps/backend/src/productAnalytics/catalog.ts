import { z } from "zod";
import { MAX_SQL_BATCH_STATEMENT_COUNT } from "../aiTools/toolContract/sqlToolLimits";
import { validateIanaTimeZone } from "../progress/timeZone";
import { agentClients, agentPlugins } from "./agentClient";

// The product analytics contract. Every client mirrors this file by hand and the server
// rejects anything that is not declared here, which is what keeps event_properties free of
// personal data, outside the exceptions below, and therefore safe to keep after an account is
// anonymized. A string property must
// declare a bounded format and not merely a length cap: a length-capped free-text property would be
// a client-controlled channel into a column that is retained indefinitely and that account
// anonymization deliberately keeps intact.
//
// `query_text` on public catalog searches in the app and on the site is the first exception: what people
// look for in the public catalog and do not find is unanswerable from a query length alone, and the
// question is worth the narrowest possible breach. The bound is a shape and not merely a length cap:
// the producer normalizes the query and sends it only when it fits the pattern below - lowercase,
// caseless and modifier letters, non-spacing and spacing marks, digits, spaces and hyphens, at most
// 64 characters, with neither end a space nor a hyphen - and sends no text at all otherwise. The
// shape admits spaces, so a short phrase someone typed fits it; what the 64 characters rule out is a
// long one, and the exception is taken with that in view.
//
// The `utm_*` values on `site_page_viewed` are the second deliberate exception, taken knowingly by
// the owner: they are free text bounded only by length, so whatever a link carries is stored, a
// personal detail an email tool wrote into a tag included. See
// `productAnalyticsSiteCampaignTextPattern` below.
//
// The raw browser values on web `app_opened` and `site_page_viewed` are the third, taken knowingly
// by the owner: `webgl_renderer` is bounded only to printable ASCII and a length, and together they
// describe one device closely. Account deletion removes them from event_properties on the rows of
// the account and the guests linked to it (./accountDeletion.ts). A credential-free site row
// carries no account, so it keeps its raw values, the way it keeps its country.
//
// Bump only when a query must interpret surviving rows differently across generations.
export const productAnalyticsSchemaVersion = 1;

// event_id is the primary key of an append-only table, so time-ordered ids are the only thing that
// keeps insert locality sequential, and a row written with any other UUID version cannot be repaired
// afterwards. Every client that mirrors this file must generate UUIDv7 event ids: ingest rejects any
// other version and reports that event as invalid_event, which is indistinguishable from a
// malformed event in the response, so the version is a client obligation rather than a hint.
export const productAnalyticsEventIdUuidVersion = 7;

// The version nibble of a canonical UUID string is its fifteenth character.
const uuidVersionCharacterIndex = 14;

export function isProductAnalyticsEventIdVersionValid(eventId: string): boolean {
  return eventId[uuidVersionCharacterIndex] === String(productAnalyticsEventIdUuidVersion);
}

export const productAnalyticsPropertyStringMaxLength = 200;
// A store link with its campaign query runs past the string cap, so a `url` property is bounded by
// its shape instead: an owned host, then a path and query of unencoded tokens with no fragment, so
// no space, no percent-encoding and no `#` can carry free text.
export const productAnalyticsPropertyUrlMaxLength = 512;
// Counted in UTF-16 code units, the unit the producer cuts a longer value by.
export const productAnalyticsPropertyCampaignTextMaxLength = 500;
const productAnalyticsPropertyUrlPathAndQueryPattern = /^\/[A-Za-z0-9\/._~-]*(?:\?[A-Za-z0-9\/._~=&-]*)?$/u;
export const productAnalyticsPropertyKeyLimit = 25;

// The hosts our app-entry and store links point at. Both web app hosts are permanent, see the
// repository root CLAUDE.md.
const productAnalyticsOwnedLinkHosts = [
  "apps.apple.com",
  "play.google.com",
  "app.nibomo.com",
  "app.flashcards-open-source-app.com",
] as const;

// The repository's canonical slug shape, mirrored from apps/backend/src/catalog/common.ts so this
// contract stays readable on its own for the clients that mirror it by hand.
export const productAnalyticsSlugPattern = /^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$/u;

export const productAnalyticsUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

// Experiment keys and variant values are chosen by the client on both sides of the map, and unlike
// the person-linked columns, account anonymization deliberately leaves experiment_assignments in
// place. Both sides are therefore bound to one identifier shape so that column cannot become free
// text either.
export const productAnalyticsExperimentTokenPattern = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/u;

// The marketing site's own placement ids, which it names in snake_case. Bound to that shape so the
// property cannot carry free text.
const productAnalyticsSitePlacementPattern = /^[a-z0-9](?:[a-z0-9_]{0,62}[a-z0-9])?$/u;

// A marketing site route with its locale prefix already stripped on the site, so one page reads as
// one path across every language, lowercase and with a leading and a trailing slash: `/`,
// `/blog/<slug>/`, `/catalog/packages/<slug>/`. The pattern is the shape rule only; the length rule
// stays `productAnalyticsPropertyStringMaxLength`, and that is the binding one, because the segment
// quantifiers below admit paths well past it.
const productAnalyticsSitePagePathPattern = /^\/(?:[a-z0-9][a-z0-9._-]{0,78}\/){0,6}$/u;

// The host of the document referrer and nothing else, lowercased on the site. The path and the
// query string of a referrer are what the visitor was reading somewhere else, so they are never
// sent; the host names who sent them, which is what `source` above only classifies. The pattern is
// the shape rule only; `productAnalyticsPropertyStringMaxLength` is the binding length rule.
const productAnalyticsSiteReferrerHostPattern = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u;

// The `utm_*` values of an inbound link, the exception named at the top of this file: free text
// with its case preserved exactly as the link spelled it, so it stays equal to the campaign as
// spelled in the store and in the ad platform. The producer trims it, collapses whitespace runs and
// strips control characters, and cuts a longer value to
// `productAnalyticsPropertyCampaignTextMaxLength` rather than dropping it. The server keeps only what
// the column and the contract need: no control character, no unpaired surrogate, which jsonb cannot
// store, and neither end whitespace.
const productAnalyticsSiteCampaignTextPattern = /^(?!\s)[^\p{Cc}\p{Cs}]*(?<!\s)$/u;

// A language tag the marketing site offers a page in, lowercase, as a shape rather than the site's
// current locale list: the backend has no reason to refuse an event because the site gained a
// language before this file heard about it. Lowercasing is the producer's obligation rather than a
// convention it happens to meet: every locale the site offers today is a bare two-letter code, but a
// tag with a script or a region subtag is conventionally spelled `zh-Hant` or `pt-BR`, and sending
// one that way refuses the whole event rather than just the property.
const productAnalyticsSiteLanguageTagPattern = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/u;

// The browser signals both the web app and the marketing site report, described beside
// `site_page_viewed` below. The renderer is the string the browser reports for its GPU, which runs
// past `productAnalyticsPropertyStringMaxLength` on some GPUs, so it carries its own length bound.
// The language list is `navigator.languages` joined by commas, in the browser's own spelling.
export const productAnalyticsBrowserWebglRendererMaxLength = 256;
export const productAnalyticsBrowserWebglRendererPattern = /^[\x20-\x7E]+$/u;
export const productAnalyticsBrowserLanguagesPattern = /^[A-Za-z0-9-]+(?:,[A-Za-z0-9-]+)*$/u;
const productAnalyticsBrowserAutomationValues = ["webdriver", "none"] as const;
const productAnalyticsScreenWidthBuckets = ["xs", "sm", "md", "lg", "xl", "xxl"] as const;

// The normalized public-catalog search text, the exception named at the top of this file. Bounded to
// lowercase letters, caseless letters, modifier letters, non-spacing and spacing marks, digits,
// spaces and hyphens within 64 characters, and with neither end a space nor a hyphen. Marks and
// modifier letters are inside the bound because across most scripts they are how an ordinary word is
// spelled rather than an ornament on one: `किताब` and `กรุงเทพ` carry vowel signs, `ラーメン` a
// length mark, and lowercasing a Turkish dotted capital leaves `istanbul` carrying a combining dot,
// as does any decomposed input. Leaving them out reported each of those searches as a length and
// nothing else. Format characters stay outside the bound, so the U+200C in `کتاب‌ها` still costs
// the text, as do punctuation and symbols. A query that misses the shape is never trimmed into it:
// the producer sends no text at all for that search.
const productAnalyticsCatalogSearchQueryPattern =
  /^[\p{Ll}\p{Lo}\p{Lm}\p{Mn}\p{Mc}\p{Nd}](?:[\p{Ll}\p{Lo}\p{Lm}\p{Mn}\p{Mc}\p{Nd} -]{0,62}[\p{Ll}\p{Lo}\p{Lm}\p{Mn}\p{Mc}\p{Nd}])?$/u;

// Acquisition context the marketing site reports on its own facts, derived on the site from the
// referrer and the user agent, which are never sent raw.
// `ai_assistant` is a referrer or a `utm_source` the site knows as an AI assistant, checked before
// `referral`.
const productAnalyticsSiteSources = [
  "direct",
  "search",
  "social",
  "ai_assistant",
  "referral",
  "internal",
  "unknown",
] as const;
const productAnalyticsSiteDeviceCategories = ["desktop", "mobile", "tablet", "unknown"] as const;

// The kind of marketing site page an event happened on.
const productAnalyticsSitePageKinds = [
  "home",
  "blog_article",
  "blog_index",
  "catalog_package",
  "catalog_index",
  "catalog_other",
  "pricing",
  "features",
  "docs",
  "other",
] as const;

// What an app-entry CTA on the marketing site is and where it leads. The click and the impression
// below hold this one map rather than two equal literals, so neither the property set nor any
// accepted value can drift apart and stop the two halves joining by equality.
const productAnalyticsSiteAppEntryProperties = {
  target: { kind: "enum", values: ["web_app", "app_store", "google_play"] },
  page_kind: { kind: "enum", values: productAnalyticsSitePageKinds },
  placement: { kind: "string", pattern: productAnalyticsSitePlacementPattern },
  source: { kind: "enum", values: productAnalyticsSiteSources },
  device_category: { kind: "enum", values: productAnalyticsSiteDeviceCategories },
  url: { kind: "url", hosts: productAnalyticsOwnedLinkHosts, optional: true },
} as const;

// The reminders a client schedules with the OS. `review_reminder` is the daily or inactivity review
// nudge, `strict_reminder` the streak reminder; the web app schedules neither and reports no
// notification fact at all.
const productAnalyticsNotificationKinds = ["review_reminder", "strict_reminder"] as const;

// The Home Screen and Lock Screen widget kinds, shared by `widget_opened` and `widget_placement_changed`.
const productAnalyticsWidgetKinds = [
  "review",
  "activity",
  "year",
  "today",
  "lock_screen",
  "reviews_chart",
  "streaks",
  "month_calendar",
  "coming_up",
  "dashboard",
  "question",
] as const;

// The vocabularies the server-derived billing facts report. Each mirrors whatever owns it: the tier
// catalogue in apps/backend/src/billing/tiers.ts, the resolved status and source in
// apps/backend/src/billing/resolver.ts, the provider and the purchase kind as
// db/migrations/0151_billing_schema.sql constrains them (purchases_provider_valid and
// purchases_kind_valid), and the period and the revoke and cancel reasons from the provider's own
// response, because no column stores any of them.
//
// They are enums rather than bounded token patterns because each is a closed set that only a decision
// changes. That makes a value the billing modules gain without being declared here unstorable: the
// row would be refused at the writer's catalog assertion and dropped as a warning. The producers
// therefore assign the billing types to these, so the omission is a compile error in the backend
// instead of a silently missing series.
const productAnalyticsEntitlementTiers = ["free", "styles", "premium", "lifetime"] as const;

// The resolved status, which is not a purchase status: `expired` and `revoked` describe one purchase
// and a purchase that grants nothing can never be the effective entitlement, so `none` is how holding
// nothing is expressed (docs/premium-entitlements.md, "Access status").
const productAnalyticsEntitlementStatuses = ["none", "active", "in_grace"] as const;

// Which kind of row the entitlement now rests on. It is neither billing.grants.source, whose values
// are `admin_grant` and `gift`, nor the cause of the change: the call site that reports an
// entitlement change learns only that the resolved answer moved, never why.
const productAnalyticsEntitlementSources = ["none", "purchase", "grant"] as const;

const productAnalyticsBillingProviders = ["apple", "google", "stripe"] as const;
const productAnalyticsBillingEnvironments = ["sandbox", "production"] as const;
const productAnalyticsPurchaseKinds = ["subscription", "one_time"] as const;

const productAnalyticsSubscriptionPeriods = ["monthly", "annual"] as const;

// A store product id (`premium_monthly`, `premium`, `prod_...`) and an ISO 4217 currency code.
const productAnalyticsStoreProductIdPattern = /^[A-Za-z0-9._-]{1,128}$/u;
const productAnalyticsCurrencyPattern = /^[A-Z]{3}$/u;
const productAnalyticsPurchaseErrorCodePattern = /^(storekit|play|stripe|app|nserror):[A-Za-z0-9_.-]{1,96}$/u;

const productAnalyticsStyleEntryPoints = [
  "theme",
  "accent_color",
  "accent_text_color",
  "review_animations",
  "ai_chat_suggestions",
  "app_icon",
] as const;

const productAnalyticsPaymentPathEntryPoints = [
  "subscription_settings",
  "ai_limit",
  "app_open",
  "chat_result",
  ...productAnalyticsStyleEntryPoints,
] as const;

const productAnalyticsPaywallEntryPoints = [
  ...productAnalyticsPaymentPathEntryPoints,
  "guest_return",
  "review",
  "ai_low_balance",
] as const;

const productAnalyticsPaywallContentVersionPattern = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/u;

// `day3` is the `paywall-second` prompt and `weekly` is `paywall-periodic`; the old names stay
// because released apps send them.
const productAnalyticsPaywallReviewTriggers = ["initial", "day3", "weekly"] as const;

// The `version` of apps/backend/src/reviewPrompts/reviewPromptConfig.ts that chose an after-review
// prompt, sent with the event recording that prompt's showing or request.
const productAnalyticsReviewPromptConfigVersionPattern = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/u;

const productAnalyticsTimeZonePattern = /^[A-Za-z][A-Za-z0-9_.+-]*(?:\/[A-Za-z0-9_.+-]+){0,3}$/u;

// Why a provider pulled a purchase. `unknown` is the honest answer for a provider that reports a
// revoke and no cause - a Google RTDN `SUBSCRIPTION_REVOKED` carries none - and never a value a
// producer reaches for instead of reading what the provider sent.
const productAnalyticsSubscriptionRevokedReasons = [
  "refund",
  "chargeback",
  "family_removal",
  "unknown",
] as const;

// Why renewal turned off: the customer's choice, a payment the provider gave up on, or unreported.
const productAnalyticsAutorenewDisabledReasons = ["voluntary", "billing_error", "unknown"] as const;

// The answer a person picked in the provider's own cancellation survey, as a fixed code: the free
// text either survey also collects is never recorded.
const productAnalyticsCancellationSurveyReasons = [
  "unused",
  "too_expensive",
  "switched_service",
  "technical_issues",
  "missing_features",
  "too_complex",
  "low_quality",
  "customer_service",
  "other",
] as const;

// Whether the period a billing fact happened in was a provider free trial or a paid period.
const productAnalyticsBillingPeriodTypes = ["trial", "paid"] as const;

// The account kind an AI allowance is resolved for, mirroring `AccountKind` in
// apps/backend/src/billing/limits.ts the same way the tiers above mirror theirs.
const productAnalyticsAccountKinds = ["account", "guest"] as const;

// Method is the initiating sign-in path: apple/google through secondary mailbox OTP, email for OTP-only.
// Provider outcomes describe the observable callback, never provider-internal UI or an app session.
const productAnalyticsAuthMethods = ["email", "apple", "google"] as const;
const productAnalyticsAuthProviders = ["apple", "google"] as const;
const productAnalyticsAuthCodeRequestActions = ["initial", "resend"] as const;
const productAnalyticsAuthCodeRequestOutcomes = [
  "accepted",
  "rate_limited",
  "offline",
  "timeout",
  "server_error",
] as const;
const productAnalyticsAuthCodeVerificationOutcomes = [
  "verified",
  "invalid_code",
  "expired_code",
  "code_already_used",
  "rate_limited",
  "offline",
  "timeout",
  "server_error",
] as const;
const productAnalyticsAuthProviderOutcomes = [
  "credential_received",
  "cancelled",
  "denied",
  "unavailable",
  "invalid_response",
  "offline",
  "timeout",
  "provider_error",
  "server_error",
] as const;
const productAnalyticsAuthAccountLinkOutcomes = [
  "linked",
  "already_linked",
  "conflict",
  "verification_required",
  "cancelled",
  "offline",
  "timeout",
  "server_error",
] as const;
const productAnalyticsAuthGuestUpgradeOutcomes = [
  "completed",
  "conflict",
  "offline",
  "timeout",
  "storage_error",
  "server_error",
] as const;

export type ProductAnalyticsAuthMethod = (typeof productAnalyticsAuthMethods)[number];
export type ProductAnalyticsAuthProvider = (typeof productAnalyticsAuthProviders)[number];
export type ProductAnalyticsAuthCodeRequestAction = (typeof productAnalyticsAuthCodeRequestActions)[number];
export type ProductAnalyticsAuthCodeRequestOutcome = (typeof productAnalyticsAuthCodeRequestOutcomes)[number];
export type ProductAnalyticsAuthCodeVerificationOutcome = (typeof productAnalyticsAuthCodeVerificationOutcomes)[number];
export type ProductAnalyticsAuthProviderOutcome = (typeof productAnalyticsAuthProviderOutcomes)[number];
export type ProductAnalyticsAuthAccountLinkOutcome = (typeof productAnalyticsAuthAccountLinkOutcomes)[number];
export type ProductAnalyticsAuthGuestUpgradeOutcome = (typeof productAnalyticsAuthGuestUpgradeOutcomes)[number];

export type ProductAnalyticsEntitlementTier = (typeof productAnalyticsEntitlementTiers)[number];
export type ProductAnalyticsAccountKind = (typeof productAnalyticsAccountKinds)[number];
export type ProductAnalyticsEntitlementStatus = (typeof productAnalyticsEntitlementStatuses)[number];
export type ProductAnalyticsEntitlementSource = (typeof productAnalyticsEntitlementSources)[number];
export type ProductAnalyticsBillingProvider = (typeof productAnalyticsBillingProviders)[number];
export type ProductAnalyticsBillingEnvironment = (typeof productAnalyticsBillingEnvironments)[number];
export type ProductAnalyticsPurchaseKind = (typeof productAnalyticsPurchaseKinds)[number];
export type ProductAnalyticsSubscriptionPeriod = (typeof productAnalyticsSubscriptionPeriods)[number];
export type ProductAnalyticsSubscriptionRevokedReason =
  (typeof productAnalyticsSubscriptionRevokedReasons)[number];
export type ProductAnalyticsAutorenewDisabledReason =
  (typeof productAnalyticsAutorenewDisabledReasons)[number];
export type ProductAnalyticsCancellationSurveyReason =
  (typeof productAnalyticsCancellationSurveyReasons)[number];
export type ProductAnalyticsBillingPeriodType = (typeof productAnalyticsBillingPeriodTypes)[number];

// Platform-independent surfaces so funnels compare across clients. Each client maps its own
// native screens onto these and never sends a native screen name.
//
// The list names screens, never funnel steps, and it is the union of the screens the web, iOS and
// Android apps actually have. One granularity rule keeps it a surface enum rather than a route
// table: a screen earns a value when it is a destination of its own, meaning a tab, a public route,
// a prompt a person has to answer or close, an abandonable step of a flow, or one of the content
// objects the enum already names.
// A client whose screen has no value here sends no `screen` at all
// rather than the nearest wrong one.
//
// `screen` carries two readings, deliberately. On `screen_viewed` and on every other event it is
// where the person is now. On `signin_failed` alone it is the entry point: the surface that owned
// the sign-in control the person tapped, never `signin` itself. That set is open, because any
// surface can grow such a control — `settings`, `progress`, `review` and `ai` carry one today — and
// a sign-in the client cannot attribute to a surface reports no `screen` at all, so filtering the
// event to a fixed list of surfaces silently drops entry points. Adding `signin` for the sign-in
// screen itself does not change that, but a funnel that mixes the two readings will misread
// `signin_failed`.
export const productAnalyticsSurfaces = [
  "review",
  "catalog",
  "catalog_deck",
  "deck_detail",
  "card_editor",
  "cards",
  "progress",
  "settings",
  "settings_legal",
  // Both editors can change practice_later. The screen identifies which one was used.
  "settings_later",
  "settings_practice",
  "settings_subscription",
  "settings_current_workspace",
  "settings_chat_instructions",
  "settings_theme",
  "settings_accent_color",
  "settings_accent_text_color",
  "settings_review_animations",
  "settings_ai_chat_suggestions",
  "settings_app_icon",
  "settings_text_size",
  "settings_own_openai_key",
  "settings_leaderboard_participation",
  "settings_analytics",
  "settings_offline_media",
  "settings_language",
  "settings_feedback",
  "settings_device",
  "settings_access",
  "settings_access_detail",
  "settings_access_camera",
  "settings_access_microphone",
  "settings_access_photo_library",
  "settings_access_notifications",
  "settings_notifications",
  "settings_scheduling",
  "settings_account",
  "settings_account_methods",
  "settings_support",
  "settings_open_source",
  "settings_server",
  "settings_agent_connections",
  "settings_danger_zone",
  "settings_reset_study_progress",
  "settings_delete_current_workspace",
  "settings_first_review_onboarding",
  "settings_first_card_addition_onboarding",
  "ai",
  // Workspace content management under the Library tab on all three clients. They act on the
  // person's own decks, cards and tags, which is the same object family `cards`, `card_editor` and
  // `deck_detail` already name.
  "decks",
  "deck_editor",
  "tags",
  "library",
  "library_import",
  "library_import_source",
  "library_import_nibomo",
  "library_import_spreadsheet",
  "library_export",
  "library_export_nibomo",
  "library_export_anki",
  // Authentication. `signin` is the sign-in screen itself whatever the client splits it into: the
  // email step, the code step and the workspace choice are one screen here.
  // `credential_recovery` is the gate that replaces the whole app root on iOS and Android when
  // stored credentials can no longer be used, and is the one sign-in entry point that until now
  // could only be reported as no screen at all.
  "signin",
  "credential_recovery",
  // The auth origin's `/authorize` page, where an MCP or agent client's user signs in and approves
  // access. It is reported apart from `signin` so agent sign-ins never read as web-app logins.
  "oauth_consent",
  // Our own in-app prompts, each shown in front of the app until the person answers or closes it.
  // `prompt_answered.prompt` repeats every value here that has an answer verbatim, so an answer joins
  // to its surface by equality; the two spellings have to stay identical for that join to keep
  // working. `review_hard_reminder` is one-button guidance with no answer: its effect is read from
  // the `review_answered.rating` that follows it.
  "notifications_pre_prompt",
  "signin_after_review_prompt",
  "mobile_app_prompt",
  "review_hard_reminder",
  // The catalog import flow, whose steps are internal component state rather than routes, so the
  // surface is the only place the step can be recorded. `catalog_import_signin` is the gate a
  // signed-out person lands on when they open an import link; `catalog` stays the surface of the
  // route's own loading, not-found and error states.
  "catalog_import_signin",
  "catalog_import_workspace",
  "catalog_import_confirm",
  "catalog_import_done",
  // The two sides of a friend invitation: the screen that creates and shares one, and the landing
  // page the invited person opens.
  "friend_invite",
  "friend_invite_accept",
  // The public page that hands out the app's other platform links.
  "share",
] as const;

export const productAnalyticsNetworkStates = [
  "wifi",
  "cellular",
  "offline",
  "unknown",
] as const;

// The clients an event can come from. `agent` is the terminal / AI-agent API and MCP client that
// AGENTS.md lists as a supported client alongside the three apps and that had no value here at all,
// so every event it produced was platform-less. The name is the one the repository already uses for
// that client, in the `agent_connection` sync actor kind, in apps/backend/src/agent/, on the
// /settings/agent-connections screen and on the GET /v1/agent discovery route, rather than a fourth
// spelling invented for analytics. No stored platform column holds it — sync.workspace_replicas,
// sync.installations and auth.guest_sessions each constrain platform to a set without it — so only
// the actor kind identifies this client. This list is the stored-value domain and not the set a
// client may claim; see productAnalyticsClientReportablePlatforms below.
// ServerDerivedProductAnalyticsEvent carries the rules and the hazards a server-derived producer
// works through before reporting any value at all.
export const productAnalyticsPlatforms = [
  "ios",
  "android",
  "web",
  "agent",
] as const;

// The device a client runs on, reported beside `platform` rather than folded into it: `platform`
// names the client build, so the Apple client reports `ios` on an iPhone, an iPad, a Mac and an Apple
// Watch alike, and these two facts are what tell them apart. The web client reports neither.
export const productAnalyticsOsNames = [
  "ios",
  "ipados",
  "macos",
  "watchos",
  "android",
] as const;

export const productAnalyticsDeviceTypes = [
  "phone",
  "tablet",
  "desktop",
  "tv",
  "watch",
] as const;

export type ProductAnalyticsSurface = (typeof productAnalyticsSurfaces)[number];
export type ProductAnalyticsNetworkState = (typeof productAnalyticsNetworkStates)[number];
export type ProductAnalyticsPlatform = (typeof productAnalyticsPlatforms)[number];
export type ProductAnalyticsOsName = (typeof productAnalyticsOsNames)[number];
export type ProductAnalyticsDeviceType = (typeof productAnalyticsDeviceTypes)[number];

// Which of the stored platform values a client request may claim for itself. The two sets are
// deliberately different, and the difference is load-bearing rather than tidiness: the ingestion
// route is public and human-authenticated, so a hand-posted or mis-headered batch reaches it, and
// analytics.product_events is append-only, so a client-origin row that claimed a platform it is not
// could never be repaired and would poison every `WHERE platform = ...` read of it afterwards.
//
// `agent` is the value that must stay unreachable from a request header. The agent client cannot
// legitimately produce a client-origin row at all: its transport is api_key, which
// isProductAnalyticsTransportAccepted refuses outright, so every client-origin row carrying
// platform 'agent' is necessarily a false claim.
//
// The table is exhaustive over the stored domain rather than a second literal list, so a platform
// added above does not compile until this question is answered for it, and no future platform can
// become client-claimable by omission.
const productAnalyticsClientReportablePlatformFlags = {
  ios: true,
  android: true,
  web: true,
  agent: false,
} as const satisfies Readonly<Record<ProductAnalyticsPlatform, boolean>>;

export type ProductAnalyticsClientReportablePlatform = {
  [Platform in ProductAnalyticsPlatform]:
    (typeof productAnalyticsClientReportablePlatformFlags)[Platform] extends true ? Platform : never;
}[ProductAnalyticsPlatform];

export const productAnalyticsClientReportablePlatforms: ReadonlyArray<ProductAnalyticsClientReportablePlatform> =
  productAnalyticsPlatforms.filter(
    (platform): platform is ProductAnalyticsClientReportablePlatform =>
      productAnalyticsClientReportablePlatformFlags[platform],
  );

// x-client-platform is a claim the request makes about itself, so it is matched against the
// client-reportable list rather than the stored platform domain. Matching it against the domain
// would let any request claim `agent`, which no client-origin value can honestly carry. A header
// outside the list is recorded as absent.
export function readProductAnalyticsClientPlatform(
  clientPlatform: string | null,
): ProductAnalyticsClientReportablePlatform | null {
  if (clientPlatform === null) {
    return null;
  }

  const platform = clientPlatform.trim().toLowerCase();
  return productAnalyticsClientReportablePlatforms.find(
    (knownPlatform) => knownPlatform === platform,
  ) ?? null;
}

// x-client-os-name and x-client-device-type: a header outside the list is recorded as absent.
export function readProductAnalyticsClientOsName(
  clientOsName: string | null,
): ProductAnalyticsOsName | null {
  if (clientOsName === null) {
    return null;
  }

  const osName = clientOsName.trim().toLowerCase();
  return productAnalyticsOsNames.find((knownOsName) => knownOsName === osName) ?? null;
}

export function readProductAnalyticsClientDeviceType(
  clientDeviceType: string | null,
): ProductAnalyticsDeviceType | null {
  if (clientDeviceType === null) {
    return null;
  }

  const deviceType = clientDeviceType.trim().toLowerCase();
  return productAnalyticsDeviceTypes.find((knownDeviceType) => knownDeviceType === deviceType) ?? null;
}

export type ProductAnalyticsPropertyValue = string | number | boolean;
export type ProductAnalyticsEventProperties = Readonly<Record<string, ProductAnalyticsPropertyValue>>;
export type ProductAnalyticsExperimentAssignments = Readonly<Record<string, string>>;

type ProductAnalyticsPropertySpec =
  (
    | Readonly<{ kind: "enum"; values: ReadonlyArray<string> }>
    // pattern is required, so a string property that would accept unbounded free text cannot compile.
    // maxLength replaces `productAnalyticsPropertyStringMaxLength` for a value that is longer.
    | Readonly<{ kind: "string"; pattern: RegExp; maxLength?: number }>
    // The exact link a button or QR code carried at the moment of the event, query string included,
    // so the fact stays true after the link changes in code.
    | Readonly<{ kind: "url"; hosts: ReadonlyArray<string> }>
    // Free text bounded by `productAnalyticsPropertyCampaignTextMaxLength`; see
    // `productAnalyticsSiteCampaignTextPattern`.
    | Readonly<{ kind: "campaignText" }>
    | Readonly<{ kind: "localDate" }>
    | Readonly<{ kind: "timeZone" }>
    | Readonly<{ kind: "boolean" }>
    | Readonly<{ kind: "delaySeconds" }>
    | Readonly<{ kind: "sqlBatchStatementCount" }>
    // Every numeric property in this catalog is a counter or a measure. The table is append-only, so a
    // client that writes -1 or 1.5 cannot be repaired afterwards; the contract admits neither.
    | Readonly<{ kind: "nonNegativeInteger" }>
  ) & Readonly<{ optional?: true }>;

type ProductAnalyticsEventSpecProperties = Readonly<{
  properties: Readonly<Record<string, ProductAnalyticsPropertySpec>>;
  validateEvent?: (
    screen: ProductAnalyticsSurface | null,
    properties: ProductAnalyticsEventProperties,
    platform: ProductAnalyticsPlatform | null,
  ) => boolean;
}>;

// The catalog property names an ingest path stores into an identity column instead of leaving them
// in event_properties alone. `readAnonymousId` in anonymousEvent.ts writes install_journey_id into
// anonymous_id whenever a credential-free request claims no anonymousId of its own, so an entry
// that declares this property declares an identity whatever else it says. Adding a property that
// any ingest promotes this way means adding its name here.
type ProductAnalyticsIdentityBearingPropertyName = "install_journey_id";

// An event that may never be stored beside any identity at all: no user, subject user, guest
// session, workspace, session or anonymous id. It is a property of the event rather than of the
// route that accepted it, because an identifier stored beside "this visitor was asked" or "this
// visitor refused" is the very processing the refusal withholds, whichever ingest wrote the row,
// and analytics.product_events is append-only, so the row could never be repaired afterwards. Both
// ingest paths and every future producer are held to it: client ingest rejects the event outright
// because it always stamps the caller's identity, the credential-free collector refuses a claimed
// anonymousId rather than stripping it, and the writer's catalog assertion is the backstop.
//
// `identityFree` carries the entry's properties rather than sitting beside them, because the rule
// and an identity-bearing property contradict each other and the contradiction has no safe runtime
// answer. Such an entry would pass the collector's claimed-id refusal - no id is claimed - and then
// have its own property promoted into anonymous_id, so the row would reach the writer's catalog
// assertion and be refused there as an unhandled error, reported to the producer as a 500 for a
// defect no request could fix and no retry could clear. The two branches below make the entry
// unwritable instead, which is the only form of that failure a person can act on.
//
// The identity-bearing branch says `identityFree?: undefined` rather than `?: false`, so an entry
// that says nothing carries the default - an event may be reported beside an identity - and the
// `false` spelling stays unwritable.
type ProductAnalyticsEventSpecIdentity =
  | Readonly<{
    identityFree: true;
    appOnly?: undefined;
    properties: Readonly<Record<string, ProductAnalyticsPropertySpec>>
      & Readonly<Partial<Record<ProductAnalyticsIdentityBearingPropertyName, never>>>;
  }>
  | (Readonly<{ identityFree?: undefined }> & ProductAnalyticsEventSpecProperties);

// serverOnly and requiresScreen are mutually exclusive, and the union below is what makes the
// combination unwritable rather than merely wrong. The backend has no surface of its own to report,
// so createServerDerivedProductAnalyticsRow stores screen NULL for every server-derived row; a
// server-only entry that also required a surface would fail the writer's catalog assertion, and
// emitServerDerivedProductAnalyticsEvent turns that throw into a Sentry warning, so every row of
// that event would be dropped with nothing visible at ingest. A compile error on the catalog entry
// is the only form of that failure a person can act on.
type ProductAnalyticsEventSpec = ProductAnalyticsEventSpecIdentity &
  (
    // Emitted by the backend from its own observation. Client ingest rejects these outright, so a
    // client can never forge an outcome the server never saw, and the server-side emission path is
    // the only producer of the row.
    | Readonly<{ serverOnly: true; requiresScreen: false }>
    // requiresScreen is a required surface, carried by the event's own screen field rather than
    // duplicated into properties.
    | Readonly<{ serverOnly: false; requiresScreen: boolean; appOnly?: true }>
  );

const productAnalyticsBrowserRawSignalProperties = {
  webgl_renderer: {
    kind: "string",
    pattern: productAnalyticsBrowserWebglRendererPattern,
    maxLength: productAnalyticsBrowserWebglRendererMaxLength,
    optional: true,
  },
  hardware_concurrency: { kind: "nonNegativeInteger", optional: true },
  browser_languages: { kind: "string", pattern: productAnalyticsBrowserLanguagesPattern, optional: true },
  window_inner_width: { kind: "nonNegativeInteger", optional: true },
  window_inner_height: { kind: "nonNegativeInteger", optional: true },
  window_outer_width: { kind: "nonNegativeInteger", optional: true },
  window_outer_height: { kind: "nonNegativeInteger", optional: true },
  plugin_count: { kind: "nonNegativeInteger", optional: true },
} as const satisfies Readonly<Record<string, ProductAnalyticsPropertySpec>>;

const productAnalyticsBrowserSignalProperties = {
  automation: { kind: "enum", values: productAnalyticsBrowserAutomationValues, optional: true },
  screen_width_bucket: { kind: "enum", values: productAnalyticsScreenWidthBuckets, optional: true },
  ...productAnalyticsBrowserRawSignalProperties,
} as const satisfies Readonly<Record<string, ProductAnalyticsPropertySpec>>;

// The raw browser values account deletion removes from event_properties.
export const productAnalyticsBrowserRawSignalPropertyNames = Object.keys(
  productAnalyticsBrowserRawSignalProperties,
) as ReadonlyArray<keyof typeof productAnalyticsBrowserRawSignalProperties>;

const presentationIdProperty = { kind: "string", pattern: productAnalyticsUuidPattern } as const;
const contentVersionProperty = { kind: "string", pattern: productAnalyticsPaywallContentVersionPattern } as const;
const premiumOfferContentVersionProperty = { kind: "enum", values: ["premium-styles-v1"] } as const;
const premiumPresentationProperties = {
  presentation_id: presentationIdProperty,
  content_version: premiumOfferContentVersionProperty,
} as const;
const paymentPathProperties = {
  entry_point: { kind: "enum", values: productAnalyticsPaymentPathEntryPoints },
  ...premiumPresentationProperties,
} as const;
const appOpenPaywallProperties = {
  entry_point: { kind: "enum", values: ["app_open"] },
  content_version: premiumOfferContentVersionProperty,
} as const;
const subscriptionPeriodProperty = { kind: "enum", values: productAnalyticsSubscriptionPeriods, optional: true } as const;
const priceMicrosProperty = { kind: "nonNegativeInteger", optional: true } as const;
const priceCurrencyProperty = { kind: "string", pattern: productAnalyticsCurrencyPattern, optional: true } as const;
const purchaseContextProperties = {
  presentation_id: { ...presentationIdProperty, optional: true },
  entry_point: { kind: "enum", values: productAnalyticsPaywallEntryPoints, optional: true },
  review_trigger: { kind: "enum", values: productAnalyticsPaywallReviewTriggers, optional: true },
  content_version: { ...contentVersionProperty, optional: true },
  kind: { kind: "enum", values: productAnalyticsPurchaseKinds, optional: true },
  period: subscriptionPeriodProperty,
} as const;

function isValidPurchaseOffer(
  _screen: ProductAnalyticsSurface | null,
  { kind, offer_type, period }: ProductAnalyticsEventProperties,
): boolean {
  return kind !== "one_time" || (period === undefined && offer_type !== "free_trial");
}

function isOneTimePurchase({ tier, provider, product_id, environment, purchase_id }: ProductAnalyticsEventProperties): boolean {
  return tier === "styles" && environment === "production" && typeof purchase_id === "string"
    && typeof product_id === "string"
    && (provider === "stripe" ? /^prod_[A-Za-z0-9]+$/u.test(product_id) : product_id === "styles_lifetime");
}

const appInteraction = {
  serverOnly: false,
  appOnly: true,
  requiresScreen: false,
  properties: {},
} as const;
const appleAdsDateProperty = {
  kind: "string",
  pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u,
  optional: true,
} as const;
const importSourceProperty = {
  kind: "enum",
  values: [
    "quizlet", "anki", "noji", "knowt", "remnote", "brainscape", "studysmarter", "cram",
    "mochi", "supermemo", "ankiapp", "gizmo", "other", "nibomo", "spreadsheet",
  ],
} as const;
const exportFormatProperty = { kind: "enum", values: ["nibomo", "anki"] } as const;
const fileOriginProperties = {
  origin: { kind: "enum", values: ["import", "chat"] },
  source: { ...importSourceProperty, optional: true },
} as const;

function isValidFileOrigin(
  _screen: ProductAnalyticsSurface | null,
  { origin, source }: ProductAnalyticsEventProperties,
): boolean {
  return origin === "import" || source === undefined;
}

const searchCountProperties = {
  query_length: { kind: "nonNegativeInteger" },
  result_count: { kind: "nonNegativeInteger" },
} as const;
const catalogSearchProperties = {
  ...searchCountProperties,
  query_text: { kind: "string", pattern: productAnalyticsCatalogSearchQueryPattern, optional: true },
} as const;
const catalogSortProperties = {
  sort: { kind: "enum", values: ["relevance", "title", "newest"] },
  result_count: { kind: "nonNegativeInteger" },
} as const;

const reviewModeProperty = { kind: "enum", values: ["review", "practice"] } as const;
const practiceTimingFields = ["practice_again", "practice_hard", "practice_good", "practice_easy", "practice_later"] as const;
const reviewTimingFieldProperty = { kind: "enum", values: ["review_later", ...practiceTimingFields] } as const;
export const productAnalyticsReviewRatings = ["again", "hard", "good", "easy"] as const;

function isReviewScreen(screen: ProductAnalyticsSurface | null): boolean {
  return screen === "review";
}

function isReviewTimingControl(
  screen: ProductAnalyticsSurface | null,
  { field }: ProductAnalyticsEventProperties,
): boolean {
  if (screen === "settings_later") {
    return field === "review_later" || field === "practice_later";
  }

  return screen === "settings_practice" && practiceTimingFields.some((value) => value === field);
}

// Keep the runtime inventory independent of the tool registry. The catalog is also
// loaded by entrypoints that cannot load chat, MCP or their dependencies.
export const agentToolNames = [
  "list_workspaces", "get_guide", "get_usage_limits", "upload_media",
  "sql_query", "sql_execute", "next_review_card", "reveal_answer", "submit_review",
  "bash", "view_file", "add_generated_image_to_card", "search_web", "find_web_images",
  "sandbox_sql_query", "sandbox_sql_execute", "sql_batch_status", "sandbox_anki_import",
  "unknown",
] as const;

const sqlBatchStatementCount = { kind: "sqlBatchStatementCount", optional: true } as const;
const sqlBatchProperties = {
  sql_batch_select_cards: sqlBatchStatementCount,
  sql_batch_select_decks: sqlBatchStatementCount,
  sql_batch_select_review_events: sqlBatchStatementCount,
  sql_batch_select_workspace: sqlBatchStatementCount,
  sql_batch_describe_cards: sqlBatchStatementCount,
  sql_batch_describe_decks: sqlBatchStatementCount,
  sql_batch_describe_review_events: sqlBatchStatementCount,
  sql_batch_describe_workspace: sqlBatchStatementCount,
  sql_batch_insert_cards: sqlBatchStatementCount,
  sql_batch_insert_decks: sqlBatchStatementCount,
  sql_batch_update_cards: sqlBatchStatementCount,
  sql_batch_update_decks: sqlBatchStatementCount,
  sql_batch_delete_cards: sqlBatchStatementCount,
  sql_batch_delete_decks: sqlBatchStatementCount,
  sql_batch_show_tables: sqlBatchStatementCount,
} as const;
export type SqlBatchCountKey = keyof typeof sqlBatchProperties;

export function isSqlBatchCountKey(key: string): key is SqlBatchCountKey {
  return Object.hasOwn(sqlBatchProperties, key);
}

const agentToolProperties = {
  tool: { kind: "enum", values: agentToolNames },
  client: { kind: "enum", values: agentClients },
  outcome: { kind: "enum", values: ["success", "error", "refused", "unknown"] },
  plugin: { kind: "enum", values: agentPlugins, optional: true },
  connection_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
  transport_request_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
  duration_ms: { kind: "nonNegativeInteger", optional: true },
  error_code: { kind: "string", pattern: /^(?:[A-Z][A-Z0-9_]{0,95}|-32[0-9]{3})$/u, optional: true },
  sql_operation: {
    kind: "enum", values: ["select", "show_tables", "describe", "insert", "update", "delete", "batch", "unknown"], optional: true,
  },
  sql_resource: { kind: "enum", values: ["workspace", "cards", "decks", "review_events"], optional: true },
  row_count: { kind: "nonNegativeInteger", optional: true },
  guide_topic: {
    kind: "enum",
    values: [
      "study", "sql_dialect", "card_authoring", "bulk_authoring", "review_flow",
      "card_images", "product_capabilities", "app_help",
    ],
    optional: true,
  },
} as const satisfies Readonly<Record<string, ProductAnalyticsPropertySpec>>;

export const productAnalyticsEventCatalog = {
  mcp_tool_called: {
    serverOnly: true,
    requiresScreen: false,
    properties: { ...agentToolProperties, ...sqlBatchProperties, surface: { kind: "enum", values: ["mcp"] } },
    validateEvent: (_screen, _properties, platform) => platform === "agent",
  },
  agent_tool_called: {
    serverOnly: true,
    requiresScreen: false,
    properties: { ...agentToolProperties, surface: { kind: "enum", values: ["agent_rest", "ai_chat"] } },
    validateEvent: (_screen, properties, platform) => properties.surface === "ai_chat"
      ? platform !== "agent" && properties.connection_id === undefined && properties.plugin === undefined
      : platform === "agent",
  },
  apple_ads_attribution: {
    ...appInteraction,
    properties: {
      result: { kind: "enum", values: [
        "matched", "unmatched", "test", "token_error", "network_error", "http_error", "invalid_response",
      ] },
      http_status: { kind: "nonNegativeInteger", optional: true },
      org_id: { kind: "nonNegativeInteger", optional: true },
      campaign_id: { kind: "nonNegativeInteger", optional: true },
      ad_group_id: { kind: "nonNegativeInteger", optional: true },
      keyword_id: { kind: "nonNegativeInteger", optional: true },
      ad_id: { kind: "nonNegativeInteger", optional: true },
      storefront: { kind: "string", pattern: /^[A-Z]{2}$/, optional: true },
      claim_type: { kind: "enum", values: ["Click", "Impression"], optional: true },
      conversion_type: { kind: "enum", values: ["Download", "Redownload", "PreOrder"], optional: true },
      placement: { kind: "string", pattern: /^APPSTORE_[A-Z_]{1,48}$/, optional: true },
      click_date: appleAdsDateProperty,
      impression_date: appleAdsDateProperty,
    },
    validateEvent: (_screen, { result, http_status, ...attribution }, platform) => {
      if (platform !== "ios") {
        return false;
      }
      if (result === "matched") {
        return attribution.campaign_id !== undefined && http_status === undefined;
      }
      if (Object.keys(attribution).length !== 0) {
        return false;
      }
      return result === "http_error"
        ? typeof http_status === "number" && http_status >= 100 && http_status <= 599 && http_status !== 200
        : http_status === undefined;
    },
  },
  app_opened: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      // `unknown` is not a client value: a live client always knows whether it cold- or
      // warm-started. It exists because a day reconstructed from stored activity long after the
      // fact cannot know which it was, and inventing either would be a lie. The property stays
      // required so "we do not know" is a stored fact rather than an absent key that a reader
      // cannot tell apart from a client that failed to send one.
      launch_type: { kind: "enum", values: ["cold", "warm", "unknown"] },
      // The browser signals described beside `site_page_viewed`. Only the web app sends them, and
      // they are optional because the iOS and Android apps send none and a browser omits any value
      // it cannot read; the zone is the row's `timezone` column here.
      ...productAnalyticsBrowserSignalProperties,
    },
  },
  screen_viewed: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      review_prompt_config_version: { kind: "string", pattern: productAnalyticsReviewPromptConfigVersionPattern, optional: true },
    },
  },
  // The selection happens on the source screen, before the destination becomes visible.
  navigation_selected: {
    serverOnly: false,
    appOnly: true,
    requiresScreen: true,
    properties: {
      destination: { kind: "enum", values: ["review", "progress", "ai", "library", "settings"] },
      entry_point: {
        kind: "enum",
        values: [
          "tab_bar", "sidebar", "top_bar", "navigation_menu",
          "streak_badge", "leaderboard_badge", "review_menu", "navigation_command",
        ],
      },
    },
    validateEvent: (screen, { destination, entry_point }, platform) => {
      if (screen === destination) {
        return false;
      }

      switch (entry_point) {
        case "streak_badge":
        case "leaderboard_badge":
          return isReviewScreen(screen) && destination === "progress";
        case "review_menu":
          return isReviewScreen(screen);
        case "tab_bar":
        case "sidebar":
          return platform === "ios" || platform === "android";
        case "top_bar":
        case "navigation_menu":
          return platform === "web";
        case "navigation_command":
          return platform === "ios";
        default:
          return false;
      }
    },
  },
  import_opened: appInteraction,
  import_source_selected: {
    ...appInteraction,
    properties: { source: importSourceProperty },
  },
  import_started: {
    ...appInteraction,
    properties: {
      source: importSourceProperty,
      file_count: { kind: "nonNegativeInteger" },
    },
  },
  export_opened: appInteraction,
  export_format_selected: {
    ...appInteraction,
    properties: { format: exportFormatProperty },
  },
  export_started: {
    ...appInteraction,
    properties: { format: exportFormatProperty },
  },
  file_picker_opened: {
    ...appInteraction,
    properties: {
      ...fileOriginProperties,
      kind: { kind: "enum", values: ["document", "photo_library", "camera"] },
    },
    validateEvent: isValidFileOrigin,
  },
  file_attached: {
    ...appInteraction,
    properties: {
      ...fileOriginProperties,
      format: {
        kind: "enum",
        values: [
          "apkg", "colpkg", "csv", "ofc", "pdf", "md", "txt", "mochi", "xml", "zip", "xlsx",
          "xls", "json", "docx", "html", "py", "js", "ts", "yaml", "image", "nibomo", "other",
        ],
      },
      size_bytes: { kind: "nonNegativeInteger", optional: true },
    },
    validateEvent: isValidFileOrigin,
  },
  catalog_opened: {
    ...appInteraction,
    properties: { entry_point: { kind: "enum", values: ["review", "library"] } },
  },
  catalog_searched: {
    ...appInteraction,
    properties: catalogSearchProperties,
  },
  catalog_filtered: {
    ...appInteraction,
    properties: { result_count: { kind: "nonNegativeInteger" } },
  },
  catalog_sorted: {
    ...appInteraction,
    properties: catalogSortProperties,
  },
  catalog_deck_opened: {
    ...appInteraction,
    properties: { package_slug: { kind: "string", pattern: productAnalyticsSlugPattern } },
  },
  library_searched: {
    ...appInteraction,
    properties: searchCountProperties,
  },
  library_filtered: appInteraction,
  library_sorted: appInteraction,
  review_filter_selected: {
    ...appInteraction,
    properties: { kind: { kind: "enum", values: ["all_cards", "deck", "tags"] } },
  },
  review_undo_requested: appInteraction,
  review_speech_requested: {
    ...appInteraction,
    properties: { side: { kind: "enum", values: ["front", "back"] } },
  },
  deck_review_requested: appInteraction,
  review_card_ai_requested: appInteraction,
  chat_review_requested: appInteraction,
  chat_suggestions_shown: {
    ...appInteraction,
    properties: { count: { kind: "nonNegativeInteger" } },
  },
  chat_suggestion_selected: {
    ...appInteraction,
    properties: { index: { kind: "nonNegativeInteger" } },
  },
  ai_consent_shown: appInteraction,
  chat_new_requested: appInteraction,
  chat_history_opened: appInteraction,
  chat_switched: appInteraction,
  chat_stop_requested: appInteraction,
  // Our own in-app prompts, which are ours to decide when to show. The OS-level result of the
  // permission dialog a person may then be handed is a separate event, because a person can accept
  // this prompt and still deny the system one. `prompt` is spelled exactly as the prompt's own
  // surface above, so the answer joins to the surface without a mapping.
  prompt_answered: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      prompt: {
        kind: "enum",
        values: ["signin_after_review_prompt", "notifications_pre_prompt", "mobile_app_prompt"],
      },
      outcome: { kind: "enum", values: ["accepted", "dismissed", "snoozed"] },
    },
  },
  // Sent by iOS and Android when the app asks the OS for an App Store / Google Play rating dialog;
  // the OS reports neither whether it appeared nor the answer.
  store_review_requested: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      review_prompt_config_version: { kind: "string", pattern: productAnalyticsReviewPromptConfigVersionPattern, optional: true },
    },
  },
  // The OS-level permission dialog, whose outcome the app only observes. The surface is carried by
  // the event's own screen and never duplicated into a property: there is exactly one place a
  // surface belongs on an event. It carries the ordinary reading above and not the entry-point one
  // `signin_failed` has: an OS dialog can be answered after the app was backgrounded and resumed
  // somewhere else, so the screen is where the person is when the answer is reported and reading it
  // as the surface that asked for the permission would be wrong.
  permission_prompt_answered: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      permission: { kind: "enum", values: ["notifications", "photo_library", "camera", "microphone"] },
      outcome: { kind: "enum", values: ["granted", "denied", "dismissed"] },
    },
  },
  // The attachment itself, read against the `photo_library` and `camera` answers above: a person can
  // grant the permission, open the picker and still never attach anything, and until now the answer
  // was the last thing we knew about them.
  //
  // It is the asset landing on the draft or on the card, never the picker opening. A picker someone
  // backs out of is not an attachment, and analytics.product_events is append-only, so a row that
  // counted one could not be taken back.
  //
  // `source` repeats two of the `permission` values verbatim, so an attachment joins to its own
  // permission answer by equality; the two spellings have to stay identical for that join to keep
  // working. It names only the two origins an OS permission stands in front of, so an attach path
  // with no honest value here — a document import, a drag, a clipboard paste — reports nothing at
  // all rather than the nearest wrong one, and a per-source count is a floor under all attachments
  // rather than the total.
  //
  // Nothing describing the asset is reported: no file name, no dimensions, no byte size, no media
  // type. That an attachment happened is the fact; everything else is content a person chose.
  media_attached: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      source: { kind: "enum", values: ["photo_library", "camera"] },
    },
  },
  // The failure half, so an attachment that did not happen is countable against the ones that did.
  // A client reports both halves of a path or neither: a failure whose successes go unreported would
  // read as a failure rate rather than as the one-sided count it is.
  //
  // It carries no `source`, and no surface is required either, because a client only reports what it
  // observed: the preparation that fails is often already off the screen's own path, and the shared
  // rule is that a client which cannot name where the person is now sends no `screen` rather than a
  // guess. Every client that can name it stamps it as usual.
  //
  // `reason` is one value per terminal branch, and a client reports only the values its own code can
  // tell apart. `too_large` and `unsupported_type` come from a refusal the person can act on, and a
  // client that raises one error type for both reports the one it can prove; `server_error` is the
  // catch-all the other failure vocabularies here already use, meaning the attachment could not be
  // completed for a reason the person cannot act on. Every client mirror declares only the three
  // values its own code can reach, so an unreachable one cannot be typed at a call site.
  //
  // `offline`, `timeout` and `cancelled` are declared here with no producer yet. They belong to the
  // upload that reaches the network, which today is the media upload path and reports nothing here;
  // they stay in the vocabulary for it to fill. Until it does, a near-zero count on any of the three
  // is a producer that does not exist yet rather than a measurement.
  media_upload_failed: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      reason: {
        kind: "enum",
        values: ["offline", "timeout", "too_large", "unsupported_type", "server_error", "cancelled"],
      },
    },
  },
  chat_attachment_send_rejected: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      reason: { kind: "enum", values: ["too_many_attachments", "images_too_large"] },
    },
  },
  // One staged chat file upload or a file rejected before it could be uploaded.
  chat_file_upload_attempted: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      outcome: { kind: "enum", values: ["uploaded", "selection_failed", "upload_failed"] },
      size_bytes: { kind: "nonNegativeInteger", optional: true },
    },
  },
  // The analytics consent decision, which every other event in this catalog depends on having been
  // taken. They are three names rather than one answer with an outcome property because the shown
  // fact and the two answers are reported at different moments by different code paths, and because
  // two of them are `identityFree` above, which one answer carrying an outcome could not be: a
  // grant may be stored beside the id it produced. They are not `prompt_answered`: that event's
  // `prompt` enum repeats a surface verbatim so an answer joins to its own screen, and the consent
  // banner has no surface here because it is answered before a person is anywhere in the product.
  // They carry no properties for the same reason two of them carry no identity.
  consent_prompt_shown: {
    serverOnly: false,
    requiresScreen: false,
    identityFree: true,
    properties: {},
  },
  consent_granted: {
    serverOnly: false,
    requiresScreen: false,
    properties: {},
  },
  consent_declined: {
    serverOnly: false,
    requiresScreen: false,
    identityFree: true,
    properties: {},
  },
  // The two middle steps of the sign-in funnel, read against `signin_failed` below. Neither is
  // server-only, deliberately: the web funnel's producer is apps/auth, which is a server, but it
  // reports through the credential-free collector POST /v1/analytics/anonymous-events as a `web`
  // client, and `findClientReportableDefinition`
  // (apps/backend/src/productAnalytics/anonymousEvent.ts) rejects a serverOnly entry there outright
  // — the spec union above makes serverOnly together with requiresScreen unwritable in any case.
  //
  // Both require a surface so a producer always names where the sign-in happened: the auth origin
  // sends `signin` or `oauth_consent`, and a client adopting these would send `signin` or
  // `credential_recovery`. That is `screen` in its ordinary reading, where the person is now, and
  // not the entry-point reading the surface comment above reserves for `signin_failed` alone, so a
  // funnel must not read the three events' screens the same way. Optional method never changes
  // those historical boundaries.
  signin_code_requested: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods, optional: true },
    },
  },
  signin_succeeded: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods, optional: true },
    },
  },
  signin_failed: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods, optional: true },
      reason: {
        kind: "enum",
        values: [
          "invalid_code",
          "expired_code",
          // A sign-in that failed on an OTP challenge the auth service classified as already
          // consumed, which is a different drop cause from a code that ran out of time.
          // classifyVerifyFailure in apps/auth/src/routes/browser/verifyCode.ts maps that Cognito
          // failure to OTP_CHALLENGE_CONSUMED and keeps it apart from an expired session, and that
          // classification is what this value records, so folding it into `expired_code` would hide
          // a cause the origin can already tell apart and a person can act on. Only a producer that
          // separates the two states can report this value; one that does not reports
          // `expired_code` instead. A near-absent `code_already_used` is therefore a floor rather
          // than a zero, and the table is append-only, so stored rows keep whatever their producer
          // could tell apart.
          "code_already_used",
          "rate_limited",
          "offline",
          "server_error",
          "cancelled",
        ],
      },
    },
  },
  // Client observations: screen always names the current surface, unlike legacy signin_failed.
  // No email, provider subject, token, nonce or journey identifier belongs in these properties.
  // An explicit method choice; showing a remembered choice alone reports nothing.
  auth_method_selected: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods },
    },
  },
  // The code input is visible and usable, once per presentation; no delivery is inferred.
  auth_code_form_shown: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods },
    },
  },
  // A code verification request was launched; typing or client-side rejection reports nothing.
  auth_code_submitted: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods },
    },
  },
  // An explicit resend request was launched, after local guards passed.
  auth_code_resend_requested: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods },
    },
  },
  // accepted means the auth service accepted the request, never that an email was delivered.
  auth_code_request_finished: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods },
      action: { kind: "enum", values: productAnalyticsAuthCodeRequestActions },
      outcome: { kind: "enum", values: productAnalyticsAuthCodeRequestOutcomes },
    },
  },
  // The code verifier returned or failed; verified alone does not imply an app session.
  auth_code_verification_finished: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods },
      outcome: { kind: "enum", values: productAnalyticsAuthCodeVerificationOutcomes },
    },
  },
  // The provider authorization request was launched, not merely its control pressed.
  auth_provider_requested: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthProviders },
    },
  },
  // credential_received is a provider callback credential, before the app validates or exchanges it.
  auth_provider_finished: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthProviders },
      outcome: { kind: "enum", values: productAnalyticsAuthProviderOutcomes },
    },
  },
  // The app accepted and stored its session; provider credentials alone cannot produce this fact.
  auth_session_accepted: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods },
    },
  },
  // Account context and a usable workspace are available; accepting a session alone is insufficient.
  auth_account_ready: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods },
    },
  },
  // One account-identity linking operation returned or failed, as observed by the caller.
  auth_account_link_finished: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods },
      outcome: { kind: "enum", values: productAnalyticsAuthAccountLinkOutcomes },
    },
  },
  // The client observed its guest-data upgrade finish; backend guest_upgrade_completed stays authoritative.
  auth_account_connection: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      action: { kind: "enum", values: ["begin", "proof", "preview", "consent", "completion", "cancel"] },
      outcome: { kind: "enum", values: ["succeeded", "failed", "already_connected", "cancelled"] },
    },
  },
  auth_guest_upgrade_finished: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods },
      outcome: { kind: "enum", values: productAnalyticsAuthGuestUpgradeOutcomes },
    },
  },
  // The end of a session's account relationship, the counterpart to `signin_succeeded`. It is the
  // client's own observation of losing its credential and never a report of server-side session
  // revocation, which happens with no client present to see it: a session revoked while nothing is
  // running produces no row here at all.
  //
  // Read every count as a floor. It is not a rate against `signin_succeeded`, and it is not one
  // series across clients. Every client wipes its analytics queue at the identity boundary that
  // follows a sign-out — queued events belong to the person leaving, and delivering them afterwards
  // would name the wrong person on this append-only table — so a row survives only where the client
  // drained its queue with the departing credential still live, before the teardown started. Three
  // consequences follow, and each is a property of the transport rather than a measurement:
  //
  // 1. `account_deleted` is undeliverable by construction on every client, the web included. The
  //    client observes it only once the account is already gone, and POST /v1/analytics/events
  //    answers `410 ACCOUNT_DELETED` for that credential before it reads the batch body. An empty
  //    `account_deleted` series therefore says the transport refuses the row, not that nobody
  //    deletes an account; the `account_deleted` event below, which is server-derived, is the fact
  //    that actually counts deletions. Only the web even emits it: on iOS and Android the emit
  //    would race a synchronous `anonymous_id` rotation whose only possible winner is a row filed
  //    under the *next* person's identity, so those two clients report nothing rather than risk
  //    one misattributed row that cannot be repaired.
  // 2. `credential_expired` is web-only, and not because mobile loses the row: iOS and Android
  //    have no producer for the value at all. Every teardown it would describe there — an expired
  //    credential, an account context that came back naming somebody else, a silent restore that
  //    did not resolve — is reached by code nobody pressed, so there is no control to hold a
  //    bounded wait on, and a row emitted at one of them would either be discarded by the identity
  //    boundary that immediately follows or survive it and be filed under the next person. Both
  //    clients therefore declare the value in their event mirrors and emit nothing. The one
  //    pressed teardown on those clients that still does not drain is the credential-recovery
  //    erase, and its reason is its own: the credential it would drain with is the one being
  //    erased, and where the recovery was entered because that credential is gone — every reason
  //    Android raises the gate for, and on iOS all but the one where the credential is fine and
  //    only the workspace went missing — there is nothing to drain with at all. No guest identity
  //    is created at that moment either, on either client: both refuse to mint one while a
  //    credential-recovery state is stored, and the erase is reachable only while one is. The web
  //    keeps its rows because its queue is persisted per browser and its visitor
  //    identity does not rotate at this boundary, so a tab sent back to sign in reports the fact
  //    and a later load delivers it.
  // 3. Mobile therefore contributes `user_initiated` and nothing else, from the deliberate sign-out
  //    control, which is the one place a person is standing in front of something that can show a
  //    bounded wait. Even there the wait is bounded at two seconds, so a large or offline backlog
  //    loses its tail.
  //
  // All three lose in the same direction deliberately. `analytics.product_events` is append-only
  // with no repair path, so every choice here prefers the under-count to a row that names the wrong
  // person or the wrong moment.
  //
  // Upstream of all three, an install whose person turned product analytics off contributes nothing
  // here under any reason. That switch gates the capture rather than the delivery, so the row is
  // never written in the first place: the web returns from `enqueue` on
  // `isProductAnalyticsCollecting()`, iOS gets nil from `makePendingEvent` and Android returns from
  // `track`, each on the flag that setting sets. The bounded wait above does not survive it either.
  // iOS and Android return from the drain on the same flag before it reaches the queue at all, and
  // the web's drain runs its first pass into a flush that returns on it, so the pass loop ends
  // there. Nobody who opted out is made to wait out a bound for a flush that could not have sent
  // anything. A client released before the switch existed is stopped one layer further on, where
  // POST /v1/analytics/events drops the batch for a credential whose owner holds false. So this
  // series counts departures only among people who left collection on, and a fall in it can be that
  // population shrinking rather than fewer sign-outs.
  //
  // The one place the floor does not hold is the reason split, which is not a partition of
  // departures: one departure can produce rows under two reasons in the same session, on the web.
  // The sign-out control's marker is per document, and the session cookie it destroys is shared by
  // the browser. A person with two tabs open presses Log out in one — `user_initiated` there — and
  // the other tab's next request answers 401 and reports `credential_expired`. A Back into a
  // pre-sign-out document restored from the bfcache does the same. Each row is true to its own
  // definition, so neither is suppressed, and both are honest facts about the document that wrote
  // them. But summing the reasons counts that departure twice, and `user_initiated` alone counts
  // it once, so read the reason series rather than the total.
  //
  // `screen` is optional and is not comparable across clients: the web stamps whatever surface its
  // current route resolves to and carries none where the route resolves to none, while iOS and
  // Android pass the surface the pressed control is on — `settings` for the account screen, and
  // `signin` for the sign-out offered inside the sign-in flow.
  signed_out: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      reason: {
        kind: "enum",
        values: [
          // The deliberate sign-out control, and the only one of the three the person chose.
          "user_initiated",
          // Stored credentials discarded by the client because they can no longer be used.
          "credential_expired",
          // `credential_expired`'s known cause: the credential is equally unusable, but the client
          // was told why, so the two are never folded together. See consequence 1 above for why
          // this value has no deliverable producer on any client.
          "account_deleted",
        ],
      },
    },
  },
  guest_upgrade_completed: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      method: { kind: "enum", values: productAnalyticsAuthMethods, optional: true },
    },
  },
  // Persisted client-local false→true and true→false actions only; remote reads and backfills emit neither.
  first_review_onboarding_completed: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      source: { kind: "enum", values: ["review", "settings"] },
    },
  },
  first_review_onboarding_reset: {
    serverOnly: false,
    requiresScreen: false,
    properties: {},
  },
  // The card flip. It never reaches the backend on its own, so only a client can report it, and it
  // is the denominator `review_answered` is read against: the gap between the two is the person who
  // looked at the answer and walked away.
  review_card_revealed: {
    serverOnly: false,
    requiresScreen: true,
    properties: {},
  },
  // One graded answer, derived from the content.review_events row the answer stored rather than
  // reported by the client, so a review answered offline is counted once it syncs and is never
  // counted twice. The rating names the four buttons; the stored column holds them as 0..3 and the
  // producer maps them here, because a stored integer is unreadable in a query five months later.
  // `source` is the channel that produced the answer, which `platform` does not carry: the app's own
  // review flow, the in-app AI chat, or an external agent. It is optional because the producer omits
  // it wherever it cannot resolve the channel, and rows stored before it existed carry none; the
  // mapping lives beside that producer in serverFacts/reviewAnswers.ts.
  review_answered: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      rating: { kind: "enum", values: productAnalyticsReviewRatings },
      source: { kind: "enum", values: ["app", "ai_chat", "agent"], optional: true },
    },
  },
  review_answer_failed: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      reason: { kind: "enum", values: ["offline", "timeout", "sync_conflict", "server_error"] },
    },
  },
  // Menu and preview events carry the draft mode. Only a committed switch changes the session.
  review_menu_opened: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewScreen,
    properties: { mode: reviewModeProperty },
  },
  review_menu_action: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewScreen,
    properties: {
      mode: reviewModeProperty,
      action: { kind: "enum", values: ["queue", "settings_later", "settings_practice", "filter", "leaderboard"] },
    },
  },
  review_menu_closed: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewScreen,
    properties: { mode: reviewModeProperty },
  },
  review_mode_selected: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewScreen,
    properties: { previous_mode: reviewModeProperty, mode: reviewModeProperty },
  },
  review_mode_changed: {
    serverOnly: false,
    requiresScreen: true,
    properties: { previous_mode: reviewModeProperty, mode: reviewModeProperty },
    validateEvent: (screen, { previous_mode, mode }) => isReviewScreen(screen) && previous_mode !== mode,
  },
  review_queue_opened: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewScreen,
    properties: { mode: reviewModeProperty },
  },
  review_queue_closed: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewScreen,
    properties: { mode: reviewModeProperty },
  },
  review_later_toggled: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: (screen) => screen === "settings_later",
    properties: { enabled: { kind: "boolean" } },
  },
  review_timing_saved: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewTimingControl,
    properties: { field: reviewTimingFieldProperty, delay_seconds: { kind: "delaySeconds" } },
  },
  review_deferred: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewScreen,
    properties: { mode: reviewModeProperty, delay_seconds: { kind: "delaySeconds" } },
  },
  review_action_failed: {
    serverOnly: false,
    requiresScreen: true,
    properties: {
      action: { kind: "enum", values: ["defer", "practice_answer", "change_mode", "open_queue", "save_timing", "toggle_later"] },
      mode: { ...reviewModeProperty, optional: true },
      field: { ...reviewTimingFieldProperty, optional: true },
      reason: {
        kind: "enum",
        values: ["invalid_duration", "storage_full", "storage_error", "unavailable", "conflict", "server_error"],
      },
    },
    validateEvent: (screen, properties) => {
      const { action, mode, field, reason } = properties;
      if (action === "save_timing") {
        return mode === undefined && isReviewTimingControl(screen, properties);
      }
      if (field !== undefined || reason === "invalid_duration") {
        return false;
      }
      if (action === "toggle_later") {
        return screen === "settings_later" && mode === undefined;
      }
      return isReviewScreen(screen) && (action === "practice_answer" ? mode === "practice" : mode !== undefined);
    },
  },
  practice_started: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewScreen,
    properties: {},
  },
  practice_ended: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewScreen,
    properties: {
      reason: { kind: "enum", values: ["mode_changed", "scope_changed", "no_active_cards", "review_exited"] },
    },
  },
  practice_card_shown: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewScreen,
    properties: { shown_early: { kind: "boolean" } },
  },
  practice_card_revealed: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: isReviewScreen,
    properties: { shown_early: { kind: "boolean" } },
  },
  practice_answered: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      rating: { kind: "enum", values: productAnalyticsReviewRatings },
      delay_seconds: { kind: "delaySeconds" },
      shown_early: { kind: "boolean" },
    },
  },
  // The reminder loop, one pair read against itself: `notification_scheduled` is the denominator
  // and `notification_opened` the return it produced. Neither OS tells an app whether a local
  // notification it accepted was ever shown, so delivery is not observed and the scheduled fact is
  // the only denominator there is; the gap between the two therefore folds "never delivered"
  // together with "delivered and ignored", and cannot separate them. The two clients also count
  // different sets: Android reports the reminders it enqueued, iOS only the ones Notification
  // Center read back as pending, so a per-platform gap between scheduled and opened partly reflects
  // scheduler drops that iOS excludes by construction.
  //
  // A client reconciles its reminders on many triggers — a permission change, a schedule edit, a
  // sync, a foreground return, every recorded review — and re-schedules the same slots every time,
  // so the producer owes exactly one row per distinct slot it schedules and nothing when
  // reconciliation re-schedules a slot it already reported. Without that the event would measure
  // reconciliation frequency rather than reminders. A slot is a fixed clock position for a daily or
  // strict reminder; an inactivity reminder is a chain re-anchored by every review, so its slot is
  // the local day and the position within that day, and a day already counted reports nothing when
  // its chain shifts — which under-counts a reminder that fires and is replaced the same day.
  //
  // That slot ledger is never cleared when the person on the device changes, so after a sign-out,
  // an account deletion or a server switch the arriving subject does not re-count the slots the
  // departing subject already reported: they stay uncounted until they expire, which under-counts
  // by at most one scheduling horizon per boundary. The direction is deliberate. Clearing the
  // ledger at the identity boundary would instead re-report live slots and inflate the
  // denominator, and `analytics.product_events` is append-only, so an inflated denominator has no
  // repair path while a missing row simply stays missing.
  //
  // `notification_opened` is its own name rather than a property on `app_opened` because migrations
  // 0121 and 0126 reconstructed `app_opened` rows from stored activity: a property added there would
  // read as a gap on every reconstructed row instead of as "this launch was not from a reminder".
  //
  // One spike is permanent and is named here rather than left to be rediscovered. The ledger that
  // carries those already-reported slot ids starts empty, so on every install the first reconcile
  // after the release that shipped this event reports the reminders the install already had pending
  // — up to seven review reminders in daily mode, as many as the review pending-request limit
  // allows in inactivity mode (26 with strict reminders on and 50 without on Android, 40 and 64 on
  // iOS), plus up to twenty-four strict — as newly scheduled. Nothing on the row separates them
  // from reminders scheduled for the first time, and the data that would is held only by the OS,
  // which does not say when it accepted a pending request. That is not corrected: the spike is one
  // release boundary wide, and `analytics.product_events` is append-only with no repair path.
  notification_scheduled: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      notification_kind: { kind: "enum", values: productAnalyticsNotificationKinds },
    },
  },
  notification_opened: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      notification_kind: { kind: "enum", values: productAnalyticsNotificationKinds },
    },
  },
  // A launch from a Home Screen or Lock Screen widget, its own name for the reason given for
  // `notification_opened`. Clients released before `widget_kind` existed omit it, and every tap they
  // send came from the Review widget.
  widget_opened: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      widget_kind: { kind: "enum", values: productAnalyticsWidgetKinds, optional: true },
      widget_size: {
        kind: "enum",
        values: ["small", "medium", "large", "accessory_circular", "accessory_rectangular", "accessory_inline"],
      },
    },
  },
  // A stock reported on change: the widgets of one kind placed on this installation, by size, sent
  // on a foreground only when that kind's counts differ from its last report. The Review kind's
  // first report, and the first after a cloud identity reset, is its current state, zeros included;
  // a kind never reported counts as all zeros, and all zeros means every widget of it was removed.
  // Clients released before `widget_kind` existed omit it and counted Review widgets only. The
  // accessory counts come with `lock_screen` alone, whose small, medium and large are 0. Whether a
  // person has a widget on a day is read from the latest row at or before that day's end for each
  // kind on each of their anonymous_ids.
  widget_placement_changed: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      widget_kind: { kind: "enum", values: productAnalyticsWidgetKinds, optional: true },
      small_count: { kind: "nonNegativeInteger" },
      medium_count: { kind: "nonNegativeInteger" },
      large_count: { kind: "nonNegativeInteger" },
      accessory_circular_count: { kind: "nonNegativeInteger", optional: true },
      accessory_rectangular_count: { kind: "nonNegativeInteger", optional: true },
      accessory_inline_count: { kind: "nonNegativeInteger", optional: true },
    },
  },
  card_create_started: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      entry_point: {
        kind: "enum",
        values: ["cards", "deck_detail", "review", "ai", "quick_action"],
      },
    },
  },
  // Records a new card committed by the local editor, which can happen offline before server sync.
  manual_card_saved: {
    serverOnly: false,
    requiresScreen: true,
    properties: {},
  },
  // First server insert of a card. An unmarked legacy snapshot can still be an offline demo.
  card_addition_committed: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      demo_status: {
        kind: "enum",
        values: ["demo", "non_demo", "unknown"],
      },
    },
  },
  card_addition_recovered: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  card_created: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      // The channel the card was written through, which `platform` does not carry: the app's own
      // authoring, the in-app AI chat, an external agent, or a workspace package the person
      // imported. It is spelled exactly as `review_answered.source` where the two overlap, so a
      // creation and an answer from the same channel join by equality, and it is resolved the same
      // way - from the replica's actor kind - except where the writing transaction names its own
      // channel, which only the workspace-package import does.
      //
      // `catalog_install` has no producer and keeps none while installing stays separate from
      // authoring: an installed card is written by the install's own SQL and never reaches the
      // content writes producer at all (../catalog/distribution/install/persistence.ts), so the whole
      // install is reported once as `catalog_deck_installed` rather than as one creation per card.
      // The value is declared because it names the one channel this vocabulary would otherwise
      // leave unspellable, and a zero count on it is that decision rather than a measurement.
      //
      // Optional because the producer omits it wherever the channel cannot be resolved - a replica
      // the scoped read did not reach, an actor kind that is no channel a person writes through -
      // and because rows stored before it existed carry none. It is never guessed: `app` means a
      // client installation replica and nothing else.
      source: {
        kind: "enum",
        values: ["app", "ai_chat", "agent", "catalog_install", "package_import"],
        optional: true,
      },
    },
  },
  // One authoring edit a person made to a card, and the narrowest of the content facts. It is not
  // "the card row was written": the overwhelming majority of writes that reach `content.cards` are
  // reviews rescheduling a card, a workspace progress reset putting a whole library back to new, or
  // background managed-image settlement with no person acting at all, and counting those under an
  // authoring name would have made this series a disguised measure of review volume.
  //
  // WHAT AN AUTHORING EDIT IS. A write that left the card alive and left at least one of its front
  // text, back text and tags different from the value the server held before that write. Those
  // three fields are the whole definition. `card_type`, `metadata`, `created_at`, `due_at`, every
  // FSRS column and every sync bookkeeping column are out, so a review, a progress reset, a settled
  // managed image and a client re-syncing a library it has not touched report nothing whenever the
  // write leaves those three fields holding what the server already held. For two of those four
  // that is not merely ordinary but certain, because neither is a client push at all: a workspace
  // progress reset is a server-side UPDATE of scheduling columns only (../workspaces/management.ts)
  // and creates no client outbox entry on any of the three clients, and a settled managed image is
  // the other server-side write named just below - both reach neither collection point, so both
  // contribute exactly zero. Read a `card_updated` spike after a bulk reset as something else.
  // For the other two it is only what such a write ordinarily does, because a review and a re-sync
  // are each pushed as a whole card snapshot that carries authored text too, and stale text in that
  // snapshot reverts what the server held. A revert is a change and is counted - see OVER-COUNTS
  // below.
  //
  // The comparison is made against the row the database held, never against the request: the
  // clients are offline-first and push a full card snapshot on every write, so which fields a
  // request names carries no information about what changed.
  //
  // A person attaching media in a client IS counted, because the attachment is a markdown reference
  // written into the card's own text and pushed as an edit of that text, which is what it is. The
  // backend appending or settling a generated image is not: no person acted, and that path writes
  // `content.cards` through a statement of its own that reaches neither collection point
  // (../cards/managedMedia/managedImageSettlement.ts).
  //
  // ONE ROW IS ONE EDIT - not one card, and not one editing session. The event id is derived from
  // the card id and the writing operation's `last_operation_id` together. That deliberately does
  // not share the shape of `card_created` and `card_deleted`, which are keyed on the card alone
  // because a card is created once and is first tombstoned once; a card can be edited any number of
  // times, and an entity-only key would have counted cards ever edited instead. Two edits made
  // inside the same millisecond are two operations and stay two rows, which a timestamp-based key
  // would have collapsed.
  //
  // One edit is never two rows either, by two different mechanisms depending on where the write
  // came from. A sync push carries the client's own queued operation id, so a replayed push of one
  // edit derives the same event id and the writer's ON CONFLICT drops it. The agent surfaces mint a
  // fresh operation id per call, so a repeated agent call derives a different event id, and what
  // stops that counting twice is the comparison itself: the first call already stored the text the
  // second one sends, so the second finds nothing changed.
  //
  // DELETION AND RESURRECTION. A write that tombstones a live card reports `card_deleted` and no
  // edit, even when the same write also carried different text; a write over a card the server
  // already holds tombstoned reports nothing, because editing a tombstone is not authoring. A write
  // that brings a tombstoned card back alive with different text does report an edit, which is how
  // an offline edit that outranks another device's delete by last-write-wins lands, and how an
  // Android client that clears the tombstone on save lands. Since `card_deleted` counts a card once
  // ever, the two series can show an edit dated after that card's deletion, and can show one
  // deletion and a later edit for a card that is currently alive.
  //
  // A resurrection carrying the card's text unchanged reports nothing at all, and Android is the
  // one client that can produce it: its card repository clears the tombstone on save whether or not
  // the text moved, where iOS and web guard every local write on the card still being alive. It is
  // not a common shape even there, because it needs another device to have tombstoned the card and
  // needs the save that finds it to change none of the three authored fields. Nothing in the event
  // set marks a card as alive again, so that card's `card_deleted` stands alone forever with no
  // counter-signal, and `card_created` minus `card_deleted` under-counts the live library by every
  // card resurrected without an edit. Read that difference as a lower bound on the live library,
  // never as its size.
  //
  // UNDER-COUNTS, ALL DELIBERATE, because `analytics.product_events` is append-only with no repair
  // path and an inflated count could never be taken back. An edit that loses last-write-wins to
  // another device is discarded by the sync push before any row changes and is never counted - the
  // server never held that text. An edit folded into the same write as a deletion is counted only
  // as the deletion. Tags are compared without regard to order, so reordering a card's tags and
  // changing nothing else is not an edit. And any two edits a client collapses into one queued
  // operation before pushing are one row, because the server only ever sees the result.
  //
  // OVER-COUNTS, EACH KNOWN AND NONE OF THEM DELIBERATE. None is a bug in the comparison - the
  // stored authored text really did change - but each attributes an edit to something no person
  // authored, and on an append-only table with no repair path the disclosure is the whole remedy.
  //
  //  - A LAST-WRITE-WINS REVERT COUNTS AS AN EDIT, so a review can store `card_updated`. Every
  //    client push is a whole card snapshot, and the client freezes that snapshot into its outbox
  //    at the moment it queues the write, so a device holding text older than the server's sends
  //    the stale text and pulling before pushing cannot refresh an already-queued payload. The
  //    snapshot is stamped with the moment of the action that queued it, which outranks the stored
  //    version by last-write-wins, so the server's text is written back to what that device still
  //    held. The comparison sees a change because there was one.
  //    THE DOMINANT SOURCE OF THIS IS A SECOND DEVICE, not any one feature. One person edits a
  //    card's back text on a phone at 10:00; their laptop, which last pulled at 09:00, reviews that
  //    card at 10:05 and pushes at 10:06; the push wins, reverts the phone's edit, and stores a
  //    second `card_updated` attributed to a review. No server-side writer is involved. Size this
  //    noise by how many people review offline on a device that is behind, which is ordinary
  //    multi-device use.
  //    Backend managed-image append and settlement
  //    (../cards/managedMedia/managedImageSettlement.ts) opens the same window from the server
  //    side, and is one instance of the mechanism rather than its cause - much rarer, because it
  //    needs that AI feature. That one instance now has a narrow exception: the snapshot write
  //    reconciles managed-image references against the stored row before it stores anything
  //    (../cards/managedMedia/managedImageSnapshotMerge.ts). It puts back a reference the stored
  //    row still holds and the push dropped, and it settles a reference the push still carries in a
  //    stale lifecycle state - the `?state=pending` or `?state=failed` marker on a `fcasset:`
  //    destination - back to the state the stored row holds. Either way, a stale push whose ONLY
  //    difference from the stored text was that reference reproduces the stored text and the
  //    comparison sees no change at all. Where the restore half stops: the reference is put back as
  //    a trailing block, which reproduces the stored text only while the image is still the last
  //    thing on its side, so a later chat turn's prose, another device's note, or a partly removed
  //    second image after it all leave merged text that matches neither side, and one row is stored
  //    for a push that authored nothing. It also does not reach the device-to-device case above,
  //    where the server holds no reference to put back, or a stale push that also reverts a genuine
  //    edit. What the exception removes is the silent loss of the image behind the over-count in
  //    that window, not every managed-image loss: a stale snapshot of the same card in a LATER
  //    request is still honoured. That one is named at the merge.
  //    THE SETTLE HALF CARRIES AN UNDER-COUNT, recorded in this bullet rather than in the list
  //    above because the merge is what creates it. A push whose only authored difference from the
  //    stored text was a lifecycle query string the merge actually rewrites now stores that text
  //    byte for byte, so `cardAuthoringFieldsChanged` (../cards/shared.ts) sees no change and no
  //    `card_updated` is stored at all, where before the merge that push stored one. The merge does
  //    not rewrite every such push, and a push it skips still stores its row: an asset the stored
  //    card names twice in two different states is ambiguous and left alone, and a reference in one
  //    of the wider shapes the backend pattern rejects is invisible to the merge. Both of those are
  //    reachable only by hand editing. Do not read the missing rows as lost edits: the lifecycle
  //    query string is server-owned state rather than authored text, and a person reaches it only
  //    by hand-editing the raw card Markdown in a card editor, an edit this merge settles back
  //    rather than counts. Web is one of the clients whose editor exposes that raw text, not the
  //    only one, so sizing these rows against web usage alone understates them. Two shapes, bounded
  //    separately: a stale device's push loses a row it should never have stored, which replaces an
  //    over-count rather than adding to the total error, while a hand edit of that string loses a
  //    row a person really did type. Only the first sits inside the same window as the over-count
  //    above; the hand edit needs no window, because a fully caught-up device whose person types a
  //    state differing from the stored one suppresses its row immediately.
  //  - A LEGACY EFFORT LEVEL BECOMES A TAG ON THE WAY IN, so a push that authored nothing can store
  //    an edit. The sync contract translates an older client's `effortLevel` on a card, and an
  //    older client's `effortLevels` inside a deck's filter, into ordinary tags before any write
  //    sees them (../sync/contracts/snapshots.ts). A still-shipping older client that sends
  //    `medium` or `long` for an entity whose stored tags do not already carry that tag has the tag
  //    appended server-side, the comparison sees the longer list, and one `card_updated` or
  //    `deck_updated` is stored for a snapshot carrying nothing a person changed. Bounded and
  //    legacy-only: modern clients send `fast`, which is never appended, and once the tag is stored
  //    the next push of that entity matches. One row per affected entity.
  //  - REMOVING A MANAGED IMAGE CAN GO UNCOUNTED THE FIRST TIME. This one is an under-count and it
  //    belongs to the merge above rather than to the list higher up, because the merge is what
  //    creates it. The server cannot tell a device that never pulled an image from a person who
  //    deleted one - nothing records what a replica has been sent - so it resolves the ambiguity by
  //    restoring once, and only against a stored row the pushing device did not itself write. That
  //    leaves the ordinary single-device case counted normally: pull the settled card, review it
  //    once, and that push already stamped the row with this device's replica, so the removal after
  //    it is honoured on the first attempt and reports its row. The restore fires when the stored
  //    row is someone else's - the settlement write itself, or another device - and even then the
  //    removal is silent only if the merged text comes back byte-identical to the stored text. That
  //    needs both conditions from the bullet above: the missing reference was the ONLY difference,
  //    and the image was still the trailing block on its side. Remove the image and edit a word in
  //    the same save, or leave anything after the image, and the first removal reports a row too.
  //    The second removal always stands and reports one. Bounded by how often anyone deletes an
  //    AI-generated image.
  //  - DROPPING A STORED DUPLICATE TAG COUNTS AS AN EDIT, once per affected card. The snapshot
  //    write path dedupes the tags it stores (`normalizeCardSnapshotInput` in
  //    ../cards/snapshotWrites.ts), so the first push that reaches a row written before that dedupe
  //    existed and still holding the same tag twice stores a shorter tag list than it found. The
  //    comparison is multiset-correct on purpose (../cards/shared.ts), so it sees that, correctly
  //    by its own definition and wrongly as a record of authoring. One row per such card, one
  //    time.
  //
  // NO BACKFILL, AND ONE OLDER COMMENT THIS ENTRY SUPERSEDES. Nothing has ever reconstructed these
  // two names, so the series begins when this producer shipped.
  // `db/migrations/0120_backfill_product_analytics_server_facts.sql` skipped them explicitly, and
  // the reason it gives at its line 239 - that the content producer emits creations only - was true
  // when 0120 was written and had already stopped being true before either of these two names
  // existed: `card_deleted` and `deck_deleted` shipped first and are what made it false. These two
  // names only make it false a second time. Migration comments are immutable, so it is corrected
  // here rather than there; what stands there is the decision not to backfill, not its reason.
  // Mind which neighbours that boundary applies to: 0120 reconstructed `card_created` and
  // `deck_created` and reaches back into history, while `card_deleted` and `deck_deleted` were
  // never backfilled either and begin at their own producer. Never read a reconstructed series
  // against a live-only one across the date its producer shipped.
  //
  // No property is carried, for the same reason the deletions carry none: anything describing what
  // changed would be content a person typed. Which channel the edit came through is not declared
  // either - `platform` already separates an agent edit from a device one, and `source` stays a
  // `card_created` property so that a value there always names how a card came to exist.
  card_updated: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  deck_created: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  // One authoring edit a person made to a deck, under the same boundary `card_updated` states in
  // full above: keyed on the deck id and the writing operation together so one row is one edit,
  // measured against the row the database held rather than against the request, and never
  // backfilled, so this series begins at its producer while `deck_created` reaches back into
  // history through 0120.
  //
  // A deck is a saved tag filter, so what a person authors about one is its name and the tags its
  // filter selects, and those two are the whole definition here. The filter definition carries
  // nothing else a person chose - its `version` is the stored shape - and a deck's `created_at` is
  // rewritten by the same statement without being authoring. A deletion re-sends the deck's own
  // stored name and filter, so it reports `deck_deleted` and no edit. Deck tags are compared
  // without regard to order, so a pure reordering is not counted.
  deck_updated: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  // The other end of a card's or a deck's life, derived from the tombstone the write left behind
  // rather than from the client that asked for it, exactly as the creations above are.
  //
  // One row per entity the server first saw tombstoned, keyed on the entity alone. The agent SQL
  // tool's single and bulk card and deck deletes are the only callers of the per-entity delete
  // path; every deletion a person makes on a client instead arrives as a snapshot carrying a
  // tombstone - a sync push, a bootstrap snapshot, or a guest merge - and is counted when it lands,
  // which is what keeps the offline-first clients inside the count at all. An entity created and
  // deleted before it ever synced alive arrives as a first write that is already a tombstone and
  // reports both its creation and its deletion, so those entities do not leave `card_created` minus
  // `card_deleted` overstating the live library.
  //
  // A tombstone for an entity the server already had tombstoned changes nothing and reports
  // nothing, so a client re-syncing its whole library cannot count one deletion twice. The same key
  // sets the one boundary in the other direction: an entity a client brings back by pushing a
  // snapshot with the tombstone cleared, and then deletes again, is still one row here, so these
  // count entities ever deleted rather than deletion actions.
  //
  // Nothing that removes content as a side effect is counted here. Deleting a workspace or an
  // account drops the workspace row and takes its cards and decks with it; those two decisions
  // report `workspace_deleted` and `account_deleted` below and a cascade never inflates these.
  // They carry no properties: anything describing what was deleted would be content a person typed,
  // and unlike `card_created` there is no channel worth naming, because the tombstone reaches the
  // server over whichever connection happened to sync it rather than over the one it was made on.
  card_deleted: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  deck_deleted: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  // The three destructive decisions a person can take about their own data, each reported by the
  // backend that carried it out and by nothing else. None carries a property: what was destroyed is
  // the person's own content, and the decision is the whole fact.
  //
  // `account_deleted` is the one event here that is stored and then rewritten by the transaction
  // that stored it. Account deletion collapses every row the person ever produced onto a single
  // anonymized user id and clears the identity columns beside them, so this row is written just
  // before that sweep and is swept with the rest; a row written after it would be the only one left
  // carrying the ids the deletion exists to remove. What that costs is countability by actor: each
  // deleted person's rows share a pseudonym minted for that one deletion and stored nowhere, so the
  // number of deletions is the number of rows and never a count of distinct users. It is also the
  // one event whose event_id is random rather than derived, because a derived id is a reproducible
  // function of its inputs and this catalog is public, so deriving it from the ids being erased
  // would hand anyone holding a user id a way back to that person's anonymized history.
  account_deleted: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  // One workspace the person deleted, which takes its cards, decks and review history with it. The
  // workspace row is gone by the time this is reported, so `workspace_id` names a workspace that no
  // longer exists and joins to nothing outside this table.
  workspace_deleted: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  // Every scheduling state in one workspace put back to new, keeping the cards themselves. Reported
  // only when the reset had something to reset: a confirmed reset of a workspace with nothing
  // scheduled writes nothing and reports nothing, so this counts resets that changed cards rather
  // than confirmations. The reset leaves no row of its own to key on, so the event is keyed on the
  // workspace and the instant: two resets of one workspace inside the same millisecond would count
  // as one, and nothing else can collide.
  study_progress_reset: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  // An import retry with the same import id can create fresh cards but cannot add a second
  // import fact, so card_count can undercount card_created rows with source package_import.
  workspace_package_imported: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      card_count: { kind: "nonNegativeInteger" },
    },
  },
  workspace_package_exported: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      format: { ...exportFormatProperty, optional: true },
    },
  },
  // A person creating an API key for the terminal / AI-agent client, which is the moment that client
  // becomes usable for them at all. It is the connection being created and never a request the agent
  // later makes, so a key created and never used is still counted once here. Revoking one reports
  // nothing. The row carries no platform: the connection is created from a human-authenticated
  // client whose platform is a request header claim, and `agent` belongs to the facts that client
  // goes on to produce rather than to its creation.
  agent_connection_created: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  // One in-app feedback message that reached support.feedback_submissions. The prompt events the
  // same surface records are deliberately not reported: this counts the message a person chose to
  // send. Nothing about it is carried - the message is theirs, and the trigger, platform and locale
  // stored beside it are client claims that belong to the submission row rather than here.
  //
  // The submission is idempotent on the client's own id, so a resend is one message and not two.
  // The cost of that boundary is the other direction: a submission stored on a request that then
  // failed is counted only when the client sends it again, and not at all if it never does.
  feedback_submitted: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  friend_invitation_created: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  // One event per directed friendship row, so an accepted invitation produces two: the inviter and
  // the accepter each gained a friend, and each sees that when looking only at their own events.
  // Emitting one event for the pair would leave one of the two people with no record of it.
  friendship_created: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  // Sandbox grants access, so it can produce entitlement_changed. Provider payment and
  // revocation facts are production only, independent of client analytics consent.
  //
  // `entitlement_changed` is the one entry whose timing is not the fact's own. The refresh that
  // discovers the change runs on that person's next authenticated sync pull and right after the
  // billing layer stores a provider's purchase transition, so `occurred_at` is when we learned the
  // answer moved and not when the provider or the operator moved it; when only a pull discovers it,
  // the lag is one pull, and for a person who stops opening the app it is unbounded. Nothing earlier
  // is readable at that call site, and taking the purchase's own timestamp would claim we knew sooner
  // than we did.
  //
  // It reports a tier or status move and nothing else. The cached row it is derived from also changes
  // when only the paid-through date moves, which is a renewal rather than a change in access, so the
  // producer's call site emits nothing for it; the renewal is `subscription_renewed`.
  entitlement_changed: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      from_tier: { kind: "enum", values: productAnalyticsEntitlementTiers },
      to_tier: { kind: "enum", values: productAnalyticsEntitlementTiers },
      from_status: { kind: "enum", values: productAnalyticsEntitlementStatuses },
      to_status: { kind: "enum", values: productAnalyticsEntitlementStatuses },
      source: { kind: "enum", values: productAnalyticsEntitlementSources },
      provider: { kind: "enum", values: productAnalyticsBillingProviders, optional: true },
      environment: { kind: "enum", values: productAnalyticsBillingEnvironments, optional: true },
    },
  },
  // A provider-granted free trial beginning. A trial is an `active` purchase and not a status of its
  // own, so this is the only place the start of one is a fact; a grant is never a trial, because
  // nobody is going to be charged for it.
  trial_started: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      tier: { kind: "enum", values: productAnalyticsEntitlementTiers },
      provider: { kind: "enum", values: productAnalyticsBillingProviders },
      period: subscriptionPeriodProperty,
    },
    validateEvent: (_, { tier, period }) => period === undefined || tier === "premium",
  },
  // One purchase that completed and was paid for, which is the conversion fact. A renewal of it is
  // `subscription_renewed` instead. A resubscribe after a lapse is a new decision and reported again.
  //
  // The price is the local-currency amount the provider reports, in millionths of the major unit;
  // its two properties are written together or not at all.
  purchase_completed: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      tier: { kind: "enum", values: productAnalyticsEntitlementTiers },
      provider: { kind: "enum", values: productAnalyticsBillingProviders },
      kind: { kind: "enum", values: productAnalyticsPurchaseKinds },
      period: subscriptionPeriodProperty,
      product_id: { kind: "string", pattern: productAnalyticsStoreProductIdPattern },
      purchase_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
      environment: { kind: "enum", values: ["production"], optional: true },
      price_amount_micros: priceMicrosProperty,
      price_currency: priceCurrencyProperty,
    },
    validateEvent: (_, properties) => {
      if (properties.kind === "one_time" && properties.period !== undefined) return false;
      if (properties.purchase_id === undefined && properties.environment === undefined) return true;
      return properties.kind === "one_time" && isOneTimePurchase(properties)
        && (properties.price_amount_micros === undefined) === (properties.price_currency === undefined);
    },
  },
  // A withdrawal of the one-time entitlement does not by itself establish a refund amount.
  purchase_revoked: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      tier: { kind: "enum", values: productAnalyticsEntitlementTiers },
      provider: { kind: "enum", values: productAnalyticsBillingProviders },
      kind: { kind: "enum", values: ["one_time"] },
      product_id: { kind: "string", pattern: productAnalyticsStoreProductIdPattern },
      purchase_id: { kind: "string", pattern: productAnalyticsUuidPattern },
      environment: { kind: "enum", values: ["production"] },
      reason: { kind: "enum", values: productAnalyticsSubscriptionRevokedReasons },
      refund_amount_micros: { kind: "nonNegativeInteger", optional: true },
      refund_currency: { kind: "string", pattern: productAnalyticsCurrencyPattern, optional: true },
    },
    validateEvent: (_, properties) => isOneTimePurchase(properties)
      && (properties.refund_amount_micros === undefined) === (properties.refund_currency === undefined),
  },
  // The provider charging a held subscription again on schedule: one row per paid period after the
  // first, so revenue over a person's lifetime is `purchase_completed` plus these. The first charge
  // after a trial is the purchase's `purchase_completed`, never this. Price as on `purchase_completed`.
  subscription_renewed: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      tier: { kind: "enum", values: productAnalyticsEntitlementTiers },
      provider: { kind: "enum", values: productAnalyticsBillingProviders },
      kind: { kind: "enum", values: ["subscription"] },
      period: subscriptionPeriodProperty,
      product_id: { kind: "string", pattern: productAnalyticsStoreProductIdPattern },
      price_amount_micros: priceMicrosProperty,
      price_currency: priceCurrencyProperty,
    },
  },
  // A provider pulling a purchase it had granted: a refund, a chargeback or a family-sharing removal.
  // This is the terminal `revoked` status and never an expiry, which ends access without anybody
  // taking it back and is visible as `entitlement_changed` alone.
  subscription_revoked: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      tier: { kind: "enum", values: productAnalyticsEntitlementTiers },
      provider: { kind: "enum", values: productAnalyticsBillingProviders },
      reason: { kind: "enum", values: productAnalyticsSubscriptionRevokedReasons },
    },
  },
  // Auto-renewal turned off on a subscription the person still holds. It exists because neither the
  // tier nor the status changes at that moment - access runs to the end of the period already paid
  // for - so no other fact here can see it, which makes it the earliest churn signal available. With
  // `reason: billing_error` the provider gave up on a failed charge instead, and access has typically
  // already ended.
  autorenew_disabled: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      tier: { kind: "enum", values: productAnalyticsEntitlementTiers },
      provider: { kind: "enum", values: productAnalyticsBillingProviders },
      reason: { kind: "enum", values: productAnalyticsAutorenewDisabledReasons },
      // The period the person was in when renewal turned off.
      period_type: { kind: "enum", values: productAnalyticsBillingPeriodTypes },
      // Present only when the provider reported a survey answer with the cancellation.
      survey_reason: { kind: "enum", values: productAnalyticsCancellationSurveyReasons, optional: true },
    },
  },
  // The mirror of `autorenew_disabled`: auto-renewal turned back on before access ended, so a
  // cancellation followed by this is a changed mind rather than churn.
  autorenew_enabled: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      tier: { kind: "enum", values: productAnalyticsEntitlementTiers },
      provider: { kind: "enum", values: productAnalyticsBillingProviders },
    },
  },
  // A renewal charge failing, when the provider first enters its payment-failure state, so
  // involuntary churn is visible when it starts and not only as the entitlement change it may cause.
  // Recovery has no fact of its own: from a `paid` failure it is the `subscription_renewed` of the
  // recovered charge; from a `trial` failure it is the purchase's first `purchase_completed` itself.
  billing_issue_started: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      tier: { kind: "enum", values: productAnalyticsEntitlementTiers },
      provider: { kind: "enum", values: productAnalyticsBillingProviders },
      // The period whose renewal charge failed: a failed first charge after a trial is `trial`.
      period_type: { kind: "enum", values: productAnalyticsBillingPeriodTypes },
    },
  },
  style_settings_opened: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: (screen) => screen === "settings",
    properties: {
      entry_point: { kind: "enum", values: productAnalyticsStyleEntryPoints },
    },
  },
  // What a person did on the paywall and in the purchase flows, as each client saw it. These are
  // ordinary client events and not billing facts: they obey the off switch, and none of them is
  // evidence that anything was sold or granted. The surface beneath the paywall is stamped
  // ambiently, as on `card_create_started`.
  //
  // One preview spans all style changes until expiry. Each explicit Keep can open a new offer.
  style_preview_started: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      preview_id: { kind: "string", pattern: productAnalyticsUuidPattern },
      entry_point: { kind: "enum", values: productAnalyticsStyleEntryPoints },
    },
  },
  style_preview_keep_requested: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      preview_id: { kind: "string", pattern: productAnalyticsUuidPattern },
      presentation_id: presentationIdProperty,
    },
  },
  style_preview_expired: {
    serverOnly: false,
    requiresScreen: false,
    properties: { preview_id: { kind: "string", pattern: productAnalyticsUuidPattern } },
  },
  // The chat hint is visible independently of opening the price sheet.
  paywall_hint_shown: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      presentation_id: presentationIdProperty,
      entry_point: { kind: "enum", values: ["chat_result"] },
      content_version: contentVersionProperty,
      created_card_count: { kind: "nonNegativeInteger" },
    },
  },
  paywall_hint_tapped: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: (screen) => screen === "ai",
    properties: {
      entry_point: { kind: "enum", values: ["chat_result"] },
      ...premiumPresentationProperties,
    },
  },
  // A granted reservation can still be interrupted. Only paywall_shown establishes price visibility.
  paywall_eligible: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      ...appOpenPaywallProperties,
      presentation_id: presentationIdProperty,
    },
  },
  paywall_skipped: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      ...appOpenPaywallProperties,
      presentation_id: { ...presentationIdProperty, optional: true },
      reason: {
        kind: "enum",
        values: [
          "navigation", "interaction", "review_active", "other_prompt", "offline", "access",
          "cooldown", "server_declined", "not_ready", "expired", "interrupted",
        ],
      },
    },
  },
  paywall_failed: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      ...appOpenPaywallProperties,
      presentation_id: { ...presentationIdProperty, optional: true },
      reason: { kind: "enum", values: ["state", "claim", "price", "presentation"] },
    },
  },
  premium_settings_tapped: {
    serverOnly: false,
    requiresScreen: true,
    validateEvent: (screen) => screen === "settings",
    properties: {
      entry_point: { kind: "enum", values: ["subscription_settings"] },
      ...premiumPresentationProperties,
    },
  },
  // The paywall can appear even when its price never loads.
  paywall_opened: {
    serverOnly: false,
    requiresScreen: false,
    validateEvent: (screen, { entry_point }) => entry_point !== "subscription_settings" || screen === "settings",
    properties: paymentPathProperties,
  },
  // One UUID per actual visible presentation, retained with its original entry point across
  // guest sign-in and provider redirects. guest_return names the web offer reopened after sign-in.
  paywall_shown: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      entry_point: { kind: "enum", values: productAnalyticsPaywallEntryPoints },
      presentation_id: { ...presentationIdProperty, optional: true },
      review_trigger: { kind: "enum", values: productAnalyticsPaywallReviewTriggers, optional: true },
      local_date: { kind: "localDate", optional: true },
      time_zone: { kind: "timeZone", optional: true },
      content_version: { ...contentVersionProperty, optional: true },
      account_kind: { kind: "enum", values: ["guest", "registered"], optional: true },
      offer_type: { kind: "enum", values: ["free_trial", "standard"], optional: true },
      period: subscriptionPeriodProperty,
      monthly_price_micros: priceMicrosProperty,
      annual_price_micros: priceMicrosProperty,
      price_currency: priceCurrencyProperty,
      review_prompt_config_version: { kind: "string", pattern: productAnalyticsReviewPromptConfigVersionPattern, optional: true },
    },
    validateEvent: (_, { monthly_price_micros, annual_price_micros, price_currency }) =>
      (monthly_price_micros !== undefined || annual_price_micros !== undefined) === (price_currency !== undefined),
  },
  // Only an observed action: closing/back/swiping is dismissed, never an inferred free choice.
  // A presentation with no observed action has no choice event; accepted retries are separate actions.
  paywall_choice: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      ...purchaseContextProperties,
      presentation_id: presentationIdProperty,
      entry_point: { kind: "enum", values: productAnalyticsPaywallEntryPoints },
      outcome: { kind: "enum", values: ["free", "premium", "styles", "dismissed"] },
      offer_type: { kind: "enum", values: ["free_trial", "standard"], optional: true },
    },
    validateEvent: (_, { outcome, kind, offer_type, period }) => {
      if (outcome === "premium") return kind === undefined || kind === "subscription";
      if (period !== undefined) return false;
      if (outcome === "styles") return kind === "one_time" && offer_type !== "free_trial";
      return kind === undefined;
    },
  },
  // Checkout launch was requested after client prerequisites, before the provider launch result.
  // This does not establish that a sheet became visible or that a purchase succeeded.
  // `offer_type` describes a known trial or standard offer; released clients may omit it.
  purchase_started: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      offer_type: { kind: "enum", values: ["free_trial", "standard"], optional: true },
      ...purchaseContextProperties,
    },
    validateEvent: isValidPurchaseOffer,
  },
  // Google Play accepted launchBillingFlow. Visibility of the provider UI is unknown.
  checkout_launched: {
    serverOnly: false,
    requiresScreen: false,
    validateEvent: (_, __, platform) => platform === "android",
    properties: {
      ...paymentPathProperties,
      kind: { kind: "enum", values: productAnalyticsPurchaseKinds },
    },
  },
  // What the store or checkout reported back to the client. `completed` is the client's view only;
  // `trial_started` and `purchase_completed` above remain the truth about a sale.
  purchase_finished: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      outcome: { kind: "enum", values: ["completed", "cancelled", "failed", "pending"] },
      ...purchaseContextProperties,
      // Sent only with `failed`: `<source>:<code>`, the provider's own code verbatim after the prefix.
      // `storekit` a StoreKit error, `play` a Play Billing response code constant name, `stripe` a
      // Stripe error code, `app` our own client or API error code, `nserror` an unrecognized Apple
      // error as `<domain>.<code>`. Grouping and normalization happen in queries, never in clients.
      error_code: { kind: "string", pattern: productAnalyticsPurchaseErrorCodePattern, optional: true },
    },
    validateEvent: isValidPurchaseOffer,
  },
  // A store restore finishing, which only the iOS and Android apps offer.
  purchase_restore_finished: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      outcome: { kind: "enum", values: ["restored", "nothing_to_restore", "failed"] },
    },
  },
  // The person was sent to the provider's own subscription management.
  subscription_management_opened: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      destination: { kind: "enum", values: ["stripe_portal", "app_store", "google_play"] },
    },
  },
  ai_message_sent: {
    serverOnly: true,
    requiresScreen: false,
    properties: {},
  },
  // The failure half of `ai_message_sent`, so a failed turn is countable against the turns that
  // were sent. Server-derived like its counterpart and for a stronger reason: a client cannot tell
  // a provider failure from its own dropped connection, and the run is finalized in the worker,
  // where no client is watching at all. Nothing of the prompt or the response is reported.
  //
  // One row per run the worker stores as `failed`, and nothing else. A run that ends `interrupted`
  // or `cancelled` reports nothing here by design: a stop the person asked for, a run past its
  // deadline, and a run whose worker disappeared and is repaired later by the stale recovery in
  // chat/runs/finalization.ts all reach a different terminal path. So this counts one terminal
  // status, not every turn a person saw fail, and reads as a floor under the chat failure rate
  // rather than the rate itself.
  //
  // `reason` repeats the category the worker already classifies the failure under in
  // chat/runtime/providerErrors.ts, which is also the category its lifecycle log carries, so a row
  // here and the log of the same run name the failure the same way. Every value is a distinction
  // the backend can already make; none is defined here for a report to group by.
  ai_run_failed: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      reason: {
        kind: "enum",
        values: [
          "provider_abort",
          "provider_auth",
          "provider_rate_limited",
          "provider_unavailable",
          "provider_error",
          "runtime_error",
        ],
      },
    },
  },
  // One chat send the monthly AI allowance refused (apps/backend/src/aiUsage/cap.ts). It is recorded
  // where the refusal is raised rather than by the client that shows it, so every client reports it,
  // released ones included. Only a chat send on the platform key is ever refused, so no other surface
  // and no own-key send reports this.
  //
  // `limit` is the monthly message allowance that refused the send; the used count is not reported,
  // because at refusal it is at or above `limit` by definition.
  ai_limit_reached: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      tier: { kind: "enum", values: productAnalyticsEntitlementTiers },
      account_kind: { kind: "enum", values: productAnalyticsAccountKinds },
      limit: { kind: "nonNegativeInteger" },
    },
  },
  // Voice input, which `permission_prompt_answered` could not stand in for: a granted microphone
  // permission says nothing about whether dictation is then used, and a dictation that fails after
  // the grant is invisible in that event entirely. Neither entry carries anything about the
  // recording — no transcript, no length, no duration, no confidence — because a transcript is
  // content a person spoke and this table is append-only.
  //
  // `dictation_started` is the attempt that reached the microphone. A producer emits it where
  // recording actually begins and never where the control was pressed, so a refused permission is a
  // failure below rather than a start with no end. It requires a surface because a person has to be
  // on the screen they are speaking into, so that surface is always known here, and voice usage is
  // only comparable between the places dictation is offered from if every producer names one.
  dictation_started: {
    serverOnly: false,
    requiresScreen: true,
    properties: {},
  },
  // Why one attempt ended without a transcript. Each value names a terminal branch a client really
  // reaches: `permission_denied` is the OS refusing the microphone or having already refused it,
  // `no_speech` a recording that contained nothing, `cancelled` the person stopping the attempt or
  // leaving the surface it was running on, `offline` and `timeout` the transport, and
  // `server_error` the remaining bucket — the same reading it carries on `sync_failed` and
  // `review_answer_failed`, so a recorder that refused to start is in it alongside a backend that
  // failed.
  //
  // It requires no surface, unlike the start above, and the producers fill it differently on
  // purpose. iOS and Android assert `ai`, the only surface those clients dictate from. Web takes
  // the surface the person is on, because its composer can be open over another route, so a
  // failure there can be filed against a route while its own start named `ai`.
  //
  // An unpaired `dictation_started` is not a measure of anything, on any client. There is no success
  // counterpart in this event set — a transcript reaching the draft reports nothing — so a start with
  // no `dictation_failed` after it is normally a dictation that worked. Deliberate abandonment is
  // not in the unpaired set either: it is the `cancelled` reason above, reported here rather than
  // left as a start with nothing after it.
  //
  // What web actually loses is narrower than both. An attempt already transcribing when the app's
  // IndexedDB recovery fires reports nothing at all: the in-flight call returns through the recovery
  // branch, and the unmount that the recovery causes only marks that attempt rather than reporting
  // it (apps/web/src/chat/composer/dictation/useChatDictationCapture.ts). A recording that has not
  // been stopped yet is still paired `cancelled` by the same unmount, and a session whose recovery
  // already failed cannot start a dictation at all. Nothing in the event set marks the attempts that
  // are lost, so their starts are indistinguishable from successful ones, and an unpaired-start
  // count bounds neither abandonment nor loss.
  dictation_failed: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      reason: {
        kind: "enum",
        values: ["permission_denied", "offline", "timeout", "server_error", "cancelled", "no_speech"],
      },
    },
  },
  // Bounded by the clients at one event per distinct key per failure episode, not one per failed
  // attempt: sync retries on a timer, so a per-attempt event would measure poll cadence rather than
  // failure incidence, and this table is append-only. Each client's gate holds its own key, and the
  // ceiling is one row per distinct value of that key and nothing else. A column a row carries is
  // not necessarily part of what bounded it: a client may stamp an ambient field such as `screen`
  // onto every event it sends while its gate keys on the reason alone, and that column then records
  // the episode's first failure of that reason rather than a dimension the count splits on. So rows
  // whose `screen` varies within one episode are not evidence that the screen is in the key, and the
  // exact key for any one client can be read only from that client's gate.
  //
  // Two limits follow, and both bite hardest on the failures worth finding. The episode gate is held
  // in memory for the lifetime of the client process and is never persisted, so it never bounds a
  // device: a device that never recovers emits again after every cold launch or page load instead of
  // once in total, and the row count moves with how often the app is opened as much as with how many
  // installs are stuck. Nor does it always bound a whole run — where sync is scoped per workspace
  // and per signed-in account, the episode is scoped the same way — so one run that fails on two
  // workspaces, or that switches account in place, reports each of them separately.
  //
  // And the analytics transport shares the host and the credential with sync itself, so a condition
  // that stops sync is also a condition that can keep its own report on the device. That is a
  // property of the shared transport rather than of any one reason, `offline`, `unauthorized` and
  // `server_error` being only its clearest cases. Those events arrive late, once the client
  // recovers, or not at all, which makes silence after a failure partly a delivery artifact rather
  // than evidence that sync recovered.
  sync_failed: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      reason: {
        kind: "enum",
        values: ["offline", "timeout", "conflict", "unauthorized", "server_error", "storage_full"],
      },
    },
  },
  // The marketing site facts. `package_version_id` is sent only on a `catalog_package` page.
  // `page_path` names which page of a kind was viewed, where `page_kind` names only the kind. It is
  // optional because the site bundles already released send no path at all, and a page whose
  // locale-stripped route does not fit the pattern reports none rather than a truncated one.
  // Reporting none means leaving the key out: an explicit `null` or `""` is a value the property
  // does not allow, and that refuses the whole event rather than just the path.
  //
  // `referrer_host` and the five `utm_*` properties say where the visit came from, which `source`
  // only classifies into buckets: the bucket cannot tell one search engine or one campaign from
  // another. All six are optional in the same sense `page_path` is - a direct visit has no referrer
  // and an uncampaigned link has no `utm_*`. A referrer host that does not fit its shape is left out
  // rather than truncated; a `utm_*` value is free text, normalized and cut by the producer as stated
  // beside `productAnalyticsSiteCampaignTextPattern`. They sit on the page view alone because that is
  // where a visit begins, rather than being repeated onto every row the visit goes on to produce.
  //
  // `time_zone`, `automation` and `screen_width_bucket` are browser signals that help tell a reader
  // from a scraper: the browser's IANA zone from `Intl.DateTimeFormat().resolvedOptions()`,
  // `webdriver` when `navigator.webdriver === true`, and `window.screen.width` in CSS px bucketed as
  // xs <480, sm 480-767, md 768-1023, lg 1024-1439, xl 1440-1919, xxl >=1920. They are optional
  // because the site bundles already released send none of them, and the zone stays here rather than
  // in the row's `timezone` column, which the collector leaves NULL.
  //
  // The raw values in `productAnalyticsBrowserRawSignalProperties` help the same way and are
  // optional for the same reason: the unmasked WebGL renderer (`UNMASKED_RENDERER_WEBGL` from
  // `WEBGL_debug_renderer_info`), `navigator.hardwareConcurrency`, `navigator.languages`,
  // `window.innerWidth`/`innerHeight`/`outerWidth`/`outerHeight` rounded to integers, and
  // `navigator.plugins.length`. A browser leaves out any value it cannot read or that does not fit.
  // Headless signs such as a software renderer, no plugins, or a zero or equal inner and outer window
  // are read from these values at query time and are not stored apart from them.
  site_page_viewed: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      page_kind: { kind: "enum", values: productAnalyticsSitePageKinds },
      page_path: { kind: "string", pattern: productAnalyticsSitePagePathPattern, optional: true },
      package_version_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
      source: { kind: "enum", values: productAnalyticsSiteSources },
      device_category: { kind: "enum", values: productAnalyticsSiteDeviceCategories },
      referrer_host: { kind: "string", pattern: productAnalyticsSiteReferrerHostPattern, optional: true },
      utm_source: { kind: "campaignText", optional: true },
      utm_medium: { kind: "campaignText", optional: true },
      utm_campaign: { kind: "campaignText", optional: true },
      utm_content: { kind: "campaignText", optional: true },
      utm_term: { kind: "campaignText", optional: true },
      time_zone: { kind: "timeZone", optional: true },
      ...productAnalyticsBrowserSignalProperties,
    },
  },
  // A marketing site page was read rather than only loaded: it was visible for at least 10 seconds in
  // total and the visitor scrolled, moved or pressed a pointer, touched, or pressed a key on it. The
  // marketing site is its only producer and reports it at most once per page view, so engaged views
  // over `site_page_viewed` is a rate. `page_kind` and `device_category` match the page view value
  // for value; the visit's acquisition stays on the page view.
  site_page_engaged: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      page_kind: { kind: "enum", values: productAnalyticsSitePageKinds },
      device_category: { kind: "enum", values: productAnalyticsSiteDeviceCategories },
    },
  },
  // `action` is what the web app CTA offers - sign in, sign up, or open the app someone is already
  // signed into - and it is the click's alone: spreading the shared map rather than extending it
  // leaves `site_app_entry_shown` on exactly the properties it had, so the click still joins its
  // impression by equality on them. Optional because an app store click has no such choice to carry.
  site_app_entry_clicked: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      ...productAnalyticsSiteAppEntryProperties,
      action: { kind: "enum", values: ["login", "signup", "open_app"], optional: true },
    },
  },
  // The impression half of `site_app_entry_clicked`, carrying the shared app-entry map that the
  // click spreads and adds `action` on top of, so a click and the view it came from join by
  // equality on that shared map and the click rate is a rate rather than a bare count. The producer
  // reports it at most once per target, placement, page kind and url per document load, after about a
  // second of visibility, the way `store_qr_shown` below is keyed on the store rather than on the
  // placement alone. Every shared property a click can vary on has to sit in that key, or the
  // clicks differing on the missing one join to nothing: a site placement is a container, and the
  // footer and the home platform grid each offer the web app, the App Store and Google Play side by
  // side, so `target` varies within one placement, while a client-side navigation inside one
  // document varies `page_kind`. `action` sits outside that shared map, and outside that key, by
  // design rather than by any limit on the producer: the site knows which entry it renders, but one
  // placement can offer two at once - a logged-out header renders a `login` and a `signup` link
  // side by side under a single `target`, `placement` and `page_kind` - and keeping `action` off
  // the shared map is what keeps this impression, the click that spreads it and
  // `site_store_qr_shown` below comparable on one key. The cost is exact - one impression is the
  // denominator for every click that differs only on `action`. The impression derives `source` and
  // `device_category` exactly as the click does, from the document's own referrer and user agent
  // rather than from the page a client-side navigation just left, which is what completes that
  // four-property key: neither can change inside one document load, so an impression and the click
  // it precedes always agree on them. A document that navigates between two pages of the same kind
  // therefore reports one impression and can produce a click on each page, so the ratio is per
  // document load and can exceed one in a multi-page visit. A CTA that stays visible across a
  // client-side navigation has to report again under the new page kind, because the key includes it
  // and a producer keyed on the element alone will not do so. The visibility delay keeps a CTA that
  // only swept past during a fast scroll out of the denominator; a CTA scrolled back into view is
  // already covered by the per-document key. The marketing site is its only producer.
  site_app_entry_shown: {
    serverOnly: false,
    requiresScreen: false,
    properties: productAnalyticsSiteAppEntryProperties,
  },
  // The marketing site's store QR card was opened. The card stays hidden until a mouse hover or a
  // keyboard focus on a store link reveals it, so a touch-only visit never reports it, and it
  // exists because a visitor who scans the code off the screen produces no click at all. It is
  // reported as the card opens, with no visibility delay, because the reveal is already a
  // deliberate act rather than something a scroll can cause. The marketing site is its only producer
  // and it reports at most once per target, placement, page kind and url per document load, the
  // key `site_app_entry_shown` uses, so a QR show, the button impression and the click compare one to
  // one, which is why the property names are the app-entry set exactly. The map itself is not held
  // here: it is shared only by the app-entry click and its impression half, and `target` names only
  // the two stores on a QR show, because the web app CTA has no QR card of its own. The
  // `store_qr_shown` further down is the web app's own event over its own placement space, not this.
  site_store_qr_shown: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      target: { kind: "enum", values: ["app_store", "google_play"] },
      page_kind: { kind: "enum", values: productAnalyticsSitePageKinds },
      placement: { kind: "string", pattern: productAnalyticsSitePlacementPattern },
      source: { kind: "enum", values: productAnalyticsSiteSources },
      device_category: { kind: "enum", values: productAnalyticsSiteDeviceCategories },
      url: { kind: "url", hosts: productAnalyticsOwnedLinkHosts, optional: true },
    },
  },
  // A marketing site CTA that leads to another marketing page instead of into the product, which is
  // why it is a fact of its own: a funnel that counted it as an app entry would credit an entry to a
  // visit that never left the site. It shares `page_kind`, `placement`, `source` and
  // `device_category` with the app-entry click value for value, so the two clicks compare directly on
  // those, while `target` names a different destination space and the two are disjoint on it by
  // design. It does not hold the app-entry map either: that map is shared only by the app-entry
  // click and its impression half, and this event has no impression half. `target` names the
  // internal destination: the localized home page (`home`) or the MCP page (`mcp`).
  site_internal_cta_clicked: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      target: { kind: "enum", values: ["home", "mcp"] },
      page_kind: { kind: "enum", values: productAnalyticsSitePageKinds },
      placement: { kind: "string", pattern: productAnalyticsSitePlacementPattern },
      source: { kind: "enum", values: productAnalyticsSiteSources },
      device_category: { kind: "enum", values: productAnalyticsSiteDeviceCategories },
    },
  },
  // How the marketing site's public catalog was browsed. These describe the browse surface that
  // leads to a package page; the `catalog_install_*` family below is the funnel out of one. A
  // search, a filter, a sort and a page turn each carry `result_count`, which is the point of those
  // four: they are questions whose answer is how many decks came back, and an empty answer is a deck
  // we do not have.
  //
  // `query_length` is kept beside `query_text` rather than derived from it, because the text is
  // absent whenever the normalized query does not fit its shape and the length is the only thing
  // left about those searches.
  site_catalog_searched: {
    serverOnly: false,
    requiresScreen: false,
    properties: catalogSearchProperties,
  },
  // `action` is what the visitor did to the filter set, and `category` which facet it was.
  // `selected_count` is how many filters stand after the action, so a `clear` reports the set it
  // emptied as zero rather than as an absent fact, and `all` is the pseudo-facet a reset acts on
  // rather than a fourth facet.
  site_catalog_filtered: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      action: { kind: "enum", values: ["add", "clear", "remove", "select"] },
      category: { kind: "enum", values: ["all", "author", "collection", "language"] },
      result_count: { kind: "nonNegativeInteger" },
      selected_count: { kind: "nonNegativeInteger" },
    },
  },
  // `sort` mirrors `PublicCatalogSort` in the website repository (src/lib/publicCatalogBrowse.ts)
  // value for value, so a sort the site offers and this list does not is a refused event rather
  // than a silently missing series.
  site_catalog_sorted: {
    serverOnly: false,
    requiresScreen: false,
    properties: catalogSortProperties,
  },
  // `total_pages` travels with `page` because how deep someone went only means anything against how
  // deep they could have gone.
  site_catalog_paginated: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      page: { kind: "nonNegativeInteger" },
      total_pages: { kind: "nonNegativeInteger" },
      result_count: { kind: "nonNegativeInteger" },
    },
  },
  site_catalog_deck_opened: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      package_slug: { kind: "string", pattern: productAnalyticsSlugPattern },
      placement: {
        kind: "enum",
        values: ["card_cover", "card_title", "related_deck", "article_start_side", "mid_article", "article_end"],
      },
      page_path: { kind: "string", pattern: productAnalyticsSitePagePathPattern, optional: true },
    },
  },
  // The marketing site's own consent decision. They are named apart from the `consent_*` family
  // above rather than reusing it: the site and the web app ask through different banners on
  // different origins, and one shared name would fuse two surfaces into a series neither of them
  // describes. Everything else about them is the same decision, including which of them may carry
  // the visitor id: only the grant, because it is the moment an id may exist at all. The
  // server-derived daily visitor hash is refused on all three the way it is refused on the web app's
  // three, the grant included, so no consent decision on either surface is stored beside an
  // identifier of any kind - the exclusion is by name in dailyVisitorHash.ts and in the CHECK
  // constraint 0156 rewrites, because `identityFree` alone would let the grant through.
  //
  // The two answers may carry `placement`, the site's own placement space: the same cookie question
  // is asked in more than one place - a banner and a corner control, which the site names `banner`
  // and `corner_control` - and without it an answer given in one is indistinguishable from an
  // answer given in the other. It is optional the way `page_path` above is, and permanently rather
  // than only until the site starts sending it: the site bundles already released answer with no
  // placement at all, so an answer carrying none stays a whole answer rather than a gap a later
  // deploy closes, and a query that counts placements has to read it as one for good. The other
  // three below carry no placement because each has exactly one source, so the property would be a
  // constant on them and say nothing a query could not already assume.
  site_consent_prompt_shown: {
    serverOnly: false,
    requiresScreen: false,
    identityFree: true,
    properties: {},
  },
  site_consent_granted: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      placement: { kind: "string", pattern: productAnalyticsSitePlacementPattern, optional: true },
    },
  },
  site_consent_declined: {
    serverOnly: false,
    requiresScreen: false,
    identityFree: true,
    properties: {
      placement: { kind: "string", pattern: productAnalyticsSitePlacementPattern, optional: true },
    },
  },
  // The collection switch, moved after the banner was already answered, which is a different fact
  // from the answer itself: a person who turns collection off later is not one who refused. Both
  // directions are `identityFree`, the enable side included, because the row says what we may
  // collect about this visitor and an identifier stored beside that answer is the processing the
  // question is about. The CHECK constraint 0156 rewrites names both beside the consent facts, so a
  // writer that builds such a row without going through this catalog is refused the hash by the
  // database too.
  site_collection_disabled: {
    serverOnly: false,
    requiresScreen: false,
    identityFree: true,
    properties: {},
  },
  site_collection_enabled: {
    serverOnly: false,
    requiresScreen: false,
    identityFree: true,
    properties: {},
  },
  // A marketing site link that leaves the site without going into the product, which is neither an
  // app entry nor an internal CTA: it ends the visit off the marketing site, on a destination we
  // may still own. `repository` is the open-source repository, `author_website` an author's
  // personal site wherever the site links to one, with `placement` telling the catalog author page
  // (`author_page`) from every blog byline (`blog_byline`), and `activity_snapshot` the raw global
  // activity JSON that the dashboards page and the public activity section both link to. It shares
  // `page_kind`, `placement`, `source` and `device_category` with `site_internal_cta_clicked` value
  // for value, so the three click families compare directly on those and stay disjoint on `target`.
  site_outbound_clicked: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      target: { kind: "enum", values: ["repository", "author_website", "activity_snapshot"] },
      page_kind: { kind: "enum", values: productAnalyticsSitePageKinds },
      placement: { kind: "string", pattern: productAnalyticsSitePlacementPattern },
      source: { kind: "enum", values: productAnalyticsSiteSources },
      device_category: { kind: "enum", values: productAnalyticsSiteDeviceCategories },
    },
  },
  // Something was copied to the clipboard, which is how a docs page is used rather than clicked:
  // the visitor takes the value away and the next thing they do happens in a terminal we never see.
  // It carries no `source` or `device_category`: a copy is an act on the page rather than a way out
  // of it, and the visit's acquisition is already on `site_page_viewed`.
  site_copy_action: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      target: { kind: "enum", values: ["mcp_endpoint"] },
      page_kind: { kind: "enum", values: productAnalyticsSitePageKinds },
      placement: { kind: "string", pattern: productAnalyticsSitePlacementPattern },
    },
  },
  // The offer to read the current page in another language, and what was done with it. They are two
  // names for the reason the consent facts are: the offer and the answer are reported by different
  // code paths at different moments, and an offer nobody answered is the interesting half.
  // `suggested_locale` is the language offered and never the one the page is already in, so a
  // suggestion rate per language is a rate rather than a page count.
  site_locale_suggestion_shown: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      suggested_locale: { kind: "string", pattern: productAnalyticsSiteLanguageTagPattern },
      page_kind: { kind: "enum", values: productAnalyticsSitePageKinds },
    },
  },
  site_locale_suggestion_answered: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      suggested_locale: { kind: "string", pattern: productAnalyticsSiteLanguageTagPattern },
      outcome: { kind: "enum", values: ["opened", "dismissed"] },
      page_kind: { kind: "enum", values: productAnalyticsSitePageKinds },
    },
  },
  catalog_ai_deck_clicked: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      result_count: { kind: "nonNegativeInteger" },
    },
  },
  // The catalog install facts. `install_journey_id` is optional everywhere it appears: no producer
  // mints one any more, and released clients that still send it stay valid.
  catalog_install_clicked: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      install_journey_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
      package_version_id: { kind: "string", pattern: productAnalyticsUuidPattern },
      placement: { kind: "enum", values: ["top", "middle", "bottom"] },
      source: { kind: "enum", values: productAnalyticsSiteSources },
      device_category: { kind: "enum", values: productAnalyticsSiteDeviceCategories },
    },
  },
  // The four names below have no producer left: `catalog_install_landed` duplicated `screen_viewed`
  // and the three sign-in steps duplicated the generic `signin_*` facts above. They stay in the
  // catalog so released clients that still report them are stored rather than rejected.
  catalog_install_landed: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      install_journey_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
      package_version_id: { kind: "string", pattern: productAnalyticsUuidPattern },
      auth_state: { kind: "enum", values: ["signed_in", "signed_out"] },
    },
  },
  catalog_install_signin_started: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      install_journey_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
      package_version_id: { kind: "string", pattern: productAnalyticsUuidPattern },
    },
  },
  catalog_install_signin_code_requested: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      install_journey_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
      package_version_id: { kind: "string", pattern: productAnalyticsUuidPattern },
    },
  },
  catalog_install_signin_succeeded: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      install_journey_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
      package_version_id: { kind: "string", pattern: productAnalyticsUuidPattern },
    },
  },
  catalog_install_preview_ready: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      install_journey_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
      package_version_id: { kind: "string", pattern: productAnalyticsUuidPattern },
    },
  },
  catalog_install_failed: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      install_journey_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
      package_version_id: { kind: "string", pattern: productAnalyticsUuidPattern },
      stage: {
        kind: "enum",
        values: ["landing", "signin", "preview", "preinstall_sync", "install", "postinstall_sync"],
      },
      reason: {
        kind: "enum",
        values: [
          "invalid_link",
          "package_unavailable",
          "workspace_unavailable",
          "invalid_code",
          "expired_code",
          "code_already_used",
          "rate_limited",
          "offline",
          "timeout",
          "network_error",
          "unauthorized",
          "conflict",
          "storage_error",
          "contract_error",
          "server_error",
          "cancelled",
        ],
      },
    },
  },
  catalog_deck_install_started: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      package_slug: { kind: "string", pattern: productAnalyticsSlugPattern },
      install_journey_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
      package_version_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
    },
  },
  catalog_deck_installed: {
    serverOnly: true,
    requiresScreen: false,
    properties: {
      package_slug: { kind: "string", pattern: productAnalyticsSlugPattern },
      card_count: { kind: "nonNegativeInteger" },
      install_journey_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
      package_version_id: { kind: "string", pattern: productAnalyticsUuidPattern, optional: true },
    },
  },
  // A click on a link that opens an app store. `placement` is spelled exactly as the store campaign
  // bucket (`ct=` / `utm_campaign=`, see docs/marketing-links.md) the link carries, so a click joins
  // to store-side campaign data by equality; the two spellings have to stay identical. `device` is
  // the device the web app header button offered: the App Store link is the same for iPhone, iPad
  // and Mac, so `store` alone cannot tell them apart.
  store_link_clicked: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      store: { kind: "enum", values: ["app_store", "google_play"] },
      placement: {
        kind: "enum",
        values: ["web_app_header", "web_review_mobile_prompt", "catalog_import", "friend_invite", "share_app"],
      },
      url: { kind: "url", hosts: productAnalyticsOwnedLinkHosts, optional: true },
      device: { kind: "enum", values: ["iphone", "ipad", "mac", "android"], optional: true },
    },
  },
  // A store QR code that stays hidden until asked for was shown long enough to be read, about one
  // second. The web app header reports it at most once per device per page load, and every other
  // placement at most once per store per page load. Always-visible QR codes, such as the
  // platform links grid, never report it. `store`, `placement`, `url` and `device` read as on
  // `store_link_clicked`.
  store_qr_shown: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      store: { kind: "enum", values: ["app_store", "google_play"] },
      placement: {
        kind: "enum",
        values: ["web_app_header", "web_review_mobile_prompt", "catalog_import", "friend_invite", "share_app"],
      },
      url: { kind: "url", hosts: productAnalyticsOwnedLinkHosts, optional: true },
      device: { kind: "enum", values: ["iphone", "ipad", "mac", "android"], optional: true },
    },
  },
  analytics_events_dropped: {
    serverOnly: false,
    requiresScreen: false,
    properties: {
      reason: { kind: "enum", values: ["queue_overflow", "ttl_expired", "rejected"] },
      count: { kind: "nonNegativeInteger" },
    },
  },
} as const satisfies Readonly<Record<string, ProductAnalyticsEventSpec>>;

// Exact compatibility tombstones for client events intentionally removed from the active catalog.
// Keeping them outside productAnalyticsEventCatalog makes them impossible to accept or store, while
// client ingest can distinguish a valid queued remnant from a genuinely unknown event name.
const retiredProductAnalyticsClientEventNames: ReadonlySet<string> = new Set([
  "onboarding_step_completed",
  "review_session_started",
  "review_session_ended",
]);

export function isRetiredProductAnalyticsClientEventName(eventName: string): boolean {
  return retiredProductAnalyticsClientEventNames.has(eventName);
}

export const productAnalyticsSurfaceSchema = z.enum(productAnalyticsSurfaces);
export const productAnalyticsNetworkStateSchema = z.enum(productAnalyticsNetworkStates);

export type ProductAnalyticsEventName = keyof typeof productAnalyticsEventCatalog;

export type ProductAnalyticsEventDefinition = Readonly<{
  eventName: ProductAnalyticsEventName;
  serverOnly: boolean;
  appOnly: boolean;
  requiresScreen: boolean;
  identityFree: boolean;
  propertyNames: ReadonlySet<string>;
  parseProperties: (
    value: unknown,
    screen: ProductAnalyticsSurface | null,
    platform: ProductAnalyticsPlatform | null,
  ) => ProductAnalyticsEventProperties | null;
}>;

// Only the canonical serialization is accepted, so one link is never stored under several
// spellings (an uppercase host, an explicit :443, surrounding spaces).
function isAllowedHttpsUrl(value: string, hosts: ReadonlyArray<string>): boolean {
  const url = URL.parse(value);
  return url !== null
    && url.href === value
    && url.protocol === "https:"
    && hosts.includes(url.hostname)
    && url.username === ""
    && url.password === ""
    && url.port === ""
    && productAnalyticsPropertyUrlPathAndQueryPattern.test(value.slice(url.origin.length));
}

function createRequiredPropertySchema(spec: ProductAnalyticsPropertySpec) {
  if (spec.kind === "enum") {
    return z.enum(spec.values);
  }

  if (spec.kind === "nonNegativeInteger") {
    return z.number().int().nonnegative();
  }

  if (spec.kind === "boolean") {
    return z.boolean();
  }

  if (spec.kind === "delaySeconds") {
    return z.int32().positive();
  }

  if (spec.kind === "sqlBatchStatementCount") {
    return z.int32().positive().max(MAX_SQL_BATCH_STATEMENT_COUNT);
  }

  if (spec.kind === "localDate") {
    return z.iso.date();
  }

  if (spec.kind === "timeZone") {
    return z.string().min(1).max(productAnalyticsPropertyStringMaxLength)
      .regex(productAnalyticsTimeZonePattern)
      .refine((value) => validateIanaTimeZone(value).ok);
  }

  if (spec.kind === "url") {
    return z.string().min(1).max(productAnalyticsPropertyUrlMaxLength)
      .refine((value) => isAllowedHttpsUrl(value, spec.hosts));
  }

  if (spec.kind === "campaignText") {
    return z.string().min(1).max(productAnalyticsPropertyCampaignTextMaxLength)
      .regex(productAnalyticsSiteCampaignTextPattern);
  }

  return z.string().min(1).max(spec.maxLength ?? productAnalyticsPropertyStringMaxLength).regex(spec.pattern);
}

function createPropertySchema(spec: ProductAnalyticsPropertySpec) {
  const schema = createRequiredPropertySchema(spec);
  return spec.optional === true ? schema.optional() : schema;
}

function createPropertiesParser(
  spec: ProductAnalyticsEventSpecProperties,
): ProductAnalyticsEventDefinition["parseProperties"] {
  const shape: Record<string, ReturnType<typeof createPropertySchema>> = {};
  for (const [propertyName, propertySpec] of Object.entries(spec.properties)) {
    shape[propertyName] = createPropertySchema(propertySpec);
  }

  const schema = z.object(shape).strict();
  return (value, screen, platform) => {
    const parsed = schema.safeParse(value);
    if (parsed.success === false) {
      return null;
    }

    const properties = parsed.data as ProductAnalyticsEventProperties;
    if (spec.validateEvent?.(screen, properties, platform) === false) {
      return null;
    }

    if (
      typeof properties.install_journey_id === "string"
      && typeof properties.package_version_id !== "string"
    ) {
      return null;
    }

    return properties;
  };
}

// Reads the optional identity rule off an entry that may not declare it, through the spec type so
// the absent case is the declared default rather than an untyped property access.
function isIdentityFreeEventSpec(spec: ProductAnalyticsEventSpec): boolean {
  return spec.identityFree === true;
}

function createEventDefinitions(): ReadonlyMap<string, ProductAnalyticsEventDefinition> {
  const definitions = new Map<string, ProductAnalyticsEventDefinition>();
  for (const [eventName, spec] of Object.entries(productAnalyticsEventCatalog)) {
    definitions.set(eventName, {
      eventName: eventName as ProductAnalyticsEventName,
      serverOnly: spec.serverOnly,
      appOnly: "appOnly" in spec && spec.appOnly,
      requiresScreen: spec.requiresScreen,
      identityFree: isIdentityFreeEventSpec(spec),
      propertyNames: new Set(Object.keys(spec.properties)),
      parseProperties: createPropertiesParser(spec),
    });
  }

  return definitions;
}

const productAnalyticsEventDefinitions = createEventDefinitions();

export function findProductAnalyticsEventDefinition(eventName: string): ProductAnalyticsEventDefinition | null {
  return productAnalyticsEventDefinitions.get(eventName) ?? null;
}

export function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Returns null when the map is not a flat object, declares more keys than the property limit, or
// carries a key or a variant outside the experiment token shape.
export function parseProductAnalyticsExperimentAssignments(
  value: unknown,
): ProductAnalyticsExperimentAssignments | null {
  if (value === undefined || value === null) {
    return {};
  }

  if (!isPlainObject(value)) {
    return null;
  }

  const entries = Object.entries(value);
  if (entries.length > productAnalyticsPropertyKeyLimit) {
    return null;
  }

  const assignments: Record<string, string> = {};
  for (const [experimentKey, variant] of entries) {
    if (productAnalyticsExperimentTokenPattern.test(experimentKey) === false) {
      return null;
    }

    if (typeof variant !== "string" || productAnalyticsExperimentTokenPattern.test(variant) === false) {
      return null;
    }

    assignments[experimentKey] = variant;
  }

  return assignments;
}
