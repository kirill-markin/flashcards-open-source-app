import Foundation

// Backend validates this exact destructive-action phrase; do not localize it.
let workspaceResetProgressConfirmationText: String = "reset all progress for all cards in this workspace"

enum CloudAccountState: String, CaseIterable, Codable, Hashable, Identifiable, Sendable {
    case disconnected
    case linkingReady = "linking-ready"
    case guest
    case linked

    var id: String {
        rawValue
    }

    var title: String {
        switch self {
        case .disconnected:
            return String(
                localized: "cloud_account_state.disconnected.title",
                table: "Foundation",
                comment: "Cloud account state title for disconnected"
            )
        case .linkingReady:
            return String(
                localized: "cloud_account_state.linking_ready.title",
                table: "Foundation",
                comment: "Cloud account state title for linking ready"
            )
        case .guest:
            return String(
                localized: "cloud_account_state.guest.title",
                table: "Foundation",
                comment: "Cloud account state title for guest"
            )
        case .linked:
            return String(
                localized: "cloud_account_state.linked.title",
                table: "Foundation",
                comment: "Cloud account state title for linked"
            )
        }
    }
}

enum CloudAuthorization: Hashable, Sendable {
    case bearer(String)
    case guest(String)

    var headerValue: String {
        switch self {
        case .bearer(let token):
            return "Bearer \(token)"
        case .guest(let token):
            return "Guest \(token)"
        }
    }

    var isGuest: Bool {
        switch self {
        case .guest:
            return true
        case .bearer:
            return false
        }
    }
}

struct FirstCardAdditionOnboardingPreferences: Codable, Hashable, Sendable {
    let completed: Bool?
    let resetAt: String?
    let includesResetAt: Bool

    init(completed: Bool?, resetAt: String?, includesResetAt: Bool) {
        self.completed = completed
        self.resetAt = resetAt
        self.includesResetAt = includesResetAt
    }

    private enum CodingKeys: String, CodingKey {
        case completed = "firstCardAdditionOnboardingCompleted"
        case resetAt = "firstCardAdditionOnboardingResetAt"
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        let resetAt = try fields.decodeIfPresent(String.self, forKey: .resetAt)
        if let resetAt, cardAdditionTimestampMicros(resetAt) == nil {
            throw DecodingError.dataCorruptedError(
                forKey: .resetAt, in: fields, debugDescription: "Invalid first card addition reset timestamp"
            )
        }
        let includesResetAt = fields.contains(.resetAt)
        let completed = includesResetAt
            ? try fields.decode(Bool.self, forKey: .completed)
            : try fields.decodeIfPresent(Bool.self, forKey: .completed)
        self.init(completed: completed, resetAt: resetAt, includesResetAt: includesResetAt)
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encodeIfPresent(self.completed, forKey: .completed)
        if self.includesResetAt {
            try fields.encode(self.resetAt, forKey: .resetAt)
        }
    }

    static let legacy = Self(completed: nil, resetAt: nil, includesResetAt: false)
}

enum ReviewTimingDelay: String, CodingKey, Codable, CaseIterable, Sendable {
    case reviewLaterDelaySeconds
    case practiceAgainSeconds
    case practiceHardSeconds
    case practiceGoodSeconds
    case practiceEasySeconds
    case practiceLaterSeconds

    var keyPath: WritableKeyPath<ReviewTimingPreferences, Int> {
        switch self {
        case .reviewLaterDelaySeconds: \.reviewLaterDelaySeconds
        case .practiceAgainSeconds: \.practiceAgainSeconds
        case .practiceHardSeconds: \.practiceHardSeconds
        case .practiceGoodSeconds: \.practiceGoodSeconds
        case .practiceEasySeconds: \.practiceEasySeconds
        case .practiceLaterSeconds: \.practiceLaterSeconds
        }
    }

    func validate(seconds: Int) throws {
        guard ReviewTimingPreferences.validSeconds.contains(seconds) else {
            throw LocalStoreError.validation("\(self.rawValue) must be between 1 and \(Int32.max) whole seconds")
        }
    }
}

struct ReviewTimingPreferences: Codable, Hashable, Sendable {
    static let validSeconds = 1...Int(Int32.max)

    var reviewLaterEnabled = true
    var reviewLaterDelaySeconds = 7200
    var practiceAgainSeconds = 60
    var practiceHardSeconds = 600
    var practiceGoodSeconds = 900
    var practiceEasySeconds = 1200
    var practiceLaterSeconds = 1500

    init() {}

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        if fields.contains(.reviewLaterEnabled) {
            self.reviewLaterEnabled = try fields.decode(Bool.self, forKey: .reviewLaterEnabled)
        }
        let delays = try decoder.container(keyedBy: ReviewTimingDelay.self)
        for delay in ReviewTimingDelay.allCases where delays.contains(delay) {
            let seconds = try delays.decode(Int.self, forKey: delay)
            try delay.validate(seconds: seconds)
            self[keyPath: delay.keyPath] = seconds
        }
    }
}

struct AccountStyleSnapshotTimes: Sendable {
    var theme: ContinuousClock.Instant?
    var accentColor: ContinuousClock.Instant?
    var accentTextColor: ContinuousClock.Instant?
    var reviewAnimations: ContinuousClock.Instant?
    var aiChatSuggestions: ContinuousClock.Instant?
}

struct AccountPreferences: Codable, Hashable, Sendable {
    var reviewReactionAnimationsEnabled: Bool
    var aiChatSuggestionsEnabled: Bool
    var reviewTiming = ReviewTimingPreferences()
    /// What this identity's column holds, as the server reports it. Nil is "nobody answered".
    ///
    /// Deliberately not resolved to an effective on/off here: the value that decides whether this
    /// install records anything is `FlashcardsStore.isProductAnalyticsEnabled`, which reads the answer
    /// stored on this device and is forced off in a UI-test launch. Reading a switch state off this
    /// snapshot would bypass both.
    let productAnalyticsEnabled: Bool?
    var accentColor: AccountAccentColor
    var accentTextColor: AccountAccentTextColor
    var theme: AccountTheme
    var followSystemAppearance: Bool
    let firstReviewOnboardingCompleted: Bool?
    let firstCardAdditionOnboarding: FirstCardAdditionOnboardingPreferences
    var firstReviewOnboardingSnapshotGeneration: String?
    var firstCardAdditionOnboardingSnapshot: FirstCardAdditionOnboardingSnapshot?
    var reviewTimingRequestStartedAt: ContinuousClock.Instant?
    var reviewTimingAcknowledgement: (receivedAt: ContinuousClock.Instant, enabled: Bool?, delays: [ReviewTimingDelay: Int])?
    var styleSnapshotTimes = AccountStyleSnapshotTimes()

    // A concurrent /me can still see the pre-write value until the PATCH is acknowledged.
    mutating func recordSnapshotTimes(requestedAt: ContinuousClock.Instant, patch: AccountPreferencesPatchRequest?) {
        self.reviewTimingRequestStartedAt = requestedAt
        let receivedAt = ContinuousClock.Instant.now
        self.styleSnapshotTimes = AccountStyleSnapshotTimes(
            theme: patch?.theme != nil || patch?.followSystemAppearance != nil ? receivedAt : requestedAt,
            accentColor: patch?.accentColor != nil ? receivedAt : requestedAt,
            accentTextColor: patch?.accentTextColor != nil ? receivedAt : requestedAt,
            reviewAnimations: patch?.reviewReactionAnimationsEnabled != nil ? receivedAt : requestedAt,
            aiChatSuggestions: patch?.aiChatSuggestionsEnabled != nil ? receivedAt : requestedAt
        )
    }

    // Guest-upgrade checkpoints compare only persisted values, excluding request-local snapshots and clocks.
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.reviewReactionAnimationsEnabled == rhs.reviewReactionAnimationsEnabled
            && lhs.aiChatSuggestionsEnabled == rhs.aiChatSuggestionsEnabled
            && lhs.reviewTiming == rhs.reviewTiming
            && lhs.productAnalyticsEnabled == rhs.productAnalyticsEnabled
            && lhs.accentColor == rhs.accentColor
            && lhs.accentTextColor == rhs.accentTextColor
            && lhs.theme == rhs.theme
            && lhs.followSystemAppearance == rhs.followSystemAppearance
            && lhs.firstReviewOnboardingCompleted == rhs.firstReviewOnboardingCompleted
            && lhs.firstCardAdditionOnboarding == rhs.firstCardAdditionOnboarding
            && lhs.firstReviewOnboardingSnapshotGeneration == rhs.firstReviewOnboardingSnapshotGeneration
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(self.reviewReactionAnimationsEnabled)
        hasher.combine(self.aiChatSuggestionsEnabled)
        hasher.combine(self.reviewTiming)
        hasher.combine(self.productAnalyticsEnabled)
        hasher.combine(self.accentColor)
        hasher.combine(self.accentTextColor)
        hasher.combine(self.theme)
        hasher.combine(self.followSystemAppearance)
        hasher.combine(self.firstReviewOnboardingCompleted)
        hasher.combine(self.firstCardAdditionOnboarding)
        hasher.combine(self.firstReviewOnboardingSnapshotGeneration)
    }

    init(
        reviewReactionAnimationsEnabled: Bool, aiChatSuggestionsEnabled: Bool, productAnalyticsEnabled: Bool?,
        accentColor: AccountAccentColor, accentTextColor: AccountAccentTextColor,
        theme: AccountTheme, followSystemAppearance: Bool, firstReviewOnboardingCompleted: Bool?,
        firstCardAdditionOnboarding: FirstCardAdditionOnboardingPreferences
    ) {
        self.reviewReactionAnimationsEnabled = reviewReactionAnimationsEnabled
        self.aiChatSuggestionsEnabled = aiChatSuggestionsEnabled
        self.productAnalyticsEnabled = productAnalyticsEnabled
        self.accentColor = accentColor
        self.accentTextColor = accentTextColor
        self.theme = theme
        self.followSystemAppearance = followSystemAppearance
        self.firstReviewOnboardingCompleted = firstReviewOnboardingCompleted
        self.firstCardAdditionOnboarding = firstCardAdditionOnboarding
        self.firstReviewOnboardingSnapshotGeneration = nil
        self.firstCardAdditionOnboardingSnapshot = nil
    }

    private enum CodingKeys: String, CodingKey {
        case reviewReactionAnimationsEnabled, aiChatSuggestionsEnabled, productAnalyticsEnabled
        case accentColor, accentTextColor, theme, followSystemAppearance
        case firstReviewOnboardingCompleted, firstReviewOnboardingSnapshotGeneration
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.reviewTiming = try ReviewTimingPreferences(from: decoder)
        self.reviewReactionAnimationsEnabled = try container.decode(Bool.self, forKey: .reviewReactionAnimationsEnabled)
        self.aiChatSuggestionsEnabled = try container.decode(Bool.self, forKey: .aiChatSuggestionsEnabled)
        self.productAnalyticsEnabled = try container.decodeIfPresent(Bool.self, forKey: .productAnalyticsEnabled)
        self.firstReviewOnboardingCompleted = try container.decode(Bool.self, forKey: .firstReviewOnboardingCompleted)
        self.firstCardAdditionOnboarding = try FirstCardAdditionOnboardingPreferences(from: decoder)
        self.firstReviewOnboardingSnapshotGeneration = nil
        self.firstCardAdditionOnboardingSnapshot = nil
        self.accentColor = container.contains(.accentColor)
            ? try container.decode(AccountAccentColor.self, forKey: .accentColor)
            : .defaultColor
        self.accentTextColor = container.contains(.accentTextColor)
            ? try container.decode(AccountAccentTextColor.self, forKey: .accentTextColor) : .automatic
        self.theme = try container.decode(AccountTheme.self, forKey: .theme)
        self.followSystemAppearance = try container.decode(Bool.self, forKey: .followSystemAppearance)
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(self.reviewReactionAnimationsEnabled, forKey: .reviewReactionAnimationsEnabled)
        try fields.encode(self.aiChatSuggestionsEnabled, forKey: .aiChatSuggestionsEnabled)
        try fields.encodeIfPresent(self.productAnalyticsEnabled, forKey: .productAnalyticsEnabled)
        try fields.encode(self.accentColor, forKey: .accentColor)
        try fields.encode(self.accentTextColor, forKey: .accentTextColor)
        try fields.encode(self.theme, forKey: .theme)
        try fields.encode(self.followSystemAppearance, forKey: .followSystemAppearance)
        try fields.encodeIfPresent(self.firstReviewOnboardingCompleted, forKey: .firstReviewOnboardingCompleted)
        try fields.encodeIfPresent(self.firstReviewOnboardingSnapshotGeneration, forKey: .firstReviewOnboardingSnapshotGeneration)
        try self.firstCardAdditionOnboarding.encode(to: encoder)
        try self.reviewTiming.encode(to: encoder)
    }
}

struct LegacyCachedAccountPreferences: Decodable {
    var preferences: AccountPreferences

    private enum CodingKeys: String, CodingKey {
        case reviewReactionAnimationsEnabled, aiChatSuggestionsEnabled, productAnalyticsEnabled
        case accentColor, accentTextColor, theme, followSystemAppearance
        case firstReviewOnboardingCompleted, firstReviewOnboardingSnapshotGeneration
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.preferences = AccountPreferences(
            reviewReactionAnimationsEnabled: try fields.decode(Bool.self, forKey: .reviewReactionAnimationsEnabled),
            aiChatSuggestionsEnabled: try fields.decodeIfPresent(Bool.self, forKey: .aiChatSuggestionsEnabled) ?? true,
            productAnalyticsEnabled: try fields.decodeIfPresent(Bool.self, forKey: .productAnalyticsEnabled),
            accentColor: fields.contains(.accentColor)
                ? try fields.decode(AccountAccentColor.self, forKey: .accentColor) : .defaultColor,
            accentTextColor: fields.contains(.accentTextColor)
                ? try fields.decode(AccountAccentTextColor.self, forKey: .accentTextColor) : .automatic,
            theme: fields.contains(.theme)
                ? try fields.decode(AccountTheme.self, forKey: .theme) : .defaultTheme,
            followSystemAppearance: try fields.decodeIfPresent(Bool.self, forKey: .followSystemAppearance) ?? false,
            firstReviewOnboardingCompleted: fields.contains(.firstReviewOnboardingCompleted)
                ? try fields.decode(Bool.self, forKey: .firstReviewOnboardingCompleted) : nil,
            firstCardAdditionOnboarding: try FirstCardAdditionOnboardingPreferences(from: decoder)
        )
        self.preferences.reviewTiming = try ReviewTimingPreferences(from: decoder)
        self.preferences.firstReviewOnboardingSnapshotGeneration = try fields.decodeIfPresent(
            String.self, forKey: .firstReviewOnboardingSnapshotGeneration
        )
    }
}

func makeDefaultAccountPreferences() -> AccountPreferences {
    AccountPreferences(
        reviewReactionAnimationsEnabled: true, aiChatSuggestionsEnabled: true, productAnalyticsEnabled: nil,
        accentColor: .defaultColor, accentTextColor: .automatic,
        theme: .defaultTheme, followSystemAppearance: false, firstReviewOnboardingCompleted: nil,
        firstCardAdditionOnboarding: .legacy
    )
}

/**
 * Who asked for the analytics value beside it in one PATCH /me/preferences body.
 *
 * `userAction` is the person pressing the control on this device, now, with the control still
 * waiting on the result. `reconciliation` is this device carrying over an answer it has been
 * holding, given at a time nothing in the request records and possibly for another identity.
 *
 * The route refuses a `reconciliation` that would loosen a stored refusal and answers with the
 * stored value instead, so a remembered opt-in cannot revert an opt-out taken since on another
 * device. A `userAction` is always stored, which is what keeps the switch reversible by the control
 * that moved it. A body that names no origin is read as `user_action`, which is what every client
 * sent before the field existed.
 */
enum AnalyticsPreferenceWriteOrigin: String, Encodable, Hashable, Sendable {
    case userAction = "user_action"
    case reconciliation = "reconciliation"
}

/// One PATCH /me/preferences body. A nil field is left out of the JSON and keeps its stored value.
struct AccountPreferencesPatchRequest: Encodable, Hashable, Sendable {
    var firstReviewOnboardingCompleted: Bool?
    var firstCardAdditionOnboardingCompleted: Bool?
    var accentColor: AccountAccentColor?
    var accentTextColor: AccountAccentTextColor?
    var theme: AccountTheme?
    var followSystemAppearance: Bool?
    var reviewReactionAnimationsEnabled: Bool?
    var aiChatSuggestionsEnabled: Bool?
    var legacySuggestionsSource: String?
    var expectedSuggestionsRevision: String?
    var reviewLaterEnabled: Bool?
    var reviewLaterDelaySeconds: Int?
    var practiceAgainSeconds: Int?
    var practiceHardSeconds: Int?
    var practiceGoodSeconds: Int?
    var practiceEasySeconds: Int?
    var practiceLaterSeconds: Int?
    var productAnalyticsEnabled: Bool?
    /// Who asked for `productAnalyticsEnabled`. Named on every push that carries an answer, rather
    /// than left to the route's default, so the one difference between a person's press and a retry
    /// of it is visible at the site that decides which of the two this is.
    var productAnalyticsEnabledOrigin: AnalyticsPreferenceWriteOrigin?
    /// The interface language tag the app displays, the same value analytics sends as `uiLocale`.
    var locale: String?
}

/// Client-safe community profile from GET/PATCH /me/community/profile.
/// The anonymous display name is server-generated; clients never create their own.
struct CommunityPublicProfile: Codable, Hashable, Sendable {
    let publicProfileId: String
    let anonymousDisplayName: String
    let leaderboardParticipationEnabled: Bool
    let linkedAccountRequiredForLeaderboard: Bool
}

struct CommunityProfilePatchRequest: Codable, Hashable, Sendable {
    let leaderboardParticipationEnabled: Bool
}

struct FriendInvitationCreateRequest: Codable, Hashable, Sendable {
    let inviteeDisplayName: String
}

struct FriendInvitationCreateResponse: Codable, Hashable, Sendable {
    let inviteUrl: URL
    let expiresAt: String
}

struct CloudLinkedSession: Hashable, Sendable {
    let userId: String
    let workspaceId: String
    let email: String?
    let configurationMode: CloudServiceConfigurationMode
    let apiBaseUrl: String
    let authorization: CloudAuthorization
    // Carried on the session copy sent to AI so late chat envelopes retain their request context.
    var aiRequestSyncGeneration: UUID? = nil

    var authorizationHeaderValue: String {
        self.authorization.headerValue
    }

    var bearerToken: String {
        switch self.authorization {
        case .bearer(let token):
            return token
        case .guest:
            preconditionFailure("Bearer token is unavailable for guest cloud sessions")
        }
    }
}

struct CloudWorkspaceSummary: Codable, Identifiable, Hashable, Sendable {
    let workspaceId: String
    let name: String
    let createdAt: String
    let isSelected: Bool
    let isVisible: Bool

    init(workspaceId: String, name: String, createdAt: String, isSelected: Bool) {
        self.init(workspaceId: workspaceId, name: name, createdAt: createdAt, isSelected: isSelected, isVisible: true)
    }

    init(workspaceId: String, name: String, createdAt: String, isSelected: Bool, isVisible: Bool) {
        self.workspaceId = workspaceId
        self.name = name
        self.createdAt = createdAt
        self.isSelected = isSelected
        self.isVisible = isVisible
    }

    private enum CodingKeys: String, CodingKey { case workspaceId, name, createdAt, isSelected, isVisible }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            workspaceId: try fields.decode(String.self, forKey: .workspaceId),
            name: try fields.decode(String.self, forKey: .name),
            createdAt: try fields.decode(String.self, forKey: .createdAt),
            isSelected: try fields.decode(Bool.self, forKey: .isSelected),
            isVisible: try fields.decodeIfPresent(Bool.self, forKey: .isVisible) ?? true
        )
    }

    var id: String {
        workspaceId
    }
}

struct CloudWorkspaceDeletePreview: Codable, Hashable, Sendable {
    let workspaceId: String
    let workspaceName: String
    let activeCardCount: Int
    let confirmationText: String
    let isLastAccessibleWorkspace: Bool
}

struct CloudWorkspaceDeleteResult: Codable, Hashable, Sendable {
    let ok: Bool
    let deletedWorkspaceId: String
    let deletedCardsCount: Int
    let workspace: CloudWorkspaceSummary
}

// Keep in sync with the backend workspace reset-progress routes and the other
// client implementations.
struct CloudWorkspaceResetProgressPreview: Codable, Hashable, Sendable {
    let workspaceId: String
    let workspaceName: String
    let cardsToResetCount: Int
    let confirmationText: String

    var id: String {
        self.workspaceId
    }
}

struct CloudWorkspaceResetProgressResult: Codable, Hashable, Sendable {
    let ok: Bool
    let workspaceId: String
    let cardsResetCount: Int
}

struct CloudWorkspaceLinkContext: Hashable, Identifiable, Sendable {
    let userId: String
    let email: String?
    let apiBaseUrl: String
    let credentials: StoredCloudCredentials
    let workspaces: [CloudWorkspaceSummary]
    let preferences: AccountPreferences
    let guestUpgradeMode: CloudGuestUpgradeMode?
    let demoOnlyDestinationWorkspaceId: String?
    let postAuthRecoveryRoute: CloudPostAuthRecoveryRoute

    var id: String {
        userId
    }
}

enum CloudPostAuthRecoveryRoute: Hashable, Sendable {
    case none
    case linkedCredentialRestore
    case guestLocalRecovery
    case pendingGuestUpgradeMissingGuestSessionRecovery
    case pendingGuestUpgradeRecovery
}

struct GuestLocalRecoveryWorkspaceCheckpoint: Codable, Hashable, Sendable {
    let userId: String
    let apiBaseUrl: String
    let configurationMode: CloudServiceConfigurationMode
    let recoveryDetectedAt: String
    let workspace: CloudWorkspaceSummary
}

struct CloudVerifiedAuthContext: Hashable {
    let apiBaseUrl: String
    let credentials: StoredCloudCredentials
}

/// `createNew` is the automatic creation with the caller's default name; `createNewNamed`
/// carries the name typed after an explicit "Create new workspace" tap.
enum CloudWorkspaceLinkSelection: Hashable, Sendable {
    case existing(workspaceId: String)
    case createNew
    case createNewNamed(name: String)
}

enum CloudServiceConfigurationMode: String, Codable, Hashable, Sendable {
    case official
    case custom
}

struct CloudServerOverride: Codable, Hashable, Sendable {
    let customOrigin: String
}

struct CloudServiceConfiguration: Hashable {
    let mode: CloudServiceConfigurationMode
    let customOrigin: String?
    let apiBaseUrl: String
    let authBaseUrl: String
}

struct CloudOtpChallenge: Hashable {
    let email: String
    let csrfToken: String
    let otpSessionToken: String
}

struct StoredCloudCredentials: Codable, Hashable {
    let refreshToken: String
    let idToken: String
    let idTokenExpiresAt: String
}

enum CloudSendCodeResult: Hashable {
    case otpChallenge(CloudOtpChallenge)
    case verifiedCredentials(StoredCloudCredentials)
}

struct StoredGuestCloudSession: Codable, Hashable, Sendable {
    let guestToken: String
    let userId: String
    let workspaceId: String
    let configurationMode: CloudServiceConfigurationMode
    let apiBaseUrl: String
}

struct CustomGuestWorkspacePauseState: Codable, Hashable, Sendable {
    let installationId: String
    let userId: String
    let workspaceId: String
    let apiBaseUrl: String
    let customOrigin: String
    let statusCode: Int
    let backendCode: String
    let requestId: String?
    let backendMessage: String
    let detectedAt: String
}

enum CloudGuestUpgradeMode: String, Codable, Hashable, Sendable {
    case bound
    case mergeRequired = "merge_required"
}

struct CloudGuestUpgradePreparation: Hashable, Sendable {
    let mode: CloudGuestUpgradeMode
    let demoOnlyDestinationWorkspaceId: String?
}

enum CloudGuestUpgradeSelection: Hashable, Sendable {
    case existing(workspaceId: String)
    case discardDemoOnly(workspaceId: String)
    case createNew
    case createNewNamed(name: String)
}

enum CloudCredentialRecoveryReason: String, Codable, Hashable, Sendable {
    case linkedCredentialsMissing = "linked_credentials_missing"
    case linkedWorkspaceUnavailable = "linked_workspace_unavailable"
    case guestSessionMissing = "guest_session_missing"
    case invalidStoredState = "invalid_stored_state"

    var requiresOriginalLinkedIdentity: Bool {
        switch self {
        case .linkedCredentialsMissing, .linkedWorkspaceUnavailable:
            return true
        case .guestSessionMissing, .invalidStoredState:
            return false
        }
    }
}

struct CloudCredentialRecoveryState: Codable, Hashable, Sendable {
    let reason: CloudCredentialRecoveryReason
    let previousCloudState: CloudAccountState
    let installationId: String
    let linkedUserId: String?
    let linkedWorkspaceId: String?
    let activeWorkspaceId: String?
    let linkedEmail: String?
    let configurationMode: CloudServiceConfigurationMode
    let apiBaseUrl: String
    let detectedAt: String

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case reason
        case previousCloudState
        case installationId
        case linkedUserId
        case linkedWorkspaceId
        case activeWorkspaceId
        case linkedEmail
        case configurationMode
        case apiBaseUrl
        case detectedAt
    }

    init(
        reason: CloudCredentialRecoveryReason,
        previousCloudState: CloudAccountState,
        installationId: String,
        linkedUserId: String?,
        linkedWorkspaceId: String?,
        activeWorkspaceId: String?,
        linkedEmail: String?,
        configurationMode: CloudServiceConfigurationMode,
        apiBaseUrl: String,
        detectedAt: String
    ) {
        self.reason = reason
        self.previousCloudState = previousCloudState
        self.installationId = installationId
        self.linkedUserId = linkedUserId
        self.linkedWorkspaceId = linkedWorkspaceId
        self.activeWorkspaceId = activeWorkspaceId
        self.linkedEmail = linkedEmail
        self.configurationMode = configurationMode
        self.apiBaseUrl = apiBaseUrl
        self.detectedAt = detectedAt
    }

    init(from decoder: Decoder) throws {
        let unknownKeyContainer = try decoder.container(keyedBy: CloudCredentialRecoveryUnknownCodingKey.self)
        let allowedKeys = Set(Self.CodingKeys.allCases.map(\.stringValue))
        let unknownKeys = Set(unknownKeyContainer.allKeys.map(\.stringValue)).subtracting(allowedKeys)
        guard unknownKeys.isEmpty else {
            throw DecodingError.dataCorrupted(
                DecodingError.Context(
                    codingPath: decoder.codingPath,
                    debugDescription: "Cloud credential recovery state contains unknown keys: \(unknownKeys.sorted().joined(separator: ", "))"
                )
            )
        }

        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.reason = try container.decode(CloudCredentialRecoveryReason.self, forKey: .reason)
        self.previousCloudState = try container.decode(CloudAccountState.self, forKey: .previousCloudState)
        self.installationId = try container.decode(String.self, forKey: .installationId)
        self.linkedUserId = try container.decodeIfPresent(String.self, forKey: .linkedUserId)
        self.linkedWorkspaceId = try container.decodeIfPresent(String.self, forKey: .linkedWorkspaceId)
        self.activeWorkspaceId = try container.decodeIfPresent(String.self, forKey: .activeWorkspaceId)
        self.linkedEmail = try container.decodeIfPresent(String.self, forKey: .linkedEmail)
        self.configurationMode = try container.decode(CloudServiceConfigurationMode.self, forKey: .configurationMode)
        self.apiBaseUrl = try container.decode(String.self, forKey: .apiBaseUrl)
        self.detectedAt = try container.decode(String.self, forKey: .detectedAt)
    }
}

private struct CloudCredentialRecoveryUnknownCodingKey: CodingKey {
    let stringValue: String
    let intValue: Int?

    init?(stringValue: String) {
        self.stringValue = stringValue
        self.intValue = nil
    }

    init?(intValue: Int) {
        _ = intValue
        return nil
    }
}

struct CloudIdentityToken: Hashable {
    let idToken: String
    let idTokenExpiresAt: String
    let rotatedRefreshToken: String?
}

struct CloudSettings: Codable, Hashable, Sendable {
    let installationId: String
    let cloudState: CloudAccountState
    let linkedUserId: String?
    let linkedWorkspaceId: String?
    let activeWorkspaceId: String?
    let linkedEmail: String?
    let onboardingCompleted: Bool
    let updatedAt: String
}

struct AgentApiKeyConnection: Codable, Hashable, Identifiable, Sendable {
    let connectionId: String
    let label: String
    let createdAt: String
    let lastUsedAt: String?
    let revokedAt: String?

    var id: String {
        self.connectionId
    }
}
