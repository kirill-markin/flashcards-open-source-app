import Foundation
import os

private struct MediaFileStamp: Equatable {
    let inode: UInt64
    let modified: Date
    let size: Int64

    init(url: URL) throws {
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        guard attributes[.type] as? FileAttributeType == .typeRegular,
              let inode = attributes[.systemFileNumber] as? NSNumber,
              let modified = attributes[.modificationDate] as? Date,
              let size = attributes[.size] as? NSNumber else {
            throw ReviewManagedMediaUnavailableReason.corrupt
        }
        self.inode = inode.uint64Value
        self.modified = modified
        self.size = size.int64Value
    }
}

// Hash on first use after launch and after any file change. Never hold the lock over disk I/O.
private let verifiedMedia = OSAllocatedUnfairLock(initialState: [URL: MediaFileStamp]())

private func verifiedMediaURL(url: URL, asset: MediaAsset, digest: String) throws -> URL? {
    let stamp = FileManager.default.fileExists(atPath: url.path) ? try MediaFileStamp(url: url) : nil
    guard provisionalMediaFiles.withLock({ $0[url] == nil }) else {
        throw ReviewManagedMediaUnavailableReason.temporary
    }
    guard let stamp else { return nil }
    guard stamp.size == asset.sizeBytes else { throw ReviewManagedMediaUnavailableReason.corrupt }
    if verifiedMedia.withLock({ $0[url] }) != stamp {
        do {
            try validateReviewManagedMediaBlob(fileURL: url, mediaAsset: asset, expectedSha256: digest)
        } catch LocalStoreError.validation {
            throw ReviewManagedMediaUnavailableReason.corrupt
        }
        guard try MediaFileStamp(url: url) == stamp else { throw ReviewManagedMediaUnavailableReason.temporary }
        verifiedMedia.withLock { $0[url] = stamp }
    }
    return url
}

@concurrent
func verifiedReviewMediaURL(databaseURL: URL, asset: MediaAsset) async throws -> URL? {
    let digest = try normalizedMediaSha256(sha256: asset.sha256)
    let url = try reviewManagedMediaCacheFileURL(databaseURL: databaseURL, sha256: digest)
    while true {
        try Task.checkCancellation()
        do { return try verifiedMediaURL(url: url, asset: asset, digest: digest) }
        catch ReviewManagedMediaUnavailableReason.temporary {
            // If authoring already finished or the stamp changed, resample immediately.
            await withCheckedContinuation { reader in
                provisionalMediaFiles.withLock { files in
                    if files[url] == nil { reader.resume() }
                    else { files[url]?.append(reader) }
                }
            }
        } catch CocoaError.fileReadNoSuchFile {
            return nil
        }
    }
}

extension LocalDatabase {
    func hasUnfinishedMediaUpload(digest: String) throws -> Bool {
        try self.core.scalarInt(
            sql: """
            SELECT EXISTS(SELECT 1 FROM media_transfer_queue
                WHERE kind = 'upload' AND status != 'succeeded' AND sha256 = ?)
            """,
            values: [.text(digest)]
        ) == 1
    }

    func registerMediaFile(asset: MediaAsset) throws {
        let now = nowIsoTimestamp()
        _ = try self.mediaTransferStore.upsertBlobCacheEntry(entry: MediaBlobCacheUpsert(
            sha256: asset.sha256, mimeType: asset.mimeType, sizeBytes: asset.sizeBytes,
            createdAt: now, lastAccessedAt: now, sourceMediaAssetId: asset.mediaAssetId
        ))
    }
}

@concurrent
func offlineMediaAsset(databaseURL: URL, workspaceId: String, mediaAssetId: String) async throws -> MediaAsset? {
    try LocalDatabase(readOnlyDatabaseURL: databaseURL).loadOptionalMediaAssetIncludingDeleted(
        workspaceId: workspaceId, mediaAssetId: mediaAssetId
    )
}

@concurrent
func checkMediaUpload(databaseURL: URL, digest: String) async throws {
    guard try !LocalDatabase(readOnlyDatabaseURL: databaseURL).hasUnfinishedMediaUpload(digest: digest) else {
        throw ReviewManagedMediaUnavailableReason.corrupt
    }
}

actor OfflineMediaWriter {
    // Invalidation and the single rename linearize together. SQLite and hashing never hold this lock.
    nonisolated let revision = OSAllocatedUnfairLock(initialState: UUID())

    func publish(file: URL, databaseURL: URL, asset: MediaAsset, owner: OfflineMediaOwner, expected: UUID) throws -> URL {
        try Task.checkCancellation()
        let database = try LocalDatabase(existingWritableDatabaseURL: databaseURL)
        let digest = try normalizedMediaSha256(sha256: asset.sha256)
        let destination = try reviewManagedMediaCacheFileURL(databaseURL: databaseURL, sha256: digest)
        let existing = FileManager.default.fileExists(atPath: destination.path) ? try MediaFileStamp(url: destination) : nil
        var reuse = false
        if existing != nil {
            do {
                reuse = try verifiedMediaURL(url: destination, asset: asset, digest: digest) != nil
            } catch ReviewManagedMediaUnavailableReason.corrupt {
                offlineMediaLogger.warning("Replacing damaged cache asset=\(asset.mediaAssetId)")
            }
        }
        let revision = self.revision
        try database.core.inTransaction {
            try Task.checkCancellation()
            guard try owner.matches(database.workspaceSettingsStore.loadCloudSettings()),
                  try database.workspaceSettingsStore.loadWorkspace().workspaceId == asset.workspaceId,
                  let current = try database.loadOptionalMediaAssetIncludingDeleted(
                    workspaceId: asset.workspaceId, mediaAssetId: asset.mediaAssetId
                  ), current.deletedAt == nil, current.sha256 == asset.sha256, current.sizeBytes == asset.sizeBytes
            else { throw CancellationError() }
            guard try !database.hasUnfinishedMediaUpload(digest: digest) else {
                throw ReviewManagedMediaUnavailableReason.corrupt
            }
            if !reuse { try database.registerMediaFile(asset: asset) }
            try provisionalMediaFiles.withLock { [reuse] files in
                guard files[destination] == nil else { throw ReviewManagedMediaUnavailableReason.temporary }
                if let existing, try MediaFileStamp(url: destination) != existing {
                    throw ReviewManagedMediaUnavailableReason.temporary
                }
                try revision.withLock { [reuse] current in
                    try Task.checkCancellation()
                    guard expected == current else { throw CancellationError() }
                    if reuse {
                        try FileManager.default.removeItem(at: file)
                    } else {
                        let flags = existing == nil ? UInt32(RENAME_EXCL) : 0
                        guard renamex_np(file.path, destination.path, flags) == 0 else {
                            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
                        }
                    }
                }
            }
        }
        return destination
    }
}

func mediaStorageFull(_ error: Error) -> Bool {
    if case LocalStoreError.storageFull = error { return true }
    var cause: NSError? = error as NSError
    for _ in 0..<5 {
        guard let current = cause else { break }
        if current.domain == NSCocoaErrorDomain && current.code == CocoaError.fileWriteOutOfSpace.rawValue
            || current.domain == NSPOSIXErrorDomain && current.code == ENOSPC { return true }
        cause = current.userInfo[NSUnderlyingErrorKey] as? NSError
    }
    return false
}
