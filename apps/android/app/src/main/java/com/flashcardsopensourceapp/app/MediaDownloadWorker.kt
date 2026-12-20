package com.flashcardsopensourceapp.app

import android.content.Context
import android.os.SystemClock
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.await
import androidx.work.workDataOf
import com.flashcardsopensourceapp.data.local.repository.media.MediaDownloadResult
import com.flashcardsopensourceapp.data.local.repository.media.MediaWorkRequest
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException

private const val batchMillis = 4 * 60_000L
private const val passKey = "pass_started_at"
private const val workName = "offline-card-media"

class MediaDownloadWorker(context: Context, parameters: WorkerParameters) :
    CoroutineWorker(appContext = context, params = parameters) {
    override suspend fun doWork(): Result {
        val graph = (applicationContext as FlashcardsApplication).appGraphOrNull ?: return Result.retry()
        return try {
            val repository = graph.offlineMediaRepository
            val deadline = SystemClock.elapsedRealtime() + batchMillis
            graph.awaitStartup()
            val passStartedAt = inputData.getLong(passKey, System.currentTimeMillis())
            when (val result = repository.runDownloads(deadline, passStartedAt)) {
                MediaDownloadResult.Complete -> Result.success()
                MediaDownloadResult.Retry -> Result.retry()
                is MediaDownloadResult.Continue -> {
                    val request = mediaRequest(repository.status.value.allowCellular, result.passStartedAt, result.delayMillis)
                    WorkManager.getInstance(applicationContext).enqueueUniqueWork(
                        workName, ExistingWorkPolicy.APPEND_OR_REPLACE, request
                    ).await()
                    Result.success()
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            Log.e("OfflineMedia", "event=worker_failed type=${error.javaClass.simpleName}")
            Result.retry()
        }
    }
}

internal fun scheduleMediaDownloads(context: Context, operation: MediaWorkRequest, allowCellular: Boolean) {
    val manager = WorkManager.getInstance(context)
    val policy = when (operation) {
        MediaWorkRequest.KEEP -> ExistingWorkPolicy.KEEP
        MediaWorkRequest.REPLACE -> ExistingWorkPolicy.REPLACE
        MediaWorkRequest.CANCEL -> {
            manager.cancelUniqueWork(workName)
            return
        }
    }
    manager.enqueueUniqueWork(workName, policy, mediaRequest(allowCellular, System.currentTimeMillis(), 0L))
}

private fun mediaRequest(allowCellular: Boolean, passStartedAt: Long, delayMillis: Long): OneTimeWorkRequest {
    val constraints = Constraints.Builder()
        .setRequiredNetworkType(if (allowCellular) NetworkType.CONNECTED else NetworkType.UNMETERED)
        .setRequiresStorageNotLow(true)
        .build()
    return OneTimeWorkRequestBuilder<MediaDownloadWorker>()
        .setInputData(workDataOf(passKey to passStartedAt))
        .setInitialDelay(delayMillis, TimeUnit.MILLISECONDS)
        .setConstraints(constraints)
        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
        .build()
}
