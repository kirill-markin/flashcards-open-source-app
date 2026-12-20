import Foundation

enum ReviewMediaRequest {
    case automatic
    case downloadFile(asset: MediaAsset, ownerRevision: UUID)
}

enum ReviewManagedMediaUnavailableReason: Error, Hashable, Sendable {
    case missingRegistry, offline, temporary, missing, space, corrupt
    case cacheOrDownloadUnavailable, queued, waitingForWiFi, constrained

    var offersDownload: Bool {
        self == .queued || self == .waitingForWiFi || self == .constrained
    }

    var message: String {
        switch self {
        case .queued: String(localized: "Loading media...", table: "ReviewCards")
        case .waitingForWiFi: aiSettingsLocalized("offlineMedia.wifiWaiting", "Waiting for Wi-Fi")
        case .constrained: aiSettingsLocalized("offlineMedia.lowDataMode", "Downloads paused by Low Data Mode")
        case .missingRegistry: aiSettingsLocalized("offlineMedia.syncing", "Media still syncing")
        case .offline: aiSettingsLocalized("offlineMedia.offline", "Offline. File not downloaded.")
        case .temporary, .cacheOrDownloadUnavailable: aiSettingsLocalized("offlineMedia.temporary", "Download failed. Try again.")
        case .missing: aiSettingsLocalized("offlineMedia.missing", "File not found on the server.")
        case .space: aiSettingsLocalized("offlineMedia.space", "Not enough free space.")
        case .corrupt: aiSettingsLocalized("offlineMedia.corrupt", "File could not be opened.")
        }
    }
}

func mediaFailureReason(_ error: Error) -> ReviewManagedMediaUnavailableReason {
    if let reason = error as? ReviewManagedMediaUnavailableReason { return reason }
    if mediaStorageFull(error) { return .space }
    if (error as? ReviewManagedMediaHTTPStatusError)?.statusCode == 404 { return .missing }
    if case CloudSyncError.invalidResponse(let details, 404) = technicalErrorPresentationSource(error: error),
       details.code == "MEDIA_ASSET_NOT_FOUND" { return .missing }
    if case LocalStoreError.validation = error { return .corrupt }
    if flashcardsURLErrorCode(error: error, remainingDepth: 4) == .notConnectedToInternet { return .offline }
    return .temporary
}

struct ReviewManagedMediaLoadResult: Hashable, Sendable {
    let mediaAsset: MediaAsset?
    let mediaURL: URL?
    let unavailableReason: ReviewManagedMediaUnavailableReason?

    init(
        mediaAsset: MediaAsset?,
        mediaURL: URL?,
        unavailableReason: ReviewManagedMediaUnavailableReason?
    ) {
        self.mediaAsset = mediaAsset
        self.mediaURL = mediaURL
        self.unavailableReason = unavailableReason
    }
}

@MainActor
extension FlashcardsStore {
    func cachedReviewManagedMedia(mediaAssetId: String) async -> ReviewManagedMediaLoadResult {
        guard let database, let workspaceId = workspace?.workspaceId else {
            return ReviewManagedMediaLoadResult(mediaAsset: nil, mediaURL: nil, unavailableReason: .temporary)
        }
        let revision = offlineMedia.ownerRevision
        let asset: MediaAsset
        do {
            guard let local = try await offlineMediaAsset(
                databaseURL: database.databaseURL, workspaceId: workspaceId, mediaAssetId: mediaAssetId
            ), local.deletedAt == nil else {
                return ReviewManagedMediaLoadResult(mediaAsset: nil, mediaURL: nil, unavailableReason: .missingRegistry)
            }
            guard revision == offlineMedia.ownerRevision else { throw CancellationError() }
            asset = local
        } catch {
            if isRequestCancellationError(error: error) {
                return ReviewManagedMediaLoadResult(mediaAsset: nil, mediaURL: nil, unavailableReason: .temporary)
            }
            captureReviewManagedMediaLoadFailure(error: error, stage: "local_registry_load")
            return ReviewManagedMediaLoadResult(mediaAsset: nil, mediaURL: nil, unavailableReason: mediaFailureReason(error))
        }
        do {
            let url = try await verifiedReviewMediaURL(databaseURL: database.databaseURL, asset: asset)
            guard revision == offlineMedia.ownerRevision else {
                return ReviewManagedMediaLoadResult(mediaAsset: nil, mediaURL: nil, unavailableReason: .temporary)
            }
            if url == nil { offlineMedia.invalidateCachedFile(asset: asset) }
            return ReviewManagedMediaLoadResult(
                mediaAsset: asset, mediaURL: url, unavailableReason: url == nil ? .cacheOrDownloadUnavailable : nil
            )
        } catch {
            guard revision == offlineMedia.ownerRevision, !isRequestCancellationError(error: error) else {
                return ReviewManagedMediaLoadResult(mediaAsset: nil, mediaURL: nil, unavailableReason: .temporary)
            }
            offlineMedia.invalidateCachedFile(asset: asset)
            captureReviewManagedMediaLoadFailure(error: error, stage: "cache_lookup")
            return ReviewManagedMediaLoadResult(mediaAsset: asset, mediaURL: nil, unavailableReason: mediaFailureReason(error))
        }
    }

    func loadReviewManagedMedia(mediaAssetId: String, request: ReviewMediaRequest) async -> ReviewManagedMediaLoadResult {
        let local = await cachedReviewManagedMedia(mediaAssetId: mediaAssetId)
        guard let asset = local.mediaAsset, local.mediaURL == nil,
              workspace?.workspaceId == asset.workspaceId, !Task.isCancelled else { return local }
        do {
            let digest = try normalizedMediaSha256(sha256: asset.sha256)
            if offlineMedia.status.phase == .space { throw ReviewManagedMediaUnavailableReason.space }
            let url = try await offlineMedia.reviewDownload(
                request: request,
                asset: asset, digest: digest, retryScope: reviewManagedMediaObservationScope()
            )
            return ReviewManagedMediaLoadResult(mediaAsset: asset, mediaURL: url, unavailableReason: nil)
        } catch {
            let failure = mediaFailureReason(error)
            let reason = failure == .offline && local.unavailableReason == .corrupt ? .corrupt : failure
            if !reason.offersDownload, !isRequestCancellationError(error: error), !isSilentlyIgnorableNetworkTransportFailure(error: error) {
                captureReviewManagedMediaLoadFailure(error: reason, stage: "cache_download")
            }
            return ReviewManagedMediaLoadResult(mediaAsset: asset, mediaURL: nil, unavailableReason: reason)
        }
    }

    private func captureReviewManagedMediaLoadFailure(
        error: Error,
        stage: String
    ) {
        FlashcardsObservability.captureSilentFailure(
            error: error,
            scope: IOSObservationScope(
                feature: .cards,
                userId: self.cloudSettings?.linkedUserId,
                workspaceId: self.workspace?.workspaceId,
                requestId: nil,
                clientRequestId: nil,
                sessionId: nil,
                runId: nil,
                cloudState: self.cloudSettings?.cloudState,
                configurationMode: try? self.currentCloudServiceConfiguration().mode
            ),
            action: "review_managed_media_load",
            stage: stage,
            statusCode: nil,
            backendCode: nil,
            requestId: nil
        )
    }

    private func reviewManagedMediaObservationScope() -> IOSObservationScope {
        IOSObservationScope(
            feature: .cards,
            userId: self.cloudSettings?.linkedUserId,
            workspaceId: self.workspace?.workspaceId,
            requestId: nil,
            clientRequestId: nil,
            sessionId: nil,
            runId: nil,
            cloudState: self.cloudSettings?.cloudState,
            configurationMode: try? self.currentCloudServiceConfiguration().mode
        )
    }
}
