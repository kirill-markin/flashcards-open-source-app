import SwiftUI

extension OfflineMediaStatus {
    var progressText: String? {
        guard phase != .checking, !scanFailed else { return nil }
        return "\(usableCount.formatted()) / \(totalCount.formatted())"
    }

    fileprivate var needsRetry: Bool {
        scanFailed || phase == .space || failedCount > 0 || corruptCount > 0
    }

    fileprivate var canDownload: Bool {
        switch phase {
        case .checking, .downloading, .ready, .accountBlocked, .waitingForWiFi, .constrained, .offline: false
        case .space, .failed, .syncing:
            scanFailed || phase == .space || hasDownloadableFiles
        }
    }
}

struct OfflineMediaSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @State private var settledRestoreId: String?

    var body: some View {
        let downloads = store.offlineMedia
        let status = downloads.status
        List {
            Section {
                if let progress = status.progressText {
                    LabeledContent(aiSettingsLocalized("offlineMedia.available", "Available offline"), value: progress)
                        .monospacedDigit()
                    LabeledContent(aiSettingsLocalized("offlineMedia.storage", "Space used")) {
                        Text(status.availableBytes, format: .byteCount(style: .file, spellsOutZero: false))
                    }
                    LabeledContent(aiSettingsLocalized("offlineMedia.failed", "Failed downloads"), value: status.failedCount.formatted())
                    if status.phase == .downloading, status.totalCount > 0 {
                        ProgressView(value: Double(status.usableCount), total: Double(status.totalCount))
                            .accessibilityLabel(aiSettingsLocalized("offlineMedia.available", "Available offline"))
                    }
                }
                statusRows(status)
                Button {
                    downloads.downloadAll()
                } label: {
                    Text(status.needsRetry
                        ? aiSettingsLocalized("offlineMedia.retry", "Retry")
                        : aiSettingsLocalized("offlineMedia.download", "Download all"))
                }
                .disabled(!status.canDownload)
                .accessibilityIdentifier("settings.offlineMedia.download")
            }

            Section {
                Toggle(
                    aiSettingsLocalized("offlineMedia.cellular", "Allow mobile data for automatic downloads"),
                    isOn: Binding(get: { downloads.allowsCellular }, set: downloads.setAllowsCellular)
                )
                .accessibilityIdentifier("settings.offlineMedia.cellular")
            }
        }
        .listStyle(.insetGrouped)
        .nativeNavigationTitle(aiSettingsLocalized("offlineMedia.title", "Offline media"))
        .onAppear {
            if downloads.status.phase != .checking { downloads.reconcile() }
        }
    }

    @ViewBuilder
    private func statusRows(_ status: OfflineMediaStatus) -> some View {
        switch status.phase {
        case .checking:
            ProgressView(String(localized: "Loading media...", table: "ReviewCards"))
                .frame(maxWidth: .infinity)
        case .ready:
            if status.totalCount > 0 {
                Label(aiSettingsLocalized("offlineMedia.ready", "All media available offline"), systemImage: "checkmark.circle")
            }
        case .waitingForWiFi:
            Label(aiSettingsLocalized("offlineMedia.wifiWaiting", "Waiting for Wi-Fi"), systemImage: "wifi")
        case .constrained:
            Label(aiSettingsLocalized("offlineMedia.lowDataMode", "Downloads paused by Low Data Mode"), systemImage: "pause.circle")
        case .accountBlocked:
            if let recovery = store.cloudCredentialRecoveryState {
                Text(localizedCloudCredentialRecoveryBlockedMessage(reason: recovery.reason))
            } else if let link = store.cloudRuntime.state.activeCloudLinkTask, link.id != settledRestoreId {
                restoringSession(id: link.id, task: link.task)
            } else if let guest = store.cloudRuntime.state.activeGuestCloudSessionPreparation, guest.id != settledRestoreId {
                restoringSession(id: guest.id, task: guest.task)
            } else {
                Text(store.isCustomGuestWorkspacePaused
                    ? localizedCustomGuestWorkspacePauseMessage()
                    : aiSettingsLocalized("settings.sync.notSyncing", "Not syncing"))
                NavigationLink(value: SettingsNavigationDestination.accountStatus) {
                    Text(aiSettingsLocalized("settings.row.accountStatus", "Account Status"))
                }
            }
        case .offline:
            Label(ReviewManagedMediaUnavailableReason.offline.message, systemImage: "wifi.slash")
        case .space:
            Label(ReviewManagedMediaUnavailableReason.space.message, systemImage: "externaldrive.badge.exclamationmark")
        case .failed, .syncing, .downloading:
            EmptyView()
        }

        if (status.scanFailed && status.phase != .space) || (status.temporaryCount > 0 && status.progressText != nil) {
            Label(ReviewManagedMediaUnavailableReason.temporary.message, systemImage: "exclamationmark.triangle")
        }
        if status.progressText != nil {
            if status.missingCount > 0 {
                LabeledContent(ReviewManagedMediaUnavailableReason.missing.message, value: status.missingCount.formatted())
            }
            let unreadable = status.corruptCount + status.blockedCount
            if unreadable > 0 {
                LabeledContent(ReviewManagedMediaUnavailableReason.corrupt.message, value: unreadable.formatted())
            }
            if status.generationFailedCount > 0 {
                LabeledContent(String(localized: "Image couldn't be attached", table: "ReviewCards"),
                               value: status.generationFailedCount.formatted())
            }
            if status.pendingCount > 0 {
                LabeledContent(String(localized: "Processing image...", table: "ReviewCards"), value: status.pendingCount.formatted())
            }
            if status.unregisteredCount > 0 || (status.phase == .syncing && status.pendingCount == 0) {
                Label(ReviewManagedMediaUnavailableReason.missingRegistry.message, systemImage: "arrow.triangle.2.circlepath")
            }
        }
    }

    // Foreground restoration can finish without installing a session or notifying the downloader.
    private func restoringSession<Result: Sendable>(id: String, task: Task<Result, Error>) -> some View {
        ProgressView(ReviewManagedMediaUnavailableReason.missingRegistry.message)
            .task(id: id) {
                _ = await task.result
                if !Task.isCancelled { settledRestoreId = id }
            }
    }
}
