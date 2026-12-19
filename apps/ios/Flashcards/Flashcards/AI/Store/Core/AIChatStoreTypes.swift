import Foundation

let aiChatBootstrapPageLimit: Int = 20

enum AIChatAttachmentSettingsSource: String, Equatable {
    case camera
    case photos
    case files

    var title: String {
        switch self {
        case .camera:
            return String(
                localized: "ai_chat_attachment_settings.camera.title",
                table: "Foundation",
                comment: "AI chat alert title when camera access is needed"
            )
        case .photos:
            return String(
                localized: "ai_chat_attachment_settings.photos.title",
                table: "Foundation",
                comment: "AI chat alert title when photo access is needed"
            )
        case .files:
            return String(
                localized: "ai_chat_attachment_settings.files.title",
                table: "Foundation",
                comment: "AI chat alert title when file access is needed"
            )
        }
    }

    var message: String {
        switch self {
        case .camera:
            #if targetEnvironment(macCatalyst)
            return String(
                localized: "ai_chat_attachment_settings.camera.mac_message",
                table: "Foundation",
                comment: "Mac AI chat alert message when camera access is blocked"
            )
            #else
            return String(
                localized: "ai_chat_attachment_settings.camera.message",
                table: "Foundation",
                comment: "AI chat alert message when camera access is blocked"
            )
            #endif
        case .photos:
            #if targetEnvironment(macCatalyst)
            return String(
                localized: "ai_chat_attachment_settings.photos.mac_message",
                table: "Foundation",
                comment: "Mac AI chat alert message when photo access is blocked"
            )
            #else
            return String(
                localized: "ai_chat_attachment_settings.photos.message",
                table: "Foundation",
                comment: "AI chat alert message when photo access is blocked"
            )
            #endif
        case .files:
            #if targetEnvironment(macCatalyst)
            return String(
                localized: "ai_chat_attachment_settings.files.mac_message",
                table: "Foundation",
                comment: "Mac AI chat alert message when file access is blocked"
            )
            #else
            return String(
                localized: "ai_chat_attachment_settings.files.message",
                table: "Foundation",
                comment: "AI chat alert message when file access is blocked"
            )
            #endif
        }
    }
}

struct AIChatHistorySelection: Equatable {
    let workspaceId: String
    let sessionId: String
}

struct AIChatSessionScope: Hashable, Sendable {
    let workspaceId: String?
    let sessionId: String
}

struct AIChatDraftHistoryEntry: Identifiable {
    let id: String
    let draft: AIChatComposerDraft
    let requiresRemoteSessionProvisioning: Bool
}

enum AIChatAlert: Identifiable, Equatable {
    case microphoneSettings
    case attachmentSettings(source: AIChatAttachmentSettingsSource)
    case generalError(title: String, message: String)

    var id: String {
        switch self {
        case .microphoneSettings:
            return "microphone-settings"
        case .attachmentSettings(let source):
            return "attachment-settings-\(source.rawValue)"
        case .generalError(let title, let message):
            return "general-error-\(title)-\(message)"
        }
    }

    var title: String {
        switch self {
        case .microphoneSettings:
            return String(
                localized: "ai_chat_alert.microphone.title",
                table: "Foundation",
                comment: "AI chat alert title when microphone access is needed"
            )
        case .attachmentSettings(let source):
            return source.title
        case .generalError(let title, _):
            return title
        }
    }

    var message: String {
        switch self {
        case .microphoneSettings:
            #if targetEnvironment(macCatalyst)
            return String(
                localized: "ai_chat_alert.microphone.mac_message",
                table: "Foundation",
                comment: "Mac AI chat alert message when microphone access is blocked"
            )
            #else
            return String(
                localized: "ai_chat_alert.microphone.message",
                table: "Foundation",
                comment: "AI chat alert message when microphone access is blocked"
            )
            #endif
        case .attachmentSettings(let source):
            return source.message
        case .generalError(_, let message):
            return message
        }
    }

    var showsSettingsAction: Bool {
        switch self {
        case .microphoneSettings, .attachmentSettings:
            return true
        case .generalError:
            return false
        }
    }
}

struct AIChatCompletedDictationTranscript: Identifiable, Equatable {
    let id: String
    let transcript: String
}

/// Raw values are persisted with the composer draft.
enum AIChatComposerDraftOrigin: String, Codable, Hashable, Sendable {
    case aiImport = "ankiImport"
}

// Edits retire the refusal but keep a pending upgrade bound to the same draft.
struct AIChatDraftQuota: Codable, Hashable, Sendable {
    let id: UUID
    var wasRefused: Bool
    var resumesHistory: Bool
}

struct AIChatComposerDraft: Codable, Hashable, Sendable {
    var inputText: String {
        didSet {
            if !self.inputText.utf8.elementsEqual(oldValue.utf8) {
                self.selectionUTF16 = nil
                self.quota?.wasRefused = false
            }
        }
    }
    var pendingAttachments: [AIChatAttachment] {
        didSet {
            if self.pendingAttachments != oldValue { self.quota?.wasRefused = false }
        }
    }
    var selectionUTF16: NSRange?
    var quota: AIChatDraftQuota?
    var origin: AIChatComposerDraftOrigin?
    var aiImportRequestId: String?

    /// Persisted keys; drafts written by released builds must keep decoding.
    private enum CodingKeys: String, CodingKey {
        case inputText
        case pendingAttachments
        case selectionUTF16
        case quota
        case origin
        case aiImportRequestId = "ankiImportRequestId"
    }

    var isEmpty: Bool {
        self.inputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && self.pendingAttachments.isEmpty
    }

    mutating func clearOriginIfEmpty() {
        if self.isEmpty {
            self.selectionUTF16 = nil
            self.quota = nil
            self.origin = nil
            self.aiImportRequestId = nil
        }
    }
}

func aiChatShouldReuseCurrentSessionForHandoff(
    messages: [AIChatMessage],
    composerDraft: AIChatComposerDraft,
    composerPhase: AIChatComposerPhase,
    activeRunId: String?,
    currentSessionId: String
) -> Bool {
    messages.isEmpty
        && composerDraft.isEmpty
        && composerPhase == .idle
        && activeRunId == nil
        && currentSessionId.isEmpty == false
}

struct AIChatAccessContext: Hashable, Sendable {
    let workspaceId: String?
    let cloudState: CloudAccountState?
    let linkedUserId: String?
    let activeWorkspaceId: String?
}

struct AIChatSurfaceActivity: Equatable {
    let isSceneActive: Bool
    let isAITabSelected: Bool
    let hasExternalProviderConsent: Bool
    let workspaceId: String?
    let cloudState: CloudAccountState?
    let linkedUserId: String?
    let activeWorkspaceId: String?

    var isVisible: Bool {
        self.isSceneActive && self.isAITabSelected && self.hasExternalProviderConsent
    }

    var accessContext: AIChatAccessContext {
        AIChatAccessContext(
            workspaceId: self.workspaceId,
            cloudState: self.cloudState,
            linkedUserId: self.linkedUserId,
            activeWorkspaceId: self.activeWorkspaceId
        )
    }
}

struct AIChatConversationState {
    var messages: [AIChatMessage]
    var hasOlderMessages: Bool
    var oldestCursor: String?
}

struct AIChatComposerState {
    var draft: AIChatComposerDraft
    var serverSuggestions: [AIChatComposerSuggestion]
    var dictationState: AIChatDictationState
    var completedDictationTranscript: AIChatCompletedDictationTranscript?
}

struct AIChatSurfaceState {
    var activity: AIChatSurfaceActivity
    var activeAccessContext: AIChatAccessContext?
    var bootstrapPhase: AIChatBootstrapPhase
}

struct AIChatActiveRunSession {
    let sessionId: String
    let conversationScopeId: String
    let runId: String
    let liveStream: AIChatLiveStreamEnvelope
    var liveCursor: String?
    var streamEpoch: String?
}

enum AIChatRunLifecycle {
    case idle
    case preparingSend
    case starting
    case streaming(AIChatActiveRunSession)
    case stopping(previousRunId: String?, attemptId: UUID)

    var composerPhase: AIChatComposerPhase {
        switch self {
        case .idle:
            return .idle
        case .preparingSend:
            return .preparingSend
        case .starting:
            return .startingRun
        case .streaming:
            return .running
        case .stopping:
            return .stopping
        }
    }
}
