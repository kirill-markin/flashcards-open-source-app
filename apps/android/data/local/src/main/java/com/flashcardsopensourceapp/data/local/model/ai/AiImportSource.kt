package com.flashcardsopensourceapp.data.local.model.ai

/** Source hints for the Library menu. Every source accepts all chat attachments. */
sealed interface AiImportSourceInput {
    /** The pasted text goes to AI chat as one plain-text attachment named [attachmentFileName]. */
    data class PastedText(val attachmentFileName: String) : AiImportSourceInput

    data class Files(val formats: String) : AiImportSourceInput
}

/**
 * Keep a row per source brand even when file formats overlap. Every row hands off to the same AI import flow.
 * [brandName] is never translated and is null only for the catch-all row.
 */
enum class AiImportSource(
    val id: String,
    val brandName: String?,
    val input: AiImportSourceInput
) {
    QUIZLET(
        id = "quizlet",
        brandName = "Quizlet",
        input = AiImportSourceInput.PastedText(attachmentFileName = "quizlet.txt")
    ),
    ANKI(
        id = "anki",
        brandName = "Anki",
        input = AiImportSourceInput.Files(formats = ".apkg, .colpkg")
    ),
    NOJI(
        id = "noji",
        brandName = "Noji",
        input = AiImportSourceInput.Files(formats = ".csv, .ofc")
    ),
    KNOWT(
        id = "knowt",
        brandName = "Knowt",
        input = AiImportSourceInput.Files(formats = ".pdf")
    ),
    REMNOTE(
        id = "remnote",
        brandName = "RemNote",
        input = AiImportSourceInput.Files(formats = ".apkg, .md, .txt")
    ),
    BRAINSCAPE(
        id = "brainscape",
        brandName = "Brainscape",
        input = AiImportSourceInput.Files(formats = ".csv")
    ),
    STUDYSMARTER(
        id = "studysmarter",
        brandName = "StudySmarter",
        input = AiImportSourceInput.Files(formats = ".csv")
    ),
    CRAM(
        id = "cram",
        brandName = "Cram",
        input = AiImportSourceInput.Files(formats = ".csv")
    ),
    MOCHI(
        id = "mochi",
        brandName = "Mochi",
        input = AiImportSourceInput.Files(formats = ".mochi")
    ),
    SUPERMEMO(
        id = "supermemo",
        brandName = "SuperMemo",
        input = AiImportSourceInput.Files(formats = ".xml")
    ),
    ANKIAPP(
        id = "ankiapp",
        brandName = "AlgoApp (formerly AnkiApp)",
        input = AiImportSourceInput.Files(formats = ".zip, .xml")
    ),
    GIZMO(
        id = "gizmo",
        brandName = "Gizmo",
        input = AiImportSourceInput.Files(formats = ".pdf")
    ),
    OTHER(
        id = "other",
        brandName = null,
        input = AiImportSourceInput.Files(formats = "CSV, TXT, XLSX, PDF")
    )
}

fun aiImportSourceForId(id: String): AiImportSource {
    return requireNotNull(AiImportSource.entries.firstOrNull { source -> source.id == id }) {
        "Unknown AI import source id: $id"
    }
}
