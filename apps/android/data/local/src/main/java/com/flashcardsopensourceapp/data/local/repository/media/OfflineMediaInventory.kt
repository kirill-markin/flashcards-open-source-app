package com.flashcardsopensourceapp.data.local.repository.media

import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaTransferQueueEntity
import com.flashcardsopensourceapp.data.local.model.media.ManagedMediaReferenceState
import com.flashcardsopensourceapp.data.local.model.media.MediaTransferStatus
import com.flashcardsopensourceapp.data.local.model.media.OfflineMediaFailure
import com.flashcardsopensourceapp.data.local.model.media.normalizeMediaSha256
import com.flashcardsopensourceapp.data.local.repository.review.LocalReviewRepository
import com.flashcardsopensourceapp.data.local.repository.review.MediaDownloadOwner
import com.flashcardsopensourceapp.data.local.repository.review.MediaFileState
import kotlinx.coroutines.flow.MutableStateFlow

internal data class OfflineFile(val sha: String, val size: Long)

internal data class PendingDownload(
    val file: OfflineFile, val asset: MediaAssetEntity, val dueAt: Long, val lastTurn: Long,
    val needsFreshWorker: Boolean
)

internal data class OfflineMediaCounts(
    val total: Int,
    val available: Int,
    val bytes: Long,
    val downloadable: Int,
    val failures: Map<OfflineMediaFailure, Int>
)

internal class OfflineMediaInventory(
    val index: OfflineMediaIndex,
    val owner: MediaDownloadOwner,
    val files: Map<OfflineFile, List<MediaAssetEntity>>,
    private val unresolved: List<OfflineMediaFailure>,
    val attempts: MutableMap<String, MediaTransferQueueEntity>
) {
    val filesByDigest = files.keys.groupBy { it.sha }
    val byId = files.flatMap { (file, assets) -> assets.map { it.mediaAssetId to file } }.toMap()
    val verified = files.keys.associateWith { MutableStateFlow(false) }
    private val errors = mutableMapOf<OfflineFile, OfflineMediaFailure>()
    private val failureCounts = unresolved.groupingBy { it }.eachCount().toMutableMap()
    private val sessionErrors = mutableSetOf<OfflineFile>()
    val unreadable = mutableSetOf<OfflineFile>()
    private var available = 0
    private var bytes = 0L

    fun failure(file: OfflineFile): OfflineMediaFailure? = errors[file]

    fun inheritSessionErrors(previous: OfflineMediaInventory) {
        for (file in previous.sessionErrors) {
            setSessionFailure(file, previous.errors.getValue(file))
        }
    }

    fun setSessionFailure(files: Set<OfflineFile>, failure: OfflineMediaFailure?): Boolean {
        if (failure == null && sessionErrors.isEmpty()) return false
        var changed = false
        for (file in files) {
            if (setSessionFailure(file, failure)) changed = true
        }
        return changed
    }

    private fun setSessionFailure(file: OfflineFile, failure: OfflineMediaFailure?): Boolean {
        if (verified[file]?.value != false || (file in errors && file !in sessionErrors)) return false
        if (errors[file] == failure) return false
        mark(file, false, failure)
        if (failure != null) sessionErrors.add(file)
        return true
    }

    fun counts(): OfflineMediaCounts {
        val failures = failureCounts.toMutableMap()
        if (unreadable.isNotEmpty()) {
            val reason = OfflineMediaFailure.CORRUPT
            failures[reason] = failures.getOrDefault(reason, 0) + unreadable.size
        }
        val downloadable = files.size - available - (failures[OfflineMediaFailure.PROTECTED_ORIGINAL] ?: 0) -
            (failures[OfflineMediaFailure.SYNCING] ?: 0)
        return OfflineMediaCounts(files.size + unresolved.size, available - unreadable.size, bytes, downloadable, failures)
    }

    fun mark(file: OfflineFile, ready: Boolean, failure: OfflineMediaFailure?) {
        val state = verified.getValue(file)
        if (!ready) unreadable.remove(file)
        if (state.value != ready) {
            available += if (ready) 1 else -1
            bytes += if (ready) file.size else -file.size
            state.value = ready
        }
        sessionErrors.remove(file)
        errors.remove(file)?.let { previous ->
            val count = failureCounts.getValue(previous) - 1
            if (count == 0) failureCounts.remove(previous) else failureCounts[previous] = count
        }
        if (failure != null) {
            errors[file] = failure
            failureCounts[failure] = (failureCounts[failure] ?: 0) + 1
        }
    }

    fun markUnavailable(file: OfflineFile, localFailure: OfflineMediaFailure?) {
        val sources = files.getValue(file)
        val lastCheckpoint = sources.maxOfOrNull { asset ->
            attempts[asset.mediaAssetId]?.takeIf { it.status == MediaTransferStatus.QUEUED.wireKey }?.updatedAtMillis ?: 0L
        } ?: 0L
        val failures = sources.mapNotNull { asset ->
            val entry = attempts[asset.mediaAssetId]
            when (val failure = entry?.downloadFailure) {
                OfflineMediaFailure.SPACE -> failure.takeIf { entry.updatedAtMillis >= lastCheckpoint }
                OfflineMediaFailure.RANGE_UNSUPPORTED ->
                    if (entry.needsFreshWorker) OfflineMediaFailure.TEMPORARY else failure
                OfflineMediaFailure.PROTECTED_ORIGINAL -> null
                else -> failure
            }
        }
        val failure = when {
            localFailure == OfflineMediaFailure.PROTECTED_ORIGINAL || errors[file] == OfflineMediaFailure.PROTECTED_ORIGINAL ->
                OfflineMediaFailure.PROTECTED_ORIGINAL
            OfflineMediaFailure.SPACE in failures -> OfflineMediaFailure.SPACE
            failures.size < sources.size -> localFailure
            else -> failures.firstOrNull { it != OfflineMediaFailure.MISSING && it != OfflineMediaFailure.RANGE_UNSUPPORTED }
                ?: failures.firstOrNull { it != OfflineMediaFailure.MISSING } ?: OfflineMediaFailure.MISSING
        }
        mark(file, false, failure)
    }

    fun pending(reconnectedAt: Long): Sequence<PendingDownload> = files.asSequence().flatMap { (file, assets) ->
        if (verified.getValue(file).value || errors[file] == OfflineMediaFailure.PROTECTED_ORIGINAL) {
            return@flatMap emptySequence()
        }
        assets.asSequence().mapNotNull { asset ->
            val entry = attempts[asset.mediaAssetId]
            val dueAt = when (entry?.downloadFailure) {
                OfflineMediaFailure.MISSING -> return@mapNotNull null
                OfflineMediaFailure.RANGE_UNSUPPORTED ->
                    if (entry.needsFreshWorker) entry.nextAttemptAtMillis else return@mapNotNull null
                OfflineMediaFailure.TEMPORARY, OfflineMediaFailure.OFFLINE ->
                    if (entry.updatedAtMillis < reconnectedAt) 0L else entry.nextAttemptAtMillis
                OfflineMediaFailure.PROTECTED_ORIGINAL -> 0L
                else -> entry?.nextAttemptAtMillis ?: 0L
            }
            PendingDownload(file, asset, dueAt, entry?.updatedAtMillis ?: 0L, entry?.needsFreshWorker == true)
        }
    }

    fun priority(cardIds: List<String>): Sequence<OfflineFile> =
        cardIds.asSequence().flatMap { index.references[it].orEmpty() }.mapNotNull { byId[it.mediaAssetId] }
}

internal suspend fun inspectOfflineMedia(
    index: OfflineMediaIndex,
    owner: MediaDownloadOwner,
    review: LocalReviewRepository,
    attempts: List<MediaTransferQueueEntity>
): OfflineMediaInventory {
    val unresolved = mutableListOf<OfflineMediaFailure>()
    val files = linkedMapOf<OfflineFile, MutableList<MediaAssetEntity>>()
    for ((id, links) in index.references.values.flatten().distinct().groupBy { it.mediaAssetId }) {
        val states = links.map { it.state }
        if (ManagedMediaReferenceState.PENDING in states) unresolved.add(OfflineMediaFailure.GENERATION_PENDING)
        if (ManagedMediaReferenceState.FAILED in states) unresolved.add(OfflineMediaFailure.GENERATION_FAILED)
        if (ManagedMediaReferenceState.READY !in states) continue
        val asset = index.assets[id]
        if (asset == null || asset.deletedAtMillis != null) {
            unresolved.add(OfflineMediaFailure.UNREGISTERED)
            continue
        }
        val sha = try {
            normalizeMediaSha256(asset.sha256)
        } catch (_: IllegalArgumentException) {
            unresolved.add(OfflineMediaFailure.CORRUPT)
            continue
        }
        if (asset.sizeBytes < 0 || asset.mimeType.isBlank()) {
            unresolved.add(OfflineMediaFailure.CORRUPT)
            continue
        }
        files.getOrPut(OfflineFile(sha, asset.sizeBytes)) { mutableListOf() }.add(asset)
    }
    val inventory = OfflineMediaInventory(index, owner, files, unresolved, mutableMapOf())
    val previous = attempts.associateBy { it.mediaAssetId }
    for ((file, assets) in files) {
        val state = review.inspectMediaFile(assets.first())
        if (state == MediaFileState.VERIFIED) {
            inventory.mark(file, true, null)
            continue
        }
        for (asset in assets) {
            val entry = previous[asset.mediaAssetId] ?: continue
            if (entry.sha256 == file.sha && entry.sizeBytes == file.size) inventory.attempts[asset.mediaAssetId] = entry
        }
        val localFailure = when {
            state != MediaFileState.CORRUPT -> null
            file.sha in index.unsent -> OfflineMediaFailure.PROTECTED_ORIGINAL
            else -> OfflineMediaFailure.CORRUPT
        }
        inventory.markUnavailable(file, localFailure)
    }
    return inventory
}
