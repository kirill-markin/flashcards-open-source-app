import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct AIChatAttachmentTransferScope {
    let session: AIChatSessionScope
    let cloudState: CloudAccountState?
    let linkedUserId: String?
    let cloudServerIdentityRevision: UUID
}

extension AIChatView {
    var remainingUploadSlots: Int {
        let uploads = self.chatStore.pendingAttachments.count { attachment in
            if case .localFile = attachment.payload { return true }
            return false
        }
        return max(0, aiChatMaximumUploadsPerTurn - uploads)
    }

    private func canAddUploads(_ count: Int) -> Bool {
        guard count <= self.remainingUploadSlots else {
            self.chatStore.showGeneralError(error: AIChatAttachmentLimitError.tooManyUploads)
            return false
        }
        return true
    }

    func handleSelectedPhotoItems(_ items: [PhotosPickerItem]) {
        let pickerScope = self.photoPickerScope
        self.photoPickerScope = nil
        guard !items.isEmpty, let pickerScope, self.isAttachmentTransferScopeCurrent(scope: pickerScope),
              self.ensureExternalAIConsent(), self.canAddUploads(items.count) else { return }

        self.loadAttachmentTransfer { scope in
            var attachments: [AIChatAttachment] = []
            for item in items {
                guard self.isAttachmentTransferAccountCurrent(scope: scope), self.chatStore.hasExternalProviderConsent,
                      let attachment = await self.loadSelectedPhoto(item, scope: scope) else {
                    aiChatRemoveAttachmentFiles(attachments: attachments)
                    return
                }
                attachments.append(attachment)
            }
            guard self.isAttachmentTransferAccountCurrent(scope: scope),
                  scope.session != self.chatStore.currentSessionScope() || self.canAddUploads(attachments.count) else {
                aiChatRemoveAttachmentFiles(attachments: attachments)
                return
            }
            if self.chatStore.appendTransferredAttachments(attachments, scope: scope.session) {
                for _ in attachments {
                    Analytics.track(.mediaAttached(source: .photoLibrary, screen: .ai))
                }
            }
        }
    }

    private func loadSelectedPhoto(_ item: PhotosPickerItem, scope: AIChatAttachmentTransferScope) async -> AIChatAttachment? {
        var sizeBytes: Int?
        do {
            let selectedData = try await item.loadTransferable(type: Data.self)
            guard self.isAttachmentTransferAccountCurrent(scope: scope) else { return nil }
            guard let data = selectedData else {
                if self.isAttachmentTransferScopeCurrent(scope: scope) {
                    self.chatStore.showGeneralError(message: aiSettingsLocalized(
                        "ai.attachment.error.imageDimensionsInvalid",
                        "Failed to read the selected photo."
                    ))
                }
                // A picked item that hands back no data is one this client cannot read, which is
                // what `unsupportedType` means here; nothing has reached the network at this point.
                Analytics.track(.mediaUploadFailed(reason: .unsupportedType), screen: .ai)
                Analytics.track(.chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: nil), screen: .ai)
                return nil
            }

            sizeBytes = data.count
            let mediaType = item.supportedContentTypes.first?.preferredMIMEType ?? "image/jpeg"
            let fileExtension = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
            return try await Task.detached(priority: .userInitiated) {
                try aiChatMakeImageAttachment(data: data, fileName: "photo.\(fileExtension)", mediaType: mediaType)
            }.value
        } catch {
            guard self.isAttachmentTransferAccountCurrent(scope: scope) else { return nil }
            Analytics.track(
                .mediaUploadFailed(reason: analyticsMediaUploadFailureReason(error: error)),
                screen: .ai
            )
            if !isRequestCancellationError(error: error) {
                Analytics.track(.chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: sizeBytes), screen: .ai)
            }
            if self.isAttachmentTransferScopeCurrent(scope: scope) {
                self.chatStore.showGeneralError(error: error)
            }
            return nil
        }
    }

    func handleCapturedPhotoData(_ data: Data, scope: AIChatAttachmentTransferScope) {
        do {
            guard self.chatStore.canAttachToDraft else {
                return
            }
            guard self.ensureExternalAIConsent() else {
                return
            }
            let attachment = try aiChatMakeImageAttachment(
                data: data,
                fileName: "photo.jpg",
                mediaType: "image/jpeg"
            )
            self.chatStore.appendAttachment(attachment)
            Analytics.track(.mediaAttached(source: .camera, screen: .ai))
        } catch {
            Analytics.track(
                .mediaUploadFailed(reason: analyticsMediaUploadFailureReason(error: error)),
                screen: .ai
            )
            Analytics.track(.chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: data.count), screen: .ai)
            if self.canPresentAttachmentTransferError(scope: scope) {
                self.chatStore.showGeneralError(error: error)
            }
        }
    }

    func handleImportedFiles(_ urls: [URL]) {
        guard !urls.isEmpty, self.chatStore.canAttachToDraft, self.ensureExternalAIConsent() else {
            return
        }
        guard self.canAddUploads(urls.count) else {
            guard let owner = AnalyticsInteractionOwner() else { return }
            Task.detached(priority: .utility) {
                for url in urls {
                    guard owner.isCurrent else { return }
                    owner.track(
                        .chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: aiChatSelectedFileSize(url: url)),
                        screen: .ai
                    )
                }
            }
            return
        }
        self.loadAttachmentTransfer { scope in
            for url in urls {
                guard self.isAttachmentTransferAccountCurrent(scope: scope) else { return }
                let result = await Task.detached(priority: .userInitiated) {
                    Result { () throws(AIChatAttachmentSelectionError) in
                        try aiChatMakeAttachmentFromFile(url: url)
                    }
                }.value
                switch result {
                case .success(let attachment):
                    guard self.isAttachmentTransferAccountCurrent(scope: scope) else {
                        aiChatRemoveAttachmentFiles(attachments: [attachment])
                        return
                    }
                    self.chatStore.appendTransferredAttachments([attachment], scope: scope.session)
                case .failure(let failure):
                    guard self.isAttachmentTransferAccountCurrent(scope: scope),
                          !isRequestCancellationError(error: failure.underlyingError) else { return }
                    Analytics.track(
                        .chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: failure.sizeBytes),
                        screen: .ai
                    )
                    if self.canPresentAttachmentTransferError(scope: scope) {
                        self.handleFileImportFailure(failure.underlyingError)
                    }
                    return
                }
            }
        }
    }

    func handleAttachmentItemProviders(_ itemProviders: [NSItemProvider], scope: AIChatAttachmentTransferScope) async {
        do {
            let attachments = try await aiChatMakeAttachments(itemProviders: itemProviders) {
                self.isAttachmentTransferAccountCurrent(scope: scope)
            }
            guard self.isAttachmentTransferAccountCurrent(scope: scope) else {
                aiChatRemoveAttachmentFiles(attachments: attachments)
                return
            }
            self.chatStore.appendTransferredAttachments(attachments, scope: scope.session)
        } catch {
            if self.canPresentAttachmentTransferError(scope: scope), !isRequestCancellationError(error: error) {
                self.handleFileImportFailure(error)
            }
        }
    }

    private func isAttachmentTransferAccountCurrent(scope: AIChatAttachmentTransferScope) -> Bool {
        let access = self.chatStore.currentAccessContext()
        return scope.cloudState == access.cloudState && scope.linkedUserId == access.linkedUserId
            && scope.cloudServerIdentityRevision == self.flashcardsStore.cloudServerIdentityRevision
    }

    func isAttachmentTransferScopeCurrent(scope: AIChatAttachmentTransferScope) -> Bool {
        scope.session == self.chatStore.currentSessionScope() && self.isAttachmentTransferAccountCurrent(scope: scope)
    }

    func canPresentAttachmentTransferError(scope: AIChatAttachmentTransferScope) -> Bool {
        self.isPresentationActive && self.isAttachmentTransferScopeCurrent(scope: scope)
    }

    private func captureAttachmentTransferScope() -> AIChatAttachmentTransferScope {
        let access = self.chatStore.currentAccessContext()
        return AIChatAttachmentTransferScope(
            session: self.chatStore.currentSessionScope(),
            cloudState: access.cloudState,
            linkedUserId: access.linkedUserId,
            cloudServerIdentityRevision: self.flashcardsStore.cloudServerIdentityRevision
        )
    }

    func attachItemProviders(_ itemProviders: [NSItemProvider]) {
        self.loadAttachmentTransfer { scope in
            await self.handleAttachmentItemProviders(itemProviders, scope: scope)
        }
    }

    @discardableResult
    func loadAttachmentTransfer(_ operation: @escaping @MainActor (AIChatAttachmentTransferScope) async -> Void) -> Bool {
        guard self.chatStore.canAttachToDraft else {
            return false
        }
        if self.chatStore.chatSessionId.isEmpty {
            self.chatStore.prepareExplicitRemoteSessionProvisioning(sessionId: makeAIChatSessionId())
        }
        let scope = self.captureAttachmentTransferScope()
        let transferId = UUID()
        self.chatStore.activeAttachmentTransfers[transferId] = Task { @MainActor in
            defer {
                self.chatStore.activeAttachmentTransfers[transferId] = nil
                if self.chatStore.activeAttachmentTransferCount == 0 && self.chatStore.resumesAfterAttachmentTransfer {
                    self.chatStore.resumesAfterAttachmentTransfer = false
                    self.chatStore.resumeVisibleSessionIfNeeded()
                }
            }
            await operation(scope)
        }
        return true
    }

    func handleAttachmentMenuAction(_ action: AIChatAttachmentMenuAction) {
        guard self.chatStore.canAttachToDraft else {
            return
        }
        guard self.ensureExternalAIConsent(), self.canAddUploads(1) else {
            return
        }
        self.isComposerFocused = false

        let pickerScope = self.captureAttachmentTransferScope()
        switch action {
        case .takePhoto:
            Task {
                await self.presentCameraIfAvailable(scope: pickerScope)
            }
        case .choosePhoto:
            self.photoPickerScope = pickerScope
            self.isPhotoPickerPresented = true
            Analytics.track(.filePickerOpened(origin: .chat, kind: .photoLibrary), screen: .ai)
        case .chooseFile:
            self.fileImporterScope = pickerScope
            self.isFileImporterPresented = true
            Analytics.track(.filePickerOpened(origin: .chat, kind: .document), screen: .ai)
        }
    }

    @MainActor
    func presentCameraIfAvailable(scope: AIChatAttachmentTransferScope) async {
        let initialStatus = UIImagePickerController.isSourceTypeAvailable(.camera)
            ? accessPermissionStatus(kind: .camera)
            : .unavailable
        let requestedStatus = initialStatus == .askEveryTime
            ? await requestAccessPermission(kind: .camera)
            : nil
        let presentationResult = aiChatCameraPresentationResult(
            initialStatus: initialStatus,
            requestedStatus: requestedStatus
        )
        guard self.canPresentAttachmentTransferError(scope: scope),
              self.ensureExternalAIConsent() else { return }
        switch presentationResult {
        case .present:
            self.cameraPickerScope = scope
            self.isCameraPresented = true
            Analytics.track(.filePickerOpened(origin: .chat, kind: .camera), screen: .ai)
        case .stopSilently:
            return
        case .showAlert(let alert):
            self.chatStore.showAlert(alert)
        }
    }

    func handleFileImportFailure(_ error: Error) {
        self.chatStore.showAlert(aiChatFileImportAlert(error: error))
    }
}

/// Refuses drags that carry no file or image, such as selected text or a link, so the overlay never shows for them,
/// and every drag while attaching is blocked, so the system shows its "not allowed" state.
struct AIChatAttachmentDropDelegate: DropDelegate {
    @Binding var isTargeted: Bool
    let canAttachToDraft: Bool
    let onDrop: @MainActor ([NSItemProvider]) -> Void

    func validateDrop(info: DropInfo) -> Bool {
        self.canAttachToDraft && info.itemProviders(for: [.item]).contains { itemProvider in
            aiChatItemProviderCanMakeAttachment(itemProvider: itemProvider)
        }
    }

    func dropEntered(info: DropInfo) {
        self.isTargeted = true
    }

    func dropExited(info: DropInfo) {
        self.isTargeted = false
    }

    func performDrop(info: DropInfo) -> Bool {
        self.isTargeted = false
        guard self.canAttachToDraft else {
            return false
        }
        self.onDrop(info.itemProviders(for: [.item]))
        return true
    }
}
