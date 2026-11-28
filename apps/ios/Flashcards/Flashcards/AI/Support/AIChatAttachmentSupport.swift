import Foundation
import UIKit
import UniformTypeIdentifiers

private let aiChatCanonicalFileMediaTypesByExtension: [String: String] = [
    "apkg": "application/apkg",
    "colpkg": "application/apkg",
    "csv": "text/csv",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "html": "text/html",
    "js": "text/javascript",
    "json": "application/json",
    "log": "text/plain",
    "md": "text/markdown",
    "mochi": "application/zip",
    "ofc": "application/zip",
    "pdf": "application/pdf",
    "py": "text/x-python",
    "sql": "text/plain",
    "ts": "application/typescript",
    "txt": "text/plain",
    "xls": "application/vnd.ms-excel",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "xml": "text/xml",
    "yaml": "application/x-yaml",
    "yml": "application/x-yaml",
    "zip": "application/zip"
]
private let aiChatAttachmentFilesDirectoryName: String = "ai-chat-attachments"

let aiChatAttachmentErrorDomain: String = "AIChatAttachment"

/**
 * How the attachment builders below classify a refusal, carried as the error's code.
 *
 * Named rather than written as a literal at each throw site because the analytics failure mapping
 * reads the classification the throw already made; matching on a localized message instead would
 * break in every language but one.
 */
enum AIChatAttachmentErrorCode: Int {
    case unsupportedType = 1
    case tooLarge = 2
    case imageEncodeFailed = 3
    case imageDimensionsInvalid = 4
}

/// Nil for anything raised outside this file, which the callers treat as an unclassified failure.
func aiChatAttachmentErrorCode(error: Error) -> AIChatAttachmentErrorCode? {
    let nsError = error as NSError
    guard nsError.domain == aiChatAttachmentErrorDomain else {
        return nil
    }

    return AIChatAttachmentErrorCode(rawValue: nsError.code)
}

enum AIChatAttachmentMenuAction: String, CaseIterable, Identifiable {
    case takePhoto
    case choosePhoto
    case chooseFile

    var id: String {
        self.rawValue
    }

    var title: String {
        localizedAIAttachmentMenuActionTitle(self)
    }

    var systemImage: String {
        switch self {
        case .takePhoto:
            return "camera"
        case .choosePhoto:
            return "photo"
        case .chooseFile:
            return "doc"
        }
    }
}

func aiChatAttachmentMenuActions() -> [AIChatAttachmentMenuAction] {
    [
        .takePhoto,
        .choosePhoto,
        .chooseFile,
    ]
}

/// Declared in `UTImportedTypeDeclarations` of `Config/Info.plist`, because a type exported by another
/// installed app, such as AnkiMobile, may take the extension first; the extension lookup covers that case.
private let aiChatImportedContentTypesByExtension: [String: UTType] = [
    "apkg": UTType(importedAs: "com.nibomo.anki-package"),
    "colpkg": UTType(importedAs: "com.nibomo.anki-collection-package"),
    "mochi": UTType(importedAs: "com.nibomo.mochi-export"),
    "ofc": UTType(importedAs: "com.nibomo.noji-export"),
]

func aiChatFileImporterContentTypes(fileExtension: String) -> [UTType] {
    var types: [UTType] = []
    if let importedType = aiChatImportedContentTypesByExtension[fileExtension] {
        types.append(importedType)
    }
    if let extensionType = UTType(filenameExtension: fileExtension), types.contains(extensionType) == false {
        types.append(extensionType)
    }
    return types
}

func aiChatImporterContentTypes() -> [UTType] {
    let baseTypes = Set(aiChatSupportedFileExtensions.flatMap(aiChatFileImporterContentTypes(fileExtension:)))

    return baseTypes.sorted { left, right in
        left.identifier < right.identifier
    }
}

func aiChatUnsupportedFileTypeError(fileExtension: String) -> NSError {
    NSError(
        domain: aiChatAttachmentErrorDomain,
        code: AIChatAttachmentErrorCode.unsupportedType.rawValue,
        userInfo: [
            NSLocalizedDescriptionKey: aiSettingsLocalizedFormat(
                "ai.attachment.error.unsupportedType",
                "Unsupported file type: .%@",
                fileExtension
            )
        ]
    )
}

struct AIChatAttachmentSelectionError: Error {
    let underlyingError: any Error
    let sizeBytes: Int?
}

func aiChatMakeAttachmentFromFile(url: URL) throws(AIChatAttachmentSelectionError) -> AIChatAttachment {
    try aiChatMakeAttachmentFromFile(url: url, fileName: url.lastPathComponent)
}

func aiChatMakeAttachmentFromFile(url: URL, fileName: String) throws(AIChatAttachmentSelectionError) -> AIChatAttachment {
    let fileExtension = (fileName as NSString).pathExtension.lowercased()
    guard aiChatSupportedFileExtensions.contains(fileExtension) else {
        throw AIChatAttachmentSelectionError(
            underlyingError: aiChatUnsupportedFileTypeError(fileExtension: fileExtension),
            sizeBytes: aiChatSelectedFileSize(url: url)
        )
    }

    let didAccess = url.startAccessingSecurityScopedResource()
    defer {
        if didAccess {
            url.stopAccessingSecurityScopedResource()
        }
    }

    var sourceByteCount: Int?
    do {
        let measuredByteCount = try aiChatFileByteCount(url: url)
        sourceByteCount = measuredByteCount
        try aiChatValidateAttachmentSize(
            byteCount: measuredByteCount,
            maximumByteCount: aiChatMaximumFileAttachmentBytes
        )
        let mediaType = try aiChatCanonicalFileAttachmentMediaType(fileExtension: fileExtension)
        let attachmentId = UUID().uuidString.lowercased()
        let fileURL = try aiChatAttachmentFileURL(attachmentId: attachmentId)
        try FileManager.default.copyItem(at: url, to: fileURL)
        // The upload declares the size of the copy it sends.
        let sizeBytes = try aiChatFileByteCount(url: fileURL)

        return AIChatAttachment(
            id: attachmentId,
            payload: .localFile(
                fileName: fileName,
                mediaType: mediaType,
                sizeBytes: sizeBytes
            )
        )
    } catch {
        throw AIChatAttachmentSelectionError(underlyingError: error, sizeBytes: sourceByteCount)
    }
}

func aiChatSelectedFileSize(url: URL) -> Int? {
    let didAccess = url.startAccessingSecurityScopedResource()
    defer {
        if didAccess {
            url.stopAccessingSecurityScopedResource()
        }
    }

    return try? aiChatFileByteCount(url: url)
}

private func aiChatCanonicalFileAttachmentMediaType(fileExtension: String) throws -> String {
    let normalizedExtension = fileExtension.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard let mediaType = aiChatCanonicalFileMediaTypesByExtension[normalizedExtension] else {
        throw aiChatUnsupportedFileTypeError(fileExtension: normalizedExtension)
    }

    return mediaType
}

func aiChatMakeImageAttachment(data: Data, fileName: String, mediaType: String) throws -> AIChatAttachment {
    let preparedImage = try aiChatPrepareImageAttachmentData(
        data: data,
        fileName: fileName,
        mediaType: mediaType
    )
    try aiChatValidateAttachmentSize(
        byteCount: preparedImage.data.count,
        maximumByteCount: aiChatMaximumImageAttachmentBytes
    )
    let attachmentId = UUID().uuidString.lowercased()
    let fileURL = try aiChatAttachmentFileURL(attachmentId: attachmentId)
    try preparedImage.data.write(to: fileURL, options: .atomic)

    return AIChatAttachment(
        id: attachmentId,
        payload: .localFile(
            fileName: preparedImage.fileName,
            mediaType: preparedImage.mediaType,
            sizeBytes: preparedImage.data.count
        )
    )
}

/**
 * The draft is persisted on every edit, so it names its file and image bytes instead of carrying them.
 * They stay in the caches directory, which the system may clear while a draft waits; sending then fails
 * with `AIChatAttachmentUnavailableError`.
 */
func aiChatAttachmentFileURL(attachmentId: String) throws -> URL {
    let directoryURL = try aiChatAttachmentFilesDirectoryURL()
    try FileManager.default.createDirectory(at: directoryURL, withIntermediateDirectories: true)
    return directoryURL.appendingPathComponent(attachmentId, isDirectory: false)
}

private func aiChatAttachmentFilesDirectoryURL() throws -> URL {
    try FileManager.default.url(
        for: .cachesDirectory,
        in: .userDomainMask,
        appropriateFor: nil,
        create: true
    ).appendingPathComponent(aiChatAttachmentFilesDirectoryName, isDirectory: true)
}

func aiChatExistingAttachmentFileURL(attachmentId: String) throws -> URL {
    let fileURL = try aiChatAttachmentFileURL(attachmentId: attachmentId)
    guard FileManager.default.fileExists(atPath: fileURL.path) else {
        throw AIChatAttachmentUnavailableError(attachmentId: attachmentId)
    }

    return fileURL
}

/// For attachments that were sent, refused by the draft, or taken out of it.
func aiChatRemoveAttachmentFiles(attachments: [AIChatAttachment]) {
    for attachment in attachments {
        guard case .localFile = attachment.payload else {
            continue
        }

        do {
            let fileURL = try aiChatAttachmentFileURL(attachmentId: attachment.id)
            try FileManager.default.removeItem(at: fileURL)
        } catch {
            logAIChatStoreEvent(
                action: "ai_chat_attachment_file_remove_failed",
                metadata: [
                    "attachmentId": attachment.id,
                    "error": Flashcards.errorMessage(error: error)
                ]
            )
        }
    }
}

/// For when every draft that could name a staged file is cleared.
func aiChatRemoveAllAttachmentFiles() {
    do {
        let directoryURL = try aiChatAttachmentFilesDirectoryURL()
        guard FileManager.default.fileExists(atPath: directoryURL.path) else {
            return
        }
        try FileManager.default.removeItem(at: directoryURL)
    } catch {
        logAIChatStoreEvent(
            action: "ai_chat_attachment_files_clear_failed",
            metadata: [
                "error": Flashcards.errorMessage(error: error)
            ]
        )
    }
}

/// `referencedAttachmentIds` must cover the drafts of every workspace and session, or this removes files a draft still names.
func aiChatRemoveUnreferencedAttachmentFiles(referencedAttachmentIds: Set<String>) {
    let fileURLs: [URL]
    do {
        let directoryURL = try aiChatAttachmentFilesDirectoryURL()
        guard FileManager.default.fileExists(atPath: directoryURL.path) else {
            return
        }
        fileURLs = try FileManager.default.contentsOfDirectory(
            at: directoryURL,
            includingPropertiesForKeys: nil
        )
    } catch {
        logAIChatStoreEvent(
            action: "ai_chat_attachment_files_sweep_failed",
            metadata: [
                "error": Flashcards.errorMessage(error: error)
            ]
        )
        return
    }

    for fileURL in fileURLs where referencedAttachmentIds.contains(fileURL.lastPathComponent) == false {
        do {
            try FileManager.default.removeItem(at: fileURL)
        } catch {
            logAIChatStoreEvent(
                action: "ai_chat_attachment_file_remove_failed",
                metadata: [
                    "attachmentId": fileURL.lastPathComponent,
                    "error": Flashcards.errorMessage(error: error)
                ]
            )
        }
    }
}

/// The backend's per-turn limits, checked before any byte is uploaded.
func validateAIChatOutgoingAttachments(attachments: [AIChatAttachment]) throws {
    var uploadCount = 0
    var imageByteCount = 0
    var oversizedFileSizes: [Int] = []
    for attachment in attachments {
        guard case .localFile(_, _, let sizeBytes) = attachment.payload else {
            continue
        }

        let maximumBytes = attachment.isImage ? aiChatMaximumImageAttachmentBytes : aiChatMaximumFileAttachmentBytes
        if sizeBytes > maximumBytes {
            oversizedFileSizes.append(sizeBytes)
        }
        uploadCount += 1
        if attachment.isImage {
            imageByteCount += sizeBytes
        }
    }

    if !oversizedFileSizes.isEmpty {
        throw AIChatAttachmentLimitError.filesTooLarge(sizeBytes: oversizedFileSizes)
    }
    if uploadCount > aiChatMaximumUploadsPerTurn {
        throw AIChatAttachmentLimitError.tooManyUploads
    }
    if imageByteCount > aiChatMaximumTurnImageAttachmentBytes {
        throw AIChatAttachmentLimitError.imagesTooLarge
    }
}

enum AIChatAttachmentLimitError: LocalizedError, Equatable {
    case filesTooLarge(sizeBytes: [Int])
    case tooManyUploads
    case imagesTooLarge

    var errorDescription: String? {
        switch self {
        case .filesTooLarge:
            return aiChatAttachmentTooLargeMessage()
        case .tooManyUploads:
            return aiChatTooManyUploadsMessage()
        case .imagesTooLarge:
            return aiChatTurnImagesTooLargeMessage()
        }
    }
}

struct AIChatAttachmentUnavailableError: LocalizedError, Equatable {
    let attachmentId: String

    var errorDescription: String? {
        aiChatAttachmentUnavailableMessage()
    }
}

func aiChatAttachmentTooLargeMessage() -> String {
    aiSettingsLocalized(
        "ai.attachment.error.fileTooLarge",
        "File is too large. Files can be at most 100 MB, and images at most 10 MB."
    )
}

func aiChatTooManyUploadsMessage() -> String {
    aiSettingsLocalized(
        "ai.attachment.error.tooManyFiles",
        "A message can include at most 10 files and images. Remove some of them, then try again."
    )
}

func aiChatTurnImagesTooLargeMessage() -> String {
    aiSettingsLocalized(
        "ai.attachment.error.imagesTooLarge",
        "The images in one message can be at most 15 MB together. Send some of them in another message."
    )
}

func aiChatAttachmentUnavailableMessage() -> String {
    aiSettingsLocalized(
        "ai.attachment.error.unavailable",
        "An attachment is no longer on this device. Remove it, attach it again, then try again."
    )
}

func aiChatAttachmentUploadFailedMessage() -> String {
    aiSettingsLocalized(
        "ai.attachment.error.uploadFailed",
        "Couldn’t upload an attachment. Check your connection, then try again."
    )
}

enum AIChatAttachmentPresentationResult: Equatable {
    case present
    case stopSilently
    case showAlert(AIChatAlert)
}

func aiChatCameraPresentationResult(
    initialStatus: AccessPermissionStatus,
    requestedStatus: AccessPermissionStatus?
) -> AIChatAttachmentPresentationResult {
    switch initialStatus {
    case .allowed:
        return .present
    case .askEveryTime:
        guard let requestedStatus else {
            return .stopSilently
        }

        switch requestedStatus {
        case .allowed:
            return .present
        case .blocked, .askEveryTime:
            return .stopSilently
        case .limited, .unavailable:
            return .showAlert(
                .generalError(
                    title: aiSettingsLocalized("ai.error.title", "Error"),
                    message: aiSettingsLocalized(
                        "ai.attachment.error.cameraUnavailable",
                        "Camera is not available on this device."
                    )
                )
            )
        }
    case .blocked, .limited:
        return .showAlert(.attachmentSettings(source: .camera))
    case .unavailable:
        return .showAlert(
            .generalError(
                title: aiSettingsLocalized("ai.error.title", "Error"),
                message: aiSettingsLocalized(
                    "ai.attachment.error.cameraUnavailable",
                    "Camera is not available on this device."
                )
            )
        )
    }
}

func aiChatFileImportAlert(error: Error) -> AIChatAlert {
    if aiChatIsFilePermissionError(error: error) {
        return .attachmentSettings(source: .files)
    }

    return aiChatGeneralErrorAlert(error: error, resumeAttemptSequence: nil)
}

func aiChatIsFilePermissionError(error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == NSCocoaErrorDomain {
        let noPermissionCodes = [
            CocoaError.Code.fileReadNoPermission.rawValue,
            CocoaError.Code.fileWriteNoPermission.rawValue,
        ]
        return noPermissionCodes.contains(nsError.code)
    }

    if nsError.domain == NSPOSIXErrorDomain {
        let noPermissionCodes = [
            Int(EACCES),
            Int(EPERM),
        ]
        return noPermissionCodes.contains(nsError.code)
    }

    return false
}

func aiChatValidateAttachmentSize(byteCount: Int, maximumByteCount: Int) throws {
    if byteCount > maximumByteCount {
        throw NSError(
            domain: aiChatAttachmentErrorDomain,
            code: AIChatAttachmentErrorCode.tooLarge.rawValue,
            userInfo: [
                NSLocalizedDescriptionKey: aiChatAttachmentTooLargeMessage(),
            ]
        )
    }
}

private func aiChatFileByteCount(url: URL) throws -> Int {
    guard let fileSize = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize else {
        throw CocoaError(.fileReadUnknown, userInfo: [NSURLErrorKey: url])
    }

    return fileSize
}

private struct AIChatPreparedImageAttachment {
    let data: Data
    let fileName: String
    let mediaType: String
}

private struct AIChatImageCompressionPolicy {
    let maximumSidePixels: CGFloat
    let quality: CGFloat
}

private let aiChatDefaultImageCompressionPolicy = AIChatImageCompressionPolicy(
    maximumSidePixels: 2_048,
    quality: 0.8
)
private let aiChatFallbackImageCompressionPolicy = AIChatImageCompressionPolicy(
    maximumSidePixels: 1_280,
    quality: 0.55
)

private func aiChatPrepareImageAttachmentData(
    data: Data,
    fileName: String,
    mediaType: String
) throws -> AIChatPreparedImageAttachment {
    guard let image = UIImage(data: data) else {
        try aiChatValidateAttachmentSize(
            byteCount: data.count,
            maximumByteCount: aiChatMaximumImageAttachmentBytes
        )
        return AIChatPreparedImageAttachment(
            data: data,
            fileName: fileName,
            mediaType: mediaType
        )
    }

    let compressedData = try aiChatCompressImage(
        image: image,
        policy: aiChatDefaultImageCompressionPolicy
    )
    if compressedData.count <= aiChatMaximumImageAttachmentBytes {
        return AIChatPreparedImageAttachment(
            data: compressedData,
            fileName: aiChatJpegFileName(fileName),
            mediaType: "image/jpeg"
        )
    }

    let fallbackData = try aiChatCompressImage(
        image: image,
        policy: aiChatFallbackImageCompressionPolicy
    )
    return AIChatPreparedImageAttachment(
        data: fallbackData,
        fileName: aiChatJpegFileName(fileName),
        mediaType: "image/jpeg"
    )
}

private func aiChatCompressImage(
    image: UIImage,
    policy: AIChatImageCompressionPolicy
) throws -> Data {
    let scaledSize = try aiChatScaledImageSize(
        imageSize: image.size,
        maximumSidePixels: policy.maximumSidePixels
    )
    let format = UIGraphicsImageRendererFormat.default()
    format.scale = 1
    format.opaque = true
    let renderer = UIGraphicsImageRenderer(size: scaledSize, format: format)
    let renderedImage = renderer.image { _ in
        UIColor.white.setFill()
        UIRectFill(CGRect(origin: .zero, size: scaledSize))
        image.draw(in: CGRect(origin: .zero, size: scaledSize))
    }

    guard let compressedData = renderedImage.jpegData(compressionQuality: policy.quality) else {
        throw NSError(
            domain: aiChatAttachmentErrorDomain,
            code: AIChatAttachmentErrorCode.imageEncodeFailed.rawValue,
            userInfo: [
                NSLocalizedDescriptionKey: aiSettingsLocalized(
                    "ai.attachment.error.imageEncodeFailed",
                    "Failed to prepare the selected photo."
                ),
            ]
        )
    }

    return compressedData
}

private func aiChatScaledImageSize(
    imageSize: CGSize,
    maximumSidePixels: CGFloat
) throws -> CGSize {
    guard imageSize.width > 0, imageSize.height > 0 else {
        throw NSError(
            domain: aiChatAttachmentErrorDomain,
            code: AIChatAttachmentErrorCode.imageDimensionsInvalid.rawValue,
            userInfo: [
                NSLocalizedDescriptionKey: aiSettingsLocalized(
                    "ai.attachment.error.imageDimensionsInvalid",
                    "Failed to read the selected photo."
                ),
            ]
        )
    }

    let longestSide = max(imageSize.width, imageSize.height)
    if longestSide <= maximumSidePixels {
        return CGSize(
            width: max(1, imageSize.width.rounded()),
            height: max(1, imageSize.height.rounded())
        )
    }

    let scale = maximumSidePixels / longestSide
    return CGSize(
        width: max(1, (imageSize.width * scale).rounded()),
        height: max(1, (imageSize.height * scale).rounded())
    )
}

private func aiChatJpegFileName(_ fileName: String) -> String {
    let baseName = URL(fileURLWithPath: fileName)
        .deletingPathExtension()
        .lastPathComponent
        .trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedBaseName = baseName.isEmpty ? "photo" : baseName
    return "\(resolvedBaseName).jpg"
}
