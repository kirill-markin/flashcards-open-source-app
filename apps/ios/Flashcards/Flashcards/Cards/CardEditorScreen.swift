import Foundation
import PhotosUI
import SwiftUI

private let reviewCardsStringsTableName: String = "ReviewCards"
private let cardEditorManagedImagePreviewWidth: CGFloat = 176
private let cardEditorManagedImagePreviewHeight: CGFloat = 128
private let cardEditorTextAreaCornerRadius: CGFloat = reviewContentSurfaceCornerRadius
private let cardEditorManagedImagePreviewCornerRadius: CGFloat = cardEditorTextAreaCornerRadius / 2

struct CardFormState {
    // Retain the active field alongside its draft when native sheet bounds change.
    var navigationPath = NavigationPath()
    var editorSessionId: UUID
    var readOnlyMetadata: CardEditorReadOnlyMetadata?
    var frontText: String
    var backText: String
    var frontTextSelection: TextSelection?
    var backTextSelection: TextSelection?
    var observedFrontText: String?
    var observedBackText: String?
    var observedTags: [String]
    var tags: [String]
    var status: CardStatus = .active
    var observedStatus: CardStatus = .active
    var mediaAssetIdsReadyForUpload: Set<String>

    var statusChange: CardStatus? {
        self.status == self.observedStatus ? nil : self.status
    }

    var editPatch: CardEditorPatch {
        CardEditorPatch(
            front: self.textEdit(draft: self.frontText, observed: self.observedFrontText),
            back: self.textEdit(draft: self.backText, observed: self.observedBackText),
            tags: self.tags == self.observedTags ? nil : CardTagsEdit(draft: self.tags, observed: self.observedTags),
            status: self.statusChange
        )
    }

    private func textEdit(draft: String, observed: String?) -> CardTextEdit? {
        guard let observed,
              draft.trimmingCharacters(in: .whitespacesAndNewlines)
                  != observed.trimmingCharacters(in: .whitespacesAndNewlines) else {
            return nil
        }
        return CardTextEdit(draft: draft, observed: observed)
    }
}

func cardEditorInlineErrorMessage(error: Error) -> String? {
    guard let localStoreError = error as? LocalStoreError else {
        return nil
    }

    switch localStoreError {
    case .validation:
        return Flashcards.errorMessage(error: error)
    case .notFound:
        return String(localized: "Card not found.", table: "ReviewCards")
    case .database, .storageFull, .uninitialized:
        return nil
    }
}

func cardFormStateByReconcilingSyncedCard(
    formState: CardFormState,
    refreshedCard: Card
) -> CardFormState {
    var nextFormState = formState
    let refreshedMetadata = cardEditorReadOnlyMetadata(card: refreshedCard)
    if formState.readOnlyMetadata?.maintenanceScope == refreshedMetadata.maintenanceScope {
        nextFormState.readOnlyMetadata = refreshedMetadata
    }

    let patch = formState.editPatch
    if let observedFrontText = formState.observedFrontText {
        let reconciliation = reconcileCardEditorText(
            edit: patch.front,
            draft: formState.frontText,
            selection: formState.frontTextSelection,
            observed: observedFrontText,
            refreshed: refreshedCard.frontText
        )
        nextFormState.frontText = reconciliation.text
        nextFormState.frontTextSelection = reconciliation.selection
    }

    if let observedBackText = formState.observedBackText {
        let reconciliation = reconcileCardEditorText(
            edit: patch.back,
            draft: formState.backText,
            selection: formState.backTextSelection,
            observed: observedBackText,
            refreshed: refreshedCard.backText
        )
        nextFormState.backText = reconciliation.text
        nextFormState.backTextSelection = reconciliation.selection
    }

    nextFormState.observedFrontText = refreshedCard.frontText
    nextFormState.observedBackText = refreshedCard.backText
    nextFormState.tags = reconcileDraftTags(
        draftTags: formState.tags,
        observedTags: formState.observedTags,
        refreshedTags: refreshedCard.tags
    )
    nextFormState.observedTags = refreshedCard.tags
    nextFormState.status = formState.statusChange ?? refreshedCard.status
    nextFormState.observedStatus = refreshedCard.status
    return nextFormState
}

private func reconcileCardEditorText(
    edit: CardTextEdit?,
    draft: String,
    selection: TextSelection?,
    observed: String,
    refreshed: String
) -> CardEditorTextReconciliation {
    guard let edit else {
        return CardEditorTextReconciliation(text: refreshed, selection: draft == refreshed ? selection : nil)
    }
    return cardEditorTextByReconcilingMediaLifecycle(
        text: edit.draft,
        selection: selection,
        observedText: observed,
        refreshedText: refreshed
    )
}

private enum CardTextField: String, Hashable {
    case front
    case back

    var title: String {
        switch self {
        case .front:
            return String(localized: "Front", table: reviewCardsStringsTableName)
        case .back:
            return String(localized: "Back", table: reviewCardsStringsTableName)
        }
    }

    var accessibilityIdentifier: String {
        switch self {
        case .front:
            return UITestIdentifier.cardEditorFrontTextEditor
        case .back:
            return UITestIdentifier.cardEditorBackTextEditor
        }
    }

    var reviewSurfaceStyle: ReviewCardSurfaceStyle {
        switch self {
        case .front:
            return .front
        case .back:
            return .back
        }
    }
}

private enum CardEditorDestination: Hashable {
    case text(CardTextField)
    case tags
}

struct CardEditorScreen: View {
    @State private var isDeleteConfirmationPresented: Bool = false

    let title: String
    let errorMessage: String
    let availableTagSuggestions: [TagSuggestion]
    @Binding var formState: CardFormState
    let onEditWithAI: (() -> Void)?
    let onCancel: () -> Void
    let onSave: () -> Void
    let onDelete: () -> Void

    var body: some View {
        ReadableContentLayout(
            maxWidth: flashcardsReadableFormMaxWidth,
            horizontalPadding: 0
        ) {
            Form {
                if errorMessage.isEmpty == false {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(.red)
                    }
                }

                if let onEditWithAI {
                    Section {
                        Button(String(localized: "Edit with AI", table: reviewCardsStringsTableName)) {
                            Analytics.track(.reviewCardAIRequested, screen: .cardEditor)
                            onEditWithAI()
                        }
                        .accessibilityIdentifier(UITestIdentifier.cardEditorEditWithAIButton)
                    }
                }

                Section {
                    NavigationLink(value: CardEditorDestination.text(.front)) {
                        CardTextPreviewRow(
                            field: .front,
                            text: formState.frontText
                        )
                    }
                    .accessibilityIdentifier(UITestIdentifier.cardEditorFrontRow)

                    NavigationLink(value: CardEditorDestination.text(.back)) {
                        CardTextPreviewRow(
                            field: .back,
                            text: formState.backText
                        )
                    }
                    .accessibilityIdentifier(UITestIdentifier.cardEditorBackRow)
                } header: {
                    Text(String(localized: "Text", table: reviewCardsStringsTableName))
                }

                Section {
                    NavigationLink(value: CardEditorDestination.tags) {
                        TagsFieldRow(summary: localizedTagSelectionSummary(tags: formState.tags))
                    }

                    if let readOnlyMetadata = formState.readOnlyMetadata {
                        Picker(selection: $formState.status) {
                            Text(localizedCardStatus(.active)).tag(CardStatus.active)
                            Text(localizedCardStatus(.suspended)).tag(CardStatus.suspended)
                        } label: {
                            Label(
                                String(localized: "cards.study_status", defaultValue: "Study status", table: reviewCardsStringsTableName),
                                systemImage: "pause.circle"
                            )
                        }
                        .accessibilityIdentifier(UITestIdentifier.cardEditorStatusPicker)

                        LabeledContent {
                            Text(localizedCardDueValue(dueAt: readOnlyMetadata.dueAt))
                                .foregroundStyle(.secondary)
                        } label: {
                            Label(String(localized: "Due", table: reviewCardsStringsTableName), systemImage: "clock")
                        }

                        LabeledContent {
                            Text(localizedCardCountValue(count: readOnlyMetadata.reps))
                                .foregroundStyle(.secondary)
                        } label: {
                            Label(String(localized: "Reps", table: reviewCardsStringsTableName), systemImage: "arrow.clockwise")
                        }

                        LabeledContent {
                            Text(localizedCardCountValue(count: readOnlyMetadata.lapses))
                                .foregroundStyle(.secondary)
                        } label: {
                            Label(String(localized: "Lapses", table: reviewCardsStringsTableName), systemImage: "exclamationmark.circle")
                        }
                    }
                } header: {
                    Text(String(localized: "Metadata", table: reviewCardsStringsTableName))
                }

                if let metadata = formState.readOnlyMetadata {
                    Section {
                        CardMaintenanceButton(scope: metadata.maintenanceScope, isAvailable: true, onDismiss: {}, onCompleted: {})

                        Button(String(localized: "Delete card", table: reviewCardsStringsTableName), role: .destructive) {
                            self.isDeleteConfirmationPresented = true
                        }
                    } header: {
                        Text(String(localized: "Actions", table: reviewCardsStringsTableName))
                    }
                }
            }
        }
        .navigationDestination(for: CardEditorDestination.self) { destination in
            switch destination {
            case .text(let field):
                CardTextEditorScreen(
                    field: field,
                    text: field == .front ? $formState.frontText : $formState.backText,
                    textSelection: field == .front ? $formState.frontTextSelection : $formState.backTextSelection,
                    editorSessionId: $formState.editorSessionId,
                    mediaAssetIdsReadyForUpload: $formState.mediaAssetIdsReadyForUpload
                )
            case .tags:
                TagPickerView(
                    selectedTags: $formState.tags,
                    suggestions: availableTagSuggestions
                )
            }
        }
        .navigationTitle(title)
        .alert(String(localized: "Delete this card?", table: reviewCardsStringsTableName), isPresented: self.$isDeleteConfirmationPresented) {
            Button(String(localized: "Cancel", table: reviewCardsStringsTableName), role: .cancel) {}
            Button(String(localized: "Delete", table: reviewCardsStringsTableName), role: .destructive, action: onDelete)
        } message: {
            Text(String(localized: "Deleting removes this card from the local list and from the next sync.", table: reviewCardsStringsTableName))
        }
        .accessibilityIdentifier(UITestIdentifier.cardEditorScreen)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                self.cancelButton
                    .reviewCardsShortcutHelp(key: "⎋")
                    .accessibilityIdentifier(UITestIdentifier.cardEditorCancelButton)
            }

            ToolbarItem(placement: .confirmationAction) {
                self.saveButton
                    .reviewCardsShortcutHelp(key: "⌘S")
                    .accessibilityIdentifier(UITestIdentifier.cardEditorSaveButton)
            }
        }
    }

    private var cancelButton: some View {
        let button = Button(String(localized: "Cancel", table: reviewCardsStringsTableName), action: onCancel)
        #if targetEnvironment(macCatalyst)
        return button
        #else
        return button.keyboardShortcut(.cancelAction)
        #endif
    }

    private var saveButton: some View {
        let button = Button(String(localized: "Save", table: reviewCardsStringsTableName), action: onSave)
        #if targetEnvironment(macCatalyst)
        return button
        #else
        return button.keyboardShortcut("s", modifiers: .command)
        #endif
    }
}

private struct CardTextPreviewRow: View {
    let field: CardTextField
    let text: String

    var body: some View {
        let previewText = formatCardTextPreview(text: self.text)
        VStack(alignment: .leading, spacing: 6) {
            Text(field.title)
                .font(.body)
                .foregroundStyle(.secondary)

            MathContentText(
                text: previewText.text,
                color: self.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? .tertiaryLabel : .label,
                lineLimit: 3,
                parsedBlocks: previewText.mathBlocks
            )
        }
        .padding(.vertical, 4)
    }
}

private struct CardTextEditorScreen: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(\.scenePhase) private var scenePhase

    let field: CardTextField
    @Binding var text: String
    @Binding var textSelection: TextSelection?
    @Binding var editorSessionId: UUID
    @Binding var mediaAssetIdsReadyForUpload: Set<String>
    @FocusState private var isTextEditorFocused: Bool
    @State private var isEditorVisible: Bool = false
    @State private var isPhotoPickerPresented: Bool = false
    @State private var selectedPhotoItem: PhotosPickerItem?
    @State private var isImportingImage: Bool = false
    @State private var imageImportTask: Task<Void, Never>?
    @State private var activeImageImportId: UUID?
    @State private var imageImportErrorMessage: String = ""
    @State private var isImageImportErrorPresented: Bool = false

    private var managedImageReferences: [CardEditorManagedImageReference] {
        cardEditorManagedImageReferences(text: self.text)
    }

    var body: some View {
        ReadableContentLayout(
            maxWidth: flashcardsReadableFormMaxWidth,
            horizontalPadding: 16
        ) {
            VStack(alignment: .leading, spacing: 12) {
                TextEditor(text: self.diagnosticTextBinding, selection: self.diagnosticSelectionBinding)
                    .scrollContentBackground(.hidden)
                    .focused(self.$isTextEditorFocused)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    .padding(12)
                    .background(.thinMaterial, in: RoundedRectangle(cornerRadius: cardEditorTextAreaCornerRadius, style: .continuous))
                    .accessibilityIdentifier(self.field.accessibilityIdentifier)

                if self.isImportingImage {
                    CardEditorImageProcessingView()
                }

                if self.managedImageReferences.isEmpty == false {
                    CardEditorManagedImageReferenceStrip(
                        references: self.managedImageReferences,
                        surfaceStyle: self.field.reviewSurfaceStyle,
                        onRemove: { reference in
                            let beforeCount = self.text.utf16.count
                            let removal = cardEditorTextByRemovingManagedImageReference(
                                text: self.text,
                                selection: self.textSelection,
                                mediaAssetId: reference.mediaAssetId,
                                occurrence: reference.occurrence
                            )
                            self.recordEditing(operation: .imageRemoval, phase: .before, beforeCount: beforeCount, afterCount: removal.text.utf16.count, isVisible: true)
                            self.text = removal.text
                            self.textSelection = removal.selection
                            self.recordEditing(operation: .imageRemoval, phase: .after, beforeCount: beforeCount, afterCount: self.text.utf16.count, isVisible: true)
                        }
                    )
                }
            }
        }
        .padding(.vertical, 16)
        .navigationTitle(self.field.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                self.addImageToolbarItem
            }
        }
        .photosPicker(
            isPresented: self.$isPhotoPickerPresented,
            selection: self.$selectedPhotoItem,
            matching: .images,
            preferredItemEncoding: .current,
            photoLibrary: .shared()
        )
        .alert(
            String(localized: "Image couldn't be inserted", table: reviewCardsStringsTableName),
            isPresented: self.$isImageImportErrorPresented
        ) {
            Button(String(localized: "Close", table: reviewCardsStringsTableName), role: .cancel) {}
        } message: {
            Text(self.imageImportErrorMessage)
        }
        .onChange(of: self.selectedPhotoItem) { _, newItem in
            guard let newItem else {
                return
            }

            self.startImageImport(item: newItem)
        }
        .onChange(of: self.editorSessionId) { _, _ in
            self.cancelImageImport()
            self.clearSelectedPhotoItem()
        }
        .onAppear {
            self.isEditorVisible = true
            self.recordEditing(operation: .presentation, phase: .before, beforeCount: self.text.utf16.count, afterCount: self.text.utf16.count, isVisible: true)
            self.isTextEditorFocused = true
        }
        .onChange(of: self.isTextEditorFocused) { _, _ in
            self.recordEditing(operation: .focus, phase: .after, beforeCount: self.text.utf16.count, afterCount: self.text.utf16.count, isVisible: self.isEditorVisible)
        }
        .onChange(of: self.scenePhase) { _, _ in
            self.recordEditing(operation: .scene, phase: .after, beforeCount: self.text.utf16.count, afterCount: self.text.utf16.count, isVisible: self.isEditorVisible)
        }
        .onDisappear {
            self.isEditorVisible = false
            self.recordEditing(operation: .presentation, phase: .after, beforeCount: self.text.utf16.count, afterCount: self.text.utf16.count, isVisible: false)
            self.cancelImageImport()
            self.clearSelectedPhotoItem()
        }
    }

    private var diagnosticTextBinding: Binding<String> {
        Binding(get: { self.text }, set: { value in
            let beforeCount = self.text.utf16.count
            self.recordEditing(operation: .input, phase: .before, beforeCount: beforeCount, afterCount: value.utf16.count, isVisible: true)
            self.text = value
            self.recordEditing(operation: .input, phase: .after, beforeCount: beforeCount, afterCount: value.utf16.count, isVisible: true)
        })
    }

    private var diagnosticSelectionBinding: Binding<TextSelection?> {
        Binding(get: { self.textSelection }, set: { value in
            self.textSelection = value
            self.recordEditing(operation: .selection, phase: .after, beforeCount: self.text.utf16.count, afterCount: self.text.utf16.count, isVisible: true)
        })
    }

    private func recordEditing(
        operation: NativeEditorOperation, phase: NativeEditorPhase,
        beforeCount: Int, afterCount: Int, isVisible: Bool
    ) {
        FlashcardsObservability.addBreadcrumb(.nativeEditor(NativeEditorObservation(
            editor: self.field == .front ? .cardFront : .cardBack,
            operation: operation, phase: phase,
            beforeUTF16Count: beforeCount, afterUTF16Count: afterCount,
            selectionKind: NativeEditorSelectionKind(self.textSelection),
            presentation: NativeEditorPresentation(
                host: .cardEditor, hostTab: nil, isFocused: self.isTextEditorFocused,
                isVisible: isVisible, isSceneActive: self.scenePhase == .active
            )
        )))
    }

    private var addImageToolbarItem: some View {
        Button {
            self.isPhotoPickerPresented = true
        } label: {
            if self.isImportingImage {
                ProgressView()
                    .controlSize(.small)
            } else {
                Image(systemName: "photo.badge.plus")
            }
        }
        .disabled(self.isImportingImage)
        .accessibilityLabel(
            self.isImportingImage
                ? String(localized: "Processing image...", table: reviewCardsStringsTableName)
                : String(localized: "Add image", table: reviewCardsStringsTableName)
        )
    }

    private func startImageImport(item: PhotosPickerItem) {
        self.cancelImageImport()
        let importId = UUID()
        let editorSessionId = self.editorSessionId
        let insertionAnchor = cardEditorMarkdownInsertionAnchor(
            text: self.text,
            selection: self.textSelection
        )
        self.activeImageImportId = importId
        self.isImportingImage = true
        self.imageImportTask = Task { @MainActor in
            await self.handleSelectedPhotoItem(
                item,
                editorSessionId: editorSessionId,
                importId: importId,
                insertionAnchor: insertionAnchor
            )
        }
    }

    private func cancelImageImport() {
        self.imageImportTask?.cancel()
        self.imageImportTask = nil
        self.activeImageImportId = nil
        self.isImportingImage = false
    }

    private func clearSelectedPhotoItem() {
        self.selectedPhotoItem = nil
    }

    private func handleSelectedPhotoItem(
        _ item: PhotosPickerItem,
        editorSessionId: UUID,
        importId: UUID,
        insertionAnchor: CardEditorMarkdownInsertionAnchor
    ) async {
        defer {
            self.completeImageImport(editorSessionId: editorSessionId, importId: importId)
        }

        do {
            let sourceImageData = try await item.loadTransferable(type: Data.self)
            try Task.checkCancellation()
            guard self.isCurrentImageImport(editorSessionId: editorSessionId, importId: importId) else {
                return
            }
            guard let sourceImageData else {
                self.presentImageImportError(
                    message: String(
                        localized: "Selected photo couldn't be read. Choose a different image.",
                        table: reviewCardsStringsTableName
                    )
                )
                // A picked item that hands back no data is one this client cannot read, which is
                // what `unsupportedType` means here.
                Analytics.track(.mediaUploadFailed(reason: .unsupportedType), screen: .cardEditor)
                return
            }

            try Task.checkCancellation()
            let preparedImage = try await prepareManagedImageDataInBackground(sourceImageData: sourceImageData)
            try Task.checkCancellation()
            guard self.isCurrentImageImport(editorSessionId: editorSessionId, importId: importId) else {
                return
            }
            let authoringResult = try self.store.authorCardEditorManagedImage(
                preparedImage: preparedImage,
                altText: String(localized: "Managed image", table: reviewCardsStringsTableName)
            )
            try Task.checkCancellation()
            guard self.isCurrentImageImport(editorSessionId: editorSessionId, importId: importId) else {
                return
            }
            self.mediaAssetIdsReadyForUpload.insert(authoringResult.mediaAsset.mediaAssetId)
            let beforeCount = self.text.utf16.count
            let insertion = cardEditorTextByInsertingMarkdown(
                text: self.text,
                markdown: authoringResult.markdown,
                insertionAnchor: insertionAnchor
            )
            self.recordEditing(operation: .imageInsertion, phase: .before, beforeCount: beforeCount, afterCount: insertion.text.utf16.count, isVisible: true)
            self.text = insertion.text
            self.textSelection = insertion.selection
            self.recordEditing(operation: .imageInsertion, phase: .after, beforeCount: beforeCount, afterCount: self.text.utf16.count, isVisible: true)
            // Reported where the image reaches the card's text, never where the picker was opened.
            Analytics.track(.mediaAttached(source: .photoLibrary, screen: .cardEditor))
        } catch is CancellationError {
            // Reports nothing: this import was superseded by the next one or by the editor going
            // away, which is not a person cancelling an attachment.
            return
        } catch {
            guard self.isCurrentImageImport(editorSessionId: editorSessionId, importId: importId) else {
                return
            }
            self.presentImageImportError(message: cardEditorImageImportFailureMessage(error: error))
            Analytics.track(
                .mediaUploadFailed(reason: analyticsMediaUploadFailureReason(error: error)),
                screen: .cardEditor
            )
        }
    }

    private func completeImageImport(editorSessionId: UUID, importId: UUID) {
        guard self.isCurrentImageImport(editorSessionId: editorSessionId, importId: importId) else {
            return
        }

        self.imageImportTask = nil
        self.activeImageImportId = nil
        self.isImportingImage = false
        self.clearSelectedPhotoItem()
    }

    private func isCurrentImageImport(editorSessionId: UUID, importId: UUID) -> Bool {
        self.editorSessionId == editorSessionId && self.activeImageImportId == importId
    }

    private func presentImageImportError(message: String) {
        self.imageImportErrorMessage = message
        self.isImageImportErrorPresented = true
    }
}

private struct CardEditorImageProcessingView: View {
    var body: some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
            Text(String(localized: "Processing image...", table: reviewCardsStringsTableName))
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}

private struct CardEditorManagedImageReferenceStrip: View {
    let references: [CardEditorManagedImageReference]
    let surfaceStyle: ReviewCardSurfaceStyle
    let onRemove: (CardEditorManagedImageReference) -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack(alignment: .top, spacing: 12) {
                ForEach(references) { reference in
                    CardEditorManagedImagePreview(
                        reference: reference,
                        surfaceStyle: self.surfaceStyle,
                        onRemove: {
                            self.onRemove(reference)
                        }
                    )
                }
            }
            .padding(.horizontal, 2)
            .padding(.vertical, 2)
        }
        .scrollIndicators(.hidden)
    }
}

private struct CardEditorManagedImagePreview: View {
    let reference: CardEditorManagedImageReference
    let surfaceStyle: ReviewCardSurfaceStyle
    let onRemove: () -> Void

    var body: some View {
        ZStack(alignment: .topTrailing) {
            ReviewManagedMediaView(
                reference: self.reference.reviewReference,
                surfaceStyle: self.surfaceStyle
            )
            .frame(
                width: cardEditorManagedImagePreviewWidth,
                height: cardEditorManagedImagePreviewHeight,
                alignment: .center
            )
            .clipShape(RoundedRectangle(cornerRadius: cardEditorManagedImagePreviewCornerRadius, style: .continuous))

            Button(role: .destructive, action: self.onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .font(.title3)
                    .symbolRenderingMode(.hierarchical)
                    .foregroundStyle(.secondary)
                    .background(.regularMaterial, in: Circle())
                    .frame(minWidth: appMinimumTouchTarget, minHeight: appMinimumTouchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(6)
            .accessibilityLabel(String(localized: "Remove image reference", table: reviewCardsStringsTableName))
        }
        .frame(
            width: cardEditorManagedImagePreviewWidth,
            height: cardEditorManagedImagePreviewHeight,
            alignment: .center
        )
    }
}

private func formatCardTextPreview(text: String) -> ReviewPreviewText {
    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        let placeholder = String(localized: "Tap to edit", table: reviewCardsStringsTableName)
        return ReviewPreviewText(text: placeholder, mathBlocks: [.markdown(placeholder)])
    }

    return makeReviewPreviewText(text: text)
}

private func cardEditorImageImportFailureMessage(error: Error) -> String {
    String(
        format: String(localized: "Image couldn't be inserted. %@", table: reviewCardsStringsTableName),
        locale: Locale.current,
        Flashcards.errorMessage(error: error)
    )
}
