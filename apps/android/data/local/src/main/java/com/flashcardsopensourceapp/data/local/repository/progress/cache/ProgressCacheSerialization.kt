package com.flashcardsopensourceapp.data.local.repository.progress.cache

import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.remote.progress.parseCloudProgressInsights
import com.flashcardsopensourceapp.data.local.cloud.remote.progress.parseProgressPractice
import com.flashcardsopensourceapp.data.local.cloud.remote.progress.serializeCloudProgressInsights
import com.flashcardsopensourceapp.data.local.cloud.sync.reviewScopeMarker
import com.flashcardsopensourceapp.data.local.cloud.wire.parseCloudProgressLeaderboard
import com.flashcardsopensourceapp.data.local.cloud.wire.parseCloudProgressStreakLeaderboard
import com.flashcardsopensourceapp.data.local.cloud.wire.serializeCloudProgressLeaderboard
import com.flashcardsopensourceapp.data.local.cloud.wire.serializeCloudProgressStreakLeaderboard
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.ProgressLeaderboardCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressReviewScheduleCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressSeriesCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressStreakLeaderboardCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.ProgressSummaryCacheEntity
import com.flashcardsopensourceapp.data.local.model.progress.CloudDailyReviewPoint
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressLeaderboard
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressLeaderboardWindow
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressReviewSchedule
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressReviewScheduleBucket
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSeries
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakDay
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakDayState
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakFreeze
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakLeaderboard
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSummary
import com.flashcardsopensourceapp.data.local.model.progress.ProgressLeaderboardScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressLeaderboardWindowKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticeIdentity
import com.flashcardsopensourceapp.data.local.model.progress.ProgressPracticePayload
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewHistoryWatermark
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleBucketKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressStreakLeaderboardScopeKey
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.ProgressObservedInputs
import com.flashcardsopensourceapp.data.local.repository.progress.inputs.matchesProgressPracticeIdentity
import com.flashcardsopensourceapp.data.local.repository.progress.runtime.logProgressRepositoryWarning
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.createInclusiveLocalDateRange
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.parseLocalDate
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.serializeProgressReviewScheduleScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.serializeProgressReviewScheduleServerCacheKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.serializeProgressSeriesScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.serializeProgressSummaryScopeKey
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.validateProgressReviewScheduleBuckets
import com.flashcardsopensourceapp.data.local.repository.progress.snapshots.validateProgressReviewScheduleCacheTimeZone
import org.json.JSONArray
import org.json.JSONObject

internal fun CloudProgressSummary.toCacheEntity(
    scopeKey: ProgressSummaryScopeKey,
    updatedAtMillis: Long
): ProgressSummaryCacheEntity = toCacheEntity(scopeKey, updatedAtMillis, null)

internal fun CloudProgressSummary.toCacheEntity(
    scopeKey: ProgressSummaryScopeKey,
    updatedAtMillis: Long,
    identity: ProgressPracticeIdentity?
): ProgressSummaryCacheEntity {
    return ProgressSummaryCacheEntity(
        scopeKey = serializeProgressSummaryScopeKey(scopeKey = scopeKey),
        scopeId = scopeKey.scopeId,
        timeZone = scopeKey.timeZone,
        generatedAt = null,
        reviewHistoryWatermarksJson = serializeProgressHistory(reviewHistoryWatermarks, practice, identity),
        currentStreakDays = currentStreakDays,
        longestStreakDays = longestStreakDays,
        hasReviewedToday = hasReviewedToday,
        lastReviewedOn = lastReviewedOn,
        activeReviewDays = activeReviewDays,
        streakFreezeAvailableCredits = streakFreeze.availableCredits,
        streakFreezeCapacity = streakFreeze.capacity,
        streakFreezeBalanceUnits = streakFreeze.balanceUnits,
        streakFreezeUnitsPerCredit = streakFreeze.unitsPerCredit,
        streakFreezeEarnedUnitsPerStreakDay = streakFreeze.earnedUnitsPerStreakDay,
        streakFreezeNextCreditProgressUnits = streakFreeze.nextCreditProgressUnits,
        streakFreezeNextCreditRequiredUnits = streakFreeze.nextCreditRequiredUnits,
        insightsJson = insights?.let { cachedInsights ->
            serializeCloudProgressInsights(insights = cachedInsights).toString()
        },
        updatedAtMillis = updatedAtMillis
    )
}

internal fun CloudProgressSeries.toCacheEntity(
    scopeKey: ProgressSeriesScopeKey,
    updatedAtMillis: Long
): ProgressSeriesCacheEntity = toCacheEntity(scopeKey, updatedAtMillis, null)

internal fun CloudProgressSeries.toCacheEntity(
    scopeKey: ProgressSeriesScopeKey,
    updatedAtMillis: Long,
    identity: ProgressPracticeIdentity?
): ProgressSeriesCacheEntity {
    return ProgressSeriesCacheEntity(
        scopeKey = serializeProgressSeriesScopeKey(scopeKey = scopeKey),
        scopeId = scopeKey.scopeId,
        timeZone = timeZone,
        fromLocalDate = from,
        toLocalDate = to,
        generatedAt = generatedAt,
        reviewHistoryWatermarksJson = serializeProgressHistory(reviewHistoryWatermarks, practice, identity),
        dailyReviewsJson = JSONArray().apply {
            dailyReviews.forEach { point ->
                put(
                    JSONObject()
                        .put("date", point.date)
                        .put("reviewCount", point.reviewCount)
                        .put("againCount", point.againCount)
                        .put("hardCount", point.hardCount)
                        .put("goodCount", point.goodCount)
                        .put("easyCount", point.easyCount)
                )
            }
        }.toString(),
        streakDaysJson = serializeProgressStreakDays(streakDays = streakDays),
        updatedAtMillis = updatedAtMillis
    )
}

internal fun CloudProgressReviewSchedule.toCacheEntity(
    scopeKey: ProgressReviewScheduleScopeKey,
    updatedAtMillis: Long
): ProgressReviewScheduleCacheEntity {
    return ProgressReviewScheduleCacheEntity(
        scopeKey = serializeProgressReviewScheduleServerCacheKey(scopeKey = scopeKey),
        scopeId = scopeKey.scopeId,
        timeZone = timeZone,
        referenceLocalDate = scopeKey.referenceLocalDate,
        generatedAt = generatedAt,
        reviewHistoryWatermarksJson = serializeProgressReviewHistoryWatermarks(
            watermarks = reviewHistoryWatermarks
        ),
        totalCards = totalCards,
        bucketsJson = JSONArray().apply {
            buckets.forEach { bucket ->
                put(
                    JSONObject()
                        .put("key", bucket.key.wireKey)
                        .put("count", bucket.count)
                )
            }
        }.toString(),
        updatedAtMillis = updatedAtMillis
    )
}

internal fun CloudProgressLeaderboard.toCacheEntity(
    scopeKey: ProgressLeaderboardScopeKey,
    updatedAtMillis: Long
): ProgressLeaderboardCacheEntity {
    return toCacheEntity(scopeKey, updatedAtMillis, null, emptySet(), emptyMap())
}

internal fun CloudProgressLeaderboard.toCacheEntity(
    scopeKey: ProgressLeaderboardScopeKey,
    updatedAtMillis: Long,
    previous: ProgressLeaderboardCachedPayload?,
    undispatched: Set<String>,
    strongest: Map<ProgressLeaderboardWindowKey, ProgressRankingTotal>
): ProgressLeaderboardCacheEntity {
    val payload = serializeCloudProgressLeaderboard(leaderboard = this)
    val exclusions = JSONObject()
    val earlier = JSONObject()
    for (window in windows) {
        val key = window.windowKey
        val old = previous?.leaderboard?.takeIf { it.metric.metricVersion == metric.metricVersion }
            ?.windows?.singleOrNull { it.windowKey == key && it.viewer.publicProfileId == window.viewer.publicProfileId }
        // The server can replace an hourly snapshot in place. A first dispatch
        // after this exact generation proves exclusion even after the ACK.
        val sameGeneration = old != null && old.snapshotId == window.snapshotId &&
            old.snapshotGeneratedAt == window.snapshotGeneratedAt && old.asOfServerHour == window.asOfServerHour &&
            old.viewer.qualifiedReviewCount == window.viewer.qualifiedReviewCount
        val ids = buildSet {
            if (sameGeneration) addAll(previous.excludedIds[key].orEmpty())
            for (id in undispatched) {
                if (size >= maxRankingExclusions) break
                add(id)
            }
        }
        if (ids.isNotEmpty()) exclusions.put(key.wireKey, JSONArray(ids))

        if (old == null) continue
        val prior = previous.earlier[key].orEmpty()
        // Keep the immediate predecessor and the strongest independent evidence.
        val retained = if (sameGeneration) prior else {
            val best = strongest[key]?.takeIf { it in prior }
            listOfNotNull(previous.total(old), best).distinct()
        }
        if (retained.isNotEmpty()) earlier.put(key.wireKey, JSONArray(retained.map { total ->
            JSONObject().put("cutoff", total.cutoff).put("count", total.count)
                .put("excludedReviewIds", JSONArray(total.excludedIds))
        }))
    }
    if (exclusions.length() > 0) payload.put("excludedReviewIds", exclusions)
    if (earlier.length() > 0) payload.put("earlierTotals", earlier)
    return ProgressLeaderboardCacheEntity(
        scopeKey = serializeProgressLeaderboardScopeKey(scopeKey = scopeKey),
        scopeId = scopeKey.scopeId,
        payloadJson = payload.toString(),
        updatedAtMillis = updatedAtMillis
    )
}

internal fun CloudProgressStreakLeaderboard.toCacheEntity(
    scopeKey: ProgressStreakLeaderboardScopeKey,
    updatedAtMillis: Long
): ProgressStreakLeaderboardCacheEntity {
    return ProgressStreakLeaderboardCacheEntity(
        scopeKey = serializeProgressStreakLeaderboardScopeKey(scopeKey = scopeKey),
        scopeId = scopeKey.scopeId,
        payloadJson = serializeCloudProgressStreakLeaderboard(leaderboard = this).toString(),
        updatedAtMillis = updatedAtMillis
    )
}

internal fun serializeProgressLeaderboardScopeKey(
    scopeKey: ProgressLeaderboardScopeKey
): String {
    return scopeKey.scopeId
}

internal fun serializeProgressStreakLeaderboardScopeKey(
    scopeKey: ProgressStreakLeaderboardScopeKey
): String {
    return scopeKey.scopeId
}

internal fun findProgressLeaderboardServerBase(
    leaderboardCaches: List<ProgressLeaderboardCacheEntity>,
    scopeKey: ProgressLeaderboardScopeKey
): ProgressLeaderboardCachedPayload? {
    return leaderboardCaches.asSequence()
        .filter { entry -> entry.scopeId == scopeKey.scopeId }
        .firstNotNullOfOrNull { it.leaderboardPayload() }
}

// Excess offline writes can safely remain uncertain. Keep the Room row bounded across retries.
internal const val maxRankingExclusions = 1024

internal data class ProgressRankingTotal(val cutoff: String, val count: Int, val excludedIds: Set<String>)

internal data class ProgressLeaderboardCachedPayload(
    val leaderboard: CloudProgressLeaderboard,
    val updatedAtMillis: Long,
    val excludedIds: Map<ProgressLeaderboardWindowKey, Set<String>>,
    val earlier: Map<ProgressLeaderboardWindowKey, List<ProgressRankingTotal>>
) {
    fun total(window: CloudProgressLeaderboardWindow): ProgressRankingTotal =
        ProgressRankingTotal(window.asOfServerHour, window.viewer.qualifiedReviewCount, excludedIds[window.windowKey].orEmpty())
}

internal fun findProgressStreakLeaderboardServerBase(
    leaderboardCaches: List<ProgressStreakLeaderboardCacheEntity>,
    scopeKey: ProgressStreakLeaderboardScopeKey
): ProgressStreakLeaderboardCachedPayload? {
    return leaderboardCaches.asSequence()
        .filter { entry -> entry.scopeId == scopeKey.scopeId }
        .mapNotNull { entry ->
            entry.toCloudProgressStreakLeaderboardOrNull()?.let { leaderboard ->
                ProgressStreakLeaderboardCachedPayload(
                    leaderboard = leaderboard,
                    updatedAtMillis = entry.updatedAtMillis
                )
            }
        }
        .firstOrNull()
}

internal data class ProgressStreakLeaderboardCachedPayload(
    val leaderboard: CloudProgressStreakLeaderboard,
    val updatedAtMillis: Long
)

internal fun CloudProgressStreakLeaderboard.Ready.generationKey(): String =
    listOf(metric.metricVersion, snapshotId, snapshotGeneratedAt, asOfUtcDate, viewer.publicProfileId, viewer.streakDays.toString())
        .joinToString("|")

// A personal request that started with this ranking already in hand can supersede
// it even when the response has already incorporated Undo and no overlay remains.
internal fun ProgressObservedInputs.recordObservedStreak(history: String, scopeId: String): String {
    val ranking = findProgressStreakLeaderboardServerBase(streakLeaderboardCaches, ProgressStreakLeaderboardScopeKey(scopeId))
        ?.leaderboard as? CloudProgressStreakLeaderboard.Ready ?: return history
    return JSONObject(history).put("observedStreak", ranking.generationKey()).toString()
}

internal fun observedStreak(history: String): String? =
    if (isLegacyProgressHistory(history)) null else JSONObject(history).opt("observedStreak") as? String

internal fun ProgressLeaderboardCacheEntity.toCloudProgressLeaderboardOrNull(): CloudProgressLeaderboard? =
    leaderboardPayload()?.leaderboard

private fun JSONArray?.rankingExclusions(): Set<String> {
    if (this == null) return emptySet()
    return buildSet {
        for (index in 0 until minOf(length(), maxRankingExclusions)) add(getString(index))
    }
}

internal fun ProgressLeaderboardCacheEntity.leaderboardPayload(): ProgressLeaderboardCachedPayload? {
    return runCatching {
        val payload = JSONObject(payloadJson)
        val leaderboard = parseCloudProgressLeaderboard(payload, "progressLeaderboardCache")
        val exclusions = payload.optJSONObject("excludedReviewIds")
        val ids = leaderboard.windows.associate { window ->
            window.windowKey to exclusions?.optJSONArray(window.windowKey.wireKey).rankingExclusions()
        }
        val earlier = buildMap {
            val totals = payload.optJSONObject("earlierTotals")
            for (window in leaderboard.windows) {
                val rows = totals?.optJSONArray(window.windowKey.wireKey) ?: continue
                put(window.windowKey, List(minOf(2, rows.length())) { index ->
                    val total = rows.getJSONObject(index)
                    ProgressRankingTotal(total.getString("cutoff"), total.getInt("count"),
                        total.optJSONArray("excludedReviewIds").rankingExclusions())
                })
            }
        }
        ProgressLeaderboardCachedPayload(leaderboard, updatedAtMillis, ids, earlier)
    }.getOrElse { error ->
        logProgressRepositoryWarning(
            event = "progress_leaderboard_cache_skipped",
            fields = listOf(
                "scopeKey" to scopeKey,
                "scopeId" to scopeId
            ),
            error = error
        )
        null
    }
}

internal fun ProgressStreakLeaderboardCacheEntity.toCloudProgressStreakLeaderboardOrNull(): CloudProgressStreakLeaderboard? {
    return runCatching {
        parseCloudProgressStreakLeaderboard(
            payload = JSONObject(payloadJson),
            fieldPath = "progressStreakLeaderboardCache"
        )
    }.getOrElse { error ->
        logProgressRepositoryWarning(
            event = "progress_streak_leaderboard_cache_skipped",
            fields = listOf(
                "scopeKey" to scopeKey,
                "scopeId" to scopeId
            ),
            error = error
        )
        null
    }
}

internal fun findProgressReviewScheduleServerBase(
    reviewScheduleCaches: List<ProgressReviewScheduleCacheEntity>,
    scopeKey: ProgressReviewScheduleScopeKey
): CloudProgressReviewSchedule? {
    return reviewScheduleCaches.asSequence()
        .filter { entry ->
            isProgressReviewScheduleServerCacheCandidate(
                cacheEntry = entry,
                scopeKey = scopeKey
            )
        }
        .mapNotNull { cacheEntry ->
            runCatching {
                validateProgressReviewScheduleCacheIdentity(
                    cacheEntry = cacheEntry,
                    scopeKey = scopeKey
                )
                cacheEntry.toCloudProgressReviewScheduleOrNull()
            }.getOrElse { error ->
                logProgressRepositoryWarning(
                    event = "progress_review_schedule_cache_skipped",
                    fields = listOf(
                        "scopeKey" to cacheEntry.scopeKey,
                        "scopeId" to cacheEntry.scopeId,
                        "expectedScopeId" to scopeKey.scopeId,
                        "timeZone" to cacheEntry.timeZone,
                        "expectedTimeZone" to scopeKey.timeZone,
                        "referenceLocalDate" to cacheEntry.referenceLocalDate,
                        "expectedReferenceLocalDate" to scopeKey.referenceLocalDate
                    ),
                    error = error
                )
                null
            }
        }
        .firstOrNull()
}

private fun isProgressReviewScheduleServerCacheCandidate(
    cacheEntry: ProgressReviewScheduleCacheEntity,
    scopeKey: ProgressReviewScheduleScopeKey
): Boolean {
    return cacheEntry.scopeKey == serializeProgressReviewScheduleServerCacheKey(scopeKey = scopeKey) ||
        cacheEntry.scopeKey == serializeProgressReviewScheduleScopeKey(scopeKey = scopeKey) ||
        (
            cacheEntry.scopeId == scopeKey.scopeId &&
                cacheEntry.timeZone == scopeKey.timeZone &&
                cacheEntry.referenceLocalDate == scopeKey.referenceLocalDate
        )
}

private fun validateProgressReviewScheduleCacheIdentity(
    cacheEntry: ProgressReviewScheduleCacheEntity,
    scopeKey: ProgressReviewScheduleScopeKey
) {
    if (cacheEntry.scopeId != scopeKey.scopeId) {
        throw IllegalArgumentException(
            "Cached progress review schedule scopeId '${cacheEntry.scopeId}' did not match requested scopeId " +
                "'${scopeKey.scopeId}' for scope '${serializeProgressReviewScheduleScopeKey(scopeKey = scopeKey)}'."
        )
    }
    validateProgressReviewScheduleCacheTimeZone(
        cacheTimeZone = cacheEntry.timeZone,
        scopeKey = scopeKey
    )
    if (cacheEntry.referenceLocalDate != scopeKey.referenceLocalDate) {
        throw IllegalArgumentException(
            "Cached progress review schedule referenceLocalDate '${cacheEntry.referenceLocalDate}' did not match " +
                "requested referenceLocalDate '${scopeKey.referenceLocalDate}' for scope " +
                "'${serializeProgressReviewScheduleScopeKey(scopeKey = scopeKey)}'."
        )
    }
}

internal fun ProgressSummaryCacheEntity.toCloudProgressSummaryOrNull(): CloudProgressSummary? =
    toCloudProgressSummaryOrNull(null)

internal fun ProgressSummaryCacheEntity.toCloudProgressSummaryOrNull(identity: ProgressPracticeIdentity?): CloudProgressSummary? {
    return runCatching {
        lastReviewedOn?.let { cachedLastReviewedOn ->
            parseLocalDate(rawDate = cachedLastReviewedOn)
        }
        val history = parseProgressHistory(reviewHistoryWatermarksJson, identity) ?: return null
        CloudProgressSummary(
            currentStreakDays = requireNonNegativeProgressCacheInt(
                value = currentStreakDays,
                fieldPath = "progressSummaryCache.currentStreakDays"
            ),
            longestStreakDays = requireNonNegativeProgressCacheInt(
                value = longestStreakDays,
                fieldPath = "progressSummaryCache.longestStreakDays"
            ),
            hasReviewedToday = hasReviewedToday,
            lastReviewedOn = lastReviewedOn,
            activeReviewDays = requireNonNegativeProgressCacheInt(
                value = activeReviewDays,
                fieldPath = "progressSummaryCache.activeReviewDays"
            ),
            streakFreeze = CloudProgressStreakFreeze(
                availableCredits = requireNonNegativeProgressCacheInt(
                    value = streakFreezeAvailableCredits,
                    fieldPath = "progressSummaryCache.streakFreezeAvailableCredits"
                ),
                capacity = requireNonNegativeProgressCacheInt(
                    value = streakFreezeCapacity,
                    fieldPath = "progressSummaryCache.streakFreezeCapacity"
                ),
                balanceUnits = requireNonNegativeProgressCacheInt(
                    value = streakFreezeBalanceUnits,
                    fieldPath = "progressSummaryCache.streakFreezeBalanceUnits"
                ),
                unitsPerCredit = requirePositiveProgressCacheInt(
                    value = streakFreezeUnitsPerCredit,
                    fieldPath = "progressSummaryCache.streakFreezeUnitsPerCredit"
                ),
                earnedUnitsPerStreakDay = requireNonNegativeProgressCacheInt(
                    value = streakFreezeEarnedUnitsPerStreakDay,
                    fieldPath = "progressSummaryCache.streakFreezeEarnedUnitsPerStreakDay"
                ),
                nextCreditProgressUnits = requireNonNegativeProgressCacheInt(
                    value = streakFreezeNextCreditProgressUnits,
                    fieldPath = "progressSummaryCache.streakFreezeNextCreditProgressUnits"
                ),
                nextCreditRequiredUnits = requirePositiveProgressCacheInt(
                    value = streakFreezeNextCreditRequiredUnits,
                    fieldPath = "progressSummaryCache.streakFreezeNextCreditRequiredUnits"
                )
            ),
            reviewHistoryWatermarks = history.reviews,
            practice = history.practice,
            insights = insightsJson?.let { rawJson ->
                parseCloudProgressInsights(payload = JSONObject(rawJson), fieldPath = "progressSummaryCache.insights")
            }
        )
    }.getOrElse { error ->
        logProgressRepositoryWarning(
            event = "progress_summary_cache_skipped",
            fields = listOf(
                "scopeKey" to scopeKey,
                "timeZone" to timeZone,
                "lastReviewedOn" to lastReviewedOn
            ),
            error = error
        )
        null
    }
}

internal fun ProgressReviewScheduleCacheEntity.toCloudProgressReviewScheduleOrNull(): CloudProgressReviewSchedule? {
    return runCatching {
        parseLocalDate(rawDate = referenceLocalDate)
        val bucketsArray = JSONArray(bucketsJson)
        val buckets = buildList {
            for (index in 0 until bucketsArray.length()) {
                val bucket = bucketsArray.getJSONObject(index)
                add(
                    CloudProgressReviewScheduleBucket(
                        key = ProgressReviewScheduleBucketKey.fromWireKey(
                            wireKey = bucket.getString("key")
                        ),
                        count = bucket.getInt("count")
                    )
                )
            }
        }
        validateProgressReviewScheduleBuckets(
            buckets = buckets,
            totalCards = totalCards
        )
        val reviewHistoryWatermarks = parseProgressReviewHistoryWatermarks(
            rawJson = reviewHistoryWatermarksJson
        )
        CloudProgressReviewSchedule(
            timeZone = timeZone,
            generatedAt = generatedAt,
            reviewHistoryWatermarks = reviewHistoryWatermarks,
            totalCards = totalCards,
            buckets = buckets
        )
    }.getOrElse { error ->
        logProgressRepositoryWarning(
            event = "progress_review_schedule_cache_skipped",
            fields = listOf(
                "scopeKey" to scopeKey,
                "timeZone" to timeZone,
                "referenceLocalDate" to referenceLocalDate
            ),
            error = error
        )
        null
    }
}

internal fun ProgressSeriesCacheEntity.toCloudProgressSeriesOrNull(): CloudProgressSeries? =
    toCloudProgressSeriesOrNull(null)

internal fun ProgressSeriesCacheEntity.toCloudProgressSeriesOrNull(identity: ProgressPracticeIdentity?): CloudProgressSeries? {
    return runCatching {
        val history = parseProgressHistory(reviewHistoryWatermarksJson, identity) ?: return null
        val parsedFrom = parseLocalDate(rawDate = fromLocalDate)
        val parsedTo = parseLocalDate(rawDate = toLocalDate)
        if (parsedFrom.isAfter(parsedTo)) {
            throw IllegalArgumentException(
                "Invalid progress series cache range '$fromLocalDate' > '$toLocalDate'."
            )
        }

        val dailyReviewsArray = JSONArray(dailyReviewsJson)
        val streakDays = parseProgressStreakDays(rawJson = streakDaysJson)
        validateProgressStreakDaysForRange(
            streakDays = streakDays,
            from = fromLocalDate,
            to = toLocalDate
        )
        CloudProgressSeries(
            timeZone = timeZone,
            from = fromLocalDate,
            to = toLocalDate,
            dailyReviews = buildList {
                for (index in 0 until dailyReviewsArray.length()) {
                    val point = dailyReviewsArray.getJSONObject(index)
                    val date = point.getString("date")
                    parseLocalDate(rawDate = date)
                    add(
                        CloudDailyReviewPoint(
                            date = date,
                            reviewCount = point.getInt("reviewCount"),
                            againCount = point.getInt("againCount"),
                            hardCount = point.getInt("hardCount"),
                            goodCount = point.getInt("goodCount"),
                            easyCount = point.getInt("easyCount")
                        )
                    )
                }
            },
            streakDays = streakDays,
            generatedAt = generatedAt,
            reviewHistoryWatermarks = history.reviews,
            practice = history.practice,
            summary = null
        )
    }.getOrElse { error ->
        logProgressRepositoryWarning(
            event = "progress_series_cache_skipped",
            fields = listOf(
                "scopeKey" to scopeKey,
                "timeZone" to timeZone,
                "fromLocalDate" to fromLocalDate,
                "toLocalDate" to toLocalDate
            ),
            error = error
        )
        null
    }
}

private fun serializeProgressStreakDays(
    streakDays: List<CloudProgressStreakDay>
): String {
    return JSONArray().apply {
        streakDays.forEach { day ->
            put(
                JSONObject()
                    .put("date", day.date)
                    .put("state", day.state.wireKey)
            )
        }
    }.toString()
}

private fun parseProgressStreakDays(
    rawJson: String
): List<CloudProgressStreakDay> {
    val streakDaysArray = JSONArray(rawJson)
    return buildList {
        for (index in 0 until streakDaysArray.length()) {
            val day = streakDaysArray.getJSONObject(index)
            val date = day.getString("date")
            parseLocalDate(rawDate = date)
            add(
                CloudProgressStreakDay(
                    date = date,
                    state = CloudProgressStreakDayState.fromWireKey(
                        wireKey = day.getString("state")
                    )
                )
            )
        }
    }
}

private fun validateProgressStreakDaysForRange(
    streakDays: List<CloudProgressStreakDay>,
    from: String,
    to: String
) {
    val expectedDates = createInclusiveLocalDateRange(
        from = from,
        to = to
    )
    val actualDates = streakDays.map(CloudProgressStreakDay::date)
    if (actualDates != expectedDates) {
        throw IllegalArgumentException(
            "Progress series cache streakDays must cover the cached range from '$from' to '$to'."
        )
    }
}

internal suspend fun AppDatabase.persistProgressBase(
    request: ProgressObservedInputs,
    identity: ProgressPracticeIdentity,
    previous: ProgressPracticePayload?,
    received: ProgressPracticePayload?,
    write: suspend (ProgressPracticePayload?) -> Unit
): Boolean = withTransaction {
    if (!matchesProgressPracticeIdentity(request.cloudSettings, identity)) return@withTransaction false
    val workspaces = identity.workspaceBindings.keys

    // Keep the original insert boundary on an unchanged server prefix. An outbox ACK
    // removes the operation, but the same attempt row survives until the pull assigns its sequence.
    val practice = received?.let { payload ->
        val previousBoundary = previous?.takeIf { old ->
            workspaces.all { workspace ->
                val cursor = payload.practiceHistoryWatermarks?.get(workspace)
                cursor != null && old.practiceHistoryWatermarks?.get(workspace) == cursor
            }
        }?.baseRowId
        // A push can finish while the read waits for the cloud lock. Keep only the
        // new, still-unsent suffix outside the report, including after its later ACK.
        val boundary = previousBoundary ?: request.practice.versions.maxOfOrNull { version ->
            reviewModeDao().latestPossiblySentPracticeRowId(
                identity.ownerKey, version.workspaceId, version.lastLocalRowId,
                request.cloudSettings.installationId, reviewScopeMarker(identity.ownerKey)
            ) ?: version.lastLocalRowId
        }
        payload.copy(baseRowId = boundary)
    }
    write(practice)
    true
}

private data class ProgressCachedHistory(
    val reviews: List<ProgressReviewHistoryWatermark>,
    val practice: ProgressPracticePayload?
)

// The cache column also accepts the original review-only array. Card details stay in Room.
private fun serializeProgressHistory(
    reviews: List<ProgressReviewHistoryWatermark>,
    practice: ProgressPracticePayload?,
    identity: ProgressPracticeIdentity?
): String {
    val reviewJson = serializeProgressReviewHistoryWatermarks(reviews)
    if (practice == null && identity == null) return reviewJson
    val history = JSONObject()
        .put("version", 2)
        .put("ownerKey", identity?.ownerKey)
        .put("practiceHistoryBindings", identity?.let { scope ->
            JSONObject().apply {
                for ((workspace, account) in scope.workspaceBindings) put(workspace, account ?: JSONObject.NULL)
            }
        })
        .put("reviewHistoryWatermarks", JSONArray(reviewJson))
    if (practice == null) return history.toString()
    history.put("baseRowId", practice.baseRowId)
        .put("practice", JSONObject()
            .put("answerCount", practice.totals.answerCount)
            .put("distinctCardCount", practice.totals.distinctCardCount))
    practice.practiceHistoryWatermarks?.let { watermarks ->
        val rows = JSONArray()
        for ((workspaceId, sequence) in watermarks) {
            rows.put(JSONObject().put("workspaceId", workspaceId).put("practiceSequenceId", sequence))
        }
        history.put("practiceHistoryWatermarks", rows)
    }
    return history.toString()
}

internal data class ProgressDispatchBounds(val reviews: Long, val practice: Long, val cancellations: Long)

// Only a report already persisted at first dispatch proves that the write is outside its prefix.
internal suspend fun AppDatabase.progressBeforeDispatch(owner: String, workspace: String): ProgressDispatchBounds {
    var reviews = syncStateDao().loadSyncState(workspace)?.lastReviewSequenceId ?: 0L
    var practice = syncStateDao().loadReviewModeSyncState(owner, workspace)?.lastPracticeSequenceId ?: 0L
    var cancellations = studyDao().state(owner, workspace)?.cancellationCursor ?: 0L
    for (json in progressLocalCacheDao().latestReportHistories()) {
        if (isLegacyProgressHistory(json)) continue
        runCatching {
            val history = JSONObject(json)
            if (history.opt("version") != 2 || history.opt("ownerKey") != owner) return@runCatching
            val mark = parseProgressReviewHistoryWatermarks(history.getJSONArray("reviewHistoryWatermarks").toString())
                .singleOrNull { it.workspaceId == workspace }
            val practiceMark = history.parseProgressPractice("progressHistoryCache")?.practiceHistoryWatermarks?.get(workspace)
            reviews = maxOf(reviews, mark?.reviewSequenceId ?: 0L)
            practice = maxOf(practice, practiceMark ?: 0L)
            cancellations = maxOf(cancellations, mark?.cancellationSequenceId ?: 0L)
        }.onFailure { error ->
            logProgressRepositoryWarning("progress_dispatch_history_invalid", listOf("workspaceId" to workspace), error)
        }
    }
    return ProgressDispatchBounds(reviews, practice, cancellations)
}

private fun isLegacyProgressHistory(rawJson: String): Boolean = rawJson.trimStart().startsWith("[")

// Calendar reports share account-wide sequence numbers. At the same cancellation
// cursor the smallest Review prefix is the tightest bound on affected grades.
internal fun ProgressObservedInputs.rankingWatermarks(scopeId: String): Map<String, ProgressReviewHistoryWatermark> {
    val identity = practice.identity ?: return emptyMap()
    val summaries = summaryCaches.asSequence().filter { it.scopeId == scopeId }.map { it.reviewHistoryWatermarksJson }
    val series = seriesCaches.asSequence().filter { it.scopeId == scopeId }.map { it.reviewHistoryWatermarksJson }
    return buildMap {
        for (history in summaries + series) {
            val marks = runCatching { parseProgressHistory(history, identity)?.reviews }.getOrElse { error ->
                logProgressRepositoryWarning("progress_ranking_history_invalid", listOf("scopeId" to scopeId), error)
                null
            } ?: continue
            for (mark in marks) {
                val end = mark.cancellationSequenceId ?: continue
                val previous = get(mark.workspaceId)
                val previousEnd = previous?.cancellationSequenceId ?: 0L
                if (end > previousEnd || (end == previousEnd && previous != null &&
                        mark.reviewSequenceId < previous.reviewSequenceId)) {
                    put(mark.workspaceId, mark)
                }
            }
        }
    }
}

private fun parseProgressHistory(rawJson: String, identity: ProgressPracticeIdentity?): ProgressCachedHistory? {
    if (isLegacyProgressHistory(rawJson)) {
        if (identity != null) return null
        return ProgressCachedHistory(parseProgressReviewHistoryWatermarks(rawJson), null)
    }
    val history = JSONObject(rawJson)
    if (history.opt("version") != 2 || history.opt("ownerKey") != identity?.ownerKey) return null
    if (identity != null) {
        val bindings = history.optJSONObject("practiceHistoryBindings") ?: return null
        if (bindings.length() != identity.workspaceBindings.size || identity.workspaceBindings.any { (workspace, account) ->
                bindings.opt(workspace) != (account ?: JSONObject.NULL)
            }
        ) return null
    }
    return ProgressCachedHistory(
        reviews = parseProgressReviewHistoryWatermarks(history.getJSONArray("reviewHistoryWatermarks").toString()),
        practice = history.parseProgressPractice("progressHistoryCache")?.copy(
            baseRowId = if (history.has("baseRowId")) history.getLong("baseRowId") else null
        )
    )
}

private fun serializeProgressReviewHistoryWatermarks(
    watermarks: List<ProgressReviewHistoryWatermark>
): String {
    return JSONArray().apply {
        watermarks.forEach { watermark ->
            put(
                JSONObject()
                    .put("workspaceId", watermark.workspaceId)
                    .put("reviewSequenceId", watermark.reviewSequenceId)
                    .put("cancellationSequenceId", watermark.cancellationSequenceId)
            )
        }
    }.toString()
}

private fun parseProgressReviewHistoryWatermarks(
    rawJson: String
): List<ProgressReviewHistoryWatermark> {
    val watermarksArray = JSONArray(rawJson)
    return buildList {
        for (index in 0 until watermarksArray.length()) {
            val watermark = watermarksArray.getJSONObject(index)
            val workspaceId = watermark.getString("workspaceId")
            if (workspaceId.isBlank()) {
                throw IllegalArgumentException("Progress review-history watermark workspaceId must not be blank.")
            }
            add(
                ProgressReviewHistoryWatermark(
                    workspaceId = workspaceId,
                    reviewSequenceId = parseProgressReviewHistorySequenceId(watermark, "reviewSequenceId"),
                    cancellationSequenceId = if (watermark.has("cancellationSequenceId")) {
                        parseProgressReviewHistorySequenceId(watermark, "cancellationSequenceId")
                    } else null
                )
            )
        }
    }
}

private fun parseProgressReviewHistorySequenceId(watermark: JSONObject, field: String): Long {
    val value = watermark.get(field) as? Number
    if (value == null) {
        throw IllegalArgumentException("Progress review-history watermark $field must be an integer.")
    }

    val longValue = value.toLong()
    if (value.toDouble() != longValue.toDouble() || longValue !in 0L..9_007_199_254_740_991L) {
        throw IllegalArgumentException("Progress review-history watermark $field must be a non-negative safe integer.")
    }

    return longValue
}

private fun requireNonNegativeProgressCacheInt(
    value: Int,
    fieldPath: String
): Int {
    if (value < 0) {
        throw IllegalArgumentException("$fieldPath must not be negative.")
    }

    return value
}

private fun requirePositiveProgressCacheInt(
    value: Int,
    fieldPath: String
): Int {
    if (value <= 0) {
        throw IllegalArgumentException("$fieldPath must be positive.")
    }

    return value
}
