import SwiftUI

func reviewCardEditorDidDismiss() {
    Analytics.trackScreenViewedOnDismiss(of: .cardEditor, restoring: .review)
}

struct ReviewCardEditor: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(FlashcardsStore.self) private var store

    private let card: Card
    private let scope: ReviewStudyScope?
    private let availableTagSuggestions: [TagSuggestion]
    private let onEditWithAI: (AIChatCardReference) -> Void

    @State private var formState: CardFormState
    @State private var errorMessage = ""

    init(
        card: Card,
        scope: ReviewStudyScope?,
        availableTagSuggestions: [TagSuggestion],
        onEditWithAI: @escaping (AIChatCardReference) -> Void
    ) {
        self.card = card
        self.scope = scope
        self.availableTagSuggestions = availableTagSuggestions
        self.onEditWithAI = onEditWithAI
        self._formState = State(initialValue: CardFormState(
            editorSessionId: UUID(),
            readOnlyMetadata: cardEditorReadOnlyMetadata(card: card),
            frontText: card.frontText,
            backText: card.backText,
            frontTextSelection: nil,
            backTextSelection: nil,
            observedFrontText: card.frontText,
            observedBackText: card.backText,
            observedTags: card.tags,
            tags: card.tags,
            status: card.status,
            observedStatus: card.status,
            mediaAssetIdsReadyForUpload: []
        ))
    }

    var body: some View {
        NavigationStack(path: self.$formState.navigationPath) {
            CardEditorScreen(
                title: String(localized: "Edit card", table: "ReviewCards"),
                errorMessage: self.errorMessage,
                availableTagSuggestions: self.availableTagSuggestions,
                formState: self.$formState,
                onEditWithAI: self.editWithAI,
                onCancel: { self.dismiss() },
                onSave: self.save,
                onDelete: self.delete
            )
        }
        .macModalSheetNavigation()
        .modifier(CardEditorKeyboardModifier(
            isEnabled: self.store.presentedTechnicalError == nil,
            isSummaryVisible: self.formState.navigationPath.isEmpty,
            onCancel: { self.dismiss() },
            onSave: self.save
        ))
        .technicalErrorSheet(store: self.store)
        .interactiveDismissDisabled()
        .onAppear { Analytics.trackScreenViewed(.cardEditor) }
        .onChange(of: self.store.localReadVersion, initial: true) {
            do {
                let context = try self.requireEditorContext()
                let card = try context.database.loadActiveCard(workspaceId: context.workspaceId, cardId: self.card.cardId)
                self.formState = cardFormStateByReconcilingSyncedCard(formState: self.formState, refreshedCard: card)
            } catch {
                self.presentError(error)
            }
        }
    }

    private func requireEditorContext() throws -> LocalMutationContext {
        let context = try requireLocalMutationContext(database: self.store.database, workspace: self.store.workspace)
        guard context.workspaceId == self.card.workspaceId,
              let scope = self.scope, let current = self.store.reviewStudyScope, scope.sharesWorkspace(with: current) else {
            throw LocalStoreError.validation(String(localized: "Card not found.", table: "ReviewCards"))
        }
        return context
    }

    private func saveCard() throws -> Card {
        _ = try self.requireEditorContext()
        return try self.store.editCard(
            cardId: self.card.cardId,
            patch: self.formState.editPatch,
            mediaAssetIdsReadyForUpload: self.formState.mediaAssetIdsReadyForUpload
        )
    }

    private func save() {
        do {
            _ = try self.saveCard()
            self.dismiss()
        } catch {
            self.presentError(error)
        }
    }

    private func delete() {
        do {
            _ = try self.requireEditorContext()
            try self.store.deleteCard(cardId: self.card.cardId)
            self.dismiss()
        } catch {
            self.presentError(error)
        }
    }

    private func editWithAI() {
        do {
            let context = try self.requireEditorContext()
            let card = self.formState.editPatch.isEmpty
                ? try context.database.loadActiveCard(workspaceId: context.workspaceId, cardId: self.card.cardId)
                : try self.saveCard()
            self.dismiss()
            self.onEditWithAI(AIChatCardReference(
                cardId: card.cardId, frontText: card.frontText, backText: card.backText, tags: card.tags
            ))
        } catch {
            self.presentError(error)
        }
    }

    private func presentError(_ error: Error) {
        if let message = cardEditorInlineErrorMessage(error: error) {
            self.errorMessage = message
        } else {
            self.errorMessage = ""
            self.store.presentTechnicalError(error)
        }
    }
}
