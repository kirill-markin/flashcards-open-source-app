import Foundation

private let guestSessionDeleteMaxAttempts: Int = 3
private let guestSessionDeleteRetryDelayNanoseconds: UInt64 = 250_000_000
private let guestCloudAuthResponseDecodingFailedCode: String = "RESPONSE_DECODING_FAILED"
private let guestCloudAuthResponseDecodingFailedMessage: String = "Failed to decode guest auth response"

enum GuestCloudAuthError: LocalizedError {
    case invalidBaseUrl(String)
    case invalidResponse(CloudApiErrorDetails, Int)
    case invalidResponseBody(String)

    var errorDescription: String? {
        switch self {
        case .invalidBaseUrl:
            return "Guest AI is unavailable. Check the app configuration."
        case .invalidResponse(let details, _):
            return appendCloudRequestIdReference(message: details.message, requestId: details.requestId)
        case .invalidResponseBody:
            return "Guest AI setup failed. Try again."
        }
    }
}

private struct GuestSessionEnvelope: Decodable {
    let guestToken: String
    let userId: String
    let workspaceId: String
}

private struct GuestSessionCreateRequest: Encodable {
    let platform: String
    let idempotencyKey: String?
}

private struct DeleteGuestSessionResponse: Decodable {
    let ok: Bool
}

private struct GuestIdentityLinkRequest: Encodable {
    let guestToken: String
}

private struct GuestIdentityLinkEnvelope: Decodable {
    let ok: Bool
}

private struct GuestUpgradePrepareRequest: Encodable {
    let guestToken: String
}

private struct GuestUpgradePrepareEnvelope: Decodable {
    let mode: CloudGuestUpgradeMode
    let demoOnlyDestinationWorkspaceId: String?
}

private struct GuestUpgradeCompleteRequest: Encodable {
    struct Selection: Encodable {
        let type: String
        let workspaceId: String?
        let discardDemoOnly: Bool?
        let name: String?
    }

    let guestToken: String
    let selection: Selection
    let guestWorkspaceSyncedAndOutboxDrained: Bool
    let supportsDroppedEntities: Bool
}

struct GuestUpgradeCompleteEnvelope: Decodable {
    struct DroppedEntities: Decodable {
        let cardIds: [String]
    }

    let workspace: CloudWorkspaceSummary
    let droppedEntities: DroppedEntities?
}

@MainActor
final class GuestCloudAuthService {
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder
    private let session: URLSession

    init(
        encoder: JSONEncoder = JSONEncoder(),
        decoder: JSONDecoder = makeFlashcardsRemoteJSONDecoder(),
        session: URLSession = .shared
    ) {
        self.encoder = encoder
        self.decoder = decoder
        self.session = session
    }

    /**
     * `idempotencyKey` must be 32 to 200 lowercase hexadecimal characters generated from a
     * cryptographic random source for this one attempt. A retry carrying it rotates the secret of the
     * session it already named and returns the same guest user and workspace, so a lost response
     * cannot leave this device with two guest identities.
     */
    func createGuestSession(
        apiBaseUrl: String,
        configurationMode: CloudServiceConfigurationMode,
        idempotencyKey: String?
    ) async throws -> StoredGuestCloudSession {
        let response: GuestSessionEnvelope = try await self.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: nil,
            path: "/guest-auth/session",
            method: "POST",
            body: GuestSessionCreateRequest(platform: "ios", idempotencyKey: idempotencyKey)
        )
        return StoredGuestCloudSession(
            guestToken: response.guestToken,
            userId: response.userId,
            workspaceId: response.workspaceId,
            configurationMode: configurationMode,
            apiBaseUrl: apiBaseUrl
        )
    }

    /**
     * Links a guest identity to the signed-in account for analytics and revokes the guest session. No
     * workspace is merged, created, selected or deleted.
     *
     * The account must already have loaded one request context, such as `GET /v1/me`, and the guest
     * token must be one that will never run the upgrade flow: this route revokes the session, and both
     * upgrade routes then refuse it.
     */
    func linkGuestAnalyticsIdentity(
        apiBaseUrl: String,
        bearerToken: String,
        guestToken: String
    ) async throws {
        let response: GuestIdentityLinkEnvelope = try await self.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/guest-auth/identity/link",
            method: "POST",
            body: GuestIdentityLinkRequest(guestToken: guestToken)
        )
        guard response.ok else {
            throw GuestCloudAuthError.invalidResponseBody(
                "Guest identity link did not return ok=true"
            )
        }
    }

    func deleteGuestSession(
        apiBaseUrl: String,
        guestToken: String
    ) async throws {
        var lastError: Error?
        for attempt in 1...guestSessionDeleteMaxAttempts {
            do {
                try await self.performGuestSessionDelete(
                    apiBaseUrl: apiBaseUrl,
                    guestToken: guestToken
                )
                return
            } catch let error as CancellationError {
                throw error
            } catch {
                lastError = error

                if attempt < guestSessionDeleteMaxAttempts {
                    FlashcardsObservability.addBreadcrumb(
                        .cloudRetry(
                            CloudRetryObservation(
                                action: "guest_session_delete_retry",
                                scope: IOSObservationScope(
                                    feature: .cloudAuth,
                                    userId: nil,
                                    workspaceId: nil,
                                    requestId: nil,
                                    clientRequestId: nil,
                                    sessionId: nil,
                                    runId: nil,
                                    cloudState: .guest,
                                    configurationMode: nil
                                ),
                                attempt: attempt,
                                maxAttempts: guestSessionDeleteMaxAttempts,
                                apiBaseUrl: apiBaseUrl,
                                messageSummary: Flashcards.errorMessage(error: error),
                                transportDiagnostics: makeIOSNetworkTransportDiagnostics(
                                    error: error,
                                    httpMethod: "POST",
                                    endpointPath: "/guest-auth/session/delete",
                                    apiBaseUrl: apiBaseUrl
                                )
                            )
                        )
                    )
                    try await Task.sleep(nanoseconds: guestSessionDeleteRetryDelayNanoseconds)
                    continue
                }
            }
        }

        guard let lastError else {
            throw GuestCloudAuthError.invalidResponseBody(
                "Guest session deletion did not produce a result"
            )
        }

        throw lastError
    }

    func prepareGuestUpgrade(
        apiBaseUrl: String,
        bearerToken: String,
        guestToken: String
    ) async throws -> CloudGuestUpgradePreparation {
        let response: GuestUpgradePrepareEnvelope = try await self.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/guest-auth/upgrade/prepare",
            method: "POST",
            body: GuestUpgradePrepareRequest(guestToken: guestToken)
        )
        if let workspaceId = response.demoOnlyDestinationWorkspaceId {
            guard response.mode == .mergeRequired, UUID(uuidString: workspaceId) != nil else {
                throw GuestCloudAuthError.invalidResponseBody("Invalid demo-only guest upgrade destination: \(workspaceId)")
            }
        }
        return CloudGuestUpgradePreparation(
            mode: response.mode,
            demoOnlyDestinationWorkspaceId: response.demoOnlyDestinationWorkspaceId
        )
    }

    func completeGuestUpgrade(
        apiBaseUrl: String,
        bearerToken: String,
        guestToken: String,
        selection: CloudGuestUpgradeSelection,
        supportsDroppedEntities: Bool,
        guestWorkspaceSyncedAndOutboxDrained: Bool
    ) async throws -> GuestUpgradeCompleteEnvelope {
        let requestSelection: GuestUpgradeCompleteRequest.Selection
        switch selection {
        case .existing(let workspaceId):
            requestSelection = GuestUpgradeCompleteRequest.Selection(
                type: "existing",
                workspaceId: workspaceId,
                discardDemoOnly: nil,
                name: nil
            )
        case .discardDemoOnly(let workspaceId):
            requestSelection = GuestUpgradeCompleteRequest.Selection(
                type: "existing",
                workspaceId: workspaceId,
                discardDemoOnly: true,
                name: nil
            )
        case .createNew:
            requestSelection = GuestUpgradeCompleteRequest.Selection(
                type: "create_new",
                workspaceId: nil,
                discardDemoOnly: nil,
                name: nil
            )
        case .createNewNamed(let name):
            requestSelection = GuestUpgradeCompleteRequest.Selection(
                type: "create_new",
                workspaceId: nil,
                discardDemoOnly: nil,
                name: name
            )
        }

        return try await self.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/guest-auth/upgrade/complete",
            method: "POST",
            body: GuestUpgradeCompleteRequest(
                guestToken: guestToken,
                selection: requestSelection,
                guestWorkspaceSyncedAndOutboxDrained: guestWorkspaceSyncedAndOutboxDrained,
                supportsDroppedEntities: supportsDroppedEntities,
            )
        )
    }

    private func makeUrl(apiBaseUrl: String, path: String) throws -> URL {
        let trimmedBaseUrl = apiBaseUrl.hasSuffix("/") ? String(apiBaseUrl.dropLast()) : apiBaseUrl
        guard let url = URL(string: "\(trimmedBaseUrl)\(path)") else {
            throw GuestCloudAuthError.invalidBaseUrl(apiBaseUrl)
        }

        return url
    }

    private func performGuestSessionDelete(
        apiBaseUrl: String,
        guestToken: String
    ) async throws {
        let (data, httpResponse) = try await self.performRequest(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Guest \(guestToken)",
            path: "/guest-auth/session/delete",
            method: "POST",
            body: Optional<String>.none
        )
        let requestId = httpResponse.value(forHTTPHeaderField: "X-Request-Id")

        if data.isEmpty {
            logCloudFlowPhase(phase: .guestSessionDelete, outcome: "success", requestId: requestId)
            return
        }

        do {
            let response = try self.decoder.decode(DeleteGuestSessionResponse.self, from: data)
            guard response.ok else {
                throw GuestCloudAuthError.invalidResponseBody(
                    "Guest session deletion did not return ok=true"
                )
            }
            logCloudFlowPhase(phase: .guestSessionDelete, outcome: "success", requestId: requestId)
        } catch let error as GuestCloudAuthError {
            throw error
        } catch {
            let errorDetails: CloudApiErrorDetails = makeGuestCloudAuthResponseDecodingErrorDetails(
                requestId: requestId
            )
            logCloudFlowPhase(
                phase: .guestSessionDelete,
                outcome: "failure",
                requestId: errorDetails.requestId,
                code: errorDetails.code,
                statusCode: httpResponse.statusCode,
                errorMessage: errorDetails.message
            )
            throw GuestCloudAuthError.invalidResponse(errorDetails, httpResponse.statusCode)
        }
    }

    private func performRequest<Body: Encodable>(
        apiBaseUrl: String,
        authorizationHeader: String?,
        path: String,
        method: String,
        body: Body?
    ) async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: try self.makeUrl(apiBaseUrl: apiBaseUrl, path: path))
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let authorizationHeader {
            request.setValue(authorizationHeader, forHTTPHeaderField: "Authorization")
        }

        if let body {
            request.httpBody = try self.encoder.encode(body)
        }

        let phase: CloudFlowPhase = self.phase(for: path)
        logCloudFlowPhase(phase: phase, outcome: "start")
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await self.session.data(for: request)
        } catch {
            logCloudFlowPhase(
                phase: phase,
                outcome: "failure",
                errorMessage: Flashcards.errorMessage(error: error)
            )
            throw error
        }
        guard let httpResponse = response as? HTTPURLResponse else {
            logCloudFlowPhase(
                phase: phase,
                outcome: "failure",
                errorMessage: "Guest auth did not receive an HTTP response"
            )
            throw LocalStoreError.database("Guest auth did not receive an HTTP response")
        }
        let requestId = httpResponse.value(forHTTPHeaderField: "X-Request-Id")

        guard httpResponse.statusCode >= 200 && httpResponse.statusCode < 300 else {
            let details = decodeCloudApiErrorDetails(
                data: data,
                requestId: requestId,
                // Carried through so a caller that retries can respect the pace the server asked for:
                // a transient-database `503` serves `Retry-After: 1`, an auth-verification one 10.
                retryAfterDelayNanoseconds: cloudRetryAfterDelayNanoseconds(
                    value: httpResponse.value(forHTTPHeaderField: "Retry-After")
                )
            )
            logCloudFlowPhase(
                phase: phase,
                outcome: "failure",
                requestId: details.requestId,
                code: details.code,
                statusCode: httpResponse.statusCode
            )
            throw GuestCloudAuthError.invalidResponse(details, httpResponse.statusCode)
        }

        return (data, httpResponse)
    }

    private func request<Response: Decodable, Body: Encodable>(
        apiBaseUrl: String,
        authorizationHeader: String?,
        path: String,
        method: String,
        body: Body?
    ) async throws -> Response {
        let (data, httpResponse) = try await self.performRequest(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: path,
            method: method,
            body: body
        )
        let requestId = httpResponse.value(forHTTPHeaderField: "X-Request-Id")

        do {
            let decodedResponse: Response = try self.decoder.decode(Response.self, from: data)
            logCloudFlowPhase(phase: self.phase(for: path), outcome: "success", requestId: requestId)
            return decodedResponse
        } catch {
            let errorDetails: CloudApiErrorDetails = makeGuestCloudAuthResponseDecodingErrorDetails(
                requestId: requestId
            )
            logCloudFlowPhase(
                phase: self.phase(for: path),
                outcome: "failure",
                requestId: errorDetails.requestId,
                code: errorDetails.code,
                statusCode: httpResponse.statusCode,
                errorMessage: errorDetails.message
            )
            throw GuestCloudAuthError.invalidResponse(errorDetails, httpResponse.statusCode)
        }
    }

    private func phase(for path: String) -> CloudFlowPhase {
        switch path {
        case "/guest-auth/session":
            return .guestSessionCreate
        case "/guest-auth/session/delete":
            return .guestSessionDelete
        case "/guest-auth/upgrade/prepare":
            return .guestUpgradePrepare
        case "/guest-auth/upgrade/complete":
            return .guestUpgradeComplete
        case "/guest-auth/identity/link":
            return .guestIdentityLink
        default:
            return .guestAuthRequest
        }
    }
}

private func makeGuestCloudAuthResponseDecodingErrorDetails(
    requestId: String?
) -> CloudApiErrorDetails {
    CloudApiErrorDetails(
        message: guestCloudAuthResponseDecodingFailedMessage,
        requestId: requestId,
        code: guestCloudAuthResponseDecodingFailedCode,
        syncConflict: nil
    )
}
