import Combine
import Foundation
import Observation
import OSLog
import UIKit

private let reviewPreparedImageLogger: Logger = Logger(
    subsystem: appBundleIdentifier(),
    category: "review_prepared_images"
)

struct ReviewPreparedImage {
    let mediaAsset: MediaAsset
    let image: UIImage
}

struct ReviewImagePreparationSide {
    let cardId: String
    let content: ReviewRenderedContent
}

@MainActor
@Observable
final class ReviewPreparedImageCache {
    /// cardId -> mediaAssetId -> asset; decoded images are shared by sha256 across assets and cards.
    private var mediaAssetsByCardId: [String: [String: MediaAsset]] = [:]
    private var imagesBySha256: [String: UIImage] = [:]
    @ObservationIgnored private var completionTask: Task<Void, Never>?

    deinit {
        completionTask?.cancel()
    }

    func cancelPendingImages() {
        completionTask?.cancel()
        completionTask = nil
    }

    func preparedImage(mediaAssetId: String) -> ReviewPreparedImage? {
        guard let mediaAsset = self.preparedMediaAsset(mediaAssetId: mediaAssetId),
              let image = self.imagesBySha256[mediaAsset.sha256] else {
            return nil
        }

        return ReviewPreparedImage(mediaAsset: mediaAsset, image: image)
    }

    /// Keeps only the assets these sides reference per card, so an image replaced by an edit leaves the cache
    /// even while its card stays shown or prepared.
    func releaseImagesOutside(sides: [ReviewImagePreparationSide]) {
        var keptMediaAssetIdsByCardId: [String: Set<String>] = [:]
        for side in sides {
            for reference in reviewManagedMediaReferences(content: side.content) {
                keptMediaAssetIdsByCardId[side.cardId, default: []].insert(reference.mediaAssetId)
            }
        }

        var keptMediaAssetsByCardId: [String: [String: MediaAsset]] = [:]
        for (cardId, mediaAssets) in self.mediaAssetsByCardId {
            guard let keptMediaAssetIds = keptMediaAssetIdsByCardId[cardId] else {
                continue
            }
            let keptMediaAssets = mediaAssets.filter { mediaAssetId, _ in
                keptMediaAssetIds.contains(mediaAssetId)
            }
            if keptMediaAssets.isEmpty == false {
                keptMediaAssetsByCardId[cardId] = keptMediaAssets
            }
        }
        guard preparedMediaAssetCount(mediaAssetsByCardId: keptMediaAssetsByCardId)
            != preparedMediaAssetCount(mediaAssetsByCardId: self.mediaAssetsByCardId) else {
            return
        }

        let keptSha256 = Set(keptMediaAssetsByCardId.values.flatMap { mediaAssets in
            mediaAssets.values.map(\.sha256)
        })
        self.mediaAssetsByCardId = keptMediaAssetsByCardId
        self.imagesBySha256 = self.imagesBySha256.filter { sha256, _ in
            keptSha256.contains(sha256)
        }
    }

    /// Media views pick a prepared image by mediaAssetId alone, so the shown card claims the prepared images
    /// its sides display before a release can drop them from under it.
    func retainPreparedImages(for sides: [ReviewImagePreparationSide]) {
        for side in sides {
            for reference in reviewManagedMediaReferences(content: side.content) where reference.state == .ready {
                self.registerPreparedImage(cardId: side.cardId, mediaAssetId: reference.mediaAssetId)
            }
        }
    }

    func prepareReviewImages(for sides: [ReviewImagePreparationSide], store: FlashcardsStore) -> [String] {
        guard let scope = store.reviewStudyScope else { return [] }
        var pending: [String: Set<String>] = [:]
        var ids: [String] = []
        var frontCount = 0
        for (index, side) in sides.enumerated() {
            for reference in reviewManagedMediaReferences(content: side.content) where reference.state == .ready {
                let id = reference.mediaAssetId
                if pending[id] == nil { ids.append(id) }
                pending[id, default: []].insert(side.cardId)
            }
            if index == 0 { frontCount = ids.count }
        }
        guard !ids.isEmpty else { return [] }

        // Queue the initial lookups and subscribe before yielding so a racing publication cannot be missed.
        let (stream, continuation) = AsyncStream<String>.makeStream()
        // The visible front shares the download queue but already has its own local image loader.
        for id in ids.dropFirst(frontCount) + ids.prefix(frontCount) { continuation.yield(id) }
        let observation = store.offlineMedia.completions(for: Set(ids)).sink { continuation.yield($0) }
        completionTask = Task { [weak self, weak store] in
            defer { observation.cancel() }
            for await id in stream {
                guard !Task.isCancelled, let self, let store, store.reviewStudyScope == scope else { return }
                guard let cards = pending[id] else { continue }
                for cardId in cards {
                    guard !Task.isCancelled, store.reviewStudyScope == scope else { return }
                    let result = await self.prepareReviewImage(cardId: cardId, assetId: id, scope: scope, store: store)
                    if result == .finished { pending[id]?.remove(cardId) }
                }
                if pending[id]?.isEmpty == true { pending[id] = nil }
                if pending.isEmpty { return }
            }
        }
        return ids
    }

    private enum PreparationResult { case awaitingDownload, finished }

    private func prepareReviewImage(
        cardId: String,
        assetId: String,
        scope: ReviewStudyScope,
        store: FlashcardsStore
    ) async -> PreparationResult {
        guard !self.registerPreparedImage(cardId: cardId, mediaAssetId: assetId) else { return .finished }

        let loadResult = await store.cachedReviewManagedMedia(mediaAssetId: assetId)
        guard !Task.isCancelled, store.reviewStudyScope == scope else { return .finished }
        guard let mediaAsset = loadResult.mediaAsset else { return .awaitingDownload }
        guard ReviewManagedMediaCategory(mimeType: mediaAsset.mimeType, isImageSyntax: false) == .image else {
            return .finished
        }
        guard let mediaURL = loadResult.mediaURL, mediaURL.isFileURL else { return .awaitingDownload }

        if self.imagesBySha256[mediaAsset.sha256] == nil {
            let image = await decodeReviewManagedFileImage(mediaURL: mediaURL)
            guard !Task.isCancelled, store.reviewStudyScope == scope else {
                return .finished
            }
            guard let image else {
                store.offlineMedia.reportDecodeFailure(asset: mediaAsset)
                reviewPreparedImageLogger.error(
                    """
                    event=review_image_preparation_decode_failed \
                    mediaAssetId=\(mediaAsset.mediaAssetId, privacy: .public) \
                    mimeType=\(mediaAsset.mimeType, privacy: .public) \
                    sizeBytes=\(mediaAsset.sizeBytes, privacy: .public)
                    """
                )
                return .finished
            }
            store.offlineMedia.reportDecodeSuccess(asset: mediaAsset)
            self.imagesBySha256[mediaAsset.sha256] = image
        }
        self.mediaAssetsByCardId[cardId, default: [:]][assetId] = mediaAsset
        return .finished
    }

    /// Returns whether the card now holds an already decoded image for the asset.
    @discardableResult
    private func registerPreparedImage(cardId: String, mediaAssetId: String) -> Bool {
        guard self.mediaAssetsByCardId[cardId]?[mediaAssetId] == nil else {
            return true
        }
        guard let preparedMediaAsset = self.preparedMediaAsset(mediaAssetId: mediaAssetId) else {
            return false
        }

        self.mediaAssetsByCardId[cardId, default: [:]][mediaAssetId] = preparedMediaAsset
        return true
    }

    private func preparedMediaAsset(mediaAssetId: String) -> MediaAsset? {
        for mediaAssets in self.mediaAssetsByCardId.values {
            if let mediaAsset = mediaAssets[mediaAssetId] {
                return mediaAsset
            }
        }

        return nil
    }
}

private func preparedMediaAssetCount(mediaAssetsByCardId: [String: [String: MediaAsset]]) -> Int {
    mediaAssetsByCardId.values.reduce(0) { count, mediaAssets in
        count + mediaAssets.count
    }
}

func reviewManagedMediaReferences(content: ReviewRenderedContent) -> [ReviewManagedMediaReference] {
    guard case .managedMarkdown(let managedContent) = content else {
        return []
    }

    return managedContent.blocks.flatMap { block -> [ReviewManagedMediaReference] in
        switch block {
        case .managedMedia(let reference):
            return [reference]
        case .mediaGallery(let items):
            return items.compactMap { item in
                guard case .managed(let reference) = item else {
                    return nil
                }
                return reference
            }
        case .markdown, .formula:
            return []
        }
    }
}
