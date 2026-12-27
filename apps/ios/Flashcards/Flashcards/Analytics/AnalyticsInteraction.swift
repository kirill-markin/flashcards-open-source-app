import Foundation

extension WorkspaceImportFormat {
    var analyticsSource: String {
        switch self {
        case .aiImport(let source): source.rawValue
        case .nibomo: "nibomo"
        case .spreadsheet: "spreadsheet"
        }
    }
}

extension WorkspacePackageExportFormat {
    var analyticsFormat: String {
        switch self {
        case .nibomo: "nibomo"
        case .anki: "anki"
        }
    }
}

enum AnalyticsFileOrigin: Sendable, Equatable {
    case importData(WorkspaceImportFormat)
    case chat

    var properties: [String: AnalyticsPropertyValue] {
        switch self {
        case .importData(let source):
            ["origin": .string("import"), "source": .string(source.analyticsSource)]
        case .chat:
            ["origin": .string("chat")]
        }
    }
}

enum AnalyticsFilePickerKind: String, Sendable {
    case document
    case photoLibrary = "photo_library"
    case camera
}

enum AnalyticsAttachmentFormat: String, Sendable {
    case apkg, colpkg, csv, ofc, pdf, md, txt, mochi, xml, zip, xlsx, xls, json, docx
    case html, py, js, ts, yaml, image, nibomo, other

    init(fileExtension: String) {
        let value = fileExtension.lowercased()
        switch value {
        case "yml": self = .yaml
        case "htm": self = .html
        case "markdown": self = .md
        case "text": self = .txt
        case "jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff", "avif":
            self = .image
        default: self = Self(rawValue: value) ?? .other
        }
    }
}

enum AnalyticsCatalogEntryPoint: String, Sendable {
    case review
    case library
}

extension CatalogSortOrder {
    var analyticsSort: String {
        switch self {
        case .relevance: "relevance"
        case .title: "title"
        case .newest: "newest"
        }
    }
}

struct AnalyticsCatalogQuery: Sendable, Equatable {
    let length: Int
    let text: String?

    init(_ query: String) {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        self.length = trimmed.unicodeScalars.count
        let normalized = query.lowercased().unicodeScalars
            .split(whereSeparator: { $0.properties.isWhitespace })
            .map(String.init)
            .joined(separator: " ")
        self.text = Self.isAllowed(normalized) ? normalized : nil
    }

    // Match productAnalyticsCatalogSearchQueryPattern in Unicode scalars, including combining marks.
    private static func isAllowed(_ text: String) -> Bool {
        let scalars = text.unicodeScalars
        guard (1...64).contains(scalars.count), scalars.first != "-", scalars.last != "-" else {
            return false
        }
        return scalars.allSatisfy { scalar in
            switch scalar.properties.generalCategory {
            case .lowercaseLetter, .otherLetter, .modifierLetter, .nonspacingMark, .spacingMark, .decimalNumber:
                true
            default:
                scalar == " " || scalar == "-"
            }
        }
    }
}

enum AnalyticsCatalogInstallStage: String, Sendable {
    case signin
    case preview
    case preinstallSync = "preinstall_sync"
    case install
    case postinstallSync = "postinstall_sync"
}

enum AnalyticsCatalogInstallFailureReason: String, Sendable {
    case packageUnavailable = "package_unavailable"
    case workspaceUnavailable = "workspace_unavailable"
    case rateLimited = "rate_limited"
    case offline
    case timeout
    case networkError = "network_error"
    case unauthorized
    case conflict
    case storageError = "storage_error"
    case contractError = "contract_error"
    case serverError = "server_error"
    case cancelled
}

enum AnalyticsReviewFilterKind: String, Sendable {
    case allCards = "all_cards"
    case deck
    case tags
}
