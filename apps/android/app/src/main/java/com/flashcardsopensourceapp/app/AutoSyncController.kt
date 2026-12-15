package com.flashcardsopensourceapp.app

import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.cloud.wire.CloudContractMismatchException
import com.flashcardsopensourceapp.data.local.network.isLikelyTransientNetworkIoException
import com.flashcardsopensourceapp.data.local.network.isRetryableHttpStatusCode
import com.flashcardsopensourceapp.data.local.repository.SyncBlockedException
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncEventRepository
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncRequest
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncSource
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private const val immediateAutoSyncDebounceWindowMillis: Long = 1_000L
private const val postAuthSyncInitialRetryDelayMillis: Long = 5_000L
private const val postAuthSyncMaximumRetryDelayMillis: Long = 60_000L

class AutoSyncController(
    private val appScope: CoroutineScope,
    private val autoSyncEventRepository: AutoSyncEventRepository,
    private val reportSyncFailure: (Throwable) -> Unit = {},
    private val reportSyncSucceeded: () -> Unit = {}
) {
    private val pollingResetState = MutableStateFlow(value = 0L)
    private var lastImmediateAutoSyncTriggerAtMillis: Long? = null

    fun observePollingResetAtMillis(): StateFlow<Long> {
        return pollingResetState.asStateFlow()
    }

    fun triggerImmediateAutoSync(
        source: AutoSyncSource,
        currentTimeMillis: Long,
        shouldExtendPolling: Boolean,
        allowsVisibleChangeMessage: Boolean
    ) {
        if (shouldExtendPolling) {
            pollingResetState.value = currentTimeMillis
        }

        val lastTriggerAtMillis = lastImmediateAutoSyncTriggerAtMillis
        if (
            lastTriggerAtMillis != null &&
            currentTimeMillis - lastTriggerAtMillis < immediateAutoSyncDebounceWindowMillis
        ) {
            return
        }
        lastImmediateAutoSyncTriggerAtMillis = currentTimeMillis

        val request = AutoSyncRequest(
            requestId = UUID.randomUUID().toString(),
            source = source,
            triggeredAtMillis = currentTimeMillis,
            shouldExtendPolling = shouldExtendPolling,
            allowsVisibleChangeMessage = allowsVisibleChangeMessage
        )

        appScope.launch {
            runAutoSync {
                autoSyncEventRepository.runAutoSync(request)
                true
            }
        }
    }

    suspend fun resumePostAuthSync(syncRepository: SyncRepository, requestId: String, currentTimeMillis: Long) {
        // A recent trigger may have synced only Review while sign-in held the Practice deferral.
        pollingResetState.value = currentTimeMillis
        val request = AutoSyncRequest(
            requestId = requestId,
            source = AutoSyncSource.APP_LAUNCH,
            triggeredAtMillis = currentTimeMillis,
            shouldExtendPolling = true,
            allowsVisibleChangeMessage = true
        )
        var retryDelayMillis = postAuthSyncInitialRetryDelayMillis
        lastImmediateAutoSyncTriggerAtMillis = currentTimeMillis
        while (true) {
            val failure = withContext(Dispatchers.IO) {
                runAutoSync { syncRepository.resumePostAuthSync(request) }
            } ?: return
            if (!isRetryablePostAuthSyncFailure(failure)) return
            delay(retryDelayMillis)
            retryDelayMillis = minOf(retryDelayMillis * 2, postAuthSyncMaximumRetryDelayMillis)
            lastImmediateAutoSyncTriggerAtMillis = System.currentTimeMillis()
        }
    }

    private suspend fun runAutoSync(sync: suspend () -> Boolean): Exception? {
        val ran = try {
            sync()
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            reportSyncFailure(error)
            return error
        }
        // Only a completed sync re-arms failure reporting for the next episode.
        if (ran) reportSyncSucceeded()
        return null
    }
}

private fun isRetryablePostAuthSyncFailure(error: Exception): Boolean {
    var cause: Throwable? = error
    while (cause != null) {
        when (cause) {
            is CancellationException, is SyncBlockedException, is CloudContractMismatchException -> return false
            is CloudRemoteException -> return isRetryableHttpStatusCode(cause.statusCode)
            is IOException -> return isLikelyTransientNetworkIoException(cause)
            else -> cause = cause.cause
        }
    }
    return false
}
