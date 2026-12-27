import OSLog
import SwiftUI

private let reviewCardsStringsTableName: String = "ReviewCards"
private let cardsAIHandoffLogger: Logger = Logger(
    subsystem: appBundleIdentifier(),
    category: "ai_handoff"
)

private enum CardsAIHandoffEvent: String {
    case capture
    case saveFailed = "save_failed"
    case open
}

private func cardsAIHandoffDiagnosticIdSuffix(_ value: String) -> String {
    let trimmedValue = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmedValue.isEmpty == false else {
        return "-"
    }

    return String(trimmedValue.suffix(8))
}

private func cardsAIHandoffAppTabDiagnosticValue(_ tab: AppTab) -> String {
    switch tab {
    case .review:
        return "review"
    case .progress:
        return "progress"
    case .ai:
        return "ai"
    case .library:
        return "library"
    case .settings:
        return "settings"
    }
}

private func localizedCardsLoadFailedMessage() -> String {
    String(localized: "Cards couldn't load. Try again.", table: reviewCardsStringsTableName)
}

enum CardEditorPresentation: Hashable, Identifiable {
    case create
    case edit(cardId: String)

    var title: String {
        switch self {
        case .create:
            return String(localized: "New card", table: reviewCardsStringsTableName)
        case .edit:
            return String(localized: "Edit card", table: reviewCardsStringsTableName)
        }
    }

    var isEditing: Bool {
        switch self {
        case .create:
            return false
        case .edit:
            return true
        }
    }

    var editingCardId: String? {
        switch self {
        case .create:
            return nil
        case .edit(let cardId):
            return cardId
        }
    }

    var id: String {
        switch self {
        case .create:
            return "create"
        case .edit(let cardId):
            return "edit-\(cardId)"
        }
    }
}

struct CardsScreen: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel
    @Environment(CardsScreenModel.self) private var cardsModel: CardsScreenModel
    @Environment(\.dismissSearch) private var dismissSearch
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.showsAICompanionBarBackground) private var isBesideCompanion
    @Environment(\.tabBarPlacement) private var tabBarPlacement

    @State private var editorPresentation: CardEditorPresentation? = nil
    @State private var pendingDeletion: Card? = nil
    @State private var isFilterSheetPresented: Bool = false
    @State private var listTopInset: CGFloat = 0
    @State private var cardIdsBelowListTop: Set<String> = []
    @State private var draftFilter: CardFilter? = nil
    @State private var cardFormState: CardFormState = CardFormState(
        editorSessionId: UUID(),
        readOnlyMetadata: nil,
        frontText: "",
        backText: "",
        frontTextSelection: nil,
        backTextSelection: nil,
        observedFrontText: nil,
        observedBackText: nil,
        observedTags: [],
        tags: [],
        mediaAssetIdsReadyForUpload: []
    )
    @State private var screenErrorMessage: String = ""
    @State private var cardsLoadErrorMessage: String = ""
    @State private var searchAnalytics = SettledSearchAnalytics()
    @State private var loadedQueryKey: String?
    @State private var availableTagSuggestions: [TagSuggestion] = []
    /// Workspace data the tag suggestions were read from. Only typing a query reuses them;
    /// appearing, clearing search and closing the editor read them again.
    @State private var tagSuggestionsSourceKey: String?

    private var activeFilterDimensionCount: Int {
        cardFilterActiveDimensionCount(filter: self.cardsModel.committedFilter)
    }

    /// Nil until the current workspace's list has loaded once.
    private var currentWorkspaceCardsSnapshot: CardsListSnapshot? {
        guard let loadedSnapshot = self.cardsModel.loadedSnapshot,
              loadedSnapshot.workspaceId == self.store.workspace?.workspaceId else {
            return nil
        }

        return loadedSnapshot.snapshot
    }

    private var usesTopTabNavigation: Bool {
        UIDevice.current.userInterfaceIdiom == .pad && self.tabBarPlacement == .topBar
    }

    /// A floating tab bar or the side chat shares the bar's row, so Cards keeps a native title and a compact search
    /// instead of its sidebar column's own title and full search field.
    private var sharesBarRow: Bool {
        self.usesTopTabNavigation || self.isBesideCompanion
    }

    private var cardsColumnTitle: some View {
        Text(String(localized: "Cards", table: reviewCardsStringsTableName))
            .font(.headline)
            .accessibilityAddTraits(.isHeader)
    }

    var body: some View {
        ScrollViewReader { scrollProxy in
            self.bodyContent(scrollProxy: scrollProxy)
        }
        #if targetEnvironment(macCatalyst)
        .macToolbarContribution(self.macCardsToolbar)
        #endif
        .confirmationDialog(
            String(localized: "Delete card", table: reviewCardsStringsTableName),
            isPresented: Binding(
                get: { self.pendingDeletion != nil },
                set: { if $0 == false { self.pendingDeletion = nil } }
            ),
            titleVisibility: .visible,
            presenting: self.pendingDeletion
        ) { card in
            Button(String(localized: "Delete card", table: reviewCardsStringsTableName), role: .destructive) {
                self.withCurrentCard(card) { currentCard in
                    self.deleteCard(cardId: currentCard.cardId)
                }
            }
            Button(String(localized: "Cancel", table: reviewCardsStringsTableName), role: .cancel) {}
        } message: { card in
            Text(makeReviewPreviewText(text: card.frontText).text)
        }
        .sheet(
            item: self.$editorPresentation,
            onDismiss: {
                // From the presentation, never from the content, for the reason
                // `Analytics.trackScreenViewedOnDismiss` gives. The editor only ever presents over
                // the Cards screen, so the restore is already safe here; it is written conditionally
                // anyway because it costs nothing and keeps the one rule for restoring a surface
                // identical at every site.
                Analytics.trackScreenViewedOnDismiss(of: .cardEditor, restoring: .cards)
            }
        ) { presentation in
            NavigationStack(path: self.$cardFormState.navigationPath) {
                CardEditorScreen(
                    title: presentation.title,
                    errorMessage: self.screenErrorMessage,
                    availableTagSuggestions: self.availableTagSuggestions,
                    formState: self.$cardFormState,
                    onEditWithAI: presentation.editingCardId.map { editingCardId in
                        {
                            self.openEditingCardWithAI(editingCardId: editingCardId)
                        }
                    },
                    onCancel: self.cancelCardEditor,
                    onSave: self.saveCard,
                    onDelete: {
                        self.deleteEditingCard()
                    }
                )
            }
            .modifier(CardEditorKeyboardModifier(
                isEnabled: self.editorPresentation == presentation && self.store.presentedTechnicalError == nil,
                isSummaryVisible: self.cardFormState.navigationPath.isEmpty,
                onCancel: self.cancelCardEditor,
                onSave: self.saveCard
            ))
            .technicalErrorSheet(store: self.store)
            .accessibilityIdentifier(UITestIdentifier.cardEditorScreen)
            .interactiveDismissDisabled()
            .onAppear {
                Analytics.trackScreenViewed(.cardEditor)
            }
        }
        .sheet(isPresented: $isFilterSheetPresented) {
            NavigationStack {
                CardFiltersSheetView(
                    suggestions: availableTagSuggestions,
                    draftFilter: self.$draftFilter,
                    onCancel: {
                        self.isFilterSheetPresented = false
                    },
                    onApply: {
                        self.applyFilters()
                    }
                )
            }
        }
        .onAppear {
            Analytics.trackScreenViewed(.cards)
            self.tagSuggestionsSourceKey = nil
            self.handleCardsPresentationRequest(request: navigation.cardsPresentationRequest)
        }
        .onDisappear {
            // A tab switch away also lands here, where `selectTab` has already reported the
            // destination; only a pop has taken Cards off the Library stack.
            guard self.navigation.isCardsOnLibraryPath == false else {
                return
            }

            Analytics.trackScreenViewedOnDismiss(of: .cards, restoring: .library)
        }
        .onChange(of: navigation.cardsPresentationRequest) { _, request in
            self.handleCardsPresentationRequest(request: request)
        }
        .modifier(SettledSearchAnalytics.Results(
            search: self.searchAnalytics,
            query: self.cardsModel.searchText,
            resultCount: self.loadedQueryKey == self.queryReloadKey ? self.currentWorkspaceCardsSnapshot?.cards.count : nil,
            screen: .cards
        ) { query, count in
            .librarySearched(queryLength: query.unicodeScalars.count, resultCount: count)
        })
        .task(id: self.queryReloadKey) {
            await self.reloadCardsSnapshot()
        }
    }

    private func cancelCardEditor() {
        self.finishCardEditorSession()
        self.editorPresentation = nil
    }

    private func editSearch(_ text: String) {
        self.searchAnalytics.edit(from: self.cardsModel.searchText, to: text)
        self.cardsModel.searchText = text
    }

    private func bodyContent(scrollProxy: ScrollViewProxy) -> some View {
        return List {
            if screenErrorMessage.isEmpty == false {
                Section {
                    Text(screenErrorMessage)
                        .foregroundStyle(.red)
                }
            }

            Section {
                Text(String(localized: "Cards are the prompts and answers you review to learn and remember.", table: reviewCardsStringsTableName))
                    .foregroundStyle(.secondary)
            }

            Section {
                if self.cardsLoadErrorMessage.isEmpty == false {
                    Text(self.cardsLoadErrorMessage)
                        .foregroundStyle(.secondary)
                } else if let cardsSnapshot = self.currentWorkspaceCardsSnapshot {
                    if cardsSnapshot.totalCount == 0 {
                        Text(String(localized: "You haven't created any cards yet.", table: reviewCardsStringsTableName))
                            .foregroundStyle(.secondary)
                    } else if cardsSnapshot.cards.isEmpty {
                        ContentUnavailableView(
                            String(localized: "No Matching Cards", table: reviewCardsStringsTableName),
                            systemImage: activeFilterDimensionCount == 0 ? "magnifyingglass" : "line.3.horizontal.decrease.circle",
                            description: Text(
                                self.cardsModel.searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && activeFilterDimensionCount > 0
                                    ? String(localized: "Try clearing filters.", table: reviewCardsStringsTableName)
                                    : String(localized: "Try a different search or clear filters.", table: reviewCardsStringsTableName)
                            )
                        )
                    } else {
                        ForEach(cardsSnapshot.cards) { card in
                            Button {
                                self.beginEditing(card: card)
                            } label: {
                                CardRow(card: card)
                                    .contentShape(Rectangle())
                            }
                            .accessibilityIdentifier(UITestIdentifier.cardsCardRow)
                            .onGeometryChange(for: Bool.self, of: { [listTopInset = self.listTopInset] geometry in
                                geometry.frame(in: .scrollView).midY > listTopInset
                            }) { isBelowListTop in
                                if isBelowListTop {
                                    self.cardIdsBelowListTop.insert(card.id)
                                } else {
                                    self.cardIdsBelowListTop.remove(card.id)
                                }
                            }
                            .onDisappear {
                                self.cardIdsBelowListTop.remove(card.id)
                            }
                            .buttonStyle(.plain)
                            .contextMenu {
                                Button {
                                    self.withCurrentCard(card, action: self.beginEditing)
                                } label: {
                                    Label(String(localized: "Edit card", table: reviewCardsStringsTableName), systemImage: "pencil")
                                }
                                Button {
                                    self.withCurrentCard(card) { currentCard in
                                        Analytics.track(.reviewCardAIRequested, screen: .cards)
                                        self.navigation.openAICardHandoff(card: AIChatCardReference(
                                            cardId: currentCard.cardId,
                                            frontText: currentCard.frontText,
                                            backText: currentCard.backText,
                                            tags: currentCard.tags
                                        ))
                                    }
                                } label: {
                                    Label(String(localized: "Edit with AI", table: reviewCardsStringsTableName), systemImage: "sparkles")
                                }
                                Button(role: .destructive) {
                                    self.withCurrentCard(card) { self.pendingDeletion = $0 }
                                } label: {
                                    Label(String(localized: "Delete card", table: reviewCardsStringsTableName), systemImage: "trash")
                                }
                            }
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button(role: .destructive) {
                                    self.deleteCard(cardId: card.cardId)
                                } label: {
                                    Label(String(localized: "Delete", table: reviewCardsStringsTableName), systemImage: "trash")
                                }
                            }
                        }
                    }
                } else {
                    Text(String(localized: "Loading cards…", table: reviewCardsStringsTableName))
                        .foregroundStyle(.secondary)
                }
            } header: {
                Text(String(localized: "Cards", table: reviewCardsStringsTableName))
            }
        }
        .listStyle(.insetGrouped)
        .onScrollGeometryChange(for: Bool.self, of: { geometry in
            geometry.containerSize.height > 0 && geometry.contentSize.height > 0
        }) { _, isLaidOut in
            // A new list ignores scrolling until it has geometry.
            if isLaidOut, let listTopCardId = self.cardsModel.listTopCardId {
                scrollProxy.scrollTo(listTopCardId, anchor: .top)
            }
        }
        .onScrollGeometryChange(for: CGFloat.self, of: { $0.contentInsets.top }) { _, topInset in
            self.listTopInset = topInset
        }
        .onScrollPhaseChange { oldPhase, newPhase, context in
            // A new list reports `.idle` before layout; only a settled scroll is a position.
            guard oldPhase != .idle, newPhase == .idle else {
                return
            }
            let isAtTop = context.geometry.contentOffset.y + context.geometry.contentInsets.top <= 1
            self.cardsModel.listTopCardId = isAtTop
                ? nil
                : self.currentWorkspaceCardsSnapshot?.cards.first { self.cardIdsBelowListTop.contains($0.id) }?.id
        }
        .accessibilityIdentifier(UITestIdentifier.cardsScreen)
        #if targetEnvironment(macCatalyst)
        .nativeNavigationTitle(String(localized: "Cards", table: reviewCardsStringsTableName))
        #else
        .nativeNavigationTitle(UIDevice.current.userInterfaceIdiom == .pad && self.sharesBarRow == false ? "" : String(localized: "Cards", table: reviewCardsStringsTableName))
        #endif
        .navigationBarTitleDisplayMode(UIDevice.current.userInterfaceIdiom == .pad ? .inline : .automatic)
        #if !targetEnvironment(macCatalyst)
        .searchable(
            text: Binding(get: { self.cardsModel.searchText }, set: self.editSearch),
            placement: .automatic,
            prompt: String(localized: "Search cards", table: reviewCardsStringsTableName)
        )
        .nativeSearchToolbar(horizontalSizeClass: self.sharesBarRow ? .compact : self.horizontalSizeClass)
        #endif
        .toolbar {
            #if !targetEnvironment(macCatalyst)
            AICompanionToolbarItem()
            if UIDevice.current.userInterfaceIdiom == .pad && self.sharesBarRow == false {
                if #available(iOS 26.0, *) {
                    ToolbarItem(placement: .topBarLeading) {
                        self.cardsColumnTitle
                    }
                    .sharedBackgroundVisibility(.hidden)
                } else {
                    ToolbarItem(placement: .topBarLeading) {
                        self.cardsColumnTitle
                    }
                }
            }
            ToolbarItem(placement: .topBarTrailing) { self.filterToolbarButton }
            ToolbarItem(placement: .topBarTrailing) { self.addToolbarButton }
            #endif
        }

    }

    #if targetEnvironment(macCatalyst)
    private var macCardsToolbar: MacToolbarContribution {
        MacToolbarContribution(
            tab: .library,
            role: .navigation,
            trailing: [MacToolbarGroup(identifier: "nibomo.cardsActions", actions: [
                MacToolbarAction(identifier: UITestIdentifier.cardsFilterButton, symbol: "line.3.horizontal.decrease", label: self.filterToolbarAccessibilityLabel, isSelected: self.activeFilterDimensionCount > 0, perform: { _ in self.beginFiltering() }),
                MacToolbarAction(identifier: UITestIdentifier.cardsAddButton, symbol: "plus", label: String(localized: "Add card", table: reviewCardsStringsTableName), perform: { _ in self.beginCreatingFromToolbar() })
            ])],
            search: MacToolbarSearch(
                text: self.cardsModel.searchText, prompt: String(localized: "Search cards", table: reviewCardsStringsTableName),
                focusRequest: self.navigation.cardSearchFocusRequestID,
                onChange: self.editSearch, onFocusRequestHandled: self.navigation.clearCardSearchFocusRequest
            )
        )
    }
    #endif

    private var filterToolbarButton: some View {
        Button {
            self.beginFiltering()
        } label: {
            let symbolName = self.activeFilterDimensionCount == 0 ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill"
            let symbolColor = Color.primary
            Image(systemName: symbolName)
                .foregroundStyle(symbolColor)
                .frame(minWidth: UIDevice.current.userInterfaceIdiom == .pad ? 30 : nil, minHeight: UIDevice.current.userInterfaceIdiom == .pad ? 30 : nil)
                .contentShape(Rectangle())
        }
        .frame(minWidth: UIDevice.current.userInterfaceIdiom == .pad ? 44 : nil, minHeight: UIDevice.current.userInterfaceIdiom == .pad ? 44 : nil)
        .accessibilityIdentifier(UITestIdentifier.cardsFilterButton)
        .accessibilityLabel(self.filterToolbarAccessibilityLabel)
    }

    private var filterToolbarAccessibilityLabel: String {
        self.activeFilterDimensionCount == 0
                ? String(localized: "Filter cards", table: reviewCardsStringsTableName)
                : String(
                    format: String(localized: "Filter cards (%@ active)", table: reviewCardsStringsTableName),
                    locale: Locale.current,
                    activeFilterDimensionCount.formatted()
                )
    }

    private var addToolbarButton: some View {
        let action = self.beginCreatingFromToolbar
        return Group {
            Button(action: action) {
            Label(String(localized: "Add card", table: reviewCardsStringsTableName), systemImage: "plus")
                .foregroundStyle(Color.primary)
                .frame(minWidth: UIDevice.current.userInterfaceIdiom == .pad ? 30 : nil, minHeight: UIDevice.current.userInterfaceIdiom == .pad ? 30 : nil)
                .contentShape(Rectangle())
        }
        .frame(minWidth: UIDevice.current.userInterfaceIdiom == .pad ? 44 : nil, minHeight: UIDevice.current.userInterfaceIdiom == .pad ? 44 : nil)
        .tint(Color.primary)
        .accessibilityIdentifier(UITestIdentifier.cardsAddButton)
        }
    }

    private func beginCreatingFromToolbar() {
        // Requests routed from Review have their own intent event.
        Analytics.track(.cardCreateStarted(entryPoint: .cards), screen: .cards)
        self.beginCreating()
    }

    private var queryReloadKey: String {
        "\(self.cardsModel.searchText)|\(self.cardsModel.committedFilter?.tags.joined(separator: ",") ?? "")|\(store.localReadVersion)|\(store.reviewScheduleVersion)"
    }

    private func withCurrentCard(_ card: Card, action: (Card) -> Void) {
        // A presented menu/confirmation must not act on another workspace or card revision.
        guard self.store.workspace?.workspaceId == card.workspaceId,
              let database = self.store.database else { return }
        do {
            let current = try database.loadActiveCard(workspaceId: card.workspaceId, cardId: card.cardId)
            guard current.lastOperationId == card.lastOperationId else {
                self.showCardChangedNotice()
                return
            }
            action(current)
        } catch LocalStoreError.notFound {
            self.showCardChangedNotice()
        } catch {
            self.store.presentTechnicalError(error)
        }
    }

    private func showCardChangedNotice() {
        self.store.enqueueTransientBanner(banner: TransientBanner(
            id: UUID().uuidString.lowercased(),
            message: String(localized: "cards.card_changed", table: reviewCardsStringsTableName),
            kind: .cardChanged,
            dismissDelayNanoseconds: transientBannerDefaultDismissDelayNanoseconds
        ))
        Task { await self.reloadCardsSnapshot() }
    }

    private func beginCreating() {
        self.dismissCardsSearch()
        self.cardFormState = CardFormState(
            editorSessionId: UUID(),
            readOnlyMetadata: nil,
            frontText: "",
            backText: "",
            frontTextSelection: nil,
            backTextSelection: nil,
            observedFrontText: nil,
            observedBackText: nil,
            observedTags: [],
            tags: [],
            mediaAssetIdsReadyForUpload: []
        )
        self.screenErrorMessage = ""
        self.editorPresentation = .create
    }

    private func beginEditing(card: Card) {
        self.dismissCardsSearch()
        self.cardFormState = CardFormState(
            editorSessionId: UUID(),
            readOnlyMetadata: cardEditorReadOnlyMetadata(card: card),
            frontText: card.frontText,
            backText: card.backText,
            frontTextSelection: nil,
            backTextSelection: nil,
            observedFrontText: card.frontText,
            observedBackText: card.backText,
            observedTags: card.tags,
            tags: card.tags,
            status: card.status,
            observedStatus: card.status,
            mediaAssetIdsReadyForUpload: []
        )
        self.screenErrorMessage = ""
        self.editorPresentation = .edit(cardId: card.cardId)
    }

    private func beginFiltering() {
        self.dismissCardsSearch()
        self.draftFilter = self.cardsModel.committedFilter
        self.isFilterSheetPresented = true
    }

    private func normalizedCardEditorInput() -> CardEditorInput {
        CardEditorInput(
            frontText: self.cardFormState.frontText.trimmingCharacters(in: .whitespacesAndNewlines),
            backText: self.cardFormState.backText.trimmingCharacters(in: .whitespacesAndNewlines),
            tags: self.cardFormState.tags,
            statusChange: self.cardFormState.statusChange
        )
    }

    private func editingCard() -> Card? {
        guard let editingCardId = self.editorPresentation?.editingCardId else {
            return nil
        }

        return store.cards.first { card in
            card.cardId == editingCardId
        }
    }

    private func reconcileEditingCardFormState() {
        guard self.editorPresentation?.isEditing == true,
              let refreshedCard = self.editingCard() else {
            return
        }

        self.cardFormState = cardFormStateByReconcilingSyncedCard(
            formState: self.cardFormState,
            refreshedCard: refreshedCard
        )
    }

    private func isEditingCardDirty() -> Bool {
        guard self.editorPresentation?.editingCardId != nil else {
            return false
        }
        guard self.editingCard() != nil else {
            return true
        }

        return self.cardFormState.editPatch.isEmpty == false
    }

    private func saveEditingCardForAIHandoff() -> AIChatCardReference? {
        guard let editingCardId = self.editorPresentation?.editingCardId else {
            self.screenErrorMessage = String(localized: "Card not found.", table: reviewCardsStringsTableName)
            return nil
        }

        do {
            let savedCard = try store.editCard(
                cardId: editingCardId,
                patch: self.cardFormState.editPatch,
                mediaAssetIdsReadyForUpload: self.cardFormState.mediaAssetIdsReadyForUpload
            )
            self.screenErrorMessage = ""
            self.finishCardEditorSession()
            Task { @MainActor in
                await self.reloadCardsSnapshot()
            }
            return AIChatCardReference(
                cardId: editingCardId,
                frontText: savedCard.frontText,
                backText: savedCard.backText,
                tags: savedCard.tags
            )
        } catch {
            if let inlineErrorMessage = cardEditorInlineErrorMessage(error: error) {
                self.screenErrorMessage = inlineErrorMessage
            } else {
                self.screenErrorMessage = ""
                store.presentTechnicalError(error)
            }
            return nil
        }
    }

    private func openEditingCardWithAI(editingCardId: String) {
        let isDirty = self.isEditingCardDirty()
        self.logCardsAIHandoff(
            event: .capture,
            cardId: editingCardId,
            isDirty: isDirty
        )

        let cardReference: AIChatCardReference?
        if isDirty {
            cardReference = self.saveEditingCardForAIHandoff()
        } else {
            let normalizedInput = self.normalizedCardEditorInput()
            cardReference = AIChatCardReference(
                cardId: editingCardId,
                frontText: normalizedInput.frontText,
                backText: normalizedInput.backText,
                tags: normalizedInput.tags
            )
        }

        guard let cardReference else {
            self.logCardsAIHandoff(
                event: .saveFailed,
                cardId: editingCardId,
                isDirty: isDirty
            )
            return
        }

        self.finishCardEditorSession()
        self.navigation.openAICardHandoff(card: cardReference)
        self.logCardsAIHandoff(
            event: .open,
            cardId: cardReference.cardId,
            isDirty: isDirty
        )
        self.editorPresentation = nil
    }

    private func logCardsAIHandoff(
        event: CardsAIHandoffEvent,
        cardId: String,
        isDirty: Bool
    ) {
        cardsAIHandoffLogger.log(
            """
            event=cards_\(event.rawValue, privacy: .public) \
            cardIdSuffix=\(cardsAIHandoffDiagnosticIdSuffix(cardId), privacy: .public) \
            isDirty=\(String(isDirty), privacy: .public) \
            selectedTab=\(cardsAIHandoffAppTabDiagnosticValue(self.navigation.selectedTab), privacy: .public) \
            hasRequest=\(String(self.navigation.aiChatPresentationRequest != nil), privacy: .public)
            """
        )
    }

    private func dismissCardsSearch() {
        #if targetEnvironment(macCatalyst)
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        #else
        self.dismissSearch()
        #endif
    }

    private func saveCard() {
        do {
            if let cardId = self.editorPresentation?.editingCardId {
                try store.editCard(
                    cardId: cardId,
                    patch: self.cardFormState.editPatch,
                    mediaAssetIdsReadyForUpload: self.cardFormState.mediaAssetIdsReadyForUpload
                )
            } else {
                try store.createCard(
                    input: self.normalizedCardEditorInput(),
                    mediaAssetIdsReadyForUpload: self.cardFormState.mediaAssetIdsReadyForUpload
                )
            }
            self.screenErrorMessage = ""
            self.finishCardEditorSession()
            self.editorPresentation = nil
            Task { @MainActor in
                await self.reloadCardsSnapshot()
            }
        } catch {
            if let inlineErrorMessage = cardEditorInlineErrorMessage(error: error) {
                self.screenErrorMessage = inlineErrorMessage
            } else {
                self.screenErrorMessage = ""
                store.presentTechnicalError(error)
            }
        }
    }

    private func deleteCard(cardId: String) {
        do {
            try store.deleteCard(cardId: cardId)
            self.screenErrorMessage = ""
        } catch {
            if let inlineErrorMessage = cardEditorInlineErrorMessage(error: error) {
                self.screenErrorMessage = inlineErrorMessage
            } else {
                self.screenErrorMessage = ""
                store.presentTechnicalError(error)
            }
        }
    }

    private func deleteEditingCard() {
        guard let editingCardId = self.editorPresentation?.editingCardId else {
            self.screenErrorMessage = String(localized: "Card not found.", table: reviewCardsStringsTableName)
            return
        }

        do {
            try store.deleteCard(cardId: editingCardId)
            self.screenErrorMessage = ""
            self.finishCardEditorSession()
            self.editorPresentation = nil
        } catch {
            if let inlineErrorMessage = cardEditorInlineErrorMessage(error: error) {
                self.screenErrorMessage = inlineErrorMessage
            } else {
                self.screenErrorMessage = ""
                store.presentTechnicalError(error)
            }
        }
    }

    private func finishCardEditorSession() {
        self.tagSuggestionsSourceKey = nil
        self.cardFormState.navigationPath = NavigationPath()
        self.cardFormState.editorSessionId = UUID()
        self.cardFormState.mediaAssetIdsReadyForUpload = []
    }

    private func applyFilters() {
        let filter = buildCardFilter(
            tags: self.draftFilter?.tags ?? [],
            referenceTags: self.availableTagSuggestions.map(\.tag)
        )
        if filter != self.cardsModel.committedFilter {
            Analytics.track(.libraryFiltered, screen: .cards)
        }
        self.cardsModel.committedFilter = filter
        self.draftFilter = filter
        self.isFilterSheetPresented = false
    }

    private func handleCardsPresentationRequest(request: CardsPresentationRequest?) {
        guard let request else {
            return
        }

        switch request {
        case .createCard:
            self.beginCreating()
            navigation.clearCardsPresentationRequest()
        }
    }

    @MainActor
    private func reloadCardsSnapshot() async {
        guard let database = store.database, let workspaceId = store.workspace?.workspaceId else {
            self.cardsLoadErrorMessage = ""
            self.loadedQueryKey = nil
            self.cardsModel.loadedSnapshot = LoadedCardsListSnapshot(
                workspaceId: store.workspace?.workspaceId,
                snapshot: CardsListSnapshot(cards: [], totalCount: 0)
            )
            self.availableTagSuggestions = []
            self.tagSuggestionsSourceKey = nil
            return
        }

        self.cardsModel.adoptWorkspace(workspaceId: workspaceId)
        if self.screenErrorMessage == String(localized: "Loading cards…", table: reviewCardsStringsTableName) {
            self.screenErrorMessage = ""
        }

        do {
            self.cardsModel.loadedSnapshot = LoadedCardsListSnapshot(
                workspaceId: workspaceId,
                snapshot: try database.loadCardsListSnapshot(
                    workspaceId: workspaceId,
                    searchText: self.cardsModel.searchText,
                    filter: self.cardsModel.committedFilter
                )
            )
            self.reconcileEditingCardFormState()
            let tagSourceKey = "\(workspaceId)|\(store.localReadVersion)"
            if self.tagSuggestionsSourceKey != tagSourceKey || self.cardsModel.searchText.isEmpty {
                let tagsSummary = try database.loadWorkspaceTagsSummary(workspaceId: workspaceId)
                self.availableTagSuggestions = tagsSummary.tags.map { tagSummary in
                    TagSuggestion(
                        tag: tagSummary.tag,
                        countState: .ready(cardsCount: tagSummary.cardsCount)
                    )
                }
                self.tagSuggestionsSourceKey = tagSourceKey
            }
            self.loadedQueryKey = self.queryReloadKey
            self.cardsLoadErrorMessage = ""
        } catch {
            self.loadedQueryKey = nil
            self.screenErrorMessage = ""
            self.cardsLoadErrorMessage = localizedCardsLoadFailedMessage()
            store.presentTechnicalError(error)
        }
    }
}

private struct CardFiltersSheetView: View {
    let suggestions: [TagSuggestion]
    @Binding var draftFilter: CardFilter?
    let onCancel: () -> Void
    let onApply: () -> Void

    private var draftTags: [String] {
        draftFilter?.tags ?? []
    }

    private func updateDraftFilter(tags: [String]) {
        self.draftFilter = buildCardFilter(tags: tags, referenceTags: suggestions.map(\.tag))
    }

    var body: some View {
        Form {
            Section {
                NavigationLink {
                    TagPickerView(
                        selectedTags: Binding(get: { self.draftTags }, set: self.updateDraftFilter),
                        suggestions: suggestions
                    )
                } label: {
                    TagsFieldRow(summary: localizedTagSelectionSummary(tags: draftTags))
                }
            } header: {
                Text(String(localized: "Tags", table: reviewCardsStringsTableName))
            }

            Section {
                Text(formatCardFilterSummary(filter: draftFilter))
                    .foregroundStyle(.secondary)
            } header: {
                Text(String(localized: "Summary", table: reviewCardsStringsTableName))
            }

            Section {
                Button(String(localized: "Clear filters", table: reviewCardsStringsTableName)) {
                    updateDraftFilter(tags: [])
                }
                .disabled(cardFilterActiveDimensionCount(filter: draftFilter) == 0)
            } header: {
                Text(String(localized: "Actions", table: reviewCardsStringsTableName))
            }
        }
        .navigationTitle(String(localized: "Filters", table: reviewCardsStringsTableName))
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button(String(localized: "Cancel", table: reviewCardsStringsTableName), action: onCancel)
            }

            ToolbarItem(placement: .topBarTrailing) {
                Button(String(localized: "Apply", table: reviewCardsStringsTableName), action: onApply)
            }
        }
    }
}

struct CardRow: View {
    let card: Card

    var body: some View {
        let frontPreview = makeReviewPreviewText(text: card.frontText)
        VStack(alignment: .leading, spacing: 8) {
            MathContentText(text: frontPreview.text, textStyle: .headline, weight: .semibold, parsedBlocks: frontPreview.mathBlocks)

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    self.tagsLabel
                    self.studyLabel
                }
                .fixedSize(horizontal: true, vertical: false)

                VStack(alignment: .leading, spacing: 6) {
                    self.tagsLabel
                    self.studyLabel
                }
            }
            .labelStyle(.titleAndIcon)
            .fixedSize(horizontal: false, vertical: true)
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, 4)
        #if targetEnvironment(macCatalyst)
        .frame(maxWidth: .infinity, minHeight: appMinimumTouchTarget, alignment: .leading)
        #else
        .frame(maxWidth: .infinity, alignment: .leading)
        #endif
        .contentShape(Rectangle())
    }

    private var tagsLabel: some View {
        Label(card.tags.isEmpty ? localizedNoTagsLabel() : formatTags(tags: card.tags), systemImage: "tag")
    }

    private var studyLabel: some View {
        if card.status == .suspended {
            return Label(localizedCardStatus(.suspended), systemImage: "pause.circle")
        }
        return Label(localizedCardDueValue(dueAt: card.dueAt), systemImage: "clock")
    }
}

#Preview {
    NavigationStack {
        CardsScreen()
            .environment(FlashcardsStore())
            .environment(AppNavigationModel())
            .environment(CardsScreenModel())
    }
}
