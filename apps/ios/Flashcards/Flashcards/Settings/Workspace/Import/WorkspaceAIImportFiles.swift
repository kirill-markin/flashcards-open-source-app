import Foundation
import UniformTypeIdentifiers

struct WorkspaceAIImportFile: Identifiable, Sendable {
    let url: URL
    let stagedDirectory: URL?
    let sizeBytes: Int?

    var id: URL { self.url }

    func removeStagedCopy() {
        if let stagedDirectory {
            removeAIImportDirectory(url: stagedDirectory)
        }
    }
}

enum AIImportFileError: LocalizedError {
    case invalidAttachment(fileName: String)
    case unreadable(fileName: String, underlyingError: any Error)

    var errorDescription: String? {
        switch self {
        case .invalidAttachment(let fileName):
            return aiSettingsLocalizedFormat(
                "settings.workspace.import.aiImport.invalidAttachment",
                "%@ is empty or unsupported.",
                fileName
            )
        case .unreadable(let fileName, let underlyingError):
            return "\(fileName): \(underlyingError.localizedDescription)"
        }
    }
}

func validateAIImportFileExtension(fileName: String) throws {
    let fileExtension = (fileName as NSString).pathExtension.lowercased()
    guard aiChatSupportedFileExtensions.contains(fileExtension) || aiChatImageFileType(fileExtension: fileExtension) != nil else {
        throw AIImportFileError.invalidAttachment(fileName: fileName)
    }
}

func stageAIImportDropFile(url: URL, fileName: String) throws -> WorkspaceAIImportFile {
    try validateAIImportFileExtension(fileName: fileName)
    let didAccess = url.startAccessingSecurityScopedResource()
    defer {
        if didAccess {
            url.stopAccessingSecurityScopedResource()
        }
    }

    let values: URLResourceValues
    do {
        values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
    } catch {
        throw AIImportFileError.unreadable(fileName: fileName, underlyingError: error)
    }
    guard values.isRegularFile == true, let size = values.fileSize, size > 0 else {
        throw AIImportFileError.invalidAttachment(fileName: fileName)
    }
    do {
        if aiChatImageFileType(fileExtension: (fileName as NSString).pathExtension) == nil {
            try aiChatValidateAttachmentSize(byteCount: size, maximumByteCount: aiChatMaximumFileAttachmentBytes)
        }
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        let copy = directory.appendingPathComponent(fileName, isDirectory: false)
        do {
            try FileManager.default.copyItem(at: url, to: copy)
        } catch {
            removeAIImportDirectory(url: directory)
            throw error
        }
        return WorkspaceAIImportFile(url: copy, stagedDirectory: directory, sizeBytes: size)
    } catch {
        throw AIImportFileError.unreadable(fileName: fileName, underlyingError: error)
    }
}

private func removeAIImportDirectory(url: URL) {
    do {
        try FileManager.default.removeItem(at: url)
    } catch {
        logAIChatStoreEvent(
            action: "ai_import_drop_directory_remove_failed",
            metadata: ["path": url.path, "error": Flashcards.errorMessage(error: error)]
        )
    }
}

func collectAIImportDropFiles(
    drops: [AsyncStream<Result<WorkspaceAIImportFile, any Error>>]
) async throws -> [WorkspaceAIImportFile] {
    var files: [WorkspaceAIImportFile] = []
    var firstError: (any Error)?
    for drop in drops {
        for await result in drop {
            switch result {
            case .success(let file):
                files.append(file)
            case .failure(let error):
                firstError = firstError ?? error
            }
        }
    }
    if let firstError {
        files.forEach { $0.removeStagedCopy() }
        throw firstError
    }
    return files
}

func stageAIImportFiles(urls: [URL], quizletText: String?) throws -> [AIChatAttachment] {
    var attachments: [AIChatAttachment] = []
    do {
        for url in urls {
            try Task.checkCancellation()
            let attachment: AIChatAttachment
            do {
                attachment = try aiChatMakeAttachmentFromFileURL(url: url)
            } catch let failure {
                Analytics.track(
                    .chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: failure.sizeBytes),
                    screen: .libraryImportSource
                )
                throw AIImportFileError.unreadable(fileName: url.lastPathComponent, underlyingError: failure.underlyingError)
            }
            attachments.append(attachment)
            if case .localFile(_, _, let sizeBytes) = attachment.payload, sizeBytes == 0 {
                Analytics.track(.chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: sizeBytes), screen: .libraryImportSource)
                throw AIImportFileError.invalidAttachment(fileName: url.lastPathComponent)
            }
        }
        if let quizletText {
            try Task.checkCancellation()
            attachments.append(try stageAIImportPastedText(text: quizletText))
        }
        try validateAIChatOutgoingAttachments(attachments: attachments)
        return attachments
    } catch {
        if let limit = error as? AIChatAttachmentLimitError, limit == .imagesTooLarge {
            Analytics.track(.chatAttachmentSendRejected(reason: .imagesTooLarge), screen: .libraryImportSource)
        }
        aiChatRemoveAttachmentFiles(attachments: attachments)
        throw error
    }
}

private func stageAIImportPastedText(text: String) throws -> AIChatAttachment {
    let fileName = "quizlet.txt"
    let sizeBytes = text.utf8.count
    let attachmentId = UUID().uuidString.lowercased()
    do {
        try aiChatValidateAttachmentSize(byteCount: sizeBytes, maximumByteCount: aiChatMaximumFileAttachmentBytes)
        try Data(text.utf8).write(to: try aiChatAttachmentFileURL(attachmentId: attachmentId), options: .atomic)
    } catch {
        Analytics.track(.chatFileUploadAttempted(outcome: .selectionFailed, sizeBytes: sizeBytes), screen: .libraryImportSource)
        throw AIImportFileError.unreadable(fileName: fileName, underlyingError: error)
    }
    return AIChatAttachment(
        id: attachmentId,
        payload: .localFile(fileName: fileName, mediaType: "text/plain", sizeBytes: sizeBytes)
    )
}
