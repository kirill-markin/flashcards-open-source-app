import Foundation

extension AIChatStore {
    func handleLiveEvent(_ event: AIChatLiveEvent) {
        logAIChatStoreEvent(
            action: "ai_live_event_handle_start",
            metadata: self.metadataForLiveEvent(event)
        )

        let metadata = self.liveEventMetadata(event)
        guard self.shouldIgnoreLiveEvent(metadata: metadata) == false else {
            logAIChatStoreEvent(
                action: "ai_live_event_ignored_stale",
                metadata: self.metadataForLiveEvent(event)
            )
            return
        }
        self.clearStaleResumeErrorIfNeeded(
            connectedResumeAttemptSequence: self.activeLiveResumeAttemptSequence
        )
        self.activeLiveResumeAttemptSequence = nil
        self.recordLiveMetadata(metadata: metadata)

        switch event {
        case .assistantDelta(metadata: _, text: let text, itemId: let itemId):
            guard let cursor = metadata.cursor else {
                self.reloadConversationFromBootstrap()
                return
            }
            let messageIndex = self.resolveStreamingAssistantMessageIndex(
                itemId: itemId,
                cursor: cursor,
                allowsPlaceholderAdoption: true
            )
            let message = self.messages[messageIndex]
            let replacesOptimisticPlaceholder =
                text.isEmpty == false && self.isOptimisticAssistantPlaceholder(messageId: message.id)
            if replacesOptimisticPlaceholder {
                _ = self.consumeOptimisticAssistantPlaceholder(messageId: message.id)
            }
            self.messages[messageIndex] = AIChatMessage(
                id: message.id,
                role: message.role,
                content: appendingAIChatText(
                    content: message.content,
                    text: text,
                    replacesOptimisticPlaceholder: replacesOptimisticPlaceholder
                ),
                timestamp: message.timestamp,
                isError: message.isError,
                errorCode: message.errorCode,
                isStopped: message.isStopped,
                cursor: cursor,
                itemId: itemId,
                completedAt: message.completedAt
            )
            logAIChatStoreEvent(
                action: "ai_live_event_handle_applied",
                metadata: self.metadataForAppliedStreamingEvent(
                    eventType: "assistant_delta",
                    cursor: cursor,
                    itemId: itemId,
                    messageIndex: messageIndex,
                    requestId: metadata.requestId,
                    clientRequestId: metadata.clientRequestId,
                    extra: ["textLength": String(text.count)]
                )
            )

        case .assistantToolCall(metadata: _, toolCall: let toolCall, itemId: let itemId):
            guard let cursor = metadata.cursor else {
                self.reloadConversationFromBootstrap()
                return
            }
            let messageIndex = self.resolveStreamingAssistantMessageIndex(
                itemId: itemId,
                cursor: cursor,
                allowsPlaceholderAdoption: true
            )
            let message = self.messages[messageIndex]
            let removesOptimisticPlaceholder = self.consumeOptimisticAssistantPlaceholder(
                messageId: message.id
            )
            self.messages[messageIndex] = AIChatMessage(
                id: message.id,
                role: message.role,
                content: upsertingAIChatToolCall(
                    content: message.content,
                    toolCall: toolCall,
                    removesOptimisticPlaceholder: removesOptimisticPlaceholder
                ),
                timestamp: message.timestamp,
                isError: message.isError,
                errorCode: message.errorCode,
                isStopped: message.isStopped,
                cursor: cursor,
                itemId: itemId,
                completedAt: message.completedAt
            )
            self.markRunHadToolCalls()
            if toolCall.name == "sql_execute", toolCall.status == .completed, let output = toolCall.output,
               self.recentTagBadgeRun?.runId == metadata.runId,
               self.recentTagBadgeRun?.sessionId == metadata.sessionId,
               self.recentTagBadgeRun?.context == self.flashcardsStore.recentTagBadgeContext,
               self.recentTagBadgeRun?.outputs[toolCall.id] == nil {
                self.recentTagBadgeRun?.outputs[toolCall.id] = (output, Date())
            }
            logAIChatStoreEvent(
                action: "ai_live_event_handle_applied",
                metadata: self.metadataForAppliedStreamingEvent(
                    eventType: "assistant_tool_call",
                    cursor: cursor,
                    itemId: itemId,
                    messageIndex: messageIndex,
                    requestId: metadata.requestId,
                    clientRequestId: metadata.clientRequestId,
                    extra: [
                        "toolName": toolCall.name,
                        "toolStatus": toolCall.status.rawValue
                    ]
                )
            )

        case .assistantReasoningStarted(metadata: _, reasoningId: let reasoningId, itemId: let itemId):
            guard let cursor = metadata.cursor else {
                self.reloadConversationFromBootstrap()
                return
            }
            let messageIndex = self.resolveStreamingAssistantMessageIndex(
                itemId: itemId,
                cursor: cursor,
                allowsPlaceholderAdoption: true
            )
            let message = self.messages[messageIndex]
            let removesOptimisticPlaceholder = self.consumeOptimisticAssistantPlaceholder(
                messageId: message.id
            )
            self.messages[messageIndex] = AIChatMessage(
                id: message.id,
                role: message.role,
                content: upsertingAIChatReasoningSummary(
                    content: message.content,
                    reasoningSummary: AIChatReasoningSummary(
                        id: reasoningId,
                        summary: "",
                        status: .started
                    ),
                    removesOptimisticPlaceholder: removesOptimisticPlaceholder
                ),
                timestamp: message.timestamp,
                isError: message.isError,
                errorCode: message.errorCode,
                isStopped: message.isStopped,
                cursor: cursor,
                itemId: itemId,
                completedAt: message.completedAt
            )
            logAIChatStoreEvent(
                action: "ai_live_event_handle_applied",
                metadata: self.metadataForAppliedStreamingEvent(
                    eventType: "assistant_reasoning_started",
                    cursor: cursor,
                    itemId: itemId,
                    messageIndex: messageIndex,
                    requestId: metadata.requestId,
                    clientRequestId: metadata.clientRequestId,
                    extra: ["reasoningId": reasoningId]
                )
            )

        case .assistantReasoningSummary(
            metadata: _,
            reasoningId: let reasoningId,
            summary: let summary,
            itemId: let itemId
        ):
            guard let cursor = metadata.cursor else {
                self.reloadConversationFromBootstrap()
                return
            }
            let messageIndex = self.resolveStreamingAssistantMessageIndex(
                itemId: itemId,
                cursor: cursor,
                allowsPlaceholderAdoption: true
            )
            let message = self.messages[messageIndex]
            let removesOptimisticPlaceholder = self.consumeOptimisticAssistantPlaceholder(
                messageId: message.id
            )
            self.messages[messageIndex] = AIChatMessage(
                id: message.id,
                role: message.role,
                content: upsertingAIChatReasoningSummary(
                    content: message.content,
                    reasoningSummary: AIChatReasoningSummary(
                        id: reasoningId,
                        summary: summary,
                        status: .started
                    ),
                    removesOptimisticPlaceholder: removesOptimisticPlaceholder
                ),
                timestamp: message.timestamp,
                isError: message.isError,
                errorCode: message.errorCode,
                isStopped: message.isStopped,
                cursor: cursor,
                itemId: itemId,
                completedAt: message.completedAt
            )
            logAIChatStoreEvent(
                action: "ai_live_event_handle_applied",
                metadata: self.metadataForAppliedStreamingEvent(
                    eventType: "assistant_reasoning_summary",
                    cursor: cursor,
                    itemId: itemId,
                    messageIndex: messageIndex,
                    requestId: metadata.requestId,
                    clientRequestId: metadata.clientRequestId,
                    extra: [
                        "reasoningId": reasoningId,
                        "summaryLength": String(summary.count)
                    ]
                )
            )

        case .assistantReasoningDone(metadata: _, reasoningId: let reasoningId, itemId: let itemId):
            guard let cursor = metadata.cursor else {
                self.reloadConversationFromBootstrap()
                return
            }
            let messageIndex = self.resolveStreamingAssistantMessageIndex(
                itemId: itemId,
                cursor: cursor,
                allowsPlaceholderAdoption: true
            )
            let message = self.messages[messageIndex]
            let removesOptimisticPlaceholder = self.consumeOptimisticAssistantPlaceholder(
                messageId: message.id
            )
            self.messages[messageIndex] = AIChatMessage(
                id: message.id,
                role: message.role,
                content: completingAIChatReasoningSummary(
                    content: message.content,
                    reasoningId: reasoningId,
                    removesOptimisticPlaceholder: removesOptimisticPlaceholder
                ),
                timestamp: message.timestamp,
                isError: message.isError,
                errorCode: message.errorCode,
                isStopped: message.isStopped,
                cursor: cursor,
                itemId: itemId,
                completedAt: message.completedAt
            )
            logAIChatStoreEvent(
                action: "ai_live_event_handle_applied",
                metadata: self.metadataForAppliedStreamingEvent(
                    eventType: "assistant_reasoning_done",
                    cursor: cursor,
                    itemId: itemId,
                    messageIndex: messageIndex,
                    requestId: metadata.requestId,
                    clientRequestId: metadata.clientRequestId,
                    extra: ["reasoningId": reasoningId]
                )
            )

        case .assistantMessageDone(
            metadata: _,
            itemId: let itemId,
            content: let content,
            isError: let isError,
            errorCode: let errorCode,
            isStopped: let isStopped,
            completedAt: let completedAt
        ):
            guard let cursor = metadata.cursor else {
                self.reloadConversationFromBootstrap()
                return
            }
            let messageIndex = self.resolveTerminalAssistantMessageIndex(
                itemId: itemId,
                cursor: cursor
            )
            guard messageIndex >= 0 else {
                logAIChatStoreEvent(
                    action: "ai_live_terminal_event_reconcile_required",
                    metadata: self.metadataForAppliedStreamingEvent(
                        eventType: "assistant_message_done",
                        cursor: cursor,
                        itemId: itemId,
                        messageIndex: messageIndex,
                        requestId: metadata.requestId,
                        clientRequestId: metadata.clientRequestId,
                        extra: [
                            "reason": "message_not_found",
                            "isError": isError ? "true" : "false",
                            "isStopped": isStopped ? "true" : "false",
                            "contentCount": String(content.count)
                        ]
                    )
                )
                self.reloadConversationFromBootstrap()
                return
            }
            let message = self.messages[messageIndex]
            let removesOptimisticPlaceholder = self.isOptimisticAssistantPlaceholder(
                messageId: message.id
            )
            let finalizedContent = finalizingAIChatContent(
                content: content,
                removesOptimisticPlaceholder: removesOptimisticPlaceholder
            )
            guard aiChatTerminalEventHasRenderableContent(
                content: finalizedContent,
                isError: isError,
                isStopped: isStopped
            ) else {
                logAIChatStoreEvent(
                    action: "ai_live_terminal_event_reconcile_required",
                    metadata: self.metadataForAppliedStreamingEvent(
                        eventType: "assistant_message_done",
                        cursor: cursor,
                        itemId: itemId,
                        messageIndex: messageIndex,
                        requestId: metadata.requestId,
                        clientRequestId: metadata.clientRequestId,
                        extra: [
                            "reason": "non_renderable_success_content",
                            "isError": isError ? "true" : "false",
                            "isStopped": isStopped ? "true" : "false",
                            "contentCount": String(finalizedContent.count)
                        ]
                    )
                )
                self.reloadConversationFromBootstrap()
                return
            }
            _ = self.consumeOptimisticAssistantPlaceholder(messageId: message.id)
            logAIChatUnknownContentParts(
                content: finalizedContent,
                sessionId: metadata.sessionId,
                messageId: message.id,
                source: "live"
            )
            self.messages[messageIndex] = AIChatMessage(
                id: message.id,
                role: message.role,
                content: finalizedContent,
                timestamp: message.timestamp,
                isError: isError,
                errorCode: errorCode,
                isStopped: isStopped,
                cursor: cursor,
                itemId: itemId,
                completedAt: completedAt
            )
            if let result = metadata.cardResult {
                self.messages[messageIndex].cardResult = result
            }
            self.schedulePersistCurrentState()
            logAIChatStoreEvent(
                action: "ai_live_terminal_event_applied",
                metadata: self.metadataForAppliedStreamingEvent(
                    eventType: "assistant_message_done",
                    cursor: cursor,
                    itemId: itemId,
                    messageIndex: messageIndex,
                    requestId: metadata.requestId,
                    clientRequestId: metadata.clientRequestId,
                    extra: [
                        "isError": isError ? "true" : "false",
                        "isStopped": isStopped ? "true" : "false",
                        "contentCount": String(finalizedContent.count)
                    ]
                )
            )

        case .composerSuggestionsUpdated(metadata: _, suggestions: let suggestions):
            self.applyComposerSuggestions(suggestions)
            self.schedulePersistCurrentState()
            logAIChatStoreEvent(
                action: "ai_live_composer_suggestions_applied",
                metadata: [
                    "chatSessionId": self.chatSessionId.isEmpty ? "-" : self.chatSessionId,
                    "requestId": metadata.requestId ?? "-",
                    "count": String(suggestions.count)
                ]
            )

        case .repairStatus(metadata: _, status: let status):
            self.repairStatus = status
            logAIChatStoreEvent(
                action: "ai_live_repair_status_applied",
                metadata: [
                    "chatSessionId": self.chatSessionId.isEmpty ? "-" : self.chatSessionId,
                    "requestId": metadata.requestId ?? "-",
                    "attempt": String(status.attempt),
                    "maxAttempts": String(status.maxAttempts),
                    "toolName": status.toolName ?? "-"
                ]
            )

        case .runTerminal(
            metadata: _,
            outcome: let outcome,
            message: let message,
            assistantItemId: let assistantItemId,
            isError: let isError,
            isStopped: let isStopped
        ):
            if outcome == .error && assistantItemId == nil {
                // A failed live poll can report an error before the worker finishes.
                self.pendingLiveReconciliationScope = self.currentSessionScope()
                self.detachLiveStream()
                return
            }
            let terminalAssistantItemId = assistantItemId ?? self.activeStreamingItemId
            var shouldPersistCurrentState = true
            switch outcome {
            case .completed:
                if isError != true, isStopped != true {
                    self.prepareCardBatch(
                        result: metadata.cardResult ?? self.messages.last?.cardResult, itemId: terminalAssistantItemId
                    )
                }
                if self.shouldPreserveOptimisticPlaceholderDuringBootstrapRepair() {
                    self.clearActiveRunTrackingPreservingOptimisticTurn(resetComposer: true)
                    shouldPersistCurrentState = false
                } else {
                    self.clearActiveRunTracking(resetComposer: true)
                }
            case .stopped:
                if let cursor = metadata.cursor, let assistantItemId {
                    _ = self.resolveTerminalAssistantMessageIndex(itemId: assistantItemId, cursor: cursor)
                }
                self.finalizeStoppedAssistantMessageIfNeeded()
                self.clearActiveRunTracking(resetComposer: true)
            case .error:
                if let cursor = metadata.cursor, let assistantItemId {
                    _ = self.resolveTerminalAssistantMessageIndex(itemId: assistantItemId, cursor: cursor)
                }
                let alertErrorCode = aiChatTerminalAlertErrorCode(eventMessage: message, messages: self.messages)
                let alertMessage: String
                if let message, message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
                    self.markAssistantError(message: message)
                    alertMessage = message
                } else if let latestAssistantError = aiChatLatestAssistantErrorMessage(messages: self.messages) {
                    alertMessage = latestAssistantError
                } else {
                    alertMessage = aiSettingsLocalized("ai.error.terminal.fallback", "AI chat failed.")
                }
                self.showLiveTerminalError(
                    message: alertMessage,
                    errorCode: alertErrorCode,
                    metadata: metadata,
                    isError: isError,
                    isStopped: isStopped
                )
                self.clearActiveRunTracking(resetComposer: true)
            case .resetRequired:
                self.reloadConversationFromBootstrap()
            }

            if outcome != .resetRequired {
                let identity = terminalAssistantItemId.map(AIChatToolRunPostSyncIdentity.assistantItem)
                    ?? .run(metadata.runId)
                self.enqueueToolRunPostSyncAfterTerminal(identity: identity, terminalRunId: metadata.runId)
            }
            if shouldPersistCurrentState {
                self.schedulePersistCurrentState()
            }
            logAIChatStoreEvent(
                action: "ai_live_run_terminal_applied",
                metadata: self.metadataForAppliedStreamingEvent(
                    eventType: "run_terminal",
                    cursor: metadata.cursor,
                    itemId: assistantItemId,
                    messageIndex: self.activeStreamingMessageId.flatMap { activeStreamingMessageId in
                        self.messages.firstIndex(where: { $0.id == activeStreamingMessageId })
                    } ?? -1,
                    requestId: metadata.requestId,
                    clientRequestId: metadata.clientRequestId,
                    extra: [
                        "outcome": outcome.rawValue,
                        "isError": isError.map { $0 ? "true" : "false" } ?? "-",
                        "isStopped": isStopped.map { $0 ? "true" : "false" } ?? "-",
                        "messagePresent": message == nil ? "false" : "true",
                        "messageLength": message.map { String($0.count) } ?? "-"
                    ]
                )
            )
        }
    }

    func resolveStreamingAssistantMessageIndex(
        itemId: String,
        cursor: String,
        allowsPlaceholderAdoption: Bool
    ) -> Int {
        if let existingIndex = self.messages.firstIndex(where: { message in
            message.role == .assistant && message.itemId == itemId
        }) {
            self.activeStreamingMessageId = self.messages[existingIndex].id
            self.activeStreamingItemId = itemId
            return existingIndex
        }

        if let activeStreamingMessageId = self.activeStreamingMessageId,
           let existingIndex = self.messages.firstIndex(where: { message in
               message.id == activeStreamingMessageId && message.role == .assistant
           })
        {
            let message = self.messages[existingIndex]
            self.messages[existingIndex] = AIChatMessage(
                id: message.id,
                role: message.role,
                content: message.content,
                timestamp: message.timestamp,
                isError: message.isError,
                errorCode: message.errorCode,
                isStopped: message.isStopped,
                cursor: cursor,
                itemId: itemId,
                completedAt: message.completedAt
            )
            self.activeStreamingItemId = itemId
            return existingIndex
        }

        guard allowsPlaceholderAdoption else {
            return -1
        }

        if let existingIndex = self.messages.indices.reversed().first(where: { index in
            let message = self.messages[index]
            return message.role == .assistant && message.itemId == nil && message.isStopped == false
        }) {
            let message = self.messages[existingIndex]
            self.messages[existingIndex] = AIChatMessage(
                id: message.id,
                role: message.role,
                content: message.content,
                timestamp: message.timestamp,
                isError: message.isError,
                errorCode: message.errorCode,
                isStopped: message.isStopped,
                cursor: cursor,
                itemId: itemId,
                completedAt: message.completedAt
            )
            self.activeStreamingMessageId = message.id
            self.activeStreamingItemId = itemId
            return existingIndex
        }

        let message = AIChatMessage(
            id: UUID().uuidString.lowercased(),
            role: .assistant,
            content: [],
            timestamp: nowIsoTimestamp(),
            isError: false,
            errorCode: nil,
            isStopped: false,
            cursor: cursor,
            itemId: itemId,
            completedAt: nil
        )
        self.messages.append(message)
        self.activeStreamingMessageId = message.id
        self.activeStreamingItemId = itemId
        return self.messages.count - 1
    }

    func metadataForLiveEvent(_ event: AIChatLiveEvent) -> [String: String] {
        let metadata = self.liveEventMetadata(event)
        var values: [String: String] = [
            "chatSessionId": self.chatSessionId.isEmpty ? "-" : self.chatSessionId,
            "conversationScopeId": self.conversationScopeId.isEmpty ? "-" : self.conversationScopeId,
            "activeRunId": self.activeRunId ?? "-",
            "streamEpoch": self.activeStreamEpoch ?? "-",
            "eventSessionId": metadata.sessionId,
            "eventConversationScopeId": metadata.conversationScopeId,
            "eventRunId": metadata.runId,
            "eventStreamEpoch": metadata.streamEpoch,
            "sequenceNumber": String(metadata.sequenceNumber),
            "requestId": metadata.requestId ?? "-",
            "clientRequestId": metadata.clientRequestId ?? "-",
            "liveCursor": self.liveCursor ?? "-",
            "eventCursor": metadata.cursor ?? "-",
            "activeStreamingMessageId": self.activeStreamingMessageId ?? "-",
            "activeStreamingItemId": self.activeStreamingItemId ?? "-",
            "messagesCount": String(self.messages.count)
        ]

        switch event {
        case .assistantDelta(metadata: _, text: let text, itemId: let itemId):
            values["eventType"] = "assistant_delta"
            values["itemId"] = itemId
            values["textLength"] = String(text.count)
        case .assistantToolCall(metadata: _, toolCall: let toolCall, itemId: let itemId):
            values["eventType"] = "assistant_tool_call"
            values["itemId"] = itemId
            values["toolName"] = toolCall.name
            values["toolStatus"] = toolCall.status.rawValue
        case .assistantReasoningStarted(metadata: _, reasoningId: let reasoningId, itemId: let itemId):
            values["eventType"] = "assistant_reasoning_started"
            values["itemId"] = itemId
            values["reasoningId"] = reasoningId
        case .assistantReasoningSummary(
            metadata: _,
            reasoningId: let reasoningId,
            summary: let summary,
            itemId: let itemId
        ):
            values["eventType"] = "assistant_reasoning_summary"
            values["itemId"] = itemId
            values["reasoningId"] = reasoningId
            values["summaryLength"] = String(summary.count)
        case .assistantReasoningDone(metadata: _, reasoningId: let reasoningId, itemId: let itemId):
            values["eventType"] = "assistant_reasoning_done"
            values["itemId"] = itemId
            values["reasoningId"] = reasoningId
        case .assistantMessageDone(
            metadata: _,
            itemId: let itemId,
            content: let content,
            isError: let isError,
            errorCode: _,
            isStopped: let isStopped,
            completedAt: _
        ):
            values["eventType"] = "assistant_message_done"
            values["itemId"] = itemId
            values["contentCount"] = String(content.count)
            values["isError"] = isError ? "true" : "false"
            values["isStopped"] = isStopped ? "true" : "false"
        case .composerSuggestionsUpdated(metadata: _, suggestions: let suggestions):
            values["eventType"] = "composer_suggestions_updated"
            values["suggestionCount"] = String(suggestions.count)
        case .repairStatus(metadata: _, status: let status):
            values["eventType"] = "repair_status"
            values["attempt"] = String(status.attempt)
            values["maxAttempts"] = String(status.maxAttempts)
            values["toolName"] = status.toolName ?? "-"
        case .runTerminal(
            metadata: _,
            outcome: let outcome,
            message: let message,
            assistantItemId: let assistantItemId,
            isError: let isError,
            isStopped: let isStopped
        ):
            values["eventType"] = "run_terminal"
            values["outcome"] = outcome.rawValue
            values["assistantItemId"] = assistantItemId ?? "-"
            values["messagePresent"] = message == nil ? "false" : "true"
            values["messageLength"] = message.map { String($0.count) } ?? "-"
            values["isError"] = isError.map { $0 ? "true" : "false" } ?? "-"
            values["isStopped"] = isStopped.map { $0 ? "true" : "false" } ?? "-"
        }

        return values
    }

    func metadataForAppliedStreamingEvent(
        eventType: String,
        cursor: String?,
        itemId: String?,
        messageIndex: Int,
        requestId: String?,
        clientRequestId: String?,
        extra: [String: String]
    ) -> [String: String] {
        var metadata: [String: String] = [
            "chatSessionId": self.chatSessionId.isEmpty ? "-" : self.chatSessionId,
            "conversationScopeId": self.conversationScopeId.isEmpty ? "-" : self.conversationScopeId,
            "activeRunId": self.activeRunId ?? "-",
            "streamEpoch": self.activeStreamEpoch ?? "-",
            "eventType": eventType,
            "cursor": cursor ?? "-",
            "itemId": itemId ?? "-",
            "requestId": requestId ?? "-",
            "clientRequestId": clientRequestId ?? "-",
            "messageIndex": String(messageIndex),
            "liveCursor": self.liveCursor ?? "-",
            "activeStreamingMessageId": self.activeStreamingMessageId ?? "-",
            "activeStreamingItemId": self.activeStreamingItemId ?? "-",
            "messagesCount": String(self.messages.count)
        ]

        for (key, value) in extra {
            metadata[key] = value
        }

        return metadata
    }
}

extension AIChatStore {
    func liveEventMetadata(_ event: AIChatLiveEvent) -> AIChatLiveEventMetadata {
        switch event {
        case .assistantDelta(metadata: let metadata, text: _, itemId: _):
            return metadata
        case .assistantToolCall(metadata: let metadata, toolCall: _, itemId: _):
            return metadata
        case .assistantReasoningStarted(metadata: let metadata, reasoningId: _, itemId: _):
            return metadata
        case .assistantReasoningSummary(metadata: let metadata, reasoningId: _, summary: _, itemId: _):
            return metadata
        case .assistantReasoningDone(metadata: let metadata, reasoningId: _, itemId: _):
            return metadata
        case .assistantMessageDone(
            metadata: let metadata,
            itemId: _,
            content: _,
            isError: _,
            errorCode: _,
            isStopped: _,
            completedAt: _
        ):
            return metadata
        case .composerSuggestionsUpdated(metadata: let metadata, suggestions: _):
            return metadata
        case .repairStatus(metadata: let metadata, status: _):
            return metadata
        case .runTerminal(
            metadata: let metadata,
            outcome: _,
            message: _,
            assistantItemId: _,
            isError: _,
            isStopped: _
        ):
            return metadata
        }
    }

    func shouldIgnoreLiveEvent(metadata: AIChatLiveEventMetadata) -> Bool {
        if Task.isCancelled || self.shouldKeepLiveAttached == false {
            return true
        }
        if self.chatSessionId.isEmpty || metadata.sessionId != self.chatSessionId {
            return true
        }
        if self.conversationScopeId.isEmpty == false && metadata.conversationScopeId != self.conversationScopeId {
            return true
        }
        guard let activeRunId = self.activeRunId else {
            return true
        }
        if metadata.runId != activeRunId {
            return true
        }
        if let activeStreamEpoch = self.activeStreamEpoch, metadata.streamEpoch != activeStreamEpoch {
            return true
        }

        return false
    }

    func recordLiveMetadata(metadata: AIChatLiveEventMetadata) {
        if let cursor = metadata.cursor {
            self.setActiveRunCursor(cursor: cursor)
        }
        if self.activeStreamEpoch == nil {
            self.setActiveRunStreamEpoch(streamEpoch: metadata.streamEpoch)
        }
    }

    func clearActiveRunTracking(resetComposer: Bool) {
        self.clearActiveRunSession()
        self.activeStreamingMessageId = nil
        self.activeStreamingItemId = nil
        self.clearOptimisticOutgoingTurnState()
        self.repairStatus = nil
        if resetComposer {
            self.transitionToIdle()
        }
    }

    func clearActiveRunTrackingPreservingOptimisticTurn(resetComposer: Bool) {
        self.clearActiveRunSession()
        self.activeStreamingMessageId = nil
        self.activeStreamingItemId = nil
        self.repairStatus = nil
        if resetComposer {
            self.transitionToIdle()
        }
    }

    func shouldPreserveOptimisticPlaceholderDuringBootstrapRepair() -> Bool {
        guard let optimisticOutgoingTurnState = self.optimisticOutgoingTurnState else {
            return false
        }
        guard let assistantMessage = self.messages.last else {
            return false
        }
        guard assistantMessage.id == optimisticOutgoingTurnState.assistantMessageId else {
            return false
        }
        guard assistantMessage.role == .assistant else {
            return false
        }
        guard assistantMessage.isError == false else {
            return false
        }
        guard assistantMessage.isStopped == false else {
            return false
        }

        return isOptimisticAIChatStatusContent(content: assistantMessage.content)
    }

    func resolveTerminalAssistantMessageIndex(itemId: String, cursor: String) -> Int {
        if let existingIndex = self.messages.firstIndex(where: { message in
            message.role == .assistant && message.itemId == itemId
        }) {
            self.activeStreamingMessageId = self.messages[existingIndex].id
            self.activeStreamingItemId = itemId
            return existingIndex
        }

        if let activeStreamingMessageId = self.activeStreamingMessageId,
           let existingIndex = self.messages.firstIndex(where: { message in
               message.id == activeStreamingMessageId && message.role == .assistant
           })
        {
            let message = self.messages[existingIndex]
            self.messages[existingIndex] = AIChatMessage(
                id: message.id,
                role: message.role,
                content: message.content,
                timestamp: message.timestamp,
                isError: message.isError,
                errorCode: message.errorCode,
                isStopped: message.isStopped,
                cursor: cursor,
                itemId: itemId,
                completedAt: message.completedAt
            )
            self.activeStreamingItemId = itemId
            return existingIndex
        }

        if let existingIndex = self.messages.indices.reversed().first(where: { index in
            let message = self.messages[index]
            return message.role == .assistant && message.itemId == nil && message.isStopped == false
        }) {
            let message = self.messages[existingIndex]
            self.messages[existingIndex] = AIChatMessage(
                id: message.id,
                role: message.role,
                content: message.content,
                timestamp: message.timestamp,
                isError: message.isError,
                errorCode: message.errorCode,
                isStopped: message.isStopped,
                cursor: cursor,
                itemId: itemId,
                completedAt: message.completedAt
            )
            self.activeStreamingMessageId = message.id
            self.activeStreamingItemId = itemId
            return existingIndex
        }

        return -1
    }
}

private func aiChatTerminalEventHasRenderableContent(
    content: [AIChatContentPart],
    isError: Bool,
    isStopped: Bool
) -> Bool {
    if isError || isStopped {
        return true
    }

    return content.contains { part in
        switch part {
        case .text(let text):
            return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        case .reasoningSummary(let reasoningSummary):
            return reasoningSummary.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        case .image, .file, .card, .toolCall, .accountUpgradePrompt, .unknown:
            return true
        }
    }
}
