import SwiftUI
import UniformTypeIdentifiers

struct WorkspaceAIImportView: View {
    let source: AIImportSource

    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel

    @State private var selectedFiles: [WorkspaceAIImportFile] = []
    @State private var pastedText: String = ""
    @State private var isDropTargeted: Bool = false
    @State private var isFileImporterPresented: Bool = false
    @State private var stagingTask: Task<Void, Never>?
    @State private var dropTask: Task<Void, Never>?
    @State private var errorMessage: String?

    private var isBusy: Bool {
        self.stagingTask != nil || self.dropTask != nil
    }

    private var quizletText: String? {
        guard self.source == .quizlet, !self.pastedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        return self.pastedText
    }

    private var attachmentCount: Int {
        self.selectedFiles.count + (self.quizletText == nil ? 0 : 1)
    }

    private var canStartImport: Bool {
        !self.isBusy && self.navigation.aiImportRequest == nil && (1...aiChatMaximumUploadsPerTurn).contains(self.attachmentCount)
    }

    private var importerContentTypes: [UTType] {
        aiChatImporterContentTypes() + [.image]
    }

    var body: some View {
        List {
            if self.attachmentCount > aiChatMaximumUploadsPerTurn {
                Text(aiChatTooManyUploadsMessage())
                    .foregroundStyle(.red)
            } else if let errorMessage = self.errorMessage {
                Text(errorMessage)
                    .foregroundStyle(.red)
            }

            self.filesSection
            if self.source == .quizlet {
                self.pastedTextSection
            }

            Section {
                Button(action: self.startImport) {
                    HStack {
                        if self.stagingTask != nil {
                            ProgressView()
                        }
                        Text(aiSettingsLocalized("settings.workspace.import.anki.start", "Start Import"))
                    }
                }
                .disabled(!self.canStartImport)
            }
        }
        .listStyle(.insetGrouped)
        .nativeNavigationTitle(self.source.localizedTitle)
        #if !targetEnvironment(macCatalyst)
        .toolbar {
            AICompanionToolbarItem()
        }
        #endif
        .fileImporter(
            isPresented: self.$isFileImporterPresented,
            allowedContentTypes: self.importerContentTypes,
            allowsMultipleSelection: true,
            onCompletion: self.handleFileImporterResult
        )
        .onDisappear {
            self.stagingTask?.cancel()
            self.dropTask?.cancel()
            self.clearSelectedFiles()
        }
    }

    private var filesSection: some View {
        Section {
            Button {
                self.isFileImporterPresented = true
                Analytics.track(
                    .filePickerOpened(origin: .importData(.aiImport(self.source)), kind: .document),
                    screen: .libraryImportSource
                )
            } label: {
                Label {
                    Text(aiSettingsLocalized("settings.workspace.import.aiImport.choose", "Choose files"))
                } icon: {
                    if self.dropTask != nil {
                        ProgressView()
                    } else {
                        Image(systemName: "doc.badge.plus")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .disabled(self.isBusy)
            .accessibilityIdentifier(UITestIdentifier.workspaceAIImportChooseFilesButton)
            .onDrop(
                of: self.importerContentTypes + [.fileURL],
                isTargeted: self.$isDropTargeted,
                perform: self.handleDrop
            )
            .listRowBackground(self.isDropTargeted && !self.isBusy ? Rectangle().fill(.dimAccent) : nil)

            ForEach(self.selectedFiles) { file in
                HStack {
                    Text(file.url.lastPathComponent)
                    Spacer()
                    Button {
                        self.selectedFiles.removeAll { $0.id == file.id }
                        file.removeStagedCopy()
                        self.errorMessage = nil
                    } label: {
                        Label(
                            aiSettingsLocalized("settings.workspace.import.anki.remove", "Remove File"),
                            systemImage: "xmark.circle"
                        )
                        .labelStyle(.iconOnly)
                    }
                    .buttonStyle(.borderless)
                    .disabled(self.isBusy)
                }
            }
        } footer: {
            Text(aiSettingsLocalizedFormat(
                "settings.workspace.import.aiImport.filesHint",
                "Attach up to %d files. You can mix formats. AI chat imports the cards into this workspace.",
                aiChatMaximumUploadsPerTurn
            ))
        }
    }

    private var pastedTextSection: some View {
        let label = aiSettingsLocalized("settings.workspace.import.aiImport.textLabel", "Exported text")
        return Section {
            TextEditor(text: self.$pastedText)
                .frame(minHeight: 160)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .disabled(self.isBusy)
                .accessibilityLabel(label)
                .accessibilityIdentifier(UITestIdentifier.workspaceAIImportTextField)
                .onChange(of: self.pastedText) {
                    self.errorMessage = nil
                }
        } header: {
            Text(label)
        } footer: {
            Text(aiSettingsLocalized(
                "settings.workspace.import.aiImport.descriptionQuizlet",
                "In Quizlet, open your set, choose Export, copy the text, and paste it here."
            ))
        }
    }

    private func handleFileImporterResult(_ result: Result<[URL], Error>) {
        guard !self.isBusy else { return }
        do {
            let files = try result.get().map { url in
                do {
                    try validateAIImportFileExtension(fileName: url.lastPathComponent)
                } catch {
                    Analytics.track(
                        .chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: aiChatSelectedFileSize(url: url)),
                        screen: .libraryImportSource
                    )
                    throw error
                }
                return WorkspaceAIImportFile(url: url, stagedDirectory: nil, sizeBytes: nil)
            }
            var selectedURLs = Set(self.selectedFiles.map(\.url))
            let addedFiles = files.filter { selectedURLs.insert($0.url).inserted }
            do {
                try self.validateSelectionCount(adding: addedFiles.count)
            } catch {
                for file in addedFiles {
                    Analytics.track(
                        .chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: aiChatSelectedFileSize(url: file.url)),
                        screen: .libraryImportSource
                    )
                }
                throw error
            }
            self.selectedFiles.append(contentsOf: addedFiles)
            self.errorMessage = nil
        } catch {
            if !isRequestCancellationError(error: error) {
                if case .failure = result {
                    Analytics.track(.chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: nil), screen: .libraryImportSource)
                }
                self.errorMessage = Flashcards.errorMessage(error: error)
            }
        }
    }

    private func handleDrop(_ items: [NSItemProvider]) -> Bool {
        guard !self.isBusy else { return false }
        let providers = items.filter(aiChatItemProviderCanMakeAttachment(itemProvider:))
        guard !providers.isEmpty else { return false }
        do {
            try self.validateSelectionCount(adding: providers.count)
        } catch {
            for _ in providers {
                Analytics.track(.chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: nil), screen: .libraryImportSource)
            }
            self.errorMessage = Flashcards.errorMessage(error: error)
            return false
        }

        let contentTypes = self.importerContentTypes
        let drops = providers.map { provider in
            let types = provider.registeredContentTypes
            let candidates: [UTType]
            if types.contains(where: { $0.conforms(to: .fileURL) }) {
                candidates = types.filter(aiChatIsSupportedDocumentType(contentType:))
            } else if provider.registeredContentTypesForOpenInPlace.isEmpty {
                candidates = Array(types.prefix(1))
            } else {
                candidates = contentTypes
            }
            return loadWorkspaceImportDrop(
                provider: provider,
                contentTypes: candidates,
                onFailure: { error, url in
                    if !isRequestCancellationError(error: error) {
                        Analytics.track(
                            .chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: url.flatMap(aiChatSelectedFileSize(url:))),
                            screen: .libraryImportSource
                        )
                    }
                },
                readFile: stageAIImportDropFile(url:fileName:)
            )
        }
        let fileTask = Task.detached(priority: .userInitiated) {
            try await collectAIImportDropFiles(drops: drops)
        }
        self.errorMessage = nil
        self.dropTask = Task {
            defer { self.dropTask = nil }
            do {
                let files = try await fileTask.value
                if Task.isCancelled {
                    files.forEach { $0.removeStagedCopy() }
                } else {
                    self.selectedFiles.append(contentsOf: files)
                    for file in files where aiChatImageFileType(fileExtension: file.url.pathExtension) == nil {
                        self.trackFileAttached(
                            format: AnalyticsAttachmentFormat(fileExtension: file.url.pathExtension),
                            sizeBytes: file.sizeBytes
                        )
                    }
                }
            } catch {
                if !Task.isCancelled {
                    self.errorMessage = Flashcards.errorMessage(error: error)
                }
            }
        }
        return true
    }

    private func trackFileAttached(format: AnalyticsAttachmentFormat, sizeBytes: Int?) {
        Analytics.track(
            .fileAttached(origin: .importData(.aiImport(self.source)), format: format, sizeBytes: sizeBytes),
            screen: .libraryImportSource
        )
    }

    private func validateSelectionCount(adding count: Int) throws {
        guard self.attachmentCount + count <= aiChatMaximumUploadsPerTurn else {
            throw AIChatAttachmentLimitError.tooManyUploads
        }
    }

    private func clearSelectedFiles() {
        self.selectedFiles.forEach { $0.removeStagedCopy() }
        self.selectedFiles = []
    }

    private func clearInput() {
        self.clearSelectedFiles()
        self.pastedText = ""
    }

    private func startImport() {
        guard self.canStartImport else {
            return
        }
        self.errorMessage = nil
        let chatStore = self.store.aiChatStore
        let accessContext = chatStore.currentAccessContext()
        guard accessContext.workspaceId != nil else {
            self.errorMessage = aiImportWorkspaceChangedMessage()
            return
        }

        let source = self.source
        let files = self.selectedFiles
        let text = self.quizletText
        Analytics.track(.importStarted(source: .aiImport(source), fileCount: self.attachmentCount), screen: .libraryImportSource)
        let fileTask = Task.detached(priority: .userInitiated) {
            try stageAIImportFiles(urls: files.map(\.url), quizletText: text)
        }
        self.stagingTask = Task {
            defer { self.stagingTask = nil }
            do {
                let attachments = try await withTaskCancellationHandler {
                    try await fileTask.value
                } onCancel: {
                    fileTask.cancel()
                }
                guard Task.isCancelled == false else {
                    aiChatRemoveAttachmentFiles(attachments: attachments)
                    return
                }
                guard accessContext == chatStore.currentAccessContext() else {
                    aiChatRemoveAttachmentFiles(attachments: attachments)
                    self.errorMessage = aiImportWorkspaceChangedMessage()
                    return
                }

                let request = AIImportPresentationRequest(
                    id: UUID(),
                    accessContext: accessContext,
                    attachments: attachments,
                    requestText: aiSettingsLocalized(
                        "settings.workspace.import.aiImport.requestOther",
                        "Import cards from the attached files into this workspace."
                    )
                )
                switch self.navigation.openAIImport(request: request) {
                case .opened:
                    for (file, attachment) in zip(files, attachments) where file.stagedDirectory == nil || attachment.isImage {
                        guard case .localFile(let fileName, _, let sizeBytes) = attachment.payload else { continue }
                        let format: AnalyticsAttachmentFormat = attachment.isImage
                            ? .image
                            : AnalyticsAttachmentFormat(fileExtension: (fileName as NSString).pathExtension)
                        self.trackFileAttached(format: format, sizeBytes: sizeBytes)
                    }
                    if text != nil, let attachment = attachments.last,
                       case .localFile(_, _, let sizeBytes) = attachment.payload {
                        self.trackFileAttached(format: .txt, sizeBytes: sizeBytes)
                    }
                    self.clearInput()
                case .catalogRequestPending:
                    aiChatRemoveAttachmentFiles(attachments: attachments)
                    self.errorMessage = String(localized: "catalog.list.ai_deck.import_blocked", table: "Foundation")
                case .importRequestPending:
                    aiChatRemoveAttachmentFiles(attachments: attachments)
                    self.errorMessage = aiImportWaitingMessage()
                }
            } catch {
                if Task.isCancelled == false {
                    self.errorMessage = Flashcards.errorMessage(error: error)
                }
            }
        }
    }
}
