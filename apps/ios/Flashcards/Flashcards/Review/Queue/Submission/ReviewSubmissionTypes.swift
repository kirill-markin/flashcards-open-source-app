import Foundation

struct ReviewSubmissionContext: Hashable, Sendable {
    let selectedReviewFilter: ReviewFilter
    let reviewQueryDefinition: ReviewQueryDefinition
}

struct ReviewSubmissionRequest: Hashable, Sendable {
    let id: String
    let workspaceId: String
    let cardId: String
    let reviewContext: ReviewSubmissionContext
    let reviewSessionSignature: ReviewSessionSignature
    let cardSnapshot: Card
    let rating: ReviewRating
    let reviewedAtClient: String
    let reviewedTimeZone: String
    var sessionId: UUID?
}

#if !os(watchOS)
struct ReviewStudyScope: Hashable, Sendable {
    let sessionId: UUID
    let serverRevision: UUID
    let installationId: String?
    let userId: String?
    let workspaceId: String
    let filter: ReviewFilter
    let resetRevision: Int
    let databaseURL: URL

    func hasSameWorkspaceOwner(as other: ReviewStudyScope) -> Bool {
        self.serverRevision == other.serverRevision && self.databaseURL == other.databaseURL
            && self.installationId == other.installationId && self.userId == other.userId
            && self.workspaceId == other.workspaceId
    }

    func sharesWorkspace(with other: ReviewStudyScope) -> Bool {
        self.hasSameWorkspaceOwner(as: other) && self.resetRevision == other.resetRevision
    }
}

struct ReviewActionOwner: Hashable, Sendable {
    let scope: ReviewModeScope
    let configurationMode: CloudServiceConfigurationMode
    let apiBaseUrl: String
}

struct StudySubmission: Sendable {
    let owner: ReviewActionOwner
    let actionId: UUID
    let card: Card
    let filter: ReviewFilter
    let occurredAt: Date
    let tap: StudyTap
    let restoredCard: RestoredStudyCard?

    var restoredByOperationId: UUID? { self.restoredCard?.operationId }

    var operationId: String { self.actionId.uuidString.lowercased() }
}

extension StudyFilter {
    init(_ filter: ReviewFilter) {
        switch filter {
        case .allCards: self = .allCards
        case .deck(let id): self = .deck(deckId: id)
        case .tags(let tags): self = .tags(tags: tags)
        case .catalogImport(let id, let title): self = .catalogImport(importId: id.rawValue, title: title)
        }
    }

    func reviewFilter() -> ReviewFilter {
        switch self {
        case .allCards: return .allCards
        case .deck(let id): return .deck(deckId: id)
        case .tags(let tags): return .tags(tags: tags)
        case .catalogImport(let id, let title): return .catalogImport(importId: ReviewImportId(id), title: title)
        }
    }
}
#endif

struct ReviewSubmissionFailure: Identifiable, Hashable, Sendable {
    let id: String
    let message: String
}
