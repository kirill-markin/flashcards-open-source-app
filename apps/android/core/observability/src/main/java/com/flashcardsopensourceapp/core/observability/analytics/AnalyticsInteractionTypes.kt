package com.flashcardsopensourceapp.core.observability.analytics

enum class AnalyticsImportSource(val wireValue: String) {
    QUIZLET("quizlet"),
    ANKI("anki"),
    NOJI("noji"),
    KNOWT("knowt"),
    REMNOTE("remnote"),
    BRAINSCAPE("brainscape"),
    STUDYSMARTER("studysmarter"),
    CRAM("cram"),
    MOCHI("mochi"),
    SUPERMEMO("supermemo"),
    ANKIAPP("ankiapp"),
    GIZMO("gizmo"),
    OTHER("other"),
    NIBOMO("nibomo"),
    SPREADSHEET("spreadsheet");

    val screen: AnalyticsSurface
        get() = when (this) {
            NIBOMO -> AnalyticsSurface.LIBRARY_IMPORT_NIBOMO
            SPREADSHEET -> AnalyticsSurface.LIBRARY_IMPORT_SPREADSHEET
            else -> AnalyticsSurface.LIBRARY_IMPORT_SOURCE
        }
}

enum class AnalyticsExportFormat(val wireValue: String, val screen: AnalyticsSurface) {
    NIBOMO("nibomo", AnalyticsSurface.LIBRARY_EXPORT_NIBOMO),
    ANKI("anki", AnalyticsSurface.LIBRARY_EXPORT_ANKI)
}

sealed class AnalyticsFileOrigin(
    val screen: AnalyticsSurface,
    internal val properties: Map<String, AnalyticsPropertyValue>
) {
    data object Chat : AnalyticsFileOrigin(
        AnalyticsSurface.AI,
        mapOf("origin" to AnalyticsPropertyValue.Text("chat"))
    )

    data class Import(val source: AnalyticsImportSource) : AnalyticsFileOrigin(
        source.screen,
        mapOf(
            "origin" to AnalyticsPropertyValue.Text("import"),
            "source" to AnalyticsPropertyValue.Text(source.wireValue)
        )
    )
}

enum class AnalyticsFilePickerKind(val wireValue: String) {
    DOCUMENT("document"),
    PHOTO_LIBRARY("photo_library"),
    CAMERA("camera")
}

enum class AnalyticsAttachmentFormat(val wireValue: String) {
    APKG("apkg"),
    COLPKG("colpkg"),
    CSV("csv"),
    OFC("ofc"),
    PDF("pdf"),
    MD("md"),
    TXT("txt"),
    MOCHI("mochi"),
    XML("xml"),
    ZIP("zip"),
    XLSX("xlsx"),
    XLS("xls"),
    JSON("json"),
    DOCX("docx"),
    HTML("html"),
    PY("py"),
    JS("js"),
    TS("ts"),
    YAML("yaml"),
    IMAGE("image"),
    NIBOMO("nibomo"),
    OTHER("other");

    companion object {
        fun fromExtension(extension: String): AnalyticsAttachmentFormat {
            return when (val normalized = extension.removePrefix(".").lowercase()) {
                "markdown" -> MD
                "htm" -> HTML
                "yml" -> YAML
                "jpeg", "jpg", "png", "gif", "webp", "heic", "heif", "avif", "bmp", "tif", "tiff" -> IMAGE
                else -> entries.firstOrNull { it.wireValue == normalized } ?: OTHER
            }
        }
    }
}

enum class AnalyticsCatalogEntryPoint(val screen: AnalyticsSurface) {
    REVIEW(AnalyticsSurface.REVIEW),
    LIBRARY(AnalyticsSurface.LIBRARY)
}

enum class AnalyticsCatalogSort(val wireValue: String) {
    RELEVANCE("relevance"),
    TITLE("title"),
    NEWEST("newest")
}

enum class AnalyticsCatalogInstallStage(val wireValue: String) {
    PREVIEW("preview"),
    PREINSTALL_SYNC("preinstall_sync"),
    INSTALL("install"),
    POSTINSTALL_SYNC("postinstall_sync")
}

enum class AnalyticsCatalogInstallFailureReason(val wireValue: String) {
    PACKAGE_UNAVAILABLE("package_unavailable"),
    WORKSPACE_UNAVAILABLE("workspace_unavailable"),
    RATE_LIMITED("rate_limited"),
    OFFLINE("offline"),
    TIMEOUT("timeout"),
    NETWORK_ERROR("network_error"),
    UNAUTHORIZED("unauthorized"),
    CONFLICT("conflict"),
    STORAGE_ERROR("storage_error"),
    CONTRACT_ERROR("contract_error"),
    SERVER_ERROR("server_error"),
    CANCELLED("cancelled")
}

enum class AnalyticsReviewFilterKind(val wireValue: String) {
    ALL_CARDS("all_cards"),
    DECK("deck"),
    TAGS("tags")
}

enum class AnalyticsReviewSpeechSide(val wireValue: String) {
    FRONT("front"),
    BACK("back")
}

internal val analyticsCatalogSlugPattern = Regex("[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?")
internal val analyticsCatalogVersionIdPattern = Regex(
    "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
)

private const val catalogQueryCharacter = """\p{Ll}\p{Lo}\p{Lm}\p{Mn}\p{Mc}\p{Nd}"""
private val catalogQueryWhitespace = Regex("""[\s\p{Z}\u0085]+""")
private val catalogQueryPattern = Regex(
    "[$catalogQueryCharacter](?:[$catalogQueryCharacter -]{0,62}[$catalogQueryCharacter])?"
)

internal fun catalogSearchProperties(publicQuery: String, resultCount: Int): Map<String, AnalyticsPropertyValue> {
    val query = publicQuery.trim()
    val normalized = query.lowercase().replace(catalogQueryWhitespace, " ").trim()
    return buildMap {
        put("query_length", AnalyticsPropertyValue.Count(query.codePointCount(0, query.length)))
        put("result_count", AnalyticsPropertyValue.Count(resultCount.coerceAtLeast(0)))
        if (catalogQueryPattern.matches(normalized)) {
            put("query_text", AnalyticsPropertyValue.Text(normalized))
        }
    }
}
