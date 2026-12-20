import Foundation

struct OfflineMediaInventory: Sendable {
    var candidates: [String: [MediaAsset]] = [:]
    var available: [String: Int64] = [:]
    var pending = Set<String>()
    var generationFailed = Set<String>()
    var unregistered = Set<String>()
    var invalid = Set<String>()
    var protectedFiles = Set<String>()
    var corrupt = Set<String>()
    var unchecked = Set<String>()
    var completePartials = Set<String>()

    var totalCount: Int {
        candidates.count + pending.count + generationFailed.count + unregistered.count + invalid.count
    }

    mutating func checkPartial(databaseURL: URL, asset: MediaAsset, digest: String) throws {
        let partial = offlineMediaPartialURL(try reviewManagedMediaPartialCacheFileURL(databaseURL: databaseURL, sha256: digest))
        if OfflineMediaPartial.isComplete(file: partial, asset: asset) { completePartials.insert(digest) }
    }

    mutating func record(asset: MediaAsset) {
        let digest = asset.sha256.lowercased()
        guard let reference = candidates[digest]?.first, reference.workspaceId == asset.workspaceId,
              reference.sizeBytes == asset.sizeBytes else { return }
        available[digest] = asset.sizeBytes
        corrupt.remove(digest)
        unchecked.remove(digest)
        completePartials.remove(digest)
        protectedFiles.remove(digest)
    }
}

private struct MediaReferences {
    var ready = Set<String>()
    var pending = Set<String>()
    var failed = Set<String>()

    mutating func collect(_ text: String) {
        guard text.localizedCaseInsensitiveContains(managedMediaAssetReferenceSchemePrefix) else { return }
        for reference in reviewManagedMediaReferences(content: makeReviewRenderedContent(text: text)) {
            switch reference.state {
            case .ready: ready.insert(reference.mediaAssetId)
            case .pending: pending.insert(reference.mediaAssetId)
            case .failed: failed.insert(reference.mediaAssetId)
            }
        }
    }
}

@concurrent
func loadOfflineMediaInventory(databaseURL: URL, workspaceId: String) async throws -> OfflineMediaInventory {
    let database = try LocalDatabase(existingWritableDatabaseURL: databaseURL)
    var inventory = try database.core.inReadTransaction {
        var references = MediaReferences()
        let _: [Void] = try database.core.query(
            sql: """
            SELECT front_text, back_text FROM cards
            WHERE workspace_id = ? AND deleted_at IS NULL
                AND (front_text LIKE '%fcasset:%' OR back_text LIKE '%fcasset:%')
            """,
            values: [.text(workspaceId)]
        ) { statement in
            try Task.checkCancellation()
            references.collect(DatabaseCore.columnText(statement: statement, index: 0))
            references.collect(DatabaseCore.columnText(statement: statement, index: 1))
        }
        var result = OfflineMediaInventory()
        result.pending = references.pending
        result.generationFailed = references.failed
        for id in references.ready.sorted() {
            try Task.checkCancellation()
            guard let asset = try database.loadOptionalMediaAssetIncludingDeleted(
                workspaceId: workspaceId, mediaAssetId: id
            ), asset.deletedAt == nil else {
                result.unregistered.insert(id)
                continue
            }
            guard let digest = try? normalizedMediaSha256(sha256: asset.sha256),
                  digest == asset.sha256.lowercased(), asset.sizeBytes >= 0, !asset.mimeType.isEmpty,
                  result.candidates[digest]?.first.map({ $0.sizeBytes == asset.sizeBytes }) ?? true else {
                result.invalid.insert(id)
                continue
            }
            result.candidates[digest, default: []].append(asset)
        }
        return result
    }

    let unfinishedUploads = Set(try database.core.query(
        sql: "SELECT sha256 FROM media_transfer_queue WHERE kind = 'upload' AND status != 'succeeded'",
        values: []
    ) { DatabaseCore.columnText(statement: $0, index: 0) })

    // Give missing ranges a chance to start during a short wake before hashing the library.
    inventory.protectedFiles = unfinishedUploads.intersection(inventory.candidates.keys)
    for (digest, assets) in inventory.candidates {
        try Task.checkCancellation()
        guard let asset = assets.first else { continue }
        let url = try reviewManagedMediaCacheFileURL(databaseURL: databaseURL, sha256: digest)
        if FileManager.default.fileExists(atPath: url.path) || provisionalMediaFiles.withLock({ $0[url] != nil }) {
            inventory.unchecked.insert(digest)
        } else {
            try inventory.checkPartial(databaseURL: databaseURL, asset: asset, digest: digest)
        }
    }
    return inventory
}

@concurrent
func verifyOfflineMediaInventory(databaseURL: URL, inventory: OfflineMediaInventory) async throws -> OfflineMediaInventory {
    let database = try LocalDatabase(existingWritableDatabaseURL: databaseURL)
    var inventory = inventory
    for digest in inventory.unchecked {
        try Task.checkCancellation()
        guard let asset = inventory.candidates[digest]?.first else { continue }
        let cached: Bool
        do {
            cached = try await verifiedReviewMediaURL(databaseURL: databaseURL, asset: asset) != nil
        } catch {
            try Task.checkCancellation()
            if mediaStorageFull(error) { throw error }
            offlineMediaLogger.warning("Cache validation failed asset=\(asset.mediaAssetId) code=\((error as NSError).code)")
            inventory.corrupt.insert(digest)
            cached = false
        }
        if cached {
            if try database.mediaTransferStore.loadOptionalBlobCacheEntry(sha256: digest) == nil {
                try database.registerMediaFile(asset: asset)
            }
            inventory.record(asset: asset)
        } else {
            try inventory.checkPartial(databaseURL: databaseURL, asset: asset, digest: digest)
        }
    }
    inventory.unchecked.removeAll()
    return inventory
}
