package com.flashcardsopensourceapp.data.local.repository.media

import android.os.SystemClock
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext

internal class MediaDownloadBudget(private val deadline: Long) : AbstractCoroutineContextElement(Key) {
    companion object Key : CoroutineContext.Key<MediaDownloadBudget>

    var resumed = false
        private set

    fun checkProgress(status: Int) {
        if (status == 206) resumed = true
        val now = SystemClock.elapsedRealtime()
        if (status == 206 && now >= deadline) throw MediaBatchComplete()
        // Leave room for one blocking read and publication before WorkManager stops us.
        if (status == 200 && now >= deadline + 3 * 60_000L) throw MediaRangeUnsupportedException()
    }
}

internal class MediaBatchComplete : Exception()
internal class MediaRangeUnsupportedException : Exception("Server ignored Range and exceeded the background transfer window.")
