import Foundation

enum ReviewPaywallTrigger: String, Codable, Sendable {
    case initial
    case day3
    case weekly
}

// Storage can still contain legacy confirmations. The analytics review trigger stays legacy-only.
enum PaywallDisplayTrigger: String, Codable, Sendable {
    case initial
    case day3
    case weekly
    case appOpen = "app_open"
    case chatResult = "chat_result"
}

enum AutomaticPaywallOpportunity {
    case appOpen
    case chatResult(createdCardCount: Int)
}

struct PaywallState: Codable, Equatable {
    let introShownAt: String?
    let introLocalDate: String?
    let introTimeZone: String?
    let followUpShownAt: String?
    let periodicShownAt: String?
    let lastShownAt: String?
    let appOpenShownAt: String?
    let chatResultShownAt: String?

    static let empty = PaywallState(
        introShownAt: nil, introLocalDate: nil, introTimeZone: nil,
        followUpShownAt: nil, periodicShownAt: nil,
        lastShownAt: nil, appOpenShownAt: nil, chatResultShownAt: nil
    )

    func merging(_ other: PaywallState) -> PaywallState {
        let intro = earlierPaywallTimestamp(self.introShownAt, other.introShownAt)
        let introState = intro == self.introShownAt ? self : other
        return PaywallState(
            introShownAt: intro,
            introLocalDate: introState.introLocalDate,
            introTimeZone: introState.introTimeZone,
            followUpShownAt: earlierPaywallTimestamp(self.followUpShownAt, other.followUpShownAt),
            periodicShownAt: laterPaywallTimestamp(self.periodicShownAt, other.periodicShownAt),
            lastShownAt: laterPaywallTimestamp(self.lastShownAt, other.lastShownAt),
            appOpenShownAt: laterPaywallTimestamp(self.appOpenShownAt, other.appOpenShownAt),
            chatResultShownAt: laterPaywallTimestamp(self.chatResultShownAt, other.chatResultShownAt)
        )
    }

    func recording(_ impression: PaywallShownRequest) -> PaywallState {
        self.merging(PaywallState(
            introShownAt: impression.reviewTrigger == .initial ? impression.shownAt : nil,
            introLocalDate: impression.reviewTrigger == .initial ? impression.localDate : nil,
            introTimeZone: impression.reviewTrigger == .initial ? impression.timeZone : nil,
            followUpShownAt: impression.reviewTrigger == .day3 ? impression.shownAt : nil,
            periodicShownAt: impression.reviewTrigger == .weekly ? impression.shownAt : nil,
            lastShownAt: impression.shownAt,
            appOpenShownAt: impression.reviewTrigger == .appOpen ? impression.shownAt : nil,
            chatResultShownAt: impression.reviewTrigger == .chatResult ? impression.shownAt : nil
        ))
    }

    func allowsAutomaticOffer(now: Date) -> Bool {
        guard let lastShownAt else { return true }
        guard let shown = parseIsoTimestamp(value: lastShownAt) else { return false }
        return now.timeIntervalSince(shown) >= 168 * 60 * 60
    }

    func validated() throws -> PaywallState {
        let timestamps = [
            self.introShownAt, self.followUpShownAt, self.periodicShownAt,
            self.lastShownAt, self.appOpenShownAt, self.chatResultShownAt
        ]
        for timestamp in timestamps.compactMap({ $0 }) {
            guard parseIsoTimestamp(value: timestamp) != nil else {
                throw LocalStoreError.validation("Invalid paywall-state timestamp: \(timestamp)")
            }
        }
        if let introShownAt = self.introShownAt {
            guard let date = parseIsoTimestamp(value: introShownAt),
                  let timeZoneName = self.introTimeZone, let timeZone = TimeZone(identifier: timeZoneName),
                  self.introLocalDate == paywallLocalDate(now: date, timeZone: timeZone) else {
                throw LocalStoreError.validation("Paywall-state intro date and timezone do not match its timestamp")
            }
        } else if self.introLocalDate != nil || self.introTimeZone != nil {
            throw LocalStoreError.validation("Paywall-state intro date requires an intro timestamp")
        }
        return self
    }
}

struct PaywallShownRequest: Codable, Equatable {
    let presentationId: UUID
    let shownAt: String
    let localDate: String
    let timeZone: String
    let reviewTrigger: PaywallDisplayTrigger?

    enum CodingKeys: String, CodingKey {
        case presentationId, shownAt, localDate, timeZone, reviewTrigger
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.presentationId, forKey: .presentationId)
        try container.encode(self.shownAt, forKey: .shownAt)
        try container.encode(self.localDate, forKey: .localDate)
        try container.encode(self.timeZone, forKey: .timeZone)
        try container.encode(self.reviewTrigger, forKey: .reviewTrigger)
    }
}

struct SavedReviewPromptOpportunity: Equatable {
    let id: UUID
    let workspaceId: String
    let rating: ReviewRating
    let reviewFilter: ReviewFilter
}

func paywallLocalDate(now: Date, timeZone: TimeZone) -> String {
    let formatter = DateFormatter()
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = timeZone
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter.string(from: now)
}

private func earlierPaywallTimestamp(_ first: String?, _ second: String?) -> String? {
    guard let first else { return second }
    guard let second else { return first }
    guard let firstDate = parseIsoTimestamp(value: first), let secondDate = parseIsoTimestamp(value: second) else {
        return first
    }
    return firstDate <= secondDate ? first : second
}

private func laterPaywallTimestamp(_ first: String?, _ second: String?) -> String? {
    guard let first else { return second }
    guard let second else { return first }
    guard let firstDate = parseIsoTimestamp(value: first), let secondDate = parseIsoTimestamp(value: second) else {
        return first
    }
    return firstDate >= secondDate ? first : second
}

extension PaywallState {
    enum CodingKeys: String, CodingKey {
        case introShownAt, introLocalDate, introTimeZone, followUpShownAt, periodicShownAt
        case lastShownAt, appOpenShownAt, chatResultShownAt
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.introShownAt = try container.decode(String?.self, forKey: .introShownAt)
        self.introLocalDate = try container.decode(String?.self, forKey: .introLocalDate)
        self.introTimeZone = try container.decode(String?.self, forKey: .introTimeZone)
        self.followUpShownAt = try container.decode(String?.self, forKey: .followUpShownAt)
        self.periodicShownAt = try container.decodeIfPresent(String.self, forKey: .periodicShownAt)
        self.lastShownAt = try container.decodeIfPresent(String.self, forKey: .lastShownAt)
        self.appOpenShownAt = try container.decodeIfPresent(String.self, forKey: .appOpenShownAt)
        self.chatResultShownAt = try container.decodeIfPresent(String.self, forKey: .chatResultShownAt)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(self.introShownAt, forKey: .introShownAt)
        try container.encode(self.introLocalDate, forKey: .introLocalDate)
        try container.encode(self.introTimeZone, forKey: .introTimeZone)
        try container.encode(self.followUpShownAt, forKey: .followUpShownAt)
        try container.encode(self.periodicShownAt, forKey: .periodicShownAt)
        try container.encode(self.lastShownAt, forKey: .lastShownAt)
        try container.encode(self.appOpenShownAt, forKey: .appOpenShownAt)
        try container.encode(self.chatResultShownAt, forKey: .chatResultShownAt)
    }
}
