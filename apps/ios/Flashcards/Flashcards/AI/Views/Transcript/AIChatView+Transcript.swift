import SwiftUI
import UIKit

enum AIChatTranscriptScrollTarget: Hashable {
    case bottom
}

extension AIChatView {
    var chatScrollSurface: some View {
        let followUpSuggestions = self.transcriptFollowUpSuggestions

        return ScrollViewReader { proxy in
            ReadableContentLayout(
                maxWidth: flashcardsReadableContentMaxWidth,
                horizontalPadding: 0
            ) {
                self.chatScrollContent(followUpSuggestions: followUpSuggestions)
            }
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .defaultScrollAnchor(.bottom, for: .alignment)
                // The zero-height structural row's gap preserves the existing bottom spacing.
                .contentMargins(.top, self.usesStudySpacing ? 20 : 12, for: .scrollContent)
                // Content margins add spacing beyond the safe area; keep zero extra on both iPad and iPhone.
                .contentMargins(.bottom, 0, for: .scrollContent)
                .contentMargins(.horizontal, 0, for: .scrollIndicators)
                .aiChatScrollViewport(layout: self.transcriptLayout)
                .onScrollGeometryChange(for: CGFloat.self) { geometry in
                    geometry.containerSize.height - geometry.contentInsets.top - geometry.contentInsets.bottom
                } action: { _, _ in
                    guard self.hasActiveUserScrollGesture == false else { return }
                    // Keep the newest message above a resized composer or keyboard; a reader's older position stays.
                    self.scrollToBottomIfNeeded(proxy: proxy, isAnimated: false)
                }
                .onScrollGeometryChange(for: CGFloat.self) { geometry in
                    geometry.contentSize.height
                } action: { previousHeight, height in
                    guard height > previousHeight, self.hasActiveUserScrollGesture == false else { return }
                    // Message updates can request a scroll before List has measured its growing rows.
                    self.scrollToBottomIfNeeded(proxy: proxy, isAnimated: false)
                }
                .onScrollGeometryChange(for: CGFloat.self) { geometry in
                    geometry.contentOffset.y
                } action: { _, _ in
                    // The place stays current while the reader scrolls, so switching sections mid-flick keeps it.
                    if self.hasActiveUserScrollGesture {
                        self.recordCompanionTranscriptPosition()
                    }
                }
                .onScrollPhaseChange { _, nextPhase, context in
                    let nextScrollState: AIChatScrollState = aiChatScrollState(
                        scrollPhase: nextPhase,
                        scrollGeometry: context.geometry,
                        bottomThreshold: aiChatAutoScrollBottomThreshold
                    )

                    // Only user-driven scrolls can detach auto-follow. Animated scrolls are
                    // app-driven and should not flip the latch while assistant content grows.
                    if nextScrollState.isUserInitiatedScroll {
                        if self.transcriptRestore != nil {
                            if self.isPresentationActive, self.isFollowUpRowVisible == nil {
                                self.isFollowUpRowVisible = false
                            }
                            self.transcriptRestore = nil
                        }
                        self.hasActiveUserScrollGesture = true
                        if nextScrollState.isNearBottom == false {
                            self.detachAutoFollow()
                            return
                        }
                    }

                    if nextPhase == .idle {
                        let didCompleteUserScrollGesture: Bool = self.hasActiveUserScrollGesture
                        self.hasActiveUserScrollGesture = false
                        // Only the reader moves the place; a list coming on screen settles before its restore.
                        defer {
                            if didCompleteUserScrollGesture {
                                self.recordCompanionTranscriptPosition()
                            }
                        }
                        guard nextScrollState.isNearBottom else {
                            if didCompleteUserScrollGesture {
                                self.detachAutoFollow()
                            }
                            return
                        }

                        self.isAutoFollowEnabled = true
                        if self.chatStore.isStreaming {
                            self.scrollToBottom(
                                proxy: proxy,
                                isAnimated: false
                            )
                        }
                        return
                    }
                }
                .overlay {
                    // Keep the empty state's internal scroll view outside transcript tracking.
                    if self.chatStore.messages.isEmpty {
                        self.emptyChatState
                    }
                }
                .contentShape(Rectangle())
                .onTapGesture {
                    self.dismissComposerFocus()
                }
                .onAppear {
                    self.restoreTranscriptPosition(proxy: proxy)
                }
                .onChange(of: self.isPresentationActive) { _, isVisible in
                    guard isVisible else {
                        return
                    }

                    self.restoreTranscriptPosition(proxy: proxy)
                }
                .onChange(of: self.chatStore.bootstrapPhase) { _, nextPhase in
                    guard nextPhase == .ready else {
                        return
                    }

                    self.scrollToBottomIfNeeded(proxy: proxy, isAnimated: false)
                }
                .onChange(of: self.isComposerFocused) { _, isFocused in
                    guard isFocused else {
                        return
                    }

                    self.scrollToBottomIfNeeded(proxy: proxy, isAnimated: false)
                }
                .onChange(of: self.chatStore.messages) { previousMessages, messages in
                    guard messages.isEmpty == false else {
                        self.isAutoFollowEnabled = true
                        self.hasActiveUserScrollGesture = false
                        self.recordCompanionTranscriptPosition()
                        return
                    }

                    guard self.isAutoFollowEnabled, self.isPresentationActive,
                          self.hasActiveUserScrollGesture == false else {
                        return
                    }
                    let didAppendTail: Bool = aiChatMessageListUpdateAppendsTail(
                        previousMessages: previousMessages,
                        nextMessages: messages
                    )
                    let didChangeTailIdentity: Bool = previousMessages.last?.id != messages.last?.id
                    let didChangeStreamingTail: Bool = self.chatStore.isStreaming
                        && aiChatMessageListUpdateChangesExistingTail(
                            previousMessages: previousMessages,
                            nextMessages: messages
                        )
                    guard didAppendTail || didChangeTailIdentity || didChangeStreamingTail else {
                        return
                    }
                    self.scrollToBottomIfNeeded(
                        proxy: proxy,
                        isAnimated: previousMessages.isEmpty == false && self.chatStore.isStreaming == false
                    )
                }
                .onChange(of: self.chatStore.isStreaming) { _, isStreaming in
                    guard isStreaming == false, self.hasActiveUserScrollGesture == false else {
                        return
                    }

                    self.scrollToBottomIfNeeded(proxy: proxy, isAnimated: true)
                }
                .onChange(of: followUpSuggestions) { _, suggestions in
                    guard suggestions.isEmpty == false, self.hasActiveUserScrollGesture == false else {
                        return
                    }

                    self.scrollToBottomIfNeeded(proxy: proxy, isAnimated: true)
                }
        }
    }

    private func updateFollowUpRowVisibility(_ visible: Bool) {
        guard self.isPresentationActive, visible || self.isFollowUpRowVisible == true else { return }
        self.isFollowUpRowVisible = visible
    }

    private func resolveRestoredFollowUpVisibility(rowID: String) {
        // List may never mount an offscreen follow-up. Let the restored row's layout deliver visibility first.
        DispatchQueue.main.async {
            guard self.isPresentationActive, self.transcriptRestore?.rowID == rowID,
                  self.transcriptLayout.hasPlacedRestoreRow(rowID), self.isFollowUpRowVisible == nil else { return }
            self.isFollowUpRowVisible = false
        }
    }

    private var transcriptFollowUpSuggestions: [AIChatComposerSuggestion] {
        guard self.frozenTranscriptMessages == nil, self.chatStore.messages.isEmpty == false else {
            return []
        }

        return self.chatStore.visibleComposerSuggestions
    }

    private func chatScrollContent(followUpSuggestions: [AIChatComposerSuggestion]) -> some View {
        let rowInsets = EdgeInsets(
            top: 0,
            leading: self.chatContentHorizontalPadding,
            bottom: 0,
            trailing: self.chatContentHorizontalPadding
        )

        return List {
            Section {
                let messages = self.frozenTranscriptMessages ?? self.chatStore.messages
                if messages.isEmpty == false {
                    let tailMessageId: String? = messages.last?.id

                    ForEach(messages) { message in
                        AIChatMessageRow(
                            message: message,
                            isRunActive: message.role == .assistant
                                && message.id == tailMessageId
                                && self.chatStore.isStreaming,
                            repairStatus: self.repairStatus(for: message),
                            showsTypingIndicator: aiChatShouldShowTypingIndicator(
                                message: message,
                                isLastMessage: message.id == tailMessageId,
                                isStreaming: self.chatStore.isStreaming,
                                optimisticAssistantMessageId: self.chatStore.optimisticOutgoingTurnState?.assistantMessageId
                            ),
                            disclosures: self.chatStore.transcriptDisclosures[message.id] ?? [:],
                            onSetDisclosure: { [chatStore = self.chatStore, messageId = message.id] key, isExpanded in
                                chatStore.setTranscriptDisclosure(messageId: messageId, key: key, isExpanded: isExpanded)
                            },
                            onExpandContent: {
                                self.detachAutoFollowForExpandedContent()
                            },
                            onOpenAccountStatus: {
                                self.navigation.openSettings(destination: .accountStatus)
                            }
                        )
                        .equatable()
                        .modifier(AIChatScrollRowFrameTracking(
                            rowID: message.id,
                            layout: self.isCompanion ? self.transcriptLayout : nil,
                            restoredOffset: self.transcriptRestore?.rowID == message.id
                                ? self.transcriptRestore.map { .points($0.topOffset) }
                                : nil,
                            canRestore: { true }
                        ))
                        .onChange(
                            of: self.isPresentationActive && self.frozenTranscriptMessages == nil
                                && self.transcriptRestore?.rowID == message.id,
                            initial: true
                        ) { _, restoring in
                            if restoring { self.resolveRestoredFollowUpVisibility(rowID: message.id) }
                        }
                        .macToolbarScrollSurface("chat")
                        .id(message.id)
                        .listRowInsets(rowInsets)
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                    }
                }

                if self.isPresentationActive, self.frozenTranscriptMessages == nil,
                   let batch = self.chatStore.currentCardBatch {
                    AIChatCardBatchRow(batch: batch, dismissKeyboard: self.dismissComposerFocus)
                        .id(batch.result.runId)
                        .macToolbarScrollSurface("chat")
                        .listRowInsets(rowInsets)
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                }

                if followUpSuggestions.isEmpty == false {
                    self.composerSuggestionRow(
                        suggestions: followUpSuggestions,
                        followUpTapTargets: self.followUpTapTargets
                    )
                        .onScrollVisibilityChange(threshold: 0.1) { self.updateFollowUpRowVisibility($0) }
                        .onDisappear { self.updateFollowUpRowVisibility(false) }
                        .macToolbarScrollSurface("chat")
                        .listRowInsets(rowInsets)
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                }

                // Keep the transcript section mounted while its dynamic rows mutate.
                Color.clear
                    .frame(height: 0)
                    .listRowInsets(EdgeInsets())
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                    .accessibilityHidden(true)
                    .allowsHitTesting(false)
            }

            Section {
                // This separate section keeps the target fixed at section 1, item 0.
                Color.clear
                    .frame(height: 0)
                    .macToolbarScrollSurface("chat")
                    .id(AIChatTranscriptScrollTarget.bottom)
                    .listRowInsets(EdgeInsets())
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                    .accessibilityHidden(true)
                    .allowsHitTesting(false)
            }
        }
        .listStyle(.plain)
        .listSectionSpacing(0)
        .listRowSpacing(12)
        .environment(\.defaultMinListRowHeight, 0)
        .scrollContentBackground(.hidden)
        .modifier(AIChatTranscriptTopEdgeEffect())
    }
}

private struct AIChatCardBatchRow: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(FlashcardsStore.self) private var store
    @Environment(AppNavigationModel.self) private var navigation
    @Environment(ReviewScreenModel.self) private var reviewScreen
    @Environment(PremiumPresenter.self) private var presenter
    let batch: AIChatCardBatch
    let dismissKeyboard: () -> Void

    @State private var visible = false
    @State private var hint: (claim: PaywallClaim, limit: Int)?
    @State private var confirmed = false

    private func canShowHint(at now: Date) -> Bool {
        guard self.visible && self.scenePhase == .active && self.navigation.isLiveAIChatVisible
            && self.navigation.reviewKeyboardBlockingPresentationIDs.isEmpty
            && self.presenter.request == nil && !self.store.hasSystemPromptForPaywall
            && self.store.aiChatStore.activeAlert == nil && self.batch.identity.configurationMode == .official
            && self.store.cloudEntitlement?.isKnownFree == true
            && self.store.aiChatStore.currentCardBatch?.result == self.batch.result else { return false }
        guard let hint, !self.confirmed else { return true }
        return self.store.canShowClaimedPaywall(hint.claim, now: now)
    }

    var body: some View {
        let canShowHint = self.canShowHint(at: Date())
        AIChatCardResultView(
            count: self.batch.result.createdCardCount,
            premiumLimit: canShowHint ? self.hint?.limit : nil,
            startReview: {
                guard self.store.aiChatStore.currentCardBatch?.result == self.batch.result else { return }
                Analytics.track(.chatReviewRequested, screen: .ai)
                self.dismissKeyboard()
                self.navigation.isAICompanionPresented = false
                self.reviewScreen.commitMode(.review, in: self.store)
                if self.store.presentedReviewCard == nil {
                    // Re-selecting All Cards also loads the synced queue if its background refresh deferred.
                    self.store.selectReviewFilter(reviewFilter: .allCards)
                }
                self.navigation.selectTab(.review)
            },
            openPremium: {
                guard let hint else { return }
                guard self.confirmHint(hint.claim) else { return }
                let request = hint.claim.request
                self.hint = nil
                Analytics.track(.paywallHintTapped(presentationId: request.id, contentVersion: request.contentVersion))
                self.presenter.present(request: request, entitlement: self.store.cloudEntitlement)
            },
            hintVisible: {
                if let hint { _ = self.confirmHint(hint.claim) }
            }
        )
        .onScrollVisibilityChange(threshold: 0.1) { self.visible = $0 }
        .task(id: self.confirmed ? nil : self.hint?.claim.request.id) {
            guard !self.confirmed, let claim = self.hint?.claim, await claim.waitForExpiry(),
                  !self.confirmed, self.hint?.claim.request.id == claim.request.id else { return }
            self.discardHint()
        }
        .task(id: canShowHint) {
            if self.canShowHint(at: Date()) {
                await self.prepareHint()
            } else {
                self.discardHint()
            }
        }
        .onDisappear {
            self.visible = false
            self.discardHint()
        }
    }

    private func prepareHint() async {
        guard self.store.aiChatStore.cardBatch?.attemptedHint == false else { return }
        self.store.aiChatStore.cardBatch?.attemptedHint = true
        do {
            let opportunity = AutomaticPaywallOpportunity.chatResult(createdCardCount: self.batch.result.createdCardCount)
            guard try self.store.canClaimPaywall(opportunity, identity: self.batch.identity) else { return }
            let allowance = try await self.store.loadPremiumAIAllowance(identity: self.batch.identity)
            guard !Task.isCancelled, self.canShowHint(at: Date()), let limit = allowance.premiumAiMonthlyMessages, limit > 0,
                  let claim = await self.store.claimPaywall(opportunity, identity: self.batch.identity) else { return }
            let now = Date()
            guard !Task.isCancelled, self.canShowHint(at: now), self.store.canShowClaimedPaywall(claim, now: now) else {
                self.store.releasePaywallClaim(claim.request)
                return
            }
            self.hint = (claim, limit)
        } catch {
            self.store.capturePaywallStateFailure(error: error, stage: "chat_hint_allowance")
        }
    }

    private func confirmHint(_ claim: PaywallClaim) -> Bool {
        guard self.hint?.claim.request.id == claim.request.id else { return false }
        let now = Date()
        guard self.canShowHint(at: now) else {
            self.discardHint()
            return false
        }
        if self.confirmed { return true }
        self.confirmed = true
        self.store.recordChatHintShown(claim: claim, createdCardCount: self.batch.result.createdCardCount, now: now)
        return true
    }

    private func discardHint() {
        if let hint, !self.confirmed { self.store.releasePaywallClaim(hint.claim.request) }
        self.hint = nil
    }
}

@MainActor
final class AIChatFollowUpTapTargets {
    fileprivate let anchors = NSHashTable<UIView>.weakObjects()

    func contains(_ touch: UITouch) -> Bool {
        guard let hitView = touch.view, let window = touch.window else { return false }
        return self.anchors.allObjects.contains { anchor in
            guard anchor.window === window, anchor.bounds.contains(touch.location(in: anchor)) else { return false }

            // Offscreen pills can still have views in the horizontal scroller or the transcript list.
            var ancestor = anchor.superview
            while let view = ancestor {
                guard view.isHidden == false, view.alpha > 0.01 else { return false }
                if view is UIScrollView {
                    guard hitView.isDescendant(of: view),
                          view.bounds.contains(touch.location(in: view)) else { return false }
                }
                ancestor = view.superview
            }
            return true
        }
    }
}

struct AIChatFollowUpTapAnchor: UIViewRepresentable {
    let targets: AIChatFollowUpTapTargets

    func makeCoordinator() -> AIChatFollowUpTapTargets {
        self.targets
    }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        context.coordinator.anchors.add(view)
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {}

    static func dismantleUIView(_ view: UIView, coordinator: AIChatFollowUpTapTargets) {
        coordinator.anchors.remove(view)
    }
}

/// Text scrolled under the bar controls fades out beneath them, as under any Liquid Glass bar; iOS 18 bars carry
/// their own material. The opaque band both iPad columns share cuts it off cleanly instead, as it cuts the section.
private struct AIChatTranscriptTopEdgeEffect: ViewModifier {
    @Environment(\.showsAICompanionBarBackground) private var showsBarBackground

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content
                .scrollEdgeEffectStyle(.soft, for: .top)
                .scrollEdgeEffectHidden(self.showsBarBackground, for: .top)
        } else {
            content
        }
    }
}

struct AIChatCardResultView: View {
    let count: Int
    let premiumLimit: Int?
    let startReview: () -> Void
    let openPremium: () -> Void
    let hintVisible: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(PremiumCopy.cardsReady(count: self.count))
                .font(.headline)
                .accessibilityIdentifier("ai.result.cardsReady")
            Button {
                self.startReview()
            } label: {
                Text(PremiumCopy.startReview).accentButtonLabel()
            }
            .buttonStyle(.borderedProminent)
            .accessibilityIdentifier("ai.result.startReview")

            if let premiumLimit {
                Button {
                    self.openPremium()
                } label: {
                    Text(PremiumCopy.messageHint(premiumLimit))
                        .font(.subheadline)
                        .multilineTextAlignment(.leading)
                        .frame(minHeight: appMinimumTouchTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityIdentifier("ai.result.premiumHint")
                .onScrollVisibilityChange(threshold: 0.5) { visible in
                    if visible { self.hintVisible() }
                }
            }
        }
    }
}
