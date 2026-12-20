import Combine
import Foundation
import Network
import Observation

enum OfflineMediaPhase: Equatable {
    case checking, ready, downloading, waitingForWiFi, constrained, accountBlocked, offline, syncing, failed, space
}

struct OfflineMediaStatus: Equatable {
    var phase: OfflineMediaPhase = .checking
    var totalCount = 0
    var availableCount = 0
    var availableBytes: Int64 = 0
    var scanFailed = false
    var hasDownloadableFiles = false
    var generationFailedCount = 0
    var blockedCount = 0
    var unreadableCount = 0
    var usableCount: Int { availableCount - unreadableCount }
    var failedCount = 0
    var pendingCount = 0
    var unregisteredCount = 0
    var missingCount = 0
    var corruptCount = 0
    var temporaryCount = 0
}

private enum MediaNetwork {
    case unknown, offline, constrained, wifi, cellular, other

    init(_ path: NWPath) {
        if path.status != .satisfied { self = .offline }
        else if path.isConstrained { self = .constrained }
        else if path.usesInterfaceType(.cellular) { self = .cellular }
        else if path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet) {
            self = path.isExpensive ? .cellular : .wifi
        } else { self = .other }
    }
}

private enum MediaRestoration {
    case idle, requested, reconnect, rejected
}

private struct Attempt {
    let ticket: OfflineMediaTicket
    var work: Task<Void, Never>?
    var download: URLSessionDownloadTask?

    func cancel() {
        work?.cancel()
        download?.cancel()
    }
}

private struct MediaFailure {
    let assetId: String
    let count: Int
    let reason: ReviewManagedMediaUnavailableReason
    let retryAt: Date?
}

@MainActor
@Observable
final class OfflineMediaDownloads {
    private let launchId = UUID()
    private static let cellularKey = "offlineMedia.allowsCellular"
    private(set) var allowsCellular = false
    private(set) var status = OfflineMediaStatus()
    private(set) var refreshRevision = 0
    private let completedAssets = PassthroughSubject<String, Never>()
    private var assetRevision: [String: Int] = [:]
    @ObservationIgnored private weak var store: FlashcardsStore?
    @ObservationIgnored private let monitor = NWPathMonitor()
    @ObservationIgnored private var network = MediaNetwork.unknown
    @ObservationIgnored private var session: URLSession?
    @ObservationIgnored private var restoring = true
    @ObservationIgnored private var finishedWhileRestoring = Set<UUID>()
    @ObservationIgnored private var workspaceId: String?
    @ObservationIgnored private var inventory = OfflineMediaInventory()
    @ObservationIgnored private var scan: Task<Void, Never>?
    @ObservationIgnored private var unreadableKey: String?
    @ObservationIgnored private var unreadableDigests = Set<String>()
    @ObservationIgnored private var scanFailed = false
    @ObservationIgnored private var completedWhileScanning: [MediaAsset] = []
    @ObservationIgnored private var notifiedAliases: [String: Set<String>] = [:]
    @ObservationIgnored private var remaining = Set<String>()
    @ObservationIgnored private var failures: [String: MediaFailure] = [:]
    @ObservationIgnored private var attempts: [String: Attempt] = [:]
    @ObservationIgnored private var retry: Task<Void, Never>?
    @ObservationIgnored private var interactive: [String: (id: UUID, task: Task<URL, Error>)] = [:]
    @ObservationIgnored private var partials: [String: OfflineMediaPartial] = [:]
    @ObservationIgnored private var renewal = Set<String>()
    @ObservationIgnored private var continuations = Set<String>()
    @ObservationIgnored private let writer = OfflineMediaWriter()
    @ObservationIgnored private(set) var ownerRevision = UUID()
    @ObservationIgnored private var owner: OfflineMediaOwner?
    @ObservationIgnored private var wakeCompletion: (() -> Void)?
    @ObservationIgnored private var wakeDeadline: Task<Void, Never>?
    @ObservationIgnored private var bootstrap: Task<Void, Never>?
    @ObservationIgnored private var wakeBalance = 0
    @ObservationIgnored private var restoration = MediaRestoration.idle
    @ObservationIgnored private var unavailable: [String: [String: MediaFailure]] = [:]
    @ObservationIgnored private var workingAlias: [String: String] = [:]
    @ObservationIgnored private var checkingCache = false
    @ObservationIgnored private var acceptsRestoredTasks = true
    @ObservationIgnored private var priorityIds: [String] = []
    @ObservationIgnored private var digests: [String: String] = [:]
    @ObservationIgnored private var outOfSpace = false

    var isOffline: Bool { network == .offline }

    func revision(for mediaAssetId: String) -> Int {
        refreshRevision + (assetRevision[mediaAssetId] ?? 0)
    }

    func completions(for ids: Set<String>) -> AnyPublisher<String, Never> {
        completedAssets.filter(ids.contains).eraseToAnyPublisher()
    }

    private func signalCompletion(_ id: String) {
        assetRevision[id, default: 0] += 1
        completedAssets.send(id)
    }

    private var allowed: Bool {
        network == .wifi || (allowsCellular && network == .cellular)
    }

    func start(store: FlashcardsStore) {
        guard store.database != nil else {
            status.scanFailed = true
            status.phase = .failed
            return
        }
        self.store = store
        writer.revision.withLock { [ownerRevision] in $0 = ownerRevision }
        allowsCellular = store.userDefaults.bool(forKey: Self.cellularKey)
        let session = OfflineMediaSession().connect(downloads: self)
        self.session = session
        store.cloudRuntime.onMediaSessionChange = { [weak self] previous in
            guard let self else { return }
            if previous != nil { self.cancelOwnerWork() }
            self.contextChanged()
            self.refreshRevision += 1
        }
        monitor.pathUpdateHandler = { [weak self] path in
            let network = MediaNetwork(path)
            Task { @MainActor in self?.networkChanged(network) }
        }
        monitor.start(queue: DispatchQueue(label: "offline-media.network"))
        owner = store.mediaOwner
        reconcile()
        Task {
            for task in await session.allTasks {
                do {
                    let ticket = try OfflineMediaRequest.read(task).ticket
                    guard let download = task as? URLSessionDownloadTask,
                          !finishedWhileRestoring.contains(ticket.id), task.state == .running,
                          acceptsRestoredTasks, ticket.owner == owner, ticket.cellular == allowsCellular,
                          attempts[ticket.digest] == nil, interactive[ticket.digest] == nil else {
                        task.cancel()
                        continue
                    }
                    attempts[ticket.digest] = Attempt(ticket: ticket, download: download)
                } catch {
                    offlineMediaLogger.error("Canceling unrecognized media task id=\(task.taskIdentifier)")
                    task.cancel()
                }
            }
            restoring = false
            finishedWhileRestoring.removeAll()
            pump()
        }
    }

    private var hasWake: Bool { wakeCompletion != nil }

    func beginWake(completion: @escaping () -> Void) {
        if hasWake { releaseWake() }
        wakeCompletion = completion
        // Pair delegate batches in order, even if an earlier wake expired before its callback.
        wakeBalance += 1
        if restoration != .rejected && bootstrap == nil { restoration = .requested }
        wakeDeadline = Task {
            do { try await Task.sleep(for: .seconds(20)) } catch { return }
            offlineMediaLogger.warning("Background media wake timed out")
            releaseWake()
        }
        pump()
    }

    func finishEvents() {
        wakeBalance = max(-1, wakeBalance - 1)
        pump()
    }

    private func restoreIfNeeded(store: FlashcardsStore, owner: OfflineMediaOwner) {
        guard restoration == .requested, acceptsRestoredTasks, bootstrap == nil else { return }
        restoration = .reconnect
        bootstrap = Task {
            for delay in [0, 1, 2, 4, 8] {
                if delay > 0 {
                    do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                }
                guard !Task.isCancelled, allowed, store.cloudRuntime.activeCloudSession() == nil,
                      self.owner == owner, store.mediaOwner == owner else { break }
                do {
                    try await store.restoreMediaSession(owner: owner)
                    guard !Task.isCancelled else { return }
                    restoration = .idle
                    break
                } catch {
                    guard !Task.isCancelled else { return }
                    let source = technicalErrorPresentationSource(error: error)
                    let status = CloudSyncFailurePolicy.diagnostics(error: source).statusCode
                    offlineMediaLogger.warning("Media session restore failed status=\(status ?? 0) code=\((source as NSError).code)")
                    if mediaStorageFull(source) {
                        outOfSpace = true
                        break
                    }
                    if status == 401 || status == 403 || store.isCloudAccountDeletedError(source)
                        || store.isCloudCredentialRecoveryValidation(source) || source is OfflineMediaOwnerMismatch {
                        restoration = .rejected
                        break
                    }
                    let transient = status.map { $0 == 408 || $0 == 429 || (500...599).contains($0) }
                        ?? isRetryableNetworkTransportFailure(error: source)
                    if !transient { break }
                }
            }
            guard !Task.isCancelled else { return }
            bootstrap = nil
            pump()
        }
    }

    private func releaseWake() {
        wakeDeadline?.cancel()
        wakeDeadline = nil
        if restoration == .requested { restoration = .reconnect }
        bootstrap?.cancel()
        bootstrap = nil
        let completion = wakeCompletion
        wakeCompletion = nil
        updateStatus()
        completion?()
    }

    private func releaseWakeIfSettled() {
        guard hasWake, wakeBalance <= 0, !restoring, bootstrap == nil, scan == nil || checkingCache,
              network != .unknown, !attempts.values.contains(where: { $0.work != nil }) else { return }
        releaseWake()
    }

    func contextChanged() {
        guard let store else { return }
        loadDecodeFailures(store: store)
        let current = store.mediaOwner
        if owner != current {
            cancelOwnerWork()
            owner = current
            refreshRevision += 1
            reconcile()
        } else {
            pump()
        }
    }

    private func cancelOwnerWork() {
        ownerRevision = writer.revision.withLock { current in
            current = UUID()
            return current
        }
        acceptsRestoredTasks = false
        notifiedAliases.removeAll()
        restoration = .idle
        bootstrap?.cancel()
        bootstrap = nil
        cancelAttempts()
        for transfer in interactive.values { transfer.task.cancel() }
        interactive.removeAll()
        renewal.removeAll()
        continuations.removeAll()
        unavailable.removeAll()
        workingAlias.removeAll()
        failures.removeAll()
    }

    func setAllowsCellular(_ value: Bool) {
        guard value != allowsCellular else { return }
        store?.userDefaults.set(value, forKey: Self.cellularKey)
        allowsCellular = value
        refreshRevision += 1
        if allowed && restoration == .reconnect && bootstrap == nil { restoration = .requested }
        cancelAttempts()
        pump()
    }

    func downloadAll() {
        unavailable.removeAll()
        if restoration == .reconnect && bootstrap == nil { restoration = .requested }
        failures.removeAll()
        outOfSpace = false
        refreshRevision += 1
        reconcile()
    }

    func reconcile() {
        guard let store, let databaseURL = store.database?.databaseURL else { return }
        scan?.cancel()
        scan = nil
        checkingCache = false
        retry?.cancel()
        completedWhileScanning.removeAll()
        if workspaceId != store.workspace?.workspaceId {
            if workspaceId != nil { cancelOwnerWork() }
            owner = store.mediaOwner
            workspaceId = store.workspace?.workspaceId
            inventory = OfflineMediaInventory()
            remaining.removeAll()
            failures.removeAll()
            digests.removeAll()
            priorityIds.removeAll()
            assetRevision.removeAll()
            refreshRevision += 1
            status = OfflineMediaStatus()
        }
        loadDecodeFailures(store: store)
        scanFailed = false
        guard let workspaceId else {
            status.phase = .syncing
            return
        }
        status.scanFailed = false
        status.phase = .checking
        scan = Task(priority: .utility) {
            do {
                var snapshot = try await loadOfflineMediaInventory(databaseURL: databaseURL, workspaceId: workspaceId)
                try Task.checkCancellation()
                checkingCache = true
                install(snapshot)
                pump()
                if !snapshot.unchecked.isEmpty {
                    // The pump checks delivered digests separately while the OS is waiting.
                    while let deadline = wakeDeadline {
                        await deadline.value
                        try Task.checkCancellation()
                    }
                    snapshot = try await verifyOfflineMediaInventory(databaseURL: databaseURL, inventory: snapshot)
                    try Task.checkCancellation()
                    install(snapshot)
                }
            } catch {
                guard !Task.isCancelled else { return }
                scanFailed = true
                refreshRevision += 1
                if mediaStorageFull(error) { outOfSpace = true }
                offlineMediaLogger.error("Media inventory failed code=\((error as NSError).code) message=\(error.localizedDescription)")
            }
            scan = nil
            checkingCache = false
            completedWhileScanning.removeAll()
            pump()
        }
    }

    private func install(_ snapshot: OfflineMediaInventory) {
        // A final chunk may have validated while the scan was checking other files.
        let publishing = inventory.completePartials.intersection(continuations)
        inventory = snapshot
        for digest in publishing where inventory.candidates[digest] != nil && inventory.available[digest] == nil {
            inventory.completePartials.insert(digest)
        }
        for asset in completedWhileScanning { inventory.record(asset: asset) }
        // Discovery can be superseded. Only announce aliases once this scan confirms their file.
        for (digest, notified) in notifiedAliases {
            if inventory.unchecked.contains(digest) || inventory.corrupt.contains(digest) { continue }
            notifiedAliases[digest] = nil
            guard inventory.available[digest] != nil else { continue }
            for alias in inventory.candidates[digest] ?? [] where !notified.contains(alias.mediaAssetId) {
                signalCompletion(alias.mediaAssetId)
            }
        }
        let retained = unreadableDigests.filter {
            inventory.available[$0] != nil || inventory.unchecked.contains($0) || inventory.corrupt.contains($0)
        }
        if retained != unreadableDigests {
            unreadableDigests = retained
            saveDecodeFailures()
        }
        digests.removeAll(keepingCapacity: true)
        for (digest, assets) in inventory.candidates {
            for asset in assets { digests[asset.mediaAssetId] = digest }
        }
        remaining = Set(inventory.candidates.keys).subtracting(inventory.available.keys)
            .subtracting(inventory.protectedFiles).subtracting(inventory.unchecked)
        continuations = continuations.filter { remaining.contains($0) || inventory.unchecked.contains($0) }
        for digest in Set(failures.keys).union(unavailable.keys) {
            let previous = failures[digest]
            guard remaining.contains(digest) || inventory.unchecked.contains(digest) else {
                unavailable[digest] = nil
                failures[digest] = nil
                continue
            }
            unavailable[digest] = unavailable[digest]?.filter { digests[$0.key] == digest }
            if unavailable[digest]?.isEmpty == true { unavailable[digest] = nil }
            // Removing the last viable alias can turn a retry into a permanent file failure.
            if let previous, digests[previous.assetId] == digest,
               previous.retryAt != nil || previous.reason == .space || candidates(digest).isEmpty { continue }
            failures[digest] = candidates(digest).isEmpty ? firstAliasFailure(digest) : nil
            if previous != nil && failures[digest] == nil { continuations.insert(digest) }
            if previous?.reason != failures[digest]?.reason {
                for asset in inventory.candidates[digest] ?? [] { assetRevision[asset.mediaAssetId, default: 0] += 1 }
            }
        }
        status = OfflineMediaStatus(
            totalCount: inventory.totalCount, availableCount: inventory.available.count,
            availableBytes: inventory.available.values.reduce(0, +),
            pendingCount: inventory.pending.count, unregisteredCount: inventory.unregistered.count
        )
    }

    private func candidates(_ digest: String) -> [MediaAsset] {
        (inventory.candidates[digest] ?? []).filter { unavailable[digest]?[$0.mediaAssetId] == nil }
    }

    private func firstAliasFailure(_ digest: String) -> MediaFailure? {
        guard let first = inventory.candidates[digest]?.first else { return nil }
        return unavailable[digest]?[first.mediaAssetId]
    }

    func prioritize(_ ids: [String]) {
        priorityIds = ids
        for id in ids {
            if let digest = digests[id] { attempts[digest]?.download?.priority = URLSessionTask.highPriority }
        }
        pump()
    }

    private func loadDecodeFailures(store: FlashcardsStore) {
        let key = workspaceId.flatMap { workspace in
            store.cloudSettings.map { "offlineMedia.unreadable.\($0.installationId).\(workspace)" }
        }
        guard key != unreadableKey else { return }
        unreadableKey = key
        unreadableDigests = Set(key.flatMap { store.userDefaults.stringArray(forKey: $0) } ?? [])
    }

    private func saveDecodeFailures() {
        guard let unreadableKey else { return }
        if unreadableDigests.isEmpty { store?.userDefaults.removeObject(forKey: unreadableKey) }
        else { store?.userDefaults.set(Array(unreadableDigests), forKey: unreadableKey) }
    }

    // A verified file can still use an unsupported codec. Keep its bytes, but withhold readiness.
    func reportDecodeFailure(asset: MediaAsset) {
        guard !Task.isCancelled, asset.workspaceId == workspaceId,
              unreadableDigests.insert(asset.sha256.lowercased()).inserted else { return }
        saveDecodeFailures()
        updateStatus()
    }

    func reportDecodeSuccess(asset: MediaAsset) {
        guard !Task.isCancelled, asset.workspaceId == workspaceId,
              unreadableDigests.remove(asset.sha256.lowercased()) != nil else { return }
        saveDecodeFailures()
        updateStatus()
    }

    func invalidateCachedFile(asset: MediaAsset) {
        let digest = asset.sha256.lowercased()
        guard asset.workspaceId == workspaceId, let size = inventory.available.removeValue(forKey: digest) else { return }
        status.availableCount -= 1
        status.availableBytes -= size
        remaining.insert(digest)
        updateStatus()
        reconcile()
    }

    private func partial(for digest: String, databaseURL: URL) throws -> OfflineMediaPartial {
        if let existing = partials[digest] { return existing }
        let partial = try OfflineMediaPartial(databaseURL: databaseURL, digest: digest)
        partials[digest] = partial
        return partial
    }

    private func checkOwner(_ expected: OfflineMediaOwner) throws {
        try Task.checkCancellation()
        guard owner == expected, store?.mediaOwner == expected else { throw CancellationError() }
    }

    private func publish(_ partial: OfflineMediaPartial, asset: MediaAsset, owner: OfflineMediaOwner) async throws -> URL {
        let file = try await partial.validate(asset: asset)
        try checkOwner(owner)
        guard let database = store?.database else { throw CancellationError() }
        let digest = asset.sha256.lowercased()
        inventory.completePartials.insert(digest)
        continuations.insert(digest)
        let url = try await writer.publish(
            file: file, databaseURL: database.databaseURL, asset: asset, owner: owner, expected: ownerRevision
        )
        try checkOwner(owner)
        return url
    }

    func isCurrentReviewFailure(
        asset: MediaAsset, ownerRevision: UUID, reason: ReviewManagedMediaUnavailableReason
    ) -> Bool {
        guard ownerRevision == self.ownerRevision else { return false }
        if reason == .space { return outOfSpace }
        let digest = asset.sha256.lowercased()
        if let failure = unavailable[digest]?[asset.mediaAssetId] { return failure.reason == reason }
        return failures[digest]?.assetId == asset.mediaAssetId && failures[digest]?.reason == reason
    }

    private func automaticReviewState(digest: String, assetId: String) -> ReviewManagedMediaUnavailableReason {
        if outOfSpace { return .space }
        if inventory.protectedFiles.contains(digest) { return .corrupt }
        if let failure = unavailable[digest]?[assetId] { return failure.reason }
        if isOffline { return .offline }
        if network == .constrained { return .constrained }
        if network == .unknown { return .queued }
        if !allowed { return .waitingForWiFi }
        if let failure = failures[digest] { return failure.reason }
        if scanFailed || store?.cloudRuntime.activeCloudSession() == nil { return .temporary }
        attempts[digest]?.download?.priority = URLSessionTask.highPriority
        return .queued
    }

    func reviewDownload(
        request: ReviewMediaRequest, asset: MediaAsset, digest: String, retryScope: IOSObservationScope
    ) async throws -> URL {
        guard let store, let database = store.database, let owner, owner.workspaceId == asset.workspaceId else {
            throw isOffline ? ReviewManagedMediaUnavailableReason.offline : .temporary
        }
        try checkOwner(owner)
        let revision = ownerRevision
        // Leave URLSession in charge until Review can publish locally or request the next range.
        let partial = try partial(for: digest, databaseURL: database.databaseURL)
        let complete = await partial.isComplete(asset: asset)
        try checkOwner(owner)
        guard ownerRevision == revision else { throw CancellationError() }
        if let current = interactive[digest] {
            let url = try await current.task.value
            try checkOwner(owner)
            guard ownerRevision == revision else { throw CancellationError() }
            return url
        }
        switch request {
        case .automatic:
            // The background queue owns automatic ranges. Review can publish an already complete prefix.
            guard complete, attempts[digest] == nil, failures[digest] == nil,
                  !inventory.protectedFiles.contains(digest) else {
                throw automaticReviewState(digest: digest, assetId: asset.mediaAssetId)
            }
        case .downloadFile(let selected, let expected):
            guard selected == asset, expected == revision else { throw CancellationError() }
            if !complete {
                guard !isOffline else { throw ReviewManagedMediaUnavailableReason.offline }
                guard network != .unknown, store.cloudRuntime.activeCloudSession() != nil else {
                    throw ReviewManagedMediaUnavailableReason.temporary
                }
            }
            attempts.removeValue(forKey: digest)?.cancel()
        }
        let id = UUID()
        let task = Task {
            try checkOwner(owner)
            do {
                if let cached = try await verifiedReviewMediaURL(databaseURL: database.databaseURL, asset: asset) {
                    try checkOwner(owner)
                    return cached
                }
            } catch ReviewManagedMediaUnavailableReason.corrupt {
                offlineMediaLogger.warning("Repairing media asset=\(asset.mediaAssetId)")
            }
            try await checkMediaUpload(databaseURL: database.databaseURL, digest: digest)
            try checkOwner(owner)
            let session = makeReviewManagedMediaDownloadSession()
            defer { session.invalidateAndCancel() }
            var renewed = false
            while true {
                try checkOwner(owner)
                if try await partial.nextRange(asset: asset, chunkSize: OfflineMediaRequest.chunkSize) == nil {
                    do { return try await publish(partial, asset: asset, owner: owner) }
                    catch is DiscardedMediaPrefix { continue }
                }
                try checkOwner(owner)
                // Validation can discard a damaged prefix and turn local publication into a network request.
                guard case .downloadFile = request else {
                    inventory.completePartials.remove(digest)
                    throw automaticReviewState(digest: digest, assetId: asset.mediaAssetId)
                }
                guard !isOffline else { throw ReviewManagedMediaUnavailableReason.offline }
                let grant = try await store.mediaDownloadURL(asset: asset)
                do {
                    try await downloadReviewManagedMediaBlob(
                        downloadURL: grant.url, partial: partial, mediaAsset: asset, session: session, retryScope: retryScope
                    )
                } catch let failure as ReviewManagedMediaHTTPStatusError where [401, 403].contains(failure.statusCode) {
                    guard !renewed || grant.expiresAt <= Date() else { throw failure }
                    renewed = true
                }
            }
        }
        interactive[digest] = (id, task)
        updateStatus()
        let result = await task.result
        guard interactive[digest]?.id == id else { throw CancellationError() }
        interactive[digest] = nil
        defer { pump() }
        guard self.owner == owner, store.mediaOwner == owner else { throw CancellationError() }
        switch result {
        case .success(let url):
            recordSuccess(asset)
            return url
        case .failure(let error):
            let failure = mediaFailureReason(error)
            guard !failure.offersDownload, !isRequestCancellationError(error: error) else { throw error }
            if failure == .space || (inventory.available[digest] == nil && !inventory.protectedFiles.contains(digest)) {
                recordFailure(digest: digest, assetId: asset.mediaAssetId, reason: failure)
            }
            throw error
        }
    }

    private func networkChanged(_ value: MediaNetwork) {
        guard value != network else { return }
        network = value
        if !allowed {
            bootstrap?.cancel()
            bootstrap = nil
        } else if restoration == .reconnect && bootstrap == nil {
            restoration = .requested
        }
        if value != .offline {
            failures = failures.filter { $0.value.reason != .offline && $0.value.reason != .temporary }
        }
        refreshRevision += 1
        pump()
    }

    private func cancelAttempts() {
        for attempt in attempts.values { attempt.cancel() }
        attempts.removeAll()
    }

    private func pump() {
        retry?.cancel()
        defer {
            updateStatus()
            releaseWakeIfSettled()
        }
        guard !outOfSpace else { cancelAttempts(); return }
        // Also cover tasks restored after the path monitor's first update.
        if !allowed && network != .unknown && !isOffline {
            for (digest, attempt) in attempts where attempt.download != nil {
                attempts.removeValue(forKey: digest)?.cancel()
            }
        }
        guard !restoring, scan == nil || checkingCache, !scanFailed else { return }
        for (digest, attempt) in attempts where (!remaining.contains(digest) && !inventory.unchecked.contains(digest))
            || digests[attempt.ticket.assetId] != digest || inventory.protectedFiles.contains(digest)
            || (attempt.download != nil && inventory.completePartials.contains(digest)) {
            attempts.removeValue(forKey: digest)?.cancel()
        }
        guard let store, let owner, owner == store.mediaOwner, owner.workspaceId == workspaceId else { return }
        let online = allowed && store.cloudRuntime.activeCloudSession() != nil
        if allowed && !online && restoration == .requested && !remaining.isSubset(of: inventory.completePartials) {
            restoreIfNeeded(store: store, owner: owner)
        }

        let now = Date()
        func needsCheck(_ digest: String) -> Bool {
            continuations.contains(digest) && inventory.unchecked.contains(digest)
                && !inventory.protectedFiles.contains(digest)
        }
        func eligible(_ digest: String) -> Bool {
            guard attempts[digest] == nil, interactive[digest] == nil else { return false }
            let ready = remaining.contains(digest) && (online || inventory.completePartials.contains(digest))
            guard ready || needsCheck(digest) else { return false }
            guard let failure = failures[digest] else { return true }
            return failure.retryAt.map { $0 <= now } ?? false
        }
        var hasCapacity: Bool {
            attempts.count < 3 || (attempts.count == 3 && attempts.values.allSatisfy { $0.download != nil })
        }
        while hasCapacity {
            // Three suspended URLSession transfers must not block a local publication.
            let canRequest = online && attempts.count < 3
            let canStartNew = canRequest && (!hasWake || wakeBalance <= 0)
            let priority = canStartNew ? priorityIds.compactMap { digests[$0] }.first(where: eligible) : nil
            let continuation = continuations.first { (canRequest || needsCheck($0)) && eligible($0) }
            let preferred = hasWake ? continuation ?? priority : priority ?? continuation
            guard let digest = preferred ?? inventory.completePartials.first(where: eligible)
                ?? (canStartNew ? remaining.first(where: eligible) : nil) else { break }
            let assets = candidates(digest)
            guard !assets.isEmpty else {
                continuations.remove(digest)
                guard let failure = firstAliasFailure(digest) else {
                    offlineMediaLogger.error("No media reference for queued digest=\(digest)")
                    break
                }
                failures[digest] = failure
                continue
            }
            let asset = assets.first { $0.mediaAssetId == workingAlias[digest] }
                ?? assets[(failures[digest]?.count ?? 0) % assets.count]
            let ticket = OfflineMediaTicket(
                id: UUID(), launchId: launchId, owner: owner, assetId: asset.mediaAssetId, digest: digest,
                cellular: allowsCellular, renewed: renewal.contains(digest)
            )
            let work = Task {
                do {
                    try checkOwner(owner)
                    guard let database = store.database else { throw CancellationError() }
                    if needsCheck(digest) {
                        // A restored repair cannot wait behind unrelated library hashes during a wake.
                        do {
                            if try await verifiedReviewMediaURL(databaseURL: database.databaseURL, asset: asset) != nil {
                                finish(ticket, .success(asset))
                                return
                            }
                        } catch ReviewManagedMediaUnavailableReason.corrupt {
                            offlineMediaLogger.warning("Continuing media repair asset=\(asset.mediaAssetId)")
                        }
                        try checkOwner(owner)
                        inventory.unchecked.remove(digest)
                        remaining.insert(digest)
                    }
                    let partial = try partial(for: digest, databaseURL: database.databaseURL)
                    guard let range = try await partial.nextRange(asset: asset, chunkSize: OfflineMediaRequest.chunkSize) else {
                        _ = try await publish(partial, asset: asset, owner: owner)
                        finish(ticket, .success(asset))
                        return
                    }
                    try checkOwner(owner)
                    inventory.completePartials.remove(digest)
                    guard attempts.count <= 3, allowed, store.cloudRuntime.activeCloudSession() != nil else {
                        attempts[digest] = nil
                        pump()
                        return
                    }
                    let grant = try await store.mediaDownloadURL(asset: asset)
                    try checkOwner(owner)
                    guard let session, attempts[digest]?.ticket == ticket, allowed else { throw CancellationError() }
                    let transfer = OfflineMediaRequest(ticket: ticket, range: range, expiresAt: grant.expiresAt)
                    let task = try OfflineMediaSession.enqueue(session: session, url: grant.url, transfer: transfer)
                    if priority == digest { task.priority = URLSessionTask.highPriority }
                    attempts[digest] = Attempt(ticket: ticket, download: task)
                    continuations.remove(digest)
                    renewal.remove(digest)
                    pump()
                } catch is DiscardedMediaPrefix {
                    restart(ticket)
                } catch {
                    guard !Task.isCancelled else { return }
                    let reason = mediaFailureReason(error)
                    offlineMediaLogger.warning("Media request failed asset=\(ticket.assetId) reason=\(String(describing: reason))")
                    finish(ticket, .failure(reason))
                }
            }
            attempts[digest] = Attempt(ticket: ticket, work: work)
            if !hasWake {
                runAppBackgroundTask(name: "OfflineMediaAuthorization") { await work.value }
            }
        }
        if hasCapacity, let date = failures.values.compactMap(\.retryAt).filter({ $0 > now }).min() {
            retry = Task {
                do { try await Task.sleep(for: .seconds(max(0, date.timeIntervalSinceNow))) }
                catch { return }
                pump()
            }
        }
    }

    func receive(_ transfer: OfflineMediaRequest, _ delivery: OfflineMediaDelivery) {
        let ticket = transfer.ticket
        let digest = ticket.digest
        if restoring { finishedWhileRestoring.insert(ticket.id) }
        guard let store, let database = store.database, ticket.owner == owner, ticket.owner == store.mediaOwner,
              interactive[digest] == nil, attempts[digest]?.ticket == ticket
                || (ticket.launchId != launchId && acceptsRestoredTasks && attempts[digest] == nil
                    && (restoring || scan != nil || remaining.contains(digest))) else { return }
        switch delivery {
        case .expired where !ticket.renewed || transfer.expiresAt <= Date():
            continuations.insert(digest)
            renewal.insert(digest)
            attempts[digest] = nil
            pump()
        case .expired:
            attempts[digest] = nil
            recordFailure(ticket, reason: .temporary)
            pump()
        case .failed(let reason):
            attempts[digest] = nil
            recordFailure(ticket, reason: reason)
            pump()
        case .chunk(let data):
            let work = Task {
                do {
                    try checkOwner(ticket.owner)
                    guard let asset = try await offlineMediaAsset(
                        databaseURL: database.databaseURL, workspaceId: ticket.owner.workspaceId, mediaAssetId: ticket.assetId
                    ), asset.deletedAt == nil, asset.sha256.lowercased() == digest else {
                        throw ReviewManagedMediaUnavailableReason.missingRegistry
                    }
                    try checkOwner(ticket.owner)
                    let partial = try partial(for: digest, databaseURL: database.databaseURL)
                    try await partial.append(data, range: transfer.range, asset: asset)
                    if transfer.range.endByte == asset.sizeBytes - 1 {
                        _ = try await publish(partial, asset: asset, owner: ticket.owner)
                        finish(ticket, .success(asset))
                    } else {
                        try checkOwner(ticket.owner)
                        attempts[digest] = nil
                        continuations.insert(digest)
                        workingAlias[digest] = ticket.assetId
                        failures[digest] = nil
                        pump()
                    }
                } catch is DiscardedMediaPrefix {
                    restart(ticket)
                } catch {
                    guard !Task.isCancelled else { return }
                    offlineMediaLogger.warning("Media range processing failed asset=\(ticket.assetId) code=\((error as NSError).code)")
                    finish(ticket, .failure(mediaFailureReason(error)))
                }
            }
            attempts[digest] = Attempt(ticket: ticket, work: work)
        }
    }

    private func restart(_ ticket: OfflineMediaTicket) {
        guard attempts[ticket.digest]?.ticket == ticket else { return }
        continuations.insert(ticket.digest)
        inventory.completePartials.remove(ticket.digest)
        attempts[ticket.digest] = nil
        failures[ticket.digest] = nil
        pump()
    }

    private func finish(_ ticket: OfflineMediaTicket, _ result: Result<MediaAsset, ReviewManagedMediaUnavailableReason>) {
        let digest = ticket.digest
        guard attempts[digest]?.ticket == ticket else { return }
        attempts[digest] = nil
        defer { pump() }
        guard owner == ticket.owner, store?.mediaOwner == owner else { return }
        switch result {
        case .success(let asset): recordSuccess(asset)
        case .failure(let reason): recordFailure(ticket, reason: reason)
        }
    }

    private func recordSuccess(_ asset: MediaAsset) {
        let digest = asset.sha256.lowercased()
        if scan != nil {
            completedWhileScanning.append(asset)
            if !checkingCache || notifiedAliases[digest] != nil {
                notifiedAliases[digest, default: []].insert(asset.mediaAssetId)
            }
        }
        signalCompletion(asset.mediaAssetId)
        partials[digest] = nil
        unavailable[digest] = nil
        workingAlias[digest] = nil
        renewal.remove(digest)
        continuations.remove(digest)
        guard inventory.available[digest] == nil else { return }
        inventory.record(asset: asset)
        guard inventory.available[digest] != nil else { return }
        remaining.remove(digest)
        failures[digest] = nil
        status.availableCount += 1
        status.availableBytes += asset.sizeBytes
        for alias in inventory.candidates[digest] ?? [] where alias.mediaAssetId != asset.mediaAssetId {
            notifiedAliases[digest]?.insert(alias.mediaAssetId)
            signalCompletion(alias.mediaAssetId)
        }
    }

    private func recordFailure(_ ticket: OfflineMediaTicket, reason: ReviewManagedMediaUnavailableReason) {
        recordFailure(digest: ticket.digest, assetId: ticket.assetId, reason: reason)
    }

    private func recordFailure(digest: String, assetId: String, reason: ReviewManagedMediaUnavailableReason) {
        guard reason == .space || digests[assetId] == digest || (scan != nil && !checkingCache) else { return }
        let count = (failures[digest]?.count ?? 0) + 1
        let permanent = reason == .missing || reason == .missingRegistry || reason == .corrupt
        let delay = min(1800, 5 * pow(2.0, Double(min(count - 1, 9))))
        let failure = MediaFailure(
            assetId: assetId, count: count, reason: reason,
            retryAt: permanent || reason == .space ? nil : Date().addingTimeInterval(delay)
        )
        workingAlias[digest] = nil
        if permanent {
            unavailable[digest, default: [:]][assetId] = failure
            if !candidates(digest).isEmpty {
                continuations.insert(digest)
                failures[digest] = nil
                assetRevision[assetId, default: 0] += 1
                return
            }
        } else if reason != .space {
            unavailable[digest]?[assetId] = nil
        }
        failures[digest] = failure
        if reason == .space {
            outOfSpace = true
            refreshRevision += 1
        } else {
            assetRevision[assetId, default: 0] += 1
            for alias in inventory.candidates[digest] ?? [] where alias.mediaAssetId != assetId {
                assetRevision[alias.mediaAssetId, default: 0] += 1
            }
        }
    }

    private func updateStatus() {
        status.scanFailed = scanFailed
        let hasOwner = owner != nil && owner == store?.mediaOwner && owner?.workspaceId == workspaceId
        let canTransfer = allowed && (store?.cloudRuntime.activeCloudSession() != nil
            || (restoration == .reconnect && bootstrap == nil))
        status.hasDownloadableFiles = hasOwner && canTransfer && !remaining.isEmpty
        status.generationFailedCount = inventory.generationFailed.count
        let protected = inventory.protectedFiles.subtracting(inventory.unchecked)
        status.unreadableCount = unreadableDigests.count { inventory.available[$0] != nil }
        status.blockedCount = protected.count + inventory.invalid.count + status.unreadableCount
        let failed = failures.filter { remaining.contains($0.key) }
        status.failedCount = failed.count
        status.missingCount = failed.values.count { $0.reason == .missing }
        status.corruptCount = inventory.corrupt.subtracting(protected).subtracting(failed.keys).count
            + failed.values.count { $0.reason == .corrupt }
        status.temporaryCount = failed.values.count {
            $0.reason == .temporary || $0.reason == .cacheOrDownloadUnavailable || ($0.reason == .offline && !isOffline)
        }
        status.unregisteredCount = inventory.unregistered.count + failed.values.count { $0.reason == .missingRegistry }
        if outOfSpace { status.phase = .space }
        else if scanFailed { status.phase = .failed }
        else if scan != nil || restoring { status.phase = .checking }
        else if workspaceId == nil { status.phase = .syncing }
        else if status.usableCount == status.totalCount { status.phase = .ready }
        else if !remaining.isEmpty && !hasOwner { status.phase = .accountBlocked }
        else if !remaining.isEmpty && isOffline { status.phase = .offline }
        else if !remaining.isEmpty && network == .constrained { status.phase = .constrained }
        else if !remaining.isEmpty && !allowed { status.phase = .waitingForWiFi }
        else if !attempts.isEmpty || !interactive.isEmpty { status.phase = .downloading }
        else if !remaining.isEmpty && bootstrap != nil { status.phase = .syncing }
        else if !remaining.isEmpty && !canTransfer { status.phase = .accountBlocked }
        else if status.failedCount > 0 || status.corruptCount > 0 || status.generationFailedCount > 0
            || status.blockedCount > 0 { status.phase = .failed }
        else { status.phase = .syncing }
    }
}
