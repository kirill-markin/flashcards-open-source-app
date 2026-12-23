/*
 Keep sync wire contracts aligned with:
 - apps/backend/src/sync/contracts/input.ts
 - apps/backend/src/sync/contracts/types.ts
 - apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/cloud/remote/sync/CloudSyncRemoteApi.kt

 `isAutomation` is the declaration described in docs/analytics-audience.md: only `true` marks the
 installation, `false` is the ordinary case the backend treats exactly like an absent field, and the
 marker is never cleared once stored. It rides on every request rather than a dedicated registration
 call because any of them can be the one that registers this installation.

 `isTestDistribution` follows the same rules and claims the installation did not come from the App
 Store (TestFlight, App Review or a developer build); see `TestDistribution`.
 */

import Foundation

/// Wire contract for `POST /sync/push`.
///
/// Keep this request aligned with `apps/backend/src/sync/contracts/input.ts`
/// `syncPushInputSchema`.
struct PushRequest: Encodable {
    let installationId: String
    let platform: String
    let appVersion: String
    let osName: String
    let deviceType: String
    let isAutomation: Bool
    let isTestDistribution: Bool
    let operations: [SyncOperationEnvelope]
}

/// Wire contract for `POST /sync/pull`.
///
/// Keep this request aligned with `apps/backend/src/sync/contracts/input.ts`
/// `syncPullInputSchema` and the iOS sync tests that cover pull encoding.
struct PullRequest: Encodable {
    let installationId: String
    let platform: String
    let appVersion: String
    let osName: String
    let deviceType: String
    let isAutomation: Bool
    let isTestDistribution: Bool
    let afterHotChangeId: Int64
    let limit: Int
    let includeMediaAssets: Bool
    let includeReviewDeferrals = true
    var study: StudyPullRequest?
}

/// Wire contract for `POST /sync/bootstrap` pull pages.
///
/// The backend parser in `apps/backend/src/sync/contracts/input.ts` expects the `cursor` key to
/// exist on every request. The first page must therefore send `"cursor": null`
/// instead of omitting the key entirely. Keep this struct aligned with
/// `apps/backend/src/sync/contracts/input.ts` `syncBootstrapPullInputSchema`.
struct BootstrapPullRequest: Encodable {
    let mode: String
    let installationId: String
    let platform: String
    let appVersion: String
    let osName: String
    let deviceType: String
    let isAutomation: Bool
    let isTestDistribution: Bool
    let cursor: String?
    let limit: Int
    let includeMediaAssets: Bool
    var reviewDeferralsOnly = false

    enum CodingKeys: String, CodingKey {
        case mode
        case installationId
        case platform
        case appVersion
        case osName
        case deviceType
        case isAutomation
        case isTestDistribution
        case cursor
        case limit
        case includeMediaAssets
        case includeReviewDeferrals
        case reviewDeferralsOnly
    }

    /// Encodes `cursor` explicitly as JSON `null` on the first bootstrap page.
    ///
    /// If you change this payload shape, update the matching backend validator in
    /// `apps/backend/src/sync/contracts/input.ts` and the iOS sync tests that cover bootstrap encoding.
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.mode, forKey: .mode)
        try container.encode(self.installationId, forKey: .installationId)
        try container.encode(self.platform, forKey: .platform)
        try container.encode(self.appVersion, forKey: .appVersion)
        try container.encode(self.osName, forKey: .osName)
        try container.encode(self.deviceType, forKey: .deviceType)
        try container.encode(self.isAutomation, forKey: .isAutomation)
        try container.encode(self.isTestDistribution, forKey: .isTestDistribution)
        if let cursor = self.cursor {
            try container.encode(cursor, forKey: .cursor)
        } else {
            try container.encodeNil(forKey: .cursor)
        }
        try container.encode(self.limit, forKey: .limit)
        try container.encode(self.includeMediaAssets, forKey: .includeMediaAssets)
        try container.encode(true, forKey: .includeReviewDeferrals)
        if self.reviewDeferralsOnly {
            try container.encode(true, forKey: .reviewDeferralsOnly)
        }
    }
}

/// Wire contract for `POST /sync/bootstrap` when the client uploads the current
/// hot workspace winners into an empty remote workspace.
///
/// Keep this request aligned with `apps/backend/src/sync/contracts/input.ts`
/// `syncBootstrapPushInputSchema`.
struct BootstrapPushRequest: Encodable {
    let mode: String
    let installationId: String
    let platform: String
    let appVersion: String
    let osName: String
    let deviceType: String
    let isAutomation: Bool
    let isTestDistribution: Bool
    let includeMediaAssets: Bool
    let entries: [SyncBootstrapEntryEnvelope]
}

private func encodeNullableBootstrapValue<Key: CodingKey, Value: Encodable>(
    _ value: Value?,
    forKey key: Key,
    in container: inout KeyedEncodingContainer<Key>
) throws {
    if let value {
        try container.encode(value, forKey: key)
    } else {
        try container.encodeNil(forKey: key)
    }
}

/// Wire contract for `POST /sync/review-history/pull`.
///
/// Keep this request aligned with `apps/backend/src/sync/contracts/input.ts`
/// `syncReviewHistoryPullInputSchema`.
struct ReviewHistoryPullRequest: Encodable {
    let installationId: String
    let platform: String
    let appVersion: String
    let osName: String
    let deviceType: String
    let isAutomation: Bool
    let isTestDistribution: Bool
    let afterReviewSequenceId: Int64
    let afterPracticeSequenceId: Int64?
    let limit: Int
}

/// Wire contract for `POST /sync/review-history/import`.
///
/// Keep this request aligned with `apps/backend/src/sync/contracts/input.ts`
/// `syncReviewHistoryImportInputSchema`.
struct ReviewHistoryImportRequest: Encodable {
    let installationId: String
    let platform: String
    let appVersion: String
    let osName: String
    let deviceType: String
    let isAutomation: Bool
    let isTestDistribution: Bool
    let reviewEvents: [ReviewEvent]
}

/// Encodes one `/sync/push` operation using the shared backend field names.
///
/// If you change this envelope, update `apps/backend/src/sync/contracts/input.ts` and the iOS
/// sync tests that cover push encoding.
struct SyncOperationEnvelope: Encodable {
    let operation: SyncOperation

    enum CodingKeys: String, CodingKey {
        case operationId
        case entityType
        case entityId
        case action
        case clientUpdatedAt
        case statusOnly, contentOnly, dependsOnOperationId
        case payload
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.operation.operationId, forKey: .operationId)
        try container.encode(self.operation.entityType, forKey: .entityType)
        try container.encode(self.operation.entityId, forKey: .entityId)
        try container.encode(self.operation.action, forKey: .action)
        try container.encode(self.operation.clientUpdatedAt, forKey: .clientUpdatedAt)

        switch self.operation.payload {
        case .study(let write):
            try container.encode(write.dependsOnOperationId, forKey: .dependsOnOperationId)
            if self.operation.entityType == .studyUndo {
                try container.encode(StudyUndoPayload(targetActionId: write.entry.actionId), forKey: .payload)
            } else {
                try container.encode(write.entry.payload, forKey: .payload)
            }
        case .card(let payload):
            if self.operation.contentOnly { try container.encode(true, forKey: .contentOnly) }
            if self.operation.statusOnly && self.operation.action == .upsert {
                try container.encode(true, forKey: .statusOnly)
            }
            try container.encode(payload, forKey: .payload)
        case .guestDemoCleanup(let payload):
            try container.encode(payload, forKey: .payload)
        case .deck(let payload):
            try container.encode(payload, forKey: .payload)
        case .mediaAsset(let payload):
            try container.encode(payload, forKey: .payload)
        case .workspaceSchedulerSettings(let payload):
            try container.encode(payload, forKey: .payload)
        case .reviewEvent(let payload):
            try container.encode(payload, forKey: .payload)
        case .reviewDeferral(let payload):
            try container.encode(payload, forKey: .payload)
        case .practiceAnswer(let payload):
            try container.encode(payload, forKey: .payload)
        }
    }
}

/// Encodes one `/sync/bootstrap` push entry using the shared backend field names.
struct SyncBootstrapEntryEnvelope: Encodable {
    let entry: SyncBootstrapEntry
    let pendingUserAddition: Bool

    enum CodingKeys: String, CodingKey {
        case entityType
        case entityId
        case action
        case payload
        case pendingUserAddition
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.entry.entityType, forKey: .entityType)
        try container.encode(self.entry.entityId, forKey: .entityId)
        try container.encode(self.entry.action, forKey: .action)

        switch self.entry.payload {
        case .reviewDeferral:
            throw LocalStoreError.validation("Review deferrals must be sent through the personal outbox")
        case .card(let payload):
            try container.encode(BootstrapCardPayload(card: payload), forKey: .payload)
            if self.pendingUserAddition {
                try container.encode(true, forKey: .pendingUserAddition)
            }
        case .deck(let payload):
            try container.encode(BootstrapDeckPayload(deck: payload), forKey: .payload)
        case .mediaAsset(let payload):
            try container.encode(BootstrapMediaAssetPayload(mediaAsset: payload), forKey: .payload)
        case .workspaceSchedulerSettings(let payload):
            try container.encode(BootstrapWorkspaceSchedulerSettingsPayload(settings: payload), forKey: .payload)
        }
    }
}

/// Keep this encoder aligned with `apps/backend/src/sync/contracts/input.ts`
/// `cardBootstrapPushPayloadSchema`.
private struct BootstrapCardPayload: Encodable {
    let snapshot: CardSyncPayload
    let clientUpdatedAt: String
    let lastOperationId: String
    let updatedAt: String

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
        case clientUpdatedAt
        case lastOperationId
        case updatedAt
        case deletedAt
    }

    init(card: Card) {
        self.snapshot = CardSyncPayload(card: card)
        self.clientUpdatedAt = card.clientUpdatedAt
        self.lastOperationId = card.lastOperationId
        self.updatedAt = card.updatedAt
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.snapshot.cardId, forKey: .cardId)
        try container.encode(self.snapshot.frontText, forKey: .frontText)
        try container.encode(self.snapshot.backText, forKey: .backText)
        try container.encode(self.snapshot.cardType, forKey: .cardType)
        try container.encode(self.snapshot.metadata, forKey: .metadata)
        try container.encode(self.snapshot.tags, forKey: .tags)
        try container.encodeIfPresent(self.snapshot.status, forKey: .status)
        // TODO(old-mobile-cutoff): Remove legacy effortLevel output during final sync wire-drop cleanup.
        try container.encode(legacySyncFastEffortLevel, forKey: .effortLevel)
        try encodeNullableBootstrapValue(
            canonicalIsoTimestampForSync(cardId: self.snapshot.cardId, dueAt: self.snapshot.dueAt),
            forKey: .dueAt,
            in: &container
        )
        try container.encode(self.snapshot.createdAt, forKey: .createdAt)
        try container.encode(self.snapshot.reps, forKey: .reps)
        try container.encode(self.snapshot.lapses, forKey: .lapses)
        try container.encode(self.snapshot.fsrsCardState, forKey: .fsrsCardState)
        try encodeNullableBootstrapValue(self.snapshot.fsrsStepIndex, forKey: .fsrsStepIndex, in: &container)
        try encodeNullableBootstrapValue(self.snapshot.fsrsStability, forKey: .fsrsStability, in: &container)
        try encodeNullableBootstrapValue(self.snapshot.fsrsDifficulty, forKey: .fsrsDifficulty, in: &container)
        try encodeNullableBootstrapValue(
            self.snapshot.fsrsLastReviewedAt,
            forKey: .fsrsLastReviewedAt,
            in: &container
        )
        try encodeNullableBootstrapValue(
            self.snapshot.fsrsScheduledDays,
            forKey: .fsrsScheduledDays,
            in: &container
        )
        try container.encode(self.clientUpdatedAt, forKey: .clientUpdatedAt)
        try container.encode(self.lastOperationId, forKey: .lastOperationId)
        try container.encode(self.updatedAt, forKey: .updatedAt)
        try encodeNullableBootstrapValue(self.snapshot.deletedAt, forKey: .deletedAt, in: &container)
    }
}

/// Keep this encoder aligned with `apps/backend/src/sync/contracts/input.ts`
/// `deckBootstrapPushPayloadSchema`.
private struct BootstrapDeckPayload: Encodable {
    let snapshot: DeckSyncPayload
    let workspaceId: String
    let clientUpdatedAt: String
    let lastOperationId: String
    let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case deckId
        case workspaceId
        case name
        case filterDefinition
        case createdAt
        case clientUpdatedAt
        case lastOperationId
        case updatedAt
        case deletedAt
    }

    init(deck: Deck) {
        self.snapshot = DeckSyncPayload(deck: deck)
        self.workspaceId = deck.workspaceId
        self.clientUpdatedAt = deck.clientUpdatedAt
        self.lastOperationId = deck.lastOperationId
        self.updatedAt = deck.updatedAt
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.snapshot.deckId, forKey: .deckId)
        try container.encode(self.workspaceId, forKey: .workspaceId)
        try container.encode(self.snapshot.name, forKey: .name)
        try container.encode(
            LegacyDeckFilterDefinitionSyncPayload(filterDefinition: self.snapshot.filterDefinition),
            forKey: .filterDefinition
        )
        try container.encode(self.snapshot.createdAt, forKey: .createdAt)
        try container.encode(self.clientUpdatedAt, forKey: .clientUpdatedAt)
        try container.encode(self.lastOperationId, forKey: .lastOperationId)
        try container.encode(self.updatedAt, forKey: .updatedAt)
        try encodeNullableBootstrapValue(self.snapshot.deletedAt, forKey: .deletedAt, in: &container)
    }
}

private struct BootstrapWorkspaceSchedulerSettingsPayload: Encodable {
    let algorithm: String
    let desiredRetention: Double
    let learningStepsMinutes: [Int]
    let relearningStepsMinutes: [Int]
    let maximumIntervalDays: Int
    let enableFuzz: Bool
    let clientUpdatedAt: String
    let lastOperationId: String
    let updatedAt: String

    init(settings: WorkspaceSchedulerSettings) {
        let snapshot = WorkspaceSchedulerSettingsSyncPayload(settings: settings)
        self.algorithm = snapshot.algorithm
        self.desiredRetention = snapshot.desiredRetention
        self.learningStepsMinutes = snapshot.learningStepsMinutes
        self.relearningStepsMinutes = snapshot.relearningStepsMinutes
        self.maximumIntervalDays = snapshot.maximumIntervalDays
        self.enableFuzz = snapshot.enableFuzz
        self.clientUpdatedAt = settings.clientUpdatedAt
        self.lastOperationId = settings.lastOperationId
        self.updatedAt = settings.updatedAt
    }
}

private struct BootstrapMediaAssetPayload: Encodable {
    let snapshot: MediaAssetSyncPayload
    let clientUpdatedAt: String
    let lastOperationId: String
    let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case mediaAssetId
        case workspaceId
        case mimeType
        case sizeBytes
        case sha256
        case sourceUrl
        case createdAt
        case clientUpdatedAt
        case lastOperationId
        case updatedAt
        case deletedAt
    }

    init(mediaAsset: MediaAsset) {
        self.snapshot = MediaAssetSyncPayload(mediaAsset: mediaAsset)
        self.clientUpdatedAt = mediaAsset.clientUpdatedAt
        self.lastOperationId = mediaAsset.lastOperationId
        self.updatedAt = mediaAsset.updatedAt
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.snapshot.mediaAssetId, forKey: .mediaAssetId)
        try container.encode(self.snapshot.workspaceId, forKey: .workspaceId)
        try container.encode(self.snapshot.mimeType, forKey: .mimeType)
        try container.encode(self.snapshot.sizeBytes, forKey: .sizeBytes)
        try container.encode(self.snapshot.sha256, forKey: .sha256)
        try encodeNullableBootstrapValue(self.snapshot.sourceUrl, forKey: .sourceUrl, in: &container)
        try container.encode(self.snapshot.createdAt, forKey: .createdAt)
        try container.encode(self.clientUpdatedAt, forKey: .clientUpdatedAt)
        try container.encode(self.lastOperationId, forKey: .lastOperationId)
        try container.encode(self.updatedAt, forKey: .updatedAt)
        try encodeNullableBootstrapValue(self.snapshot.deletedAt, forKey: .deletedAt, in: &container)
    }
}

struct RemoteCardChangePayload: Decodable {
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
    let fsrsCardState: FsrsCardState
    let fsrsStepIndex: Int?
    let fsrsStability: Double?
    let fsrsDifficulty: Double?
    let fsrsLastReviewedAt: String?
    let fsrsScheduledDays: Int?
    let clientUpdatedAt: String
    let lastModifiedByReplicaId: String
    let lastOperationId: String
    let updatedAt: String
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
        case clientUpdatedAt
        case lastModifiedByReplicaId
        case lastOperationId
        case updatedAt
        case deletedAt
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
        let decodedDueAt = try container.decodeIfPresent(String.self, forKey: .dueAt)
        if let decodedDueAt, parseStrictIsoTimestampEpochMillis(value: decodedDueAt) == nil {
            throw DecodingError.dataCorruptedError(
                forKey: .dueAt,
                in: container,
                debugDescription: "Remote card dueAt must be a strict UTC ISO timestamp"
            )
        }
        self.dueAt = decodedDueAt
        self.createdAt = createdAt
        self.reps = try container.decode(Int.self, forKey: .reps)
        self.lapses = try container.decode(Int.self, forKey: .lapses)
        self.fsrsCardState = try container.decode(FsrsCardState.self, forKey: .fsrsCardState)
        self.fsrsStepIndex = try container.decodeIfPresent(Int.self, forKey: .fsrsStepIndex)
        self.fsrsStability = try container.decodeIfPresent(Double.self, forKey: .fsrsStability)
        self.fsrsDifficulty = try container.decodeIfPresent(Double.self, forKey: .fsrsDifficulty)
        self.fsrsLastReviewedAt = try container.decodeIfPresent(String.self, forKey: .fsrsLastReviewedAt)
        self.fsrsScheduledDays = try container.decodeIfPresent(Int.self, forKey: .fsrsScheduledDays)
        self.clientUpdatedAt = try container.decode(String.self, forKey: .clientUpdatedAt)
        self.lastModifiedByReplicaId = try container.decode(String.self, forKey: .lastModifiedByReplicaId)
        self.lastOperationId = try container.decode(String.self, forKey: .lastOperationId)
        self.updatedAt = try container.decode(String.self, forKey: .updatedAt)
        self.deletedAt = try container.decodeIfPresent(String.self, forKey: .deletedAt)
    }
}

struct RemoteDeckChangePayload: Decodable {
    let deckId: String
    let name: String
    let filterDefinition: DeckFilterDefinition
    let createdAt: String
    let clientUpdatedAt: String
    let lastModifiedByReplicaId: String
    let lastOperationId: String
    let updatedAt: String
    let deletedAt: String?
}

struct RemoteWorkspaceSchedulerSettingsChangePayload: Decodable {
    let algorithm: String
    let desiredRetention: Double
    let learningStepsMinutes: [Int]
    let relearningStepsMinutes: [Int]
    let maximumIntervalDays: Int
    let enableFuzz: Bool
    let clientUpdatedAt: String
    let lastModifiedByReplicaId: String
    let lastOperationId: String
    let updatedAt: String
}

struct RemoteReviewEventChangePayload: Decodable {
    let reviewEventId: String
    let cardId: String
    let replicaId: String
    let clientEventId: String
    let rating: ReviewRating
    let reviewedAtClient: String
    let reviewedTimeZone: String?
    let reviewedAtServer: String
}

struct RemoteMediaAssetChangePayload: Decodable {
    let mediaAssetId: String
    let workspaceId: String
    let mimeType: String
    let sizeBytes: Int64
    let sha256: String
    let sourceUrl: String?
    let createdAt: String
    let clientUpdatedAt: String
    let lastModifiedByReplicaId: String
    let lastOperationId: String
    let updatedAt: String
    let deletedAt: String?
}

struct RemoteReviewDeferralChangePayload: Decodable, Hashable {
    let deferralId: String
    let workspaceId: String
    let cardId: String
    let deferredUntilMillis: Int64?
    let fsrsLastReviewedAtMillis: Int64?
    let maintenanceRevision: Int64
    let clientUpdatedAtMillis: Int64
    let lastModifiedByReplicaId: String
    let lastOperationId: String
    let deletedAtMillis: Int64?

    private enum CodingKeys: String, CodingKey {
        case deferralId, workspaceId, cardId, deferredUntil, fsrsLastReviewedAt, maintenanceRevision
        case clientUpdatedAt, lastModifiedByReplicaId, lastOperationId, updatedAt, deletedAt
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        func millis(_ value: String) throws -> Int64 {
            guard let instant = parseStrictIsoTimestampEpochMillis(value: value) else {
                throw LocalStoreError.validation("Expected a UTC timestamp in review_deferral, got \(value)")
            }
            return instant
        }
        self.deferralId = try container.decode(String.self, forKey: .deferralId)
        self.workspaceId = try container.decode(String.self, forKey: .workspaceId)
        self.cardId = try container.decode(String.self, forKey: .cardId)
        self.deferredUntilMillis = try container.decode(String?.self, forKey: .deferredUntil).map(millis)
        self.fsrsLastReviewedAtMillis = try container.decode(String?.self, forKey: .fsrsLastReviewedAt).map(millis)
        self.maintenanceRevision = try container.decode(Int64.self, forKey: .maintenanceRevision)
        self.clientUpdatedAtMillis = try millis(container.decode(String.self, forKey: .clientUpdatedAt))
        self.lastModifiedByReplicaId = try container.decode(String.self, forKey: .lastModifiedByReplicaId)
        self.lastOperationId = try container.decode(String.self, forKey: .lastOperationId)
        _ = try millis(container.decode(String.self, forKey: .updatedAt))
        self.deletedAtMillis = try container.decode(String?.self, forKey: .deletedAt).map(millis)
        guard !self.deferralId.isEmpty, !self.cardId.isEmpty, !self.lastModifiedByReplicaId.isEmpty,
              !self.lastOperationId.isEmpty, (0...9_007_199_254_740_991).contains(self.maintenanceRevision),
              (self.deferredUntilMillis == nil) == (self.deletedAtMillis != nil) else {
            throw LocalStoreError.validation("Invalid review_deferral for card \(self.cardId)")
        }
    }
}

enum RemoteSyncBootstrapEntryPayload {
    case reviewDeferral(RemoteReviewDeferralChangePayload)
    case card(RemoteCardChangePayload)
    case deck(RemoteDeckChangePayload)
    case mediaAsset(RemoteMediaAssetChangePayload)
    case workspaceSchedulerSettings(RemoteWorkspaceSchedulerSettingsChangePayload)
}

struct RemoteSyncBootstrapEntryEnvelope: Decodable {
    let entityType: SyncEntityType
    let entityId: String
    let action: SyncAction
    let payload: RemoteSyncBootstrapEntryPayload

    enum CodingKeys: String, CodingKey {
        case entityType
        case entityId
        case action
        case payload
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.entityType = try container.decode(SyncEntityType.self, forKey: .entityType)
        self.entityId = try container.decode(String.self, forKey: .entityId)
        self.action = try container.decode(SyncAction.self, forKey: .action)

        switch self.entityType {
        case .card:
            self.payload = .card(try container.decode(RemoteCardChangePayload.self, forKey: .payload))
        case .deck:
            self.payload = .deck(try container.decode(RemoteDeckChangePayload.self, forKey: .payload))
        case .mediaAsset:
            self.payload = .mediaAsset(try container.decode(RemoteMediaAssetChangePayload.self, forKey: .payload))
        case .workspaceSchedulerSettings:
            self.payload = .workspaceSchedulerSettings(
                try container.decode(RemoteWorkspaceSchedulerSettingsChangePayload.self, forKey: .payload)
            )
        case .reviewDeferral:
            self.payload = .reviewDeferral(try container.decode(RemoteReviewDeferralChangePayload.self, forKey: .payload))
        case .reviewEvent, .practiceAnswer, .studyAction, .studyUndo:
            throw LocalStoreError.validation("Hot-state sync payload unexpectedly contained \(self.entityType.rawValue)")
        }
    }
}

struct RemoteSyncChangeEnvelope: Decodable {
    let changeId: Int64
    let entityType: SyncEntityType
    let entityId: String
    let action: SyncAction
    let payload: RemoteSyncBootstrapEntryPayload

    enum CodingKeys: String, CodingKey {
        case changeId
        case entityType
        case entityId
        case action
        case payload
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.changeId = try container.decode(Int64.self, forKey: .changeId)
        self.entityType = try container.decode(SyncEntityType.self, forKey: .entityType)
        self.entityId = try container.decode(String.self, forKey: .entityId)
        self.action = try container.decode(SyncAction.self, forKey: .action)

        switch self.entityType {
        case .card:
            self.payload = .card(try container.decode(RemoteCardChangePayload.self, forKey: .payload))
        case .deck:
            self.payload = .deck(try container.decode(RemoteDeckChangePayload.self, forKey: .payload))
        case .mediaAsset:
            self.payload = .mediaAsset(try container.decode(RemoteMediaAssetChangePayload.self, forKey: .payload))
        case .workspaceSchedulerSettings:
            self.payload = .workspaceSchedulerSettings(
                try container.decode(RemoteWorkspaceSchedulerSettingsChangePayload.self, forKey: .payload)
            )
        case .reviewDeferral:
            self.payload = .reviewDeferral(try container.decode(RemoteReviewDeferralChangePayload.self, forKey: .payload))
        case .reviewEvent, .practiceAnswer, .studyAction, .studyUndo:
            throw LocalStoreError.validation("Hot-state sync payload unexpectedly contained \(self.entityType.rawValue)")
        }
    }
}

/// Decodes `/sync/pull` responses shaped by `apps/backend/src/sync/contracts/types.ts`, plus the
/// `entitlement` field `apps/backend/src/routes/sync/index.ts` adds.
struct RemotePullResponseEnvelope: Decodable {
    let study: StudyPullPage?
    let changes: [RemoteSyncChangeEnvelope]
    let nextHotChangeId: Int64
    let hasMore: Bool
    let reviewDeferralsIncluded: Bool?
    /// Nil when the backend omitted the field. A malformed object is kept as its decoding error
    /// instead of failing the pull, because billing data must never cost a person their sync
    /// (docs/premium-entitlements.md, "What a client receives").
    let entitlement: Result<CloudEntitlement, Error>?

    enum CodingKeys: String, CodingKey {
        case changes, study
        case nextHotChangeId
        case hasMore
        case reviewDeferralsIncluded
        case entitlement
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.study = try container.decodeIfPresent(StudyPullPage.self, forKey: .study)
        self.changes = try container.decode([RemoteSyncChangeEnvelope].self, forKey: .changes)
        self.nextHotChangeId = try container.decode(Int64.self, forKey: .nextHotChangeId)
        self.hasMore = try container.decode(Bool.self, forKey: .hasMore)
        self.reviewDeferralsIncluded = try container.decodeIfPresent(Bool.self, forKey: .reviewDeferralsIncluded)

        guard container.contains(.entitlement) else {
            self.entitlement = nil
            return
        }
        do {
            self.entitlement = .success(try container.decode(CloudEntitlement.self, forKey: .entitlement))
        } catch {
            self.entitlement = .failure(error)
        }
    }
}

let premiumTierRank: Int = 20

/// Keep aligned with `EntitlementWire` in `apps/backend/src/billing/snapshot.ts`. `limits` is not
/// read by this client yet. Encoding writes the wire shape back, so the cached copy decodes through
/// the same validation.
struct CloudEntitlement: Codable, Hashable, Sendable {
    let tier: String
    let tierRank: Int
    let tierDisplayName: String
    let ownsStyles: Bool?
    let hasPremiumAi: Bool?
    let status: CloudEntitlementStatus
    /// Read after `status`, because a nil means something different under each status
    /// (docs/premium-entitlements.md, "What a client receives").
    let until: Date?
    let isTrial: Bool
    let willRenew: Bool

    var hasStyleAccess: Bool { self.tierRank >= premiumTierRank }

    enum CodingKeys: String, CodingKey {
        case tier
        case tierRank
        case tierDisplayName
        case ownsStyles
        case hasPremiumAi
        case status
        case until
        case isTrial
        case willRenew
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.tier = try container.decode(String.self, forKey: .tier)
        self.tierRank = try container.decode(Int.self, forKey: .tierRank)
        self.tierDisplayName = try container.decode(String.self, forKey: .tierDisplayName)
        self.ownsStyles = try container.decodeIfPresent(Bool.self, forKey: .ownsStyles)
        self.hasPremiumAi = try container.decodeIfPresent(Bool.self, forKey: .hasPremiumAi)
        self.status = try container.decode(CloudEntitlementStatus.self, forKey: .status)
        if let rawUntil = try container.decode(String?.self, forKey: .until) {
            guard let until = parseStrictIsoTimestamp(value: rawUntil) else {
                throw DecodingError.dataCorruptedError(
                    forKey: .until,
                    in: container,
                    debugDescription: "Entitlement until must be an ISO 8601 UTC timestamp or null, got \(rawUntil)"
                )
            }
            self.until = until
        } else {
            self.until = nil
        }
        self.isTrial = try container.decode(Bool.self, forKey: .isTrial)
        self.willRenew = try container.decode(Bool.self, forKey: .willRenew)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.tier, forKey: .tier)
        try container.encode(self.tierRank, forKey: .tierRank)
        try container.encode(self.tierDisplayName, forKey: .tierDisplayName)
        try container.encodeIfPresent(self.ownsStyles, forKey: .ownsStyles)
        try container.encodeIfPresent(self.hasPremiumAi, forKey: .hasPremiumAi)
        try container.encode(self.status, forKey: .status)
        try container.encode(self.until.map { until in formatIsoTimestamp(date: until) }, forKey: .until)
        try container.encode(self.isTrial, forKey: .isTrial)
        try container.encode(self.willRenew, forKey: .willRenew)
    }
}

enum CloudEntitlementStatus: String, Codable, Hashable, Sendable {
    case noEntitlement = "none"
    case active = "active"
    case inGrace = "in_grace"
}

/// Decodes `/sync/bootstrap` pull responses shaped by `apps/backend/src/sync/contracts/types.ts`.
struct RemoteBootstrapPullResponseEnvelope: Decodable {
    let entries: [RemoteSyncBootstrapEntryEnvelope]
    let reviewDeferralsIncluded: Bool?
    let nextCursor: String?
    let hasMore: Bool
    let bootstrapHotChangeId: Int64
    let remoteIsEmpty: Bool
}

/// Decodes `/sync/bootstrap` push responses shaped by `apps/backend/src/sync/contracts/types.ts`.
struct RemoteBootstrapPushResponseEnvelope: Decodable {
    let appliedEntriesCount: Int
    let bootstrapHotChangeId: Int64?
}

/// Decodes `/sync/review-history/pull` responses shaped by `apps/backend/src/sync/contracts/types.ts`.
struct RemoteReviewHistoryPullResponseEnvelope: Decodable {
    let reviewEvents: [RemoteReviewEventEnvelope]
    let nextReviewSequenceId: Int64
    let hasMore: Bool
    let practice: RemotePracticeHistoryPage?

    private enum CodingKeys: String, CodingKey {
        case reviewEvents, nextReviewSequenceId, hasMore
        case practiceAnswers, nextPracticeSequenceId, practiceHasMore
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.reviewEvents = try fields.decode([RemoteReviewEventEnvelope].self, forKey: .reviewEvents)
        self.nextReviewSequenceId = try fields.decode(Int64.self, forKey: .nextReviewSequenceId)
        self.hasMore = try fields.decode(Bool.self, forKey: .hasMore)
        // A legacy host omits the entire stream. A partial response cannot establish a checkpoint.
        if fields.contains(.practiceAnswers) || fields.contains(.nextPracticeSequenceId) || fields.contains(.practiceHasMore) {
            self.practice = try RemotePracticeHistoryPage(from: decoder)
        } else {
            self.practice = nil
        }
    }
}

struct RemotePracticeHistoryPage: Decodable {
    let practiceAnswers: [RemotePracticeAnswerEnvelope]
    let nextPracticeSequenceId: Int64
    let practiceHasMore: Bool
}

struct RemotePracticeAnswerEnvelope: Decodable {
    let attemptId: UUID
    let workspaceId: String
    let cardId: UUID
    let sessionId: UUID
    let rating: ReviewRating
    let answeredAtClient: String
    let timeZone: String
    let localDate: String
    let delaySeconds: Int
    let shownEarly: Bool
    let answeredAtServer: String
    let practiceSequenceId: Int64
}

/// Decodes `/sync/review-history/import` responses shaped by `apps/backend/src/sync/contracts/types.ts`.
struct RemoteReviewHistoryImportResponseEnvelope: Decodable {
    let importedCount: Int
    let duplicateCount: Int
    let nextReviewSequenceId: Int64?
}

struct MediaAssetDownloadURLResponse: Decodable, Hashable, Sendable {
    let mediaAsset: MediaAsset
    let download: MediaAssetDownloadURL
}

struct MediaAssetDownloadURL: Decodable, Hashable, Sendable {
    let method: String
    let url: String
    let expiresAt: String
}

/// Wire contract for `POST /workspaces/{workspaceId}/media-assets/upload-sessions`.
struct MediaAssetUploadSessionCreateRequest: Encodable, Hashable, Sendable {
    let mediaAssetId: String
    let mimeType: String
    let sizeBytes: Int64
    let sha256: String
    let partSizeBytes: Int64
    let partCount: Int
    let sourceUrl: String?
    let createdAt: String
    let clientUpdatedAt: String
    let lastModifiedByReplicaId: String
    let lastOperationId: String
}

enum MediaAssetUploadSessionCreateStatus: String, Codable, Hashable, Sendable {
    case alreadyAvailable = "already_available"
    case uploadRequired = "upload_required"
}

struct MediaAssetUploadSessionMetadata: Decodable, Hashable, Sendable {
    let sessionId: String
    let expiresAt: String
    let partSizeBytes: Int64
    let partCount: Int
}

struct MediaAssetUploadSessionCreateResponse: Decodable, Hashable, Sendable {
    let workspaceId: String
    let mediaAssetId: String
    let status: MediaAssetUploadSessionCreateStatus
    let mediaAsset: MediaAsset?
    let uploadSession: MediaAssetUploadSessionMetadata?

    enum CodingKeys: String, CodingKey {
        case workspaceId
        case mediaAssetId
        case status
        case mediaAsset
        case uploadSession
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.workspaceId = try container.decode(String.self, forKey: .workspaceId)
        self.mediaAssetId = try container.decode(String.self, forKey: .mediaAssetId)
        self.status = try container.decode(MediaAssetUploadSessionCreateStatus.self, forKey: .status)
        self.mediaAsset = try container.decode(MediaAsset?.self, forKey: .mediaAsset)
        self.uploadSession = try container.decode(MediaAssetUploadSessionMetadata?.self, forKey: .uploadSession)

        switch self.status {
        case .alreadyAvailable:
            guard self.mediaAsset != nil, self.uploadSession == nil else {
                throw DecodingError.dataCorruptedError(
                    forKey: .status,
                    in: container,
                    debugDescription: "already_available upload session responses require mediaAsset and null uploadSession"
                )
            }
        case .uploadRequired:
            guard self.mediaAsset == nil, self.uploadSession != nil else {
                throw DecodingError.dataCorruptedError(
                    forKey: .status,
                    in: container,
                    debugDescription: "upload_required upload session responses require null mediaAsset and uploadSession"
                )
            }
        }
    }
}

struct MediaAssetUploadPartURLRequestPart: Encodable, Hashable, Sendable {
    let partNumber: Int
    let sha256: String
}

/// Wire contract for `POST /workspaces/{workspaceId}/media-assets/upload-sessions/{sessionId}/parts`.
struct MediaAssetUploadPartURLsRequest: Encodable, Hashable, Sendable {
    let parts: [MediaAssetUploadPartURLRequestPart]
}

struct MediaAssetUploadPartURL: Decodable, Sendable {
    let partNumber: Int
    let method: String
    let url: String
    let expiresAt: String
    let headers: [String: String]

    enum CodingKeys: String, CodingKey {
        case partNumber
        case method
        case url
        case expiresAt
        case headers
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.partNumber = try container.decode(Int.self, forKey: .partNumber)
        self.method = try container.decode(String.self, forKey: .method)
        guard self.method == "PUT" else {
            throw DecodingError.dataCorruptedError(
                forKey: .method,
                in: container,
                debugDescription: "Media asset upload part URLs must use PUT"
            )
        }
        self.url = try container.decode(String.self, forKey: .url)
        self.expiresAt = try container.decode(String.self, forKey: .expiresAt)
        self.headers = try container.decode([String: String].self, forKey: .headers)
    }
}

struct MediaAssetUploadPartURLsResponse: Decodable, Sendable {
    let sessionId: String
    let partUrls: [MediaAssetUploadPartURL]
}

struct CompletedMediaAssetUploadPart: Encodable, Hashable, Sendable {
    let partNumber: Int
    let eTag: String
    let sha256: String
}

/// Wire contract for `POST /workspaces/{workspaceId}/media-assets/upload-sessions/{sessionId}/complete`.
struct MediaAssetUploadSessionCompleteRequest: Encodable, Hashable, Sendable {
    let parts: [CompletedMediaAssetUploadPart]
}

struct MediaAssetUploadSessionCompleteResponse: Decodable, Hashable, Sendable {
    let mediaAsset: MediaAsset
    let applied: Bool
}

struct MediaAssetUploadSessionAbortResponse: Decodable, Hashable, Sendable {
    let sessionId: String
    let abortedAt: String
}

/// Pulled review events are already stamped by the backend with immutable
/// workspace replica ids. The client must not invent or mutate these ids.
struct RemoteReviewEventEnvelope: Decodable {
    let reviewEventId: String
    let workspaceId: String
    let cardId: String
    let replicaId: String
    let clientEventId: String
    let rating: ReviewRating
    let reviewedAtClient: String
    let reviewedTimeZone: String?
    let reviewedAtServer: String
}
