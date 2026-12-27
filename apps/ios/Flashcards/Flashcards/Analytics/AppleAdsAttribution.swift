import Foundation
#if os(iOS) && !targetEnvironment(macCatalyst) && !targetEnvironment(simulator) && !DEBUG
import AdServices

// A 307 or 308 must never forward the token to another endpoint.
private final class AppleAdsRequestDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
#endif

/// Only allow-listed facts cross into the analytics queue. The attribution token stays in memory.
enum AppleAdsAttribution: Equatable, Sendable {
    struct Record: Decodable, Equatable, Sendable {
        let attribution: Bool
        let orgId: Int?
        let campaignId: Int?
        let adGroupId: Int?
        let keywordId: Int?
        let adId: Int?
        let countryOrRegion: String?
        let conversionType: String?
        let claimType: String?
        let supplyPlacement: String?
        let clickDate: String?
        let impressionDate: String?

        // A terminal match must survive the backend catalog's validation.
        var isValidMatch: Bool {
            let ids = [orgId, campaignId, adGroupId, keywordId, adId].compactMap { $0 }
            let safeIntegerRange: ClosedRange<Int64> = 0...9_007_199_254_740_991
            guard campaignId != nil, ids.allSatisfy({ safeIntegerRange.contains(Int64($0)) }) else {
                return false
            }
            if let countryOrRegion, countryOrRegion.wholeMatch(of: #/[A-Z]{2}/#) == nil { return false }
            if let conversionType, !["Download", "Redownload", "PreOrder"].contains(conversionType) { return false }
            if let claimType, !["Click", "Impression"].contains(claimType) { return false }
            if let supplyPlacement, supplyPlacement.wholeMatch(of: #/APPSTORE_[A-Z_]{1,48}/#) == nil { return false }
            return [clickDate, impressionDate].compactMap { $0 }.allSatisfy {
                $0.wholeMatch(of: #/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,9})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})/#) != nil
            }
        }
    }

    case matched(Record)
    case unmatched
    case test
    case unavailable
    case networkError
    case httpError(Int)
    case invalidResponse

    private static let finishedKey = "apple-ads-attribution-finished"
    private static let startedKey = "apple-ads-attribution-started"

    static func finish() {
        UserDefaults.standard.set(true, forKey: self.finishedKey)
    }

    var properties: [String: AnalyticsPropertyValue] {
        switch self {
        case .unmatched: return ["result": .string("unmatched")]
        case .test: return ["result": .string("test")]
        case .unavailable: return ["result": .string("token_error")]
        case .networkError: return ["result": .string("network_error")]
        case .invalidResponse: return ["result": .string("invalid_response")]
        case .httpError(let status): return ["result": .string("http_error"), "http_status": .integer(status)]
        case .matched(let record):
            var values: [String: AnalyticsPropertyValue] = ["result": .string("matched")]
            values["org_id"] = record.orgId.map(AnalyticsPropertyValue.integer)
            values["campaign_id"] = record.campaignId.map(AnalyticsPropertyValue.integer)
            values["ad_group_id"] = record.adGroupId.map(AnalyticsPropertyValue.integer)
            values["keyword_id"] = record.keywordId.map(AnalyticsPropertyValue.integer)
            values["ad_id"] = record.adId.map(AnalyticsPropertyValue.integer)
            values["storefront"] = record.countryOrRegion.map(AnalyticsPropertyValue.string)
            values["claim_type"] = record.claimType.map(AnalyticsPropertyValue.string)
            values["conversion_type"] = record.conversionType.map(AnalyticsPropertyValue.string)
            values["placement"] = record.supplyPlacement.map(AnalyticsPropertyValue.string)
            values["click_date"] = record.clickDate.map(AnalyticsPropertyValue.string)
            values["impression_date"] = record.impressionDate.map(AnalyticsPropertyValue.string)
            return values
        }
    }

    var isTerminal: Bool {
        switch self {
        case .matched, .unmatched, .test: return true
        case .unavailable, .networkError, .httpError, .invalidResponse: return false
        }
    }

    static func resolve(owner: AnalyticsInteractionOwner) async -> Self? {
        #if os(iOS) && !targetEnvironment(macCatalyst) && !targetEnvironment(simulator) && !DEBUG
        let defaults = UserDefaults.standard
        guard !AutomationRun.current.isAutomation, !ProcessInfo.processInfo.isiOSAppOnMac,
              owner.isCurrent, !defaults.bool(forKey: self.finishedKey) else { return nil }
        if #available(iOS 26.1, *), ProcessInfo.processInfo.isiOSAppOnVision { return nil }
        // An offline launch can retry on subsequent opens, within the original install window.
        if let started = defaults.object(forKey: self.startedKey) as? Date {
            guard Date().timeIntervalSince(started) < 86_400 else {
                self.finish()
                return nil
            }
        } else {
            defaults.set(Date(), forKey: self.startedKey)
        }
        let token: String
        do {
            token = try AAAttribution.attributionToken()
        } catch {
            return .unavailable
        }
        guard let url = URL(string: "https://api-adservices.apple.com/api/v1/") else { return .invalidResponse }
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("text/plain", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(token.utf8)
        let session = URLSession(configuration: .ephemeral, delegate: AppleAdsRequestDelegate(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        for attempt in 1...3 {
            guard owner.isCurrent, !Task.isCancelled else { return nil }
            do {
                let (data, response) = try await session.data(for: request)
                guard let http = response as? HTTPURLResponse else { return .invalidResponse }
                if http.statusCode == 200 {
                    let record = try JSONDecoder().decode(Record.self, from: data)
                    guard record.attribution else { return .unmatched }
                    if record.orgId == 1234567890 && record.campaignId == 1234567890
                        && record.adGroupId == 1234567890 { return .test }
                    guard record.isValidMatch else { return .invalidResponse }
                    return .matched(record)
                }
                if attempt == 3 || !(http.statusCode == 404 || http.statusCode >= 500) {
                    return .httpError(http.statusCode)
                }
            } catch is DecodingError {
                return .invalidResponse
            } catch {
                if attempt == 3 { return .networkError }
            }
            do { try await Task.sleep(for: .seconds(5)) } catch { return nil }
        }
        #endif
        return nil
    }
}
