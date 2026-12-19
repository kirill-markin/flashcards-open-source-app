import Foundation

let aiChatRemainingMessagesNoticeThreshold: Int = 1

/**
 The part of `GET /me/ai-usage` the app reads. `remainingMessages` is nil when no monthly limit applies,
 which is never the same as zero. `monthEndsAt` is also when the allowance renews.
 */
struct AIMonthlyUsage: Decodable, Hashable, Sendable {
    let monthEndsAt: Date
    let remainingMessages: Int?
    let ownKeyMessages: Int
    fileprivate(set) var premiumAccountKind: AccountKind?
    fileprivate(set) var unavailable: Unavailability?

    enum Unavailability: Hashable, Sendable {
        case guest(canSignIn: Bool)
        case server
    }

    enum AccountKind: String, Decodable, Sendable {
        case account
        case guest
    }

    private enum CodingKeys: String, CodingKey {
        case monthEndsAt
        case remainingMessages
        case ownKeyMessages
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let monthEndsAtValue = try container.decode(String.self, forKey: .monthEndsAt)
        guard let monthEndsAt = parseIsoTimestamp(value: monthEndsAtValue) else {
            throw DecodingError.dataCorruptedError(
                forKey: .monthEndsAt,
                in: container,
                debugDescription: "monthEndsAt is not an ISO 8601 timestamp: \(monthEndsAtValue)"
            )
        }

        self.monthEndsAt = monthEndsAt
        self.remainingMessages = try container.decode(Int?.self, forKey: .remainingMessages)
        self.ownKeyMessages = try container.decode(Int.self, forKey: .ownKeyMessages)
        if let remainingMessages, remainingMessages < 0 {
            throw DecodingError.dataCorruptedError(
                forKey: .remainingMessages,
                in: container,
                debugDescription: "Remaining AI messages must be nonnegative or null."
            )
        }
    }
}

struct AIUsageStatusResponse: Decodable, Sendable {
    let usage: AIMonthlyUsage

    private struct Entitlement: Decodable {
        struct Limits: Decodable {
            let aiMonthlyMessages: Int?
        }

        let hasPremiumAi: Bool?
        let limits: Limits?
    }

    private enum CodingKeys: String, CodingKey {
        case accountKind
        case entitlement
        case usage
        case usedMessages
        case standaloneGuestChatBudget
        case standaloneGuestChatCanSignIn
        case premiumAiMonthlyMessages
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        var usage = try container.decode(AIMonthlyUsage.self, forKey: .usage)
        let entitlement = try container.decodeIfPresent(Entitlement.self, forKey: .entitlement)
        let kind = try container.decodeIfPresent(AIMonthlyUsage.AccountKind.self, forKey: .accountKind)
        if entitlement?.hasPremiumAi == true { usage.premiumAccountKind = kind }
        if container.contains(.standaloneGuestChatBudget) {
            if try container.decodeNil(forKey: .standaloneGuestChatBudget) {
                usage.unavailable = .guest(
                    canSignIn: try container.decodeIfPresent(Bool.self, forKey: .standaloneGuestChatCanSignIn) == true
                )
            }
        } else if kind == .account, usage.remainingMessages == 0,
                  container.contains(.premiumAiMonthlyMessages), try container.decodeNil(forKey: .premiumAiMonthlyMessages) {
            // Standalone reports zero without operator funding even below the configured monthly cap.
            let counts = try container.nestedContainer(keyedBy: CodingKeys.self, forKey: .usage)
            let used = try counts.decode(Int.self, forKey: .usedMessages)
            let reachedCap = entitlement?.limits?.aiMonthlyMessages.map { $0 > 0 && used >= $0 }
            if reachedCap != true { usage.unavailable = .server }
        }
        self.usage = usage
    }
}

struct PremiumAIUsageStatusResponse: Decodable, Sendable {
    let premiumAiMonthlyMessages: Int?

    private enum CodingKeys: String, CodingKey {
        case premiumAiMonthlyMessages
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.premiumAiMonthlyMessages = try container.decode(Int?.self, forKey: .premiumAiMonthlyMessages)
        if let allowance = self.premiumAiMonthlyMessages, allowance < 0 {
            throw DecodingError.dataCorruptedError(
                forKey: .premiumAiMonthlyMessages,
                in: container,
                debugDescription: "Premium monthly AI messages must be nonnegative or null."
            )
        }
    }
}

struct AIUsageSnapshot: Equatable, Sendable {
    let identity: AppleSubscriptionIdentity
    let usage: AIMonthlyUsage
}

func isAIChatMonthlyLimitError(_ error: Error) -> Bool {
    if isAiLimitReachedError(error: error) { return true }
    guard case .invalidResponse(let details, _, _)? = error as? AIChatServiceError else { return false }
    return details.code == "AI_STANDALONE_LIMIT_REACHED" || details.code == "AI_STANDALONE_GUEST_CHAT_MONTHLY_LIMIT_REACHED"
}

enum AIChatUsageNotice {
    case oneLeft
    case exhausted(reset: Date)
    case unavailable(AIMonthlyUsage.Unavailability)
    case refusal
}

func aiChatRemainingMessagesNotice(usage: AIMonthlyUsage?, hasRefusedDraft: Bool) -> AIChatUsageNotice? {
    guard let usage, usage.monthEndsAt > Date() else {
        return hasRefusedDraft ? .refusal : nil
    }
    if let unavailable = usage.unavailable { return .unavailable(unavailable) }
    guard let remaining = usage.remainingMessages else { return nil }
    if remaining == 0 { return .exhausted(reset: usage.monthEndsAt) }
    return remaining == aiChatRemainingMessagesNoticeThreshold ? .oneLeft : nil
}

func ownOpenAIKeyMonthMessagesText(ownKeyMessages: Int) -> String {
    if ownKeyMessages == 1 {
        return aiSettingsLocalizedFormat(
            "settings.ownOpenAIKey.monthMessages.one",
            "This month with your key: %d message",
            ownKeyMessages
        )
    }

    return aiSettingsLocalizedFormat(
        "settings.ownOpenAIKey.monthMessages.other",
        "This month with your key: %d messages",
        ownKeyMessages
    )
}
