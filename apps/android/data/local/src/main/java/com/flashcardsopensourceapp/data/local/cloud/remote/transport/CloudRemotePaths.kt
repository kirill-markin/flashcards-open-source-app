package com.flashcardsopensourceapp.data.local.cloud.remote.transport

import java.net.URLEncoder
import java.nio.charset.StandardCharsets

internal fun buildPaginatedCloudPath(basePath: String, cursor: String?): String {
    val query = if (cursor == null) {
        "limit=100"
    } else {
        "limit=100&cursor=${encodeCloudQueryValue(value = cursor)}"
    }
    return "$basePath?$query"
}

internal fun buildProgressSummaryCloudPath(timeZone: String): String {
    return buildString {
        append("/me/progress/summary?timeZone=")
        append(encodeCloudQueryValue(value = timeZone))
    }
}

internal fun buildProgressSeriesCloudPath(
    timeZone: String,
    from: String,
    to: String
): String {
    return buildString {
        append("/me/progress/series?timeZone=")
        append(encodeCloudQueryValue(value = timeZone))
        append("&from=")
        append(encodeCloudQueryValue(value = from))
        append("&to=")
        append(encodeCloudQueryValue(value = to))
    }
}

internal fun buildProgressReviewScheduleCloudPath(timeZone: String): String {
    return buildString {
        append("/me/progress/review-schedule?timeZone=")
        append(encodeCloudQueryValue(value = timeZone))
    }
}

internal fun buildProgressLeaderboardCloudPath(): String {
    return "/me/progress/leaderboard"
}

internal fun buildProgressStreakLeaderboardCloudPath(): String {
    return "/me/progress/leaderboards/streak"
}

internal fun buildProgressLeaderboardProfileCloudPath(publicProfileId: String): String {
    require(publicProfileId.isNotBlank()) {
        "Progress leaderboard profile publicProfileId must not be blank."
    }
    return "/me/progress/leaderboards/profiles/${encodeCloudPathSegment(value = publicProfileId)}"
}

internal fun buildCommunityProfileCloudPath(): String {
    return "/me/community/profile"
}

internal fun buildCommunityFriendInvitationsCloudPath(): String {
    return "/me/community/friend-invitations"
}

internal fun buildMediaAssetDownloadUrlCloudPath(
    workspaceId: String,
    mediaAssetId: String
): String {
    require(workspaceId.isNotBlank()) {
        "Media asset download URL path requires a workspace id."
    }
    require(mediaAssetId.isNotBlank()) {
        "Media asset download URL path requires a media asset id."
    }
    return "/workspaces/${encodeCloudPathSegment(value = workspaceId)}" +
        "/media-assets/${encodeCloudPathSegment(value = mediaAssetId)}/download-url"
}

internal fun buildMediaAssetUploadSessionCreateCloudPath(workspaceId: String): String {
    require(workspaceId.isNotBlank()) {
        "Media asset upload session create path requires a workspace id."
    }
    return "/workspaces/${encodeCloudPathSegment(value = workspaceId)}/media-assets/upload-sessions"
}

internal fun buildMediaAssetUploadSessionPartsCloudPath(
    workspaceId: String,
    sessionId: String
): String {
    require(workspaceId.isNotBlank()) {
        "Media asset upload session parts path requires a workspace id."
    }
    require(sessionId.isNotBlank()) {
        "Media asset upload session parts path requires a session id."
    }
    return "/workspaces/${encodeCloudPathSegment(value = workspaceId)}" +
        "/media-assets/upload-sessions/${encodeCloudPathSegment(value = sessionId)}/parts"
}

internal fun buildMediaAssetUploadSessionCompleteCloudPath(
    workspaceId: String,
    sessionId: String
): String {
    require(workspaceId.isNotBlank()) {
        "Media asset upload session complete path requires a workspace id."
    }
    require(sessionId.isNotBlank()) {
        "Media asset upload session complete path requires a session id."
    }
    return "/workspaces/${encodeCloudPathSegment(value = workspaceId)}" +
        "/media-assets/upload-sessions/${encodeCloudPathSegment(value = sessionId)}/complete"
}

internal fun buildMediaAssetUploadSessionAbortCloudPath(
    workspaceId: String,
    sessionId: String
): String {
    require(workspaceId.isNotBlank()) {
        "Media asset upload session abort path requires a workspace id."
    }
    require(sessionId.isNotBlank()) {
        "Media asset upload session abort path requires a session id."
    }
    return "/workspaces/${encodeCloudPathSegment(value = workspaceId)}" +
        "/media-assets/upload-sessions/${encodeCloudPathSegment(value = sessionId)}/abort"
}

internal fun buildWorkspacePackageImportPreviewCloudPath(workspaceId: String): String {
    require(workspaceId.isNotBlank()) {
        "Workspace package import preview path requires a workspace id."
    }
    return "/workspaces/${encodeCloudPathSegment(value = workspaceId)}/packages/import/preview"
}

internal fun buildWorkspacePackageImportCloudPath(workspaceId: String): String {
    require(workspaceId.isNotBlank()) {
        "Workspace package import path requires a workspace id."
    }
    return "/workspaces/${encodeCloudPathSegment(value = workspaceId)}/packages/import"
}

internal fun buildWorkspacePackageExportPreviewCloudPath(workspaceId: String): String {
    require(workspaceId.isNotBlank()) {
        "Workspace package export preview path requires a workspace id."
    }
    return "/workspaces/${encodeCloudPathSegment(value = workspaceId)}/packages/export/preview"
}

internal fun buildWorkspacePackageExportCloudPath(workspaceId: String): String {
    require(workspaceId.isNotBlank()) {
        "Workspace package export path requires a workspace id."
    }
    return "/workspaces/${encodeCloudPathSegment(value = workspaceId)}/packages/export"
}

internal fun buildFeedbackPromptEventCloudPath(expectedAccountId: String): String {
    val accountId = encodeCloudQueryValue(expectedAccountId)
    return "/feedback/prompt-events?expectedAccountId=$accountId"
}

private fun encodeCloudQueryValue(value: String): String {
    return URLEncoder.encode(value, StandardCharsets.UTF_8.name())
}

private fun encodeCloudPathSegment(value: String): String {
    return URLEncoder.encode(value, StandardCharsets.UTF_8.name())
        .replace(oldValue = "+", newValue = "%20")
}
