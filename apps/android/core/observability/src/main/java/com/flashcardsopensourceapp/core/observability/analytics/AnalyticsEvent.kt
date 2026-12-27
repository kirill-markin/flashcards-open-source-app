package com.flashcardsopensourceapp.core.observability.analytics

/**
 * Hand-written mirror of the backend product-analytics catalog.
 *
 * Only the server can report a committed answer, including one submitted offline.
 */

/** Named because the delivery path has to recognise a batch that carries nothing else. */
internal const val analyticsEventsDroppedEventName: String = "analytics_events_dropped"

/**
 * `screen` carries two readings. On `screen_viewed` and on every other event it is where the person
 * is now. On `signin_failed` alone it is the entry point that owned the sign-in control the person
 * tapped, never `SIGNIN` itself, which is why that value arrives on the sign-in route as an origin
 * argument rather than being read off the current destination.
 */
enum class AnalyticsSurface(val wireValue: String) {
    REVIEW(wireValue = "review"),
    CATALOG(wireValue = "catalog"),
    CATALOG_DECK(wireValue = "catalog_deck"),
    DECK_DETAIL(wireValue = "deck_detail"),
    CARD_EDITOR(wireValue = "card_editor"),
    CARDS(wireValue = "cards"),
    PROGRESS(wireValue = "progress"),
    SETTINGS(wireValue = "settings"),

    SETTINGS_SUBSCRIPTION(wireValue = "settings_subscription"),
    SETTINGS_CURRENT_WORKSPACE(wireValue = "settings_current_workspace"),
    SETTINGS_CHAT_INSTRUCTIONS(wireValue = "settings_chat_instructions"),
    SETTINGS_THEME(wireValue = "settings_theme"),
    SETTINGS_ACCENT_COLOR(wireValue = "settings_accent_color"),
    SETTINGS_ACCENT_TEXT_COLOR(wireValue = "settings_accent_text_color"),
    SETTINGS_REVIEW_ANIMATIONS(wireValue = "settings_review_animations"),
    SETTINGS_AI_CHAT_SUGGESTIONS(wireValue = "settings_ai_chat_suggestions"),
    SETTINGS_APP_ICON(wireValue = "settings_app_icon"),
    SETTINGS_TEXT_SIZE(wireValue = "settings_text_size"),
    SETTINGS_OWN_OPENAI_KEY(wireValue = "settings_own_openai_key"),
    SETTINGS_LEADERBOARD_PARTICIPATION(wireValue = "settings_leaderboard_participation"),
    SETTINGS_ANALYTICS(wireValue = "settings_analytics"),
    SETTINGS_OFFLINE_MEDIA(wireValue = "settings_offline_media"),
    SETTINGS_LANGUAGE(wireValue = "settings_language"),
    SETTINGS_FEEDBACK(wireValue = "settings_feedback"),
    SETTINGS_DEVICE(wireValue = "settings_device"),
    SETTINGS_ACCESS(wireValue = "settings_access"),
    SETTINGS_ACCESS_DETAIL(wireValue = "settings_access_detail"),
    SETTINGS_NOTIFICATIONS(wireValue = "settings_notifications"),
    SETTINGS_SCHEDULING(wireValue = "settings_scheduling"),
    SETTINGS_ACCOUNT(wireValue = "settings_account"),
    SETTINGS_ACCOUNT_METHODS(wireValue = "settings_account_methods"),
    SETTINGS_SUPPORT(wireValue = "settings_support"),
    SETTINGS_OPEN_SOURCE(wireValue = "settings_open_source"),
    SETTINGS_SERVER(wireValue = "settings_server"),
    SETTINGS_AGENT_CONNECTIONS(wireValue = "settings_agent_connections"),
    SETTINGS_DANGER_ZONE(wireValue = "settings_danger_zone"),
    SETTINGS_RESET_STUDY_PROGRESS(wireValue = "settings_reset_study_progress"),
    SETTINGS_DELETE_CURRENT_WORKSPACE(wireValue = "settings_delete_current_workspace"),
    SETTINGS_FIRST_REVIEW_ONBOARDING(wireValue = "settings_first_review_onboarding"),
    SETTINGS_FIRST_CARD_ADDITION_ONBOARDING(wireValue = "settings_first_card_addition_onboarding"),
    SETTINGS_ACCESS_CAMERA(wireValue = "settings_access_camera"),
    SETTINGS_ACCESS_MICROPHONE(wireValue = "settings_access_microphone"),
    SETTINGS_ACCESS_PHOTO_LIBRARY(wireValue = "settings_access_photo_library"),
    SETTINGS_ACCESS_NOTIFICATIONS(wireValue = "settings_access_notifications"),
    SETTINGS_LEGAL(wireValue = "settings_legal"),
    SETTINGS_LATER(wireValue = "settings_later"),
    SETTINGS_PRACTICE(wireValue = "settings_practice"),
    AI(wireValue = "ai"),

    DECKS(wireValue = "decks"),
    DECK_EDITOR(wireValue = "deck_editor"),
    TAGS(wireValue = "tags"),
    LIBRARY(wireValue = "library"),
    LIBRARY_IMPORT(wireValue = "library_import"),
    LIBRARY_IMPORT_SOURCE(wireValue = "library_import_source"),
    LIBRARY_IMPORT_NIBOMO(wireValue = "library_import_nibomo"),
    LIBRARY_IMPORT_SPREADSHEET(wireValue = "library_import_spreadsheet"),
    LIBRARY_EXPORT(wireValue = "library_export"),
    LIBRARY_EXPORT_NIBOMO(wireValue = "library_export_nibomo"),
    LIBRARY_EXPORT_ANKI(wireValue = "library_export_anki"),

    // Authentication. `SIGNIN` is the sign-in screen itself, whatever the client splits it into:
    // the email step, the code step and the workspace choice are one screen here.
    // `CREDENTIAL_RECOVERY` is the gate that replaces this app's root when stored credentials can
    // no longer be used.
    SIGNIN(wireValue = "signin"),
    CREDENTIAL_RECOVERY(wireValue = "credential_recovery"),

    // Our own in-app prompts, each a screen that blocks everything else until it closes.
    // `AnalyticsPrompt` names the surface of each answerable one rather than repeating the
    // spelling, because `prompt_answered.prompt` has to equal the surface for an answer to join to
    // its showing. `REVIEW_HARD_REMINDER` is a one-button guidance dialog with no answer, so it is
    // only ever shown.
    NOTIFICATIONS_PRE_PROMPT(wireValue = "notifications_pre_prompt"),
    SIGNIN_AFTER_REVIEW_PROMPT(wireValue = "signin_after_review_prompt"),
    REVIEW_HARD_REMINDER(wireValue = "review_hard_reminder"),
    MOBILE_APP_PROMPT(wireValue = "mobile_app_prompt"),

    CATALOG_IMPORT_SIGNIN(wireValue = "catalog_import_signin"),
    CATALOG_IMPORT_WORKSPACE(wireValue = "catalog_import_workspace"),
    CATALOG_IMPORT_CONFIRM(wireValue = "catalog_import_confirm"),
    CATALOG_IMPORT_DONE(wireValue = "catalog_import_done"),

    FRIEND_INVITE(wireValue = "friend_invite"),
    FRIEND_INVITE_ACCEPT(wireValue = "friend_invite_accept"),

    SHARE(wireValue = "share")
}

enum class AnalyticsNavigationDestination(val surface: AnalyticsSurface) {
    REVIEW(AnalyticsSurface.REVIEW),
    PROGRESS(AnalyticsSurface.PROGRESS),
    AI(AnalyticsSurface.AI),
    LIBRARY(AnalyticsSurface.LIBRARY),
    SETTINGS(AnalyticsSurface.SETTINGS)
}

/** Android has no desktop top bar, web navigation menu or Mac section commands. */
enum class AnalyticsNavigationEntryPoint(val wireValue: String) {
    TAB_BAR(wireValue = "tab_bar"),
    SIDEBAR(wireValue = "sidebar"),
    STREAK_BADGE(wireValue = "streak_badge"),
    LEADERBOARD_BADGE(wireValue = "leaderboard_badge"),
    REVIEW_MENU(wireValue = "review_menu")
}

/** Captured when the event is created, never when the batch is flushed. */
enum class AnalyticsNetworkState(val wireValue: String) {
    WIFI(wireValue = "wifi"),
    CELLULAR(wireValue = "cellular"),
    OFFLINE(wireValue = "offline"),
    UNKNOWN(wireValue = "unknown")
}

/**
 * Deliberately two values where the catalog declares three. The catalog's `unknown` is server-only
 * in practice: it exists for days reconstructed from stored activity long after the fact, which
 * cannot know how the app was entered. A live client always knows whether it cold- or warm-started,
 * and ingest *accepts* `unknown` from a client, so this union is the only thing stopping one from
 * being written. Do not widen it to mirror the catalog.
 */
enum class AnalyticsLaunchType(val wireValue: String) {
    COLD(wireValue = "cold"),
    WARM(wireValue = "warm")
}

/**
 * Our own in-app prompts. Each names the surface it is shown on rather than carrying a second
 * spelling of it, because `prompt_answered.prompt` and the prompt's surface must stay identical for
 * an answer to join to the `screen_viewed` that recorded the showing.
 */
enum class AnalyticsPrompt(val surface: AnalyticsSurface) {
    SIGNIN_AFTER_REVIEW_PROMPT(surface = AnalyticsSurface.SIGNIN_AFTER_REVIEW_PROMPT),
    NOTIFICATIONS_PRE_PROMPT(surface = AnalyticsSurface.NOTIFICATIONS_PRE_PROMPT);

    val wireValue: String
        get() = surface.wireValue
}

/**
 * `SNOOZED` is an answer that asks to be asked again later, as opposed to `DISMISSED`, which closes
 * the prompt for good. Which of the two a given prompt can produce is a product decision, not a
 * catalog one.
 */
enum class AnalyticsPromptOutcome(val wireValue: String) {
    ACCEPTED(wireValue = "accepted"),
    DISMISSED(wireValue = "dismissed"),
    SNOOZED(wireValue = "snoozed")
}

/**
 * OS permissions. [NOTIFICATIONS], [CAMERA] and [MICROPHONE] each have an Android request path and
 * every one of them is reported: notifications from the review flow and from the settings
 * notifications screen, camera and microphone from the AI screen's camera and dictation controls and
 * from the per-capability access screen under settings.
 *
 * [PHOTO_LIBRARY] is mirrored without a request path, and not because a call site was missed: this
 * app reads photos through the system photo picker, which grants access to what the person picked
 * and asks for no runtime permission, so there is no OS dialog here whose answer could be observed.
 * The clients whose platform does ask are the ones that report it.
 */
enum class AnalyticsPermission(val wireValue: String) {
    NOTIFICATIONS(wireValue = "notifications"),
    PHOTO_LIBRARY(wireValue = "photo_library"),
    CAMERA(wireValue = "camera"),
    MICROPHONE(wireValue = "microphone")
}

/**
 * How the OS answered a permission dialog.
 *
 * Android's `RequestPermission` contract reports one boolean, so this client can only report
 * [GRANTED] and [DENIED]. [DISMISSED] is mirrored for the clients whose OS distinguishes "closed
 * without answering" from a refusal; reporting it here would mean inventing a distinction the
 * platform did not make.
 */
enum class AnalyticsPermissionOutcome(val wireValue: String) {
    GRANTED(wireValue = "granted"),
    DENIED(wireValue = "denied"),
    DISMISSED(wireValue = "dismissed")
}

/**
 * Where an attached asset came from, spelled exactly as the matching [AnalyticsPermission] values so
 * an attachment joins to its own permission answer by equality.
 *
 * The document picker has no value here and reports nothing: a file picked out of storage is neither
 * of these two, and a per-source count is a floor under all attachments rather than the total.
 */
enum class AnalyticsMediaSource(val wireValue: String) {
    PHOTO_LIBRARY(wireValue = "photo_library"),
    CAMERA(wireValue = "camera")
}

/**
 * Why an attachment did not happen. Deliberately narrower than the catalog, which also declares
 * `offline`, `timeout` and `cancelled` for the upload path that will produce them: attaching is
 * entirely local here — the asset is written to the draft or to the card and uploaded later by the
 * media upload worker, which reports nothing — so nothing on these paths can observe a transport
 * failure, and a picker a person backed out of attached nothing rather than failing. Leaving the
 * three out is what stops one being constructed with no mapping behind it. The web and iOS mirrors
 * are narrowed to the same three.
 */
enum class AnalyticsMediaUploadFailureReason(val wireValue: String) {
    TOO_LARGE(wireValue = "too_large"),
    UNSUPPORTED_TYPE(wireValue = "unsupported_type"),
    SERVER_ERROR(wireValue = "server_error")
}

enum class AnalyticsAuthMethod(val wireValue: String) {
    EMAIL(wireValue = "email"),
    APPLE(wireValue = "apple"),
    GOOGLE(wireValue = "google")
}

enum class AnalyticsAuthProvider(val wireValue: String) {
    APPLE(wireValue = "apple"),
    GOOGLE(wireValue = "google")
}

enum class AnalyticsAuthCodeRequestAction(val wireValue: String) {
    INITIAL(wireValue = "initial"),
    RESEND(wireValue = "resend")
}

enum class AnalyticsAuthCodeRequestOutcome(val wireValue: String) {
    ACCEPTED(wireValue = "accepted"),
    RATE_LIMITED(wireValue = "rate_limited"),
    OFFLINE(wireValue = "offline"),
    TIMEOUT(wireValue = "timeout"),
    SERVER_ERROR(wireValue = "server_error")
}

enum class AnalyticsAuthCodeVerificationOutcome(val wireValue: String) {
    VERIFIED(wireValue = "verified"),
    INVALID_CODE(wireValue = "invalid_code"),
    EXPIRED_CODE(wireValue = "expired_code"),
    CODE_ALREADY_USED(wireValue = "code_already_used"),
    RATE_LIMITED(wireValue = "rate_limited"),
    OFFLINE(wireValue = "offline"),
    TIMEOUT(wireValue = "timeout"),
    SERVER_ERROR(wireValue = "server_error")
}

enum class AnalyticsAuthProviderOutcome(val wireValue: String) {
    CREDENTIAL_RECEIVED(wireValue = "credential_received"),
    CANCELLED(wireValue = "cancelled"),
    DENIED(wireValue = "denied"),
    UNAVAILABLE(wireValue = "unavailable"),
    INVALID_RESPONSE(wireValue = "invalid_response"),
    OFFLINE(wireValue = "offline"),
    TIMEOUT(wireValue = "timeout"),
    PROVIDER_ERROR(wireValue = "provider_error"),
    SERVER_ERROR(wireValue = "server_error")
}

enum class AnalyticsAuthAccountLinkOutcome(val wireValue: String) {
    LINKED(wireValue = "linked"),
    ALREADY_LINKED(wireValue = "already_linked"),
    CONFLICT(wireValue = "conflict"),
    VERIFICATION_REQUIRED(wireValue = "verification_required"),
    CANCELLED(wireValue = "cancelled"),
    OFFLINE(wireValue = "offline"),
    TIMEOUT(wireValue = "timeout"),
    SERVER_ERROR(wireValue = "server_error")
}

enum class AnalyticsAuthGuestUpgradeOutcome(val wireValue: String) {
    COMPLETED(wireValue = "completed"),
    CONFLICT(wireValue = "conflict"),
    OFFLINE(wireValue = "offline"),
    TIMEOUT(wireValue = "timeout"),
    STORAGE_ERROR(wireValue = "storage_error"),
    SERVER_ERROR(wireValue = "server_error")
}

/**
 * [CODE_ALREADY_USED] is reported only by app versions whose mapping separates the auth service's
 * `OTP_CHALLENGE_CONSUMED` from an expired session. One that folds them reports [EXPIRED_CODE] for
 * both, so an `expired_code` series is not like-for-like across that boundary.
 */
enum class AnalyticsSignInFailureReason(val wireValue: String) {
    INVALID_CODE(wireValue = "invalid_code"),
    EXPIRED_CODE(wireValue = "expired_code"),
    CODE_ALREADY_USED(wireValue = "code_already_used"),
    RATE_LIMITED(wireValue = "rate_limited"),
    OFFLINE(wireValue = "offline"),
    SERVER_ERROR(wireValue = "server_error"),
    CANCELLED(wireValue = "cancelled")
}

/**
 * Why this install's account relationship ended. Only [USER_INITIATED] has a producer here; see
 * [AnalyticsEvent.SignedOut] for why the other two are declared and not emitted.
 */
enum class AnalyticsSignedOutReason(val wireValue: String) {
    USER_INITIATED(wireValue = "user_initiated"),
    CREDENTIAL_EXPIRED(wireValue = "credential_expired"),
    ACCOUNT_DELETED(wireValue = "account_deleted")
}

enum class AnalyticsReviewAnswerFailureReason(val wireValue: String) {
    OFFLINE(wireValue = "offline"),
    TIMEOUT(wireValue = "timeout"),
    SYNC_CONFLICT(wireValue = "sync_conflict"),
    SERVER_ERROR(wireValue = "server_error")
}

enum class AnalyticsReviewMode(val wireValue: String) {
    REVIEW(wireValue = "review"),
    PRACTICE(wireValue = "practice")
}

enum class AnalyticsReviewMenuAction(val wireValue: String) {
    QUEUE(wireValue = "queue"),
    SETTINGS_LATER(wireValue = "settings_later"),
    SETTINGS_PRACTICE(wireValue = "settings_practice"),
    FILTER(wireValue = "filter"),
    LEADERBOARD(wireValue = "leaderboard")
}

enum class AnalyticsReviewTimingControl(val field: String, val screen: AnalyticsSurface) {
    REVIEW_LATER("review_later", AnalyticsSurface.SETTINGS_LATER),
    PRACTICE_LATER_IN_LATER_SETTINGS("practice_later", AnalyticsSurface.SETTINGS_LATER),
    PRACTICE_AGAIN("practice_again", AnalyticsSurface.SETTINGS_PRACTICE),
    PRACTICE_HARD("practice_hard", AnalyticsSurface.SETTINGS_PRACTICE),
    PRACTICE_GOOD("practice_good", AnalyticsSurface.SETTINGS_PRACTICE),
    PRACTICE_EASY("practice_easy", AnalyticsSurface.SETTINGS_PRACTICE),
    PRACTICE_LATER_IN_PRACTICE_SETTINGS("practice_later", AnalyticsSurface.SETTINGS_PRACTICE)
}

sealed class AnalyticsReviewAction private constructor(
    val wireValue: String,
    val screen: AnalyticsSurface,
    val mode: AnalyticsReviewMode?,
    val field: String?
) {
    class DeferCard(mode: AnalyticsReviewMode) : AnalyticsReviewAction("defer", AnalyticsSurface.REVIEW, mode, null)
    data object PracticeAnswer :
        AnalyticsReviewAction("practice_answer", AnalyticsSurface.REVIEW, AnalyticsReviewMode.PRACTICE, null)
    class ChangeMode(mode: AnalyticsReviewMode) : AnalyticsReviewAction("change_mode", AnalyticsSurface.REVIEW, mode, null)
    class OpenQueue(mode: AnalyticsReviewMode) : AnalyticsReviewAction("open_queue", AnalyticsSurface.REVIEW, mode, null)
    class SaveTiming(control: AnalyticsReviewTimingControl) :
        AnalyticsReviewAction("save_timing", control.screen, null, control.field)
    data object ToggleLater : AnalyticsReviewAction("toggle_later", AnalyticsSurface.SETTINGS_LATER, null, null)
}

enum class AnalyticsReviewActionFailureReason(val wireValue: String) {
    STORAGE_FULL(wireValue = "storage_full"),
    STORAGE_ERROR(wireValue = "storage_error"),
    UNAVAILABLE(wireValue = "unavailable"),
    CONFLICT(wireValue = "conflict"),
    SERVER_ERROR(wireValue = "server_error")
}

enum class AnalyticsPracticeEndReason(val wireValue: String) {
    MODE_CHANGED(wireValue = "mode_changed"),
    SCOPE_CHANGED(wireValue = "scope_changed"),
    NO_ACTIVE_CARDS(wireValue = "no_active_cards"),
    REVIEW_EXITED(wireValue = "review_exited")
}

/** The two reminders this app schedules with WorkManager. */
enum class AnalyticsNotificationKind(val wireValue: String) {
    REVIEW_REMINDER(wireValue = "review_reminder"),
    STRICT_REMINDER(wireValue = "strict_reminder")
}

enum class AnalyticsWidgetSize(val wireValue: String) {
    SMALL(wireValue = "small"),
    MEDIUM(wireValue = "medium"),
    LARGE(wireValue = "large")
}

/** Every Home Screen widget kind this app places. */
enum class AnalyticsWidgetKind(val wireValue: String) {
    REVIEW(wireValue = "review"),
    ACTIVITY(wireValue = "activity"),
    YEAR(wireValue = "year"),
    TODAY(wireValue = "today"),
    REVIEWS_CHART(wireValue = "reviews_chart"),
    STREAKS(wireValue = "streaks"),
    MONTH_CALENDAR(wireValue = "month_calendar"),
    COMING_UP(wireValue = "coming_up"),
    DASHBOARD(wireValue = "dashboard"),
    QUESTION(wireValue = "question")
}

enum class AnalyticsCardCreateEntryPoint(val wireValue: String) {
    CARDS(wireValue = "cards"),
    DECK_DETAIL(wireValue = "deck_detail"),
    REVIEW(wireValue = "review"),
    AI(wireValue = "ai"),
    QUICK_ACTION(wireValue = "quick_action")
}

enum class AnalyticsPaywallEntryPoint(val wireValue: String) {
    SUBSCRIPTION_SETTINGS(wireValue = "subscription_settings"),
    AI_LIMIT(wireValue = "ai_limit"),
    APP_OPEN(wireValue = "app_open"),
    CHAT_RESULT(wireValue = "chat_result"),
    THEME(wireValue = "theme"),
    ACCENT_COLOR(wireValue = "accent_color"),
    ACCENT_TEXT_COLOR(wireValue = "accent_text_color"),
    REVIEW_ANIMATIONS(wireValue = "review_animations"),
    AI_CHAT_SUGGESTIONS(wireValue = "ai_chat_suggestions"),
    APP_ICON(wireValue = "app_icon"),
    REVIEW(wireValue = "review"),
    AI_LOW_BALANCE(wireValue = "ai_low_balance")
}

enum class AnalyticsStyleEntryPoint(val wireValue: String, val screen: AnalyticsSurface) {
    THEME(AnalyticsPaywallEntryPoint.THEME.wireValue, AnalyticsSurface.SETTINGS_THEME),
    ACCENT_COLOR(AnalyticsPaywallEntryPoint.ACCENT_COLOR.wireValue, AnalyticsSurface.SETTINGS_ACCENT_COLOR),
    ACCENT_TEXT_COLOR(AnalyticsPaywallEntryPoint.ACCENT_TEXT_COLOR.wireValue, AnalyticsSurface.SETTINGS_ACCENT_TEXT_COLOR),
    REVIEW_ANIMATIONS(AnalyticsPaywallEntryPoint.REVIEW_ANIMATIONS.wireValue, AnalyticsSurface.SETTINGS_REVIEW_ANIMATIONS),
    AI_CHAT_SUGGESTIONS(AnalyticsPaywallEntryPoint.AI_CHAT_SUGGESTIONS.wireValue, AnalyticsSurface.SETTINGS_AI_CHAT_SUGGESTIONS),
    APP_ICON(AnalyticsPaywallEntryPoint.APP_ICON.wireValue, AnalyticsSurface.SETTINGS_APP_ICON)
}

data class AnalyticsPaywallPresentation(
    val id: String,
    val entryPoint: AnalyticsPaywallEntryPoint,
    val contentVersion: String
) {
    constructor(id: String, entryPoint: AnalyticsPaywallEntryPoint) : this(id, entryPoint, "union-v1")

    val attributionProperties: Map<String, AnalyticsPropertyValue> = mapOf(
        "presentation_id" to AnalyticsPropertyValue.Text(id),
        "entry_point" to AnalyticsPropertyValue.Text(entryPoint.wireValue),
        "content_version" to AnalyticsPropertyValue.Text(contentVersion)
    )
}

enum class AnalyticsPaywallSkipReason(val wireValue: String) {
    NAVIGATION("navigation"),
    INTERACTION("interaction"),
    REVIEW_ACTIVE("review_active"),
    OTHER_PROMPT("other_prompt"),
    OFFLINE("offline"),
    ACCESS("access"),
    COOLDOWN("cooldown"),
    SERVER_DECLINED("server_declined"),
    NOT_READY("not_ready"),
    EXPIRED("expired"),
    INTERRUPTED("interrupted")
}

enum class AnalyticsPaywallFailureReason(val wireValue: String) {
    STATE("state"),
    CLAIM("claim"),
    PRICE("price"),
    PRESENTATION("presentation")
}

private fun appOpenProperties(presentationId: String?, contentVersion: String): Map<String, AnalyticsPropertyValue> =
    buildMap {
        put("entry_point", AnalyticsPropertyValue.Text(AnalyticsPaywallEntryPoint.APP_OPEN.wireValue))
        put("content_version", AnalyticsPropertyValue.Text(contentVersion))
        if (presentationId != null) put("presentation_id", AnalyticsPropertyValue.Text(presentationId))
    }

enum class AnalyticsReviewPaywallTrigger(val wireValue: String) {
    INITIAL(wireValue = "initial"),
    DAY3(wireValue = "day3"),
    WEEKLY(wireValue = "weekly")
}

enum class AnalyticsPaywallAccountKind(val wireValue: String) {
    GUEST(wireValue = "guest"),
    REGISTERED(wireValue = "registered")
}

enum class AnalyticsPaywallChoice(val wireValue: String, val kind: AnalyticsPurchaseKind?) {
    FREE(wireValue = "free", kind = null),
    PREMIUM(wireValue = "premium", kind = AnalyticsPurchaseKind.SUBSCRIPTION),
    STYLES(wireValue = "styles", kind = AnalyticsPurchaseKind.ONE_TIME),
    DISMISSED(wireValue = "dismissed", kind = null)
}

enum class AnalyticsPurchaseKind(val wireValue: String) {
    SUBSCRIPTION(wireValue = "subscription"),
    ONE_TIME(wireValue = "one_time")
}

enum class AnalyticsSubscriptionPeriod(val wireValue: String) {
    MONTHLY("monthly"),
    ANNUAL("annual")
}

data class AnalyticsPremiumPrices(
    val monthlyMicros: Long?,
    val annualMicros: Long?,
    val currency: String
)

enum class AnalyticsPurchaseOfferType(val wireValue: String) {
    FREE_TRIAL(wireValue = "free_trial"),
    STANDARD(wireValue = "standard")
}

enum class AnalyticsPurchaseOutcome(val wireValue: String) {
    COMPLETED(wireValue = "completed"),
    CANCELLED(wireValue = "cancelled"),
    FAILED(wireValue = "failed"),
    PENDING(wireValue = "pending")
}

/** Narrower than the catalog: `storekit`, `stripe` and `nserror` are other clients' sources. */
enum class AnalyticsPurchaseErrorSource(val wireValue: String) {
    PLAY(wireValue = "play"),
    APP(wireValue = "app")
}

/**
 * The collector rejects the whole event when the code after the prefix breaks
 * `[A-Za-z0-9_.-]{1,96}`, so the code is sanitized and capped rather than trusted.
 */
data class AnalyticsPurchaseErrorCode(
    val source: AnalyticsPurchaseErrorSource,
    val code: String
) {
    init {
        require(code.isNotEmpty()) { "A purchase error code must not be empty." }
    }

    val wireValue: String = "${source.wireValue}:${code.replace(Regex("[^A-Za-z0-9_.-]"), "_").take(96)}"
}

enum class AnalyticsPurchaseRestoreOutcome(val wireValue: String) {
    RESTORED(wireValue = "restored"),
    NOTHING_TO_RESTORE(wireValue = "nothing_to_restore"),
    FAILED(wireValue = "failed")
}

/**
 * Narrowed to Google Play: this app sells only through Play and links to no other provider's
 * subscription management, so the catalog's `stripe_portal` and `app_store` have no path here.
 */
enum class AnalyticsSubscriptionManagementDestination(val wireValue: String) {
    GOOGLE_PLAY(wireValue = "google_play")
}

/**
 * Why one dictation attempt ended without a transcript.
 *
 * [PERMISSION_DENIED] is the microphone refusal, both the answer to the OS dialog and a refusal the
 * system already holds; [NO_SPEECH] a recording that contained nothing; [CANCELLED] the attempt
 * being stopped, which here is the dictation job being cancelled; and [SERVER_ERROR] the remaining
 * bucket, with the reading it carries on [AnalyticsSyncFailureReason] — the attempt could not
 * complete for a reason the person cannot act on, a `MediaRecorder` that refused to start included.
 */
enum class AnalyticsDictationFailureReason(val wireValue: String) {
    PERMISSION_DENIED(wireValue = "permission_denied"),
    OFFLINE(wireValue = "offline"),
    TIMEOUT(wireValue = "timeout"),
    SERVER_ERROR(wireValue = "server_error"),
    CANCELLED(wireValue = "cancelled"),
    NO_SPEECH(wireValue = "no_speech")
}

enum class AnalyticsSyncFailureReason(val wireValue: String) {
    OFFLINE(wireValue = "offline"),
    TIMEOUT(wireValue = "timeout"),
    CONFLICT(wireValue = "conflict"),
    UNAUTHORIZED(wireValue = "unauthorized"),
    SERVER_ERROR(wireValue = "server_error"),
    STORAGE_FULL(wireValue = "storage_full")
}

enum class AnalyticsDroppedReason(val wireValue: String) {
    QUEUE_OVERFLOW(wireValue = "queue_overflow"),
    TTL_EXPIRED(wireValue = "ttl_expired"),
    REJECTED(wireValue = "rejected")
}

enum class AnalyticsChatAttachmentSendRejection(val wireValue: String) {
    TOO_MANY_ATTACHMENTS(wireValue = "too_many_attachments"),
    IMAGES_TOO_LARGE(wireValue = "images_too_large")
}

enum class AnalyticsChatFileUploadOutcome(val wireValue: String) {
    UPLOADED(wireValue = "uploaded"),
    SELECTION_FAILED(wireValue = "selection_failed"),
    UPLOAD_FAILED(wireValue = "upload_failed")
}

sealed interface AnalyticsPropertyValue {
    data class Text(val value: String) : AnalyticsPropertyValue
    data class Flag(val value: Boolean) : AnalyticsPropertyValue
    data class Count(val value: Int) : AnalyticsPropertyValue
    data class Bytes(val value: Long) : AnalyticsPropertyValue
    data class PriceMicros(val value: Long) : AnalyticsPropertyValue
}

sealed interface AnalyticsEvent {
    val eventName: String

    /**
     * Top-level event field, never a property. Legal on every event, and required on the ones the
     * server catalog marks `requiresScreen`. An implementation below may also narrow it to a
     * non-null [AnalyticsSurface] of its own so that no call site can omit it, and that narrowing is
     * not limited to the events the catalog requires a surface on.
     */
    val screen: AnalyticsSurface?

    val properties: Map<String, AnalyticsPropertyValue>

    data class AppOpened(
        val launchType: AnalyticsLaunchType,
        override val screen: AnalyticsSurface? = null
    ) : AnalyticsEvent {
        override val eventName: String = "app_opened"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "launch_type" to AnalyticsPropertyValue.Text(value = launchType.wireValue)
        )
    }

    /**
     * `screen` is non-null here on purpose: the server rejects `screen_viewed` without it.
     * `reviewPromptConfigVersion` is set only on the showing of an after-review prompt, naming the
     * config version that chose it.
     */
    data class ScreenViewed(
        override val screen: AnalyticsSurface,
        val reviewPromptConfigVersion: String?
    ) : AnalyticsEvent {
        constructor(screen: AnalyticsSurface) : this(screen, null)

        override val eventName: String = "screen_viewed"
        override val properties: Map<String, AnalyticsPropertyValue> = reviewPromptConfigVersion?.let {
            mapOf("review_prompt_config_version" to AnalyticsPropertyValue.Text(value = it))
        } ?: emptyMap()
    }

    data class NavigationSelected(
        override val screen: AnalyticsSurface,
        val destination: AnalyticsNavigationDestination,
        val entryPoint: AnalyticsNavigationEntryPoint
    ) : AnalyticsEvent {
        override val eventName: String = "navigation_selected"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "destination" to AnalyticsPropertyValue.Text(value = destination.surface.wireValue),
            "entry_point" to AnalyticsPropertyValue.Text(value = entryPoint.wireValue)
        )
    }

    /**
     * The two middle steps of the sign-in funnel, read against [SignInFailed].
     *
     * `screen` is required and defaulted nowhere, for the reason [PermissionPromptAnswered] refuses
     * a default: the sign-in runs on the sign-in screen and on the credential-recovery gate, and
     * the surface is the only thing that tells those two funnels apart. It is `screen` in its
     * ordinary reading — where the person is now — and never [SignInFailed]'s entry point.
     */
    data class SignInCodeRequested(
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "signin_code_requested"
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data class SignInSucceeded(
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "signin_succeeded"
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    // Legacy producers keep their constructors; method-aware callers opt in explicitly.
    data class SignInCodeRequestedWithMethod(
        val method: AnalyticsAuthMethod,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "signin_code_requested"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue)
        )
    }

    data class SignInSucceededWithMethod(
        val method: AnalyticsAuthMethod,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "signin_succeeded"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue)
        )
    }

    data class SignInFailedWithMethod(
        val method: AnalyticsAuthMethod,
        val reason: AnalyticsSignInFailureReason,
        override val screen: AnalyticsSurface?
    ) : AnalyticsEvent {
        override val eventName: String = "signin_failed"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue),
            "reason" to AnalyticsPropertyValue.Text(value = reason.wireValue)
        )
    }

    data class AuthMethodSelected(
        val method: AnalyticsAuthMethod,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_method_selected"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue)
        )
    }

    data class AuthCodeFormShown(
        val method: AnalyticsAuthMethod,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_code_form_shown"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue)
        )
    }

    data class AuthCodeSubmitted(
        val method: AnalyticsAuthMethod,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_code_submitted"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue)
        )
    }

    data class AuthCodeResendRequested(
        val method: AnalyticsAuthMethod,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_code_resend_requested"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue)
        )
    }

    data class AuthCodeRequestFinished(
        val method: AnalyticsAuthMethod,
        val action: AnalyticsAuthCodeRequestAction,
        val outcome: AnalyticsAuthCodeRequestOutcome,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_code_request_finished"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue),
            "action" to AnalyticsPropertyValue.Text(value = action.wireValue),
            "outcome" to AnalyticsPropertyValue.Text(value = outcome.wireValue)
        )
    }

    data class AuthCodeVerificationFinished(
        val method: AnalyticsAuthMethod,
        val outcome: AnalyticsAuthCodeVerificationOutcome,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_code_verification_finished"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue),
            "outcome" to AnalyticsPropertyValue.Text(value = outcome.wireValue)
        )
    }

    data class AuthProviderRequested(
        val method: AnalyticsAuthProvider,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_provider_requested"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue)
        )
    }

    data class AuthProviderFinished(
        val method: AnalyticsAuthProvider,
        val outcome: AnalyticsAuthProviderOutcome,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_provider_finished"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue),
            "outcome" to AnalyticsPropertyValue.Text(value = outcome.wireValue)
        )
    }

    data class AuthSessionAccepted(
        val method: AnalyticsAuthMethod,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_session_accepted"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue)
        )
    }

    data class AuthAccountReady(
        val method: AnalyticsAuthMethod,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_account_ready"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue)
        )
    }

    data class AuthAccountLinkFinished(
        val method: AnalyticsAuthMethod,
        val outcome: AnalyticsAuthAccountLinkOutcome,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_account_link_finished"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue),
            "outcome" to AnalyticsPropertyValue.Text(value = outcome.wireValue)
        )
    }

    data class AuthGuestUpgradeFinished(
        val method: AnalyticsAuthMethod,
        val outcome: AnalyticsAuthGuestUpgradeOutcome,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "auth_guest_upgrade_finished"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "method" to AnalyticsPropertyValue.Text(value = method.wireValue),
            "outcome" to AnalyticsPropertyValue.Text(value = outcome.wireValue)
        )
    }

    data class SignInFailed(
        val reason: AnalyticsSignInFailureReason,
        override val screen: AnalyticsSurface? = null
    ) : AnalyticsEvent {
        override val eventName: String = "signin_failed"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "reason" to AnalyticsPropertyValue.Text(value = reason.wireValue)
        )
    }

    /**
     * The end of this install's account relationship, the counterpart to [SignInSucceeded].
     *
     * This client emits exactly one of the catalog's three reasons,
     * [AnalyticsSignedOutReason.USER_INITIATED], from the two controls a person presses to leave an
     * account: the account screen's log out and the one offered inside the sign-in flow. It is
     * emitted at the press, not at the teardown, and the press then waits for a bounded drain
     * before the credentials are cleared, because the boundary discards whatever is still queued.
     *
     * The other two reasons have no producer here at all, and the mirror declares them anyway
     * because the vocabulary is the shared contract rather than an inventory of what this app can
     * do. The facts themselves do occur on this client:
     * [AnalyticsSignedOutReason.CREDENTIAL_EXPIRED] describes the teardowns nobody pressed, and
     * [AnalyticsSignedOutReason.ACCOUNT_DELETED] the deletion. Neither is reported, for the same
     * reason in two forms — there is no control to hold a bounded wait on at a teardown nobody
     * pressed, and the ingest refuses this credential with `410 ACCOUNT_DELETED` once the account is
     * gone — so a row written at either would only survive by losing the race with the identity
     * rotation, and the row that wins that race is filed under the *next* person, on an append-only
     * table with no repair path.
     */
    data class SignedOut(
        val reason: AnalyticsSignedOutReason,
        override val screen: AnalyticsSurface? = null
    ) : AnalyticsEvent {
        override val eventName: String = "signed_out"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "reason" to AnalyticsPropertyValue.Text(value = reason.wireValue)
        )
    }

    /**
     * One of our own in-app prompts was answered. The showing of that prompt is a separate
     * `screen_viewed` on the same surface, and the conversion between the two is a query; this
     * event alone cannot express a rate.
     *
     * `screen` is derived rather than passed: the person answering a prompt is on that prompt, and
     * letting a call site name a different surface would only produce answers that join to nothing.
     */
    data class PromptAnswered(
        val prompt: AnalyticsPrompt,
        val outcome: AnalyticsPromptOutcome
    ) : AnalyticsEvent {
        override val eventName: String = "prompt_answered"
        override val screen: AnalyticsSurface = prompt.surface
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "prompt" to AnalyticsPropertyValue.Text(value = prompt.wireValue),
            "outcome" to AnalyticsPropertyValue.Text(value = outcome.wireValue)
        )
    }

    /**
     * The OS permission dialog, whose outcome the app only observes. A different fact from
     * [PromptAnswered]: a person can accept our pre-prompt and still deny the system one, and the
     * gap between the two is the whole reason both exist.
     *
     * `screen` is required here even though the server allows it to be absent. The same permission
     * is reachable from more than one place, and the surface is the only thing that tells those
     * places apart, so a default would quietly attribute every request to whichever one was
     * hardcoded. It reads as where the person is when the answer arrives, not as the surface that
     * asked, because an OS dialog can be answered after the app was backgrounded.
     */
    data class PermissionPromptAnswered(
        val permission: AnalyticsPermission,
        val outcome: AnalyticsPermissionOutcome,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "permission_prompt_answered"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "permission" to AnalyticsPropertyValue.Text(value = permission.wireValue),
            "outcome" to AnalyticsPropertyValue.Text(value = outcome.wireValue)
        )
    }

    data class FirstReviewOnboardingCompleted(val source: FirstReviewOnboardingSource) : AnalyticsEvent {
        override val eventName: String = "first_review_onboarding_completed"
        override val screen: AnalyticsSurface = source.screen
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "source" to AnalyticsPropertyValue.Text(source.wireValue)
        )
    }

    data object FirstReviewOnboardingReset : AnalyticsEvent {
        override val eventName: String = "first_review_onboarding_reset"
        override val screen: AnalyticsSurface = AnalyticsSurface.SETTINGS_FIRST_REVIEW_ONBOARDING
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data object ReviewCardRevealed : AnalyticsEvent {
        override val eventName: String = "review_card_revealed"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data class ReviewMenuOpened(val mode: AnalyticsReviewMode) : AnalyticsEvent {
        override val eventName: String = "review_menu_opened"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "mode" to AnalyticsPropertyValue.Text(value = mode.wireValue)
        )
    }

    data class ReviewMenuAction(
        val mode: AnalyticsReviewMode,
        val action: AnalyticsReviewMenuAction
    ) : AnalyticsEvent {
        override val eventName: String = "review_menu_action"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "mode" to AnalyticsPropertyValue.Text(value = mode.wireValue),
            "action" to AnalyticsPropertyValue.Text(value = action.wireValue)
        )
    }

    data class ReviewMenuClosed(val mode: AnalyticsReviewMode) : AnalyticsEvent {
        override val eventName: String = "review_menu_closed"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "mode" to AnalyticsPropertyValue.Text(value = mode.wireValue)
        )
    }

    data class ReviewModeSelected(
        val previousMode: AnalyticsReviewMode,
        val mode: AnalyticsReviewMode
    ) : AnalyticsEvent {
        override val eventName: String = "review_mode_selected"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "previous_mode" to AnalyticsPropertyValue.Text(value = previousMode.wireValue),
            "mode" to AnalyticsPropertyValue.Text(value = mode.wireValue)
        )
    }

    data class ReviewModeChanged(
        val previousMode: AnalyticsReviewMode,
        val mode: AnalyticsReviewMode
    ) : AnalyticsEvent {
        init {
            require(previousMode != mode) { "A committed review mode change must switch modes." }
        }

        override val eventName: String = "review_mode_changed"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "previous_mode" to AnalyticsPropertyValue.Text(value = previousMode.wireValue),
            "mode" to AnalyticsPropertyValue.Text(value = mode.wireValue)
        )
    }

    data class ReviewQueueOpened(val mode: AnalyticsReviewMode) : AnalyticsEvent {
        override val eventName: String = "review_queue_opened"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "mode" to AnalyticsPropertyValue.Text(value = mode.wireValue)
        )
    }

    data class ReviewQueueClosed(val mode: AnalyticsReviewMode) : AnalyticsEvent {
        override val eventName: String = "review_queue_closed"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "mode" to AnalyticsPropertyValue.Text(value = mode.wireValue)
        )
    }

    data class ReviewLaterToggled(val enabled: Boolean) : AnalyticsEvent {
        override val eventName: String = "review_later_toggled"
        override val screen: AnalyticsSurface = AnalyticsSurface.SETTINGS_LATER
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "enabled" to AnalyticsPropertyValue.Flag(value = enabled)
        )
    }

    data class ReviewTimingSaved(val control: AnalyticsReviewTimingControl, val delaySeconds: Int) : AnalyticsEvent {
        init {
            require(delaySeconds > 0) { "A saved review delay must be positive." }
        }

        override val eventName: String = "review_timing_saved"
        override val screen: AnalyticsSurface = control.screen
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "field" to AnalyticsPropertyValue.Text(value = control.field),
            "delay_seconds" to AnalyticsPropertyValue.Count(value = delaySeconds)
        )
    }

    data class ReviewDeferred(val mode: AnalyticsReviewMode, val delaySeconds: Int) : AnalyticsEvent {
        init {
            require(delaySeconds > 0) { "A deferral delay must be positive." }
        }

        override val eventName: String = "review_deferred"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "mode" to AnalyticsPropertyValue.Text(value = mode.wireValue),
            "delay_seconds" to AnalyticsPropertyValue.Count(value = delaySeconds)
        )
    }

    data class ReviewActionFailed(
        val action: AnalyticsReviewAction,
        val reason: AnalyticsReviewActionFailureReason
    ) : AnalyticsEvent {
        override val eventName: String = "review_action_failed"
        override val screen: AnalyticsSurface = action.screen
        override val properties: Map<String, AnalyticsPropertyValue> = buildMap {
            put("action", AnalyticsPropertyValue.Text(value = action.wireValue))
            put("reason", AnalyticsPropertyValue.Text(value = reason.wireValue))
            action.mode?.let { put("mode", AnalyticsPropertyValue.Text(value = it.wireValue)) }
            action.field?.let { put("field", AnalyticsPropertyValue.Text(value = it)) }
        }
    }

    data class ReviewTimingInvalid(val control: AnalyticsReviewTimingControl) : AnalyticsEvent {
        override val eventName: String = "review_action_failed"
        override val screen: AnalyticsSurface = control.screen
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "action" to AnalyticsPropertyValue.Text(value = "save_timing"),
            "field" to AnalyticsPropertyValue.Text(value = control.field),
            "reason" to AnalyticsPropertyValue.Text(value = "invalid_duration")
        )
    }

    data object PracticeStarted : AnalyticsEvent {
        override val eventName: String = "practice_started"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data class PracticeEnded(val reason: AnalyticsPracticeEndReason) : AnalyticsEvent {
        override val eventName: String = "practice_ended"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "reason" to AnalyticsPropertyValue.Text(value = reason.wireValue)
        )
    }

    data class PracticeCardShown(val shownEarly: Boolean) : AnalyticsEvent {
        override val eventName: String = "practice_card_shown"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "shown_early" to AnalyticsPropertyValue.Flag(value = shownEarly)
        )
    }

    data class PracticeCardRevealed(val shownEarly: Boolean) : AnalyticsEvent {
        override val eventName: String = "practice_card_revealed"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "shown_early" to AnalyticsPropertyValue.Flag(value = shownEarly)
        )
    }

    /**
     * The app launched the Google Play in-app review flow. Play reports neither whether its dialog
     * appeared nor what the person answered, so this is the last fact the app can know. Only a
     * finished review asks for it, so the person is on the review screen.
     */
    data class StoreReviewRequested(
        val reviewPromptConfigVersion: String
    ) : AnalyticsEvent {
        override val eventName: String = "store_review_requested"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "review_prompt_config_version" to AnalyticsPropertyValue.Text(value = reviewPromptConfigVersion)
        )
    }

    data class ReviewAnswerFailed(
        val reason: AnalyticsReviewAnswerFailureReason,
        override val screen: AnalyticsSurface? = AnalyticsSurface.REVIEW
    ) : AnalyticsEvent {
        override val eventName: String = "review_answer_failed"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "reason" to AnalyticsPropertyValue.Text(value = reason.wireValue)
        )
    }

    /**
     * An image reached the chat draft or the card being edited.
     *
     * The attachment itself, read against the `PHOTO_LIBRARY` and `CAMERA` answers
     * [PermissionPromptAnswered] records on the clients whose OS asks: opening a picker is not the
     * same fact as ending up with an image on a card. It is emitted where the asset is appended,
     * never where a picker is launched, because a picker a person backs out of attached nothing.
     *
     * `screen` is required and has no default. The server rejects this event without one, and this
     * app attaches from two different screens, so a default would file every attachment against
     * whichever one was hardcoded.
     */
    data class MediaAttached(
        val source: AnalyticsMediaSource,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "media_attached"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "source" to AnalyticsPropertyValue.Text(value = source.wireValue)
        )
    }

    /**
     * The failure half of [MediaAttached], emitted only on the paths that also report the success,
     * so the two stay countable against each other.
     *
     * Build the reason with `analyticsMediaUploadFailureReason` rather than choosing one at a call
     * site: the reason must be a distinction this client can prove, and that is the one place that
     * knows which error types carry it.
     *
     * `screen` is required and has no default even though the server allows this one to be absent,
     * unlike [MediaAttached] above, which the server rejects without it. Both emit sites are
     * screen-bound — the AI chat composer and the card editor — so the surface is always known
     * there, and a default would only let a future site file a failure against whichever one was
     * hardcoded.
     */
    data class MediaUploadFailed(
        val reason: AnalyticsMediaUploadFailureReason,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "media_upload_failed"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "reason" to AnalyticsPropertyValue.Text(value = reason.wireValue)
        )
    }

    data class ChatAttachmentSendRejected(
        val reason: AnalyticsChatAttachmentSendRejection,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "chat_attachment_send_rejected"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "reason" to AnalyticsPropertyValue.Text(value = reason.wireValue)
        )
    }

    data class ChatFileUploadAttempted(
        val outcome: AnalyticsChatFileUploadOutcome,
        val sizeBytes: Long?,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "chat_file_upload_attempted"
        override val properties: Map<String, AnalyticsPropertyValue> = buildMap {
            put("outcome", AnalyticsPropertyValue.Text(value = outcome.wireValue))
            if (sizeBytes != null) {
                put("size_bytes", AnalyticsPropertyValue.Bytes(value = sizeBytes))
            }
        }
    }

    /**
     * One reminder WorkManager accepted, reported once per distinct scheduled notification.
     *
     * Reconciliation runs on many triggers and re-schedules the same slots every time, so an emit
     * site must report only the slots it has not reported before; a slot id is built from the
     * reminder kind and the wall clock it fires at — except inactivity reminders, whose id is the
     * local day and position — never from the scheduling request id, which is what makes that
     * comparison a comparison of scheduled notifications rather than of reconciliation runs. The
     * slot identity is defined in `ScheduledNotificationFacts`.
     *
     * `screen` is absent rather than defaulted: reconciliation runs off any screen and from
     * background work with no screen at all, so naming one would attribute it to wherever the person
     * happened to be.
     */
    data class NotificationScheduled(
        val notificationKind: AnalyticsNotificationKind
    ) : AnalyticsEvent {
        override val eventName: String = "notification_scheduled"
        override val screen: AnalyticsSurface? = null
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "notification_kind" to AnalyticsPropertyValue.Text(value = notificationKind.wireValue)
        )
    }

    /**
     * A reminder tap that brought the person back, reported where the tap intent reaches the
     * process. It is the numerator [NotificationScheduled] is the denominator of.
     *
     * `screen` is absent because the tap is what decides the destination: the person is not anywhere
     * yet when it arrives.
     */
    data class NotificationOpened(
        val notificationKind: AnalyticsNotificationKind
    ) : AnalyticsEvent {
        override val eventName: String = "notification_opened"
        override val screen: AnalyticsSurface? = null
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "notification_kind" to AnalyticsPropertyValue.Text(value = notificationKind.wireValue)
        )
    }

    /** A Home Screen widget tap, reported where the tap intent reaches the process, like [NotificationOpened]. */
    data class WidgetOpened(
        val widgetSize: AnalyticsWidgetSize,
        val widgetKind: AnalyticsWidgetKind
    ) : AnalyticsEvent {
        override val eventName: String = "widget_opened"
        override val screen: AnalyticsSurface? = null
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "widget_size" to AnalyticsPropertyValue.Text(value = widgetSize.wireValue),
            "widget_kind" to AnalyticsPropertyValue.Text(value = widgetKind.wireValue)
        )
    }

    /** The widgets of one kind placed on this device, per size, reported on a foreground when they changed. */
    data class WidgetPlacementChanged(
        val smallCount: Int,
        val mediumCount: Int,
        val largeCount: Int,
        val widgetKind: AnalyticsWidgetKind
    ) : AnalyticsEvent {
        override val eventName: String = "widget_placement_changed"
        override val screen: AnalyticsSurface? = null
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "small_count" to AnalyticsPropertyValue.Count(value = smallCount),
            "medium_count" to AnalyticsPropertyValue.Count(value = mediumCount),
            "large_count" to AnalyticsPropertyValue.Count(value = largeCount),
            "widget_kind" to AnalyticsPropertyValue.Text(value = widgetKind.wireValue)
        )
    }

    data class CardCreateStarted(
        val entryPoint: AnalyticsCardCreateEntryPoint,
        override val screen: AnalyticsSurface? = null
    ) : AnalyticsEvent {
        override val eventName: String = "card_create_started"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "entry_point" to AnalyticsPropertyValue.Text(value = entryPoint.wireValue)
        )
    }

    data object ManualCardSaved : AnalyticsEvent {
        override val eventName: String = "manual_card_saved"
        override val screen: AnalyticsSurface = AnalyticsSurface.CARD_EDITOR
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data class StyleSettingsOpened(val entryPoint: AnalyticsStyleEntryPoint) : AnalyticsEvent {
        override val eventName: String = "style_settings_opened"
        override val screen: AnalyticsSurface = AnalyticsSurface.SETTINGS
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "entry_point" to AnalyticsPropertyValue.Text(entryPoint.wireValue)
        )
    }

    /**
     * The paywall events below are what the person did as this client saw it, never evidence that
     * anything was sold or granted; the server-derived billing facts are that. `screen` is the
     * surface beneath the paywall.
     */
    data class StylePreviewStarted(
        val previewId: String,
        val entryPoint: AnalyticsStyleEntryPoint,
        override val screen: AnalyticsSurface?
    ) : AnalyticsEvent {
        override val eventName: String = "style_preview_started"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "preview_id" to AnalyticsPropertyValue.Text(previewId),
            "entry_point" to AnalyticsPropertyValue.Text(entryPoint.wireValue)
        )
    }

    data class StylePreviewKeepRequested(
        val previewId: String,
        val presentationId: String,
        override val screen: AnalyticsSurface?
    ) : AnalyticsEvent {
        override val eventName: String = "style_preview_keep_requested"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "preview_id" to AnalyticsPropertyValue.Text(previewId),
            "presentation_id" to AnalyticsPropertyValue.Text(presentationId)
        )
    }

    data class StylePreviewExpired(val previewId: String, override val screen: AnalyticsSurface?) : AnalyticsEvent {
        override val eventName: String = "style_preview_expired"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf("preview_id" to AnalyticsPropertyValue.Text(previewId))
    }

    data class PaywallHintShown(
        val presentationId: String,
        val contentVersion: String,
        val createdCardCount: Int,
        override val screen: AnalyticsSurface?
    ) : AnalyticsEvent {
        init {
            require(createdCardCount >= 0) { "A created card count cannot be negative." }
        }

        override val eventName: String = "paywall_hint_shown"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "presentation_id" to AnalyticsPropertyValue.Text(presentationId),
            "entry_point" to AnalyticsPropertyValue.Text(AnalyticsPaywallEntryPoint.CHAT_RESULT.wireValue),
            "content_version" to AnalyticsPropertyValue.Text(contentVersion),
            "created_card_count" to AnalyticsPropertyValue.Count(createdCardCount)
        )
    }

    data class PaywallHintTapped(val presentation: AnalyticsPaywallPresentation) : AnalyticsEvent {
        override val eventName: String = "paywall_hint_tapped"
        override val screen: AnalyticsSurface = AnalyticsSurface.AI
        override val properties: Map<String, AnalyticsPropertyValue> = presentation.attributionProperties
    }

    data class PaywallEligible(val presentationId: String, val contentVersion: String) : AnalyticsEvent {
        override val eventName: String = "paywall_eligible"
        override val screen: AnalyticsSurface? = null
        override val properties = appOpenProperties(presentationId, contentVersion)
    }

    data class PaywallSkipped(
        val presentationId: String?,
        val contentVersion: String,
        val reason: AnalyticsPaywallSkipReason
    ) : AnalyticsEvent {
        override val eventName: String = "paywall_skipped"
        override val screen: AnalyticsSurface? = null
        override val properties = appOpenProperties(presentationId, contentVersion) +
            ("reason" to AnalyticsPropertyValue.Text(reason.wireValue))
    }

    data class PaywallFailed(
        val presentationId: String?,
        val contentVersion: String,
        val reason: AnalyticsPaywallFailureReason
    ) : AnalyticsEvent {
        override val eventName: String = "paywall_failed"
        override val screen: AnalyticsSurface? = null
        override val properties = appOpenProperties(presentationId, contentVersion) +
            ("reason" to AnalyticsPropertyValue.Text(reason.wireValue))
    }

    data class PremiumSettingsTapped(val presentation: AnalyticsPaywallPresentation) : AnalyticsEvent {
        override val eventName: String = "premium_settings_tapped"
        override val screen: AnalyticsSurface = AnalyticsSurface.SETTINGS
        override val properties: Map<String, AnalyticsPropertyValue> = presentation.attributionProperties
    }

    data class PaywallOpened(
        val presentation: AnalyticsPaywallPresentation,
        val originSurface: AnalyticsSurface?
    ) : AnalyticsEvent {
        override val eventName: String = "paywall_opened"
        override val screen: AnalyticsSurface? =
            if (presentation.entryPoint == AnalyticsPaywallEntryPoint.SUBSCRIPTION_SETTINGS) AnalyticsSurface.SETTINGS
            else originSurface
        override val properties: Map<String, AnalyticsPropertyValue> = presentation.attributionProperties
    }

    data class PaywallShown(
        val presentation: AnalyticsPaywallPresentation,
        val localDate: String,
        val timeZone: String,
        override val screen: AnalyticsSurface?,
        val reviewTrigger: AnalyticsReviewPaywallTrigger?,
        val accountKind: AnalyticsPaywallAccountKind?,
        val offerType: AnalyticsPurchaseOfferType?,
        // Only on a review paywall: the after-review prompt config version that chose it.
        val reviewPromptConfigVersion: String?,
        val period: AnalyticsSubscriptionPeriod?,
        val prices: AnalyticsPremiumPrices?
    ) : AnalyticsEvent {
        constructor(
            presentation: AnalyticsPaywallPresentation,
            localDate: String,
            timeZone: String,
            contentVersion: String,
            screen: AnalyticsSurface?,
            reviewTrigger: AnalyticsReviewPaywallTrigger?,
            accountKind: AnalyticsPaywallAccountKind?,
            offerType: AnalyticsPurchaseOfferType?,
            reviewPromptConfigVersion: String?
        ) : this(presentation.copy(contentVersion = contentVersion), localDate, timeZone, screen, reviewTrigger,
            accountKind, offerType, reviewPromptConfigVersion, null, null)

        constructor(
            presentation: AnalyticsPaywallPresentation,
            localDate: String,
            timeZone: String,
            contentVersion: String,
            screen: AnalyticsSurface?
        ) : this(presentation, localDate, timeZone, contentVersion, screen, null, null, null, null)

        override val eventName: String = "paywall_shown"
        override val properties: Map<String, AnalyticsPropertyValue> = buildMap {
            putAll(presentation.attributionProperties)
            put("local_date", AnalyticsPropertyValue.Text(localDate))
            put("time_zone", AnalyticsPropertyValue.Text(timeZone))
            reviewTrigger?.let { put("review_trigger", AnalyticsPropertyValue.Text(it.wireValue)) }
            accountKind?.let { put("account_kind", AnalyticsPropertyValue.Text(it.wireValue)) }
            offerType?.let { put("offer_type", AnalyticsPropertyValue.Text(it.wireValue)) }
            reviewPromptConfigVersion?.let { put("review_prompt_config_version", AnalyticsPropertyValue.Text(it)) }
            period?.let { put("period", AnalyticsPropertyValue.Text(it.wireValue)) }
            if (prices != null) {
                prices.monthlyMicros?.let { put("monthly_price_micros", AnalyticsPropertyValue.PriceMicros(it)) }
                prices.annualMicros?.let { put("annual_price_micros", AnalyticsPropertyValue.PriceMicros(it)) }
                put("price_currency", AnalyticsPropertyValue.Text(prices.currency))
            }
        }
    }

    data class PaywallChoice(
        val presentation: AnalyticsPaywallPresentation,
        val outcome: AnalyticsPaywallChoice,
        override val screen: AnalyticsSurface?,
        val offerType: AnalyticsPurchaseOfferType?,
        val period: AnalyticsSubscriptionPeriod?
    ) : AnalyticsEvent {
        override val eventName: String = "paywall_choice"
        override val properties: Map<String, AnalyticsPropertyValue> = buildMap {
            putAll(presentation.attributionProperties)
            put("outcome", AnalyticsPropertyValue.Text(outcome.wireValue))
            if (outcome == AnalyticsPaywallChoice.PREMIUM && period != null) {
                put("period", AnalyticsPropertyValue.Text(period.wireValue))
            }
            outcome.kind?.let { put("kind", AnalyticsPropertyValue.Text(it.wireValue)) }
            if (outcome != AnalyticsPaywallChoice.STYLES && offerType != null) {
                put("offer_type", AnalyticsPropertyValue.Text(offerType.wireValue))
            }
        }
    }

    data class PurchaseStarted(
        val offerType: AnalyticsPurchaseOfferType?,
        val presentation: AnalyticsPaywallPresentation?,
        override val screen: AnalyticsSurface?,
        val kind: AnalyticsPurchaseKind,
        val period: AnalyticsSubscriptionPeriod?
    ) : AnalyticsEvent {
        constructor(offerType: AnalyticsPurchaseOfferType, presentation: AnalyticsPaywallPresentation?, screen: AnalyticsSurface?) :
            this(offerType, presentation, screen, AnalyticsPurchaseKind.SUBSCRIPTION, null)

        init {
            require(kind != AnalyticsPurchaseKind.ONE_TIME || offerType != AnalyticsPurchaseOfferType.FREE_TRIAL) {
                "A one-time purchase cannot start a free trial."
            }
        }

        override val eventName: String = "purchase_started"
        override val properties: Map<String, AnalyticsPropertyValue> = buildMap {
            if (presentation != null) putAll(presentation.attributionProperties)
            put("kind", AnalyticsPropertyValue.Text(kind.wireValue))
            period?.let { put("period", AnalyticsPropertyValue.Text(it.wireValue)) }
            if (offerType != null) put("offer_type", AnalyticsPropertyValue.Text(offerType.wireValue))
        }
    }

    data class CheckoutLaunched(
        val presentation: AnalyticsPaywallPresentation,
        override val screen: AnalyticsSurface?,
        val kind: AnalyticsPurchaseKind
    ) : AnalyticsEvent {
        override val eventName: String = "checkout_launched"
        override val properties: Map<String, AnalyticsPropertyValue> = presentation.attributionProperties +
            ("kind" to AnalyticsPropertyValue.Text(kind.wireValue))
    }

    data class PurchaseFinished(
        val outcome: AnalyticsPurchaseOutcome,
        val errorCode: AnalyticsPurchaseErrorCode?,
        val presentation: AnalyticsPaywallPresentation?,
        override val screen: AnalyticsSurface?,
        val kind: AnalyticsPurchaseKind,
        val period: AnalyticsSubscriptionPeriod?
    ) : AnalyticsEvent {
        constructor(outcome: AnalyticsPurchaseOutcome, errorCode: AnalyticsPurchaseErrorCode?,
            presentation: AnalyticsPaywallPresentation?, screen: AnalyticsSurface?) :
            this(outcome, errorCode, presentation, screen, AnalyticsPurchaseKind.SUBSCRIPTION, null)

        init {
            require((outcome == AnalyticsPurchaseOutcome.FAILED) == (errorCode != null)) {
                "purchase_finished carries an error code exactly when the outcome is failed, got $outcome with $errorCode."
            }
        }

        override val eventName: String = "purchase_finished"
        override val properties: Map<String, AnalyticsPropertyValue> = buildMap {
            put("outcome", AnalyticsPropertyValue.Text(value = outcome.wireValue))
            if (errorCode != null) {
                put("error_code", AnalyticsPropertyValue.Text(value = errorCode.wireValue))
            }
            put("kind", AnalyticsPropertyValue.Text(kind.wireValue))
            period?.let { put("period", AnalyticsPropertyValue.Text(it.wireValue)) }
            if (presentation != null) putAll(presentation.attributionProperties)
        }
    }

    /** What Google Play returned to a restore query, whether or not the server then grants access. */
    data class PurchaseRestoreFinished(
        val outcome: AnalyticsPurchaseRestoreOutcome,
        override val screen: AnalyticsSurface?
    ) : AnalyticsEvent {
        override val eventName: String = "purchase_restore_finished"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "outcome" to AnalyticsPropertyValue.Text(value = outcome.wireValue)
        )
    }

    data class SubscriptionManagementOpened(
        val destination: AnalyticsSubscriptionManagementDestination,
        override val screen: AnalyticsSurface?
    ) : AnalyticsEvent {
        override val eventName: String = "subscription_management_opened"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "destination" to AnalyticsPropertyValue.Text(value = destination.wireValue)
        )
    }

    /**
     * Voice input reached the microphone: the recorder really started, not the control being
     * tapped, so a microphone the person refuses produces [DictationFailed] and no start at all.
     * Nothing about the recording is reported here or on the failure — a transcript is content a
     * person spoke.
     *
     * `screen` is fixed for the reason [ReviewCardRevealed]'s is. The server rejects
     * `dictation_started` without a surface, and the AI chat composer is the only place this app
     * dictates from, so there is nothing for a call site to choose.
     */
    data object DictationStarted : AnalyticsEvent {
        override val eventName: String = "dictation_started"
        override val screen: AnalyticsSurface = AnalyticsSurface.AI
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    /**
     * The server allows this one to carry no surface, but it names `AI` all the same: dictation
     * exists nowhere else on this client, so the failure names the same surface its start declares.
     * Web takes the caller's route instead, because its composer opens over one.
     */
    data class DictationFailed(
        val reason: AnalyticsDictationFailureReason
    ) : AnalyticsEvent {
        override val eventName: String = "dictation_failed"
        override val screen: AnalyticsSurface = AnalyticsSurface.AI
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "reason" to AnalyticsPropertyValue.Text(value = reason.wireValue)
        )
    }

    data class SyncFailed(
        val reason: AnalyticsSyncFailureReason,
        override val screen: AnalyticsSurface? = null
    ) : AnalyticsEvent {
        override val eventName: String = "sync_failed"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "reason" to AnalyticsPropertyValue.Text(value = reason.wireValue)
        )
    }

    data class CatalogAiDeckClicked(val resultCount: Int) : AnalyticsEvent {
        override val screen: AnalyticsSurface = AnalyticsSurface.CATALOG
        override val eventName: String = "catalog_ai_deck_clicked"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "result_count" to AnalyticsPropertyValue.Count(value = resultCount)
        )
    }

    data object ImportOpened : AnalyticsEvent {
        override val eventName: String = "import_opened"
        override val screen: AnalyticsSurface = AnalyticsSurface.LIBRARY
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data class ImportSourceSelected(val source: AnalyticsImportSource) : AnalyticsEvent {
        override val eventName: String = "import_source_selected"
        override val screen: AnalyticsSurface = AnalyticsSurface.LIBRARY_IMPORT
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "source" to AnalyticsPropertyValue.Text(source.wireValue)
        )
    }

    data class ImportStarted(val source: AnalyticsImportSource, val fileCount: Int) : AnalyticsEvent {
        override val eventName: String = "import_started"
        override val screen: AnalyticsSurface = source.screen
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "source" to AnalyticsPropertyValue.Text(source.wireValue),
            "file_count" to AnalyticsPropertyValue.Count(fileCount.coerceAtLeast(0))
        )
    }

    data object ExportOpened : AnalyticsEvent {
        override val eventName: String = "export_opened"
        override val screen: AnalyticsSurface = AnalyticsSurface.LIBRARY
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data class ExportFormatSelected(val format: AnalyticsExportFormat) : AnalyticsEvent {
        override val eventName: String = "export_format_selected"
        override val screen: AnalyticsSurface = AnalyticsSurface.LIBRARY_EXPORT
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "format" to AnalyticsPropertyValue.Text(format.wireValue)
        )
    }

    data class ExportStarted(val format: AnalyticsExportFormat) : AnalyticsEvent {
        override val eventName: String = "export_started"
        override val screen: AnalyticsSurface = format.screen
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "format" to AnalyticsPropertyValue.Text(format.wireValue)
        )
    }

    data class FilePickerOpened(
        val origin: AnalyticsFileOrigin,
        val kind: AnalyticsFilePickerKind
    ) : AnalyticsEvent {
        override val eventName: String = "file_picker_opened"
        override val screen: AnalyticsSurface = origin.screen
        override val properties: Map<String, AnalyticsPropertyValue> = origin.properties +
            ("kind" to AnalyticsPropertyValue.Text(kind.wireValue))
    }

    data class FileAttached(
        val origin: AnalyticsFileOrigin,
        val format: AnalyticsAttachmentFormat,
        val sizeBytes: Long?
    ) : AnalyticsEvent {
        override val eventName: String = "file_attached"
        override val screen: AnalyticsSurface = origin.screen
        override val properties: Map<String, AnalyticsPropertyValue> = buildMap {
            putAll(origin.properties)
            put("format", AnalyticsPropertyValue.Text(format.wireValue))
            if (sizeBytes != null && sizeBytes >= 0L) {
                put("size_bytes", AnalyticsPropertyValue.Bytes(sizeBytes))
            }
        }
    }

    data class CatalogOpened(val entryPoint: AnalyticsCatalogEntryPoint) : AnalyticsEvent {
        override val eventName: String = "catalog_opened"
        override val screen: AnalyticsSurface = entryPoint.screen
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "entry_point" to AnalyticsPropertyValue.Text(entryPoint.screen.wireValue)
        )
    }

    class CatalogSearched(publicQuery: String, resultCount: Int) : AnalyticsEvent {
        override val eventName: String = "catalog_searched"
        override val screen: AnalyticsSurface = AnalyticsSurface.CATALOG
        override val properties: Map<String, AnalyticsPropertyValue> = catalogSearchProperties(publicQuery, resultCount)
    }

    data class CatalogFiltered(val resultCount: Int) : AnalyticsEvent {
        override val eventName: String = "catalog_filtered"
        override val screen: AnalyticsSurface = AnalyticsSurface.CATALOG
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "result_count" to AnalyticsPropertyValue.Count(resultCount.coerceAtLeast(0))
        )
    }

    data class CatalogSorted(val sort: AnalyticsCatalogSort, val resultCount: Int) : AnalyticsEvent {
        override val eventName: String = "catalog_sorted"
        override val screen: AnalyticsSurface = AnalyticsSurface.CATALOG
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "sort" to AnalyticsPropertyValue.Text(sort.wireValue),
            "result_count" to AnalyticsPropertyValue.Count(resultCount.coerceAtLeast(0))
        )
    }

    class CatalogDeckOpened private constructor(packageSlug: String) : AnalyticsEvent {
        override val eventName: String = "catalog_deck_opened"
        override val screen: AnalyticsSurface = AnalyticsSurface.CATALOG
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "package_slug" to AnalyticsPropertyValue.Text(packageSlug)
        )

        companion object {
            fun create(packageSlug: String): CatalogDeckOpened? {
                if (!analyticsCatalogSlugPattern.matches(packageSlug)) return null
                return CatalogDeckOpened(packageSlug)
            }
        }
    }

    class CatalogDeckInstallStarted private constructor(
        packageSlug: String,
        packageVersionId: String
    ) : AnalyticsEvent {
        override val eventName: String = "catalog_deck_install_started"
        override val screen: AnalyticsSurface = AnalyticsSurface.CATALOG_DECK
        override val properties: Map<String, AnalyticsPropertyValue> = buildMap {
            put("package_slug", AnalyticsPropertyValue.Text(packageSlug))
            if (analyticsCatalogVersionIdPattern.matches(packageVersionId)) {
                put("package_version_id", AnalyticsPropertyValue.Text(packageVersionId))
            }
        }

        companion object {
            fun create(packageSlug: String, packageVersionId: String): CatalogDeckInstallStarted? {
                if (!analyticsCatalogSlugPattern.matches(packageSlug)) return null
                return CatalogDeckInstallStarted(packageSlug, packageVersionId)
            }
        }
    }

    class CatalogInstallFailed private constructor(
        packageVersionId: String,
        stage: AnalyticsCatalogInstallStage,
        reason: AnalyticsCatalogInstallFailureReason
    ) : AnalyticsEvent {
        override val eventName: String = "catalog_install_failed"
        override val screen: AnalyticsSurface = AnalyticsSurface.CATALOG_DECK
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "package_version_id" to AnalyticsPropertyValue.Text(packageVersionId),
            "stage" to AnalyticsPropertyValue.Text(stage.wireValue),
            "reason" to AnalyticsPropertyValue.Text(reason.wireValue)
        )

        companion object {
            fun create(
                packageVersionId: String,
                stage: AnalyticsCatalogInstallStage,
                reason: AnalyticsCatalogInstallFailureReason
            ): CatalogInstallFailed? {
                if (!analyticsCatalogVersionIdPattern.matches(packageVersionId)) return null
                return CatalogInstallFailed(packageVersionId, stage, reason)
            }
        }
    }

    data class LibrarySearched(val queryLength: Int, val resultCount: Int) : AnalyticsEvent {
        override val eventName: String = "library_searched"
        override val screen: AnalyticsSurface = AnalyticsSurface.CARDS
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "query_length" to AnalyticsPropertyValue.Count(queryLength.coerceAtLeast(0)),
            "result_count" to AnalyticsPropertyValue.Count(resultCount.coerceAtLeast(0))
        )
    }

    data object LibraryFiltered : AnalyticsEvent {
        override val eventName: String = "library_filtered"
        override val screen: AnalyticsSurface = AnalyticsSurface.CARDS
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data object LibrarySorted : AnalyticsEvent {
        override val eventName: String = "library_sorted"
        override val screen: AnalyticsSurface = AnalyticsSurface.CARDS
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data class ReviewFilterSelected(
        val kind: AnalyticsReviewFilterKind,
        override val screen: AnalyticsSurface
    ) : AnalyticsEvent {
        override val eventName: String = "review_filter_selected"
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "kind" to AnalyticsPropertyValue.Text(kind.wireValue)
        )
    }

    data object ReviewUndoRequested : AnalyticsEvent {
        override val eventName: String = "review_undo_requested"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data class ReviewSpeechRequested(val side: AnalyticsReviewSpeechSide) : AnalyticsEvent {
        override val eventName: String = "review_speech_requested"
        override val screen: AnalyticsSurface = AnalyticsSurface.REVIEW
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "side" to AnalyticsPropertyValue.Text(side.wireValue)
        )
    }

    data object DeckReviewRequested : AnalyticsEvent {
        override val eventName: String = "deck_review_requested"
        override val screen: AnalyticsSurface = AnalyticsSurface.DECK_DETAIL
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data class ReviewCardAiRequested(override val screen: AnalyticsSurface) : AnalyticsEvent {
        override val eventName: String = "review_card_ai_requested"
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data object ChatReviewRequested : AnalyticsEvent {
        override val eventName: String = "chat_review_requested"
        override val screen: AnalyticsSurface = AnalyticsSurface.AI
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data class ChatSuggestionsShown(val count: Int) : AnalyticsEvent {
        override val eventName: String = "chat_suggestions_shown"
        override val screen: AnalyticsSurface = AnalyticsSurface.AI
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "count" to AnalyticsPropertyValue.Count(count.coerceAtLeast(0))
        )
    }

    data class ChatSuggestionSelected(val index: Int) : AnalyticsEvent {
        override val eventName: String = "chat_suggestion_selected"
        override val screen: AnalyticsSurface = AnalyticsSurface.AI
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "index" to AnalyticsPropertyValue.Count(index.coerceAtLeast(0))
        )
    }

    data class AiConsentShown(override val screen: AnalyticsSurface) : AnalyticsEvent {
        override val eventName: String = "ai_consent_shown"
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data object ChatNewRequested : AnalyticsEvent {
        override val eventName: String = "chat_new_requested"
        override val screen: AnalyticsSurface = AnalyticsSurface.AI
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data object ChatHistoryOpened : AnalyticsEvent {
        override val eventName: String = "chat_history_opened"
        override val screen: AnalyticsSurface = AnalyticsSurface.AI
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data object ChatSwitched : AnalyticsEvent {
        override val eventName: String = "chat_switched"
        override val screen: AnalyticsSurface = AnalyticsSurface.AI
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data object ChatStopRequested : AnalyticsEvent {
        override val eventName: String = "chat_stop_requested"
        override val screen: AnalyticsSurface = AnalyticsSurface.AI
        override val properties: Map<String, AnalyticsPropertyValue> = emptyMap()
    }

    data class AnalyticsEventsDropped(
        val reason: AnalyticsDroppedReason,
        val count: Int,
        override val screen: AnalyticsSurface? = null
    ) : AnalyticsEvent {
        override val eventName: String = analyticsEventsDroppedEventName
        override val properties: Map<String, AnalyticsPropertyValue> = mapOf(
            "reason" to AnalyticsPropertyValue.Text(value = reason.wireValue),
            "count" to AnalyticsPropertyValue.Count(value = nonNegativeAnalyticsCount(value = count.toLong()))
        )
    }
}

/**
 * The server rejects negatives and anything outside the integer range, and a rejected event is
 * reported back only as the generic `invalid_event`. Clamping here keeps a bad caller-side count
 * from silently costing the event.
 */
private fun nonNegativeAnalyticsCount(value: Long): Int {
    return value.coerceIn(0L, Int.MAX_VALUE.toLong()).toInt()
}


enum class FirstReviewOnboardingSource(val wireValue: String, val screen: AnalyticsSurface) {
    REVIEW("review", AnalyticsSurface.REVIEW),
    SETTINGS("settings", AnalyticsSurface.SETTINGS_FIRST_REVIEW_ONBOARDING)
}
