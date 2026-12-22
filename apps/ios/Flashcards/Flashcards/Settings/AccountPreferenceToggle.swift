import SwiftUI

/// A switch the account stores. It shows the new value while the save runs, and offline or
/// blocked-account guidance above itself.
struct AccountPreferenceToggle: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore

    let title: String
    let isEnabled: Bool
    let accessibilityIdentifier: String
    let save: @MainActor (Bool) async throws -> Void

    @State private var pendingIsEnabled: Bool? = nil
    @State private var guidanceMessage: String = ""

    var body: some View {
        if self.guidanceMessage.isEmpty == false {
            Text(self.guidanceMessage)
                .foregroundStyle(.secondary)
        }

        Toggle(
            self.title,
            isOn: Binding(
                get: {
                    self.pendingIsEnabled ?? self.isEnabled
                },
                set: { isEnabled in
                    self.select(isEnabled: isEnabled)
                }
            )
        )
        .disabled(self.pendingIsEnabled != nil || self.store.canPersistAccountPreferences == false)
        .accessibilityIdentifier(self.accessibilityIdentifier)
        .task {
            await self.refreshCloudAccountContext()
        }
    }

    private func select(isEnabled: Bool) {
        guard self.pendingIsEnabled == nil else {
            return
        }
        self.pendingIsEnabled = isEnabled

        Task { @MainActor in
            defer {
                self.pendingIsEnabled = nil
            }

            do {
                try await self.save(isEnabled)
                self.guidanceMessage = ""
            } catch {
                self.handleFailure(error: error)
            }
        }
    }

    private func refreshCloudAccountContext() async {
        do {
            try await self.store.refreshCloudAccountContextIfActive()
            self.guidanceMessage = ""
        } catch {
            self.handleFailure(error: error)
        }
    }

    private func handleFailure(error: Error) {
        if isRequestCancellationError(error: error) {
            return
        }
        if isRetryableNetworkTransportFailure(error: error) {
            self.guidanceMessage = aiSettingsLocalized("settings.sync.failed.generic", "Sync failed")
            return
        }
        if let guidanceMessage = self.store.blockedCloudIdentityConflictMessage(error: error) {
            self.guidanceMessage = guidanceMessage
            return
        }

        self.store.presentTechnicalError(error)
    }
}
