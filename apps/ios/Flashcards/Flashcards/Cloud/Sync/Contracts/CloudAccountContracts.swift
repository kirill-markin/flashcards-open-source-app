/*
 Keep sync wire contracts aligned with:
 - apps/backend/src/sync/contracts/input.ts
 - apps/backend/src/sync/contracts/types.ts
 - apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/cloud/remote/sync/CloudSyncRemoteApi.kt
 */

struct MeResponse: Decodable {
    struct Profile: Decodable {
        let email: String?
    }

    struct Preferences: Decodable {
        let reviewReactionAnimationsEnabled: Bool
        let aiChatSuggestionsEnabled: Bool
        let aiChatSuggestionsRevision: String?
        let reviewTiming: ReviewTimingPreferences
        let productAnalyticsEnabled: Bool?
        let firstReviewOnboardingCompleted: Bool
        let firstCardAdditionOnboarding: FirstCardAdditionOnboardingPreferences
        let accentColor: AccountAccentColor
        let accentTextColor: AccountAccentTextColor
        let theme: AccountTheme
        let followSystemAppearance: Bool

        private enum CodingKeys: String, CodingKey {
            case reviewReactionAnimationsEnabled, aiChatSuggestionsEnabled, productAnalyticsEnabled, firstReviewOnboardingCompleted
            case accentColor, accentTextColor, theme, followSystemAppearance, aiChatSuggestionsRevision
        }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            self.reviewTiming = try ReviewTimingPreferences(from: decoder)
            self.reviewReactionAnimationsEnabled = try fields.decode(Bool.self, forKey: .reviewReactionAnimationsEnabled)
            self.aiChatSuggestionsRevision = try fields.decodeIfPresent(String.self, forKey: .aiChatSuggestionsRevision)
            self.aiChatSuggestionsEnabled = try fields.decode(Bool.self, forKey: .aiChatSuggestionsEnabled)
            self.productAnalyticsEnabled = try fields.decodeIfPresent(Bool.self, forKey: .productAnalyticsEnabled)
            self.firstReviewOnboardingCompleted = try fields.decode(Bool.self, forKey: .firstReviewOnboardingCompleted)
            self.firstCardAdditionOnboarding = try FirstCardAdditionOnboardingPreferences(from: decoder)
            self.accentColor = try fields.decode(AccountAccentColor.self, forKey: .accentColor)
            self.accentTextColor = fields.contains(.accentTextColor)
                ? try fields.decode(AccountAccentTextColor.self, forKey: .accentTextColor) : .automatic
            self.theme = try fields.decode(AccountTheme.self, forKey: .theme)
            self.followSystemAppearance = try fields.decode(Bool.self, forKey: .followSystemAppearance)
        }
    }

    let userId: String
    let canonicalAccountId: String?
    let linkedAccountIds: [String]?
    let selectedWorkspaceId: String?
    let profile: Profile
    let preferences: Preferences
    /// Absent on older backends, which keeps the active config.
    let reviewPrompts: ReviewPromptRemoteConfigJSON?
}

struct GuestFirstCardAdditionAdoptionRequest: Encodable, Hashable, Sendable {
    let completed: Bool
    let resetAt: String?

    private enum CodingKeys: String, CodingKey {
        case completed, resetAt
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(self.completed, forKey: .completed)
        try fields.encode(self.resetAt, forKey: .resetAt)
    }
}

struct WorkspacesResponse: Decodable {
    let workspaces: [CloudWorkspaceSummary]
    let nextCursor: String?
}

struct WorkspaceEnvelope: Decodable {
    let workspace: CloudWorkspaceSummary
}

struct AgentApiKeyConnectionsEnvelope: Decodable {
    let connections: [AgentApiKeyConnection]
    let nextCursor: String?
    let instructions: String
}

struct AgentApiKeyRevokeEnvelope: Decodable {
    let ok: Bool
    let connection: AgentApiKeyConnection
    let instructions: String
}

struct CreateWorkspaceRequest: Encodable {
    let name: String
}

struct DeleteAccountRequest: Encodable {
    let confirmationText: String
}

struct DeleteAccountResponse: Decodable {
    let ok: Bool
}

struct UpdateAccountPreferencesResponse: Decodable {
    let preferences: AccountPreferences
}

struct CloudAccountIdentity: Decodable, Hashable, Sendable {
    private enum CodingKeys: String, CodingKey {
        case originalUserId = "userId"
        case canonicalAccountId, linkedAccountIds
    }

    let originalUserId: String
    let canonicalAccountId: String?
    let linkedAccountIds: [String]?

    func localContinuityUserId(cloudSettings: CloudSettings) -> String {
        guard cloudSettings.cloudState == .linked,
            let localUserId = cloudSettings.linkedUserId,
            localUserId.isEmpty == false else {
            return self.originalUserId
        }
        if localUserId == self.originalUserId {
            return localUserId
        }

        // Only the authenticated /me alias set can preserve a different local owner.
        guard let canonicalAccountId = self.canonicalAccountId,
            canonicalAccountId.isEmpty == false,
            let linkedAccountIds = self.linkedAccountIds,
            linkedAccountIds.contains(self.originalUserId),
            linkedAccountIds.contains(canonicalAccountId),
            linkedAccountIds.contains(localUserId) else {
            return self.originalUserId
        }
        return localUserId
    }
}
