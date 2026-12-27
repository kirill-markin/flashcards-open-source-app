import SwiftUI

private struct DecksSnapshotSource: Equatable {
    let workspaceId: String
    let databaseIdentity: ObjectIdentifier
}

private struct DecksReloadKey: Equatable {
    let source: DecksSnapshotSource?
    let localReadVersion: Int
    let reviewScheduleVersion: Int
    let deckDeletionVersion: Int
    let retryVersion: Int
}

private struct DecksScreenSnapshot {
    let source: DecksSnapshotSource
    let list: DecksListSnapshot
    let tagSuggestions: [TagSuggestion]
}

struct DecksScreen: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel
    @Environment(SettingsScrollModel.self) private var settingsScroll: SettingsScrollModel
    @Environment(\.locale) private var locale
    @Environment(\.dismissSearch) private var dismissSearch
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var isEditorPresented: Bool = false
    @State private var editorSource: DecksSnapshotSource?
    @State private var deckFormState: DeckFormState = emptyDeckFormState()
    @State private var editorErrorMessage: String = ""
    @State private var pendingDeletion: DeckDeletionTarget? = nil
    @State private var loadedDecks: DecksScreenSnapshot?
    @State private var failedReload: DecksReloadKey?
    @State private var reloadRetryVersion: Int = 0
    @State private var isSearchPresented: Bool = false
    @State private var searchText: String = ""

    private var snapshotSource: DecksSnapshotSource? {
        guard let workspaceId = self.store.workspace?.workspaceId,
              let database = self.store.database else {
            return nil
        }

        return DecksSnapshotSource(workspaceId: workspaceId, databaseIdentity: ObjectIdentifier(database))
    }

    private var currentDecks: DecksScreenSnapshot? {
        guard let loadedDecks, loadedDecks.source == self.snapshotSource else {
            return nil
        }

        return loadedDecks
    }

    private var isLoading: Bool {
        self.currentDecks == nil && self.failedReload != self.decksReloadKey
    }

    private var deckListEntries: [DeckScreenListItem] {
        guard let currentDecks else {
            return []
        }

        return makeDeckScreenListItems(decksSnapshot: currentDecks.list, locale: self.locale)
    }

    private var filteredDeckListEntries: [DeckScreenListItem] {
        deckScreenListItemsMatchingSearchText(
            deckListEntries: self.deckListEntries,
            searchText: self.searchText
        )
    }

    private var decksReloadKey: DecksReloadKey? {
        guard self.navigation.selectedTab == .library else {
            return nil
        }
        #if targetEnvironment(macCatalyst)
        guard self.navigation.isDecksOnLibraryPath, self.navigation.libraryPath.isEmpty else {
            return nil
        }
        #else
        guard self.navigation.libraryPath.last == .decks else {
            return nil
        }
        #endif
        return DecksReloadKey(
            source: self.snapshotSource,
            localReadVersion: self.store.localReadVersion,
            reviewScheduleVersion: self.store.reviewScheduleVersion,
            deckDeletionVersion: self.store.deckDeletionVersion,
            retryVersion: self.reloadRetryVersion
        )
    }

    var body: some View {
        let reloadKey = self.decksReloadKey
        List {
            Section {
                Text(aiSettingsLocalized("settings.workspace.decks.description", "Decks are smart filters that include cards matching the tags you choose."))
                    .foregroundStyle(.secondary)
            }

            Section(aiSettingsLocalized("settings.workspace.row.decks", "Decks")) {
                if self.isLoading {
                    Text(aiSettingsLocalized("settings.workspace.decks.loading", "Loading decks…"))
                        .foregroundStyle(.secondary)
                } else if self.currentDecks == nil {
                    Button(aiSettingsLocalized("common.retry", "Retry")) {
                        self.reloadRetryVersion += 1
                    }
                } else if self.filteredDeckListEntries.isEmpty {
                    ContentUnavailableView(
                        aiSettingsLocalized("settings.workspace.decks.noMatching", "No Matching Decks"),
                        systemImage: "magnifyingglass",
                        description: Text(aiSettingsLocalized("common.tryDifferentSearch", "Try a different search."))
                    )
                } else {
                    ForEach(self.filteredDeckListEntries) { deckListEntry in
                        if let persistedDeckId = deckListEntry.persistedDeckId {
                            NavigationLink(value: LibraryNavigationDestination.deckDetail(deckListEntry.destination)) {
                                DeckListRow(deckListEntry: deckListEntry)
                            }
                            .rememberedListRow(id: deckListEntry.id)
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button {
                                    self.pendingDeletion = DeckDeletionTarget(
                                        deckId: persistedDeckId,
                                        name: deckListEntry.title
                                    )
                                } label: {
                                    Label(aiSettingsLocalized("common.delete", "Delete"), systemImage: "trash")
                                }
                                .tint(.red)
                            }
                        } else {
                            NavigationLink(value: LibraryNavigationDestination.deckDetail(deckListEntry.destination)) {
                                DeckListRow(deckListEntry: deckListEntry)
                            }
                            .accessibilityIdentifier(UITestIdentifier.decksAllCardsRow)
                            .rememberedListRow(id: deckListEntry.id)
                        }
                    }
                }
            }
        }
        .modifier(DeckDeletionConfirmation(pendingDeletion: self.$pendingDeletion, onDelete: self.deleteDeck))
        .listStyle(.insetGrouped)
        .rememberedListScroll(
            topRowID: self.settingsScroll.topRowID(\.decksTopRowID, whileOnPath: { self.navigation.isDecksOnLibraryPath }),
            isContentReady: self.isLoading == false
        )
        .accessibilityIdentifier(UITestIdentifier.decksScreen)
        .nativeNavigationTitle(aiSettingsLocalized("settings.workspace.row.decks", "Decks"))
        #if targetEnvironment(macCatalyst)
        .macToolbarContribution(MacToolbarContribution(
            tab: .library,
            role: .navigation,
            trailing: [MacToolbarGroup(identifier: "settings.decks.actions", actions: [
                MacToolbarAction(
                    identifier: "settings.decks.add",
                    symbol: "plus",
                    label: aiSettingsLocalized("settings.workspace.decks.newDeck", "New deck"),
                    isEnabled: self.snapshotSource != nil
                ) { _ in self.beginCreating() }
            ])],
            search: MacToolbarSearch(
                text: self.searchText,
                prompt: aiSettingsLocalized("settings.workspace.decks.searchPrompt", "Search decks"),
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
            prompt: aiSettingsLocalized("settings.workspace.decks.searchPrompt", "Search decks")
        )
        .nativeSearchToolbar(horizontalSizeClass: self.horizontalSizeClass)
        #endif
        .task(id: reloadKey) {
            if let reloadKey {
                await self.reloadDecksSnapshot(key: reloadKey)
            }
        }
        .onChange(of: self.snapshotSource) { _, _ in
            self.isEditorPresented = false
            self.pendingDeletion = nil
        }
        .onAppear {
            Analytics.trackScreenViewed(.decks)
        }
        .onDisappear {
            // This also fires when a deck detail is pushed on top, and naming Library then would
            // record a view the person never had and hide their next real one behind the dedupe.
            // The tracker guard cannot settle that one, because it would depend on
            // `DeckDetailScreen.onAppear` winning a race SwiftUI does not order — and every deck
            // open would take that race. The Library path answers it from state instead: the push
            // appends the deck detail and leaves `decks` on the path, a tab switch away leaves it
            // there too, and only the pop back to the Library hub has removed it. This screen is
            // reachable no other way, so the path is the whole question.
            // `DeckDetailScreen.onDisappear` reads the same value for the opposite decision — the
            // list still on the path is what it lands on — so the two must stay separate rather
            // than be merged into one guard.
            guard self.navigation.isDecksOnLibraryPath == false else {
                return
            }

            Analytics.trackScreenViewedOnDismiss(of: .decks, restoring: .library)
        }
        #if !targetEnvironment(macCatalyst)
        .toolbar {
            AICompanionToolbarItem()
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    self.beginCreating()
                } label: {
                    Label(aiSettingsLocalized("settings.workspace.decks.newDeck", "New deck"), systemImage: "plus")
                }
                .disabled(self.snapshotSource == nil)
            }
        }
        #endif
        .sheet(
            isPresented: $isEditorPresented,
            onDismiss: {
                // From the presentation, never from the content, for the reason
                // `Analytics.trackScreenViewedOnDismiss` gives. Saving pushes the new deck's detail
                // screen, which reports itself; this restore is then refused because the tracker no
                // longer holds the editor.
                Analytics.trackScreenViewedOnDismiss(of: .deckEditor, restoring: .decks)
            }
        ) {
            NavigationStack {
                DeckEditorView(
                    title: aiSettingsLocalized("settings.workspace.decks.newDeck", "New deck"),
                    availableTagSuggestions: self.currentDecks?.tagSuggestions ?? [],
                    isLoadingTagSuggestions: self.isLoading,
                    errorMessage: self.editorErrorMessage,
                    formState: $deckFormState,
                    savedDeck: nil,
                    onMaintenanceDismissed: {},
                    onCancel: {
                        isEditorPresented = false
                    },
                    onSave: {
                        self.saveDeck()
                    },
                    onDelete: nil
                )
            }
            .technicalErrorSheetHost(store: self.store)
            .onAppear {
                Analytics.trackScreenViewed(.deckEditor)
            }
        }
    }

    private func beginCreating() {
        guard let snapshotSource else {
            return
        }

        self.editorSource = snapshotSource
        self.dismissDecksSearch()
        self.deckFormState = emptyDeckFormState()
        self.editorErrorMessage = ""
        self.isEditorPresented = true
    }

    private func dismissDecksSearch() {
        self.dismissSearch()
        self.isSearchPresented = false
    }

    private func saveDeck() {
        guard let editorSource, editorSource == self.snapshotSource else {
            self.isEditorPresented = false
            return
        }

        if let validationMessage = deckEditorValidationMessage(formState: self.deckFormState) {
            self.editorErrorMessage = validationMessage
            return
        }

        do {
            let createdDeck: Deck = try store.createDeck(input: makeDeckEditorInput(formState: deckFormState))
            self.editorErrorMessage = ""
            self.isEditorPresented = false
            self.navigation.libraryPath.append(
                LibraryNavigationDestination.deckDetail(.deck(deckId: createdDeck.deckId))
            )
        } catch {
            self.store.presentTechnicalError(error)
        }
    }

    private func deleteDeck(deckId: String) {
        guard let currentDecks,
              currentDecks.list.deckSummaries.contains(where: { $0.deckId == deckId }) else {
            return
        }

        do {
            try store.deleteDeck(deckId: deckId)
            self.loadedDecks = DecksScreenSnapshot(
                source: currentDecks.source,
                list: DecksListSnapshot(
                    deckSummaries: currentDecks.list.deckSummaries.filter { $0.deckId != deckId },
                    allCardsStats: currentDecks.list.allCardsStats
                ),
                tagSuggestions: currentDecks.tagSuggestions
            )
        } catch {
            self.store.presentTechnicalError(error)
        }
    }

    private func isCurrentDecksReload(key: DecksReloadKey) -> Bool {
        Task.isCancelled == false && self.decksReloadKey == key
    }

    @MainActor
    private func reloadDecksSnapshot(key: DecksReloadKey) async {
        guard self.isCurrentDecksReload(key: key) else {
            return
        }

        self.failedReload = nil
        do {
            let database = try requireLocalDatabase(database: self.store.database)
            let workspaceId = try requireWorkspaceId(workspace: self.store.workspace)
            let loaded = try await loadDecksListSnapshotInBackground(
                databaseURL: database.databaseURL,
                workspaceId: workspaceId,
                now: Date()
            )
            guard self.isCurrentDecksReload(key: key) else {
                return
            }

            let tagSuggestions = loaded.tagsSummary.tags.map { tagSummary in
                TagSuggestion(
                    tag: tagSummary.tag,
                    countState: .ready(cardsCount: tagSummary.cardsCount)
                )
            }
            self.loadedDecks = DecksScreenSnapshot(
                source: DecksSnapshotSource(workspaceId: workspaceId, databaseIdentity: ObjectIdentifier(database)),
                list: loaded.snapshot,
                tagSuggestions: tagSuggestions
            )
        } catch {
            guard self.isCurrentDecksReload(key: key) else {
                return
            }

            self.failedReload = key
            self.store.presentTechnicalError(error)
        }
    }
}

private func deckScreenListItemsMatchingSearchText(
    deckListEntries: [DeckScreenListItem],
    searchText: String
) -> [DeckScreenListItem] {
    let normalizedSearchText = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if normalizedSearchText.isEmpty {
        return deckListEntries
    }

    return deckListEntries.filter { deckListEntry in
        deckListEntry.title.lowercased().contains(normalizedSearchText)
            || deckListEntry.filterSummary?.lowercased().contains(normalizedSearchText) == true
    }
}

struct DeckCardSummaryRows: View {
    let stats: DeckCardStats

    var body: some View {
        SummaryRow(
            title: aiSettingsLocalized("settings.workspace.overview.cards", "Cards"),
            value: self.stats.totalCards.formatted(),
            symbolName: "square.stack.3d.up"
        )
        SummaryRow(
            title: aiSettingsLocalized("settings.workspace.decks.toStudy", "To study"),
            value: self.stats.dueCards.formatted(),
            symbolName: "clock.badge.checkmark"
        )
        SummaryRow(
            title: aiSettingsLocalized("settings.workspace.overview.new", "New"),
            value: self.stats.newCards.formatted(),
            symbolName: "plus.circle"
        )
    }
}

private struct SummaryRow: View {
    let title: String
    let value: String
    let symbolName: String

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbolName)
                .font(.title3)
                .foregroundStyle(.tint)
                .frame(width: 28)

            Text(title)
                .foregroundStyle(Color.primary)

            Spacer()

            Text(value)
                .foregroundStyle(Color.primary)
                .font(.headline.monospacedDigit())
        }
        .padding(.vertical, 4)
    }
}

private struct DeckListRow: View {
    let deckListEntry: DeckScreenListItem
    /// Title width the one-line layout must leave beside the counts; a longer name wraps there instead of forcing a stacked row.
    @ScaledMetric(relativeTo: .headline) private var minimumTitleWidth: CGFloat = 80

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            // The counts never truncate: when they cannot share the title's line (long translations, accessibility sizes), they move below it, then onto separate lines that wrap.
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    self.titleText
                    Spacer(minLength: 0)
                    self.inlineCounts
                        .fixedSize()
                }

                VStack(alignment: .leading, spacing: 4) {
                    self.titleText
                    self.inlineCounts
                        .fixedSize()
                }

                VStack(alignment: .leading, spacing: 4) {
                    self.titleText
                    self.cardCountText
                    self.toStudyCountText
                }
            }
            .fixedSize(horizontal: false, vertical: true)

            if let filterSummary = deckListEntry.filterSummary {
                Text(filterSummary)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 4)
    }

    private var titleText: some View {
        Text(deckListEntry.title)
            .foregroundStyle(Color.primary)
            .font(.headline)
            // Only the counts decide which layout fits; the name wraps in full in whichever layout is chosen, so a nested deck keeps its last part.
            .frame(idealWidth: minimumTitleWidth, alignment: .leading)
    }

    private var inlineCounts: some View {
        HStack(spacing: 4) {
            self.cardCountText
            Text(verbatim: "·")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            self.toStudyCountText
        }
    }

    private var cardCountText: some View {
        Text(String(localized: "catalog.list.card_count \(deckListEntry.stats.totalCards)", table: "Foundation"))
            .font(.subheadline)
            .foregroundStyle(.secondary)
    }

    private var toStudyCountText: some View {
        Text(aiSettingsLocalizedFormat("settings.workspace.decks.toStudyCount", "%d to study", deckListEntry.stats.dueCards))
            .font(.subheadline)
            .foregroundStyle(.secondary)
    }
}

enum DeckScreenDestination: Hashable, Sendable {
    case allCards
    case deck(deckId: String)
}

private struct DeckScreenListItem: Identifiable, Hashable {
    let id: String
    let title: String
    /// Nil for the All cards item, whose title already says what it includes.
    let filterSummary: String?
    let stats: DeckCardStats
    let destination: DeckScreenDestination
    let persistedDeckId: String?
}

private extension DeckDetailSnapshot {
    var title: String {
        switch self {
        case .allCards:
            return allCardsDeckLabel
        case .deck(let deckItem, _):
            return deckItem.deck.name
        }
    }

    var filterSummary: String {
        switch self {
        case .allCards:
            return allCardsDeckLabel
        case .deck(let deckItem, _):
            return formatDeckFilterDefinition(filterDefinition: deckItem.deck.filterDefinition)
        }
    }

    var stats: DeckCardStats {
        switch self {
        case .allCards(let stats, _):
            return stats
        case .deck(let deckItem, _):
            return DeckCardStats(
                totalCards: deckItem.totalCards,
                dueCards: deckItem.dueCards,
                newCards: deckItem.newCards,
                reviewedCards: deckItem.reviewedCards
            )
        }
    }

    var cards: [Card] {
        switch self {
        case .allCards(_, let cards):
            return cards
        case .deck(_, let cards):
            return cards
        }
    }

    var emptyMessage: String {
        switch self {
        case .allCards:
            return aiSettingsLocalized("settings.workspace.decks.emptyAllCards", "You haven't created any cards yet.")
        case .deck:
            return aiSettingsLocalized("settings.workspace.decks.emptyDeck", "This deck doesn't have any matching cards yet.")
        }
    }

    var allowsEditing: Bool {
        switch self {
        case .allCards:
            return false
        case .deck:
            return true
        }
    }

    var hasEmptyDeckRules: Bool {
        switch self {
        case .allCards:
            return false
        case .deck(let deckItem, _):
            return deckFilterDefinitionHasRules(filterDefinition: deckItem.deck.filterDefinition) == false
        }
    }
}

private struct DeckDetailReloadKey: Equatable {
    let source: LibraryReadSource
    let destination: DeckScreenDestination
    let localReadVersion: Int
    let reviewScheduleVersion: Int
    let deckDeletionVersion: Int
}

struct DeckDetailScreen: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel
    @Environment(\.dismiss) private var dismiss

    let destination: DeckScreenDestination

    @State private var isEditorPresented: Bool = false
    @State private var editingDeck: Deck?
    @State private var deckFormState: DeckFormState = emptyDeckFormState()
    @State private var editorErrorMessage: String = ""
    @State private var pendingDeletion: DeckDeletionTarget? = nil
    @State private var didDeleteDeck: Bool = false
    @State private var loadedDetail: (key: DeckDetailReloadKey, detail: DeckDetailSnapshot?)?
    @State private var loadedTagSuggestions: (source: LibraryReadSource, suggestions: [TagSuggestion])?
    @State private var failedReload: DeckDetailReloadKey?
    @State private var isLoadingDetail = false

    private var reloadKey: DeckDetailReloadKey? {
        let page = LibraryNavigationDestination.deckDetail(self.destination)
        #if targetEnvironment(macCatalyst)
        guard self.navigation.isDecksOnLibraryPath, self.navigation.libraryPath == LibraryNavigationPath([page]) else {
            return nil
        }
        #else
        guard self.navigation.selectedTab == .library, self.navigation.libraryPath.last == page else {
            return nil
        }
        #endif

        return DeckDetailReloadKey(
            source: self.store.libraryReadSource,
            destination: self.destination,
            localReadVersion: self.store.localReadVersion,
            reviewScheduleVersion: self.store.reviewScheduleVersion,
            deckDeletionVersion: self.store.deckDeletionVersion
        )
    }

    private var currentDetail: DeckDetailSnapshot? {
        guard let loadedDetail,
              loadedDetail.key.source == self.store.libraryReadSource,
              loadedDetail.key.destination == self.destination else {
            return nil
        }

        return loadedDetail.detail
    }

    private var currentTagSuggestions: [TagSuggestion] {
        guard let loadedTagSuggestions, loadedTagSuggestions.source == self.store.libraryReadSource else {
            return []
        }

        return loadedTagSuggestions.suggestions
    }

    private var hasCurrentDeckDetail: Bool {
        guard let reloadKey, let loadedDetail else {
            return false
        }

        return self.isLoadingDetail == false && loadedDetail.key == reloadKey && loadedDetail.detail != nil
    }

    private var canOpenReview: Bool {
        self.currentDeckId == nil || self.hasCurrentDeckDetail
    }

    private var currentDeckId: String? {
        switch destination {
        case .allCards:
            return nil
        case .deck(let deckId):
            return deckId
        }
    }

    private var reviewFilter: ReviewFilter {
        switch destination {
        case .allCards:
            return .allCards
        case .deck(let deckId):
            return .deck(deckId: deckId)
        }
    }

    var body: some View {
        let reloadKey = self.reloadKey
        let didFail = reloadKey.map { self.failedReload == $0 } ?? false
        let detailState = self.currentDetail

        List {
            if let detailState {
                Section(aiSettingsLocalized("settings.workspace.decks.section.deckRules", "Deck rules")) {
                    DeckCardSummaryRows(stats: detailState.stats)
                    Text(detailState.filterSummary)
                        .foregroundStyle(.secondary)

                    if detailState.hasEmptyDeckRules {
                        Text(aiSettingsLocalized("settings.workspace.decks.emptyRulesIncludesAllCards", "This deck has no rules, so it includes all cards."))
                            .foregroundStyle(.secondary)
                    }
                }

                Section {
                    Button {
                        self.openReview()
                    } label: {
                        Label(reviewActionTitle(detailState: detailState), systemImage: "rectangle.on.rectangle")
                    }
                    .disabled(self.canOpenReview == false)
                }

                Section(aiSettingsLocalized("settings.workspace.decks.section.matchingCards", "Matching cards")) {
                    if detailState.cards.isEmpty {
                        Text(detailState.emptyMessage)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(detailState.cards) { card in
                            CardRow(card: card)
                        }
                    }
                }

            } else if didFail {
                Section {
                    Text(aiSettingsLocalized("common.unavailable", "Unavailable"))
                        .foregroundStyle(.secondary)
                }
            } else if reloadKey == nil || self.loadedDetail?.key != reloadKey {
                Section {
                    ProgressView(aiSettingsLocalized("common.loading", "Loading..."))
                }
            } else {
                Section {
                    Text(aiSettingsLocalized("settings.workspace.decks.notFound", "Deck not found."))
                        .foregroundStyle(.secondary)
                }
            }
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier(UITestIdentifier.deckDetailScreen)
        .nativeNavigationTitle(detailState?.title ?? aiSettingsLocalized("settings.workspace.decks.deck", "Deck"))
        .task(id: reloadKey) {
            if let reloadKey {
                await self.reloadDetailState(key: reloadKey)
            }
        }
        .onAppear {
            Analytics.trackScreenViewed(.deckDetail)
        }
        .onDisappear {
            // Popping back usually lands on the decks list, which now has a surface of its own, but
            // not always: the long-press menu on the standard back button pops several levels at
            // once, and jumping straight to the Library hub takes the list away with the detail.
            // Naming the list then would record a view the person never had and park the tracker on
            // it, so the Library arrival is never reported and their genuine next arrival on the
            // list is swallowed by the dedupe. The Library path is the same settled state the
            // list's own guard reads, and it still holds `decks` for as long as the list is in the
            // stack; only a pop that removed the list has cleared it. The list uses that to return
            // early on the push, this uses it to land on the Library hub — the same value, opposite
            // decisions, so the two guards must not be merged. Conditional, because this also fires
            // for a tab switch away from an open deck detail, where `selectTab` has already
            // reported the destination and the tracker guard refuses.
            Analytics.trackScreenViewedOnDismiss(
                of: .deckDetail,
                restoring: self.navigation.isDecksOnLibraryPath ? .decks : .library
            )
        }
        #if targetEnvironment(macCatalyst)
        .macToolbarContribution(MacToolbarContribution(
            tab: .library,
            role: .navigation,
            trailing: detailState?.allowsEditing == true ? [
                MacToolbarGroup(identifier: "settings.deckDetail.actions", actions: [
                    MacToolbarAction(
                        identifier: "settings.deckDetail.edit",
                        symbol: "pencil",
                        label: aiSettingsLocalized("common.edit", "Edit"),
                        isEnabled: self.hasCurrentDeckDetail
                    ) { _ in self.beginEditing() }
                ])
            ] : []
        ))
        #else
        .toolbar {
            AICompanionToolbarItem()
            if detailState?.allowsEditing == true {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(aiSettingsLocalized("common.edit", "Edit")) {
                        self.beginEditing()
                    }
                    .disabled(self.hasCurrentDeckDetail == false)
                }
            }
        }
        #endif
        .sheet(
            isPresented: $isEditorPresented,
            onDismiss: {
                if self.didDeleteDeck {
                    Analytics.trackScreenViewedOnDismiss(of: .deckEditor, restoring: .decks)
                    self.dismiss()
                } else {
                    Analytics.trackScreenViewedOnDismiss(of: .deckEditor, restoring: .deckDetail)
                }
            }
        ) {
            NavigationStack {
                DeckEditorView(
                    title: aiSettingsLocalized("settings.workspace.decks.editDeck", "Edit deck"),
                    availableTagSuggestions: self.currentTagSuggestions,
                    isLoadingTagSuggestions: false,
                    errorMessage: self.editorErrorMessage,
                    formState: $deckFormState,
                    savedDeck: self.editingDeck,
                    onMaintenanceDismissed: self.reloadEditingDeckRules,
                    onCancel: {
                        isEditorPresented = false
                    },
                    onSave: {
                        self.saveDeckChanges()
                    },
                    onDelete: self.beginDeletingDeck
                )
            }
            .modifier(DeckDeletionConfirmation(pendingDeletion: self.$pendingDeletion, onDelete: self.deleteDeck))
            .technicalErrorSheetHost(store: self.store)
            .onAppear {
                Analytics.trackScreenViewed(.deckEditor)
            }
        }
    }

    private func beginEditing() {
        guard let deck = self.loadDeckForAction() else {
            return
        }

        do {
            self.deckFormState = try makeDeckFormState(deck: deck)
            self.editingDeck = deck
            self.editorErrorMessage = ""
            self.isEditorPresented = true
        } catch {
            self.store.presentTechnicalError(error)
        }
    }

    private func loadDeckForAction() -> Deck? {
        guard self.hasCurrentDeckDetail, let reloadKey, let deckId = self.currentDeckId else {
            return nil
        }

        // Sync can commit deck changes before publishing the local read version.
        do {
            return try self.store.loadDeck(deckId: deckId)
        } catch LocalStoreError.notFound {
            self.loadedDetail = (key: reloadKey, detail: nil)
        } catch {
            self.store.presentTechnicalError(error)
        }
        return nil
    }

    private func saveDeckChanges() {
        guard let editingDeck else {
            self.editorErrorMessage = aiSettingsLocalized("settings.workspace.decks.notFound", "Deck not found.")
            return
        }

        if let validationMessage = deckEditorValidationMessage(formState: self.deckFormState) {
            self.editorErrorMessage = validationMessage
            return
        }

        do {
            try store.updateDeck(
                deckId: editingDeck.deckId,
                input: makeDeckEditorInput(formState: self.deckFormState),
                observedTags: editingDeck.filterDefinition.tags
            )
            self.editorErrorMessage = ""
            self.isEditorPresented = false
        } catch LocalStoreError.validation(let message) {
            self.reloadEditingDeckRules()
            self.editorErrorMessage = message
        } catch {
            self.store.presentTechnicalError(error)
        }
    }

    private func reloadEditingDeckRules() {
        guard let editingDeck else {
            return
        }
        do {
            let latestDeck = try self.store.loadDeck(deckId: editingDeck.deckId)
            self.deckFormState = self.formStateByReconcilingDeckRules(latestDeck: latestDeck)
            self.editingDeck = latestDeck
        } catch LocalStoreError.notFound {
            self.editingDeck = nil
            self.editorErrorMessage = aiSettingsLocalized("settings.workspace.decks.notFound", "Deck not found.")
        } catch {
            self.store.presentTechnicalError(error)
        }
    }

    private func formStateByReconcilingDeckRules(latestDeck: Deck) -> DeckFormState {
        guard let editingDeck else {
            return self.deckFormState
        }
        var formState = self.deckFormState
        formState.tags = reconcileDraftTags(
            draftTags: formState.tags,
            observedTags: editingDeck.filterDefinition.tags,
            refreshedTags: latestDeck.filterDefinition.tags
        )
        return formState
    }

    private func beginDeletingDeck() {
        guard let deckId = self.currentDeckId else {
            return
        }

        do {
            let deck = try self.store.loadDeck(deckId: deckId)
            self.pendingDeletion = DeckDeletionTarget(deckId: deck.deckId, name: deck.name)
        } catch {
            self.store.presentTechnicalError(error)
        }
    }

    private func deleteDeck(deckId: String) {
        do {
            try self.store.deleteDeck(deckId: deckId)
            self.didDeleteDeck = true
            self.isEditorPresented = false
        } catch {
            self.store.presentTechnicalError(error)
        }
    }

    private func openReview() {
        if self.currentDeckId != nil && self.loadDeckForAction() == nil {
            return
        }

        if self.currentDeckId != nil {
            Analytics.track(.deckReviewRequested, screen: .deckDetail)
        }
        store.selectReviewFilter(reviewFilter: reviewFilter)
        navigation.selectTab(.review)
    }

    private func isCurrentReload(key: DeckDetailReloadKey) -> Bool {
        Task.isCancelled == false && self.reloadKey == key
    }

    @MainActor
    private func reloadDetailState(key: DeckDetailReloadKey) async {
        guard self.isCurrentReload(key: key) else {
            return
        }

        self.failedReload = nil
        self.isLoadingDetail = true
        do {
            let database = try requireLocalDatabase(database: self.store.database)
            let workspaceId = try requireWorkspaceId(workspace: self.store.workspace)
            let snapshot = try await loadDeckDetailSnapshotInBackground(
                databaseURL: database.databaseURL,
                workspaceId: workspaceId,
                destination: key.destination,
                now: Date()
            )
            guard self.isCurrentReload(key: key) else {
                return
            }

            self.loadedDetail = (key: key, detail: snapshot.detail)
            self.loadedTagSuggestions = (source: key.source, suggestions: snapshot.tagSuggestions)
            self.isLoadingDetail = false
        } catch is CancellationError {
            return
        } catch {
            guard self.isCurrentReload(key: key) else {
                return
            }

            self.loadedDetail = nil
            self.failedReload = key
            self.isLoadingDetail = false
            self.store.presentTechnicalError(error)
        }
    }
}

private struct DeckEditorView: View {
    let title: String
    let availableTagSuggestions: [TagSuggestion]
    let isLoadingTagSuggestions: Bool
    let errorMessage: String
    @Binding var formState: DeckFormState
    let savedDeck: Deck?
    let onMaintenanceDismissed: () -> Void
    let onCancel: () -> Void
    let onSave: () -> Void
    let onDelete: (() -> Void)?

    var body: some View {
        ReadableContentLayout(
            maxWidth: flashcardsReadableFormMaxWidth,
            horizontalPadding: 0
        ) {
            Form {
                if errorMessage.isEmpty == false {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(.red)
                    }
                }

                Section {
                    Text(aiSettingsLocalized("settings.workspace.decks.editorSmartFilterDescription", "A Deck is a smart filter."))
                    Text(aiSettingsLocalized("settings.workspace.decks.editorMatchingRulesDescription", "Cards match by the tags you select. You can select the Deck from the top-left menu on Review."))
                }
                .foregroundStyle(.secondary)

                Section(aiSettingsLocalized("settings.workspace.decks.section.name", "Name")) {
                    TextField(aiSettingsLocalized("settings.workspace.decks.deckName", "Deck name"), text: $formState.name)
                }

                Section(aiSettingsLocalized("settings.workspace.row.tags", "Tags")) {
                    NavigationLink {
                        TagPickerView(
                            selectedTags: $formState.tags,
                            suggestions: availableTagSuggestions
                        )
                    } label: {
                        HStack {
                            TagsFieldRow(summary: formatTagSelectionSummary(tags: formState.tags))
                            if isLoadingTagSuggestions {
                                ProgressView()
                            }
                        }
                    }
                    .disabled(isLoadingTagSuggestions)

                    Text(
                        formatDeckFilterDefinition(
                            filterDefinition: buildDeckFilterDefinition(
                                tags: formState.tags
                            )
                        )
                    )
                    .foregroundStyle(.secondary)
                }

                if let savedDeck, let onDelete {
                    let rulesChanged = Set(self.formState.tags) != Set(savedDeck.filterDefinition.tags)
                    Section {
                        CardMaintenanceButton(
                            scope: CardMaintenanceScope(
                                workspaceId: savedDeck.workspaceId,
                                kind: .resetDeck,
                                target: savedDeck.deckId,
                                expectedDeckFilter: savedDeck.filterDefinition
                            ),
                            isAvailable: rulesChanged == false,
                            onDismiss: self.onMaintenanceDismissed,
                            onCompleted: {}
                        )

                        if rulesChanged {
                            Text(aiSettingsLocalized(
                                "settings.workspace.cardMaintenance.saveDeckRules",
                                "Save the deck rules before resetting study progress."
                            ))
                            .foregroundStyle(.secondary)
                        }

                        Button(aiSettingsLocalized("settings.workspace.decks.deleteDeck", "Delete deck"), role: .destructive, action: onDelete)
                    }
                }
            }
        }
        .navigationTitle(title)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button(aiSettingsLocalized("common.cancel", "Cancel"), action: onCancel)
            }

            ToolbarItem(placement: .topBarTrailing) {
                Button(aiSettingsLocalized("common.save", "Save"), action: onSave)
            }
        }
    }
}

private struct DeckFormState {
    var name: String
    var tags: [String]
}

private func emptyDeckFormState() -> DeckFormState {
    DeckFormState(
        name: "",
        tags: []
    )
}

private func makeDeckEditorInput(formState: DeckFormState) -> DeckEditorInput {
    DeckEditorInput(
        name: formState.name.trimmingCharacters(in: .whitespacesAndNewlines),
        filterDefinition: buildDeckFilterDefinition(
            tags: formState.tags
        )
    )
}

private func makeDeckFormState(deck: Deck) throws -> DeckFormState {
    return DeckFormState(
        name: deck.name,
        tags: deck.filterDefinition.tags
    )
}

private func deckFormStateHasFilterRules(formState: DeckFormState) -> Bool {
    deckFilterDefinitionHasRules(
        filterDefinition: buildDeckFilterDefinition(
            tags: formState.tags
        )
    )
}

private func deckEditorValidationMessage(formState: DeckFormState) -> String? {
    let trimmedName = formState.name.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedName.isEmpty {
        return deckEditorEmptyNameValidationMessage()
    }

    if deckFormStateHasFilterRules(formState: formState) == false {
        return deckEditorEmptyRulesValidationMessage()
    }

    return nil
}

private func deckFilterDefinitionHasRules(filterDefinition: DeckFilterDefinition) -> Bool {
    filterDefinition.tags.isEmpty == false
}

private func deckEditorEmptyNameValidationMessage() -> String {
    aiSettingsLocalized(
        "settings.workspace.decks.emptyNameValidation",
        "Enter a deck name."
    )
}

private func reviewActionTitle(detailState: DeckDetailSnapshot) -> String {
    switch detailState {
    case .allCards:
        return aiSettingsLocalized("settings.workspace.decks.openReview", "Open review")
    case .deck:
        return aiSettingsLocalized("settings.workspace.decks.reviewThisDeck", "Review this deck")
    }
}

private func makeDeckScreenListItems(decksSnapshot: DecksListSnapshot, locale: Locale) -> [DeckScreenListItem] {
    let sortedDeckSummaries = decksSnapshot.deckSummaries.sorted { left, right in
        deckNamePrecedes(
            leftName: left.name,
            leftId: left.deckId,
            rightName: right.name,
            rightId: right.deckId,
            locale: locale
        )
    }
    return [makeAllCardsDeckScreenListItem(stats: decksSnapshot.allCardsStats)] + sortedDeckSummaries.map { deckSummary in
        DeckScreenListItem(
            id: deckSummary.id,
            title: deckSummary.name,
            filterSummary: formatDeckFilterDefinition(filterDefinition: deckSummary.filterDefinition),
            stats: DeckCardStats(
                totalCards: deckSummary.totalCards,
                dueCards: deckSummary.dueCards,
                newCards: deckSummary.newCards,
                reviewedCards: deckSummary.reviewedCards
            ),
            destination: .deck(deckId: deckSummary.deckId),
            persistedDeckId: deckSummary.deckId
        )
    }
}

private func makeAllCardsDeckScreenListItem(stats: DeckCardStats) -> DeckScreenListItem {
    return DeckScreenListItem(
        id: "system-all-cards",
        title: allCardsDeckLabel,
        filterSummary: nil,
        stats: stats,
        destination: .allCards,
        persistedDeckId: nil
    )
}

private struct DeckDeletionTarget {
    let deckId: String
    let name: String
}

private struct DeckDeletionConfirmation: ViewModifier {
    @Binding var pendingDeletion: DeckDeletionTarget?
    let onDelete: (String) -> Void

    func body(content: Content) -> some View {
        content.confirmationDialog(
            aiSettingsLocalizedFormat(
                "settings.workspace.decks.deleteConfirmation.title",
                "Delete “%@”?",
                self.pendingDeletion?.name ?? ""
            ),
            isPresented: Binding(
                get: { self.pendingDeletion != nil },
                set: { isPresented in
                    if isPresented == false {
                        self.pendingDeletion = nil
                    }
                }
            ),
            titleVisibility: .visible,
            presenting: self.pendingDeletion
        ) { target in
            Button(aiSettingsLocalized("settings.workspace.decks.deleteDeck", "Delete deck"), role: .destructive) {
                self.onDelete(target.deckId)
            }
            Button(aiSettingsLocalized("common.cancel", "Cancel"), role: .cancel) {}
        } message: { _ in
            Text(aiSettingsLocalized(
                "settings.workspace.decks.deleteConfirmation.message",
                "Your cards will remain. This removes only the saved deck filter."
            ))
        }
    }
}
