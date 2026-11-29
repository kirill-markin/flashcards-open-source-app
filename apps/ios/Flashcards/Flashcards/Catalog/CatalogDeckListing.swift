import Foundation

enum CatalogLanguageFilter: Hashable, Sendable {
    case allLanguages
    case language(code: String)
}

struct CatalogLanguageChoice: Equatable, Sendable {
    let filter: CatalogLanguageFilter
    fileprivate let usesAudienceCodes: Bool
}

enum CatalogSortOrder: Hashable, CaseIterable, Sendable {
    case relevance
    case title
    case newest

    var localizedTitle: String {
        switch self {
        case .relevance: String(localized: "catalog.list.sort.relevance", table: "Foundation")
        case .title: String(localized: "catalog.list.sort.title_option", table: "Foundation")
        case .newest: String(localized: "catalog.list.sort.newest", table: "Foundation")
        }
    }
}

private let catalogSimplifiedChineseAudienceCode = "zh"
private let catalogSearchOptions: String.CompareOptions = [.caseInsensitive, .diacriticInsensitive]

func catalogBaseLanguageCode(languageIdentifier: String) -> String {
    Locale.Language(identifier: languageIdentifier).languageCode?.identifier ?? languageIdentifier
}

struct CatalogListedDeck: Hashable, Sendable {
    let deck: CatalogBrowseIndexDeck
    let languageCodes: Set<String>
}

func makeCatalogListedDecks(decks: [CatalogBrowseIndexDeck]) -> [CatalogListedDeck] {
    decks.map { deck in
        CatalogListedDeck(
            deck: deck,
            languageCodes: Set(deck.audienceLanguageTags ?? deck.languageTags.map { tag in
                catalogBaseLanguageCode(languageIdentifier: tag)
            })
        )
    }
}

func catalogLanguageDisplayName(code: String, locale: Locale) -> String {
    guard let name = locale.localizedString(forIdentifier: code), name.isEmpty == false else {
        return code
    }

    return name.prefix(1).uppercased(with: locale) + name.dropFirst()
}

struct CatalogLanguages: Equatable, Sendable {
    private let codes: Set<String>
    private let audienceByLocale: [String: String]?
    private let usesAudienceCodes: Bool

    init(listedDecks: [CatalogListedDeck], audienceByLocale: [String: String]?) {
        self.codes = listedDecks.reduce(into: Set<String>()) { codes, listedDeck in
            codes.formUnion(listedDeck.languageCodes)
        }
        self.audienceByLocale = audienceByLocale
        self.usesAudienceCodes = audienceByLocale != nil || listedDecks.contains { $0.deck.audienceLanguageTags != nil }
    }

    func choice(for filter: CatalogLanguageFilter) -> CatalogLanguageChoice {
        CatalogLanguageChoice(filter: filter, usesAudienceCodes: self.usesAudienceCodes)
    }

    func resolvedChoice(_ choice: CatalogLanguageChoice) -> CatalogLanguageChoice {
        guard case .language(let code) = choice.filter else {
            return choice
        }
        guard self.codes.contains(code) || (choice.usesAudienceCodes && self.usesAudienceCodes) else {
            return self.choice(for: .allLanguages)
        }

        if choice.usesAudienceCodes != self.usesAudienceCodes {
            let hasDifferentAudience: (String) -> Bool = { audienceCode in
                audienceCode != code && catalogBaseLanguageCode(languageIdentifier: audienceCode) == code
            }
            guard code != catalogSimplifiedChineseAudienceCode,
                  self.codes.contains(where: hasDifferentAudience) == false,
                  self.audienceByLocale?.values.contains(where: hasDifferentAudience) != true else {
                return self.choice(for: .allLanguages)
            }
        }

        return self.choice(for: choice.filter)
    }

    func effectiveFilter(choice: CatalogLanguageChoice?, appLocaleIdentifier: String?) -> CatalogLanguageFilter {
        if let choice {
            return self.resolvedChoice(choice).filter
        }

        return self.defaultFilter(appLocaleIdentifier: appLocaleIdentifier)
    }

    private func defaultFilter(appLocaleIdentifier: String?) -> CatalogLanguageFilter {
        guard let appLocaleIdentifier else {
            return .allLanguages
        }

        let code: String
        if self.usesAudienceCodes {
            let localeCode = appLocaleIdentifier.replacingOccurrences(of: "_", with: "-").lowercased()
            code = self.audienceByLocale?[localeCode] ?? localeCode
        } else {
            code = catalogBaseLanguageCode(languageIdentifier: appLocaleIdentifier)
        }
        return self.codes.contains(code) ? .language(code: code) : .allLanguages
    }

    func sortedOptions(including filter: CatalogLanguageFilter, locale: Locale) -> [(code: String, name: String)] {
        var codes = self.codes
        if case .language(let code) = filter {
            codes.insert(code)
        }
        return codes.map { code in
            let identifier = self.usesAudienceCodes && code == catalogSimplifiedChineseAudienceCode ? "zh-Hans" : code
            return (code: code, name: catalogLanguageDisplayName(code: identifier, locale: locale))
        }.sorted { left, right in
            let order = left.name.compare(right.name, locale: locale)
            return order == .orderedSame ? left.code < right.code : order == .orderedAscending
        }
    }
}

func catalogDecksMatching(
    listedDecks: [CatalogListedDeck],
    languageFilter: CatalogLanguageFilter,
    searchText: String,
    sortOrder: CatalogSortOrder
) -> [CatalogBrowseIndexDeck] {
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
    let rankedDecks: [(deck: CatalogBrowseIndexDeck, rank: Int)] = listedDecks.compactMap { listedDeck in
        guard catalogDeckMatchesLanguage(listedDeck: listedDeck, languageFilter: languageFilter),
              let rank = catalogSearchRank(deck: listedDeck.deck, query: query) else {
            return nil
        }

        return (deck: listedDeck.deck, rank: rank)
    }

    return rankedDecks.sorted { left, right in
        switch sortOrder {
        case .relevance:
            if left.rank != right.rank {
                return left.rank < right.rank
            }
            return catalogDeckIsNewer(left: left.deck, right: right.deck)
        case .title:
            let titleOrder = left.deck.title.localizedStandardCompare(right.deck.title)
            if titleOrder != .orderedSame {
                return titleOrder == .orderedAscending
            }
            return catalogDeckIsNewer(left: left.deck, right: right.deck)
        case .newest:
            return catalogDeckIsNewer(left: left.deck, right: right.deck)
        }
    }.map(\.deck)
}

private func catalogDeckMatchesLanguage(listedDeck: CatalogListedDeck, languageFilter: CatalogLanguageFilter) -> Bool {
    switch languageFilter {
    case .allLanguages:
        return true
    case .language(let code):
        return listedDeck.languageCodes.contains(code)
    }
}

/// Lower ranks are more relevant: title prefix, then title substring, then summary or subject.
/// Nil means the deck does not match.
private func catalogSearchRank(deck: CatalogBrowseIndexDeck, query: String) -> Int? {
    if query.isEmpty {
        return 0
    }
    if deck.title.range(of: query, options: catalogSearchOptions.union(.anchored)) != nil {
        return 0
    }
    if deck.title.range(of: query, options: catalogSearchOptions) != nil {
        return 1
    }
    if deck.summary.range(of: query, options: catalogSearchOptions) != nil
        || deck.educationalSubject.range(of: query, options: catalogSearchOptions) != nil {
        return 2
    }

    return nil
}

/// Newest first; equal timestamps fall back to the package id so the order is stable.
private func catalogDeckIsNewer(left: CatalogBrowseIndexDeck, right: CatalogBrowseIndexDeck) -> Bool {
    if left.publishedAt != right.publishedAt {
        return left.publishedAt > right.publishedAt
    }

    return left.packageId < right.packageId
}
