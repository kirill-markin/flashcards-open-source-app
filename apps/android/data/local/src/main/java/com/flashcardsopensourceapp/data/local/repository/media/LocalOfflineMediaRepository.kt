package com.flashcardsopensourceapp.data.local.repository.media

import android.content.Context
import android.net.ConnectivityManager
import android.os.SystemClock
import android.util.Log
import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaTransferQueueEntity
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.media.MediaTransferKind
import com.flashcardsopensourceapp.data.local.model.media.MediaTransferStatus
import com.flashcardsopensourceapp.data.local.model.media.OfflineMediaFailure
import com.flashcardsopensourceapp.data.local.model.media.OfflineMediaRepository
import com.flashcardsopensourceapp.data.local.model.media.OfflineMediaStatus
import com.flashcardsopensourceapp.data.local.model.media.ReviewImageDecode
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAvailability
import com.flashcardsopensourceapp.data.local.model.media.buildMediaBlobCacheRelativePath
import com.flashcardsopensourceapp.data.local.model.media.normalizeMediaSha256
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.loadCurrentWorkspaceOrNull
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.observeCurrentWorkspace
import com.flashcardsopensourceapp.data.local.repository.review.LocalReviewRepository
import com.flashcardsopensourceapp.data.local.repository.review.MediaDownloadOwner
import com.flashcardsopensourceapp.data.local.repository.review.MediaDownloadSession
import com.flashcardsopensourceapp.data.local.repository.review.MediaFileState
import com.flashcardsopensourceapp.data.local.repository.review.mediaOwner
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

sealed interface MediaDownloadResult {
    data object Complete : MediaDownloadResult
    data object Retry : MediaDownloadResult
    data class Continue(val passStartedAt: Long, val delayMillis: Long) : MediaDownloadResult
}

enum class MediaWorkRequest { KEEP, REPLACE, CANCEL }

private const val cellularKey = "allow_cellular"
private val emptyCounts = OfflineMediaCounts(0, 0, 0L, 0, emptyMap())

private const val maxPendingImageReports = 256

private data class ImageIdentity(
    val owner: MediaDownloadOwner,
    val workspaceId: String,
    val assetId: String,
    val file: OfflineFile,
    val mimeType: String,
    val uri: String
)

private class ImageReport(val image: ImageIdentity, val result: ReviewImageDecode)

private fun ReviewMediaAssetFile.identity(owner: MediaDownloadOwner) = ImageIdentity(
    owner, mediaAsset.workspaceId, mediaAsset.mediaAssetId,
    OfflineFile(normalizeMediaSha256(mediaAsset.sha256), mediaAsset.sizeBytes), mediaAsset.mimeType, uri
)

private val OfflineMediaInventory.unreadableKey: String
    get() = "unreadable:${owner.server.apiBaseUrl}:${owner.installationId}:${owner.state}:${owner.userId}:${index.workspaceId}"

private data class ScanScope(val owner: MediaDownloadOwner) : ReviewMediaAvailability.ScanFailed.Scope

@OptIn(ExperimentalCoroutinesApi::class)
class LocalOfflineMediaRepository(
    context: Context,
    private val database: AppDatabase,
    private val preferences: CloudPreferencesStore,
    private val review: LocalReviewRepository,
    private val schedule: (MediaWorkRequest, Boolean) -> Unit
) : OfflineMediaRepository {
    private val mediaCache = review.mediaCache
    private val settings = context.getSharedPreferences("offline_media", Context.MODE_PRIVATE)
    private val connectivity = requireNotNull(context.getSystemService(ConnectivityManager::class.java))
    private val mutableStatus = MutableStateFlow(
        OfflineMediaStatus(null, true, 0, 0, 0L, 0, 0, emptyMap(), null, false, false, false, settings.getBoolean(cellularKey, false))
    )
    override val status: StateFlow<OfflineMediaStatus> = mutableStatus.asStateFlow()
    private val inventory = MutableStateFlow<OfflineMediaInventory?>(null)
    private val storage = context.observeMediaStorageLow()
    private var storageLow = false
    private val network = MutableStateFlow(MediaNetwork.OFFLINE)
    private val foreground = MutableStateFlow(0L)
    private val retry = MutableStateFlow(0L)
    private val priority = MutableStateFlow<Pair<String, List<String>>?>(null)
    private val changes = Mutex()
    private val worker = Mutex()
    private val imageReports = linkedMapOf<ImageIdentity, ImageReport>()
    private val imageReportRevision = MutableStateFlow(0L)
    private var lastRetry = 0L
    @Volatile private var reconnectedAt = 0L

    fun start(scope: CoroutineScope) {
        scope.launch {
            combine(observeOwner(), imageReportRevision) { owner, _ -> owner }.collect { owner ->
                synchronized(imageReports) {
                    if (owner != preferences.mediaOwner()) return@collect
                    imageReports.keys.removeAll { it.owner != owner }
                    if (imageReports.isEmpty()) return@collect
                }
                changes.withLock {
                    val current = inventory.value ?: return@withLock
                    if (applyImageReports(current, verifiedFile = null) && current.owner == preferences.mediaOwner()) {
                        saveUnreadable(current)
                        publish(current)
                    }
                }
            }
        }
        scope.launch {
            storage.collect { low ->
                changes.withLock {
                    val restored = storageLow && !low
                    storageLow = low
                    inventory.value?.let(::publish)
                    if (restored) onForeground()
                }
            }
        }
        scope.launch {
            var initialized = false
            connectivity.observeMediaNetwork().collect { connection ->
                val restored = initialized && !network.value.permits(status.value.allowCellular) &&
                    connection.permits(status.value.allowCellular)
                if (restored) reconnectedAt = System.currentTimeMillis()
                initialized = true
                network.value = connection
                updateNetwork()
                val state = status.value
                if ((state.downloading && !connection.permits(state.allowCellular)) ||
                    (restored && state.available < state.total)
                ) {
                    request(MediaWorkRequest.REPLACE)
                }
            }
        }
        scope.launch {
            mediaCache.changes.map { sha ->
                changes.withLock {
                    val current = inventory.value ?: return@withLock
                    for (file in current.filesByDigest[sha].orEmpty()) {
                        val asset = current.files.getValue(file).first()
                        val state = mediaCache.inspectMediaFile(asset)
                        if (state == MediaFileState.VERIFIED) {
                            recordSuccess(current, file)
                        } else if (current.verified.getValue(file).value) {
                            val wasUnreadable = file in current.unreadable
                            current.mark(file, false, if (state == MediaFileState.CORRUPT) OfflineMediaFailure.CORRUPT else null)
                            if (wasUnreadable) saveUnreadable(current)
                            publish(current)
                            request(MediaWorkRequest.KEEP)
                        }
                    }
                }
            }.retryWhen { error, _ ->
                Log.e("OfflineMedia", "event=cache_update_failed type=${error.javaClass.simpleName}")
                delay(30_000)
                onForeground()
                true
            }.collect {}
        }
        scope.launch {
            var scanningWorkspace: String? = null
            observeCurrentWorkspace(database, preferences).map { it?.workspaceId }
                .distinctUntilChanged().flatMapLatest { workspaceId ->
                    val indices = if (workspaceId == null) flowOf(null) else database.observeOfflineMediaIndex(workspaceId)
                    combine(indices, observeOwner(), foreground, retry) { index, identity, _, retryId ->
                        reconcile(index, identity, retryId)
                    }.onStart {
                        if (workspaceId != scanningWorkspace) {
                            changes.withLock {
                                scanningWorkspace = workspaceId
                                val previous = inventory.value
                                inventory.value = null
                                mutableStatus.update { it.copy(checking = true, scanFailure = null).withInventory(null) }
                                if (previous != null) request(MediaWorkRequest.CANCEL)
                            }
                        }
                    }
                }.retryWhen { error, _ ->
                    Log.e("OfflineMedia", "event=reconciliation_failed type=${error.javaClass.simpleName}")
                    val failure = if (error.isMediaStorageFull()) OfflineMediaFailure.SPACE else OfflineMediaFailure.TEMPORARY
                    mutableStatus.update { it.copy(checking = false, scanFailure = failure) }
                    delay(30_000)
                    true
                }.collect {}
        }
    }

    private suspend fun reconcile(index: OfflineMediaIndex?, owner: MediaDownloadOwner, retryId: Long) =
        changes.withLock {
            val previous = inventory.value
            val ownerChanged = previous != null && previous.owner != owner
            if (index == null) {
                replaceInventory(null)
                request(MediaWorkRequest.CANCEL)
                return@withLock
            }
            mutableStatus.update { it.copy(checking = true) }
            val manual = lastRetry != retryId
            val stored = database.mediaTransferDao().loadDownloads(index.workspaceId)
            val current = inspectOfflineMedia(index, owner, mediaCache, if (manual || ownerChanged) emptyList() else stored)
            if (!manual && previous?.owner == owner && previous.index.workspaceId == index.workspaceId) {
                current.inheritSessionErrors(previous)
            }
            val saved = settings.getStringSet(current.unreadableKey, emptySet()).orEmpty()
            for (sha in saved) {
                current.filesByDigest[sha]?.firstOrNull { current.verified.getValue(it).value }?.let(current.unreadable::add)
            }
            val kept = current.attempts.values.mapTo(mutableSetOf()) { it.transferId }
            clear(index.workspaceId, stored.filterNot { it.transferId in kept })
            val changed = applyImageReports(current, verifiedFile = null)
            if (owner != preferences.mediaOwner()) return@withLock
            if (changed || saved.size != current.unreadable.size) saveUnreadable(current)
            lastRetry = retryId
            replaceInventory(current)
            val linked = owner.state == CloudAccountState.LINKED || owner.state == CloudAccountState.GUEST
            if (!linked || current.pending(reconnectedAt).none()) {
                request(MediaWorkRequest.CANCEL)
                return@withLock
            }
            val replace = manual || ownerChanged ||
                (previous != null && !status.value.downloading && previous.index != current.index)
            request(if (replace) MediaWorkRequest.REPLACE else MediaWorkRequest.KEEP)
        }

    private fun replaceInventory(current: OfflineMediaInventory?) {
        inventory.value = current
        mutableStatus.update { it.copy(checking = false, scanFailure = null).withInventory(current) }
    }

    private fun publish(current: OfflineMediaInventory) = mutableStatus.update { it.withInventory(current) }

    private fun OfflineMediaStatus.withInventory(current: OfflineMediaInventory?): OfflineMediaStatus {
        val counts = current?.counts() ?: emptyCounts
        val failures = counts.failures.toMutableMap()
        val owner = current?.owner
        val linked = owner?.state == CloudAccountState.LINKED || owner?.state == CloudAccountState.GUEST
        val pending = counts.total - counts.available - failures.values.sum()
        val failed = counts.downloadable - pending - (failures[OfflineMediaFailure.OFFLINE] ?: 0)
        if (!linked || storageLow) {
            val reason = if (linked) OfflineMediaFailure.SPACE else OfflineMediaFailure.SYNCING
            val blocked = pending + (failures.remove(OfflineMediaFailure.TEMPORARY) ?: 0) +
                (failures.remove(OfflineMediaFailure.OFFLINE) ?: 0)
            if (blocked > 0) failures[reason] = blocked + (failures[reason] ?: 0)
        }
        return copy(
            workspaceId = current?.index?.workspaceId, total = counts.total, available = counts.available,
            bytes = counts.bytes, fileFailures = failures, failed = failed,
            fileDownloads = if (linked && !storageLow) counts.downloadable else 0
        ).withNetwork()
    }

    private fun OfflineMediaStatus.withNetwork(): OfflineMediaStatus = copy(
        online = network.value != MediaNetwork.OFFLINE,
        metered = network.value == MediaNetwork.METERED
    )

    private fun updateNetwork() = mutableStatus.update { it.withNetwork() }

    private fun request(operation: MediaWorkRequest) = schedule(operation, status.value.allowCellular)

    fun onForeground() = foreground.update { it + 1 }

    override fun setAllowCellular(allowed: Boolean) {
        if (allowed && network.value == MediaNetwork.METERED) reconnectedAt = System.currentTimeMillis()
        settings.edit().putBoolean(cellularKey, allowed).apply()
        mutableStatus.update { it.copy(allowCellular = allowed).withNetwork() }
        request(MediaWorkRequest.REPLACE)
    }

    override fun downloadAll() = retry.update { it + 1 }

    override fun prioritizeReview(workspaceId: String, currentCardId: String?, nextCardId: String?) {
        val ids = listOfNotNull(currentCardId, nextCardId)
        priority.value = if (ids.isEmpty()) null else workspaceId to ids
    }

    override fun imageDecodeReporter(file: ReviewMediaAssetFile): (ReviewImageDecode) -> Unit {
        val image = file.identity(preferences.mediaOwner())
        return report@{ result ->
            synchronized(imageReports) {
                if (image.owner != preferences.mediaOwner()) return@report
                imageReports.remove(image)
                if (imageReports.size == maxPendingImageReports) {
                    val oldest = imageReports.entries.firstOrNull { it.value.result == ReviewImageDecode.READABLE }
                        ?: imageReports.entries.first()
                    imageReports.remove(oldest.key)
                    Log.w("OfflineMedia", "event=image_report_limit asset=${oldest.key.assetId}")
                }
                imageReports[image] = ImageReport(image, result)
            }
            imageReportRevision.update { it + 1 }
        }
    }

    // Review can decode a foreground download after the scan passed its file but before the cache event.
    private suspend fun applyImageReports(current: OfflineMediaInventory, verifiedFile: OfflineFile?): Boolean {
        val reports = synchronized(imageReports) {
            if (current.owner != preferences.mediaOwner() || imageReports.isEmpty()) return false
            imageReports.values.filter { verifiedFile == null || it.image.file == verifiedFile }
        }
        if (reports.isEmpty()) return false
        val counts = reports.groupingBy { it.image.file }.eachCount()
        val stale = mutableSetOf<ImageReport>()
        val confirmed = mutableSetOf<ImageReport>()
        for (report in reports) {
            val image = report.image
            if (image.owner != current.owner || image.workspaceId != current.index.workspaceId ||
                current.byId[image.assetId] != image.file || current.index.assets[image.assetId]?.mimeType != image.mimeType
            ) {
                stale.add(report)
                continue
            }
            if (verifiedFile == null && !current.verified.getValue(image.file).value) continue
            val unreadable = report.result == ReviewImageDecode.UNREADABLE
            if (counts[image.file] == 1 && (image.file in current.unreadable) == unreadable) {
                confirmed.add(report)
                continue
            }
            if (current.owner != preferences.mediaOwner()) return false
            val cached = try {
                mediaCache.findCachedReviewMediaAssetFile(image.assetId)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                Log.w("OfflineMedia", "event=image_report_failed asset=${image.assetId}", error)
                continue
            }
            if (cached?.identity(current.owner) == image) confirmed.add(report) else stale.add(report)
        }

        // Commit only after all suspending checks. Multiple asset IDs can share one verified file.
        return synchronized(imageReports) {
            if (current.owner != preferences.mediaOwner()) return false
            imageReports.values.removeAll(stale)
            val outcomes = imageReports.values.associateBy { it.image.file }.filterValues { it in confirmed }
            imageReports.keys.removeAll { it.file in outcomes }
            var changed = false
            for ((file, report) in outcomes) {
                val unreadable = report.result == ReviewImageDecode.UNREADABLE
                if ((file in current.unreadable) == unreadable) continue
                if (unreadable) current.unreadable.add(file) else current.unreadable.remove(file)
                changed = true
            }
            changed
        }
    }

    private fun saveUnreadable(current: OfflineMediaInventory) {
        val digests = current.unreadable.mapTo(mutableSetOf()) { it.sha }
        settings.edit().putStringSet(current.unreadableKey, digests).apply()
    }

    override fun classify(error: Throwable): OfflineMediaFailure = mediaFailure(error, status.value.online)

    private fun observeOwner(): Flow<MediaDownloadOwner> =
        combine(preferences.observeCloudSettings(), preferences.observeServerConfiguration()) { settings, server ->
            settings.mediaOwner(server)
        }.distinctUntilChanged()

    override fun observeReload(workspaceId: String, mediaAssetId: String): Flow<ReviewMediaAvailability> =
        inventory.flatMapLatest { current ->
            if (current == null) observeWithoutInventory(workspaceId, mediaAssetId)
            else observeInventoryFile(workspaceId, mediaAssetId)
        }.onStart {
            if (inventory.value != null && status.value.checking) {
                cachedAvailability(workspaceId, mediaAssetId)?.let { emit(it) }
            }
        }.distinctUntilChanged()

    private fun observeWithoutInventory(workspaceId: String, mediaAssetId: String): Flow<ReviewMediaAvailability> {
        val localChanges = merge(
            database.invalidationTracker.createFlow("media_assets", "workspaces", "app_local_settings").map { Unit },
            mediaCache.changes.map { Unit }
        )
        return combine(localChanges, observeOwner(), status) { _, owner, state ->
            if (owner.workspaceId != null && owner.workspaceId != workspaceId) return@combine ReviewMediaAvailability.Checking
            val cached = cachedAvailability(workspaceId, mediaAssetId)
            val error = state.scanFailure
            when {
                preferences.mediaOwner() != owner -> ReviewMediaAvailability.Checking
                cached != null -> cached
                error != null -> ReviewMediaAvailability.ScanFailed(error, ScanScope(owner), state.online)
                state.online && (owner.state == CloudAccountState.GUEST || owner.state == CloudAccountState.LINKED) ->
                    ReviewMediaAvailability.Pending
                else -> ReviewMediaAvailability.Checking
            }
        }
    }

    private suspend fun cachedAvailability(workspaceId: String, mediaAssetId: String): ReviewMediaAvailability? {
        val cached = try {
            mediaCache.findCachedReviewMediaAssetFile(mediaAssetId)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            Log.w("OfflineMedia", "event=review_inspection_failed asset=$mediaAssetId type=${error.javaClass.simpleName}")
            return ReviewMediaAvailability.Unavailable(classify(error))
        }
        if (cached?.mediaAsset?.workspaceId != workspaceId) return null
        return ReviewMediaAvailability.Available(cached.mediaAsset.sha256)
    }

    private fun observeInventoryFile(workspaceId: String, mediaAssetId: String): Flow<ReviewMediaAvailability> =
        combine(network, status) { _, _ ->
            changes.withLock {
                // A scan can replace the inventory while this observer waits for the lock.
                val current = inventory.value ?: return@withLock null
                val connection = network.value
                val state = status.value
                if (current.index.workspaceId != workspaceId || current.owner != preferences.mediaOwner()) {
                    return@withLock ReviewMediaAvailability.Checking
                }
                val file = current.byId[mediaAssetId]
                if (file == null) {
                    val asset = current.index.assets[mediaAssetId]
                    return@withLock ReviewMediaAvailability.Unavailable(
                        if (asset == null || asset.deletedAtMillis != null) OfflineMediaFailure.UNREGISTERED
                        else OfflineMediaFailure.CORRUPT
                    )
                }
                val failure = current.failure(file)
                when {
                    current.verified.getValue(file).value -> ReviewMediaAvailability.Available(file.sha)
                    failure != null && failure != OfflineMediaFailure.TEMPORARY && failure != OfflineMediaFailure.OFFLINE ->
                        ReviewMediaAvailability.Unavailable(failure)
                    storageLow -> ReviewMediaAvailability.Unavailable(OfflineMediaFailure.SPACE)
                    connection == MediaNetwork.OFFLINE -> ReviewMediaAvailability.Unavailable(OfflineMediaFailure.OFFLINE)
                    !connection.permits(state.allowCellular) -> ReviewMediaAvailability.WaitingForWifi
                    failure == OfflineMediaFailure.TEMPORARY || failure == OfflineMediaFailure.OFFLINE ->
                        ReviewMediaAvailability.Unavailable(OfflineMediaFailure.TEMPORARY)
                    current.owner.state != CloudAccountState.GUEST && current.owner.state != CloudAccountState.LINKED ->
                        ReviewMediaAvailability.Unavailable(OfflineMediaFailure.SYNCING)
                    else -> ReviewMediaAvailability.Pending
                }
            }
        }.filterNotNull()

    private suspend fun setSessionFailure(
        current: OfflineMediaInventory, files: Set<OfflineFile>, retryId: Long, failure: OfflineMediaFailure?
    ) {
        changes.withLock {
            val latest = inventory.value ?: return@withLock
            if (latest.index.workspaceId != current.index.workspaceId || latest.owner != current.owner ||
                latest.owner != preferences.mediaOwner() || retryId != retry.value
            ) return@withLock
            if (latest.setSessionFailure(files, failure)) {
                publish(latest)
            }
        }
    }

    suspend fun runDownloads(deadline: Long, passStartedAt: Long): MediaDownloadResult = withContext(Dispatchers.IO) {
        worker.withLock {
            status.first { !it.checking }
            val current = inventory.value ?: return@withLock if (status.value.scanFailure == null) {
                MediaDownloadResult.Complete
            } else MediaDownloadResult.Retry
            val workspace = current.index.workspaceId
            val now = System.currentTimeMillis()
            val pass = passStartedAt.coerceAtMost(now)
            // A pass can span workers. Even if dispatch outlasts backoff, give later files a turn first.
            val sessionFiles = mutableSetOf<OfflineFile>()
            val pending = changes.withLock {
                current.pending(reconnectedAt)
                    .onEach { sessionFiles.add(it.file) }
                    .filter { it.dueAt <= now && it.lastTurn < pass }
                    .sortedBy { it.lastTurn }.distinctBy { it.file }.associateByTo(linkedMapOf()) { it.file }
            }
            if (pending.isEmpty()) return@withLock nextPass(current)
            if (SystemClock.elapsedRealtime() >= deadline) return@withLock MediaDownloadResult.Retry
            val queueIds = review.observeReviewQueueHead().first()?.takeIf { it.workspaceId == workspace }
                ?.nextCards.orEmpty().take(2).map { it.cardId }
            mutableStatus.update { it.copy(downloading = true) }
            try {
                if (!permitted(workspace)) return@withLock MediaDownloadResult.Retry
                current.owner.requireCurrent(preferences)
                val retryId = changes.withLock { lastRetry }
                if (inventory.value !== current) return@withLock MediaDownloadResult.Continue(pass, 0L)
                val session = try {
                    mediaCache.openAutomaticSession(workspace)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    val failure = if (error.isMediaStorageFull()) OfflineMediaFailure.SPACE else OfflineMediaFailure.TEMPORARY
                    setSessionFailure(current, sessionFiles, retryId, failure)
                    throw error
                }
                current.owner.requireCurrent(preferences)
                setSessionFailure(current, sessionFiles, retryId, null)
                if (SystemClock.elapsedRealtime() >= deadline) return@withLock MediaDownloadResult.Retry
                var startedTransfer = false
                while (pending.isNotEmpty()) {
                    if (inventory.value !== current || SystemClock.elapsedRealtime() >= deadline) {
                        return@withLock MediaDownloadResult.Continue(pass, 0L)
                    }
                    if (!permitted(workspace)) return@withLock MediaDownloadResult.Retry
                    val cards = priority.value?.takeIf { it.first == workspace }?.second ?: queueIds
                    val file = current.priority(cards).firstOrNull { it in pending } ?: pending.keys.first()
                    val item = checkNotNull(pending.remove(file))
                    if (current.verified.getValue(file).value) continue
                    if (item.needsFreshWorker && startedTransfer) return@withLock MediaDownloadResult.Continue(pass, 0L)
                    startedTransfer = true
                    val failure = download(current, item, session, MediaDownloadBudget(deadline))
                    if (failure == OfflineMediaFailure.SPACE || failure == OfflineMediaFailure.OFFLINE) {
                        return@withLock MediaDownloadResult.Retry
                    }
                }
                nextPass(current)
            } finally {
                mutableStatus.update { it.copy(downloading = false) }
            }
        }
    }

    private suspend fun nextPass(current: OfflineMediaInventory): MediaDownloadResult = changes.withLock {
        val now = System.currentTimeMillis()
        if (inventory.value !== current) return@withLock MediaDownloadResult.Continue(now, 0L)
        val due = current.pending(reconnectedAt).minOfOrNull { it.dueAt } ?: return@withLock MediaDownloadResult.Complete
        MediaDownloadResult.Continue(now, (due - now).coerceAtLeast(0L))
    }

    private suspend fun permitted(workspace: String): Boolean {
        if (!connectivity.mediaNetwork().permits(status.value.allowCellular)) return false
        val owner = preferences.mediaOwner()
        return (owner.state == CloudAccountState.LINKED || owner.state == CloudAccountState.GUEST) &&
            loadCurrentWorkspaceOrNull(database, preferences)?.workspaceId == workspace
    }

    private suspend fun download(
        current: OfflineMediaInventory, item: PendingDownload, session: MediaDownloadSession, budget: MediaDownloadBudget
    ): OfflineMediaFailure? {
        val (file, asset) = item
        val failure = try {
            withContext(budget) {
                mediaCache.downloadOfflineMedia(asset, session) {
                    check(permitted(asset.workspaceId)) { "Bulk transfer paused" }
                }
            }
            changes.withLock {
                if (inventory.value === current) recordSuccess(current, file)
            }
            return null
        } catch (_: MediaBatchComplete) {
            null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            Log.w("OfflineMedia", "event=download_failed asset=${asset.mediaAssetId} type=${error.javaClass.simpleName}")
            mediaFailure(error, connectivity.mediaNetwork() != MediaNetwork.OFFLINE)
        }
        if (!permitted(asset.workspaceId)) return OfflineMediaFailure.OFFLINE
        session.checkOwner()
        changes.withLock {
            val latest = inventory.value
            if (latest != null && latest.owner == current.owner && latest.index.assets[asset.mediaAssetId] == asset &&
                latest.verified[file]?.value == false
            ) {
                recordAttempt(latest, file, asset, failure, budget)
            }
        }
        return failure
    }

    private suspend fun recordSuccess(current: OfflineMediaInventory, file: OfflineFile) {
        if (current.owner != preferences.mediaOwner()) return
        val verified = current.verified.getValue(file).value
        if (!verified) {
            val entries = current.files.getValue(file).mapNotNull { current.attempts.remove(it.mediaAssetId) }
            clear(current.index.workspaceId, entries)
        }
        val changed = applyImageReports(current, verifiedFile = file)
        if (current.owner != preferences.mediaOwner()) return
        if (!verified) current.mark(file, true, null)
        if (changed) saveUnreadable(current)
        if (!verified || changed) publish(current)
    }

    private suspend fun clear(workspace: String, entries: List<MediaTransferQueueEntity>) {
        entries.map { it.transferId }.chunked(500).forEach { database.mediaTransferDao().clearDownloads(workspace, it) }
    }

    private suspend fun recordAttempt(
        current: OfflineMediaInventory,
        file: OfflineFile,
        asset: MediaAssetEntity,
        failure: OfflineMediaFailure?,
        budget: MediaDownloadBudget
    ) {
        val previous = current.attempts[asset.mediaAssetId]
        val now = System.currentTimeMillis()
        val failures = previous?.attemptCount ?: 0
        val status = if (failure == null) MediaTransferStatus.QUEUED else MediaTransferStatus.FAILED
        val delay = if (failure == null) 0L else 30_000L shl failures.coerceIn(0, 9)
        val entry = MediaTransferQueueEntity(
            transferId = previous?.transferId ?: UUID.randomUUID().toString(),
            workspaceId = asset.workspaceId, mediaAssetId = asset.mediaAssetId,
            kind = MediaTransferKind.DOWNLOAD.wireKey, status = status.wireKey,
            sha256 = file.sha, mimeType = asset.mimeType, sizeBytes = file.size,
            localRelativePath = buildMediaBlobCacheRelativePath(file.sha),
            attemptCount = if (failure == null) failures else failures + 1, nextAttemptAtMillis = now + delay,
            lastError = failure?.downloadError(previous, budget),
            createdAtMillis = previous?.createdAtMillis ?: now, updatedAtMillis = now
        )
        val fileBlocked = failure == OfflineMediaFailure.SPACE || failure == OfflineMediaFailure.PROTECTED_ORIGINAL
        if (fileBlocked) {
            current.mark(file, false, failure)
            publish(current)
        }
        try {
            val saved = database.withTransaction {
                if (database.mediaAssetDao().loadMediaAsset(asset.mediaAssetId) != asset) return@withTransaction false
                database.mediaTransferDao().upsertMediaTransfer(entry)
                true
            }
            if (!saved) return
        } catch (error: Exception) {
            if (error.isMediaStorageFull()) {
                current.mark(file, false, OfflineMediaFailure.SPACE)
                publish(current)
            }
            throw error
        }
        current.attempts[asset.mediaAssetId] = entry
        if (!fileBlocked) {
            current.markUnavailable(file, null)
            publish(current)
        }
    }
}
