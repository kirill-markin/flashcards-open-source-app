package com.flashcardsopensourceapp.data.local.repository.review

import android.system.Os
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.model.media.normalizeMediaSha256
import java.io.File
import java.util.concurrent.ConcurrentHashMap

internal enum class MediaFileState { ABSENT, CORRUPT, VERIFIED }

// A full digest check on first use, then reuse it only for the same unchanged inode.
internal class VerifiedMediaFiles {
    private data class Stamp(val inode: Long, val seconds: Long, val nanos: Long, val size: Long)

    private val verified = ConcurrentHashMap<String, Stamp>()

    private fun stamp(file: File): Stamp {
        val stat = Os.stat(file.absolutePath)
        return Stamp(stat.st_ino, stat.st_ctim.tv_sec, stat.st_ctim.tv_nsec, stat.st_size)
    }

    suspend fun inspect(file: File, asset: MediaAssetEntity): MediaFileState {
        if (!file.exists()) return MediaFileState.ABSENT
        if (!file.isFile || file.length() != asset.sizeBytes) return MediaFileState.CORRUPT
        val sha = normalizeMediaSha256(asset.sha256)
        val before = stamp(file)
        if (verified[sha] == before) return MediaFileState.VERIFIED
        try {
            verifyReviewMediaFile(file, asset.sizeBytes, sha)
        } catch (_: ReviewMediaAssetDownloadValidationException) {
            return MediaFileState.CORRUPT
        }
        if (stamp(file) != before) return MediaFileState.CORRUPT
        verified[sha] = before
        return MediaFileState.VERIFIED
    }
}
