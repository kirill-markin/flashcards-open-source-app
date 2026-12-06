package com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.cards.WorkspaceSelectionRow
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/**
 * Android keeps one explicit current local workspace via `activeWorkspaceId`.
 * The linked-workspaces list is a separate remote concept and must never be
 * used as an implicit fallback for the local shell that cards, settings, and
 * sync operate on.
 */
fun observeCurrentWorkspace(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore
): Flow<WorkspaceEntity?> {
    return database.invalidationTracker.createFlow("workspaces", "app_local_settings")
        .map {
            val selection = loadWorkspaceSelection(database, preferencesStore)
            resolveObservedCurrentWorkspace(selection.activeWorkspaceId, selection.workspaces)
        }
        .distinctUntilChanged()
}

suspend fun loadCurrentWorkspaceOrNull(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore
): WorkspaceEntity? {
    val selection = loadWorkspaceSelection(database, preferencesStore)
    return resolveCurrentWorkspace(selection.activeWorkspaceId, selection.workspaces)
}

private data class WorkspaceSelection(
    val activeWorkspaceId: String?,
    val workspaces: List<WorkspaceEntity>
)

private suspend fun loadWorkspaceSelection(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore
): WorkspaceSelection {
    val legacyActiveWorkspaceId = preferencesStore.currentCloudSettings().activeWorkspaceId
    val rows = database.workspaceDao().loadWorkspaceSelection()
    val first = rows.firstOrNull()
    val activeWorkspaceId = if (first?.hasPersistedSettings == true) first.activeWorkspaceId else legacyActiveWorkspaceId
    return WorkspaceSelection(activeWorkspaceId, rows.map(WorkspaceSelectionRow::workspace))
}

suspend fun requireCurrentWorkspace(
    database: AppDatabase,
    preferencesStore: CloudPreferencesStore,
    missingWorkspaceMessage: String
): WorkspaceEntity {
    return requireNotNull(
        loadCurrentWorkspaceOrNull(
            database = database,
            preferencesStore = preferencesStore
        )
    ) {
        missingWorkspaceMessage
    }
}

fun resolveCurrentWorkspace(
    activeWorkspaceId: String?,
    workspaces: List<WorkspaceEntity>
): WorkspaceEntity? {
    if (workspaces.isEmpty()) {
        return null
    }

    if (activeWorkspaceId == null) {
        if (workspaces.size == 1) {
            return workspaces.single()
        }

        val workspaceIds = workspaces.map(WorkspaceEntity::workspaceId)
        error("Current workspace is ambiguous because activeWorkspaceId is missing. Local workspaces=$workspaceIds")
    }

    val workspaceById = activeWorkspaceId.let { workspaceId ->
        workspaces.firstOrNull { workspace -> workspace.workspaceId == workspaceId }
    }
    if (workspaceById != null) {
        return workspaceById
    }

    val workspaceIds = workspaces.map(WorkspaceEntity::workspaceId)
    error(
        "Current workspace is invalid because activeWorkspaceId '$activeWorkspaceId' does not exist locally. " +
            "Local workspaces=$workspaceIds"
    )
}

private fun resolveObservedCurrentWorkspace(
    activeWorkspaceId: String?,
    workspaces: List<WorkspaceEntity>
): WorkspaceEntity? {
    if (workspaces.isEmpty()) {
        return null
    }

    if (activeWorkspaceId == null) {
        if (workspaces.size == 1) {
            return workspaces.single()
        }

        val workspaceIds = workspaces.map(WorkspaceEntity::workspaceId)
        error("Current workspace is ambiguous because activeWorkspaceId is missing. Local workspaces=$workspaceIds")
    }

    val activeWorkspace = workspaces.firstOrNull { workspace ->
        workspace.workspaceId == activeWorkspaceId
    }
    if (activeWorkspace != null) {
        return activeWorkspace
    }

    if (workspaces.size == 1) {
        return workspaces.single()
    }

    val workspaceIds = workspaces.map(WorkspaceEntity::workspaceId)
    error(
        "Current workspace is invalid because activeWorkspaceId '$activeWorkspaceId' does not exist locally. " +
            "Local workspaces=$workspaceIds"
    )
}
