import Foundation

enum PersistedReviewFilterKind: String, Codable {
    case allCards
    case deck
    case effort
    case tag
    case tags
    case catalogImport
}

struct PersistedReviewFilter: Codable, Hashable, Sendable {
    let kind: PersistedReviewFilterKind
    let deckId: String?
    let effortLevel: String?
    let tag: String?
    let tags: [String]?
    var importId: String?
    var title: String?
    var isRestoredTagSelection: Bool?
}

let selectedReviewFilterUserDefaultsKey: String = "selected-review-filter"
let selectedReviewFilterUserDefaultsKeyPrefix: String = "selected-review-filter::"

func makeSelectedReviewFilterUserDefaultsKey(workspaceId: String) -> String {
    "\(selectedReviewFilterUserDefaultsKeyPrefix)\(workspaceId)"
}

func clearStoredReviewFilters(userDefaults: UserDefaults) {
    userDefaults.removeObject(forKey: selectedReviewFilterUserDefaultsKey)

    for key in userDefaults.dictionaryRepresentation().keys where key.hasPrefix(selectedReviewFilterUserDefaultsKeyPrefix) {
        userDefaults.removeObject(forKey: key)
    }
}

func makePersistedReviewFilter(reviewFilter: ReviewFilter) -> PersistedReviewFilter {
    switch reviewFilter {
    case .allCards:
        return PersistedReviewFilter(kind: .allCards, deckId: nil, effortLevel: nil, tag: nil, tags: nil)
    case .deck(let deckId):
        return PersistedReviewFilter(kind: .deck, deckId: deckId, effortLevel: nil, tag: nil, tags: nil)
    case .catalogImport(let importId, let title):
        return PersistedReviewFilter(
            kind: .catalogImport, deckId: nil, effortLevel: nil, tag: nil, tags: nil,
            importId: importId.rawValue, title: title
        )
    case .tags(let tags):
        return PersistedReviewFilter(
            kind: .tags,
            deckId: nil,
            effortLevel: nil,
            tag: nil,
            tags: normalizedReviewTagNames(tags: tags)
        )
    }
}

func makeReviewFilter(persistedReviewFilter: PersistedReviewFilter) throws -> ReviewFilter {
    switch persistedReviewFilter.kind {
    case .allCards:
        return .allCards
    case .deck:
        guard let deckId = persistedReviewFilter.deckId, deckId.isEmpty == false else {
            throw LocalStoreError.validation("Persisted review filter is missing deckId")
        }

        return .deck(deckId: deckId)
    case .catalogImport:
        guard let importId = persistedReviewFilter.importId, let title = persistedReviewFilter.title,
              StudyFilter.catalogImport(importId: importId, title: title).valid else {
            throw LocalStoreError.validation("Persisted catalog review filter requires an import ID and title")
        }
        return .catalogImport(importId: ReviewImportId(importId), title: title)
    case .effort:
        guard let effortLevel = persistedReviewFilter.effortLevel else {
            throw LocalStoreError.validation("Persisted review filter is missing effortLevel")
        }

        guard let tag = try legacyEffortTag(effortLevel: effortLevel) else {
            return .allCards
        }

        return makeReviewTagsFilter(tags: [tag])
    case .tag:
        guard let tag = persistedReviewFilter.tag, tag.isEmpty == false else {
            throw LocalStoreError.validation("Persisted review filter is missing tag")
        }

        return makeReviewTagsFilter(tags: [tag])
    case .tags:
        guard let tags = persistedReviewFilter.tags else {
            throw LocalStoreError.validation("Persisted review filter is missing tags")
        }

        return makeReviewTagsFilter(tags: tags)
    }
}

func captureReviewFilterPersistenceSilentFailure(
    error: Error,
    action: String,
    stage: String,
    cloudSettings: CloudSettings?,
    workspaceId: String?,
    configurationMode: CloudServiceConfigurationMode?
) {
    FlashcardsObservability.captureSilentFailure(
        error: error,
        scope: IOSObservationScope(
            feature: .localData,
            userId: cloudSettings?.linkedUserId,
            workspaceId: workspaceId,
            requestId: nil,
            clientRequestId: nil,
            sessionId: nil,
            runId: nil,
            cloudState: cloudSettings?.cloudState,
            configurationMode: configurationMode
        ),
        action: action,
        stage: stage,
        statusCode: nil,
        backendCode: nil,
        requestId: nil
    )
}
