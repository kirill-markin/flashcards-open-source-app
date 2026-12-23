package com.flashcardsopensourceapp.data.local.cloud

import com.flashcardsopensourceapp.data.local.cloud.remote.workspace.parseReviewTiming
import com.flashcardsopensourceapp.data.local.cloud.remote.workspace.putReviewTiming
import com.flashcardsopensourceapp.data.local.cloud.wire.parseFirstCardAdditionReset
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableString
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudBoolean
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudString
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeCompletion
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDroppedEntity
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDroppedEntityType
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeReconciliation
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSuccessfulSignInHint
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkContext
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.sync.AccentTextColor
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.data.local.model.sync.AccountTheme
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.defaultAccentColor
import com.flashcardsopensourceapp.data.local.model.sync.defaultAccountPreferences
import com.flashcardsopensourceapp.data.local.model.sync.parseAccountTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

internal class CloudPendingGuestUpgradeStore(
    private val credentialStore: CloudCredentialStore,
    private val socialAuthStore: CloudSocialAuthStore
) {
    // Preparation and selection are both pending, but only the former can still authorize guest chat.
    private val guestUpgradeRevision = MutableStateFlow(0L)

    fun observeGuestUpgradeChanges(): Flow<Long> = guestUpgradeRevision

    fun observePendingGuestUpgrade(): Flow<Boolean> {
        return guestUpgradeRevision.map { hasPendingGuestUpgrade() }.distinctUntilChanged()
    }

    suspend fun awaitPendingGuestUpgradeClear() {
        observePendingGuestUpgrade().first { pending -> !pending }
    }

    fun loadPendingGuestUpgrade(): PendingGuestUpgradeState? = loadCheckpoint() as? PendingGuestUpgradeState

    fun loadPreparation(): PendingGuestUpgradePreparation? = loadCheckpoint() as? PendingGuestUpgradePreparation

    fun loadCheckpoint(): GuestUpgradeCheckpoint? {
        val rawValue = credentialStore.load().pendingGuestUpgrade ?: return null
        return try {
            decodeGuestUpgradeCheckpoint(rawValue)
        } catch (_: SerializationException) {
            throw pendingGuestUpgradeRecoveryStateCorruptError(IllegalArgumentException("Invalid stored email sign-in hint."))
        } catch (error: JSONException) {
            throw pendingGuestUpgradeRecoveryStateCorruptError(cause = error)
        } catch (error: IllegalArgumentException) {
            throw pendingGuestUpgradeRecoveryStateCorruptError(cause = error)
        } catch (error: IllegalStateException) {
            throw pendingGuestUpgradeRecoveryStateCorruptError(cause = error)
        }
    }

    fun savePreparation(preparation: PendingGuestUpgradePreparation) {
        credentialStore.update { secrets ->
            check(secrets.pendingGuestUpgrade?.let(::decodeGuestUpgradeCheckpoint) !is PendingGuestUpgradeState) {
                "Finish the selected guest upgrade before preparing another one."
            }
            secrets.copy(pendingGuestUpgrade = encodeGuestUpgradePreparation(preparation).toString())
        }
        guestUpgradeRevision.update { it + 1 }
    }

    fun savePendingGuestUpgrade(pendingGuestUpgradeState: PendingGuestUpgradeState) {
        credentialStore.update { secrets ->
            secrets.copy(
                pendingGuestUpgrade = encodePendingGuestUpgrade(pendingGuestUpgradeState = pendingGuestUpgradeState).toString()
            )
        }
        guestUpgradeRevision.update { it + 1 }
    }

    fun saveRefreshedBoundGuestUpgrade(previous: PendingGuestUpgradeState, refreshed: PendingGuestUpgradeState) {
        credentialStore.update { secrets ->
            check(secrets.pendingGuestUpgrade?.let(::decodeGuestUpgradeCheckpoint) == previous) {
                "The pending bound sign-in changed during credential refresh."
            }
            secrets.copy(
                pendingGuestUpgrade = encodePendingGuestUpgrade(refreshed).toString(),
                pendingSocialSignIn = socialAuthStore.refreshBoundGuestUpgradeAttempt(secrets, previous, refreshed.credentials)
            )
        }
    }

    fun stagePendingGuestUpgrade(upgrade: PendingGuestUpgradeState, socialAttemptId: String?) {
        credentialStore.update { secrets ->
            val previous = secrets.pendingGuestUpgrade?.let(::decodeGuestUpgradeCheckpoint)
            if (previous is PendingGuestUpgradeState && previous.boundCloudLink != null) {
                val link = requireNotNull(upgrade.boundCloudLink)
                check(previous.boundCloudLink.selectionReleased && !previous.requiresReauthentication &&
                    previous.configuration == upgrade.configuration && previous.guestSession == upgrade.guestSession &&
                    previous.credentials == upgrade.credentials && previous.selectedSocialAttemptId == socialAttemptId &&
                    previous.boundCloudLink.sourceWorkspaceId == link.sourceWorkspaceId &&
                    previous.boundCloudLink.installationId == link.installationId) {
                    "Resume the original verified guest sign-in before selecting its workspace."
                }
            }
            if (previous is PendingGuestUpgradePreparation) {
                check(previous.configuration == upgrade.configuration && previous.guestSession == upgrade.guestSession &&
                    previous.credentials == upgrade.credentials && previous.socialAttemptId == socialAttemptId &&
                    previous.account == PreparedGuestUpgradeAccount(upgrade.accountSnapshot.userId, upgrade.guestUpgradeMode) &&
                    (upgrade.boundCloudLink == null || upgrade.boundCloudLink.sourceWorkspaceId == previous.sourceWorkspaceId &&
                        upgrade.boundCloudLink.installationId == previous.installationId)) {
                    "Guest upgrade selection must match the verified preparation."
                }
            }
            val previousLink = (previous as? PendingGuestUpgradeState)?.boundCloudLink
            val supersededAttempt = previousLink?.takeIf { it.selectionReleased }?.socialAttemptId
            secrets.copy(
                pendingGuestUpgrade = encodePendingGuestUpgrade(pendingGuestUpgradeState = upgrade).toString(),
                pendingSocialSignIn = if (socialAttemptId == null && supersededAttempt != null) {
                    socialAuthStore.withoutGuestUpgradeAttempt(secrets, supersededAttempt)
                } else {
                    socialAuthStore.stageGuestUpgradeSelection(secrets, socialAttemptId, upgrade)
                }
            )
        }
        guestUpgradeRevision.update { it + 1 }
    }

    fun rejectGuestUpgradeDestination(upgrade: PendingGuestUpgradeState, workspaceId: String) {
        credentialStore.update { secrets ->
            secrets.copy(
                pendingGuestUpgrade = null,
                pendingSocialSignIn = socialAuthStore.releaseGuestUpgradeSelection(secrets, upgrade, workspaceId)
            )
        }
        guestUpgradeRevision.update { it + 1 }
    }

    fun releaseBoundGuestUpgradeSelection(upgrade: PendingGuestUpgradeState): PendingGuestUpgradeState {
        val link = requireNotNull(upgrade.boundCloudLink)
        val released = upgrade.copy(boundCloudLink = link.copy(sourceConfirmed = false, selectionReleased = true))
        credentialStore.update { secrets ->
            secrets.copy(
                pendingGuestUpgrade = encodePendingGuestUpgrade(released).toString(),
                pendingSocialSignIn = socialAuthStore.releaseGuestUpgradeSelection(secrets, upgrade, link.sourceWorkspaceId)
            )
        }
        return released
    }

    fun reauthenticateSelectedGuestUpgrade(
        previous: PendingGuestUpgradeState,
        updated: PendingGuestUpgradeState,
        context: CloudWorkspaceLinkContext,
        emailSession: PendingCloudEmailSignIn?
    ) {
        credentialStore.update { secrets ->
            check(secrets.pendingGuestUpgrade?.let(::decodeGuestUpgradeCheckpoint) == previous) {
                "The selected guest upgrade changed during sign-in."
            }
            val attemptId = updated.selectedSocialAttemptId
            val previousAttemptId = previous.selectedSocialAttemptId
            val socialSignIn = if (attemptId != null) {
                socialAuthStore.reauthenticateGuestUpgradeAttempt(secrets, attemptId, updated, context)
            } else if (previousAttemptId != null) {
                socialAuthStore.withoutGuestUpgradeAttempt(secrets, previousAttemptId)
            } else {
                secrets.pendingSocialSignIn
            }
            secrets.copy(
                pendingGuestUpgrade = encodePendingGuestUpgrade(updated).toString(),
                pendingSocialSignIn = socialSignIn,
                pendingEmailSignIn = emailSession?.let { Json.encodeToString(it) }
            )
        }
    }

    fun clearPendingGuestUpgrade() {
        credentialStore.update { secrets ->
            secrets.copy(pendingGuestUpgrade = null)
        }
        guestUpgradeRevision.update { it + 1 }
    }

    suspend fun hasPendingGuestUpgrade(): Boolean {
        return withContext(Dispatchers.IO) {
            credentialStore.load().pendingGuestUpgrade != null
        }
    }

    fun onCredentialsCleared() {
        guestUpgradeRevision.update { it + 1 }
    }
}

internal data class PendingBoundCloudLink(
    val installationId: String,
    val sourceWorkspaceId: String,
    val socialAttemptId: String?,
    val sourceConfirmed: Boolean,
    val selectionReleased: Boolean,
    val requiresReauthentication: Boolean
)

internal data class PendingGuestMergeLink(
    val installationId: String,
    val sourceWorkspaceId: String,
    val socialAttemptId: String?,
    val requiresReauthentication: Boolean
)

internal sealed interface GuestUpgradeCheckpoint {
    val requiresReauthentication: Boolean
}

internal data class PreparedGuestUpgradeAccount(val userId: String, val mode: CloudGuestUpgradeMode)

internal data class PendingGuestUpgradePreparation(
    val configuration: CloudServiceConfiguration,
    val installationId: String,
    val sourceWorkspaceId: String,
    val guestSession: StoredGuestAiSession,
    val credentials: StoredCloudCredentials,
    val socialAttemptId: String?,
    val emailHint: CloudSuccessfulSignInHint?,
    val readyToPrepare: Boolean,
    val account: PreparedGuestUpgradeAccount?,
    override val requiresReauthentication: Boolean
) : GuestUpgradeCheckpoint {
    init {
        require(account == null || readyToPrepare)
        require(account == null || (account.mode == CloudGuestUpgradeMode.BOUND) == (account.userId == guestSession.userId))
        require(socialAttemptId == null || emailHint == null)
    }
}

internal data class PendingGuestUpgradeState(
    val configuration: CloudServiceConfiguration,
    val credentials: StoredCloudCredentials,
    val accountSnapshot: CloudAccountSnapshot,
    val guestSession: StoredGuestAiSession,
    val guestUpgradeMode: CloudGuestUpgradeMode,
    val selection: CloudWorkspaceLinkSelection,
    val completion: CloudGuestUpgradeCompletion?,
    val boundCloudLink: PendingBoundCloudLink?,
    val mergeLink: PendingGuestMergeLink? = null
) : GuestUpgradeCheckpoint {
    override val requiresReauthentication: Boolean
        get() = boundCloudLink?.requiresReauthentication == true ||
            mergeLink?.requiresReauthentication == true

    val selectedSocialAttemptId: String?
        get() = boundCloudLink?.socialAttemptId ?: mergeLink?.socialAttemptId

    init {
        require(mergeLink == null || guestUpgradeMode == CloudGuestUpgradeMode.MERGE_REQUIRED)
        if (boundCloudLink != null) {
            require(guestUpgradeMode == CloudGuestUpgradeMode.BOUND && accountSnapshot.userId == guestSession.userId &&
                completion != null && completion.reconciliation == null &&
                boundCloudLink.sourceWorkspaceId == guestSession.workspaceId &&
                (!boundCloudLink.selectionReleased || !boundCloudLink.sourceConfirmed) &&
                (boundCloudLink.selectionReleased || (completion.workspace.workspaceId == boundCloudLink.sourceWorkspaceId &&
                    selection == CloudWorkspaceLinkSelection.Existing(boundCloudLink.sourceWorkspaceId)))) {
                "Pending bound sign-in requires the verified guest account and its selected workspace."
            }
        }
        require(selection !is CloudWorkspaceLinkSelection.Existing || !selection.discardDemoOnly ||
            (guestUpgradeMode == CloudGuestUpgradeMode.MERGE_REQUIRED && selection.workspaceId.isNotBlank())) {
            "Pending demo-only disposal requires a merge-required upgrade with an existing destination."
        }
    }
}

private fun decodeGuestUpgradeCheckpoint(rawValue: String): GuestUpgradeCheckpoint {
    val json = JSONObject(rawValue)
    if (!json.has("preparation")) return decodePendingGuestUpgrade(json)
    val preparation = json.getJSONObject("preparation")
    return PendingGuestUpgradePreparation(
        configuration = decodeConfiguration(preparation.getJSONObject("configuration")),
        installationId = preparation.getString("installationId"),
        sourceWorkspaceId = preparation.getString("sourceWorkspaceId"),
        guestSession = decodeGuestSession(preparation.getJSONObject("guestSession")),
        credentials = decodeCredentials(preparation.getJSONObject("credentials")),
        socialAttemptId = preparation.getNullableString("socialAttemptId"),
        emailHint = preparation.getNullableString("emailHint")?.let { Json.decodeFromString<CloudSuccessfulSignInHint>(it) },
        readyToPrepare = preparation.getBoolean("readyToPrepare"),
        account = if (preparation.isNull("account")) null else preparation.getJSONObject("account").let {
            PreparedGuestUpgradeAccount(it.getString("userId"), CloudGuestUpgradeMode.valueOf(it.getString("mode")))
        },
        requiresReauthentication = preparation.getBoolean("requiresReauthentication")
    )
}

private fun encodeGuestUpgradePreparation(preparation: PendingGuestUpgradePreparation): JSONObject {
    return JSONObject().put("preparation", JSONObject()
        .put("configuration", encodeConfiguration(preparation.configuration))
        .put("installationId", preparation.installationId)
        .put("sourceWorkspaceId", preparation.sourceWorkspaceId)
        .put("guestSession", encodeGuestSession(preparation.guestSession))
        .put("credentials", encodeCredentials(preparation.credentials))
        .putNullableString("socialAttemptId", preparation.socialAttemptId)
        .putNullableString("emailHint", preparation.emailHint?.let { Json.encodeToString(it) })
        .put("readyToPrepare", preparation.readyToPrepare)
        .put("account", preparation.account?.let {
            JSONObject().put("userId", it.userId).put("mode", it.mode.name)
        } ?: JSONObject.NULL)
        .put("requiresReauthentication", preparation.requiresReauthentication))
}

private fun encodePendingGuestUpgrade(pendingGuestUpgradeState: PendingGuestUpgradeState): JSONObject {
    val jsonObject = JSONObject()
        .put("configuration", encodeConfiguration(configuration = pendingGuestUpgradeState.configuration))
        .put("credentials", encodeCredentials(credentials = pendingGuestUpgradeState.credentials))
        .put("accountSnapshot", encodeAccountSnapshot(accountSnapshot = pendingGuestUpgradeState.accountSnapshot))
        .put("guestSession", encodeGuestSession(session = pendingGuestUpgradeState.guestSession))
        .put("guestUpgradeMode", pendingGuestUpgradeState.guestUpgradeMode.name)
        .put("selection", encodeWorkspaceLinkSelection(selection = pendingGuestUpgradeState.selection))
    val completion: CloudGuestUpgradeCompletion? = pendingGuestUpgradeState.completion
    if (completion == null) {
        jsonObject.put("completion", JSONObject.NULL)
    } else {
        jsonObject.put(
            "completion",
            encodeGuestUpgradeCompletion(completion = completion)
        )
    }
    pendingGuestUpgradeState.boundCloudLink?.let { link ->
        jsonObject.put("boundCloudLink", JSONObject()
            .put("installationId", link.installationId)
            .put("sourceWorkspaceId", link.sourceWorkspaceId)
            .putNullableString("socialAttemptId", link.socialAttemptId)
            .put("sourceConfirmed", link.sourceConfirmed)
            .put("selectionReleased", link.selectionReleased)
            .put("requiresReauthentication", link.requiresReauthentication))
    }
    pendingGuestUpgradeState.mergeLink?.let { link ->
        jsonObject.put("mergeLink", JSONObject()
            .put("installationId", link.installationId)
            .put("sourceWorkspaceId", link.sourceWorkspaceId)
            .putNullableString("socialAttemptId", link.socialAttemptId)
            .put("requiresReauthentication", link.requiresReauthentication))
    }
    return jsonObject
}

private fun decodePendingGuestUpgrade(jsonObject: JSONObject): PendingGuestUpgradeState {
    return PendingGuestUpgradeState(
        configuration = decodeConfiguration(jsonObject = jsonObject.getJSONObject("configuration")),
        credentials = decodeCredentials(jsonObject = jsonObject.getJSONObject("credentials")),
        accountSnapshot = decodeAccountSnapshot(jsonObject = jsonObject.getJSONObject("accountSnapshot")),
        guestSession = decodeGuestSession(jsonObject = jsonObject.getJSONObject("guestSession")),
        guestUpgradeMode = CloudGuestUpgradeMode.valueOf(jsonObject.getString("guestUpgradeMode")),
        selection = decodeWorkspaceLinkSelection(jsonObject = jsonObject.getJSONObject("selection")),
        completion = decodeNullableGuestUpgradeCompletion(jsonObject = jsonObject),
        boundCloudLink = if (!jsonObject.has("boundCloudLink")) null else jsonObject.getJSONObject("boundCloudLink").let { link ->
            val sourceId = link.getString("sourceWorkspaceId")
            val oldRecovery = link.getNullableString("recovery")
            val selectedSource = decodeWorkspaceLinkSelection(jsonObject.getJSONObject("selection")) ==
                CloudWorkspaceLinkSelection.Existing(sourceId)
            val released = !selectedSource || link.optBoolean("selectionReleased") ||
                oldRecovery != null && oldRecovery != "REAUTHENTICATE"
            PendingBoundCloudLink(
                installationId = link.getString("installationId"),
                sourceWorkspaceId = sourceId,
                socialAttemptId = link.getNullableString("socialAttemptId"),
                sourceConfirmed = !released && (link.optBoolean("sourceConfirmed") || !link.isNull("remoteWorkspaceIsEmpty")),
                selectionReleased = released,
                requiresReauthentication = link.optBoolean("requiresReauthentication") || oldRecovery == "REAUTHENTICATE"
            )
        },
        mergeLink = if (!jsonObject.has("mergeLink")) null else jsonObject.getJSONObject("mergeLink").let { link ->
            PendingGuestMergeLink(
                installationId = link.getString("installationId"),
                sourceWorkspaceId = link.getString("sourceWorkspaceId"),
                socialAttemptId = link.getNullableString("socialAttemptId"),
                requiresReauthentication = link.getBoolean("requiresReauthentication")
            )
        }
    )
}

private fun pendingGuestUpgradeRecoveryStateCorruptError(cause: Throwable): IllegalStateException {
    return IllegalStateException(
        "Pending guest upgrade recovery state is corrupt and cannot be resumed. " +
            "Sign out and sign in again to reset cloud identity recovery. Cause='${cause.message}'.",
        cause
    )
}

private fun encodeConfiguration(configuration: CloudServiceConfiguration): JSONObject {
    return JSONObject()
        .put("mode", configuration.mode.name)
        .putNullableString(key = "customOrigin", value = configuration.customOrigin)
        .put("apiBaseUrl", configuration.apiBaseUrl)
        .put("authBaseUrl", configuration.authBaseUrl)
}

private fun decodeConfiguration(jsonObject: JSONObject): CloudServiceConfiguration {
    return CloudServiceConfiguration(
        mode = CloudServiceConfigurationMode.valueOf(jsonObject.getString("mode")),
        customOrigin = jsonObject.getNullableString(key = "customOrigin"),
        apiBaseUrl = jsonObject.getString("apiBaseUrl"),
        authBaseUrl = jsonObject.getString("authBaseUrl")
    )
}

private fun encodeCredentials(credentials: StoredCloudCredentials): JSONObject {
    return JSONObject()
        .put("refreshToken", credentials.refreshToken)
        .put("idToken", credentials.idToken)
        .put("idTokenExpiresAtMillis", credentials.idTokenExpiresAtMillis)
}

private fun decodeCredentials(jsonObject: JSONObject): StoredCloudCredentials {
    return StoredCloudCredentials(
        refreshToken = jsonObject.getString("refreshToken"),
        idToken = jsonObject.getString("idToken"),
        idTokenExpiresAtMillis = jsonObject.getLong("idTokenExpiresAtMillis")
    )
}

private fun encodeAccountSnapshot(accountSnapshot: CloudAccountSnapshot): JSONObject {
    return JSONObject()
        .put("userId", accountSnapshot.userId)
        .putNullableString(key = "email", value = accountSnapshot.email)
        .put("preferences", encodeAccountPreferences(preferences = accountSnapshot.preferences))
        .put("workspaces", encodeWorkspaces(workspaces = accountSnapshot.workspaces))
}

private fun decodeAccountSnapshot(jsonObject: JSONObject): CloudAccountSnapshot {
    return CloudAccountSnapshot(
        userId = jsonObject.getString("userId"),
        email = jsonObject.getNullableString(key = "email"),
        preferences = decodeStoredAccountPreferences(jsonObject = jsonObject),
        workspaces = decodeWorkspaces(jsonArray = jsonObject.getJSONArray("workspaces"))
    )
}

private fun encodeAccountPreferences(preferences: AccountPreferences): JSONObject {
    return JSONObject()
        .put("accentColor", preferences.accentColor)
        .put("accentTextColor", preferences.accentTextColor.wireValue)
        .put("theme", preferences.theme.wireValue)
        .put("followSystemAppearance", preferences.followSystemAppearance)
        .put("reviewReactionAnimationsEnabled", preferences.reviewReactionAnimationsEnabled)
        .put("aiChatSuggestionsEnabled", preferences.aiChatSuggestionsEnabled)
        .putReviewTiming(preferences.reviewTiming.reportedReviewLaterEnabled, preferences.reviewTiming.delays)
        .put("firstReviewOnboardingCompleted", preferences.firstReviewOnboardingCompleted ?: JSONObject.NULL)
        .put("firstCardAdditionOnboardingCompleted", preferences.firstCardAdditionOnboardingCompleted ?: JSONObject.NULL)
        .apply {
            preferences.firstCardAdditionOnboardingReset?.let { reset ->
                put("firstCardAdditionOnboardingResetAt", reset.at?.toString() ?: JSONObject.NULL)
            }
        }
        .put("productAnalyticsEnabled", preferences.productAnalyticsEnabled ?: JSONObject.NULL)
}

private fun decodeAccountPreferences(jsonObject: JSONObject?): AccountPreferences {
    jsonObject ?: return defaultAccountPreferences().copy(firstReviewOnboardingCompleted = null)
    return AccountPreferences(
        accentColor = if (jsonObject.has("accentColor")) {
            jsonObject.getString("accentColor")
        } else {
            defaultAccentColor
        },
        accentTextColor = if (jsonObject.has("accentTextColor")) {
            AccentTextColor.parse(jsonObject.getString("accentTextColor"))
        } else AccentTextColor.AUTOMATIC,
        theme = if (jsonObject.has("theme")) {
            parseAccountTheme(wireValue = jsonObject.getString("theme"))
        } else {
            AccountTheme.DARK
        },
        // A state saved before the option existed has no key; that account had it off.
        followSystemAppearance = if (jsonObject.has("followSystemAppearance")) {
            jsonObject.getBoolean("followSystemAppearance")
        } else {
            false
        },
        reviewReactionAnimationsEnabled = jsonObject.getBoolean("reviewReactionAnimationsEnabled"),
        // A state saved before the account stored the choice has no key.
        aiChatSuggestionsEnabled = if (jsonObject.has("aiChatSuggestionsEnabled")) {
            jsonObject.getBoolean("aiChatSuggestionsEnabled")
        } else {
            true
        },
        reviewTiming = parseReviewTiming(jsonObject, "storedPreferences"),
        reviewTimingStatus = null,
        firstReviewOnboardingCompleted = if (
            !jsonObject.has("firstReviewOnboardingCompleted") || jsonObject.isNull("firstReviewOnboardingCompleted")
        ) {
            null
        } else {
            jsonObject.getBoolean("firstReviewOnboardingCompleted")
        },
        firstCardAdditionOnboardingCompleted = if (jsonObject.isNull("firstCardAdditionOnboardingCompleted")) {
            null
        } else {
            jsonObject.getBoolean("firstCardAdditionOnboardingCompleted")
        },
        firstCardAdditionOnboardingReset = parseFirstCardAdditionReset(jsonObject, "storedPreferences"),
        productAnalyticsEnabled = if (jsonObject.isNull("productAnalyticsEnabled")) {
            null
        } else {
            jsonObject.getBoolean("productAnalyticsEnabled")
        }
    )
}

private fun decodeStoredAccountPreferences(jsonObject: JSONObject): AccountPreferences {
    return if (jsonObject.has("preferences").not() || jsonObject.isNull("preferences")) {
        defaultAccountPreferences().copy(firstReviewOnboardingCompleted = null)
    } else {
        decodeAccountPreferences(jsonObject = jsonObject.getJSONObject("preferences"))
    }
}

private fun encodeWorkspaces(workspaces: List<CloudWorkspaceSummary>): JSONArray {
    val jsonArray = JSONArray()
    workspaces.forEach { workspace ->
        jsonArray.put(encodeWorkspace(workspace = workspace))
    }
    return jsonArray
}

private fun decodeWorkspaces(jsonArray: JSONArray): List<CloudWorkspaceSummary> {
    return buildList {
        for (index in 0 until jsonArray.length()) {
            add(decodeWorkspace(jsonObject = jsonArray.getJSONObject(index)))
        }
    }
}

private fun encodeWorkspace(workspace: CloudWorkspaceSummary): JSONObject {
    return JSONObject()
        .put("workspaceId", workspace.workspaceId)
        .put("name", workspace.name)
        .put("createdAtMillis", workspace.createdAtMillis)
        .put("isSelected", workspace.isSelected)
        .put("isVisible", workspace.isVisible)
}

private fun decodeWorkspace(jsonObject: JSONObject): CloudWorkspaceSummary {
    return CloudWorkspaceSummary(
        workspaceId = jsonObject.getString("workspaceId"),
        name = jsonObject.getString("name"),
        createdAtMillis = jsonObject.getLong("createdAtMillis"),
        isSelected = jsonObject.getBoolean("isSelected"),
        isVisible = if (jsonObject.has("isVisible")) jsonObject.getBoolean("isVisible") else true
    )
}

private fun encodeGuestSession(session: StoredGuestAiSession): JSONObject {
    return JSONObject()
        .put("guestToken", session.guestToken)
        .put("userId", session.userId)
        .put("workspaceId", session.workspaceId)
        .put("configurationMode", session.configurationMode.name)
        .put("apiBaseUrl", session.apiBaseUrl)
}

private fun decodeGuestSession(jsonObject: JSONObject): StoredGuestAiSession {
    return StoredGuestAiSession(
        guestToken = jsonObject.getString("guestToken"),
        userId = jsonObject.getString("userId"),
        workspaceId = jsonObject.getString("workspaceId"),
        configurationMode = CloudServiceConfigurationMode.valueOf(jsonObject.getString("configurationMode")),
        apiBaseUrl = jsonObject.getString("apiBaseUrl")
    )
}

private fun encodeWorkspaceLinkSelection(selection: CloudWorkspaceLinkSelection): JSONObject {
    return when (selection) {
        is CloudWorkspaceLinkSelection.Existing -> JSONObject()
            .put("type", "existing")
            .put("workspaceId", selection.workspaceId)
            .put("discardDemoOnly", selection.discardDemoOnly)

        is CloudWorkspaceLinkSelection.CreateNew -> JSONObject()
            .put("type", "create_new")
            .apply {
                if (selection.name != null) {
                    put("name", selection.name)
                }
            }
    }
}

private fun decodeWorkspaceLinkSelection(jsonObject: JSONObject): CloudWorkspaceLinkSelection {
    return when (val selectionType = jsonObject.getString("type")) {
        "existing" -> CloudWorkspaceLinkSelection.Existing(
            workspaceId = jsonObject.getString("workspaceId"),
            discardDemoOnly = if (jsonObject.has("discardDemoOnly")) {
                jsonObject.requireCloudBoolean("discardDemoOnly", "pendingGuestUpgrade.selection.discardDemoOnly")
            } else {
                false
            }
        )
        "create_new" -> CloudWorkspaceLinkSelection.CreateNew(
            name = if (jsonObject.has("name")) {
                jsonObject.requireCloudString("name", "pendingGuestUpgrade.selection.name")
            } else {
                null
            }
        )
        else -> throw IllegalStateException("Unknown pending guest upgrade selection type '$selectionType'.")
    }
}

private fun encodeGuestUpgradeCompletion(completion: CloudGuestUpgradeCompletion): JSONObject {
    val jsonObject = JSONObject()
        .put("workspace", encodeWorkspace(workspace = completion.workspace))
    if (completion.reconciliation == null) {
        jsonObject.put("reconciliation", JSONObject.NULL)
    } else {
        jsonObject.put(
            "reconciliation",
            encodeGuestUpgradeReconciliation(reconciliation = completion.reconciliation)
        )
    }
    return jsonObject
}

private fun decodeGuestUpgradeCompletion(jsonObject: JSONObject): CloudGuestUpgradeCompletion {
    val reconciliation = if (jsonObject.isNull("reconciliation")) {
        null
    } else {
        decodeGuestUpgradeReconciliation(jsonObject = jsonObject.getJSONObject("reconciliation"))
    }
    return CloudGuestUpgradeCompletion(
        workspace = decodeWorkspace(jsonObject = jsonObject.getJSONObject("workspace")),
        reconciliation = reconciliation
    )
}

private fun decodeNullableGuestUpgradeCompletion(jsonObject: JSONObject): CloudGuestUpgradeCompletion? {
    return if (jsonObject.isNull("completion")) {
        null
    } else {
        decodeGuestUpgradeCompletion(jsonObject = jsonObject.getJSONObject("completion"))
    }
}

private fun encodeGuestUpgradeReconciliation(reconciliation: CloudGuestUpgradeReconciliation): JSONObject {
    val droppedEntities = JSONArray()
    reconciliation.droppedEntities.forEach { droppedEntity ->
        droppedEntities.put(
            JSONObject()
                .put("entityType", droppedEntity.entityType.name)
                .put("entityId", droppedEntity.entityId)
        )
    }
    return JSONObject().put("droppedEntities", droppedEntities)
}

private fun decodeGuestUpgradeReconciliation(jsonObject: JSONObject): CloudGuestUpgradeReconciliation {
    val droppedEntities = jsonObject.getJSONArray("droppedEntities")
    return CloudGuestUpgradeReconciliation(
        droppedEntities = buildList {
            for (index in 0 until droppedEntities.length()) {
                val droppedEntity = droppedEntities.getJSONObject(index)
                add(
                    CloudGuestUpgradeDroppedEntity(
                        entityType = CloudGuestUpgradeDroppedEntityType.valueOf(
                            droppedEntity.getString("entityType")
                        ),
                        entityId = droppedEntity.getString("entityId")
                    )
                )
            }
        }
    )
}
