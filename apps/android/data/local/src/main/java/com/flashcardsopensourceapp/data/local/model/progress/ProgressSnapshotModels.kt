package com.flashcardsopensourceapp.data.local.model.progress

data class ProgressSummaryScopeKey(
    val scopeId: String,
    val timeZone: String,
    val referenceLocalDate: String
)

data class ProgressSeriesScopeKey(
    val scopeId: String,
    val timeZone: String,
    val from: String,
    val to: String
)

data class ProgressReviewScheduleScopeKey(
    val scopeId: String,
    val timeZone: String,
    val workspaceMembershipKey: String,
    val referenceLocalDate: String
)

enum class ProgressSnapshotSource {
    LOCAL_ONLY,
    SERVER_BASE,
    SERVER_BASE_WITH_LOCAL_OVERLAY
}

data class ProgressPracticeCard(
    val workspaceId: String,
    val cardId: String,
    val frontText: String?,
    val answerCount: Int
)

interface ProgressPracticeDetails {
    suspend fun loadPage(offset: Int): List<ProgressPracticeCard>

    companion object {
        const val pageSize: Int = 25
    }
}

data class ProgressPracticePeriod(
    val totals: ProgressPracticeTotals?,
    val details: ProgressPracticeDetails?,
    val availableCardCount: Int,
    val isHistoryLoading: Boolean
)

data class ProgressPracticeIdentity(
    val ownerKey: String,
    val workspaceBindings: Map<String, String?>
)

data class ProgressPracticeSnapshot(
    val identity: ProgressPracticeIdentity,
    val scopeKey: ProgressSeriesScopeKey,
    val lifetime: ProgressPracticePeriod,
    val period: ProgressPracticePeriod
)

data class ProgressStreakCorrection(val localDate: String, val daysBeforeCorrection: Int)

data class ProgressStreakEvidence(
    val corrections: List<ProgressStreakCorrection>,
    val summaryRanking: String?,
    val seriesRanking: String?,
    val seriesStreakDays: Int?,
    val seriesSupersedesSummary: Boolean
)

data class ProgressSummarySnapshot(
    val scopeKey: ProgressSummaryScopeKey,
    val renderedSummary: CloudProgressSummary,
    val localFallback: CloudProgressSummary,
    val serverBase: CloudProgressSummary?,
    val source: ProgressSnapshotSource,
    val isApproximate: Boolean,
    val practiceIdentity: ProgressPracticeIdentity?,
    val streakEvidence: ProgressStreakEvidence?
) {
    constructor(
        scopeKey: ProgressSummaryScopeKey, renderedSummary: CloudProgressSummary, localFallback: CloudProgressSummary,
        serverBase: CloudProgressSummary?, source: ProgressSnapshotSource, isApproximate: Boolean
    ) : this(scopeKey, renderedSummary, localFallback, serverBase, source, isApproximate, null, null)
}

data class ProgressSeriesSnapshot(
    val scopeKey: ProgressSeriesScopeKey,
    val renderedSeries: CloudProgressSeries,
    val localFallback: CloudProgressSeries,
    val serverBase: CloudProgressSeries?,
    val pendingLocalOverlay: CloudProgressSeries,
    val source: ProgressSnapshotSource,
    val isApproximate: Boolean,
    val practice: ProgressPracticeSnapshot?,
    val practiceIdentity: ProgressPracticeIdentity?
) {
    constructor(
        scopeKey: ProgressSeriesScopeKey, renderedSeries: CloudProgressSeries, localFallback: CloudProgressSeries,
        serverBase: CloudProgressSeries?, pendingLocalOverlay: CloudProgressSeries, source: ProgressSnapshotSource,
        isApproximate: Boolean
    ) : this(scopeKey, renderedSeries, localFallback, serverBase, pendingLocalOverlay, source, isApproximate, null, null)
}

data class ProgressReviewScheduleSnapshot(
    val scopeKey: ProgressReviewScheduleScopeKey,
    val renderedSchedule: CloudProgressReviewSchedule,
    val localFallback: CloudProgressReviewSchedule,
    val serverBase: CloudProgressReviewSchedule?,
    val source: ProgressSnapshotSource,
    val isApproximate: Boolean
)
