import type { PremiumPeriod } from "../apiContracts/stripeBilling";
import type { BrowserDeviceType } from "../browserDevice";
import type { AiImportSourceId } from "../screens/settings/workspace/packages/aiImportSources";

/**
 * Hand-written mirror of the backend product analytics catalog
 * (`apps/backend/src/productAnalytics/catalog.ts`). The union is closed on `name`, so an event
 * whose name the server does not declare cannot be constructed, and `AnalyticsSurface` below
 * carries the catalog's whole surface list, so a well-typed event's `screen` is a value the server
 * accepts as well.
 *
 * Only the server can report a committed answer, including one submitted offline.
 *
 * `permission_prompt_answered` is a client event the catalog declares and this app cannot produce:
 * the web client has no notification pre-prompt, and a browser permission dialog is chrome whose
 * outcome the page never observes. That is a product difference from iOS and Android, not a gap.
 *
 * `notification_scheduled` and `notification_opened` are omitted for the same reason: the web client
 * has no reminders, `widget_opened` and `widget_placement_changed` because it has no Home Screen
 * widget, and
 * `purchase_restore_finished` because it has no store purchase to restore.
 *
 * `signin_failed` is declared but never tracked from here. The web sign-in surface is the auth
 * service's own login page on a different origin, reached by a full page navigation, so this app
 * observes neither a sign-in attempt nor its dismissal.
 */

export type AnalyticsSurface =
  | "review"
  | "catalog"
  | "catalog_deck"
  | "deck_detail"
  | "card_editor"
  | "cards"
  | "progress"
  | "settings"
  | "settings_legal"
  | "settings_later"
  | "settings_practice"
  | "settings_subscription"
  | "settings_current_workspace"
  | "settings_chat_instructions"
  | "settings_theme"
  | "settings_accent_color"
  | "settings_accent_text_color"
  | "settings_review_animations"
  | "settings_ai_chat_suggestions"
  | "settings_app_icon"
  | "settings_text_size"
  | "settings_own_openai_key"
  | "settings_leaderboard_participation"
  | "settings_analytics"
  | "settings_offline_media"
  | "settings_language"
  | "settings_feedback"
  | "settings_device"
  | "settings_access"
  | "settings_access_detail"
  | "settings_access_camera"
  | "settings_access_microphone"
  | "settings_access_photo_library"
  | "settings_access_notifications"
  | "settings_notifications"
  | "settings_scheduling"
  | "settings_account"
  | "settings_account_methods"
  | "settings_support"
  | "settings_open_source"
  | "settings_server"
  | "settings_agent_connections"
  | "settings_danger_zone"
  | "settings_reset_study_progress"
  | "settings_delete_current_workspace"
  | "settings_first_review_onboarding"
  | "settings_first_card_addition_onboarding"
  | "ai"
  | "decks"
  | "deck_editor"
  | "tags"
  | "library"
  | "library_import"
  | "library_import_source"
  | "library_import_nibomo"
  | "library_import_spreadsheet"
  | "library_export"
  | "library_export_nibomo"
  | "library_export_anki"
  | "signin"
  | "credential_recovery"
  | "oauth_consent"
  | "notifications_pre_prompt"
  | "signin_after_review_prompt"
  | "mobile_app_prompt"
  | "review_hard_reminder"
  | "catalog_import_signin"
  | "catalog_import_workspace"
  | "catalog_import_confirm"
  | "catalog_import_done"
  | "friend_invite"
  | "friend_invite_accept"
  | "share";

export type AnalyticsNetworkState = "wifi" | "cellular" | "offline" | "unknown";

export type AnalyticsNavigationDestination = "review" | "progress" | "ai" | "library" | "settings";
export type AnalyticsNavigationEntryPoint =
  | "top_bar"
  | "navigation_menu"
  | "streak_badge"
  | "leaderboard_badge"
  | "review_menu";

/**
 * Deliberately narrower than the catalog's `launch_type`, which also accepts `unknown`. That third
 * value exists for a day reconstructed from stored activity long after the fact, which is written by
 * the server and cannot know how the app started; a live client always does, so it must never send
 * it. Ingest would accept it, so leaving it out of this union is the only thing that stops one being
 * constructed. Do not widen it to match the catalog.
 */
export type AnalyticsLaunchType = "cold" | "warm";

export type AnalyticsScreenWidthBucket = "xs" | "sm" | "md" | "lg" | "xl" | "xxl";

/** Browser signals on web `app_opened`; a null value is left off the wire rather than sent. */
export type AnalyticsBrowserSignals = Readonly<{
  automation: "webdriver" | "none";
  screenWidthBucket: AnalyticsScreenWidthBucket;
  webglRenderer: string | null;
  hardwareConcurrency: number | null;
  browserLanguages: string | null;
  windowInnerWidth: number | null;
  windowInnerHeight: number | null;
  windowOuterWidth: number | null;
  windowOuterHeight: number | null;
  pluginCount: number | null;
}>;

export type AnalyticsAuthMethod = "email" | "apple" | "google";
export type AnalyticsAuthProvider = "apple" | "google";
export type AnalyticsAuthCodeRequestAction = "initial" | "resend";
export type AnalyticsAuthCodeRequestOutcome =
  | "accepted"
  | "rate_limited"
  | "offline"
  | "timeout"
  | "server_error";
export type AnalyticsAuthCodeVerificationOutcome =
  | "verified"
  | "invalid_code"
  | "expired_code"
  | "code_already_used"
  | "rate_limited"
  | "offline"
  | "timeout"
  | "server_error";
export type AnalyticsAuthProviderOutcome =
  | "credential_received"
  | "cancelled"
  | "denied"
  | "unavailable"
  | "invalid_response"
  | "offline"
  | "timeout"
  | "provider_error"
  | "server_error";
export type AnalyticsAuthAccountLinkOutcome =
  | "linked"
  | "already_linked"
  | "conflict"
  | "verification_required"
  | "cancelled"
  | "offline"
  | "timeout"
  | "server_error";
export type AnalyticsAuthGuestUpgradeOutcome =
  | "completed"
  | "conflict"
  | "offline"
  | "timeout"
  | "storage_error"
  | "server_error";

export type AnalyticsSignInFailureReason =
  | "invalid_code"
  | "expired_code"
  | "rate_limited"
  | "offline"
  | "server_error"
  | "cancelled";

/**
 * Why this browser's account relationship ended. `user_initiated` is the sign-out control,
 * `credential_expired` a session this tab held that can no longer be used, and `account_deleted`
 * the deletion this browser confirmed.
 */
export type AnalyticsSignedOutReason =
  | "user_initiated"
  | "credential_expired"
  | "account_deleted";

export type AnalyticsReviewAnswerFailureReason =
  | "offline"
  | "timeout"
  | "sync_conflict"
  | "server_error";

export type AnalyticsReviewMode = "review" | "practice";
export type AnalyticsReviewMenuAction = "queue" | "settings_later" | "settings_practice" | "filter" | "leaderboard";
export type AnalyticsReviewTimingControl =
  | Readonly<{ screen: "settings_later"; field: "review_later" | "practice_later" }>
  | Readonly<{
    screen: "settings_practice";
    field: "practice_again" | "practice_hard" | "practice_good" | "practice_easy" | "practice_later";
  }>;
export type AnalyticsReviewActionFailureReason =
  | "storage_full"
  | "storage_error"
  | "unavailable"
  | "conflict"
  | "server_error";
export type AnalyticsPracticeEndReason = "mode_changed" | "scope_changed" | "no_active_cards" | "review_exited";

type AnalyticsReviewActionFailure =
  | Readonly<{
    screen: "review";
    mode: AnalyticsReviewMode;
    action: "defer" | "change_mode" | "open_queue";
    reason: AnalyticsReviewActionFailureReason;
  }>
  | Readonly<{
    screen: "review";
    mode: "practice";
    action: "practice_answer";
    reason: AnalyticsReviewActionFailureReason;
  }>
  | Readonly<{ screen: "settings_later"; action: "toggle_later"; reason: AnalyticsReviewActionFailureReason }>
  | (AnalyticsReviewTimingControl & Readonly<{
    action: "save_timing";
    reason: AnalyticsReviewActionFailureReason | "invalid_duration";
  }>);

export type AnalyticsCardCreateEntryPoint =
  | "cards"
  | "deck_detail"
  | "review"
  | "ai"
  | "quick_action";

/**
 * Where an attached asset came from, spelled exactly as the catalog's matching `permission` values.
 *
 * `camera` is unreachable from this client, which has no capture surface, and is mirrored because
 * the vocabulary is the shared contract rather than an inventory of what this app can do. The value
 * this app does send stands for the browser's own file chooser over the person's stored files, which
 * is the closest thing it has to a photo library; a drag or a clipboard paste is neither of these
 * two and so reports nothing at all rather than the nearer of two wrong origins.
 */
export type AnalyticsMediaSource = "photo_library" | "camera";

/**
 * Why an attachment did not happen. Deliberately narrower than the catalog, which also declares
 * `offline`, `timeout` and `cancelled` for the upload path that will produce them: attaching is
 * local on both paths here — the composer holds the asset until the message is sent, and the card
 * editor writes it locally for the media upload transfers to send later — so no code path on this
 * side can observe any of the three, and leaving them out is what stops one being constructed. The
 * iOS and Android mirrors are narrowed to the same three.
 */
export type AnalyticsMediaUploadFailureReason =
  | "too_large"
  | "unsupported_type"
  | "server_error";

/**
 * Why one dictation attempt ended without a transcript.
 *
 * `permission_denied` is the browser refusing the microphone, `no_speech` a recording that came back
 * empty, `cancelled` an attempt aborted from this app — the composer discarding it or the panel
 * unmounting — and `server_error` the remaining bucket, with the reading it already has on
 * `AnalyticsSyncFailureReason`: the attempt could not complete for a reason the person cannot act
 * on, a `MediaRecorder` that failed mid-recording included.
 */
export type AnalyticsDictationFailureReason =
  | "permission_denied"
  | "offline"
  | "timeout"
  | "server_error"
  | "cancelled"
  | "no_speech";

export type AnalyticsSyncFailureReason =
  | "offline"
  | "timeout"
  | "conflict"
  | "unauthorized"
  | "server_error"
  | "storage_full";

export type AnalyticsDropReason = "queue_overflow" | "ttl_expired" | "rejected";

export type AnalyticsStore = "app_store" | "google_play";

/** The device a web app header store link names; one App Store link serves all three Apple devices. */
export type AnalyticsStoreDevice = "iphone" | "ipad" | "mac" | "android";

const analyticsStyleEntryPoints = [
  "accent_color", "accent_text_color", "theme", "review_animations", "ai_chat_suggestions", "app_icon",
] as const;
export type AnalyticsStyleEntryPoint = (typeof analyticsStyleEntryPoints)[number];

export const analyticsPaywallEntryPoints = [
  "subscription_settings", "ai_limit", "app_open", "chat_result",
  ...analyticsStyleEntryPoints, "guest_return", "review", "ai_low_balance",
] as const;
export type AnalyticsPaywallEntryPoint = (typeof analyticsPaywallEntryPoints)[number];

export type AppOpenSkipReason = "navigation" | "interaction" | "review_active" | "other_prompt" | "offline"
  | "access" | "cooldown" | "server_declined" | "not_ready" | "expired" | "interrupted";
export type AppOpenFailureReason = "state" | "claim" | "price" | "presentation";

type AnalyticsPurchaseContext = Readonly<{
  period?: PremiumPeriod;
  presentationId?: string;
  entryPoint?: AnalyticsPaywallEntryPoint;
  contentVersion?: string;
  kind?: "subscription" | "one_time";
}>;

export type AnalyticsPurchaseOfferType = "free_trial" | "standard";

export type AnalyticsPurchaseOutcome = "completed" | "cancelled" | "failed" | "pending";

// The backend catalog's `purchase_finished.error_code`. Web never loads Stripe.js, so every failure
// is our own client or API error under `app:`.
export type AnalyticsPurchaseErrorCode = `app:${string}`;

export type AnalyticsSubscriptionManagementDestination =
  | "stripe_portal"
  | "app_store"
  | "google_play";

/** Equals the campaign bucket the store link carries (docs/marketing-links.md). */
export type AnalyticsStorePlacement =
  | "web_app_header"
  | "web_review_mobile_prompt"
  | "catalog_import"
  | "friend_invite"
  | "share_app";

export type AnalyticsImportSource = AiImportSourceId | "nibomo" | "spreadsheet";
export type AnalyticsExportFormat = "nibomo" | "anki";

const attachmentFormats = [
  "apkg", "colpkg", "csv", "ofc", "pdf", "md", "txt", "mochi", "xml", "zip", "xlsx", "xls",
  "json", "docx", "html", "py", "js", "ts", "yaml", "image", "nibomo", "other",
] as const;
export type AnalyticsAttachmentFormat = (typeof attachmentFormats)[number];

export function toAnalyticsAttachmentFormat(fileName: string): AnalyticsAttachmentFormat {
  const extension = /\.([^.\/\\]+)$/u.exec(fileName.trim())?.[1].toLowerCase();
  switch (extension) {
    case "htm": return "html";
    case "markdown": return "md";
    case "text": return "txt";
    case "yml": return "yaml";
    case "png": case "jpeg": case "jpg": case "gif": case "webp": case "heic": case "heif": return "image";
    default: return attachmentFormats.find((format) => format === extension) ?? "other";
  }
}

type AnalyticsFileOrigin =
  | Readonly<{ origin: "import"; source?: AnalyticsImportSource }>
  | Readonly<{ origin: "chat"; source?: never }>;

type AnalyticsInteractionEvent = Readonly<{ screen?: AnalyticsSurface }> & (
  | Readonly<{ name: "import_opened" }>
  | Readonly<{ name: "import_source_selected"; source: AnalyticsImportSource }>
  | Readonly<{ name: "import_started"; source: AnalyticsImportSource; fileCount: number }>
  | Readonly<{ name: "export_opened" }>
  | Readonly<{ name: "export_format_selected" | "export_started"; format: AnalyticsExportFormat }>
  | (AnalyticsFileOrigin & Readonly<{ name: "file_picker_opened"; kind: "document" | AnalyticsMediaSource }>)
  | (AnalyticsFileOrigin & Readonly<{ name: "file_attached"; format: AnalyticsAttachmentFormat; sizeBytes?: number }>)
  | Readonly<{ name: "catalog_opened"; entryPoint: "review" | "library" }>
  | Readonly<{ name: "catalog_searched"; queryLength: number; resultCount: number; queryText?: string }>
  | Readonly<{ name: "catalog_filtered"; resultCount: number }>
  | Readonly<{ name: "catalog_sorted"; sort: "relevance" | "title" | "newest"; resultCount: number }>
  | Readonly<{ name: "catalog_deck_opened"; packageSlug: string }>
  | Readonly<{ name: "library_searched"; queryLength: number; resultCount: number }>
  | Readonly<{ name: "library_filtered" }>
  | Readonly<{ name: "library_sorted" }>
  | Readonly<{ name: "review_filter_selected"; kind: "all_cards" | "deck" | "tags" }>
  | Readonly<{ name: "review_undo_requested" }>
  | Readonly<{ name: "review_speech_requested"; side: "front" | "back" }>
  | Readonly<{ name: "deck_review_requested" }>
  | Readonly<{ name: "review_card_ai_requested" }>
  | Readonly<{ name: "chat_review_requested" }>
  | Readonly<{ name: "chat_suggestions_shown"; count: number }>
  | Readonly<{ name: "chat_suggestion_selected"; index: number }>
  | Readonly<{ name: "ai_consent_shown" }>
  | Readonly<{ name: "chat_new_requested" }>
  | Readonly<{ name: "chat_history_opened" }>
  | Readonly<{ name: "chat_switched" }>
  | Readonly<{ name: "chat_stop_requested" }>
);

export type AnalyticsEvent =
  | AnalyticsInteractionEvent
  | Readonly<{ name: "first_review_onboarding_completed"; source: "review" | "settings" }>
  | Readonly<{ name: "first_review_onboarding_reset" }>
  | Readonly<{
    name: "app_opened";
    launchType: AnalyticsLaunchType;
    browserSignals: AnalyticsBrowserSignals;
  }>
  /**
   * One entry into a screen, and the same fact on every client.
   *
   * `screen_viewed` records a *change* of screen: an immediate repeat of the surface already being
   * viewed reports nothing. iOS collapses it in `Analytics.trackScreenViewed`
   * (`apps/ios/Flashcards/Flashcards/Analytics/AnalyticsSurfaceTracking.swift`) and Android in the
   * route effect in `FlashcardsApp.kt`, so any per-surface count is only comparable across clients
   * while web does too — and web has the most routes that collapse into one surface.
   * `trackScreenViewed` in `client.ts` is the one place web enforces
   * it. Leaving for a destination with no value in the enum ends the visit, so coming back is a
   * second view rather than a swallowed repeat.
   *
   * A presented screen — a dialog, a sheet, a gate over the app root — is an entry of its own when
   * the enum names it *and* it replaces the screen underneath; then leaving it is an entry back into
   * what it covered. Every presented screen in this app, decided by that one rule:
   * - `friend_invite` is named and takes over, so `FriendInviteCreateDialog` reports both edges.
   * - `card_editor` is named, and the review screen's `ReviewEditorModal` takes over the viewport
   *   with an opaque blurred `position: fixed; inset: 0` backdrop and hosts the same `CardFormFields`
   *   as `/library/cards/:cardId`, the route that maps to the same surface. So it reports both edges too,
   *   from `handleOpenEditor` and `handleCloseEditor` in `useReviewCardEditor.ts`, which is what iOS
   *   reports from the equivalent sheet in `CardsScreen.swift`.
   * - the review screen's post-review prompts — the guest sign-in prompt, the mobile-app promotion
   *   and the Hard reminder — are named and take over, so each reports both edges.
   * - the review screen's feedback dialog has no value here, so under the catalog's rule that a
   *   client whose screen has no value sends no `screen` at all it reports nothing and everything
   *   under it stays filed against `review`.
   * - the AI sidebar is named but does not take over: it is a split pane that leaves the route's
   *   screen mounted and usable beside it, and it becomes a full-width overlay only under a CSS
   *   breakpoint, so a report from it would mean two different things at two window widths. It
   *   reports nothing, and `/chat` stays the entry into `ai` on web.
   */
  | Readonly<{
    name: "screen_viewed";
    screen: AnalyticsSurface;
    // The `version` of the review prompt config that chose an after-review prompt surface.
    reviewPromptConfigVersion?: string;
  }>
  | Readonly<{
    name: "navigation_selected";
    screen: AnalyticsSurface;
    destination: AnalyticsNavigationDestination;
    entryPoint: AnalyticsNavigationEntryPoint;
  }>
  | Readonly<{
    name: "auth_method_selected";
    screen: AnalyticsSurface;
    method: AnalyticsAuthMethod;
  }>
  | Readonly<{
    name: "auth_code_form_shown";
    screen: AnalyticsSurface;
    method: AnalyticsAuthMethod;
  }>
  | Readonly<{
    name: "auth_code_submitted";
    screen: AnalyticsSurface;
    method: AnalyticsAuthMethod;
  }>
  | Readonly<{
    name: "auth_code_resend_requested";
    screen: AnalyticsSurface;
    method: AnalyticsAuthMethod;
  }>
  | Readonly<{
    name: "auth_code_request_finished";
    screen: AnalyticsSurface;
    method: AnalyticsAuthMethod;
    action: AnalyticsAuthCodeRequestAction;
    outcome: AnalyticsAuthCodeRequestOutcome;
  }>
  | Readonly<{
    name: "auth_code_verification_finished";
    screen: AnalyticsSurface;
    method: AnalyticsAuthMethod;
    outcome: AnalyticsAuthCodeVerificationOutcome;
  }>
  | Readonly<{
    name: "auth_provider_requested";
    screen: AnalyticsSurface;
    method: AnalyticsAuthProvider;
  }>
  | Readonly<{
    name: "auth_provider_finished";
    screen: AnalyticsSurface;
    method: AnalyticsAuthProvider;
    outcome: AnalyticsAuthProviderOutcome;
  }>
  | Readonly<{
    name: "auth_session_accepted";
    screen: AnalyticsSurface;
    method: AnalyticsAuthMethod;
  }>
  | Readonly<{
    name: "auth_account_ready";
    screen: AnalyticsSurface;
    method: AnalyticsAuthMethod;
  }>
  | Readonly<{
    name: "auth_account_link_finished";
    screen: AnalyticsSurface;
    method: AnalyticsAuthMethod;
    outcome: AnalyticsAuthAccountLinkOutcome;
  }>
  | Readonly<{
    name: "auth_guest_upgrade_finished";
    screen: AnalyticsSurface;
    method: AnalyticsAuthMethod;
    outcome: AnalyticsAuthGuestUpgradeOutcome;
  }>
  | Readonly<{
    name: "signin_code_requested";
    screen: AnalyticsSurface;
    method?: AnalyticsAuthMethod;
  }>
  | Readonly<{
    name: "signin_succeeded";
    screen: AnalyticsSurface;
    method?: AnalyticsAuthMethod;
  }>
  | Readonly<{
    name: "signin_failed";
    reason: AnalyticsSignInFailureReason;
    method?: AnalyticsAuthMethod;
  }>
  /**
   * The end of this browser's account relationship. This client reports all three reasons, and it
   * is the only one that does: see the catalog entry for why the mobile clients report only
   * `user_initiated`, and why `account_deleted` cannot be delivered anywhere.
   *
   * `user_initiated` is tracked by `SignOutLink`, which then holds its navigation for the bounded
   * drain — the load that comes back has no credential left to send anything under, and discards
   * the queue. The other two are tracked and left to an ordinary flush, because neither retires the
   * visitor identity this browser's queue is delivered under.
   */
  | Readonly<{
    name: "signed_out";
    reason: AnalyticsSignedOutReason;
  }>
  /**
   * The card flip. It never reaches the backend on its own, so only a client can report it, and it
   * is the denominator the server-derived `review_answered` is read against.
   */
  | Readonly<{
    name: "review_card_revealed";
    screen: AnalyticsSurface;
  }>
  | Readonly<{
    name: "review_answer_failed";
    reason: AnalyticsReviewAnswerFailureReason;
  }>
  | Readonly<{ name: "review_menu_opened"; screen: "review"; mode: AnalyticsReviewMode }>
  | Readonly<{
    name: "review_menu_action";
    screen: "review";
    mode: AnalyticsReviewMode;
    action: AnalyticsReviewMenuAction;
  }>
  | Readonly<{ name: "review_menu_closed"; screen: "review"; mode: AnalyticsReviewMode }>
  | Readonly<{
    name: "review_mode_selected";
    screen: "review";
    previousMode: AnalyticsReviewMode;
    mode: AnalyticsReviewMode;
  }>
  | Readonly<{ name: "review_mode_changed"; screen: "review"; previousMode: "review"; mode: "practice" }>
  | Readonly<{ name: "review_mode_changed"; screen: "review"; previousMode: "practice"; mode: "review" }>
  | Readonly<{ name: "review_queue_opened"; screen: "review"; mode: AnalyticsReviewMode }>
  | Readonly<{ name: "review_queue_closed"; screen: "review"; mode: AnalyticsReviewMode }>
  | Readonly<{ name: "review_later_toggled"; screen: "settings_later"; enabled: boolean }>
  | (Readonly<{ name: "review_timing_saved"; delaySeconds: number }> & AnalyticsReviewTimingControl)
  | Readonly<{ name: "review_deferred"; screen: "review"; mode: AnalyticsReviewMode; delaySeconds: number }>
  | (Readonly<{ name: "review_action_failed" }> & AnalyticsReviewActionFailure)
  | Readonly<{ name: "practice_started"; screen: "review" }>
  | Readonly<{ name: "practice_ended"; screen: "review"; reason: AnalyticsPracticeEndReason }>
  | Readonly<{ name: "practice_card_shown"; screen: "review"; shownEarly: boolean }>
  | Readonly<{ name: "practice_card_revealed"; screen: "review"; shownEarly: boolean }>
  | Readonly<{
    name: "card_create_started";
    entryPoint: AnalyticsCardCreateEntryPoint;
  }>
  | Readonly<{ name: "manual_card_saved"; screen: AnalyticsSurface }>
  /**
   * Tracked while the prompt is still the stamped surface, before the screen underneath is restored,
   * so the answer is filed against the prompt it answers.
   */
  | Readonly<{
    name: "prompt_answered";
    prompt: "signin_after_review_prompt" | "mobile_app_prompt";
    outcome: "accepted" | "dismissed" | "snoozed";
  }>
  /**
   * One asset reaching the chat draft or the card being edited, and the failure that stands in its
   * place.
   *
   * Emitted where the attachment is appended, never where the file chooser opens: a chooser someone
   * backs out of attached nothing. Both halves come from the same paths — the chat composer's
   * chooser and the card editor's — so the failure count is read against the attachments of those
   * same paths and not against every attach this app can do.
   *
   * `media_attached` declares its own `screen` because the catalog requires one and one of its
   * callers is not a screen: the composer is the sidebar of whatever route is open, so it passes the
   * stamp it read when the ingest started and reports nothing while there is none. The card editor
   * names `card_editor` outright, which is both what its own route resolves to and what the review
   * screen's editor modal reports when it opens.
   */
  | Readonly<{
    name: "media_attached";
    source: AnalyticsMediaSource;
    screen: AnalyticsSurface;
  }>
  | Readonly<{
    name: "media_upload_failed";
    reason: AnalyticsMediaUploadFailureReason;
  }>
  | Readonly<{
    name: "chat_attachment_send_rejected";
    reason: "too_many_attachments" | "images_too_large";
  }>
  | Readonly<{
    name: "chat_file_upload_attempted";
    outcome: "uploaded" | "selection_failed" | "upload_failed";
    sizeBytes: number;
  }>
  /**
   * Voice input reached the microphone: the `MediaRecorder` really started, not the button being
   * pressed, so a refused permission is a `dictation_failed` and never a start with no end.
   *
   * `screen` is declared rather than taken from the surface the person is on, and it is always `ai`.
   * The composer is the only place this app dictates from, and it is rendered both by `/chat` and by
   * the AI sidebar, which leaves the route's own screen stamped underneath it — on a route with no
   * value in the enum that stamp is null, and the catalog requires a surface here.
   */
  | Readonly<{
    name: "dictation_started";
    screen: AnalyticsSurface;
  }>
  /**
   * The catalog allows no surface here, so this one takes the surface the person is on like every
   * other event. On this client that is not always the `ai` its start asserts: with the sidebar
   * open over another route, the failure is filed against the route and the start against `ai`. The
   * two are joined by time and person rather than by screen.
   */
  | Readonly<{
    name: "dictation_failed";
    reason: AnalyticsDictationFailureReason;
  }>
  | Readonly<{
    name: "sync_failed";
    reason: AnalyticsSyncFailureReason;
  }>
  | Readonly<{
    name: "catalog_deck_install_started";
    packageSlug: string;
    packageVersionId: string | null;
  }>
  | Readonly<{
    name: "store_link_clicked";
    store: AnalyticsStore;
    placement: AnalyticsStorePlacement;
    /** Exactly the link the button or QR carries, campaign query included. */
    url: string;
    device?: AnalyticsStoreDevice;
  }>
  | Readonly<{
    name: "store_qr_shown";
    store: AnalyticsStore;
    placement: AnalyticsStorePlacement;
    url: string;
    device?: AnalyticsStoreDevice;
  }>
  | Readonly<{
    name: "style_settings_opened";
    screen: "settings";
    entryPoint: AnalyticsStyleEntryPoint;
  }>
  | Readonly<{
    name: "style_preview_started";
    previewId: string;
    entryPoint: AnalyticsStyleEntryPoint;
  }>
  | Readonly<{
    name: "style_preview_keep_requested";
    previewId: string;
    presentationId: string;
  }>
  | Readonly<{ name: "style_preview_expired"; previewId: string }>
  | Readonly<{
    name: "paywall_hint_shown";
    presentationId: string;
    contentVersion: string;
    createdCardCount: number;
  }>
  | Readonly<{
    name: "paywall_hint_tapped";
    screen: "ai";
    entryPoint: "chat_result";
    presentationId: string;
    contentVersion: string;
  }>
  | (Readonly<{ contentVersion: string }> & (
    | Readonly<{ name: "paywall_eligible"; presentationId: string }>
    | Readonly<{ name: "paywall_skipped"; reason: AppOpenSkipReason; presentationId?: string }>
    | Readonly<{ name: "paywall_failed"; reason: AppOpenFailureReason; presentationId?: string }>
  ))
  | Readonly<{
    name: "premium_settings_tapped" | "paywall_opened";
    screen: "settings";
    entryPoint: "subscription_settings";
    presentationId: string;
    contentVersion: string;
  }>
  | Readonly<{
    name: "paywall_opened";
    entryPoint: "ai_limit" | "app_open" | "chat_result" | AnalyticsStyleEntryPoint;
    presentationId: string;
    contentVersion: string;
  }>
  | Readonly<{
    name: "paywall_shown";
    period?: PremiumPeriod;
    monthlyPriceMicros?: number;
    annualPriceMicros?: number;
    priceCurrency?: string;
    entryPoint: AnalyticsPaywallEntryPoint;
    presentationId?: string;
    reviewTrigger?: "initial" | "day3" | "weekly";
    localDate?: string;
    timeZone?: string;
    contentVersion?: string;
    accountKind?: "guest" | "registered";
    offerType?: AnalyticsPurchaseOfferType;
    reviewPromptConfigVersion?: string;
  }>
  | Readonly<{
    name: "paywall_choice";
    period?: PremiumPeriod;
    presentationId: string;
    entryPoint: AnalyticsPaywallEntryPoint;
    contentVersion?: string;
    outcome: "free" | "premium" | "styles" | "dismissed";
    offerType?: AnalyticsPurchaseOfferType;
  }>
  | (AnalyticsPurchaseContext & Readonly<{ name: "purchase_started" }> & (
    | Readonly<{ kind?: "subscription"; offerType?: AnalyticsPurchaseOfferType }>
    | Readonly<{ kind: "one_time"; offerType?: "standard" }>
  ))
  | (AnalyticsPurchaseContext & Readonly<{
    name: "purchase_finished";
    outcome: Exclude<AnalyticsPurchaseOutcome, "failed">;
  }>)
  | (AnalyticsPurchaseContext & Readonly<{
    name: "purchase_finished";
    outcome: "failed";
    errorCode: AnalyticsPurchaseErrorCode;
  }>)
  | Readonly<{
    name: "subscription_management_opened";
    destination: AnalyticsSubscriptionManagementDestination;
  }>
  | Readonly<{
    name: "analytics_events_dropped";
    reason: AnalyticsDropReason;
    count: number;
  }>
  /**
   * The grant, and the only one of the three consent facts that may be tracked at all: it may carry
   * the id it produced, so it takes the ordinary queued path like every other event. Its two
   * siblings are `identityFree` in the catalog and every ingest refuses them beside an identity, so
   * they are not in this union — `IdentityFreeAnalyticsEventName` below is their only shape.
   */
  | Readonly<{
    name: "consent_granted";
  }>;

/**
 * The two consent facts the catalog allows no identity at all
 * (docs/anonymous-client-analytics.md). They never enter the queue: the authenticated ingest
 * refuses them outright, and the credential-free collector refuses the `anonymousId` every queued
 * event is stamped with, so the only way to report one is the direct send in `wire.ts`.
 */
export type IdentityFreeAnalyticsEventName = "consent_prompt_shown" | "consent_declined";

export type AnalyticsEventProperties = Readonly<Record<string, string | number | boolean>>;

export type AnalyticsWireEvent = Readonly<{
  eventId: string;
  eventName: AnalyticsEvent["name"];
  clientOccurredAt: string;
  /** Absent on events already queued before locale capture was available. */
  uiLocale?: string | null;
  networkState: AnalyticsNetworkState | null;
  screen: AnalyticsSurface | null;
  properties: AnalyticsEventProperties | null;
  experimentAssignments: null;
}>;

/**
 * One event on the credential-free collector (docs/anonymous-client-analytics.md). That route is
 * strict, and carries no session, platform, network state or experiment field, because none of them
 * belong to a row no credential stands behind.
 */
export type AnonymousAnalyticsWireEvent = Readonly<{
  eventId: string;
  eventName: AnalyticsEvent["name"] | IdentityFreeAnalyticsEventName;
  clientOccurredAt: string;
  clientSentAt: string;
  anonymousId: string | null;
  uiLocale: string | null;
  deviceLocale: string | null;
  screen: AnalyticsSurface | null;
  properties: AnalyticsEventProperties | null;
}>;

export type AnalyticsWireContext = Readonly<{
  osVersion: string | null;
  deviceModel: string | null;
  deviceType: BrowserDeviceType | null;
  deviceLocale: string | null;
  timezone: string | null;
}>;

export type AnalyticsWireBatch = Readonly<{
  clientSentAt: string;
  anonymousId: string | null;
  sessionId: string | null;
  context: AnalyticsWireContext;
  isAutomation: boolean;
  events: ReadonlyArray<AnalyticsWireEvent>;
}>;

export const analyticsCatalogSlugPattern = /^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$/u;
export const analyticsUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function buildAnalyticsBrowserSignalProperties(signals: AnalyticsBrowserSignals): AnalyticsEventProperties {
  return {
    automation: signals.automation,
    screen_width_bucket: signals.screenWidthBucket,
    ...(signals.webglRenderer === null ? {} : { webgl_renderer: signals.webglRenderer }),
    ...(signals.hardwareConcurrency === null ? {} : { hardware_concurrency: signals.hardwareConcurrency }),
    ...(signals.browserLanguages === null ? {} : { browser_languages: signals.browserLanguages }),
    ...(signals.windowInnerWidth === null ? {} : { window_inner_width: signals.windowInnerWidth }),
    ...(signals.windowInnerHeight === null ? {} : { window_inner_height: signals.windowInnerHeight }),
    ...(signals.windowOuterWidth === null ? {} : { window_outer_width: signals.windowOuterWidth }),
    ...(signals.windowOuterHeight === null ? {} : { window_outer_height: signals.windowOuterHeight }),
    ...(signals.pluginCount === null ? {} : { plugin_count: signals.pluginCount }),
  };
}

// Matches the website's public-catalog query contract. Never truncate a rejected query.
const publicCatalogQueryPattern =
  /^[\p{Ll}\p{Lo}\p{Lm}\p{Mn}\p{Mc}\p{Nd}](?:[\p{Ll}\p{Lo}\p{Lm}\p{Mn}\p{Mc}\p{Nd} -]{0,62}[\p{Ll}\p{Lo}\p{Lm}\p{Mn}\p{Mc}\p{Nd}])?$/u;

function requireNonNegativeInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("Analytics counts, byte sizes and indices must be nonnegative integers.");
  }
  return value;
}

function requireReviewDelaySeconds(seconds: number): number {
  if (Number.isInteger(seconds) === false || seconds < 1 || seconds > 2_147_483_647) {
    throw new RangeError("Review delay must be a whole number of seconds between 1 and 2147483647.");
  }

  return seconds;
}

function buildReviewActionFailureProperties(event: AnalyticsReviewActionFailure): AnalyticsEventProperties {
  switch (event.action) {
    case "save_timing":
      return { action: event.action, reason: event.reason, field: event.field };
    case "toggle_later":
      return { action: event.action, reason: event.reason };
    case "defer":
    case "practice_answer":
    case "change_mode":
    case "open_queue":
      return { action: event.action, reason: event.reason, mode: event.mode };
  }
}

/** Catalog property names are snake_case on the wire; the union carries them as camelCase. */
export function buildAnalyticsEventProperties(event: AnalyticsEvent): AnalyticsEventProperties | null {
  switch (event.name) {
    case "import_opened":
    case "export_opened":
    case "library_filtered":
    case "library_sorted":
    case "review_undo_requested":
    case "deck_review_requested":
    case "review_card_ai_requested":
    case "chat_review_requested":
    case "ai_consent_shown":
    case "chat_new_requested":
    case "chat_history_opened":
    case "chat_switched":
    case "chat_stop_requested":
      return null;
    case "import_source_selected":
      return { source: event.source };
    case "import_started":
      return { source: event.source, file_count: requireNonNegativeInteger(event.fileCount) };
    case "export_format_selected":
    case "export_started":
      return { format: event.format };
    case "file_picker_opened":
    case "file_attached":
      return {
        origin: event.origin,
        ...(event.origin === "import" && event.source !== undefined ? { source: event.source } : {}),
        ...(event.name === "file_picker_opened" ? { kind: event.kind } : {
          format: attachmentFormats.includes(event.format) ? event.format : "other",
          ...(event.sizeBytes === undefined ? {} : { size_bytes: requireNonNegativeInteger(event.sizeBytes) }),
        }),
      };
    case "catalog_opened":
      return { entry_point: event.entryPoint };
    case "catalog_searched":
    case "library_searched": {
      const query = event.name === "catalog_searched"
        ? event.queryText?.trim().toLowerCase().replace(/\s+/gu, " ")
        : undefined;
      return {
        query_length: requireNonNegativeInteger(event.queryLength),
        result_count: requireNonNegativeInteger(event.resultCount),
        ...(query !== undefined && publicCatalogQueryPattern.test(query) ? { query_text: query } : {}),
      };
    }
    case "catalog_filtered":
      return { result_count: requireNonNegativeInteger(event.resultCount) };
    case "catalog_sorted":
      return { sort: event.sort, result_count: requireNonNegativeInteger(event.resultCount) };
    case "catalog_deck_opened":
      if (!analyticsCatalogSlugPattern.test(event.packageSlug)) {
        throw new RangeError("Catalog analytics requires a valid public package slug.");
      }
      return { package_slug: event.packageSlug };
    case "review_filter_selected":
      return { kind: event.kind };
    case "review_speech_requested":
      return { side: event.side };
    case "chat_suggestions_shown":
      return { count: requireNonNegativeInteger(event.count) };
    case "chat_suggestion_selected":
      return { index: requireNonNegativeInteger(event.index) };
    case "first_review_onboarding_completed":
      return { source: event.source };
    case "first_review_onboarding_reset":
      return null;
    case "app_opened":
      return { launch_type: event.launchType, ...buildAnalyticsBrowserSignalProperties(event.browserSignals) };
    case "screen_viewed":
      return event.reviewPromptConfigVersion === undefined
        ? null
        : { review_prompt_config_version: event.reviewPromptConfigVersion };
    case "navigation_selected":
      return { destination: event.destination, entry_point: event.entryPoint };
    case "auth_method_selected":
      return { method: event.method };
    case "auth_code_form_shown":
      return { method: event.method };
    case "auth_code_submitted":
      return { method: event.method };
    case "auth_code_resend_requested":
      return { method: event.method };
    case "auth_code_request_finished":
      return { method: event.method, action: event.action, outcome: event.outcome };
    case "auth_code_verification_finished":
      return { method: event.method, outcome: event.outcome };
    case "auth_provider_requested":
      return { method: event.method };
    case "auth_provider_finished":
      return { method: event.method, outcome: event.outcome };
    case "auth_session_accepted":
      return { method: event.method };
    case "auth_account_ready":
      return { method: event.method };
    case "auth_account_link_finished":
      return { method: event.method, outcome: event.outcome };
    case "auth_guest_upgrade_finished":
      return { method: event.method, outcome: event.outcome };
    case "signin_code_requested":
    case "signin_succeeded":
      return event.method === undefined ? null : { method: event.method };
    case "signin_failed":
      return { reason: event.reason, ...(event.method === undefined ? {} : { method: event.method }) };
    case "signed_out":
      return { reason: event.reason };
    case "review_card_revealed":
      return null;
    case "review_answer_failed":
      return { reason: event.reason };
    case "review_menu_opened":
    case "review_menu_closed":
    case "review_queue_opened":
    case "review_queue_closed":
      return { mode: event.mode };
    case "review_menu_action":
      return { mode: event.mode, action: event.action };
    case "review_mode_selected":
    case "review_mode_changed":
      return { previous_mode: event.previousMode, mode: event.mode };
    case "review_later_toggled":
      return { enabled: event.enabled };
    case "review_timing_saved":
      return { field: event.field, delay_seconds: requireReviewDelaySeconds(event.delaySeconds) };
    case "review_deferred":
      return { mode: event.mode, delay_seconds: requireReviewDelaySeconds(event.delaySeconds) };
    case "review_action_failed":
      return buildReviewActionFailureProperties(event);
    case "practice_started":
      return null;
    case "practice_ended":
      return { reason: event.reason };
    case "practice_card_shown":
    case "practice_card_revealed":
      return { shown_early: event.shownEarly };
    case "card_create_started":
      return { entry_point: event.entryPoint };
    case "manual_card_saved":
      return null;
    case "prompt_answered":
      return { prompt: event.prompt, outcome: event.outcome };
    case "media_attached":
      return { source: event.source };
    case "media_upload_failed":
      return { reason: event.reason };
    case "chat_attachment_send_rejected":
      return { reason: event.reason };
    case "chat_file_upload_attempted":
      return { outcome: event.outcome, size_bytes: event.sizeBytes };
    case "dictation_started":
      return null;
    case "dictation_failed":
      return { reason: event.reason };
    case "sync_failed":
      return { reason: event.reason };
    case "catalog_deck_install_started":
      return {
        package_slug: event.packageSlug,
        ...(event.packageVersionId === null ? {} : { package_version_id: event.packageVersionId }),
      };
    case "store_link_clicked":
      return { store: event.store, placement: event.placement, url: event.url,
        ...(event.device === undefined ? {} : { device: event.device }) };
    case "store_qr_shown":
      return { store: event.store, placement: event.placement, url: event.url,
        ...(event.device === undefined ? {} : { device: event.device }) };
    case "style_settings_opened":
      return { entry_point: event.entryPoint };
    case "style_preview_started":
      return { preview_id: event.previewId, entry_point: event.entryPoint };
    case "style_preview_keep_requested":
      return { preview_id: event.previewId, presentation_id: event.presentationId };
    case "style_preview_expired":
      return { preview_id: event.previewId };
    case "paywall_hint_shown":
      return { entry_point: "chat_result", presentation_id: event.presentationId,
        content_version: event.contentVersion, created_card_count: event.createdCardCount };
    case "paywall_eligible":
    case "paywall_skipped":
    case "paywall_failed":
      return {
        entry_point: "app_open", content_version: event.contentVersion,
        ...(event.presentationId === undefined ? {} : { presentation_id: event.presentationId }),
        ...(event.name === "paywall_eligible" ? {} : { reason: event.reason }),
      };
    case "paywall_hint_tapped":
    case "premium_settings_tapped":
    case "paywall_opened":
      return { entry_point: event.entryPoint, presentation_id: event.presentationId, content_version: event.contentVersion };
    case "paywall_shown":
      return {
        ...(event.period === undefined ? {} : { period: event.period }),
        ...(event.monthlyPriceMicros === undefined ? {} : { monthly_price_micros: event.monthlyPriceMicros }),
        ...(event.annualPriceMicros === undefined ? {} : { annual_price_micros: event.annualPriceMicros }),
        ...(event.priceCurrency === undefined ? {} : { price_currency: event.priceCurrency }),
        entry_point: event.entryPoint,
        ...(event.presentationId === undefined ? {} : { presentation_id: event.presentationId }),
        ...(event.reviewTrigger === undefined ? {} : { review_trigger: event.reviewTrigger }),
        ...(event.localDate === undefined ? {} : { local_date: event.localDate }),
        ...(event.timeZone === undefined ? {} : { time_zone: event.timeZone }),
        ...(event.contentVersion === undefined ? {} : { content_version: event.contentVersion }),
        ...(event.accountKind === undefined ? {} : { account_kind: event.accountKind }),
        ...(event.offerType === undefined ? {} : { offer_type: event.offerType }),
        ...(event.reviewPromptConfigVersion === undefined
          ? {}
          : { review_prompt_config_version: event.reviewPromptConfigVersion }),
      };
    case "paywall_choice":
      return {
        presentation_id: event.presentationId, entry_point: event.entryPoint, outcome: event.outcome,
        ...(event.contentVersion === undefined ? {} : { content_version: event.contentVersion }),
        ...(event.outcome === "styles" ? { kind: "one_time" } : {}),
        ...(event.outcome === "premium" ? { kind: "subscription" } : {}),
        ...(event.outcome === "premium" && event.period !== undefined ? { period: event.period } : {}),
        ...(event.offerType === undefined || event.outcome === "styles" ? {} : { offer_type: event.offerType }),
      };
    case "purchase_started":
    case "purchase_finished":
      return {
        ...(event.presentationId === undefined ? {} : { presentation_id: event.presentationId }),
        ...(event.entryPoint === undefined ? {} : { entry_point: event.entryPoint }),
        ...(event.contentVersion === undefined ? {} : { content_version: event.contentVersion }),
        ...(event.kind === undefined ? {} : { kind: event.kind }),
        ...(event.kind === "one_time" || event.period === undefined ? {} : { period: event.period }),
        ...(event.name === "purchase_started" && event.offerType !== undefined ? { offer_type: event.offerType } : {}),
        ...(event.name === "purchase_finished" ? { outcome: event.outcome } : {}),
        ...(event.name === "purchase_finished" && event.outcome === "failed" ? { error_code: event.errorCode } : {}),
      };
    case "subscription_management_opened":
      return { destination: event.destination };
    case "analytics_events_dropped":
      return { reason: event.reason, count: event.count };
    case "consent_granted":
      return null;
  }
}
