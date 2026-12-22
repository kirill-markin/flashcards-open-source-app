import AVFoundation
import Foundation

enum AIChatDictationState: Sendable, Equatable {
    case idle
    case requestingPermission
    case recording
    case transcribing
}

struct AIChatRecordedAudio: Sendable {
    let fileUrl: URL
    let fileName: String
    let mediaType: String
}

struct AIChatDictationInsertionSelection: Equatable, Sendable {
    let startUtf16Offset: Int
    let endUtf16Offset: Int
}

struct AIChatDictationInsertionResult: Equatable, Sendable {
    let text: String
    let selection: AIChatDictationInsertionSelection
}

@MainActor
protocol AIChatVoiceRecording: AnyObject {
    /// The microphone's current loudness from 0 to 1; 0 while nothing records.
    var inputLevel: CGFloat { get }
    func startRecording() async throws
    func stopRecording() async throws -> AIChatRecordedAudio
    func cancelRecording()
}

protocol AIChatAudioTranscribing: Sendable {
    func transcribe(
        session: CloudLinkedSession,
        sessionId: String?,
        recordedAudio: AIChatRecordedAudio
    ) async throws -> AIChatTranscriptionResult
}

struct AIChatTranscriptionResult: Sendable, Equatable {
    let text: String
    let sessionId: String
}

enum AIChatVoiceRecorderError: LocalizedError, Equatable {
    case microphoneUnavailable
    case microphoneDenied
    case microphoneBlocked
    case invalidRecording
    case recordingStartFailed
    case emptyRecording

    var errorDescription: String? {
        switch self {
        case .microphoneUnavailable:
            return aiSettingsLocalized(
                "ai.dictation.error.microphoneUnavailable",
                "Microphone is not available on this device."
            )
        case .microphoneDenied:
            return aiSettingsLocalized(
                "ai.dictation.error.microphoneDenied",
                "Microphone access was not granted."
            )
        case .microphoneBlocked:
            return aiSettingsLocalized(
                "ai.dictation.error.microphoneBlocked",
                "Microphone access is turned off for Nibomo. Enable it in Settings > Privacy & Security > Microphone."
            )
        case .invalidRecording:
            return aiSettingsLocalized(
                "ai.dictation.error.invalidRecording",
                "Failed to prepare the recorded audio."
            )
        case .recordingStartFailed:
            return aiSettingsLocalized(
                "ai.dictation.error.recordingStartFailed",
                "Failed to start microphone recording."
            )
        case .emptyRecording:
            return aiSettingsLocalized(
                "ai.dictation.error.emptyRecording",
                "No speech was recorded."
            )
        }
    }
}

enum AIChatTranscriptionError: LocalizedError {
    case invalidBaseUrl
    case invalidAudio
    case serviceUnavailable
    case aiLimitReached
    /// A failure the backend reports only for a request that carried the person's own OpenAI key.
    case ownOpenAIKeyError(String)
    case serverMessage(String)
    /// A `408` or `504` the server did answer, carrying the copy `serverMessage` would have carried.
    /// It exists so `analyticsDictationFailureReason` can report `timeout` where the status alone
    /// says so, as web and `analyticsSyncFailureReason` already do. Nothing the person sees changes.
    case serverTimeout(String)

    var errorDescription: String? {
        switch self {
        case .invalidBaseUrl:
            return aiSettingsLocalized(
                "ai.dictation.error.network",
                "There is a network problem. Fix it and try again."
            )
        case .invalidAudio:
            return aiSettingsLocalized(
                "ai.dictation.error.invalidAudio",
                "We couldn't process that recording. Please try again."
            )
        case .serviceUnavailable:
            return aiSettingsLocalized(
                "ai.dictation.error.network",
                "There is a network problem. Fix it and try again."
            )
        case .aiLimitReached:
            return aiChatLimitReachedMessage()
        case .ownOpenAIKeyError(let providerMessage):
            return aiChatOwnOpenAIKeyErrorMessage(providerMessage: providerMessage)
        case .serverMessage(let message), .serverTimeout(let message):
            return message
        }
    }
}

@MainActor
final class AIChatVoiceRecorder: NSObject, AIChatVoiceRecording {
    private var recorder: AVAudioRecorder?
    private var currentFileUrl: URL?
    private var isAudioSessionActive: Bool = false

    var inputLevel: CGFloat {
        guard let recorder = self.recorder else { return 0 }
        recorder.updateMeters()
        let quietestDecibels: Float = -50
        let decibels = min(max(recorder.averagePower(forChannel: 0), quietestDecibels), 0)
        return CGFloat(1 - decibels / quietestDecibels)
    }

    func startRecording() async throws {
        if AVAudioApplication.shared.recordPermission == .denied {
            throw AIChatVoiceRecorderError.microphoneBlocked
        }

        if AVAudioApplication.shared.recordPermission == .undetermined {
            let status = await requestAccessPermission(kind: .microphone)
            if status != .allowed {
                throw AIChatVoiceRecorderError.microphoneDenied
            }
        }

        try Task.checkCancellation()
        let audioSession = AVAudioSession.sharedInstance()
        try audioSession.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker])
        try audioSession.setActive(true)
        self.isAudioSessionActive = true

        let fileUrl = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString.lowercased())
            .appendingPathExtension("m4a")
        let settings: [String: Int] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 44_100,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue
        ]
        self.currentFileUrl = fileUrl
        do {
            let recorder = try AVAudioRecorder(url: fileUrl, settings: settings)
            recorder.isMeteringEnabled = true
            guard recorder.record() else {
                throw AIChatVoiceRecorderError.recordingStartFailed
            }
            self.recorder = recorder
        } catch {
            self.cancelRecording()
            throw error
        }
    }

    func stopRecording() async throws -> AIChatRecordedAudio {
        guard let recorder = self.recorder, let fileUrl = self.currentFileUrl else {
            throw AIChatVoiceRecorderError.invalidRecording
        }

        recorder.stop()
        self.recorder = nil
        self.currentFileUrl = nil
        self.deactivateAudioSession()

        do {
            let attributes = try FileManager.default.attributesOfItem(atPath: fileUrl.path)
            let fileSize = attributes[.size] as? NSNumber
            if fileSize?.intValue ?? 0 <= 0 {
                throw AIChatVoiceRecorderError.emptyRecording
            }
        } catch {
            try? FileManager.default.removeItem(at: fileUrl)
            throw error
        }

        return AIChatRecordedAudio(
            fileUrl: fileUrl,
            fileName: "chat-dictation.m4a",
            mediaType: "audio/mp4"
        )
    }

    func cancelRecording() {
        self.recorder?.stop()
        self.recorder = nil
        if let currentFileUrl = self.currentFileUrl {
            try? FileManager.default.removeItem(at: currentFileUrl)
        }
        self.currentFileUrl = nil
        self.deactivateAudioSession()
    }

    private func deactivateAudioSession() {
        guard self.isAudioSessionActive else {
            return
        }

        try? AVAudioSession.sharedInstance().setActive(false)
        self.isAudioSessionActive = false
    }
}

@MainActor
final class AIChatDisabledVoiceRecorder: AIChatVoiceRecording {
    let inputLevel: CGFloat = 0

    func startRecording() async throws {
        throw AIChatVoiceRecorderError.microphoneUnavailable
    }

    func stopRecording() async throws -> AIChatRecordedAudio {
        throw AIChatVoiceRecorderError.invalidRecording
    }

    func cancelRecording() {
    }
}

struct AIChatDisabledAudioTranscriber: AIChatAudioTranscribing {
    func transcribe(
        session: CloudLinkedSession,
        sessionId: String?,
        recordedAudio: AIChatRecordedAudio
    ) async throws -> AIChatTranscriptionResult {
        _ = session
        _ = sessionId
        _ = recordedAudio
        throw AIChatTranscriptionError.serviceUnavailable
    }
}

private struct AIChatTranscriptionResponse: Decodable {
    let text: String
    let sessionId: String
}

final class AIChatTranscriptionService: @unchecked Sendable {
    private let session: URLSession
    private let decoder: JSONDecoder
    private let ownOpenAIKeyStore: OwnOpenAIKeyStore
    private let consentReceiptProvider: AIConsentReceiptProvider

    convenience init(session: URLSession, decoder: JSONDecoder, ownOpenAIKeyStore: OwnOpenAIKeyStore) {
        self.init(
            session: session,
            decoder: decoder,
            ownOpenAIKeyStore: ownOpenAIKeyStore,
            consentReceiptProvider: { _ in throw AIConsentError.required }
        )
    }

    init(
        session: URLSession,
        decoder: JSONDecoder,
        ownOpenAIKeyStore: OwnOpenAIKeyStore,
        consentReceiptProvider: @escaping AIConsentReceiptProvider
    ) {
        self.session = session
        self.decoder = decoder
        self.ownOpenAIKeyStore = ownOpenAIKeyStore
        self.consentReceiptProvider = consentReceiptProvider
    }
}

extension AIChatTranscriptionService: AIChatAudioTranscribing {
    func transcribe(
        session: CloudLinkedSession,
        sessionId: String?,
        recordedAudio: AIChatRecordedAudio
    ) async throws -> AIChatTranscriptionResult {
        let consentId = try await self.consentReceiptProvider(session)
        var request = try self.makeRequest(
            session: session,
            sessionId: sessionId,
            recordedAudio: recordedAudio
        )
        request.setValue(consentId, forHTTPHeaderField: aiConsentIdHeader)

        do {
            try Task.checkCancellation()
            guard try await self.consentReceiptProvider(session) == consentId else { throw AIConsentError.required }
            let (data, response) = try await self.session.data(for: request)
            guard let httpResponse = response as? HTTPURLResponse else {
                throw AIChatTranscriptionError.serviceUnavailable
            }

            guard httpResponse.statusCode >= 200 && httpResponse.statusCode < 300 else {
                throw self.mapTranscriptionFailure(
                    statusCode: httpResponse.statusCode,
                    data: data,
                    configurationMode: session.configurationMode
                )
            }

            let transcriptionResponse = try self.decoder.decode(AIChatTranscriptionResponse.self, from: data)
            return AIChatTranscriptionResult(
                text: transcriptionResponse.text,
                sessionId: transcriptionResponse.sessionId
            )
        } catch let error as AIChatTranscriptionError {
            throw error
        } catch {
            throw AIChatTranscriptionError.serviceUnavailable
        }
    }

    private func makeRequest(
        session: CloudLinkedSession,
        sessionId: String?,
        recordedAudio: AIChatRecordedAudio
    ) throws -> URLRequest {
        let trimmedBaseUrl = session.apiBaseUrl.hasSuffix("/") ? String(session.apiBaseUrl.dropLast()) : session.apiBaseUrl
        guard let url = URL(string: "\(trimmedBaseUrl)/chat/transcriptions") else {
            throw AIChatTranscriptionError.invalidBaseUrl
        }

        let boundary = "Boundary-\(UUID().uuidString.lowercased())"
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(session.authorization.headerValue, forHTTPHeaderField: "Authorization")
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        if let ownOpenAIKey = try self.ownOpenAIKeyStore.loadActiveApiKey() {
            request.setValue(ownOpenAIKey, forHTTPHeaderField: ownOpenAIKeyRequestHeaderName)
        }
        request.httpBody = try self.makeMultipartBody(
            boundary: boundary,
            sessionId: sessionId,
            workspaceId: session.workspaceId,
            recordedAudio: recordedAudio
        )
        return request
    }

    /**
     Normalize backend dictation failures through the shared AI availability
     mapper so official and custom servers present consistent user-facing copy.

     A `408` or `504` returns `.serverTimeout` instead of `.serverMessage`, with the identical
     message: the status is the only thing carried out of here, and only so the analytics mapper can
     name that failure `timeout`.
     */
    private func mapTranscriptionFailure(
        statusCode: Int,
        data: Data,
        configurationMode: CloudServiceConfigurationMode
    ) -> AIChatTranscriptionError {
        let errorDetails = decodeCloudApiErrorDetails(data: data, requestId: nil)
        if errorDetails.code == "CHAT_TRANSCRIPTION_INVALID_AUDIO" || statusCode == 422 {
            return .invalidAudio
        }

        if isAiLimitReachedCode(errorDetails.code) {
            return .aiLimitReached
        }

        if isOwnOpenAIKeyErrorCode(errorDetails.code) {
            return .ownOpenAIKeyError(errorDetails.message)
        }

        let message = makeAIChatUserFacingErrorMessage(
            rawMessage: errorDetails.message,
            code: errorDetails.code,
            requestId: errorDetails.requestId,
            configurationMode: configurationMode,
            surface: .dictation
        )
        // Checked after the invalid-audio branch: a 408 carrying that code is invalid audio, not a timeout.
        if statusCode == 408 || statusCode == 504 {
            return .serverTimeout(message)
        }

        return .serverMessage(message)
    }

    private func makeMultipartBody(
        boundary: String,
        sessionId: String?,
        workspaceId: String?,
        recordedAudio: AIChatRecordedAudio
    ) throws -> Data {
        let audioData = try Data(contentsOf: recordedAudio.fileUrl)
        var body = Data()
        if let sessionId, sessionId.isEmpty == false {
            body.append(Data("--\(boundary)\r\n".utf8))
            body.append(Data("Content-Disposition: form-data; name=\"sessionId\"\r\n\r\n".utf8))
            body.append(Data("\(sessionId)\r\n".utf8))
        }
        if let workspaceId, workspaceId.isEmpty == false {
            body.append(Data("--\(boundary)\r\n".utf8))
            body.append(Data("Content-Disposition: form-data; name=\"workspaceId\"\r\n\r\n".utf8))
            body.append(Data("\(workspaceId)\r\n".utf8))
        }
        body.append(Data("--\(boundary)\r\n".utf8))
        body.append(Data("Content-Disposition: form-data; name=\"source\"\r\n\r\n".utf8))
        body.append(Data("ios\r\n".utf8))
        body.append(Data("--\(boundary)\r\n".utf8))
        body.append(Data("Content-Disposition: form-data; name=\"file\"; filename=\"\(recordedAudio.fileName)\"\r\n".utf8))
        body.append(Data("Content-Type: \(recordedAudio.mediaType)\r\n\r\n".utf8))
        body.append(audioData)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        return body
    }
}

func insertAIChatDictationTranscript(
    draft: String,
    transcript: String,
    selection: AIChatDictationInsertionSelection?
) -> AIChatDictationInsertionResult {
    let trimmedTranscript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalizedSelection = normalizeAIChatDictationSelection(
        selection: selection,
        maxUtf16Offset: draft.utf16.count
    )
    guard trimmedTranscript.isEmpty == false else {
        return AIChatDictationInsertionResult(text: draft, selection: normalizedSelection)
    }

    let startIndex = String.Index(utf16Offset: normalizedSelection.startUtf16Offset, in: draft)
    let endIndex = String.Index(utf16Offset: normalizedSelection.endUtf16Offset, in: draft)
    let before = String(draft[..<startIndex])
    let after = String(draft[endIndex...])
    let prefix = before.isEmpty || before.last?.isWhitespace == true ? "" : " "
    let suffix = after.isEmpty || after.first?.isWhitespace == true ? "" : " "
    let insertedText = prefix + trimmedTranscript + suffix
    let updatedText = before + insertedText + after
    let caretOffset = before.utf16.count + insertedText.utf16.count

    return AIChatDictationInsertionResult(
        text: updatedText,
        selection: AIChatDictationInsertionSelection(
            startUtf16Offset: caretOffset,
            endUtf16Offset: caretOffset
        )
    )
}

private func normalizeAIChatDictationSelection(
    selection: AIChatDictationInsertionSelection?,
    maxUtf16Offset: Int
) -> AIChatDictationInsertionSelection {
    guard let selection else {
        return AIChatDictationInsertionSelection(
            startUtf16Offset: maxUtf16Offset,
            endUtf16Offset: maxUtf16Offset
        )
    }

    let clampedStart = min(max(selection.startUtf16Offset, 0), maxUtf16Offset)
    let clampedEnd = min(max(selection.endUtf16Offset, 0), maxUtf16Offset)
    return clampedStart <= clampedEnd
        ? AIChatDictationInsertionSelection(startUtf16Offset: clampedStart, endUtf16Offset: clampedEnd)
        : AIChatDictationInsertionSelection(startUtf16Offset: clampedEnd, endUtf16Offset: clampedStart)
}
