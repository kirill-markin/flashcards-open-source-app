package com.flashcardsopensourceapp.app.widget

import android.content.Context
import androidx.glance.appwidget.updateAll
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import com.flashcardsopensourceapp.app.di.AppGraph
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.onStart

private const val widgetUpdateDebounceMillis: Long = 1_000L

@OptIn(ExperimentalCoroutinesApi::class, FlowPreview::class)
internal suspend fun updateWidgetsOnContentChange(context: Context, appGraph: AppGraph) {
    val questionWidgets = listOf(ReviewWidget(), QuestionWidget(), DashboardWidget())
    val countWidgets = questionWidgets + listOf(ComingUpWidget(), TodayWidget(), ActivityWidget())
    val allWidgets = countWidgets + listOf(ReviewsChartWidget(), YearWidget(), StreaksWidget(), MonthCalendarWidget())
    val updates = observeStyledWidgetContent(appGraph = appGraph, content = observeWidgetUpdates(appGraph = appGraph))
    var previous: StyledWidgetContent<WidgetContent>? = null

    // The shared queue already wakes at the next eligibility change. Re-read it after device sleep.
    val lifecycle = ProcessLifecycleOwner.get().lifecycle.currentStateFlow
    lifecycle.drop(1).filter { it == Lifecycle.State.RESUMED }.onStart { emit(lifecycle.value) }
        .flatMapLatest { updates }
        .distinctUntilChanged()
        .debounce(timeoutMillis = widgetUpdateDebounceMillis)
        .collectLatest { (update, accentHex) ->
            val current = StyledWidgetContent(content = update.content, accentHex = accentHex)
            val prior = previous
            val oldQueue = prior?.content?.queue
            val queue = current.content.queue
            // A filter change may have scheduled a different question during the debounce.
            appGraph.reviewNotificationsManager.reconcileIfReviewSourceChanged(
                workspaceId = queue?.workspaceId,
                cardId = queue?.nextCard?.cardId,
                filterMatchesNone = update.filterMatchesNone,
                reviewRepository = appGraph.reviewRepository
            )
            if (prior == current) return@collectLatest
            val widgets = when {
                prior == null || prior.accentHex != current.accentHex ||
                    prior.content.progress != current.content.progress -> allWidgets
                oldQueue?.workspaceId != queue?.workspaceId || oldQueue?.dueCount != queue?.dueCount ||
                    oldQueue?.newCount != queue?.newCount -> countWidgets
                else -> questionWidgets
            }
            widgets.forEach { widget ->
                widget.updateAll(context = context)
            }
            previous = current
        }
}
