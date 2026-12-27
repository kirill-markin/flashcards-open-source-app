import SwiftUI

private struct TagDetailReloadKey: Equatable {
    let source: LibraryReadSource
    let tag: String
    let localReadVersion: Int
    let reviewScheduleVersion: Int
    let retryVersion: Int
}

struct TagDetailScreen: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel
    @Environment(\.dismiss) private var dismiss

    let tag: String
    let workspaceId: String

    @State private var loadedSnapshot: (key: TagDetailReloadKey, snapshot: TagDetailSnapshot)?
    @State private var failedReload: TagDetailReloadKey?
    @State private var reloadRetryVersion: Int = 0

    private var reloadKey: TagDetailReloadKey? {
        guard self.isCurrentWorkspace else {
            return nil
        }
        let page = LibraryNavigationDestination.tagDetail(tag: self.tag, workspaceId: self.workspaceId)
        #if targetEnvironment(macCatalyst)
        guard self.navigation.isTagsOnLibraryPath, self.navigation.libraryPath == LibraryNavigationPath([page]) else {
            return nil
        }
        #else
        guard self.navigation.selectedTab == .library, self.navigation.libraryPath.last == page else {
            return nil
        }
        #endif

        return TagDetailReloadKey(
            source: self.store.libraryReadSource,
            tag: self.tag,
            localReadVersion: self.store.localReadVersion,
            reviewScheduleVersion: self.store.reviewScheduleVersion,
            retryVersion: self.reloadRetryVersion
        )
    }

    private var currentSnapshot: TagDetailSnapshot? {
        guard self.isCurrentWorkspace, let loadedSnapshot,
              loadedSnapshot.key.source == self.store.libraryReadSource,
              loadedSnapshot.key.tag == self.tag else {
            return nil
        }

        return loadedSnapshot.snapshot
    }

    private var isCurrentWorkspace: Bool {
        self.store.workspace?.workspaceId == self.workspaceId
    }

    private var isTagAvailable: Bool {
        guard let reloadKey, let loadedSnapshot, loadedSnapshot.key == reloadKey else {
            return false
        }

        return loadedSnapshot.snapshot.stats.totalCards > 0
    }

    var body: some View {
        let reloadKey = self.reloadKey
        let snapshot = self.currentSnapshot
        let isTagAvailable = self.isTagAvailable

        List {
            Section {
                if let snapshot {
                    DeckCardSummaryRows(stats: snapshot.stats)
                } else if let reloadKey, self.failedReload == reloadKey {
                    Text(aiSettingsLocalized("common.unavailable", "Unavailable"))
                        .foregroundStyle(.secondary)
                    Button(aiSettingsLocalized("common.retry", "Retry")) {
                        self.reloadRetryVersion += 1
                    }
                } else {
                    ProgressView(aiSettingsLocalized("common.loading", "Loading..."))
                }
            }

            Section {
                Button {
                    guard self.isTagAvailable else {
                        return
                    }

                    Analytics.track(.reviewFilterSelected(kind: .tags), screen: .tags)
                    self.store.selectReviewFilter(reviewFilter: makeReviewTagsFilter(tags: [self.tag]))
                    self.navigation.selectTab(.review)
                } label: {
                    Label(aiSettingsLocalized("settings.workspace.decks.openReview", "Open review"), systemImage: "rectangle.on.rectangle")
                }
            }
            .disabled(isTagAvailable == false)

            Section {
                CardMaintenanceButton(
                    scope: CardMaintenanceScope(workspaceId: self.workspaceId, kind: .resetTag, target: self.tag, expectedDeckFilter: nil),
                    isAvailable: isTagAvailable,
                    onDismiss: {},
                    onCompleted: {}
                )
                CardMaintenanceButton(
                    scope: CardMaintenanceScope(workspaceId: self.workspaceId, kind: .removeTag, target: self.tag, expectedDeckFilter: nil),
                    isAvailable: isTagAvailable,
                    onDismiss: {},
                    onCompleted: { self.dismiss() }
                )
            }

            if let snapshot {
                Section(aiSettingsLocalized("settings.workspace.decks.section.matchingCards", "Matching cards")) {
                    if snapshot.cards.isEmpty {
                        Text(String(localized: "No Matching Cards", table: "ReviewCards"))
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(snapshot.cards) { card in
                            CardRow(card: card)
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .nativeNavigationTitle(self.tag)
        #if targetEnvironment(macCatalyst)
        .macToolbarContribution(MacToolbarContribution(tab: .library, role: .navigation))
        #else
        .toolbar {
            AICompanionToolbarItem()
        }
        #endif
        .task(id: reloadKey) {
            if let reloadKey {
                await self.reloadSnapshot(key: reloadKey)
            }
        }
        .onChange(of: self.store.workspace?.workspaceId) { _, workspaceId in
            if workspaceId != self.workspaceId {
                self.dismiss()
            }
        }
    }

    private func isCurrentReload(key: TagDetailReloadKey) -> Bool {
        Task.isCancelled == false && self.reloadKey == key
    }

    @MainActor
    private func reloadSnapshot(key: TagDetailReloadKey) async {
        guard self.isCurrentReload(key: key) else {
            return
        }

        self.failedReload = nil
        do {
            let database = try requireLocalDatabase(database: self.store.database)
            let snapshot = try await loadTagDetailSnapshotInBackground(
                databaseURL: database.databaseURL,
                workspaceId: self.workspaceId,
                tag: key.tag,
                now: Date()
            )
            guard self.isCurrentReload(key: key) else {
                return
            }

            self.loadedSnapshot = (key: key, snapshot: snapshot)
        } catch is CancellationError {
            return
        } catch {
            guard self.isCurrentReload(key: key) else {
                return
            }

            self.loadedSnapshot = nil
            self.failedReload = key
            self.store.presentTechnicalError(error)
        }
    }
}
