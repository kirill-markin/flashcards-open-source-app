import Foundation

struct PaywallClaimRequest: Encodable {
    let presentationId: UUID
    let trigger: PaywallDisplayTrigger
    let hasSystemPrompt: Bool
    let hasCurrentChatResult: Bool?
    let previousReviewDays: [String]?
    let localAppOpenShownAt: String?
    let localLastShownAt: String?
    let timeZone: String?
    let createdCardCount: Int?
}

private struct PaywallClaimResponse: Decodable {
    let granted: Bool
    let expiresAt: String?
}

extension CloudSyncTransport {
    func claimPaywall(request: PaywallClaimRequest, session: CloudLinkedSession) async throws -> Date? {
        let response: PaywallClaimResponse = try await self.request(
            apiBaseUrl: session.apiBaseUrl, authorizationHeader: session.authorizationHeaderValue,
            path: "/me/paywall-claim", method: "POST", body: request
        )
        guard response.granted else { return nil }
        guard let value = response.expiresAt, let expiry = parseIsoTimestamp(value: value) else {
            throw LocalStoreError.validation("Invalid expiration for paywall claim \(request.presentationId)")
        }
        return expiry
    }

    func loadPaywallState(session: CloudLinkedSession) async throws -> PaywallState {
        let state: PaywallState = try await self.request(
            apiBaseUrl: session.apiBaseUrl,
            authorizationHeader: session.authorizationHeaderValue,
            path: "/me/paywall-state",
            method: "GET",
            body: Optional<String>.none
        )
        return try state.validated()
    }

    func recordPaywallShown(request: PaywallShownRequest, session: CloudLinkedSession) async throws -> PaywallState {
        let state: PaywallState = try await self.request(
            apiBaseUrl: session.apiBaseUrl,
            authorizationHeader: session.authorizationHeaderValue,
            path: "/me/paywall-shown",
            method: "POST",
            body: request
        )
        return try state.validated()
    }
}

extension CloudSyncHTTPTransport {
    func releasePaywallClaim(id: UUID, session: CloudLinkedSession) async throws {
        let request = try self.makeAuthorizedRequest(
            apiBaseUrl: session.apiBaseUrl, authorizationHeader: session.authorizationHeaderValue,
            path: "/me/paywall-claim/\(id.uuidString.lowercased())/release", method: "POST"
        )
        let (data, response) = try await self.sendDataWithRetry(
            request: request, phase: .cloudSyncRequest, apiBaseUrl: session.apiBaseUrl,
            allowsRetry: true, validateRequest: nil
        )
        guard let http = response as? HTTPURLResponse else {
            throw LocalStoreError.database("Paywall release did not receive an HTTP response for \(id)")
        }
        guard http.statusCode == 204 else {
            throw CloudSyncError.invalidResponse(
                decodeCloudApiErrorDetails(data: data, requestId: http.value(forHTTPHeaderField: "X-Request-Id")),
                http.statusCode
            )
        }
    }
}
