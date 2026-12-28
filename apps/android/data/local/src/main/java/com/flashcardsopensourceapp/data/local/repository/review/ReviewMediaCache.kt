package com.flashcardsopensourceapp.data.local.repository.review

import android.net.Uri
import android.util.Log
import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaBlobCacheEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.model.media.MediaAsset
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetDownloadUrl
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.media.buildMediaBlobCacheRelativePath
import com.flashcardsopensourceapp.data.local.model.media.normalizeMediaSha256
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.loadCurrentWorkspaceOrNull
import com.flashcardsopensourceapp.data.local.repository.media.MediaStillSyncingException
import com.flashcardsopensourceapp.data.local.repository.media.MediaStorageFullException
import com.flashcardsopensourceapp.data.local.repository.media.ProtectedMediaOriginalException
import com.flashcardsopensourceapp.data.local.repository.media.isMediaStorageFull
import java.io.File
import java.io.IOException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

internal class ReviewMediaCache(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val mediaAssetFileCacheRootDirectory: File,
    private val mediaAssetDownloadUrlLoader: ReviewMediaAssetDownloadUrlLoader,
    private val mediaAssetDownloader: ReviewMediaAssetDownloader
) {
    private val mediaAssetDownloadLocksMutex = Mutex()
    private val mediaAssetDownloadLocks: MutableMap<String, Mutex> = mutableMapOf()
    private val verifiedFiles = VerifiedMediaFiles()
    private val mutableChanges = MutableSharedFlow<String>(extraBufferCapacity = 32)
    val changes: SharedFlow<String> = mutableChanges.asSharedFlow()

    suspend fun loadReviewMediaAssetDownloadUrl(mediaAssetId: String): MediaAssetDownloadUrl {
        val reviewMediaAsset: ReviewMediaAssetLookup = loadActiveReviewMediaAsset(mediaAssetId = mediaAssetId)

        val downloadUrl: MediaAssetDownloadUrl = mediaAssetDownloadUrlLoader.loadMediaAssetDownloadUrl(
            workspaceId = reviewMediaAsset.workspaceId,
            mediaAssetId = reviewMediaAsset.mediaAsset.mediaAssetId
        )
        return validateReviewMediaAssetDownloadUrl(
            downloadUrl = downloadUrl,
            mediaAsset = reviewMediaAsset.mediaAsset,
            workspaceId = reviewMediaAsset.workspaceId
        )
    }

    suspend fun inspectMediaFile(asset: MediaAssetEntity): MediaFileState {
        return try {
            val sha = normalizeMediaSha256(asset.sha256)
            val file = resolveMediaBlobCacheFile(buildMediaBlobCacheRelativePath(sha))
            val lock = mediaDownloadLock(sha)
            if (!lock.tryLock()) return verifiedFiles.inspect(file, asset)
            try {
                val state = inspectLockedTarget(file, asset)
                if (state == MediaFileState.VERIFIED || recoverMediaFile(asset, sha, file)) MediaFileState.VERIFIED else state
            } finally {
                lock.unlock()
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            if (error.isMediaStorageFull()) throw error
            Log.w("OfflineMedia", "event=inspect_failed sha=${asset.sha256} type=${error.javaClass.simpleName}")
            MediaFileState.CORRUPT
        }
    }

    suspend fun findCachedReviewMediaAssetFile(mediaAssetId: String): ReviewMediaAssetFile? =
        withContext(Dispatchers.IO) {
            val owner = preferencesStore.mediaOwner()
            val asset = loadActiveReviewMediaAsset(mediaAssetId).mediaAsset
            val sha = normalizeMediaSha256(asset.sha256)
            val file = resolveMediaBlobCacheFile(buildMediaBlobCacheRelativePath(sha))
            if (verifiedFiles.inspect(file, asset) != MediaFileState.VERIFIED) return@withContext null
            requireActiveMedia(asset)
            owner.requireCurrent(preferencesStore)
            ReviewMediaAssetFile(toMediaAsset(asset), Uri.fromFile(file).toString())
        }

    suspend fun loadCachedReviewMediaAssetFile(mediaAssetId: String): ReviewMediaAssetFile =
        findCachedReviewMediaAssetFile(mediaAssetId)
            ?: throw ReviewMediaAssetDownloadValidationException("No verified local file for media asset $mediaAssetId")

    suspend fun loadReviewMediaAssetFile(mediaAssetId: String): ReviewMediaAssetFile =
        withContext(Dispatchers.IO) {
            val asset = loadActiveReviewMediaAsset(mediaAssetId).mediaAsset
            try {
                loadMediaFile(asset, { mediaAssetDownloadUrlLoader.openSession(asset.workspaceId) }) {}
            } finally {
                mutableChanges.emit(asset.sha256.lowercase())
            }
        }

    suspend fun openAutomaticSession(workspaceId: String): MediaDownloadSession =
        mediaAssetDownloadUrlLoader.openAutomaticSession(workspaceId)

    suspend fun downloadOfflineMedia(
        asset: MediaAssetEntity,
        session: MediaDownloadSession,
        checkTransfer: suspend () -> Unit
    ) {
        loadMediaFile(asset, { session }, checkTransfer)
        mutableChanges.emit(normalizeMediaSha256(asset.sha256))
    }

    private suspend fun loadMediaFile(
        asset: MediaAssetEntity,
        openSession: suspend () -> MediaDownloadSession,
        checkTransfer: suspend () -> Unit
    ): ReviewMediaAssetFile {
        val sha = normalizeMediaSha256(asset.sha256)
        val owner = preferencesStore.mediaOwner()
        val lock = mediaDownloadLock(sha)
        val cached = lock.withLock { loadUsableCachedReviewMediaFile(asset, sha) }
        val file = cached ?: run {
            // Workspace forks can hold the cloud lock while loading files. Acquire credentials
            // outside the digest lock and release the cloud lock before requesting any bytes.
            checkTransfer()
            val session = openSession()
            owner.requireCurrent(preferencesStore)
            val url = validateReviewMediaAssetDownloadUrl(session.loadUrl(asset.mediaAssetId), asset, asset.workspaceId)
            lock.withLock {
                checkTransfer()
                session.checkOwner()
                loadUsableCachedReviewMediaFile(asset, sha) ?: downloadReviewMediaFile(asset, sha, url, owner) {
                    checkTransfer()
                    session.checkOwner()
                }
            }
        }
        owner.requireCurrent(preferencesStore)
        return ReviewMediaAssetFile(toMediaAsset(asset), Uri.fromFile(file).toString())
    }

    private suspend fun loadActiveReviewMediaAsset(mediaAssetId: String): ReviewMediaAssetLookup {
        val normalizedMediaAssetId = mediaAssetId.trim()
        require(normalizedMediaAssetId.isNotEmpty()) {
            "Managed media download requires a media asset id."
        }

        val workspace: WorkspaceEntity = requireNotNull(
            loadCurrentWorkspaceOrNull(
                database = database,
                preferencesStore = preferencesStore
            )
        ) {
            "Managed media download requires an active workspace."
        }
        val mediaAsset = database.mediaAssetDao().loadMediaAsset(normalizedMediaAssetId)
            ?: throw MediaStillSyncingException()
        require(mediaAsset.workspaceId == workspace.workspaceId) {
            "Cannot load media asset '${mediaAsset.mediaAssetId}' from workspace '${mediaAsset.workspaceId}' " +
                "while current workspace is '${workspace.workspaceId}'."
        }
        require(mediaAsset.deletedAtMillis == null) {
            "Cannot load deleted media asset: ${mediaAsset.mediaAssetId}"
        }

        return ReviewMediaAssetLookup(
            workspaceId = workspace.workspaceId,
            mediaAsset = mediaAsset
        )
    }

    private suspend fun mediaDownloadLock(sha256: String): Mutex {
        return mediaAssetDownloadLocksMutex.withLock {
            mediaAssetDownloadLocks.getOrPut(sha256) {
                Mutex()
            }
        }
    }

    private suspend fun loadUsableCachedReviewMediaFile(asset: MediaAssetEntity, sha: String): File? {
        val path = buildMediaBlobCacheRelativePath(sha)
        val file = resolveMediaBlobCacheFile(path)
        if (inspectLockedTarget(file, asset) != MediaFileState.VERIFIED) {
            requireReplaceable(file, sha)
            return if (recoverMediaFile(asset, sha, file)) file else null
        }
        val dao = database.mediaTransferDao()
        val entry = dao.loadMediaBlobCache(sha)
        if (entry == null || entry.localRelativePath != path || entry.sizeBytes != asset.sizeBytes) {
            // A process can die between the atomic rename and the Room commit.
            database.withTransaction {
                requireActiveMedia(asset)
                registerMediaFile(asset, sha, path)
            }
        } else {
            dao.updateMediaBlobCacheLastAccessed(sha, System.currentTimeMillis())
        }
        return file
    }

    private suspend fun requireActiveMedia(asset: MediaAssetEntity) {
        check(loadCurrentWorkspaceOrNull(database, preferencesStore)?.workspaceId == asset.workspaceId &&
            database.mediaAssetDao().loadMediaAsset(asset.mediaAssetId) == asset
        ) { "Managed media changed during download: ${asset.mediaAssetId}" }
    }

    private suspend fun registerMediaFile(asset: MediaAssetEntity, sha: String, path: String) {
        val now = System.currentTimeMillis()
        database.mediaTransferDao().upsertMediaBlobCache(
            MediaBlobCacheEntity(sha, asset.mimeType, asset.sizeBytes, path, now, now, asset.mediaAssetId)
        )
    }

    private fun stagedFile(target: File) = File(target.parentFile, "${target.name}.download")

    private suspend fun requireReplaceable(file: File, sha: String) {
        if (file.exists() && database.mediaAssetDao().hasUnsentOriginal(sha)) throw ProtectedMediaOriginalException()
    }

    private suspend fun inspectLockedTarget(target: File, asset: MediaAssetEntity): MediaFileState {
        val state = verifiedFiles.inspect(target, asset)
        if (state == MediaFileState.VERIFIED) {
            val staged = stagedFile(target)
            for (duplicate in listOf(staged, resolvePartialReviewMediaDownloadFile(staged))) {
                if (duplicate.isFile && !duplicate.delete()) {
                    Log.w("OfflineMedia", "event=duplicate_cleanup_failed sha=${asset.sha256}")
                }
            }
        }
        return state
    }

    private suspend fun recoverMediaFile(asset: MediaAssetEntity, sha: String, target: File): Boolean {
        val staged = stagedFile(target)
        val partial = resolvePartialReviewMediaDownloadFile(staged)
        val owner = preferencesStore.mediaOwner()
        for (candidate in listOf(staged, partial)) {
            if (!candidate.isFile || (candidate == partial && candidate.length() != asset.sizeBytes)) continue
            if (verifiedFiles.inspect(candidate, asset) == MediaFileState.VERIFIED) {
                publishMediaFile(asset, sha, candidate, target, owner)
                return true
            }
            if (!candidate.delete()) throw IOException("Cannot discard corrupt managed media download: $candidate")
        }
        return false
    }

    private suspend fun publishMediaFile(
        asset: MediaAssetEntity, sha: String, staged: File, target: File, owner: MediaDownloadOwner
    ) {
        try {
            database.withTransaction {
                requireActiveMedia(asset)
                requireReplaceable(target, sha)
                preferencesStore.requirePersistedCloudSettings()
                // Settings and server changes publish under the same monitor. Never acquire the
                // cloud operation lock here: the digest lock is held.
                synchronized(preferencesStore) {
                    owner.requireCurrent(preferencesStore)
                    moveReviewMediaFileIntoCacheAtomically(staged, target)
                }
                registerMediaFile(asset, sha, buildMediaBlobCacheRelativePath(sha))
            }
        } catch (error: ProtectedMediaOriginalException) {
            // Authoring may have published the same digest while the network transfer was running.
            if (inspectLockedTarget(target, asset) != MediaFileState.VERIFIED) throw error
        }
    }

    private suspend fun downloadReviewMediaFile(
        mediaAsset: MediaAssetEntity,
        sha256: String,
        downloadUrl: MediaAssetDownloadUrl,
        owner: MediaDownloadOwner,
        checkTransfer: suspend () -> Unit
    ): File {
        val target = resolveMediaBlobCacheFile(buildMediaBlobCacheRelativePath(sha256))
        val parentDirectory = requireNotNull(target.parentFile)
        if (!parentDirectory.isDirectory && !parentDirectory.mkdirs() && !parentDirectory.isDirectory) {
            if (mediaAssetFileCacheRootDirectory.usableSpace == 0L) throw MediaStorageFullException()
            throw IOException("Cannot create managed media cache directory: ${parentDirectory.absolutePath}")
        }
        val staged = stagedFile(target)
        val partial = resolvePartialReviewMediaDownloadFile(staged)
        if (mediaAsset.sizeBytes - partial.length() > parentDirectory.usableSpace) throw MediaStorageFullException()
        val downloaded = mediaAssetDownloader.downloadMediaAsset(downloadUrl.url, staged, mediaAsset.sizeBytes, sha256)
        validateDownloadedReviewMediaAsset(downloaded, mediaAsset, sha256)
        checkTransfer()
        publishMediaFile(mediaAsset, sha256, staged, target, owner)
        return target
    }

    private fun resolveMediaBlobCacheFile(localRelativePath: String): File {
        val cacheRootDirectory = mediaAssetFileCacheRootDirectory.canonicalFile
        val cacheFile = File(cacheRootDirectory, localRelativePath).canonicalFile
        val cacheRootPath = cacheRootDirectory.path
        val cacheFilePath = cacheFile.path
        require(cacheFilePath == cacheRootPath || cacheFilePath.startsWith(prefix = "$cacheRootPath${File.separator}")) {
            "Managed media cache path escapes cache root: root='$cacheRootPath' relativePath='$localRelativePath'."
        }
        return cacheFile
    }

    private fun validateDownloadedReviewMediaAsset(
        downloadedMediaAsset: DownloadedReviewMediaAsset,
        mediaAsset: MediaAssetEntity,
        sha256: String
    ): Unit {
        check(downloadedMediaAsset.sizeBytes == mediaAsset.sizeBytes) {
            "Managed media download size mismatch for asset '${mediaAsset.mediaAssetId}': " +
                "expected ${mediaAsset.sizeBytes} byte(s) but received ${downloadedMediaAsset.sizeBytes} byte(s)."
        }
        check(downloadedMediaAsset.sha256 == sha256) {
            "Managed media download SHA-256 mismatch for asset '${mediaAsset.mediaAssetId}': " +
                "expected '$sha256' but received '${downloadedMediaAsset.sha256}'."
        }
    }

    private fun moveReviewMediaFileIntoCacheAtomically(
        temporaryFile: File,
        targetFile: File
    ): Unit {
        try {
            Files.move(
                temporaryFile.toPath(),
                targetFile.toPath(),
                StandardCopyOption.ATOMIC_MOVE
            )
        } catch (error: AtomicMoveNotSupportedException) {
            throw IOException(
                "Atomic managed media cache move is not supported from temporary file " +
                    "'${temporaryFile.absolutePath}' to '${targetFile.absolutePath}'.",
                error
            )
        }
    }
}

private data class ReviewMediaAssetLookup(
    val workspaceId: String,
    val mediaAsset: MediaAssetEntity
)

internal fun toMediaAsset(mediaAsset: MediaAssetEntity): MediaAsset {
    return MediaAsset(
        mediaAssetId = mediaAsset.mediaAssetId,
        workspaceId = mediaAsset.workspaceId,
        mimeType = mediaAsset.mimeType,
        sizeBytes = mediaAsset.sizeBytes,
        sha256 = mediaAsset.sha256,
        sourceUrl = mediaAsset.sourceUrl,
        createdAtMillis = mediaAsset.createdAtMillis,
        clientUpdatedAtMillis = mediaAsset.clientUpdatedAtMillis,
        lastModifiedByReplicaId = mediaAsset.lastModifiedByReplicaId,
        lastOperationId = mediaAsset.lastOperationId,
        updatedAtMillis = mediaAsset.updatedAtMillis,
        deletedAtMillis = mediaAsset.deletedAtMillis
    )
}

private fun validateReviewMediaAssetDownloadUrl(
    downloadUrl: MediaAssetDownloadUrl,
    mediaAsset: MediaAssetEntity,
    workspaceId: String
): MediaAssetDownloadUrl {
    val responseMediaAsset: MediaAsset = downloadUrl.mediaAsset
    check(responseMediaAsset.mediaAssetId == mediaAsset.mediaAssetId) {
        "Media asset download URL response asset mismatch: expected '${mediaAsset.mediaAssetId}' " +
            "but received '${responseMediaAsset.mediaAssetId}'."
    }
    check(responseMediaAsset.workspaceId == workspaceId) {
        "Media asset download URL response workspace mismatch for asset '${mediaAsset.mediaAssetId}': " +
            "expected '$workspaceId' but received '${responseMediaAsset.workspaceId}'."
    }
    check(responseMediaAsset.deletedAtMillis == null) {
        "Media asset download URL response returned deleted media asset '${responseMediaAsset.mediaAssetId}' " +
            "with deletedAtMillis=${responseMediaAsset.deletedAtMillis}."
    }
    if (responseMediaAsset.sizeBytes != mediaAsset.sizeBytes ||
        normalizeMediaSha256(responseMediaAsset.sha256) != normalizeMediaSha256(mediaAsset.sha256)
    ) throw MediaStillSyncingException()
    return downloadUrl.copy(mediaAsset = toMediaAsset(mediaAsset = mediaAsset))
}
