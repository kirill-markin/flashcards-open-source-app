import Foundation

enum SyncEntityType: String, Codable, Hashable {
    case card
    case deck
    case mediaAsset = "media_asset"
    case workspaceSchedulerSettings = "workspace_scheduler_settings"
    case reviewEvent = "review_event"
    case reviewDeferral = "review_deferral"
    case practiceAnswer = "practice_answer"
    case studyAction = "study_action"
    case studyUndo = "study_undo"

    var isStudy: Bool { self == .studyAction || self == .studyUndo }
}

enum SyncAction: String, Codable, Hashable {
    case upsert
    case append
    case deleteGuestDemo = "delete_guest_demo"
}

enum SyncStatus: Hashable {
    case idle
    case syncing
    case blocked(message: String)
    case failed(message: String)
    case localStorageFull(message: String)
}

enum CloudSyncTriggerSource: Hashable, Sendable {
    case appLaunch
    case appForeground
    case reviewTabSelected
    case libraryTabSelected
    case polling
    case localMutation
    case manualSyncNow
    case postAuth

    var usesImmediateStartDebounce: Bool {
        switch self {
        case .appLaunch, .appForeground, .reviewTabSelected, .libraryTabSelected:
            return true
        case .polling, .localMutation, .manualSyncNow, .postAuth:
            return false
        }
    }

    var diagnosticValue: String {
        switch self {
        case .appLaunch:
            return "app_launch"
        case .appForeground:
            return "app_foreground"
        case .reviewTabSelected:
            return "review_tab_selected"
        case .libraryTabSelected:
            return "library_tab_selected"
        case .polling:
            return "polling"
        case .localMutation:
            return "local_mutation"
        case .manualSyncNow:
            return "manual_sync_now"
        case .postAuth:
            return "post_auth"
        }
    }
}

struct CloudSyncTrigger: Hashable, Sendable {
    let source: CloudSyncTriggerSource
    let now: Date
    let extendsFastPolling: Bool
    let allowsVisibleChangeBanner: Bool
    let surfacesGlobalErrorMessage: Bool
    let capturesTechnicalFailures: Bool
    let technicalErrorCaptureContext: TechnicalErrorCaptureContext?

    init(
        source: CloudSyncTriggerSource,
        now: Date,
        extendsFastPolling: Bool,
        allowsVisibleChangeBanner: Bool,
        surfacesGlobalErrorMessage: Bool
    ) {
        self.init(
            source: source,
            now: now,
            extendsFastPolling: extendsFastPolling,
            allowsVisibleChangeBanner: allowsVisibleChangeBanner,
            surfacesGlobalErrorMessage: surfacesGlobalErrorMessage,
            capturesTechnicalFailures: false,
            technicalErrorCaptureContext: nil
        )
    }

    init(
        source: CloudSyncTriggerSource,
        now: Date,
        extendsFastPolling: Bool,
        allowsVisibleChangeBanner: Bool,
        surfacesGlobalErrorMessage: Bool,
        capturesTechnicalFailures: Bool
    ) {
        self.init(
            source: source,
            now: now,
            extendsFastPolling: extendsFastPolling,
            allowsVisibleChangeBanner: allowsVisibleChangeBanner,
            surfacesGlobalErrorMessage: surfacesGlobalErrorMessage,
            capturesTechnicalFailures: capturesTechnicalFailures,
            technicalErrorCaptureContext: nil
        )
    }

    init(
        source: CloudSyncTriggerSource,
        now: Date,
        extendsFastPolling: Bool,
        allowsVisibleChangeBanner: Bool,
        surfacesGlobalErrorMessage: Bool,
        technicalErrorCaptureContext: TechnicalErrorCaptureContext?
    ) {
        self.init(
            source: source,
            now: now,
            extendsFastPolling: extendsFastPolling,
            allowsVisibleChangeBanner: allowsVisibleChangeBanner,
            surfacesGlobalErrorMessage: surfacesGlobalErrorMessage,
            capturesTechnicalFailures: technicalErrorCaptureContext != nil,
            technicalErrorCaptureContext: technicalErrorCaptureContext
        )
    }

    init(
        source: CloudSyncTriggerSource,
        now: Date,
        extendsFastPolling: Bool,
        allowsVisibleChangeBanner: Bool,
        surfacesGlobalErrorMessage: Bool,
        capturesTechnicalFailures: Bool,
        technicalErrorCaptureContext: TechnicalErrorCaptureContext?
    ) {
        self.source = source
        self.now = now
        self.extendsFastPolling = extendsFastPolling
        self.allowsVisibleChangeBanner = allowsVisibleChangeBanner
        self.surfacesGlobalErrorMessage = surfacesGlobalErrorMessage
        self.capturesTechnicalFailures = capturesTechnicalFailures
        self.technicalErrorCaptureContext = technicalErrorCaptureContext
    }
}

struct StudyRejections: Hashable, Sendable {
    let scope: ReviewModeScope
    let issueIds: [String]
    let summary: StudyRejectionSummary
}

struct StudyHistoryRefresh: Hashable, Sendable {
    let scope: ReviewModeScope
    let token: String
}

func mergedReviewModeIssue(_ first: String?, _ second: String?) -> String? {
    guard let first else { return second }
    guard let second, first != second else { return first }
    var seen = Set<Substring>()
    return (first + "\n" + second).split(separator: "\n").filter { seen.insert($0).inserted }.joined(separator: "\n")
}

struct CloudSyncResult: Hashable, Sendable {
    let appliedPullChangeCount: Int
    let reviewScheduleImpactingPullChangeCount: Int
    let changedEntityTypes: Set<SyncEntityType>
    let localIdRepairEntityTypes: Set<SyncEntityType>
    let acknowledgedOperationCount: Int
    let acknowledgedReviewEventOperationCount: Int
    let acknowledgedReviewScheduleImpactingOperationCount: Int
    let cleanedUpOperationCount: Int
    let cleanedUpReviewEventOperationCount: Int
    let cleanedUpReviewScheduleImpactingOperationCount: Int
    /// The entitlement from the latest pull page in this run that carried one. Nil is unknown, never
    /// free: the last value seen stays in place (docs/premium-entitlements.md, "What a client receives").
    let entitlement: CloudEntitlement?
    var guestFirstCardAdditionAdoptionFailure: GuestFirstCardAdditionAdoptionError? = nil
    var deferredGuestContentFailure: GuestFirstCardAdditionAdoptionError? = nil
    var reviewModeSyncIssue: String? = nil
    var pendingHistory: ReviewHistoryPull? = nil
    var studyHistoryRefresh: StudyHistoryRefresh? = nil
    var studyRejections: StudyRejections? = nil

    static let noChanges = CloudSyncResult(
        appliedPullChangeCount: 0,
        reviewScheduleImpactingPullChangeCount: 0,
        changedEntityTypes: [],
        localIdRepairEntityTypes: [],
        acknowledgedOperationCount: 0,
        acknowledgedReviewEventOperationCount: 0,
        acknowledgedReviewScheduleImpactingOperationCount: 0,
        cleanedUpOperationCount: 0,
        cleanedUpReviewEventOperationCount: 0,
        cleanedUpReviewScheduleImpactingOperationCount: 0,
        entitlement: nil
    )

    var appliedPullChanges: Bool {
        self.appliedPullChangeCount > 0
    }

    var reviewDataChanged: Bool {
        self.changedEntityTypes.contains(.card)
            || self.changedEntityTypes.contains(.deck)
            || self.changedEntityTypes.contains(.mediaAsset)
            || self.changedEntityTypes.contains(.workspaceSchedulerSettings)
            || self.changedEntityTypes.contains(.reviewEvent)
            || self.changedEntityTypes.contains(.reviewDeferral)
            || self.changedEntityTypes.contains(.studyAction)
            || self.changedEntityTypes.contains(.studyUndo)
    }

    var repairedLocalDeckId: Bool {
        self.localIdRepairEntityTypes.contains(.deck)
    }

    var reviewProgressDataChanged: Bool {
        self.changedEntityTypes.contains(.reviewEvent)
            || self.changedEntityTypes.contains(.studyUndo)
            || self.acknowledgedReviewEventOperationCount > 0
            || self.cleanedUpReviewEventOperationCount > 0
    }

    var reviewScheduleDataChanged: Bool {
        self.reviewScheduleImpactingPullChangeCount > 0
            || self.acknowledgedReviewScheduleImpactingOperationCount > 0
            || self.cleanedUpReviewScheduleImpactingOperationCount > 0
    }

    var technicalChangesOnly: Bool {
        self.reviewDataChanged == false
            && (self.acknowledgedOperationCount > 0 || self.cleanedUpOperationCount > 0)
    }

    func merging(_ other: CloudSyncResult) -> CloudSyncResult {
        CloudSyncResult(
            appliedPullChangeCount: self.appliedPullChangeCount + other.appliedPullChangeCount,
            reviewScheduleImpactingPullChangeCount: self.reviewScheduleImpactingPullChangeCount + other.reviewScheduleImpactingPullChangeCount,
            changedEntityTypes: self.changedEntityTypes.union(other.changedEntityTypes),
            localIdRepairEntityTypes: self.localIdRepairEntityTypes.union(other.localIdRepairEntityTypes),
            acknowledgedOperationCount: self.acknowledgedOperationCount + other.acknowledgedOperationCount,
            acknowledgedReviewEventOperationCount: self.acknowledgedReviewEventOperationCount + other.acknowledgedReviewEventOperationCount,
            acknowledgedReviewScheduleImpactingOperationCount: self.acknowledgedReviewScheduleImpactingOperationCount + other.acknowledgedReviewScheduleImpactingOperationCount,
            cleanedUpOperationCount: self.cleanedUpOperationCount + other.cleanedUpOperationCount,
            cleanedUpReviewEventOperationCount: self.cleanedUpReviewEventOperationCount + other.cleanedUpReviewEventOperationCount,
            cleanedUpReviewScheduleImpactingOperationCount: self.cleanedUpReviewScheduleImpactingOperationCount + other.cleanedUpReviewScheduleImpactingOperationCount,
            entitlement: other.entitlement ?? self.entitlement,
            guestFirstCardAdditionAdoptionFailure: other.guestFirstCardAdditionAdoptionFailure
                ?? self.guestFirstCardAdditionAdoptionFailure,
            deferredGuestContentFailure: other.deferredGuestContentFailure ?? self.deferredGuestContentFailure,
            reviewModeSyncIssue: mergedReviewModeIssue(self.reviewModeSyncIssue, other.reviewModeSyncIssue),
            pendingHistory: other.pendingHistory ?? self.pendingHistory,
            studyHistoryRefresh: other.studyHistoryRefresh ?? self.studyHistoryRefresh,
            // Every hot pull snapshots all still-undelivered issues, including earlier runs.
            studyRejections: other.studyRejections ?? self.studyRejections
        )
    }
}

let legacySyncFastEffortLevel: String = "fast"

struct LegacyDeckFilterDefinitionSyncPayload: Encodable {
    let version: Int
    let effortLevels: [String]
    let tags: [String]

    init(filterDefinition: DeckFilterDefinition) {
        self.version = filterDefinition.version
        // TODO(old-mobile-cutoff): Remove legacy effortLevels output during final sync wire-drop cleanup.
        self.effortLevels = []
        self.tags = filterDefinition.tags
    }
}

struct CardSyncPayload: Codable, Hashable {
    let cardId: String
    let frontText: String
    let backText: String
    let cardType: String
    let metadata: CardMetadata
    let tags: [String]
    let status: CardStatus?
    let dueAt: String?
    let createdAt: String
    let reps: Int
    let lapses: Int
    let fsrsCardState: String
    let fsrsStepIndex: Int?
    let fsrsStability: Double?
    let fsrsDifficulty: Double?
    let fsrsLastReviewedAt: String?
    let fsrsScheduledDays: Int?
    let deletedAt: String?

    enum CodingKeys: String, CodingKey {
        case cardId
        case frontText
        case backText
        case cardType
        case metadata
        case tags
        case effortLevel
        case status
        case dueAt
        case createdAt
        case reps
        case lapses
        case fsrsCardState
        case fsrsStepIndex
        case fsrsStability
        case fsrsDifficulty
        case fsrsLastReviewedAt
        case fsrsScheduledDays
        case deletedAt
    }

    init(
        cardId: String,
        frontText: String,
        backText: String,
        cardType: String,
        metadata: CardMetadata,
        tags: [String],
        status: CardStatus?,
        dueAt: String?,
        createdAt: String,
        reps: Int,
        lapses: Int,
        fsrsCardState: String,
        fsrsStepIndex: Int?,
        fsrsStability: Double?,
        fsrsDifficulty: Double?,
        fsrsLastReviewedAt: String?,
        fsrsScheduledDays: Int?,
        deletedAt: String?
    ) {
        self.cardId = cardId
        self.frontText = frontText
        self.backText = backText
        self.cardType = normalizeCardType(cardType: cardType)
        self.metadata = metadata
        self.tags = tags
        self.status = status
        self.dueAt = dueAt
        self.createdAt = createdAt
        self.reps = reps
        self.lapses = lapses
        self.fsrsCardState = fsrsCardState
        self.fsrsStepIndex = fsrsStepIndex
        self.fsrsStability = fsrsStability
        self.fsrsDifficulty = fsrsDifficulty
        self.fsrsLastReviewedAt = fsrsLastReviewedAt
        self.fsrsScheduledDays = fsrsScheduledDays
        self.deletedAt = deletedAt
    }

    init(
        cardId: String,
        frontText: String,
        backText: String,
        tags: [String],
        dueAt: String?,
        createdAt: String,
        reps: Int,
        lapses: Int,
        fsrsCardState: String,
        fsrsStepIndex: Int?,
        fsrsStability: Double?,
        fsrsDifficulty: Double?,
        fsrsLastReviewedAt: String?,
        fsrsScheduledDays: Int?,
        deletedAt: String?
    ) {
        self.init(
            cardId: cardId,
            frontText: frontText,
            backText: backText,
            cardType: basicCardType,
            metadata: makeDefaultCardMetadata(createdAt: createdAt),
            tags: tags,
            status: nil,
            dueAt: dueAt,
            createdAt: createdAt,
            reps: reps,
            lapses: lapses,
            fsrsCardState: fsrsCardState,
            fsrsStepIndex: fsrsStepIndex,
            fsrsStability: fsrsStability,
            fsrsDifficulty: fsrsDifficulty,
            fsrsLastReviewedAt: fsrsLastReviewedAt,
            fsrsScheduledDays: fsrsScheduledDays,
            deletedAt: deletedAt
        )
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.cardId = try container.decode(String.self, forKey: .cardId)
        self.frontText = try container.decode(String.self, forKey: .frontText)
        self.backText = try container.decode(String.self, forKey: .backText)
        let createdAt = try container.decode(String.self, forKey: .createdAt)
        self.cardType = try decodeCardTypeWithLegacyDefault(from: container, forKey: .cardType)
        self.metadata = try decodeCardMetadataWithLegacyDefault(
            from: container,
            forKey: .metadata,
            createdAt: createdAt
        )
        let tags = try container.decode([String].self, forKey: .tags)
        // TODO(old-mobile-cutoff): Remove legacy effortLevel decode during final sync wire-drop cleanup.
        self.tags = try tagsAppendingLegacyEffortTag(
            tags: tags,
            effortLevel: try container.decodeIfPresent(String.self, forKey: .effortLevel)
        )
        self.status = try container.decodeIfPresent(CardStatus.self, forKey: .status)
        self.dueAt = try container.decodeIfPresent(String.self, forKey: .dueAt)
        self.createdAt = createdAt
        self.reps = try container.decode(Int.self, forKey: .reps)
        self.lapses = try container.decode(Int.self, forKey: .lapses)
        self.fsrsCardState = try container.decode(String.self, forKey: .fsrsCardState)
        self.fsrsStepIndex = try container.decodeIfPresent(Int.self, forKey: .fsrsStepIndex)
        self.fsrsStability = try container.decodeIfPresent(Double.self, forKey: .fsrsStability)
        self.fsrsDifficulty = try container.decodeIfPresent(Double.self, forKey: .fsrsDifficulty)
        self.fsrsLastReviewedAt = try container.decodeIfPresent(String.self, forKey: .fsrsLastReviewedAt)
        self.fsrsScheduledDays = try container.decodeIfPresent(Int.self, forKey: .fsrsScheduledDays)
        self.deletedAt = try container.decodeIfPresent(String.self, forKey: .deletedAt)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.cardId, forKey: .cardId)
        try container.encode(self.frontText, forKey: .frontText)
        try container.encode(self.backText, forKey: .backText)
        try container.encode(self.cardType, forKey: .cardType)
        try container.encode(self.metadata, forKey: .metadata)
        try container.encode(self.tags, forKey: .tags)
        try container.encodeIfPresent(self.status, forKey: .status)
        // TODO(old-mobile-cutoff): Remove legacy effortLevel output during final sync wire-drop cleanup.
        try container.encode(legacySyncFastEffortLevel, forKey: .effortLevel)

        if let dueAt = try canonicalIsoTimestampForSync(cardId: self.cardId, dueAt: self.dueAt) {
            try container.encode(dueAt, forKey: .dueAt)
        } else {
            try container.encodeNil(forKey: .dueAt)
        }

        try container.encode(self.createdAt, forKey: .createdAt)
        try container.encode(self.reps, forKey: .reps)
        try container.encode(self.lapses, forKey: .lapses)
        try container.encode(self.fsrsCardState, forKey: .fsrsCardState)

        if let fsrsStepIndex = self.fsrsStepIndex {
            try container.encode(fsrsStepIndex, forKey: .fsrsStepIndex)
        } else {
            try container.encodeNil(forKey: .fsrsStepIndex)
        }

        if let fsrsStability = self.fsrsStability {
            try container.encode(fsrsStability, forKey: .fsrsStability)
        } else {
            try container.encodeNil(forKey: .fsrsStability)
        }

        if let fsrsDifficulty = self.fsrsDifficulty {
            try container.encode(fsrsDifficulty, forKey: .fsrsDifficulty)
        } else {
            try container.encodeNil(forKey: .fsrsDifficulty)
        }

        if let fsrsLastReviewedAt = self.fsrsLastReviewedAt {
            try container.encode(fsrsLastReviewedAt, forKey: .fsrsLastReviewedAt)
        } else {
            try container.encodeNil(forKey: .fsrsLastReviewedAt)
        }

        if let fsrsScheduledDays = self.fsrsScheduledDays {
            try container.encode(fsrsScheduledDays, forKey: .fsrsScheduledDays)
        } else {
            try container.encodeNil(forKey: .fsrsScheduledDays)
        }

        if let deletedAt = self.deletedAt {
            try container.encode(deletedAt, forKey: .deletedAt)
        } else {
            try container.encodeNil(forKey: .deletedAt)
        }
    }
}

extension CardSyncPayload {
    init(card: Card) {
        self.cardId = card.cardId
        self.frontText = card.frontText
        self.backText = card.backText
        self.cardType = card.cardType
        self.metadata = card.metadata
        self.tags = card.tags
        self.status = card.status
        self.dueAt = card.dueAt
        self.createdAt = card.createdAt
        self.reps = card.reps
        self.lapses = card.lapses
        self.fsrsCardState = card.fsrsCardState.rawValue
        self.fsrsStepIndex = card.fsrsStepIndex
        self.fsrsStability = card.fsrsStability
        self.fsrsDifficulty = card.fsrsDifficulty
        self.fsrsLastReviewedAt = card.fsrsLastReviewedAt
        self.fsrsScheduledDays = card.fsrsScheduledDays
        self.deletedAt = card.deletedAt
    }
}

struct DeckSyncPayload: Codable, Hashable {
    let deckId: String
    let name: String
    let filterDefinition: DeckFilterDefinition
    let createdAt: String
    let deletedAt: String?

    enum CodingKeys: String, CodingKey {
        case deckId
        case name
        case filterDefinition
        case createdAt
        case deletedAt
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.deckId, forKey: .deckId)
        try container.encode(self.name, forKey: .name)
        try container.encode(
            LegacyDeckFilterDefinitionSyncPayload(filterDefinition: self.filterDefinition),
            forKey: .filterDefinition
        )
        try container.encode(self.createdAt, forKey: .createdAt)

        if let deletedAt = self.deletedAt {
            try container.encode(deletedAt, forKey: .deletedAt)
        } else {
            try container.encodeNil(forKey: .deletedAt)
        }
    }
}

extension DeckSyncPayload {
    init(deck: Deck) {
        self.deckId = deck.deckId
        self.name = deck.name
        self.filterDefinition = deck.filterDefinition
        self.createdAt = deck.createdAt
        self.deletedAt = deck.deletedAt
    }
}

struct WorkspaceSchedulerSettingsSyncPayload: Codable, Hashable {
    let algorithm: String
    let desiredRetention: Double
    let learningStepsMinutes: [Int]
    let relearningStepsMinutes: [Int]
    let maximumIntervalDays: Int
    let enableFuzz: Bool
}

extension WorkspaceSchedulerSettingsSyncPayload {
    init(settings: WorkspaceSchedulerSettings) {
        self.algorithm = settings.algorithm
        self.desiredRetention = settings.desiredRetention
        self.learningStepsMinutes = settings.learningStepsMinutes
        self.relearningStepsMinutes = settings.relearningStepsMinutes
        self.maximumIntervalDays = settings.maximumIntervalDays
        self.enableFuzz = settings.enableFuzz
    }
}

struct ReviewEventSyncPayload: Codable, Hashable {
    let reviewEventId: String
    let cardId: String
    let installationId: String
    let clientEventId: String
    let rating: Int
    let reviewedAtClient: String
    let reviewedTimeZone: String?

    enum CodingKeys: String, CodingKey {
        case reviewEventId
        case cardId
        case installationId
        case clientEventId
        case rating
        case reviewedAtClient
        case reviewedTimeZone
    }

    init(
        reviewEventId: String,
        cardId: String,
        installationId: String,
        clientEventId: String,
        rating: Int,
        reviewedAtClient: String,
        reviewedTimeZone: String?
    ) {
        self.reviewEventId = reviewEventId
        self.cardId = cardId
        self.installationId = installationId
        self.clientEventId = clientEventId
        self.rating = rating
        self.reviewedAtClient = reviewedAtClient
        self.reviewedTimeZone = reviewedTimeZone
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.reviewEventId = try container.decode(String.self, forKey: .reviewEventId)
        self.cardId = try container.decode(String.self, forKey: .cardId)
        self.installationId = try container.decode(String.self, forKey: .installationId)
        self.clientEventId = try container.decode(String.self, forKey: .clientEventId)
        self.rating = try container.decode(Int.self, forKey: .rating)
        self.reviewedAtClient = try container.decode(String.self, forKey: .reviewedAtClient)
        self.reviewedTimeZone = try container.decodeIfPresent(String.self, forKey: .reviewedTimeZone)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.reviewEventId, forKey: .reviewEventId)
        try container.encode(self.cardId, forKey: .cardId)
        try container.encode(self.clientEventId, forKey: .clientEventId)
        try container.encode(self.rating, forKey: .rating)
        try container.encode(self.reviewedAtClient, forKey: .reviewedAtClient)
        try container.encodeIfPresent(self.reviewedTimeZone, forKey: .reviewedTimeZone)
    }
}

struct ReviewDeferralSyncPayload: Codable, Hashable {
    let cardId: String
    let deferredUntil: String
    let fsrsLastReviewedAt: String?
    let maintenanceRevision: Int64

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.cardId, forKey: .cardId)
        try container.encode(self.deferredUntil, forKey: .deferredUntil)
        try container.encode(self.fsrsLastReviewedAt, forKey: .fsrsLastReviewedAt)
        try container.encode(self.maintenanceRevision, forKey: .maintenanceRevision)
    }
}

struct PracticeAnswerSyncPayload: Codable, Hashable {
    let attemptId: String
    let cardId: String
    let sessionId: String
    let rating: ReviewRating
    let answeredAtClient: String
    let timeZone: String
    let delaySeconds: Int
    let shownEarly: Bool
}

struct MediaAssetSyncPayload: Codable, Hashable {
    let mediaAssetId: String
    let workspaceId: String
    let mimeType: String
    let sizeBytes: Int64
    let sha256: String
    let sourceUrl: String?
    let createdAt: String
    let deletedAt: String?

    enum CodingKeys: String, CodingKey {
        case mediaAssetId
        case workspaceId
        case mimeType
        case sizeBytes
        case sha256
        case sourceUrl
        case createdAt
        case deletedAt
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.mediaAssetId, forKey: .mediaAssetId)
        try container.encode(self.workspaceId, forKey: .workspaceId)
        try container.encode(self.mimeType, forKey: .mimeType)
        try container.encode(self.sizeBytes, forKey: .sizeBytes)
        try container.encode(self.sha256, forKey: .sha256)
        if let sourceUrl = self.sourceUrl {
            try container.encode(sourceUrl, forKey: .sourceUrl)
        } else {
            try container.encodeNil(forKey: .sourceUrl)
        }
        try container.encode(self.createdAt, forKey: .createdAt)
        if let deletedAt = self.deletedAt {
            try container.encode(deletedAt, forKey: .deletedAt)
        } else {
            try container.encodeNil(forKey: .deletedAt)
        }
    }
}

extension MediaAssetSyncPayload {
    init(mediaAsset: MediaAsset) {
        self.mediaAssetId = mediaAsset.mediaAssetId
        self.workspaceId = mediaAsset.workspaceId
        self.mimeType = mediaAsset.mimeType
        self.sizeBytes = mediaAsset.sizeBytes
        self.sha256 = mediaAsset.sha256
        self.sourceUrl = mediaAsset.sourceUrl
        self.createdAt = mediaAsset.createdAt
        self.deletedAt = mediaAsset.deletedAt
    }
}

struct GuestDemoCleanupSyncPayload: Codable, Hashable {
    let expectedLastOperationId: String
    let expectedClientUpdatedAt: String
}

enum SyncOperationPayload: Hashable {
    case card(CardSyncPayload)
    case guestDemoCleanup(GuestDemoCleanupSyncPayload)
    case deck(DeckSyncPayload)
    case mediaAsset(MediaAssetSyncPayload)
    case workspaceSchedulerSettings(WorkspaceSchedulerSettingsSyncPayload)
    case reviewEvent(ReviewEventSyncPayload)
    case reviewDeferral(ReviewDeferralSyncPayload)
    case practiceAnswer(PracticeAnswerSyncPayload)
    case study(PendingStudyWrite)
}

struct SyncOperation: Hashable {
    let operationId: String
    let entityType: SyncEntityType
    let entityId: String
    let action: SyncAction
    let clientUpdatedAt: String
    let statusOnly: Bool
    let payload: SyncOperationPayload
    var contentOnly = false
    var undispatchedCardUpsert = false

    var requiresSinglePushAttempt: Bool {
        action == .deleteGuestDemo || entityType.isStudy || entityType == .workspaceSchedulerSettings || undispatchedCardUpsert
    }
}

/// Mirrors one `/sync/push` operation result from `apps/backend/src/sync/contracts/types.ts`.
struct SyncOperationResult: Codable, Hashable {
    let operationId: String
    let entityType: SyncEntityType
    let entityId: String
    let status: String
    let resultingHotChangeId: Int64?
    let error: String?
}

extension SyncOperationResult {
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        operationId = try fields.decode(String.self, forKey: .operationId)
        entityType = try fields.decode(SyncEntityType.self, forKey: .entityType)
        entityId = try fields.decode(String.self, forKey: .entityId)
        status = try fields.decode(String.self, forKey: .status)
        if entityType.isStudy {
            resultingHotChangeId = try fields.decode(Int64?.self, forKey: .resultingHotChangeId)
            error = try fields.decode(String?.self, forKey: .error)
        } else {
            resultingHotChangeId = try fields.decodeIfPresent(Int64.self, forKey: .resultingHotChangeId)
            error = try fields.decodeIfPresent(String.self, forKey: .error)
        }
    }
}

/// Mirrors the `/sync/push` response from `apps/backend/src/sync/contracts/types.ts`.
struct SyncPushResponse: Codable, Hashable {
    let operations: [SyncOperationResult]
}

/// Local hot-state bootstrap entry derived from backend bootstrap responses.
enum SyncBootstrapEntryPayload: Hashable {
    case reviewDeferral(RemoteReviewDeferralChangePayload)
    case card(Card)
    case deck(Deck)
    case mediaAsset(MediaAsset)
    case workspaceSchedulerSettings(WorkspaceSchedulerSettings)
}

/// Local hot-state bootstrap entry derived from `/sync/bootstrap`.
struct SyncBootstrapEntry: Hashable {
    let entityType: SyncEntityType
    let entityId: String
    let action: SyncAction
    let payload: SyncBootstrapEntryPayload
}

/// Local hot-state delta payload derived from `/sync/pull`.
enum SyncChangePayload: Hashable {
    case reviewDeferral(RemoteReviewDeferralChangePayload)
    case card(Card)
    case deck(Deck)
    case mediaAsset(MediaAsset)
    case workspaceSchedulerSettings(WorkspaceSchedulerSettings)
}

/// Local hot-state delta derived from `/sync/pull`.
struct SyncChange: Hashable {
    let changeId: Int64
    let entityType: SyncEntityType
    let entityId: String
    let action: SyncAction
    let payload: SyncChangePayload
}

/// Local representation of the `/sync/pull` response.
struct SyncPullResponse: Hashable {
    let changes: [SyncChange]
    let nextHotChangeId: Int64
    let hasMore: Bool
}

/// Local representation of the `/sync/bootstrap` pull response.
struct SyncBootstrapPullResponse: Hashable {
    let entries: [SyncBootstrapEntry]
    let nextCursor: String?
    let hasMore: Bool
    let bootstrapHotChangeId: Int64
    let remoteIsEmpty: Bool
}

/// Local representation of the `/sync/bootstrap` push response.
struct SyncBootstrapPushResponse: Codable, Hashable {
    let appliedEntriesCount: Int
    let bootstrapHotChangeId: Int64?
}

/// Local representation of the `/sync/review-history/pull` response.
struct SyncReviewHistoryPullResponse: Hashable {
    let reviewEvents: [ReviewEvent]
    let nextReviewSequenceId: Int64
    let hasMore: Bool
}

/// Local representation of the `/sync/review-history/import` response.
struct SyncReviewHistoryImportResponse: Codable, Hashable {
    let importedCount: Int
    let duplicateCount: Int
    let nextReviewSequenceId: Int64?
}

struct PersistedOutboxEntry: Hashable {
    let operationId: String
    let workspaceId: String
    let createdAt: String
    let attemptCount: Int
    let hasUnprocessedDispatchHistory: Bool
    let lastError: String
    let reviewScheduleImpact: Bool
    let guestDemoCleanupDispatched: Bool
    let operation: SyncOperation
}
