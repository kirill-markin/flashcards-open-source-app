package com.flashcardsopensourceapp.data.local.repository.workspace

import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.scheduling.WorkspaceSchedulerSettings
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspaceTagSummary
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspaceTagsSummary
import com.flashcardsopensourceapp.data.local.model.scheduling.decodeSchedulerStepListJson
import com.flashcardsopensourceapp.data.local.model.scheduling.encodeSchedulerStepListJson
import com.flashcardsopensourceapp.data.local.model.scheduling.validateWorkspaceSchedulerSettingsInput

internal fun toWorkspaceSchedulerSettingsEntity(
    settings: WorkspaceSchedulerSettings
): WorkspaceSchedulerSettingsEntity {
    return WorkspaceSchedulerSettingsEntity(
        workspaceId = settings.workspaceId,
        algorithm = settings.algorithm,
        desiredRetention = settings.desiredRetention,
        learningStepsMinutesJson = encodeSchedulerStepListJson(values = settings.learningStepsMinutes),
        relearningStepsMinutesJson = encodeSchedulerStepListJson(values = settings.relearningStepsMinutes),
        maximumIntervalDays = settings.maximumIntervalDays,
        enableFuzz = settings.enableFuzz,
        updatedAtMillis = settings.updatedAtMillis
    )
}

internal fun toWorkspaceSchedulerSettings(
    entity: WorkspaceSchedulerSettingsEntity
): WorkspaceSchedulerSettings {
    return validateWorkspaceSchedulerSettingsInput(
        workspaceId = entity.workspaceId,
        desiredRetention = entity.desiredRetention,
        learningStepsMinutes = decodeSchedulerStepListJson(json = entity.learningStepsMinutesJson),
        relearningStepsMinutes = decodeSchedulerStepListJson(json = entity.relearningStepsMinutesJson),
        maximumIntervalDays = entity.maximumIntervalDays,
        enableFuzz = entity.enableFuzz,
        updatedAtMillis = entity.updatedAtMillis
    )
}

internal fun makeWorkspaceTagsSummary(cards: List<CardSummary>, workspaceId: String?): WorkspaceTagsSummary {
    val counts: MutableMap<String, Int> = linkedMapOf()
    var totalCards: Int = 0
    for (card in cards) {
        // Deleted cards keep their tags locally.
        if (card.deletedAtMillis != null) {
            continue
        }

        totalCards += 1
        for (tag in card.tags) {
            counts[tag] = (counts[tag] ?: 0) + 1
        }
    }
    val tags: List<WorkspaceTagSummary> = counts.entries.map { entry ->
        WorkspaceTagSummary(
            tag = entry.key,
            cardsCount = entry.value
        )
    }.sortedWith(
        compareByDescending<WorkspaceTagSummary> { tagSummary ->
            tagSummary.cardsCount
        }.thenBy { tagSummary ->
            tagSummary.tag.lowercase()
        }
    )

    return WorkspaceTagsSummary(
        workspaceId = workspaceId,
        tags = tags,
        totalCards = totalCards
    )
}

internal fun makeWorkspaceTagsSummaryFromStoredTagNames(
    workspaceId: String,
    tagNames: List<String>,
    totalCards: Int
): WorkspaceTagsSummary {
    val tags: List<WorkspaceTagSummary> = tagNames.map { tagName ->
        WorkspaceTagSummary(
            tag = tagName,
            cardsCount = 0
        )
    }

    return WorkspaceTagsSummary(
        workspaceId = workspaceId,
        tags = tags,
        totalCards = totalCards
    )
}
