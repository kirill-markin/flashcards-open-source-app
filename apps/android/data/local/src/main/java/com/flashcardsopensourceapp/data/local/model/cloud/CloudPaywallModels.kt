package com.flashcardsopensourceapp.data.local.model.cloud

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.util.UUID
import org.json.JSONObject

data class CloudPaywallState(
    val introShownAt: Instant?,
    val introLocalDate: LocalDate?,
    val introTimeZone: String?,
    val followUpShownAt: Instant?,
    val lastShownAt: Instant?,
    val periodicShownAt: Instant?,
    val chatResultShownAt: Instant?,
    val appOpenShownAt: Instant?
)

val emptyCloudPaywallState = CloudPaywallState(null, null, null, null, null, null, null, null)

enum class CloudPaywallTrigger(val wireValue: String) {
    INITIAL("initial"), DAY3("day3"), WEEKLY("weekly"), APP_OPEN("app_open"), CHAT_RESULT("chat_result")
}

sealed interface CloudPaywallClaim {
    val presentationId: String
    val hasSystemPrompt: Boolean

    data class AppOpen(
        override val presentationId: String,
        override val hasSystemPrompt: Boolean,
        val hasCurrentChatResult: Boolean,
        val timeZone: String,
        val previousReviewDays: List<LocalDate>,
        val localAppOpenShownAt: Instant?,
        val localLastShownAt: Instant?
    ) : CloudPaywallClaim

    data class ChatResult(
        override val presentationId: String,
        override val hasSystemPrompt: Boolean,
        val createdCardCount: Int
    ) : CloudPaywallClaim
}

data class CloudPaywallImpression(
    val presentationId: String,
    val shownAt: Instant,
    val localDate: LocalDate,
    val timeZone: String,
    val reviewTrigger: CloudPaywallTrigger?
) {
    // A chat hint and its explicit price share a presentation, but each must reach the server.
    val key get() = presentationId to reviewTrigger

    fun toJson(): JSONObject = JSONObject()
        .put("presentationId", presentationId)
        .put("shownAt", shownAt.toString())
        .put("localDate", localDate.toString())
        .put("timeZone", timeZone)
        .put("reviewTrigger", reviewTrigger?.wireValue ?: JSONObject.NULL)
}

fun parseCloudPaywallState(json: JSONObject): CloudPaywallState {
    val intro = json.nullablePaywallString("introShownAt")?.let(Instant::parse)
    val date = json.nullablePaywallString("introLocalDate")?.let(::parsePaywallDate)
    val zone = json.nullablePaywallString("introTimeZone")?.also(::requirePaywallZone)
    val followUp = json.nullablePaywallString("followUpShownAt")?.let(Instant::parse)
    val last = json.nullablePaywallString("lastShownAt")?.let(Instant::parse)
    val periodic = json.nullablePaywallString("periodicShownAt")?.let(Instant::parse)
    val chatResult = json.nullablePaywallString("chatResultShownAt")?.let(Instant::parse)
    val appOpen = json.nullablePaywallString("appOpenShownAt")?.let(Instant::parse)
    require((intro == null && date == null && zone == null) || (intro != null && date != null && zone != null)) {
        "Paywall state must include all three intro fields together."
    }
    require(intro == null || intro.atZone(ZoneId.of(requireNotNull(zone))).toLocalDate() == date) {
        "Paywall intro local date does not match its instant and timezone."
    }
    require(listOfNotNull(intro, followUp, periodic, chatResult, appOpen).all { last != null && it <= last }) {
        "Paywall lastShownAt must cover every impression."
    }
    return CloudPaywallState(intro, date, zone, followUp, last, periodic, chatResult, appOpen)
}

fun parseCloudPaywallImpression(json: JSONObject): CloudPaywallImpression {
    val id = json.requiredPaywallString("presentationId")
    require(UUID.fromString(id).toString() == id) { "Invalid paywall presentation UUID." }
    val shownAt = Instant.parse(json.requiredPaywallString("shownAt"))
    val date = parsePaywallDate(json.requiredPaywallString("localDate"))
    val zone = json.requiredPaywallString("timeZone").also(::requirePaywallZone)
    require(shownAt.atZone(ZoneId.of(zone)).toLocalDate() == date) {
        "Paywall local date does not match its instant and timezone."
    }
    val trigger = json.nullablePaywallString("reviewTrigger")?.let { value ->
        requireNotNull(CloudPaywallTrigger.entries.find { it.wireValue == value }) {
            "Invalid review paywall trigger: $value."
        }
    }
    return CloudPaywallImpression(id, shownAt, date, zone, trigger)
}

fun CloudPaywallState.toJson(): JSONObject = JSONObject()
    .put("introShownAt", introShownAt?.toString() ?: JSONObject.NULL)
    .put("introLocalDate", introLocalDate?.toString() ?: JSONObject.NULL)
    .put("introTimeZone", introTimeZone ?: JSONObject.NULL)
    .put("followUpShownAt", followUpShownAt?.toString() ?: JSONObject.NULL)
    .put("lastShownAt", lastShownAt?.toString() ?: JSONObject.NULL)
    .put("periodicShownAt", periodicShownAt?.toString() ?: JSONObject.NULL)
    .put("chatResultShownAt", chatResultShownAt?.toString() ?: JSONObject.NULL)
    .put("appOpenShownAt", appOpenShownAt?.toString() ?: JSONObject.NULL)

fun mergeCloudPaywallState(first: CloudPaywallState, second: CloudPaywallState): CloudPaywallState {
    val intro = listOf(first, second).filter { it.introShownAt != null }.minByOrNull { it.introShownAt!! }
    return CloudPaywallState(
        intro?.introShownAt,
        intro?.introLocalDate,
        intro?.introTimeZone,
        listOfNotNull(first.followUpShownAt, second.followUpShownAt).minOrNull(),
        listOfNotNull(first.lastShownAt, second.lastShownAt).maxOrNull(),
        listOfNotNull(first.periodicShownAt, second.periodicShownAt).maxOrNull(),
        listOfNotNull(first.chatResultShownAt, second.chatResultShownAt).maxOrNull(),
        listOfNotNull(first.appOpenShownAt, second.appOpenShownAt).maxOrNull()
    )
}

fun applyCloudPaywallImpression(state: CloudPaywallState, impression: CloudPaywallImpression): CloudPaywallState {
    val isIntro = impression.reviewTrigger == CloudPaywallTrigger.INITIAL
    return mergeCloudPaywallState(state, CloudPaywallState(
        if (isIntro) impression.shownAt else null,
        if (isIntro) impression.localDate else null,
        if (isIntro) impression.timeZone else null,
        if (impression.reviewTrigger == CloudPaywallTrigger.DAY3) impression.shownAt else null,
        impression.shownAt,
        if (impression.reviewTrigger == CloudPaywallTrigger.WEEKLY) impression.shownAt else null,
        if (impression.reviewTrigger == CloudPaywallTrigger.CHAT_RESULT) impression.shownAt else null,
        if (impression.reviewTrigger == CloudPaywallTrigger.APP_OPEN) impression.shownAt else null
    ))
}

private fun JSONObject.nullablePaywallString(key: String): String? {
    require(has(key)) { "Paywall response is missing $key." }
    return if (isNull(key)) null else requiredPaywallString(key)
}

private fun JSONObject.requiredPaywallString(key: String): String {
    val value = get(key)
    require(value is String && value.isNotBlank()) { "Paywall $key must be a nonempty string." }
    return value
}

private fun parsePaywallDate(value: String): LocalDate {
    val date = LocalDate.parse(value)
    require(date.toString() == value && value.length == 10) { "Paywall date must use YYYY-MM-DD." }
    return date
}

private fun requirePaywallZone(value: String) {
    require(value in ZoneId.getAvailableZoneIds()) { "Paywall timezone must be an IANA zone." }
}
