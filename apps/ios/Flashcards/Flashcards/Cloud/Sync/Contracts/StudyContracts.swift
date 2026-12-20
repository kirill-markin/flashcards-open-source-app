import Foundation

// Study sync distinguishes absent keys from explicit null, including on an unlearned card.
@propertyWrapper
struct StudyNullable<Value: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
    var wrappedValue: Value?

    init(wrappedValue: Value?) { self.wrappedValue = wrappedValue }

    init(from decoder: Decoder) throws {
        let field = try decoder.singleValueContainer()
        self.wrappedValue = field.decodeNil() ? nil : try field.decode(Value.self)
    }

    func encode(to encoder: Encoder) throws {
        var field = encoder.singleValueContainer()
        try field.encode(self.wrappedValue)
    }
}

func studyTimestamp(_ value: String) throws -> Int64 {
    guard value.utf8.count == 24, !value.hasPrefix("0000"),
          let millis = parseStrictIsoTimestampEpochMillis(value: value) else {
        throw LocalStoreError.validation("Invalid study timestamp: \(value)")
    }
    return millis
}

private func validStudyId(_ value: String) -> Bool {
    UUID(uuidString: value)?.uuidString.lowercased() == value
}

private func validStudyText(_ value: String) -> Bool {
    !value.contains("\0") && !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
}

enum StudyFilter: Codable, Hashable, Sendable {
    case allCards
    case deck(deckId: String)
    case tags(tags: [String])
    case catalogImport(importId: String, title: String)

    private enum Key: CodingKey { case kind, deckId, tags, importId, title }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        let kind = try fields.decode(String.self, forKey: .kind)
        switch kind {
        case "allCards": self = .allCards
        case "deck": self = .deck(deckId: try fields.decode(String.self, forKey: .deckId))
        case "tags": self = .tags(tags: try fields.decode([String].self, forKey: .tags))
        case "catalogImport":
            self = .catalogImport(
                importId: try fields.decode(String.self, forKey: .importId),
                title: try fields.decode(String.self, forKey: .title)
            )
        default: throw LocalStoreError.validation("Unknown study filter \(kind)")
        }
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: Key.self)
        switch self {
        case .allCards: try fields.encode("allCards", forKey: .kind)
        case .deck(let id):
            try fields.encode("deck", forKey: .kind)
            try fields.encode(id, forKey: .deckId)
        case .tags(let tags):
            try fields.encode("tags", forKey: .kind)
            try fields.encode(tags, forKey: .tags)
        case .catalogImport(let id, let title):
            try fields.encode("catalogImport", forKey: .kind)
            try fields.encode(id, forKey: .importId)
            try fields.encode(title, forKey: .title)
        }
    }

    var valid: Bool {
        switch self {
        case .allCards: true
        case .deck(let id): UUID(uuidString: id) != nil
        case .tags(let tags): tags.allSatisfy(validStudyText)
        case .catalogImport(let id, let title): validStudyText(id) && validStudyText(title)
        }
    }
}

struct StudySchedule: Codable, Hashable, Sendable {
    @StudyNullable var dueAt: String?
    let reps: Int
    let lapses: Int
    let fsrsCardState: FsrsCardState
    @StudyNullable var fsrsStepIndex: Int?
    @StudyNullable var fsrsStability: Double?
    @StudyNullable var fsrsDifficulty: Double?
    @StudyNullable var fsrsLastReviewedAt: String?
    @StudyNullable var fsrsScheduledDays: Int?

    func validate(cardId: String) throws {
        let invalid = LocalStoreError.validation("Invalid study schedule for card \(cardId): \(self)")
        let counter = 0...Int(Int32.max)
        guard counter.contains(reps), counter.contains(lapses) else { throw invalid }
        if fsrsCardState == .new {
            guard dueAt == nil, fsrsStepIndex == nil, fsrsStability == nil, fsrsDifficulty == nil,
                  fsrsLastReviewedAt == nil, fsrsScheduledDays == nil else { throw invalid }
            return
        }
        guard let fsrsLastReviewedAt, let fsrsScheduledDays, counter.contains(fsrsScheduledDays),
              let fsrsStability, fsrsStability.isFinite, fsrsStability > 0,
              let fsrsDifficulty, (1...10).contains(fsrsDifficulty),
              (fsrsCardState == .review) == (fsrsStepIndex == nil),
              counter.contains(fsrsStepIndex ?? 0) else { throw invalid }
        _ = try studyTimestamp(fsrsLastReviewedAt)
        _ = try dueAt.map(studyTimestamp)
    }
}

enum StudyKind: String, Codable, Hashable, Sendable {
    case reviewRating = "review_rating"
    case reviewLater = "review_later"
    case practiceRating = "practice_rating"
    case practiceLater = "practice_later"

    var isReview: Bool { self == .reviewRating || self == .reviewLater }
}

struct StudyActionPayload: Codable, Hashable, Sendable {
    let version: Int
    let kind: StudyKind
    var cardId: String
    var filter: StudyFilter
    var maintenanceRevision: Int64?
    var rating: ReviewRating?
    var timeZone: String?
    var beforeSchedule: StudySchedule?
    var afterSchedule: StudySchedule?
    var fsrsLastReviewedAt: StudyNullable<String>?
    var deferredUntil: String?
    var sessionId: String?
    var delaySeconds: Int?
    var shownEarly: Bool?

    // decodeIfPresent would turn a required null on Review Later into an absent key.
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.version = try fields.decode(Int.self, forKey: .version)
        self.kind = try fields.decode(StudyKind.self, forKey: .kind)
        self.cardId = try fields.decode(String.self, forKey: .cardId)
        self.filter = try fields.decode(StudyFilter.self, forKey: .filter)
        if kind.isReview {
            self.maintenanceRevision = try fields.decode(Int64.self, forKey: .maintenanceRevision)
        } else {
            self.sessionId = try fields.decode(String.self, forKey: .sessionId)
            self.delaySeconds = try fields.decode(Int.self, forKey: .delaySeconds)
        }
        if kind == .reviewRating || kind == .practiceRating {
            self.rating = try fields.decode(ReviewRating.self, forKey: .rating)
            self.timeZone = try fields.decode(String.self, forKey: .timeZone)
        }
        switch kind {
        case .reviewRating:
            self.beforeSchedule = try fields.decode(StudySchedule.self, forKey: .beforeSchedule)
            self.afterSchedule = try fields.decode(StudySchedule.self, forKey: .afterSchedule)
        case .reviewLater:
            self.fsrsLastReviewedAt = try fields.decode(StudyNullable<String>.self, forKey: .fsrsLastReviewedAt)
            self.deferredUntil = try fields.decode(String.self, forKey: .deferredUntil)
        case .practiceRating: self.shownEarly = try fields.decode(Bool.self, forKey: .shownEarly)
        case .practiceLater: break
        }
    }

    init(kind: StudyKind, cardId: String, filter: StudyFilter) {
        self.version = 1
        self.kind = kind
        self.cardId = cardId
        self.filter = filter
    }
}

struct StudyStackEntry: Codable, Hashable, Sendable {
    var position: Int
    let actionId: String
    let occurredAt: String
    var payload: StudyActionPayload
    @StudyNullable var previousDeferredUntil: String?

    func validate() throws {
        let p = payload
        let invalid = LocalStoreError.validation("Invalid \(p.kind.rawValue) action \(actionId) for card \(p.cardId)")
        let tap = try studyTimestamp(occurredAt)
        guard validStudyId(actionId), p.version == 1, UUID(uuidString: p.cardId) != nil, p.filter.valid else { throw invalid }
        if p.kind.isReview {
            guard let revision = p.maintenanceRevision, (0...9_007_199_254_740_991).contains(revision) else { throw invalid }
            _ = try previousDeferredUntil.map(studyTimestamp)
        } else {
            guard previousDeferredUntil == nil, let session = p.sessionId, validStudyId(session),
                  let delay = p.delaySeconds, (1...Int(Int32.max)).contains(delay) else { throw invalid }
        }
        if p.kind == .reviewRating || p.kind == .practiceRating {
            guard p.rating != nil, let zone = p.timeZone, !zone.hasPrefix("+"), !zone.hasPrefix("-"),
                  TimeZone(identifier: zone) != nil else { throw invalid }
        }
        switch p.kind {
        case .reviewRating:
            guard let before = p.beforeSchedule, let after = p.afterSchedule, after.dueAt != nil,
                  after.fsrsLastReviewedAt == occurredAt else { throw invalid }
            try before.validate(cardId: p.cardId)
            try after.validate(cardId: p.cardId)
        case .reviewLater:
            guard let basis = p.fsrsLastReviewedAt, let until = p.deferredUntil,
                  try studyTimestamp(until) > tap else { throw invalid }
            _ = try basis.wrappedValue.map(studyTimestamp)
        case .practiceRating: guard p.shownEarly != nil else { throw invalid }
        case .practiceLater: break
        }
    }
}

struct StudyPullRequest: Encodable, Equatable {
    private enum CodingKeys: CodingKey { case version, afterCancellationSequenceId }

    // Local only. Practice receipts can replace the stack without moving either cursor.
    let practiceOwnerId: String
    let stackGeneration: Int64
    let version = 1
    let afterCancellationSequenceId: Int64
}

struct StudyCancellation: Decodable {
    let sequenceId: Int64
    let actionId: String
    let kind: StudyKind
}

struct StudyPullPage: Decodable {
    let version: Int
    let stack: [StudyStackEntry]
    let cancellations: [StudyCancellation]
    let nextCancellationSequenceId: Int64
    let cancellationsHaveMore: Bool

    func validate(request: StudyPullRequest, limit: Int) throws {
        let invalid = LocalStoreError.validation(
            "Invalid study page v\(version) after \(request.afterCancellationSequenceId), next \(nextCancellationSequenceId)"
        )
        guard version == 1, stack.count <= 20, cancellations.count <= min(limit, 500),
              !cancellations.isEmpty || !cancellationsHaveMore else { throw invalid }
        var seen = Set<String>()
        var position = 0
        for entry in stack {
            guard entry.position > position, entry.position <= 20, seen.insert(entry.actionId).inserted else { throw invalid }
            try entry.validate()
            position = entry.position
        }
        var sequence = request.afterCancellationSequenceId
        for cancellation in cancellations {
            guard cancellation.sequenceId > sequence, cancellation.sequenceId <= 9_007_199_254_740_991,
                  validStudyId(cancellation.actionId), seen.insert(cancellation.actionId).inserted else { throw invalid }
            sequence = cancellation.sequenceId
        }
        guard nextCancellationSequenceId == sequence else { throw invalid }
    }
}

struct StudyCardVersion: Hashable, Codable {
    let clientUpdatedAt: String
    let lastOperationId: String
    let updatedAt: String
}

struct PendingStudyWrite: Hashable, Codable {
    let cardVersion: StudyCardVersion
    let schedulerSettings: WorkspaceSchedulerSettings?
    let ownerId: String
    let dependsOnOperationId: String?
    var entry: StudyStackEntry
    var dispatched: Bool?
    var unprocessedAttempts: Int?
}

struct StudyUndoPayload: Encodable {
    let version = 1
    let targetActionId: String
}
