import Foundation

enum AIImportSource: String, Hashable, CaseIterable, Sendable {
    case quizlet
    case anki
    case noji
    case knowt
    case remnote
    case brainscape
    case studysmarter
    case cram
    case mochi
    case supermemo
    case ankiapp
    case gizmo
    case other

    private var brandName: String? {
        switch self {
        case .quizlet: "Quizlet"
        case .anki: "Anki"
        case .noji: "Noji"
        case .knowt: "Knowt"
        case .remnote: "RemNote"
        case .brainscape: "Brainscape"
        case .studysmarter: "StudySmarter"
        case .cram: "Cram"
        case .mochi: "Mochi"
        case .supermemo: "SuperMemo"
        case .ankiapp: "AlgoApp (formerly AnkiApp)"
        case .gizmo: "Gizmo"
        case .other: nil
        }
    }

    var formatsText: String {
        switch self {
        case .quizlet: aiSettingsLocalized("settings.workspace.import.aiImport.pasteSubtitle", "Paste exported text")
        case .anki: ".apkg, .colpkg"
        case .noji: ".csv, .ofc"
        case .knowt, .gizmo: ".pdf"
        case .remnote: ".apkg, .md, .txt"
        case .brainscape, .studysmarter, .cram: ".csv"
        case .mochi: ".mochi"
        case .supermemo: ".xml"
        case .ankiapp: ".zip, .xml"
        case .other: "CSV, TXT, XLSX, PDF"
        }
    }

    var localizedTitle: String {
        guard let brandName = self.brandName else {
            return aiSettingsLocalized("settings.workspace.import.aiImport.titleOther", "Import from another app")
        }
        return aiSettingsLocalizedFormat("settings.workspace.import.aiImport.title", "Import from %@", brandName)
    }

    var rowAccessibilityIdentifier: String {
        switch self {
        case .quizlet: UITestIdentifier.libraryQuizletImportRow
        case .anki: UITestIdentifier.libraryAnkiImportRow
        case .noji: UITestIdentifier.libraryNojiImportRow
        case .knowt: UITestIdentifier.libraryKnowtImportRow
        case .remnote: UITestIdentifier.libraryRemNoteImportRow
        case .brainscape: UITestIdentifier.libraryBrainscapeImportRow
        case .studysmarter: UITestIdentifier.libraryStudySmarterImportRow
        case .cram: UITestIdentifier.libraryCramImportRow
        case .mochi: UITestIdentifier.libraryMochiImportRow
        case .supermemo: UITestIdentifier.librarySuperMemoImportRow
        case .ankiapp: UITestIdentifier.libraryAnkiAppImportRow
        case .gizmo: UITestIdentifier.libraryGizmoImportRow
        case .other: UITestIdentifier.libraryOtherAppImportRow
        }
    }
}
