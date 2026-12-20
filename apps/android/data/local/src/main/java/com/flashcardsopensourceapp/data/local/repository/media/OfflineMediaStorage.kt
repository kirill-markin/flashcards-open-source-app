package com.flashcardsopensourceapp.data.local.repository.media

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.distinctUntilChanged

// Match WorkManager's storage constraint even when Android won't start the worker.
@Suppress("DEPRECATION")
internal fun Context.observeMediaStorageLow(): Flow<Boolean> = callbackFlow {
    val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            trySend(intent.action == Intent.ACTION_DEVICE_STORAGE_LOW)
        }
    }
    val filter = IntentFilter(Intent.ACTION_DEVICE_STORAGE_LOW).apply { addAction(Intent.ACTION_DEVICE_STORAGE_OK) }
    val initial = registerReceiver(receiver, filter)
    trySend(initial?.action == Intent.ACTION_DEVICE_STORAGE_LOW)
    awaitClose { unregisterReceiver(receiver) }
}.distinctUntilChanged()
