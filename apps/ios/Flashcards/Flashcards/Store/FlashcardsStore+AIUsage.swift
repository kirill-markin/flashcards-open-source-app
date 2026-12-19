import Foundation

@MainActor
extension FlashcardsStore {
    var currentAIMonthlyUsage: AIMonthlyUsage? {
        guard let snapshot = self.aiUsageSnapshot,
              snapshot.identity == (try? self.appleSubscriptionIdentity()) else {
            return nil
        }

        return snapshot.usage
    }

    func recordAIUsageRefusal() {
        self.aiUsageRefreshGeneration += 1
        if self.currentAIMonthlyUsage?.remainingMessages != 0 {
            self.aiUsageSnapshot = nil
        }
    }

    func invalidateAIUsageForEntitlementChange() {
        self.aiUsageRefreshGeneration += 1
        if let paid = self.cloudEntitlement?.hasPremiumAi, let usage = self.currentAIMonthlyUsage,
           paid != (usage.premiumAccountKind != nil) {
            self.aiUsageSnapshot = nil
        }
    }

    func invalidateAIUsage() {
        self.aiUsageRefreshGeneration += 1
        self.aiUsageSnapshot = nil
    }

    /**
     Reads `GET /me/ai-usage` for the current identity. A guest install is read only once its guest session
     exists, so opening the chat never creates a guest account just to count messages. A failed read keeps
     the last value and leaves only a breadcrumb: it runs on every chat open and after every turn, and the
     count only informs and never gates AI.
     */
    func refreshAIUsage() async {
        guard !self.deferChatRequestDuringGuestUpgrade(.usage) else { return }
        self.aiUsageRefreshGeneration += 1
        let generation = self.aiUsageRefreshGeneration
        do {
            guard let settings = self.cloudSettings, settings.cloudState == .guest || settings.cloudState == .linked else {
                return
            }
            let identity = try self.appleSubscriptionIdentity()
            let session: CloudLinkedSession
            if identity.isGuest {
                guard let guestSession = self.cloudRuntime.activeCloudSession() else {
                    return
                }
                session = guestSession
            } else {
                try self.throwIfCloudCredentialRecoveryRequired()
                session = try await self.prepareAuthenticatedCloudSessionForAI()
            }
            guard generation == self.aiUsageRefreshGeneration,
                  !self.deferChatRequestDuringGuestUpgrade(.usage),
                  session.userId == identity.userId, session.authorization.isGuest == identity.isGuest,
                  session.apiBaseUrl == identity.apiBaseUrl, session.configurationMode == identity.configurationMode else { return }
            let usage = try await loadAIMonthlyUsage(
                urlSession: URLSession.shared,
                session: session
            )
            guard generation == self.aiUsageRefreshGeneration else { return }
            try self.requireAppleSubscriptionIdentity(identity)
            self.aiUsageSnapshot = AIUsageSnapshot(identity: identity, usage: usage)
        } catch {
            guard generation == self.aiUsageRefreshGeneration else { return }
            if isRequestCancellationError(error: error) || isSilentlyIgnorableNetworkTransportFailure(error: error) {
                return
            }

            var metadata: [String: String] = ["error": Flashcards.errorMessage(error: error)]
            if case .responseNotOk(let statusCode, let errorDetails)? = error as? AIUsageRequestError {
                metadata["statusCode"] = String(statusCode)
                metadata["backendCode"] = errorDetails.code
                metadata["backendRequestId"] = errorDetails.requestId
            }
            metadata["workspaceId"] = self.workspace?.workspaceId
            if let cloudState = self.cloudSettings?.cloudState {
                metadata["cloudState"] = cloudState.rawValue
            }
            logAIChatStoreEvent(action: "ai_usage_refresh_failed", metadata: metadata)
        }
    }
}
