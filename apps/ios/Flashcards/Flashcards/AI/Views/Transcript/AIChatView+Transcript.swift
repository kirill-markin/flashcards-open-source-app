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
                        .macToolbarScrollSurface("chat")
                        .id(message.id)
                        .listRowInsets(rowInsets)
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                    }
                }

                if followUpSuggestions.isEmpty == false {
                    self.composerSuggestionRow(
                        suggestions: followUpSuggestions,
                        followUpTapTargets: self.followUpTapTargets
                    )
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
/// their own material.
private struct AIChatTranscriptTopEdgeEffect: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.scrollEdgeEffectStyle(.soft, for: .top)
        } else {
            content
        }
    }
}
