import SwiftUI

private func formatCardsCount(_ cardsCount: Int) -> String {
    if cardsCount == 1 {
        return aiSettingsLocalizedFormat("settings.workspace.tags.oneCard", "%d card", cardsCount)
    }

    return aiSettingsLocalizedFormat("settings.workspace.tags.multipleCards", "%d cards", cardsCount)
}

private struct TagsReloadKey: Equatable {
    let source: LibraryReadSource
    let localReadVersion: Int
}

struct TagsScreen: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel
    @Environment(SettingsScrollModel.self) private var settingsScroll: SettingsScrollModel
    @Environment(\.locale) private var locale
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var loadedTags: (source: LibraryReadSource, summary: WorkspaceTagsSummary)?
    @State private var failedReload: TagsReloadKey?
    @State private var isSearchPresented: Bool = false
    @State private var searchText: String = ""

    private var reloadKey: TagsReloadKey? {
        #if targetEnvironment(macCatalyst)
        guard self.navigation.isTagsOnLibraryPath, self.navigation.libraryPath.isEmpty else {
            return nil
        }
        #else
        guard self.navigation.selectedTab == .library, self.navigation.libraryPath.last == .tags else {
            return nil
        }
        #endif

        return TagsReloadKey(source: self.store.libraryReadSource, localReadVersion: self.store.localReadVersion)
    }

    private var currentTags: WorkspaceTagsSummary? {
        guard let loadedTags, loadedTags.source == self.store.libraryReadSource else {
            return nil
        }

        return loadedTags.summary
    }

    var body: some View {
        RecentTagBadgeList(store: self.store) { recentTagKeys in
            self.tagsList(recentTagKeys: recentTagKeys)
        }
    }

    private func tagsList(recentTagKeys: Set<String>) -> some View {
        let reloadKey = self.reloadKey
        let source = self.store.libraryReadSource
        let currentTags = self.currentTags
        let tags = currentTags?.tags ?? []
        let filteredTags = workspaceTagSummariesMatchingSearchText(
            tagSummaries: tags,
            searchText: self.searchText
        )

        return List {
            Section {
                Text(
                    aiSettingsLocalized(
                        "settings.workspace.tags.description",
                        "Tags group cards across the workspace. Per-tag counts can overlap when one card has multiple tags."
                    )
                )
                    .foregroundStyle(.secondary)
            }

            Section(aiSettingsLocalized("settings.workspace.row.tags", "Tags")) {
                if currentTags == nil, let reloadKey, self.failedReload == reloadKey {
                    Text(aiSettingsLocalized("common.unavailable", "Unavailable"))
                        .foregroundStyle(.secondary)
                } else if currentTags == nil, source.workspaceId != nil, source.databaseIdentity != nil {
                    Text(aiSettingsLocalized("settings.workspace.tags.loading", "Loading tags…"))
                        .foregroundStyle(.secondary)
                } else if tags.isEmpty {
                    Text(aiSettingsLocalized("settings.workspace.tags.empty", "No tags have been used yet."))
                        .foregroundStyle(.secondary)
                } else if filteredTags.isEmpty {
                    ContentUnavailableView(
                        aiSettingsLocalized("settings.workspace.tags.noMatching", "No Matching Tags"),
                        systemImage: "magnifyingglass",
                        description: Text(aiSettingsLocalized("common.tryDifferentSearch", "Try a different search."))
                    )
                } else if let workspaceId = source.workspaceId {
                    ForEach(filteredTags, id: \.tag) { tagSummary in
                        NavigationLink(value: LibraryNavigationDestination.tagDetail(tag: tagSummary.tag, workspaceId: workspaceId)) {
                            HStack(spacing: 12) {
                                Label(tagSummary.tag, systemImage: "tag")
                                    .foregroundStyle(.primary)

                                Spacer()

                                Text(formatCardsCount(tagSummary.cardsCount))
                                    .font(.subheadline.monospacedDigit())
                                    .foregroundStyle(.secondary)

                                if recentTagKeys.contains(normalizeTagKey(tag: tagSummary.tag)) {
                                    RecentTagBadgeLabel(title: recentTagBadgeTitle(locale: self.locale))
                                }
                            }
                            .accessibilityElement(children: .combine)
                            #if targetEnvironment(macCatalyst)
                            .frame(minHeight: appMinimumTouchTarget)
                            #endif
                            .contentShape(Rectangle())
                        }
                        .padding(.vertical, 4)
                        .rememberedListRow(id: tagSummary.tag)
                    }
                }
            }

            Section {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text(aiSettingsLocalized("settings.workspace.tags.totalCards", "Total cards"))
                            .foregroundStyle(.secondary)

                        Spacer()

                        if let currentTags {
                            Text("\(currentTags.totalCards)")
                                .font(.headline.monospacedDigit())
                        }
                    }

                    Text(
                        aiSettingsLocalized(
                            "settings.workspace.tags.totalCardsDescription",
                            "This count is for the full workspace and does not double-count cards that share tags."
                        )
                    )
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 4)
            }
        }
        .listStyle(.insetGrouped)
        .rememberedListScroll(
            topRowID: self.settingsScroll.topRowID(\.tagsTopRowID, whileOnPath: { self.navigation.isTagsOnLibraryPath }),
            isContentReady: currentTags != nil
        )
        .accessibilityIdentifier(UITestIdentifier.tagsScreen)
        .nativeNavigationTitle(aiSettingsLocalized("settings.workspace.row.tags", "Tags"))
        #if targetEnvironment(macCatalyst)
        .macToolbarContribution(MacToolbarContribution(
            tab: .library,
            role: .navigation,
            search: MacToolbarSearch(
                text: self.searchText,
                prompt: aiSettingsLocalized("settings.workspace.tags.searchPrompt", "Search tags"),
                focusRequest: nil,
                onChange: { self.searchText = $0 },
                onFocusRequestHandled: {}
            )
        ))
        #else
        .searchable(
            text: self.$searchText,
            isPresented: self.$isSearchPresented,
            placement: .automatic,
            prompt: aiSettingsLocalized("settings.workspace.tags.searchPrompt", "Search tags")
        )
        .nativeSearchToolbar(horizontalSizeClass: self.horizontalSizeClass)
        .toolbar {
            AICompanionToolbarItem()
        }
        #endif
        .task(id: reloadKey) {
            if let reloadKey {
                await self.reloadTagsSummary(key: reloadKey)
            }
        }
        .onAppear {
            Analytics.trackScreenViewed(.tags)
        }
        .onDisappear {
            if self.navigation.isTagsOnLibraryPath == false {
                Analytics.trackScreenViewedOnDismiss(of: .tags, restoring: .library)
            }
        }
    }

    private func isCurrentReload(key: TagsReloadKey) -> Bool {
        Task.isCancelled == false && self.reloadKey == key
    }

    @MainActor
    private func reloadTagsSummary(key: TagsReloadKey) async {
        guard self.isCurrentReload(key: key) else {
            return
        }

        self.failedReload = nil
        guard let database = self.store.database, let workspaceId = key.source.workspaceId else {
            self.loadedTags = nil
            return
        }

        do {
            let summary = try await loadLibraryTagsSummaryInBackground(
                databaseURL: database.databaseURL,
                workspaceId: workspaceId
            )
            guard self.isCurrentReload(key: key) else {
                return
            }

            self.loadedTags = (source: key.source, summary: summary)
        } catch is CancellationError {
            return
        } catch {
            guard self.isCurrentReload(key: key) else {
                return
            }

            self.failedReload = key
            self.store.presentTechnicalError(error)
        }
    }
}

private func workspaceTagSummariesMatchingSearchText(
    tagSummaries: [WorkspaceTagSummary],
    searchText: String
) -> [WorkspaceTagSummary] {
    let normalizedSearchText = normalizeTag(rawValue: searchText).lowercased()
    if normalizedSearchText.isEmpty {
        return tagSummaries
    }

    return tagSummaries.filter { tagSummary in
        tagSummary.tag.lowercased().contains(normalizedSearchText)
    }
}

#Preview {
    let navigation = AppNavigationModel()
    NavigationStack {
        TagsScreen()
            .environment(FlashcardsStore())
            .environment(navigation)
            .environment(SettingsScrollModel())
    }
    .onAppear {
        navigation.openLibrary(destination: .tags)
    }
}
