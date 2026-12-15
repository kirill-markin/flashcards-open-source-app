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

struct ReviewModeSubmission: Sendable {
    enum Action: Sendable {
        case deferReview(card: Card, occurredAt: Date, delaySeconds: Int)
        case practice(LocalPracticeAttempt)
    }

    let operationId = UUID().uuidString.lowercased()
    let owner: ReviewActionOwner
    let query: ResolvedReviewQuery
    let action: Action
}
#endif

struct ReviewSubmissionFailure: Identifiable, Hashable, Sendable {
    let id: String
    let message: String
}
