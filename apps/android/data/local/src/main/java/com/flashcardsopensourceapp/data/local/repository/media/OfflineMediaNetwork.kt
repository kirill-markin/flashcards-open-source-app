package com.flashcardsopensourceapp.data.local.repository.media

import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.distinctUntilChanged

internal enum class MediaNetwork {
    OFFLINE, METERED, UNMETERED;

    fun permits(allowCellular: Boolean): Boolean =
        this == UNMETERED || (allowCellular && this == METERED)
}

internal fun ConnectivityManager.mediaNetwork(): MediaNetwork {
    val capabilities = getNetworkCapabilities(activeNetwork) ?: return MediaNetwork.OFFLINE
    return when {
        !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) -> MediaNetwork.OFFLINE
        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> MediaNetwork.METERED
        capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) -> MediaNetwork.UNMETERED
        else -> MediaNetwork.METERED
    }
}

internal fun ConnectivityManager.observeMediaNetwork(): Flow<MediaNetwork> = callbackFlow {
    val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            trySend(mediaNetwork())
        }

        override fun onLost(network: Network) {
            trySend(mediaNetwork())
        }
    }
    registerDefaultNetworkCallback(callback)
    trySend(mediaNetwork())
    awaitClose { unregisterNetworkCallback(callback) }
}.distinctUntilChanged()
