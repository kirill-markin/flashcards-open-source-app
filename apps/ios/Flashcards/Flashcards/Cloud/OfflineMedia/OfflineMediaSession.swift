import Foundation
import OSLog

let offlineMediaLogger = Logger(subsystem: appBundleIdentifier(), category: "offline_media")

struct OfflineMediaTicket: Codable, Equatable, Sendable {
    let id: UUID
    let launchId: UUID
    let owner: OfflineMediaOwner
    let assetId: String
    let digest: String
    let cellular: Bool
    let renewed: Bool
}

// The signed request stays with URLSession. Only local identity and range metadata are restored.
struct OfflineMediaRequest: Codable, Sendable {
    static let chunkSize: Int64 = 16 * 1024 * 1024
    let ticket: OfflineMediaTicket
    let range: ReviewManagedMediaDownloadRange
    let expiresAt: Date

    static func read(_ task: URLSessionTask) throws -> Self {
        try JSONDecoder().decode(Self.self, from: Data((task.taskDescription ?? "").utf8))
    }
}

enum OfflineMediaDelivery: Sendable {
    case chunk(Data)
    case expired
    case failed(ReviewManagedMediaUnavailableReason)
}

final class OfflineMediaSession: NSObject, URLSessionDownloadDelegate {
    static let identifier = appBundleIdentifier() + ".offline-media"
    @MainActor private static weak var downloads: OfflineMediaDownloads?

    @MainActor func connect(downloads: OfflineMediaDownloads) -> URLSession {
        Self.downloads = downloads
        let config = URLSessionConfiguration.background(withIdentifier: Self.identifier)
        config.sessionSendsLaunchEvents = true
        config.allowsConstrainedNetworkAccess = false
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.httpMaximumConnectionsPerHost = 3
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    static func enqueue(session: URLSession, url: URL, transfer: OfflineMediaRequest) throws -> URLSessionDownloadTask {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue(transfer.range.headerValue, forHTTPHeaderField: "Range")
        request.allowsCellularAccess = transfer.ticket.cellular
        request.allowsExpensiveNetworkAccess = transfer.ticket.cellular
        request.allowsConstrainedNetworkAccess = false
        let description = String(decoding: try JSONEncoder().encode(transfer), as: UTF8.self)
        let task = session.downloadTask(with: request)
        task.taskDescription = description
        task.priority = URLSessionTask.lowPriority
        task.resume()
        return task
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        report(downloadTask) { transfer in
            guard let http = downloadTask.response as? HTTPURLResponse else {
                throw ReviewManagedMediaUnavailableReason.temporary
            }
            guard http.statusCode == 200 || http.statusCode == 206 else {
                offlineMediaLogger.warning("Download status=\(http.statusCode) asset=\(transfer.ticket.assetId)")
                if http.statusCode == 401 || http.statusCode == 403 { return .expired }
                throw http.statusCode == 404 ? ReviewManagedMediaUnavailableReason.missing : .temporary
            }
            guard transfer.range.sizeBytes <= OfflineMediaRequest.chunkSize,
                  let size = try location.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                  size == transfer.range.sizeBytes else {
                throw ReviewManagedMediaUnavailableReason.corrupt
            }
            let data = try Data(contentsOf: location, options: .mappedIfSafe)
            try validateReviewMediaResponse(
                httpResponse: http, data: data, range: transfer.range, mediaAssetId: transfer.ticket.assetId
            )
            return .chunk(data)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error else { return }
        report(task) { _ in throw error }
    }

    private func report(_ task: URLSessionTask, operation: (OfflineMediaRequest) throws -> OfflineMediaDelivery) {
        let transfer: OfflineMediaRequest
        do {
            transfer = try OfflineMediaRequest.read(task)
        } catch {
            offlineMediaLogger.error("Invalid offline task description task=\(task.taskIdentifier)")
            return
        }
        let result: OfflineMediaDelivery
        do {
            result = try operation(transfer)
        } catch {
            let reason = mediaFailureReason(error)
            offlineMediaLogger.warning("Download failed asset=\(transfer.ticket.assetId) reason=\(String(describing: reason)) code=\((error as NSError).code)")
            result = .failed(reason)
        }
        DispatchQueue.main.async { Self.downloads?.receive(transfer, result) }
    }

    @MainActor static func handleWake(identifier: String, completion: @escaping () -> Void) {
        guard identifier == Self.identifier, let downloads else {
            completion()
            return
        }
        downloads.beginWake(completion: completion)
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        DispatchQueue.main.async { Self.downloads?.finishEvents() }
    }
}
