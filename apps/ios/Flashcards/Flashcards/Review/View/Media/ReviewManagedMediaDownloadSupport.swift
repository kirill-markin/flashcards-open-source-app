import Foundation

private let reviewManagedMediaDownloadMaxAttempts: Int = 3
private let reviewManagedMediaDownloadRangeChunkSizeBytes: Int64 = 1_048_576
private let reviewManagedMediaDownloadRetryDelayNanoseconds: UInt64 = 500_000_000

struct ReviewManagedMediaDownloadRange: Codable, Equatable, Sendable {
    let startByte: Int64
    let endByte: Int64
    let totalSizeBytes: Int64
    let sizeBytes: Int64

    var headerValue: String {
        "bytes=\(self.startByte)-\(self.endByte)"
    }

    var isFullObjectRange: Bool {
        self.startByte == 0 && self.endByte == self.totalSizeBytes - 1
    }

    init(startByte: Int64, endByte: Int64, totalSizeBytes: Int64) {
        self.startByte = startByte
        self.endByte = endByte
        self.totalSizeBytes = totalSizeBytes
        self.sizeBytes = endByte - startByte + 1
    }
}

private struct ReviewManagedMediaContentRange: Sendable {
    let startByte: Int64
    let endByte: Int64
    let totalSizeBytes: Int64

    init(startByte: Int64, endByte: Int64, totalSizeBytes: Int64) {
        self.startByte = startByte
        self.endByte = endByte
        self.totalSizeBytes = totalSizeBytes
    }
}

struct ReviewManagedMediaHTTPStatusError: LocalizedError, Sendable {
    let mediaAssetId: String
    let rangeHeader: String
    let statusCode: Int

    var errorDescription: String? {
        "Managed media ranged download failed with status \(self.statusCode) for mediaAssetId=\(self.mediaAssetId) range=\(self.rangeHeader)"
    }

    init(mediaAssetId: String, rangeHeader: String, statusCode: Int) {
        self.mediaAssetId = mediaAssetId
        self.rangeHeader = rangeHeader
        self.statusCode = statusCode
    }
}

// A clean retry keeps its own suffix across URLSession relaunches, even for many ranges.
func offlineMediaPartialURL(_ file: URL) -> URL {
    let retry = file.appendingPathExtension("clean")
    return FileManager.default.fileExists(atPath: retry.path) ? retry : file
}

struct DiscardedMediaPrefix: Error {}

// Both transports share one serialized prefix per digest.
actor OfflineMediaPartial {
    private let original: URL
    private lazy var file = offlineMediaPartialURL(original)
    private var resumed: Bool?

    init(databaseURL: URL, digest: String) throws {
        original = try reviewManagedMediaPartialCacheFileURL(databaseURL: databaseURL, sha256: digest)
    }

    static func isComplete(file: URL, asset: MediaAsset) -> Bool {
        if asset.sizeBytes == 0 { return true }
        guard FileManager.default.fileExists(atPath: file.path) else { return false }
        do {
            let values = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
            return values.isRegularFile == true && values.fileSize == Int(exactly: asset.sizeBytes)
        } catch {
            offlineMediaLogger.warning("Partial lookup failed asset=\(asset.mediaAssetId) code=\((error as NSError).code)")
            return false
        }
    }

    func isComplete(asset: MediaAsset) -> Bool {
        Self.isComplete(file: file, asset: asset)
    }

    func nextRange(asset: MediaAsset, chunkSize: Int64) throws -> ReviewManagedMediaDownloadRange? {
        try Task.checkCancellation()
        let offset = try prepareReviewManagedMediaPartialDownloadFile(
            partialFileURL: file, mediaAssetId: asset.mediaAssetId, expectedSizeBytes: asset.sizeBytes
        )
        if resumed == nil { resumed = offset > 0 }
        return try planNextReviewManagedMediaDownloadRange(
            startByte: offset, totalSizeBytes: asset.sizeBytes, chunkSizeBytes: chunkSize, mediaAssetId: asset.mediaAssetId
        )
    }

    func append(_ chunk: Data, range: ReviewManagedMediaDownloadRange, asset: MediaAsset) throws {
        try Task.checkCancellation()
        guard range.totalSizeBytes == asset.sizeBytes, range.sizeBytes == chunk.count,
              range.endByte - range.startByte + 1 == range.sizeBytes, range.endByte < asset.sizeBytes else {
            throw ReviewManagedMediaUnavailableReason.corrupt
        }
        if resumed == nil { resumed = range.startByte > 0 }
        let handle = try openReviewManagedMediaPartialFileForWriting(partialFileURL: file, mediaAssetId: asset.mediaAssetId)
        do {
            guard try handle.seekToEnd() == range.startByte else { throw ReviewManagedMediaUnavailableReason.temporary }
            try appendReviewManagedMediaPartialChunk(fileHandle: handle, chunk: chunk, mediaAssetId: asset.mediaAssetId)
        } catch {
            try closeReviewManagedMediaPartialFileAfterFailure(fileHandle: handle, mediaAssetId: asset.mediaAssetId, failure: error)
        }
        try closeReviewManagedMediaPartialFile(fileHandle: handle, mediaAssetId: asset.mediaAssetId)
    }

    func validate(asset: MediaAsset) throws -> URL {
        try Task.checkCancellation()
        do {
            try validateReviewManagedMediaBlob(fileURL: file, mediaAsset: asset, expectedSha256: asset.sha256.lowercased())
            return file
        } catch LocalStoreError.validation(let message) {
            try Task.checkCancellation()
            if resumed != false && file.pathExtension != "clean" {
                try FileManager.default.removeItem(at: file)
                file = file.appendingPathExtension("clean")
                resumed = false
                offlineMediaLogger.warning("Discarded invalid resumed prefix asset=\(asset.mediaAssetId)")
                throw DiscardedMediaPrefix()
            }
            try removeReviewManagedMediaPartialDownloadAfterFailure(
                fileURL: file, mediaAssetId: asset.mediaAssetId,
                failure: LocalStoreError.validation(message), reason: "validation_failed"
            )
        }
    }
}

func downloadReviewManagedMediaBlob(
    downloadURL: URL,
    partial: OfflineMediaPartial,
    mediaAsset: MediaAsset,
    session: URLSession,
    retryScope: IOSObservationScope
) async throws {
    guard mediaAsset.sizeBytes >= 0 else {
        throw LocalStoreError.validation(
            "Managed media asset size must be non-negative for mediaAssetId=\(mediaAsset.mediaAssetId)"
        )
    }

    var lastError: Error?
    for attempt in 1...reviewManagedMediaDownloadMaxAttempts {
        do {
            return try await downloadReviewManagedMediaBlobAttempt(
                downloadURL: downloadURL,
                partial: partial,
                mediaAsset: mediaAsset,
                session: session
            )
        } catch let error as CancellationError {
            throw error
        } catch let statusError as ReviewManagedMediaHTTPStatusError {
            lastError = statusError
            guard reviewManagedMediaDownloadHTTPStatusIsRetryable(statusCode: statusError.statusCode),
                  attempt < reviewManagedMediaDownloadMaxAttempts else {
                throw statusError
            }

            try await retryReviewManagedMediaDownload(
                messageSummary: Flashcards.errorMessage(error: statusError),
                attempt: attempt,
                retryScope: retryScope,
                transportDiagnostics: makeIOSNetworkTransportDiagnostics(
                    error: statusError,
                    httpMethod: "GET",
                    endpointPath: downloadURL.path,
                    apiBaseUrl: nil
                )
            )
        } catch let reason as ReviewManagedMediaUnavailableReason {
            throw reason
        } catch let localError as LocalStoreError {
            throw localError
        } catch {
            if mediaStorageFull(error) { throw ReviewManagedMediaUnavailableReason.space }
            let safeError = safeReviewManagedMediaDownloadError(
                error: error,
                mediaAssetId: mediaAsset.mediaAssetId
            )
            if isRequestCancellationError(error: error) {
                throw safeError
            }
            lastError = safeError
            guard isRetryableNetworkTransportFailure(error: error),
                  attempt < reviewManagedMediaDownloadMaxAttempts else {
                throw safeError
            }

            try await retryReviewManagedMediaDownload(
                messageSummary: Flashcards.errorMessage(error: safeError),
                attempt: attempt,
                retryScope: retryScope,
                transportDiagnostics: makeIOSNetworkTransportDiagnostics(
                    error: safeError,
                    httpMethod: "GET",
                    endpointPath: downloadURL.path,
                    apiBaseUrl: nil
                )
            )
        }
    }

    guard let lastError else {
        throw LocalStoreError.database("Managed media download retry failed without an error")
    }
    throw lastError
}

private func downloadReviewManagedMediaBlobAttempt(
    downloadURL: URL,
    partial: OfflineMediaPartial,
    mediaAsset: MediaAsset,
    session: URLSession
) async throws {
    try Task.checkCancellation()
    while let range = try await partial.nextRange(asset: mediaAsset, chunkSize: reviewManagedMediaDownloadRangeChunkSizeBytes) {
        let chunk = try await downloadReviewManagedMediaRangeChunk(
            downloadURL: downloadURL, mediaAssetId: mediaAsset.mediaAssetId, range: range, session: session
        )
        try await partial.append(chunk, range: range, asset: mediaAsset)
    }
}

private func planNextReviewManagedMediaDownloadRange(
    startByte: Int64,
    totalSizeBytes: Int64,
    chunkSizeBytes: Int64,
    mediaAssetId: String
) throws -> ReviewManagedMediaDownloadRange? {
    guard totalSizeBytes >= 0 else {
        throw LocalStoreError.validation(
            "Managed media asset size must be non-negative for mediaAssetId=\(mediaAssetId)"
        )
    }
    guard chunkSizeBytes > 0 && chunkSizeBytes <= Int64(Int.max) else {
        throw LocalStoreError.validation(
            "Managed media download chunk size is invalid for mediaAssetId=\(mediaAssetId): chunkSizeBytes=\(chunkSizeBytes)"
        )
    }
    guard startByte >= 0 && startByte <= totalSizeBytes else {
        throw LocalStoreError.validation(
            "Managed media download range start is invalid for mediaAssetId=\(mediaAssetId): startByte=\(startByte), totalSizeBytes=\(totalSizeBytes)"
        )
    }
    guard startByte < totalSizeBytes else {
        return nil
    }

    let rangeSizeBytes = min(totalSizeBytes - startByte, chunkSizeBytes)
    let endByte = startByte + rangeSizeBytes - 1
    return ReviewManagedMediaDownloadRange(
        startByte: startByte,
        endByte: endByte,
        totalSizeBytes: totalSizeBytes
    )
}

private func downloadReviewManagedMediaRangeChunk(
    downloadURL: URL,
    mediaAssetId: String,
    range: ReviewManagedMediaDownloadRange,
    session: URLSession
) async throws -> Data {
    let (data, response) = try await session.data(
        for: reviewManagedMediaDownloadRequest(downloadURL: downloadURL, range: range)
    )
    guard let httpResponse = response as? HTTPURLResponse else {
        throw LocalStoreError.validation(
            "Managed media ranged download did not receive an HTTP response for mediaAssetId=\(mediaAssetId) range=\(range.headerValue)"
        )
    }

    try validateReviewMediaResponse(httpResponse: httpResponse, data: data, range: range, mediaAssetId: mediaAssetId)
    return data
}

func validateReviewMediaResponse(
    httpResponse: HTTPURLResponse, data: Data, range: ReviewManagedMediaDownloadRange, mediaAssetId: String
) throws {
    if httpResponse.statusCode == 206 {
        try validateReviewManagedMediaPartialRangeResponse(
            httpResponse: httpResponse,
            data: data,
            range: range,
            mediaAssetId: mediaAssetId
        )
        return
    }

    if httpResponse.statusCode == 200 && range.isFullObjectRange {
        try validateReviewManagedMediaFullRangeResponse(
            data: data,
            range: range,
            mediaAssetId: mediaAssetId
        )
        return
    }

    if httpResponse.statusCode >= 200 && httpResponse.statusCode < 300 {
        throw LocalStoreError.validation(
            "Managed media ranged download returned unsupported status \(httpResponse.statusCode) for mediaAssetId=\(mediaAssetId) range=\(range.headerValue)"
        )
    }

    throw ReviewManagedMediaHTTPStatusError(
        mediaAssetId: mediaAssetId,
        rangeHeader: range.headerValue,
        statusCode: httpResponse.statusCode
    )
}

private func retryReviewManagedMediaDownload(
    messageSummary: String,
    attempt: Int,
    retryScope: IOSObservationScope,
    transportDiagnostics: IOSNetworkTransportDiagnostics?
) async throws {
    FlashcardsObservability.addBreadcrumb(
        .cloudRetry(
            CloudRetryObservation(
                action: "review_managed_media_download_retry",
                scope: retryScope,
                attempt: attempt,
                maxAttempts: reviewManagedMediaDownloadMaxAttempts,
                apiBaseUrl: nil,
                messageSummary: messageSummary,
                transportDiagnostics: transportDiagnostics
            )
        )
    )
    try await Task.sleep(nanoseconds: reviewManagedMediaDownloadRetryDelayNanoseconds)
}

private func reviewManagedMediaDownloadHTTPStatusIsRetryable(statusCode: Int) -> Bool {
    statusCode == 408 || statusCode == 429 || (statusCode >= 500 && statusCode <= 599)
}

func makeReviewManagedMediaDownloadSession() -> URLSession {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.urlCache = nil
    configuration.httpCookieStorage = nil
    configuration.httpCookieAcceptPolicy = .never
    configuration.httpShouldSetCookies = false
    configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    return URLSession(configuration: configuration)
}

private func reviewManagedMediaDownloadRequest(
    downloadURL: URL,
    range: ReviewManagedMediaDownloadRange
) -> URLRequest {
    var request = URLRequest(url: downloadURL)
    request.httpMethod = "GET"
    request.setValue(range.headerValue, forHTTPHeaderField: "Range")
    request.httpShouldHandleCookies = false
    request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    return request
}

private func validateReviewManagedMediaPartialRangeResponse(
    httpResponse: HTTPURLResponse,
    data: Data,
    range: ReviewManagedMediaDownloadRange,
    mediaAssetId: String
) throws {
    let contentRangeHeader = httpResponse.value(forHTTPHeaderField: "Content-Range") ?? ""
    let contentRange = try parseReviewManagedMediaContentRange(
        headerValue: contentRangeHeader,
        mediaAssetId: mediaAssetId
    )
    guard contentRange.startByte == range.startByte,
          contentRange.endByte == range.endByte,
          contentRange.totalSizeBytes == range.totalSizeBytes else {
        throw LocalStoreError.validation(
            "Managed media ranged download returned Content-Range '\(contentRangeHeader)' for mediaAssetId=\(mediaAssetId) expected bytes \(range.startByte)-\(range.endByte)/\(range.totalSizeBytes)"
        )
    }
    guard Int64(data.count) == range.sizeBytes else {
        throw LocalStoreError.validation(
            "Managed media ranged download size mismatch for mediaAssetId=\(mediaAssetId) range=\(range.headerValue): expected \(range.sizeBytes), received \(data.count)"
        )
    }
}

private func validateReviewManagedMediaFullRangeResponse(
    data: Data,
    range: ReviewManagedMediaDownloadRange,
    mediaAssetId: String
) throws {
    guard Int64(data.count) == range.totalSizeBytes else {
        throw LocalStoreError.validation(
            "Managed media full-object range response size mismatch for mediaAssetId=\(mediaAssetId): expected \(range.totalSizeBytes), received \(data.count)"
        )
    }
}

private func parseReviewManagedMediaContentRange(
    headerValue: String,
    mediaAssetId: String
) throws -> ReviewManagedMediaContentRange {
    let trimmedHeaderValue = headerValue.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmedHeaderValue.lowercased().hasPrefix("bytes ") else {
        throw LocalStoreError.validation(
            "Managed media ranged download returned invalid Content-Range for mediaAssetId=\(mediaAssetId): \(headerValue)"
        )
    }

    let rangeAndTotal = String(trimmedHeaderValue.dropFirst("bytes ".count))
    let rangeParts = rangeAndTotal.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
    guard rangeParts.count == 2,
          let totalSizeBytes = Int64(String(rangeParts[1])) else {
        throw LocalStoreError.validation(
            "Managed media ranged download returned invalid Content-Range for mediaAssetId=\(mediaAssetId): \(headerValue)"
        )
    }

    let byteParts = rangeParts[0].split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
    guard byteParts.count == 2,
          let startByte = Int64(String(byteParts[0])),
          let endByte = Int64(String(byteParts[1])),
          startByte <= endByte,
          totalSizeBytes > endByte else {
        throw LocalStoreError.validation(
            "Managed media ranged download returned invalid Content-Range for mediaAssetId=\(mediaAssetId): \(headerValue)"
        )
    }

    return ReviewManagedMediaContentRange(
        startByte: startByte,
        endByte: endByte,
        totalSizeBytes: totalSizeBytes
    )
}

private func safeReviewManagedMediaDownloadError(
    error: Error,
    mediaAssetId: String
) -> Error {
    if isRequestCancellationError(error: error) {
        return CancellationError()
    }

    // A bare URLError keeps the code for transport classifiers but drops userInfo, which carries the signed URL.
    if let urlErrorCode: URLError.Code = flashcardsURLErrorCode(error: error, remainingDepth: 4) {
        return URLError(urlErrorCode)
    }

    return LocalStoreError.validation(
        "Managed media download transport failed for mediaAssetId=\(mediaAssetId) with failureCategory=transport"
    )
}
