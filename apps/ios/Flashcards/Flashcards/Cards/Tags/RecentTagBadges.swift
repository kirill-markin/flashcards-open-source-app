import SwiftUI

// The membership query reserves two SQLite parameters for workspace and tag.
let recentTagBadgeCardLimit: Int = 999 - 2
let recentTagBadgeLifetimeMinutes: Int = 10

enum RecentTagBadgeCandidate: Sendable {
    case createdCard
    case addedTagKeys(Set<String>)
}

struct ConfirmedRecentTagBadgeCandidate: Sendable {
    let candidate: RecentTagBadgeCandidate
    let confirmedAt: Date
}

struct RecentTagBadgeScope: Codable, Hashable, Sendable {
    let workspaceId: String
    let installationId: String
    let accountId: String?
    let configurationMode: CloudServiceConfigurationMode
    let apiBaseUrl: String
}

struct RecentTagBadgeContext: Equatable, Sendable {
    let scope: RecentTagBadgeScope
    let databaseURL: URL
    let serverIdentityRevision: UUID
}

struct RecentTagBadgeSnapshot: Sendable {
    let context: RecentTagBadgeContext
    let revision: Int
    var expiries: [String: Date]
}

private actor RecentTagBadgeCache {
    static let shared = RecentTagBadgeCache()

    private var entries: [RecentTagBadgeScope: [String: Date]]?
    private var revision: Int = 0

    private func fileURL() throws -> URL {
        try FileManager.default.url(
            for: .cachesDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        ).appendingPathComponent("recent-tag-badges-by-server.json", isDirectory: false)
    }

    private func load(scope: RecentTagBadgeScope) -> [RecentTagBadgeScope: [String: Date]] {
        do {
            let fileURL = try self.fileURL()
            let data = try Data(contentsOf: fileURL)
            do {
                return try JSONDecoder().decode([RecentTagBadgeScope: [String: Date]].self, from: data)
            } catch {
                reportRecentTagBadgeFailure(
                    error: error, workspaceId: scope.workspaceId, accountId: scope.accountId, stage: "decode_cache"
                )
            }
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return [:]
        } catch {
            reportRecentTagBadgeFailure(
                error: error, workspaceId: scope.workspaceId, accountId: scope.accountId, stage: "read_cache"
            )
        }
        return [:]
    }

    func update(context: RecentTagBadgeContext, newExpiries: [String: Date]) -> RecentTagBadgeSnapshot {
        let previous = self.entries ?? self.load(scope: context.scope)
        let now = Date()
        var activeEntries: [RecentTagBadgeScope: [String: Date]] = previous.compactMapValues { expiries in
            let active = expiries.filter { $0.value > now }
            return active.isEmpty ? nil : active
        }
        for (key, expiry) in newExpiries where expiry > now {
            if activeEntries[context.scope]?[key] == nil {
                activeEntries[context.scope, default: [:]][key] = expiry
            }
        }
        self.entries = activeEntries
        if activeEntries != previous {
            do {
                let data = try JSONEncoder().encode(activeEntries)
                try data.write(to: self.fileURL(), options: .atomic)
            } catch {
                reportRecentTagBadgeFailure(
                    error: error,
                    workspaceId: context.scope.workspaceId,
                    accountId: context.scope.accountId,
                    stage: "write_cache"
                )
            }
        }
        self.revision += 1
        return RecentTagBadgeSnapshot(
            context: context,
            revision: self.revision,
            expiries: activeEntries[context.scope] ?? [:]
        )
    }
}

func reportRecentTagBadgeFailure(error: Error, workspaceId: String, accountId: String?, stage: String) {
    FlashcardsObservability.captureSilentFailure(
        error: error,
        scope: IOSObservationScope(
            feature: .cards,
            userId: accountId,
            workspaceId: workspaceId,
            requestId: nil,
            clientRequestId: nil,
            sessionId: nil,
            runId: nil,
            cloudState: nil,
            configurationMode: nil
        ),
        action: "recent_tag_badges",
        stage: stage,
        statusCode: nil,
        backendCode: nil,
        requestId: nil
    )
}

@MainActor
extension FlashcardsStore {
    var recentTagBadgeContext: RecentTagBadgeContext? {
        guard let workspaceId = self.workspace?.workspaceId,
              let settings = self.cloudSettings,
              let databaseURL = self.localDatabaseURL else {
            return nil
        }
        let configuration: CloudServiceConfiguration
        do {
            configuration = try self.currentCloudServiceConfiguration()
        } catch {
            reportRecentTagBadgeFailure(
                error: error, workspaceId: workspaceId, accountId: settings.linkedUserId, stage: "resolve_server_scope"
            )
            return nil
        }

        return RecentTagBadgeContext(
            scope: RecentTagBadgeScope(
                workspaceId: workspaceId,
                installationId: settings.installationId,
                accountId: settings.linkedUserId,
                configurationMode: configuration.mode,
                apiBaseUrl: equivalentStoredCloudApiBaseUrls(configuration: configuration).min() ?? configuration.apiBaseUrl
            ),
            databaseURL: databaseURL,
            serverIdentityRevision: self.cloudServerIdentityRevision
        )
    }

    var currentRecentTagBadgeExpiries: [String: Date] {
        guard let snapshot = self.recentTagBadgeSnapshot,
              snapshot.context == self.recentTagBadgeContext else {
            return [:]
        }
        return snapshot.expiries
    }

    func loadRecentTagBadges(context: RecentTagBadgeContext) async {
        let snapshot = await RecentTagBadgeCache.shared.update(context: context, newExpiries: [:])
        self.publishRecentTagBadgeSnapshot(snapshot)
    }

    func expireRecentTagBadges(now: Date) {
        let activeExpiries = self.currentRecentTagBadgeExpiries.filter { $0.value > now }
        if activeExpiries != self.recentTagBadgeSnapshot?.expiries,
           self.recentTagBadgeSnapshot?.context == self.recentTagBadgeContext {
            self.recentTagBadgeSnapshot?.expiries = activeExpiries
        }
    }

    // The caller must establish the additions and capture the initiating scope before post-action sync.
    func submitRecentTagBadgeCandidates(
        context: RecentTagBadgeContext,
        candidates: [String: ConfirmedRecentTagBadgeCandidate]
    ) {
        let now = Date()
        guard context == self.recentTagBadgeContext, candidates.values.contains(where: {
            dateByAddingMinutes(date: $0.confirmedAt, minutes: recentTagBadgeLifetimeMinutes) > now
        }) else {
            return
        }
        Task(priority: .utility) { [weak self] in
            do {
                let firstUseConfirmations = try await Task.detached(priority: .utility) {
                    guard candidates.count <= recentTagBadgeCardLimit else {
                        throw LocalStoreError.validation(
                            "Recent tag badge attribution exceeds \(recentTagBadgeCardLimit) cards."
                        )
                    }
                    let core = try DatabaseCore(readOnlyDatabaseURL: context.databaseURL)
                    let keys = try core.inReadTransaction {
                        try CardStore(core: core).loadFirstUseTagConfirmations(
                            workspaceId: context.scope.workspaceId,
                            candidates: candidates
                        )
                    }
                    try core.close()
                    return keys
                }.value
                guard let self, self.recentTagBadgeContext == context else { return }
                let now = Date()
                let expiries = firstUseConfirmations.compactMapValues { confirmedAt -> Date? in
                    let expiry = dateByAddingMinutes(date: confirmedAt, minutes: recentTagBadgeLifetimeMinutes)
                    return expiry > now ? expiry : nil
                }
                guard !expiries.isEmpty else { return }
                let snapshot = await RecentTagBadgeCache.shared.update(context: context, newExpiries: expiries)
                self.publishRecentTagBadgeSnapshot(snapshot)
            } catch {
                reportRecentTagBadgeFailure(
                    error: error,
                    workspaceId: context.scope.workspaceId,
                    accountId: context.scope.accountId,
                    stage: "read_tag_membership"
                )
            }
        }
    }

    private func publishRecentTagBadgeSnapshot(_ snapshot: RecentTagBadgeSnapshot) {
        guard self.recentTagBadgeContext == snapshot.context,
              snapshot.revision > (self.recentTagBadgeSnapshot?.revision ?? 0) else {
            return
        }
        self.recentTagBadgeSnapshot = snapshot
    }
}

struct RecentTagBadgeList<Content: View>: View {
    @Environment(\.scenePhase) private var scenePhase

    let store: FlashcardsStore
    @ViewBuilder let content: (Set<String>) -> Content

    var body: some View {
        let context = self.store.recentTagBadgeContext
        let now = Date()
        let expiries = self.store.currentRecentTagBadgeExpiries
        let nextExpiry = self.scenePhase == .background ? nil : expiries.values.min()
        self.content(Set(expiries.filter { $0.value > now }.keys))
            .task(id: context) {
                if let context {
                    await self.store.loadRecentTagBadges(context: context)
                }
            }
            .task(id: nextExpiry) {
                guard let nextExpiry else {
                    return
                }
                do {
                    while nextExpiry > Date() {
                        try await Task.sleep(for: .seconds(max(0, nextExpiry.timeIntervalSinceNow)))
                    }
                } catch {
                    return
                }
                guard Task.isCancelled == false else {
                    return
                }
                self.store.expireRecentTagBadges(now: Date())
            }
    }
}

func recentTagBadgeTitle(locale: Locale) -> String {
    String(
        localized: "cards.tag_picker.new_tag_badge",
        defaultValue: "New",
        table: "ReviewCards",
        locale: locale
    )
}

struct RecentTagBadgeLabel: View {
    let title: String

    var body: some View {
        Text(self.title)
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: true, vertical: false)
    }
}
