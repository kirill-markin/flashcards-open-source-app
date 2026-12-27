import SwiftUI
import UIKit

private let catalogStringsTableName: String = "Foundation"
private let catalogDeckRowCoverSize: CGFloat = 56

/// The public deck catalog: the cached index at once, revalidated in the background.
struct CatalogListScreen: View {
    let searchAnalytics: SettledSearchAnalytics

    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(CatalogIndexStore.self) private var catalog: CatalogIndexStore
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel
    @Environment(\.locale) private var locale
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.colorScheme) private var colorScheme: ColorScheme

    @State private var searchText: String = ""
    @State private var isSearchPresented: Bool = false
    /// Nil until the person picks a language, so the default follows the loaded index.
    @State private var languageChoice: CatalogLanguageChoice? = nil
    @State private var sortOrder: CatalogSortOrder = .relevance
    #if targetEnvironment(macCatalyst)
    @Environment(\.macWindowPresentation) private var macWindowPresentation
    @State private var isOptionsPopoverPresented: Bool = false
    #endif

    private func editSearch(_ text: String) {
        self.searchAnalytics.edit(from: self.searchText, to: text)
        self.searchText = text
    }

    private func matchingDecks() -> [CatalogBrowseIndexDeck] {
        catalogDecksMatching(
            listedDecks: self.catalog.listedDecks,
            languageFilter: self.catalog.languages.effectiveFilter(
                choice: self.languageChoice,
                appLocaleIdentifier: currentAppUILocaleIdentifier()
            ),
            searchText: self.searchText,
            sortOrder: self.sortOrder
        )
    }

    private var title: String {
        String(localized: "library.row.deck_catalog.title", table: catalogStringsTableName)
    }

    private var searchPrompt: String {
        String(localized: "catalog.list.search_prompt", table: catalogStringsTableName)
    }

    private var optionsLabel: String {
        String(localized: "catalog.list.options", table: catalogStringsTableName)
    }

    var body: some View {
        let visibleDecks = self.matchingDecks()
        let topic = self.searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        List {
            if self.catalog.index == nil {
                self.indexUnavailableContent
            } else {
                self.indexContent(visibleDecks: visibleDecks, topic: topic)
            }
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier(UITestIdentifier.catalogListScreen)
        .nativeNavigationTitle(self.title)
        #if targetEnvironment(macCatalyst)
        .macToolbarContribution(self.macCatalogToolbar)
        #else
        .searchable(
            text: Binding(get: { self.searchText }, set: self.editSearch),
            isPresented: self.$isSearchPresented,
            placement: .automatic,
            prompt: self.searchPrompt
        )
        .nativeSearchToolbar(horizontalSizeClass: self.horizontalSizeClass)
        .toolbar {
            AICompanionToolbarItem()
            ToolbarItem(placement: .topBarTrailing) {
                self.optionsMenu
            }
        }
        #endif
        .modifier(SettledSearchAnalytics.Results(
            search: self.searchAnalytics,
            query: self.searchText,
            resultCount: self.catalog.index == nil ? nil : visibleDecks.count,
            screen: .catalog
        ) { query, count in
            .catalogSearched(query: AnalyticsCatalogQuery(query), resultCount: count)
        })
        .refreshable {
            await self.revalidate()
        }
        .onChange(of: self.catalog.index == nil ? .relevance : self.sortOrder) { _, sort in
            Analytics.track(.catalogSorted(sort: sort, resultCount: visibleDecks.count), screen: .catalog)
        }
        .onChange(of: self.languageChoice) { oldChoice, choice in
            guard let choice, self.catalog.index != nil else { return }
            // Resolve both against the same index so a language migration is not counted as a choice.
            let languages = self.catalog.languages
            let previous = languages.effectiveFilter(choice: oldChoice, appLocaleIdentifier: currentAppUILocaleIdentifier())
            if languages.resolvedChoice(choice).filter != previous {
                Analytics.track(.catalogFiltered(resultCount: visibleDecks.count), screen: .catalog)
            }
        }
        .onChange(of: self.catalog.languages) { _, languages in
            if let choice = self.languageChoice {
                self.languageChoice = languages.resolvedChoice(choice)
            }
        }
        .task {
            await self.catalog.loadCachedIndexIfNeeded()
            await self.revalidateIfStale()
        }
        .task(id: visibleDecks.prefix(catalogDeckPreviewPrefetchCount).map(\.packageVersionId)) {
            await self.prefetchDeckPreviews(decks: visibleDecks)
        }
    }

    @ViewBuilder
    private var indexUnavailableContent: some View {
        if let failureMessage = self.catalog.failureMessage, self.catalog.isRefreshing == false {
            ContentUnavailableView {
                Label(
                    String(localized: "catalog.list.load_failed.title", table: catalogStringsTableName),
                    systemImage: "exclamationmark.triangle"
                )
            } description: {
                Text(failureMessage)
            } actions: {
                Button {
                    Task {
                        await self.revalidate()
                    }
                } label: {
                    Text(String(localized: "catalog.list.retry", table: catalogStringsTableName)).accentButtonLabel()
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier(UITestIdentifier.catalogListRetryButton)
            }
        } else {
            self.loadingRow
        }
    }

    private var loadingRow: some View {
        HStack(spacing: 12) {
            ProgressView()
            Text(String(localized: "catalog.list.loading", table: catalogStringsTableName))
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private func indexContent(visibleDecks: [CatalogBrowseIndexDeck], topic: String) -> some View {
        if self.catalog.isRefreshing {
            Section {
                self.loadingRow
            }
        } else if let failureMessage = self.catalog.failureMessage {
            Section {
                Label(
                    String(localized: "catalog.list.refresh_failed", table: catalogStringsTableName),
                    systemImage: "exclamationmark.triangle"
                )
                .foregroundStyle(.secondary)
                CopyableErrorMessageView(message: failureMessage)
                    .font(.footnote)
            }
        }

        Section {
            ForEach(visibleDecks) { deck in
                NavigationLink(value: LibraryNavigationDestination.catalogDeck(deck)) {
                    CatalogDeckRow(deck: deck)
                }
                .accessibilityIdentifier(UITestIdentifier.catalogListDeckRow)
            }
            if topic.isEmpty == false {
                self.createAIDeckButton(topic: topic, resultCount: visibleDecks.count)
            } else if self.catalog.listedDecks.isEmpty {
                ContentUnavailableView(
                    String(localized: "catalog.list.empty.title", table: catalogStringsTableName),
                    systemImage: "books.vertical"
                )
            } else if visibleDecks.isEmpty {
                ContentUnavailableView(
                    String(localized: "catalog.list.no_matches.title", table: catalogStringsTableName),
                    systemImage: "magnifyingglass",
                    description: Text(String(localized: "catalog.list.no_matches.description", table: catalogStringsTableName))
                )
            }
        }
    }

    private func createAIDeckButton(topic: String, resultCount: Int) -> some View {
        Button {
            #if targetEnvironment(macCatalyst)
            guard let originatingScene = self.macWindowPresentation?.windowScene else { return }
            #else
            let originatingScene: UIWindowScene? = nil
            #endif
            self.navigation.openCatalogAIDeck(
                prompt: String(localized: "catalog.list.ai_deck.prompt \(topic)", table: catalogStringsTableName),
                resultCount: resultCount,
                originatingScene: originatingScene,
                accessContext: self.store.aiChatStore.currentCatalogDeckAccessContext()
            ) {
                self.searchAnalytics.commitCatalogSearch(query: topic, resultCount: resultCount)
            }
        } label: {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "sparkles")
                    .font(.title2)
                    .foregroundStyle(Color.accentColor)
                    .frame(width: catalogDeckRowCoverSize, height: catalogDeckRowCoverSize)
                    .background(
                        Color.accentColor.opacity(0.12),
                        in: RoundedRectangle(cornerRadius: catalogDeckRowCoverSize / 5.6, style: .continuous)
                    )
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(String(localized: "catalog.list.ai_deck.title", table: catalogStringsTableName))
                        .font(.headline)
                        .foregroundStyle(.primary)
                    Text(String(localized: "catalog.list.ai_deck.description", table: catalogStringsTableName))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .accessibilityIdentifier(UITestIdentifier.catalogListAIDeckButton)
        .disabled(self.navigation.canOpenCatalogAIDeck == false)
    }

    @ViewBuilder
    private var optionPickers: some View {
        CatalogLanguagePicker(
            languageChoice: self.$languageChoice,
            catalog: self.catalog,
            locale: self.locale
        )
        .pickerStyle(.menu)
        CatalogSortPicker(sortOrder: self.$sortOrder)
            .pickerStyle(.menu)
    }

    #if targetEnvironment(macCatalyst)
    private var macCatalogToolbar: MacToolbarContribution {
        MacToolbarContribution(
            tab: .library,
            role: .navigation,
            trailing: [MacToolbarGroup(identifier: "nibomo.catalogActions", actions: [
                MacToolbarAction(
                    identifier: UITestIdentifier.catalogListOptionsMenu,
                    symbol: "line.3.horizontal.decrease",
                    label: self.optionsLabel,
                    perform: { context in
                        self.isOptionsPopoverPresented = true
                        context.presentPopover(isPresented: self.$isOptionsPopoverPresented) {
                            Form {
                                self.optionPickers
                            }
                            .formStyle(.grouped)
                            .frame(width: 340, height: 170)
                            .environment(\.locale, self.locale)
                            .tint(self.store.displayedAccountAccentColor(colorScheme: self.colorScheme).color)
                        }
                    }
                )
            ])],
            search: MacToolbarSearch(
                text: self.searchText,
                prompt: self.searchPrompt,
                focusRequest: nil,
                onChange: self.editSearch,
                onFocusRequestHandled: {}
            )
        )
    }
    #else
    private var optionsMenu: some View {
        Menu {
            self.optionPickers
        } label: {
            Label(self.optionsLabel, systemImage: "line.3.horizontal.decrease.circle")
                .labelStyle(.iconOnly)
        }
        .accessibilityIdentifier(UITestIdentifier.catalogListOptionsMenu)
    }
    #endif

    private func revalidateIfStale() async {
        guard let apiBaseUrl = self.apiBaseUrl() else {
            return
        }
        await self.catalog.revalidateIfStale(apiBaseUrl: apiBaseUrl, now: Date())
    }

    private func prefetchDeckPreviews(decks: [CatalogBrowseIndexDeck]) async {
        guard self.catalog.index != nil, let apiBaseUrl = self.apiBaseUrl() else {
            return
        }
        await self.catalog.prefetchDeckPreviews(apiBaseUrl: apiBaseUrl, decks: decks)
    }

    private func revalidate() async {
        guard let apiBaseUrl = self.apiBaseUrl() else {
            return
        }
        await self.catalog.revalidate(apiBaseUrl: apiBaseUrl)
    }

    private func apiBaseUrl() -> String? {
        do {
            return try self.store.currentCloudServiceConfiguration().apiBaseUrl
        } catch {
            self.store.presentTechnicalError(error)
            return nil
        }
    }
}

/// The Mac options popover is hosted outside the screen, so it observes the selection and index here.
private struct CatalogLanguagePicker: View {
    @Binding var languageChoice: CatalogLanguageChoice?
    let catalog: CatalogIndexStore
    let locale: Locale

    var body: some View {
        let languages = self.catalog.languages
        let appLocaleIdentifier = currentAppUILocaleIdentifier()
        let filter = languages.effectiveFilter(choice: self.languageChoice, appLocaleIdentifier: appLocaleIdentifier)
        let options = languages.sortedOptions(
            including: filter,
            locale: appLocaleIdentifier.map { Locale(identifier: $0) } ?? self.locale
        )
        Picker(selection: Binding(
            get: { filter },
            set: { self.languageChoice = self.catalog.languages.resolvedChoice(languages.choice(for: $0)) }
        )) {
            Text(String(localized: "catalog.list.language.all", table: catalogStringsTableName))
                .tag(CatalogLanguageFilter.allLanguages)
            ForEach(options, id: \.code) { option in
                Text(option.name)
                    .tag(CatalogLanguageFilter.language(code: option.code))
            }
        } label: {
            Label(String(localized: "catalog.list.language.title", table: catalogStringsTableName), systemImage: "globe")
        }
    }
}

private struct CatalogSortPicker: View {
    @Binding var sortOrder: CatalogSortOrder

    var body: some View {
        Picker(selection: self.$sortOrder) {
            ForEach(CatalogSortOrder.allCases, id: \.self) { sortOrder in
                Text(sortOrder.localizedTitle)
                    .tag(sortOrder)
            }
        } label: {
            Label(String(localized: "catalog.list.sort.title", table: catalogStringsTableName), systemImage: "arrow.up.arrow.down")
        }
    }
}

private struct CatalogDeckRow: View {
    let deck: CatalogBrowseIndexDeck

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            CatalogDeckCover(url: self.deck.coverImageUrl, size: catalogDeckRowCoverSize)

            VStack(alignment: .leading, spacing: 4) {
                Text(self.deck.title)
                    .font(.headline)
                Text(self.deck.summary)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                Text(String(localized: "catalog.list.card_count \(self.deck.cardCount)", table: catalogStringsTableName))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

struct CatalogDeckCover: View {
    let url: URL?
    let size: CGFloat

    var body: some View {
        Group {
            if let url = self.url {
                AsyncImage(url: url) { phase in
                    if let image = phase.image {
                        image
                            .resizable()
                            .scaledToFill()
                    } else {
                        self.placeholder
                    }
                }
            } else {
                self.placeholder
            }
        }
        .frame(width: self.size, height: self.size)
        .clipShape(RoundedRectangle(cornerRadius: self.size / 5.6, style: .continuous))
        .accessibilityHidden(true)
    }

    private var placeholder: some View {
        ZStack {
            Rectangle()
                .fill(.quaternary)
            Image(systemName: "rectangle.stack")
                .foregroundStyle(.secondary)
        }
    }
}
