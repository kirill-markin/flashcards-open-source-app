package com.flashcardsopensourceapp.data.local.model.progress

data class CloudDailyReviewPoint(
    val date: String,
    val reviewCount: Int,
    val againCount: Int,
    val hardCount: Int,
    val goodCount: Int,
    val easyCount: Int
) {
    init {
        require(reviewCount >= 0) {
            "Daily review point '$date' reviewCount must not be negative."
        }
        require(againCount >= 0) {
            "Daily review point '$date' againCount must not be negative."
        }
        require(hardCount >= 0) {
            "Daily review point '$date' hardCount must not be negative."
        }
        require(goodCount >= 0) {
            "Daily review point '$date' goodCount must not be negative."
        }
        require(easyCount >= 0) {
            "Daily review point '$date' easyCount must not be negative."
        }

        val ratingCountTotal = againCount + hardCount + goodCount + easyCount
        require(reviewCount == ratingCountTotal) {
            "Daily review point '$date' reviewCount must equal rating count sum $ratingCountTotal."
        }
    }
}

enum class CloudProgressStreakDayState(
    val wireKey: String
) {
    REVIEWED("reviewed"),
    FROZEN("frozen"),
    MISSED("missed"),
    PENDING("pending");

    companion object {
        private val orderedEntries: List<CloudProgressStreakDayState> = listOf(
            REVIEWED,
            FROZEN,
            MISSED,
            PENDING
        )

        fun fromWireKey(wireKey: String): CloudProgressStreakDayState {
            return orderedEntries.firstOrNull { state -> state.wireKey == wireKey }
                ?: throw IllegalArgumentException("Unknown progress streak day state '$wireKey'.")
        }
    }
}

data class CloudProgressStreakDay(
    val date: String,
    val state: CloudProgressStreakDayState
)

data class CloudProgressStreakFreeze(
    val availableCredits: Int,
    val capacity: Int,
    val balanceUnits: Int,
    val unitsPerCredit: Int,
    val earnedUnitsPerStreakDay: Int,
    val nextCreditProgressUnits: Int,
    val nextCreditRequiredUnits: Int
) {
    init {
        require(availableCredits >= 0) {
            "Progress streak freeze availableCredits must not be negative."
        }
        require(capacity >= 0) {
            "Progress streak freeze capacity must not be negative."
        }
        require(balanceUnits >= 0) {
            "Progress streak freeze balanceUnits must not be negative."
        }
        require(unitsPerCredit > 0) {
            "Progress streak freeze unitsPerCredit must be positive."
        }
        require(earnedUnitsPerStreakDay >= 0) {
            "Progress streak freeze earnedUnitsPerStreakDay must not be negative."
        }
        require(nextCreditProgressUnits >= 0) {
            "Progress streak freeze nextCreditProgressUnits must not be negative."
        }
        require(nextCreditRequiredUnits > 0) {
            "Progress streak freeze nextCreditRequiredUnits must be positive."
        }

        val capacityBalanceUnits: Long = capacity.toLong() * unitsPerCredit.toLong()
        require(balanceUnits.toLong() <= capacityBalanceUnits) {
            "Progress streak freeze balanceUnits must not exceed capacity * unitsPerCredit."
        }

        val expectedAvailableCredits = minOf(capacity, balanceUnits / unitsPerCredit)
        require(availableCredits == expectedAvailableCredits) {
            "Progress streak freeze availableCredits must match balanceUnits and unitsPerCredit."
        }

        val expectedNextCreditProgressUnits = if (availableCredits >= capacity) {
            0
        } else {
            balanceUnits % unitsPerCredit
        }
        require(nextCreditProgressUnits == expectedNextCreditProgressUnits) {
            "Progress streak freeze nextCreditProgressUnits must match balanceUnits and capacity."
        }
        require(nextCreditRequiredUnits == unitsPerCredit) {
            "Progress streak freeze nextCreditRequiredUnits must equal unitsPerCredit."
        }
    }
}

data class ProgressReviewHistoryWatermark(
    val workspaceId: String,
    val reviewSequenceId: Long,
    val cancellationSequenceId: Long?
) {
    constructor(workspaceId: String, reviewSequenceId: Long) : this(workspaceId, reviewSequenceId, null)
}

data class ProgressPracticeTotals(
    val answerCount: Int,
    val distinctCardCount: Int
)

data class ProgressPracticePayload(
    val totals: ProgressPracticeTotals,
    /** A missing watermark cannot establish that the workspace has no confirmed answers. */
    val practiceHistoryWatermarks: Map<String, Long>?,
    /** Unsequenced local inserts after this boundary can be counted through an outbox ACK. */
    val baseRowId: Long?
) {
    constructor(totals: ProgressPracticeTotals, practiceHistoryWatermarks: Map<String, Long>?) :
        this(totals, practiceHistoryWatermarks, null)
}

data class CloudProgressBestDay(
    val date: String,
    val reviewCount: Int
)

data class CloudProgressBestWeek(
    val endDate: String,
    val reviewCount: Int
)

data class CloudProgressStudySecondsDay(
    val date: String,
    val seconds: Int
)

/**
 * Server-only Progress facts that need lifetime or per-card history. "Last 7 days" is the rolling 7
 * local days ending today, and the bests exclude today. The timing fields are null under the
 * server's timing sample.
 */
data class CloudProgressInsights(
    val totalReviews: Int,
    val bestDayBeforeToday: CloudProgressBestDay?,
    val bestWeekBeforeToday: CloudProgressBestWeek?,
    val cardsMetLast7Days: Int,
    val relearnedLast7Days: Int,
    val secondsPerDueCard: Double?,
    val studySecondsByDay: List<CloudProgressStudySecondsDay>?
)

data class CloudProgressSummary(
    val currentStreakDays: Int,
    val longestStreakDays: Int,
    val hasReviewedToday: Boolean,
    val lastReviewedOn: String?,
    val activeReviewDays: Int,
    val streakFreeze: CloudProgressStreakFreeze,
    val reviewHistoryWatermarks: List<ProgressReviewHistoryWatermark>,
    /** Only from the server; null in local fallbacks and from servers that predate it. */
    val insights: CloudProgressInsights?,
    val practice: ProgressPracticePayload?
) {
    constructor(
        currentStreakDays: Int, longestStreakDays: Int, hasReviewedToday: Boolean, lastReviewedOn: String?,
        activeReviewDays: Int, streakFreeze: CloudProgressStreakFreeze,
        reviewHistoryWatermarks: List<ProgressReviewHistoryWatermark>, insights: CloudProgressInsights?
    ) : this(
        currentStreakDays, longestStreakDays, hasReviewedToday, lastReviewedOn, activeReviewDays,
        streakFreeze, reviewHistoryWatermarks, insights, null
    )
}

data class CloudProgressSeries(
    val timeZone: String,
    val from: String,
    val to: String,
    val dailyReviews: List<CloudDailyReviewPoint>,
    val streakDays: List<CloudProgressStreakDay>,
    val generatedAt: String?,
    val reviewHistoryWatermarks: List<ProgressReviewHistoryWatermark>,
    val summary: CloudProgressSummary?,
    val practice: ProgressPracticePayload?
) {
    constructor(
        timeZone: String, from: String, to: String, dailyReviews: List<CloudDailyReviewPoint>,
        streakDays: List<CloudProgressStreakDay>, generatedAt: String?,
        reviewHistoryWatermarks: List<ProgressReviewHistoryWatermark>, summary: CloudProgressSummary?
    ) : this(timeZone, from, to, dailyReviews, streakDays, generatedAt, reviewHistoryWatermarks, summary, null)
}

enum class ProgressReviewScheduleBucketKey(
    val wireKey: String
) {
    NEW("new"),
    TODAY("today"),
    DAYS_1_TO_7("days1To7"),
    DAYS_8_TO_30("days8To30"),
    DAYS_31_TO_90("days31To90"),
    DAYS_91_TO_360("days91To360"),
    YEARS_1_TO_2("years1To2"),
    LATER("later");

    companion object {
        val orderedEntries: List<ProgressReviewScheduleBucketKey> = listOf(
            NEW,
            TODAY,
            DAYS_1_TO_7,
            DAYS_8_TO_30,
            DAYS_31_TO_90,
            DAYS_91_TO_360,
            YEARS_1_TO_2,
            LATER
        )

        fun fromWireKey(wireKey: String): ProgressReviewScheduleBucketKey {
            return orderedEntries.firstOrNull { key -> key.wireKey == wireKey }
                ?: throw IllegalArgumentException("Unknown review schedule bucket key '$wireKey'.")
        }
    }
}

data class CloudProgressReviewScheduleBucket(
    val key: ProgressReviewScheduleBucketKey,
    val count: Int
)

data class CloudProgressReviewSchedule(
    val timeZone: String,
    val generatedAt: String?,
    val reviewHistoryWatermarks: List<ProgressReviewHistoryWatermark>,
    val totalCards: Int,
    val buckets: List<CloudProgressReviewScheduleBucket>
)
