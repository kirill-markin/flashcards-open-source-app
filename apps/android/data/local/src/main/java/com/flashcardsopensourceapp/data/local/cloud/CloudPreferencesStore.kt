package com.flashcardsopensourceapp.data.local.cloud

import android.content.Context
import android.content.SharedPreferences
import android.database.sqlite.SQLiteException
import android.util.Log
import androidx.core.content.edit
import androidx.room.withTransaction
import com.flashcardsopensourceapp.core.observability.ClientDeviceType
import com.flashcardsopensourceapp.core.observability.analytics.ProductAnalyticsRevocation
import com.flashcardsopensourceapp.core.observability.currentClientDeviceType
import com.flashcardsopensourceapp.data.local.ai.store.aiChatPreferencesName
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.AppLocalSettingsEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardAdditionGuideRefreshEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardAdditionGuideSettingsAttempt
import com.flashcardsopensourceapp.data.local.cloud.sync.LocalOutboxWriteGate
import com.flashcardsopensourceapp.data.local.cloud.sync.ReviewSyncScope
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.cloud.sync.guideCreateRows
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestTransferStage
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkContext
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.isSameCloudService
import com.flashcardsopensourceapp.data.local.model.cloud.makeCustomCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.makeOfficialCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferencesUpdate
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.FirstCardAdditionReset
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingEdit
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingPreferences
import com.flashcardsopensourceapp.data.local.model.sync.SavedAppLocale
import com.flashcardsopensourceapp.data.local.watch.CompanionAccent
import com.flashcardsopensourceapp.data.local.watch.WatchHandoffSignedInAccount
import com.flashcardsopensourceapp.data.local.watch.WatchStyleReceipt
import com.flashcardsopensourceapp.data.local.watch.defaultCompanionAccent
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

private const val legacySuggestionsKey = "composer-suggestions-enabled"
private const val pendingSuggestionsOwnerKey = "pending-suggestions-owner"
private const val cloudMetadataPreferencesName: String = "flashcards-cloud-metadata"
private const val installationIdKey: String = "installation-id"
private const val cloudStateKey: String = "cloud-state"
private const val linkedUserIdKey: String = "linked-user-id"
private const val linkedWorkspaceIdKey: String = "linked-workspace-id"
private const val linkedEmailKey: String = "linked-email"
private const val activeWorkspaceIdKey: String = "active-workspace-id"
private const val updatedAtMillisKey: String = "updated-at-millis"
private const val customOriginKey: String = "custom-origin"
private const val owedCardAdditionRefreshKey = "first-card-addition-owed-refresh"
private const val reviewDeferralSnapshotScopeKey = "review-deferral-snapshot-scope"
private const val reviewSyncWarningKey = "review-sync-warning"
private const val savedAppLocaleUserIdKey: String = "saved-app-locale-user-id"
private const val savedAppLocaleKey: String = "saved-app-locale"

// Every editor snapshots the entire file. Keep chained edits on the same lock as consent rollback.
private val cloudMetadataWriteLock = Any()

internal class CloudMetadataPreferences(private val preferences: SharedPreferences) : SharedPreferences by preferences {
    fun <T> withWriteLock(block: () -> T): T = synchronized(cloudMetadataWriteLock, block)

    override fun edit(): SharedPreferences.Editor {
        val editor = preferences.edit()
        return object : SharedPreferences.Editor {
            override fun putString(key: String, value: String?) = apply { editor.putString(key, value) }
            override fun putStringSet(key: String, values: Set<String>?) = apply { editor.putStringSet(key, values) }
            override fun putInt(key: String, value: Int) = apply { editor.putInt(key, value) }
            override fun putLong(key: String, value: Long) = apply { editor.putLong(key, value) }
            override fun putFloat(key: String, value: Float) = apply { editor.putFloat(key, value) }
            override fun putBoolean(key: String, value: Boolean) = apply { editor.putBoolean(key, value) }
            override fun remove(key: String) = apply { editor.remove(key) }
            override fun clear() = apply { editor.clear() }
            override fun commit(): Boolean = withWriteLock { editor.commit() }
            override fun apply() = withWriteLock { editor.apply() }
        }
    }
}

internal class WatchStyleReceipts(private val localKey: String, private val phoneKey: String) {
    fun recordLocal(editor: SharedPreferences.Editor) {
        editor.putLong(localKey, System.currentTimeMillis())
    }

    fun clear(editor: SharedPreferences.Editor) {
        editor.remove(localKey)
        editor.remove(phoneKey)
    }

    fun current(preferences: SharedPreferences): WatchStyleReceipt? {
        val received = preferences.getLong(localKey, 0L)
        if (received == 0L) return null
        return WatchStyleReceipt(received, (System.currentTimeMillis() - received).coerceAtLeast(0L))
    }

    fun acceptPhoneReceipt(
        preferences: SharedPreferences,
        editor: SharedPreferences.Editor,
        receipt: WatchStyleReceipt?,
        requestedAtMillis: Long
    ): Boolean {
        val local = preferences.getLong(localKey, 0L)
        val phone = preferences.getLong(phoneKey, 0L)
        if (receipt == null) return local == 0L && phone == 0L
        if (receipt.receivedAtMillis <= phone) return false
        // A watch refresh during the RPC or a blocked switch always wins.
        if (local != 0L && receipt.ageMillis >= requestedAtMillis - local) return false
        editor.putLong(phoneKey, receipt.receivedAtMillis)
        return true
    }
}

internal sealed interface BootstrapUpload {
    data object Local : BootstrapUpload
    data class Dispatched(val nonce: String, val ordinaryWrites: Set<String>) : BootstrapUpload
    data object Acknowledged : BootstrapUpload
}

private data class RefreshedLinkCredentials(
    val configuration: CloudServiceConfiguration,
    val installationId: String,
    val userId: String,
    val linkContextCredentials: StoredCloudCredentials,
    val refreshedCredentials: StoredCloudCredentials
)

@Serializable
internal data class ScopedReviewSyncWarning(
    val ownerKey: String,
    val workspaceId: String,
    val installationId: String,
    val unsupportedServer: Boolean,
    val rejectedPracticeAnswer: String?
) {
    fun forAccount(settings: CloudSettings, apiBaseUrl: String): ScopedReviewSyncWarning? = takeIf {
        settings.linkedUserId != null && settings.installationId == installationId &&
            (settings.activeWorkspaceId ?: settings.linkedWorkspaceId) == workspaceId &&
            reviewModeOwnerKey(settings, apiBaseUrl) == ownerKey
    }
}

internal data class FirstCardAdditionAccount(
    val apiBaseUrl: String,
    val userId: String,
    val installationId: String,
    val cloudState: CloudAccountState,
    val identityRevision: Long
) {
    val owner: String get() = "$apiBaseUrl:user:$userId"
    val refreshKey: String get() = "$owner:installation:$installationId"
}

internal data class FirstCardAdditionRead(
    val account: FirstCardAdditionAccount,
    val revision: Long,
    val previousCutoff: Instant?,
    val refresh: CardAdditionGuideRefreshEntity?,
    val owedRefresh: String?
)

internal data class AccountPreferencesRead(
    val account: FirstCardAdditionAccount,
    val guide: FirstCardAdditionRead?,
    val pendingTiming: CachedReviewTiming?
)

internal fun AccountPreferences.cardAdditionGuidePreference(): CardAdditionGuidePreference =
    CardAdditionGuidePreference(firstCardAdditionOnboardingCompleted, firstCardAdditionOnboardingReset)

class CloudPreferencesStore(
    context: Context,
    private val database: AppDatabase,
    private val appScope: CoroutineScope?
) {
    constructor(context: Context, database: AppDatabase) : this(context, database, null)

    private val applicationContext = context.applicationContext

    private val metadataPreferences = CloudMetadataPreferences(
        context.getSharedPreferences(cloudMetadataPreferencesName, Context.MODE_PRIVATE)
    )
    private val reviewSyncWarning = MutableStateFlow(
        metadataPreferences.getString(reviewSyncWarningKey, null)?.let { Json.decodeFromString<ScopedReviewSyncWarning>(it) }
    )
    private val credentialStore = CloudCredentialStore(context = context)
    internal val socialAuthStore = CloudSocialAuthStore(credentialStore = credentialStore)
    internal val accountMethodStore = CloudAccountMethodStore(credentialStore)
    // An email retry keeps the original immutable link context, even after a checkpoint rotates its token.
    private var refreshedLinkCredentials: RefreshedLinkCredentials? = null
    internal val activeGuestTransfer = MutableStateFlow<CloudGuestTransferStage?>(null)
    val guestTransferStage = activeGuestTransfer.asStateFlow()
    private val pendingGuestUpgradeStore = CloudPendingGuestUpgradeStore(
        credentialStore = credentialStore,
        socialAuthStore = socialAuthStore
    )

    private val cloudSettingsState = MutableStateFlow(loadLegacyCloudSettingsEntity().toCloudSettings())
    private val accountPreferencesStore = CloudAccountPreferencesStore(metadataPreferences = metadataPreferences)
    private val accountPreferencesReadGate = Mutex()
    private var firstCardAdditionIdentityRevision = 0L
    private var firstCardAdditionReadRevision = 0L
    private var acceptedFirstCardAdditionRead = 0L
    private var firstCardAdditionWrite: FirstCardAdditionAccount? = null
    private var firstCardAdditionRefresh: Pair<FirstCardAdditionAccount, Job>? = null
    private var pendingFirstCardAdditionRefresh: (suspend () -> CloudAccountSnapshot)? = null
    private val firstCardAdditionStore = FirstCardAdditionOnboardingStore(metadataPreferences)
    private val entitlementStore = CloudEntitlementStore(metadataPreferences = metadataPreferences)
    private val accountDeletionStore = CloudAccountDeletionStore(metadataPreferences = metadataPreferences)
    private val serverConfigurationState = MutableStateFlow(loadServerConfiguration())
    internal val cardMaintenanceAttemptStore = CloudCardMaintenanceAttemptStore(
        metadataPreferences = metadataPreferences,
        currentApiBaseUrl = { currentServerConfiguration().apiBaseUrl }
    )
    private val credentialRecoveryStore = CloudCredentialRecoveryStore(
        metadataPreferences = metadataPreferences,
        beforePublish = { firstCardAdditionIdentityRevision++ }
    )
    private val firstReviewOnboardingDeliveryGate = Mutex()
    private val reviewTimingWriteGate = Mutex()
    private val submittingReviewTiming = MutableStateFlow<List<ReviewTimingEdit>>(emptyList())
    private val localOutboxWriteGate = LocalOutboxWriteGate(hasPendingGuestUpgrade = {
        withContext(Dispatchers.IO) {
            loadPendingGuestUpgrade()?.let { it.boundCloudLink == null } == true
        }
    })

    private val chatPreferences = context.getSharedPreferences(aiChatPreferencesName, Context.MODE_PRIVATE)
    val legacySuggestionsRevision: Long = chatPreferences.getLong("composer-suggestions-revision", 0L)

    init {
        val settings = currentCloudSettings()
        bindReviewTiming(settings)
        if (chatPreferences.contains(legacySuggestionsKey)) {
            val owner = settings.linkedUserId?.takeIf { !chatPreferences.getBoolean(legacySuggestionsKey, true) }
                ?.let { reviewTimingUserOwner(currentServerConfiguration().apiBaseUrl, settings.installationId, it) }
            chatPreferences.edit {
                remove(legacySuggestionsKey)
                putString(pendingSuggestionsOwnerKey, owner)
            }
        }
    }

    internal fun hasPendingSuggestionsOff(apiBaseUrl: String, installationId: String, userId: String): Boolean =
        chatPreferences.getString(pendingSuggestionsOwnerKey, null) == reviewTimingUserOwner(apiBaseUrl, installationId, userId)

    internal fun clearPendingSuggestionsOff() {
        chatPreferences.edit { remove(pendingSuggestionsOwnerKey) }
    }

    fun observeCloudSettings(): StateFlow<CloudSettings> {
        return cloudSettingsState.asStateFlow()
    }

    private val cardAdditionEvidence = database.invalidationTracker
        .createFlow("outbox_entries", "card_addition_guide_refresh")
        .map {
            database.withTransaction {
                database.outboxDao().let { it.loadPendingCardAdditions() to it.loadCardAdditionGuideRefreshes() }
            }
        }

    private val editingPreferences = combine(
        accountPreferencesStore.observeAccountPreferences(), submittingReviewTiming
    ) { _, _ -> preferencesWithSubmittedTiming() }

    private val observedAccountPreferences = combine(
        firstCardAdditionStore.observe(),
        cardAdditionEvidence,
        cloudSettingsState,
        serverConfigurationState
    ) { onboarding, (pendingAdditions, refreshes), settings, server ->
        val owner = firstCardAdditionOwner(settings, server.apiBaseUrl, onboarding.owner)
        val debt = refreshes.firstOrNull { it.accountKey == "$owner:installation:${settings.installationId}" }
        onboarding.takeIf { it.owner == owner }?.completionWithPendingAdditions(pendingAdditions, debt?.latestAdditionAt)
    }.combine(editingPreferences) { completed, preferences ->
        preferences.copy(firstCardAdditionOnboardingCompleted = completed)
    }.distinctUntilChanged()

    fun observeAccountPreferences(): Flow<AccountPreferences> = observedAccountPreferences

    val confirmedAccent: StateFlow<CompanionAccent> = accountPreferencesStore.confirmedAccent

    fun currentWatchAccent(): CompanionAccent {
        val settings = currentCloudSettings()
        val userId = settings.linkedUserId
        if (settings.cloudState != CloudAccountState.LINKED || userId == null) return defaultCompanionAccent
        return if (entitlementStore.canUseWatchStyles(userId)) confirmedAccent.value else defaultCompanionAccent
    }

    fun cacheWatchHandoffAccent(account: WatchHandoffSignedInAccount, requestedAtMillis: Long) {
        check(currentCloudSettings().linkedUserId == account.linkedUserId) {
            "Watch account changed before saving the accent."
        }
        accountPreferencesStore.saveWatchHandoffAccent(account, requestedAtMillis)
    }

    internal fun watchHandoffAccent(): Pair<CompanionAccent, WatchStyleReceipt?> =
        accountPreferencesStore.watchHandoffAccent()

    internal fun watchHandoffStyleAccess(): Pair<Boolean?, WatchStyleReceipt?> =
        entitlementStore.watchHandoffStyleAccess()

    fun observeServerConfiguration(): StateFlow<CloudServiceConfiguration> {
        return serverConfigurationState.asStateFlow()
    }

    fun observeEntitlement(): StateFlow<CloudEntitlement?> {
        return entitlementStore.observeEntitlement()
    }

    fun saveEntitlement(entitlement: CloudEntitlement) {
        entitlementStore.saveEntitlement(entitlement = entitlement)
    }

    fun currentEntitlementReceiptRevision(): Long {
        return entitlementStore.currentReceiptRevision()
    }

    fun observeAccountDeletionState(): StateFlow<AccountDeletionState> {
        return accountDeletionStore.observeAccountDeletionState()
    }

    fun observeCloudCredentialRecoveryState(): Flow<CloudCredentialRecoveryState?> {
        return credentialRecoveryStore.observe()
    }

    fun currentCloudSettings(): CloudSettings {
        return cloudSettingsState.value
    }

    fun currentAccountPreferences(): AccountPreferences {
        return accountPreferencesStore.currentAccountPreferences().copy(
            firstCardAdditionOnboardingCompleted = firstCardAdditionStore.current()
                .takeIf { it.owner == firstCardAdditionOwner() }?.completed
        )
    }

    fun currentServerConfiguration(): CloudServiceConfiguration {
        return serverConfigurationState.value
    }

    fun currentAccountDeletionState(): AccountDeletionState {
        return accountDeletionStore.currentAccountDeletionState()
    }

    internal fun observeReviewSyncWarning(): StateFlow<ScopedReviewSyncWarning?> = reviewSyncWarning.asStateFlow()

    internal suspend fun saveReviewSyncWarning(
        scope: ReviewSyncScope,
        unsupportedServer: Boolean,
        rejectedPracticeAnswer: String?
    ) = withContext(Dispatchers.IO) {
        val owner = scope.requireOwner(this@CloudPreferencesStore)
        val report = if (unsupportedServer || rejectedPracticeAnswer != null) {
            ScopedReviewSyncWarning(owner, scope.workspaceId, scope.installationId, unsupportedServer, rejectedPracticeAnswer)
        } else null
        if (reviewSyncWarning.value != report) {
            metadataPreferences.edit { putString(reviewSyncWarningKey, report?.let { Json.encodeToString(it) }) }
            reviewSyncWarning.value = report
        }
    }

    internal fun reviewDeferralSnapshotScope(): String? =
        metadataPreferences.getString(reviewDeferralSnapshotScopeKey, null)

    internal fun saveReviewDeferralSnapshotScope(scope: String) {
        check(metadataPreferences.edit().putString(reviewDeferralSnapshotScopeKey, scope).commit()) {
            "Could not save the verified account scope for Review Later."
        }
    }

    fun loadCloudCredentialRecoveryState(): CloudCredentialRecoveryState? {
        return credentialRecoveryStore.load()
    }

    @Synchronized
    fun saveCloudCredentialRecoveryState(recoveryState: CloudCredentialRecoveryState) {
        credentialRecoveryStore.save(recoveryState = recoveryState)
    }

    @Synchronized
    fun clearCloudCredentialRecoveryState() {
        if (credentialRecoveryStore.clear()) {
            bindReviewTiming(currentCloudSettings())
        }
    }

    fun loadCredentials(): StoredCloudCredentials? = credentialStore.load().storedCredentialsOrNull()

    @Synchronized
    fun saveCredentials(credentials: StoredCloudCredentials) {
        credentialStore.update { secrets ->
            secrets.copy(
                refreshToken = credentials.refreshToken,
                idToken = credentials.idToken,
                idTokenExpiresAtMillis = credentials.idTokenExpiresAtMillis
            )
        }
    }

    @Synchronized
    internal fun saveRefreshedLinkedCredentials(previous: StoredCloudCredentials, refreshed: StoredCloudCredentials) {
        check(loadCredentials() == previous && loadCloudCredentialRecoveryState() == null) {
            "Cloud credentials changed during session refresh."
        }
        saveCredentials(refreshed)
    }

    internal suspend fun hasInvalidActiveWorkspaceId(settings: CloudSettings): Boolean {
        val activeWorkspaceId = settings.activeWorkspaceId ?: return false
        return database.workspaceDao().loadWorkspaceById(activeWorkspaceId) == null
    }

    internal suspend fun linkedCredentialRecoveryActiveWorkspaceId(settings: CloudSettings): String? =
        if (hasInvalidActiveWorkspaceId(settings)) settings.linkedWorkspaceId else settings.activeWorkspaceId

    internal suspend fun markRejectedLinkedCredentials(
        settings: CloudSettings,
        configuration: CloudServiceConfiguration,
        rejected: StoredCloudCredentials
    ): CloudCredentialRecoveryState? {
        // A watch gets replacement credentials by handoff and cannot complete phone sign-in recovery.
        if (currentClientDeviceType(applicationContext) == ClientDeviceType.WATCH) return null
        val activeWorkspaceId = linkedCredentialRecoveryActiveWorkspaceId(settings)
        if (database.appLocalSettingsDao().loadSettings()?.toCloudSettings() != settings) return null
        return saveRejectedLinkedCredentialRecovery(settings, configuration, rejected, activeWorkspaceId)
    }

    @Synchronized
    private fun saveRejectedLinkedCredentialRecovery(
        settings: CloudSettings,
        configuration: CloudServiceConfiguration,
        rejected: StoredCloudCredentials,
        activeWorkspaceId: String?
    ): CloudCredentialRecoveryState? {
        if (settings.cloudState != CloudAccountState.LINKED || settings.linkedUserId.isNullOrBlank() ||
            settings != currentCloudSettings() || configuration != currentServerConfiguration() ||
            loadCloudCredentialRecoveryState() != null
        ) return null
        val secrets = credentialStore.load()
        if (secrets.pendingGuestUpgrade != null || secrets.storedCredentialsOrNull() != rejected) return null

        val recovery = CloudCredentialRecoveryState(
            reason = CloudCredentialRecoveryReason.LINKED_CREDENTIALS_MISSING,
            previousCloudState = settings.cloudState,
            installationId = settings.installationId,
            linkedUserId = settings.linkedUserId,
            linkedWorkspaceId = settings.linkedWorkspaceId,
            activeWorkspaceId = activeWorkspaceId,
            linkedEmail = settings.linkedEmail,
            configurationMode = configuration.mode,
            apiBaseUrl = configuration.apiBaseUrl,
            detectedAtMillis = System.currentTimeMillis()
        )
        // Keep the account binding and pending sign-in. The checkpoint gates cloud access even if
        // the process stops between persisting the checkpoint and clearing the rejected token.
        saveCloudCredentialRecoveryState(recovery)
        credentialStore.update { it.copy(refreshToken = null, idToken = null, idTokenExpiresAtMillis = null) }
        return recovery
    }

    internal fun credentialsForEmailLink(context: CloudWorkspaceLinkContext): StoredCloudCredentials {
        val carried = refreshedLinkCredentials?.takeIf { it.linkContextCredentials == context.credentials }
            ?: return context.credentials
        check(carried.configuration == currentServerConfiguration() &&
            carried.installationId == currentCloudSettings().installationId && carried.userId == context.userId
        ) { "The installation, account or server changed during workspace setup. Start sign-in again." }
        return carried.refreshedCredentials
    }

    internal fun rememberEmailLinkRefresh(
        configuration: CloudServiceConfiguration,
        installationId: String,
        userId: String,
        previous: StoredCloudCredentials,
        refreshed: StoredCloudCredentials
    ) {
        val original = refreshedLinkCredentials?.takeIf {
            it.configuration == configuration && it.installationId == installationId &&
                it.userId == userId && it.refreshedCredentials == previous
        }?.linkContextCredentials ?: previous
        refreshedLinkCredentials = RefreshedLinkCredentials(configuration, installationId, userId, original, refreshed)
    }

    internal fun bootstrapUpload(scope: String): BootstrapUpload? = metadataPreferences.withWriteLock {
        when (val value = metadataPreferences.getString("bootstrap-attempt-$scope", null)) {
            null -> null
            "local" -> BootstrapUpload.Local
            "acknowledged" -> BootstrapUpload.Acknowledged
            else -> BootstrapUpload.Dispatched(
                UUID.fromString(value).toString(), metadataPreferences.getStringSet("bootstrap-writes-$scope", null).orEmpty()
            )
        }
    }

    internal fun saveBootstrapUpload(scope: String, upload: BootstrapUpload?) {
        val value = when (upload) {
            null -> null
            BootstrapUpload.Local -> "local"
            BootstrapUpload.Acknowledged -> "acknowledged"
            is BootstrapUpload.Dispatched -> upload.nonce
        }
        val writes = (upload as? BootstrapUpload.Dispatched)?.ordinaryWrites
        check(metadataPreferences.edit().putString("bootstrap-attempt-$scope", value)
            .putStringSet("bootstrap-writes-$scope", writes).commit()
        ) {
            "Cannot save bootstrap upload state. Check available device storage and retry."
        }
    }

    @Synchronized
    fun clearCredentials() {
        credentialStore.clear()
        refreshedLinkCredentials = null
        pendingGuestUpgradeStore.onCredentialsCleared()
    }

    @Synchronized
    fun clearCredentialsRetainingSignInHint() {
        refreshedLinkCredentials = null
        credentialStore.update { secrets ->
            secrets.copy(refreshToken = null, idToken = null, idTokenExpiresAtMillis = null,
                pendingGuestUpgrade = null, pendingSocialSignIn = null, pendingEmailSignIn = null, pendingAccountMethod = null)
        }
        pendingGuestUpgradeStore.onCredentialsCleared()
    }

    @Synchronized
    fun updateIdToken(idToken: String, idTokenExpiresAtMillis: Long) {
        credentialStore.update { secrets ->
            secrets.copy(idToken = idToken, idTokenExpiresAtMillis = idTokenExpiresAtMillis)
        }
    }

    suspend fun initializeFirstReviewOnboarding() {
        val settings = currentCloudSettings()
        accountPreferencesStore.initializeFirstReviewOnboarding(
            owner = firstReviewOnboardingOwner(),
            hasHistory = database.reviewLogDao().countReviewLogs() > 0,
            isLocalGuest = settings.cloudState == CloudAccountState.DISCONNECTED || settings.cloudState == CloudAccountState.GUEST
        )
    }

    internal fun firstReviewOnboardingOwner(): String {
        val settings = currentCloudSettings()
        if (settings.cloudState == CloudAccountState.DISCONNECTED) {
            // Session loss keeps the prior owner until a recovered identity can be compared.
            accountPreferencesStore.firstReviewOnboardingOwner()?.let { return it }
        }
        return currentServerConfiguration().apiBaseUrl + ":" + (settings.linkedUserId ?: settings.installationId)
    }

    fun saveFirstReviewOnboardingCompletedForOwner(completed: Boolean, owner: String): Boolean {
        return accountPreferencesStore.saveFirstReviewOnboardingCompleted(completed, owner)
    }

    internal fun pendingFirstReviewOnboardingEdit(): PendingFirstReviewOnboardingEdit? =
        accountPreferencesStore.pendingFirstReviewOnboardingEdit()

    internal suspend fun pushPendingFirstReviewOnboarding(
        remoteService: CloudRemoteGateway,
        apiBaseUrl: String,
        authorizationHeader: String
    ) {
        firstReviewOnboardingDeliveryGate.lock()
        try {
            while (true) {
                val edit = pendingFirstReviewOnboardingEdit() ?: return
                if (edit.owner != firstReviewOnboardingOwner()) return
                val preferences = remoteService.updateAccountPreferences(
                    apiBaseUrl = apiBaseUrl,
                    authorizationHeader = authorizationHeader,
                    update = AccountPreferencesUpdate(
                        accentColor = null,
                        accentTextColor = null,
                        theme = null,
                        followSystemAppearance = null,
                        reviewReactionAnimationsEnabled = null,
                        aiChatSuggestionsEnabled = null,
                        productAnalyticsEnabled = null,
                        productAnalyticsEnabledOrigin = null,
                        locale = null,
                        firstReviewOnboardingCompleted = edit.completed,
                        firstCardAdditionOnboardingCompleted = null
                    )
                )
                check(preferences.firstReviewOnboardingCompleted == edit.completed) {
                    "Cloud did not acknowledge the requested first review onboarding preference."
                }
                accountPreferencesStore.acknowledgeFirstReviewOnboarding(edit)
            }
        } finally {
            firstReviewOnboardingDeliveryGate.unlock()
        }
    }

    internal fun firstCardAdditionOwner(): String = firstCardAdditionOwner(currentCloudSettings())

    private fun firstCardAdditionOwner(settings: CloudSettings): String =
        firstCardAdditionOwner(settings, currentServerConfiguration().apiBaseUrl, firstCardAdditionStore.current().owner)

    private fun firstCardAdditionOwner(settings: CloudSettings, apiBaseUrl: String, retainedOwner: String?): String {
        if (settings.cloudState == CloudAccountState.GUEST && settings.linkedUserId == null) {
            // Guest upgrade temporarily clears the linked fields while draining the same guest's outbox.
            retainedOwner?.takeIf { it.startsWith("$apiBaseUrl:user:") }?.let { return it }
        }
        return settings.linkedUserId?.let { "$apiBaseUrl:user:$it" }
            ?: localGuestCardAdditionOwner(apiBaseUrl, settings.installationId)
    }

    private fun localGuestCardAdditionOwner(apiBaseUrl: String, installationId: String): String =
        "$apiBaseUrl:installation:$installationId"

    internal fun ownsPendingCardAddition(owner: String?): Boolean {
        val onboarding = firstCardAdditionStore.current()
        return onboarding.owner == firstCardAdditionOwner() && onboarding.ownsAddition(owner)
    }

    internal suspend fun hasOfflineCardAdditionGuideEvidence(workspaceId: String): Boolean {
        val settings = currentCloudSettings()
        val owner = localGuestCardAdditionOwner(currentServerConfiguration().apiBaseUrl, settings.installationId)
        val onboarding = firstCardAdditionStore.current()
        if (settings.cloudState != CloudAccountState.DISCONNECTED || settings.activeWorkspaceId != workspaceId ||
            onboarding.owner != owner
        ) return false
        if (onboarding.offlineIntent != null) return true

        val pendingCreates = database.outboxDao().loadPendingCardAdditions().filter {
            it.workspaceId == workspaceId
        }.guideCreateRows(setOf(owner))
        return pendingCreates.isNotEmpty() && onboarding.completionWithPendingAdditions(pendingCreates, null) == true
    }

    @Synchronized
    internal fun pendingCardAdditionOwners(account: FirstCardAdditionAccount): Set<String> {
        check(isCurrentFirstCardAdditionAccount(account)) { "Guest changed while deferring the first card addition setting." }
        return setOfNotNull(account.owner, firstCardAdditionStore.current().localGuestOwner)
    }

    @Synchronized
    internal fun firstCardAdditionAccount(apiBaseUrl: String, userId: String?): FirstCardAdditionAccount? {
        if (loadCloudCredentialRecoveryState() != null) return null
        return firstCardAdditionAccountForSync(apiBaseUrl, userId)
    }

    @Synchronized
    internal fun firstCardAdditionAccountForSync(apiBaseUrl: String, userId: String?): FirstCardAdditionAccount? {
        val settings = currentCloudSettings()
        if (userId == null || apiBaseUrl != currentServerConfiguration().apiBaseUrl) return null
        val matchingIdentity = when (settings.cloudState) {
            CloudAccountState.GUEST -> settings.linkedUserId == null || settings.linkedUserId == userId
            CloudAccountState.LINKED -> settings.linkedUserId == userId
            else -> false
        }
        if (!matchingIdentity) return null
        val account = FirstCardAdditionAccount(apiBaseUrl, userId, settings.installationId, settings.cloudState,
            firstCardAdditionIdentityRevision)
        return account.takeIf { it.owner == firstCardAdditionStore.current().owner }
    }

    @Synchronized
    internal fun isCurrentFirstCardAdditionAccount(account: FirstCardAdditionAccount): Boolean =
        firstCardAdditionAccount(account.apiBaseUrl, account.userId) == account

    @Synchronized
    internal fun beginFirstCardAdditionRead(account: FirstCardAdditionAccount?): FirstCardAdditionRead? =
        account?.takeIf {
            isCurrentFirstCardAdditionAccount(it) && firstCardAdditionWrite == null && offlineCardAdditionGuideIntent(it) == null
        }?.let { FirstCardAdditionRead(it, ++firstCardAdditionReadRevision, firstCardAdditionStore.current().resetAt, null, null) }

    internal suspend fun <T> withAccountPreferencesRead(
        account: FirstCardAdditionAccount?,
        block: suspend (AccountPreferencesRead?) -> T
    ): T = if (account == null) {
        block(null)
    } else {
        accountPreferencesReadGate.withLock {
            val read = beginFirstCardAdditionRead(account)?.let {
                it.copy(refresh = loadFirstCardAdditionRefresh(account), owedRefresh = owedFirstCardAdditionRefresh(account))
            }
            block(AccountPreferencesRead(account, read, accountPreferencesStore.pendingReviewTiming()))
        }
    }

    private suspend fun loadFirstCardAdditionRefresh(account: FirstCardAdditionAccount): CardAdditionGuideRefreshEntity? =
        try {
            database.outboxDao().loadCardAdditionGuideRefresh(account.refreshKey)
        } catch (error: SQLiteException) {
            Log.w("FirstCardAdditionGuide", "event=first_card_addition_refresh_load_failed", error)
            null
        }


    @Synchronized
    internal fun reconcileFirstCardAddition(
        read: FirstCardAdditionRead?,
        responseUserId: String,
        preference: CardAdditionGuidePreference
    ): Boolean {
        if (read == null || read.account.userId != responseUserId || !isCurrentFirstCardAdditionAccount(read.account) ||
            firstCardAdditionWrite != null || read.revision <= acceptedFirstCardAdditionRead
        ) return false
        firstCardAdditionStore.publishAccountPreference(read.account.owner, preference)
        acceptedFirstCardAdditionRead = read.revision
        return true
    }

    @Synchronized
    internal fun seedNewlyBoundCardAdditionGuide(account: FirstCardAdditionAccount?, snapshot: CloudAccountSnapshot) {
        if (account == null || account.userId != snapshot.userId || !isCurrentFirstCardAdditionAccount(account) ||
            firstCardAdditionWrite != null || firstCardAdditionStore.current().completed != null
        ) return
        firstCardAdditionStore.publishAccountPreference(account.owner, snapshot.preferences.cardAdditionGuidePreference())
    }

    internal suspend fun saveVerifiedAccountPreferences(accountRead: AccountPreferencesRead?, snapshot: CloudAccountSnapshot) {
        val read = accountRead?.guide
        val preference = snapshot.preferences.cardAdditionGuidePreference()
        if (read != null && reconcileFirstCardAddition(read, snapshot.userId, preference)) {
            val observedReset = preference.completed == false && preference.reset != null &&
                preference.reset.at != read.previousCutoff
            try {
                if (observedReset) finishFirstCardAdditionRefresh(read, preference)
            } catch (error: SQLiteException) {
                Log.w("FirstCardAdditionGuide", "event=first_card_addition_refresh_finish_failed", error)
            }
        }
        synchronized(this) {
            accountPreferencesStore.saveAccountPreferences(
                snapshot.preferences, verifiedReviewTiming(accountRead, snapshot), accountRead?.pendingTiming
            )
        }
    }

    private fun verifiedReviewTiming(read: AccountPreferencesRead?, snapshot: CloudAccountSnapshot): ReviewTimingPreferences? {
        val account = read?.account?.takeIf { it.userId == snapshot.userId }
        return verifiedReviewTiming(account, snapshot.preferences)
    }

    private fun verifiedReviewTiming(
        account: FirstCardAdditionAccount?,
        preferences: AccountPreferences
    ): ReviewTimingPreferences? {
        if (account == null || !isCurrentFirstCardAdditionAccount(account)) return null
        val owner = reviewTimingUserOwner(account.apiBaseUrl, account.installationId, account.userId)
        return preferences.reviewTiming.takeIf { accountPreferencesStore.reviewTimingOwner() == owner }
    }

    @Synchronized
    internal fun acknowledgeReviewTimingRead(read: AccountPreferencesRead?, snapshot: CloudAccountSnapshot) {
        val remote = verifiedReviewTiming(read, snapshot) ?: return
        accountPreferencesStore.acknowledgeReviewTimingRead(read?.pendingTiming, remote)
    }

    internal suspend fun markFirstCardAdditionRefreshPending(account: FirstCardAdditionAccount) {
        if (firstCardAdditionAccountForSync(account.apiBaseUrl, account.userId) != account) return
        try {
            database.recordCardAdditionGuideRefresh(account.refreshKey, additionAt = null, settingsAttempt = null)
        } catch (error: SQLiteException) {
            Log.w("FirstCardAdditionGuide", "event=first_card_addition_refresh_record_failed", error)
            withContext(Dispatchers.IO) {
                synchronized(this@CloudPreferencesStore) {
                    if (firstCardAdditionAccountForSync(account.apiBaseUrl, account.userId) == account) {
                        // Remote content is already committed. Keep a separate retry signal if Room rejects the write.
                        val recorded = metadataPreferences.edit()
                            .putString(owedCardAdditionRefreshKey, "${account.refreshKey}:${UUID.randomUUID()}")
                            .commit()
                        if (!recorded) Log.w("FirstCardAdditionGuide", "event=first_card_addition_retry_signal_commit_failed")
                    }
                }
            }
        }
    }

    internal suspend fun hasPendingFirstCardAdditionRefresh(account: FirstCardAdditionAccount): Boolean =
        isCurrentFirstCardAdditionAccount(account) &&
            (owedFirstCardAdditionRefresh(account) != null || loadFirstCardAdditionRefresh(account) != null)

    private fun owedFirstCardAdditionRefresh(account: FirstCardAdditionAccount): String? =
        metadataPreferences.getString(owedCardAdditionRefreshKey, null)?.takeIf { it.startsWith("${account.refreshKey}:") }

    @Synchronized
    private fun clearOwedFirstCardAdditionRefresh(read: FirstCardAdditionRead) {
        if (read.owedRefresh != null && isCurrentFirstCardAdditionAccount(read.account) &&
            owedFirstCardAdditionRefresh(read.account) == read.owedRefresh
        ) {
            metadataPreferences.edit().remove(owedCardAdditionRefreshKey).apply()
        }
    }

    private suspend fun finishFirstCardAdditionRefresh(read: FirstCardAdditionRead, preference: CardAdditionGuidePreference) {
        read.refresh?.takeIf { it.settingsAttempt?.isReconciledBy(preference) != false }?.let {
            database.outboxDao().finishCardAdditionGuideRefresh(read.account.refreshKey, it.revision)
        }
        clearOwedFirstCardAdditionRefresh(read)
    }

    @Synchronized
    internal fun scheduleFirstCardAdditionRefresh(
        account: FirstCardAdditionAccount,
        fetchAccount: suspend () -> CloudAccountSnapshot
    ) {
        val scope = appScope ?: return
        if (!isCurrentFirstCardAdditionAccount(account)) return
        val previous = firstCardAdditionRefresh
        if (previous?.first == account && !previous.second.isCompleted) {
            pendingFirstCardAdditionRefresh = fetchAccount
            return
        }
        previous?.second?.cancel()
        pendingFirstCardAdditionRefresh = null
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                var lastRevision: Pair<String?, String?>? = null
                while (true) {
                    val revision = withAccountPreferencesRead(account) { accountRead ->
                        val read = accountRead?.guide ?: return@withAccountPreferencesRead null
                        val candidate = read.refresh?.revision to read.owedRefresh
                        if (candidate == (null to null) || candidate == lastRevision) {
                            return@withAccountPreferencesRead null
                        }
                        val snapshot = fetchAccount()
                        check(snapshot.userId == account.userId) { "Cloud account changed while refreshing the first card addition setting." }
                        acknowledgeReviewTimingRead(accountRead, snapshot)
                        val preference = snapshot.preferences.cardAdditionGuidePreference()
                        if (reconcileFirstCardAddition(read, snapshot.userId, preference)) {
                            finishFirstCardAdditionRefresh(read, preference)
                        }
                        candidate
                    } ?: break
                    lastRevision = revision
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                Log.w("FirstCardAdditionGuide", "event=first_card_addition_refresh_deferred", error)
            }
        }
        firstCardAdditionRefresh = account to job
        job.invokeOnCompletion { error ->
            synchronized(this) {
                if (firstCardAdditionRefresh?.second == job) {
                    firstCardAdditionRefresh = null
                    val nextFetch = pendingFirstCardAdditionRefresh
                    pendingFirstCardAdditionRefresh = null
                    if (error == null && nextFetch != null) scheduleFirstCardAdditionRefresh(account, nextFetch)
                }
            }
        }
        job.start()
    }

    @Synchronized
    internal fun offlineCardAdditionGuideIntent(account: FirstCardAdditionAccount): OfflineCardAdditionGuideIntent? =
        firstCardAdditionStore.current().takeIf {
            it.owner == account.owner && firstCardAdditionAccount(account.apiBaseUrl, account.userId) == account
        }?.offlineIntent

    @Synchronized
    internal fun finishGuestCardAdditionGuideInitialization(
        account: FirstCardAdditionAccount, intent: OfflineCardAdditionGuideIntent, preference: CardAdditionGuidePreference
    ) {
        check(isCurrentFirstCardAdditionAccount(account)) { "Guest changed while initializing the first card addition setting." }
        firstCardAdditionStore.finishGuestInitialization(account.owner, intent, preference)
        acceptedFirstCardAdditionRead = firstCardAdditionReadRevision
    }

    internal suspend fun writeFirstCardAdditionPreference(
        account: FirstCardAdditionAccount,
        completed: Boolean,
        editedAt: Instant,
        patch: suspend () -> AccountPreferences
    ) {
        val attempt = synchronized(this) {
            check(isCurrentFirstCardAdditionAccount(account) && firstCardAdditionWrite == null)
            firstCardAdditionWrite = account
            acceptedFirstCardAdditionRead = firstCardAdditionReadRevision
            firstCardAdditionRefresh?.second?.cancel()
            firstCardAdditionRefresh = null
            val previous = firstCardAdditionStore.current()
            CardAdditionGuideSettingsAttempt(completed, previous.completed, previous.resetAt?.toString())
        }
        try {
            val revision = database.recordCardAdditionGuideRefresh(account.refreshKey, additionAt = null, settingsAttempt = attempt)
            val preferences = patch()
            check(preferences.firstCardAdditionOnboardingCompleted == completed) {
                "Cloud did not acknowledge the first card addition setting."
            }
            synchronized(this) {
                check(isCurrentFirstCardAdditionAccount(account)) {
                    "Account changed before the first card addition setting could be saved."
                }
                val preference = preferences.cardAdditionGuidePreference()
                val cutoff = preference.reset ?: if (completed) null else FirstCardAdditionReset(editedAt)
                firstCardAdditionStore.publishAccountPreference(account.owner, preference.copy(reset = cutoff))
            }
            database.outboxDao().acknowledgeCardAdditionGuideSettings(account.refreshKey, revision, completed)
        } finally {
            synchronized(this) { firstCardAdditionWrite = null }
        }
    }

    @Synchronized
    internal fun setFirstCardAdditionExplicitly(owner: String, completed: Boolean, editedAtMillis: Long) {
        check(firstCardAdditionOwner() == owner && currentCloudSettings().cloudState == CloudAccountState.DISCONNECTED) {
            "Account changed before the first card addition setting could be saved."
        }
        firstCardAdditionStore.setOfflineExplicitly(owner = owner, completed = completed, nowMillis = editedAtMillis)
    }

    private fun reviewTimingUserOwner(apiBaseUrl: String, installationId: String, userId: String): String =
        "${localGuestCardAdditionOwner(apiBaseUrl, installationId)}:user:$userId"

    private fun bindReviewTiming(settings: CloudSettings) {
        val apiBaseUrl = currentServerConfiguration().apiBaseUrl
        val installation = localGuestCardAdditionOwner(apiBaseUrl, settings.installationId)
        val owner = when {
            settings.linkedUserId != null -> reviewTimingUserOwner(apiBaseUrl, settings.installationId, settings.linkedUserId)
            // Guest upgrade briefly clears the linked fields while draining the original workspace.
            settings.cloudState == CloudAccountState.GUEST -> accountPreferencesStore.reviewTimingOwner()
                ?.takeIf { it.startsWith("$installation:user:") } ?: installation
            else -> loadCloudCredentialRecoveryState()?.takeIf {
                it.installationId == settings.installationId && it.apiBaseUrl == apiBaseUrl
            }?.linkedUserId?.let { reviewTimingUserOwner(apiBaseUrl, settings.installationId, it) } ?: installation
        }
        accountPreferencesStore.bindReviewTiming(
            owner,
            unboundInstallation = installation.takeIf {
                settings.linkedUserId != null && loadCloudCredentialRecoveryState() == null &&
                    (settings.cloudState == CloudAccountState.GUEST || settings.cloudState == CloudAccountState.LINKED)
            }
        )
    }

    // Read the committed snapshot after the queue so a completed write never reveals the old value.
    internal fun preferencesWithSubmittedTiming(): AccountPreferences {
        val edits = submittingReviewTiming.value
        val preferences = accountPreferencesStore.currentAccountPreferences()
        val status = preferences.reviewTimingStatus ?: return preferences
        val timing = edits.fold(preferences.reviewTiming) { current, edit ->
            if (edit.owner == status.owner) current.applying(edit.update) else current
        }
        if (timing == preferences.reviewTiming) return preferences
        return preferences.copy(reviewTiming = timing, reviewTimingStatus = status.copy(rejected = null))
    }

    internal suspend fun saveReviewTiming(
        edit: ReviewTimingEdit,
        currentOrigin: () -> ReviewTimingOrigin?,
        deliver: suspend (String) -> Unit
    ): Boolean {
        val effective = preferencesWithSubmittedTiming()
        if (effective.reviewTimingStatus?.owner == edit.owner &&
            edit.update.changesFrom(effective.reviewTiming) == null
        ) return false
        // Queue before waiting for a previous commit. Leaving Settings must not cancel a queued edit.
        submittingReviewTiming.update { it + edit }
        val staged = try {
            withContext(NonCancellable) {
                reviewTimingWriteGate.withLock {
                    withContext(Dispatchers.IO) {
                        val changed = synchronized(this@CloudPreferencesStore) {
                            check(currentAccountDeletionState() == AccountDeletionState.Hidden &&
                                loadCloudCredentialRecoveryState() == null
                            ) { "Finish account recovery or deletion before changing review timing." }
                            accountPreferencesStore.stageReviewTiming(edit, currentOrigin)
                        }
                        if (changed && appScope != null) schedulePendingReviewTiming(deliver)
                        changed
                    }
                }
            }
        } finally {
            submittingReviewTiming.update { queued -> queued.filterNot { it === edit } }
        }
        if (staged && appScope == null) schedulePendingReviewTiming(deliver)
        return staged
    }

    internal suspend fun schedulePendingReviewTiming(deliver: suspend (String) -> Unit) {
        val owner = pendingReviewTiming()?.owner ?: return
        if (appScope == null) deliver(owner) else appScope.launch { deliver(owner) }
    }

    @Synchronized
    internal fun pendingReviewTiming(): CachedReviewTiming? {
        val settings = currentCloudSettings()
        if (settings.linkedUserId == null || loadCloudCredentialRecoveryState() != null ||
            currentAccountDeletionState() != AccountDeletionState.Hidden ||
            (settings.cloudState != CloudAccountState.GUEST && settings.cloudState != CloudAccountState.LINKED)
        ) return null
        return accountPreferencesStore.pendingReviewTiming()
    }

    internal fun finishReviewTiming(sent: CachedReviewTiming, accepted: ReviewTimingPreferences?): CachedReviewTiming? =
        accountPreferencesStore.finishReviewTiming(sent, accepted)

    fun saveAccountPreferences(preferences: AccountPreferences) {
        accountPreferencesStore.saveAccountPreferences(preferences, preferences.reviewTiming, pendingAtRead = null)
    }

    internal fun saveLocalAccountPreferences(preferences: AccountPreferences) {
        accountPreferencesStore.saveLocalAccountPreferences(preferences)
    }

    // Even a theme PATCH returns a timing snapshot that can race a background guide read.
    internal suspend fun pushAccountPreferences(
        account: FirstCardAdditionAccount?,
        patch: suspend () -> AccountPreferences
    ): AccountPreferences = accountPreferencesReadGate.withLock {
        val preferences = patch()
        synchronized(this) {
            accountPreferencesStore.savePushedAccountPreferences(preferences, verifiedReviewTiming(account, preferences))
        }
        preferences
    }

    fun savePushedAccountPreferences(preferences: AccountPreferences) {
        // Analytics can use a separate guest credential.
        accountPreferencesStore.savePushedAccountPreferences(preferences, remoteTiming = null)
    }

    fun bindProductAnalyticsConsent(
        revocation: ProductAnalyticsRevocation?,
        setEnabled: (Boolean, ProductAnalyticsRevocation?) -> Boolean
    ) {
        accountPreferencesStore.bindProductAnalyticsConsent(revocation, setEnabled)
    }

    fun saveProductAnalyticsEnabledPendingPush(enabled: Boolean) {
        accountPreferencesStore.saveProductAnalyticsEnabledPendingPush(enabled = enabled)
    }

    internal fun pendingProductAnalyticsEnabled(): Boolean? = accountPreferencesStore.pendingProductAnalyticsEnabled()

    fun isProductAnalyticsEnabledPendingPush(): Boolean = pendingProductAnalyticsEnabled() != null

    fun isProductAnalyticsEnabledPushRefused(): Boolean {
        return accountPreferencesStore.isProductAnalyticsEnabledPushRefused()
    }

    fun clearProductAnalyticsEnabledPendingPushIfAnswerIs(enabled: Boolean) {
        accountPreferencesStore.clearProductAnalyticsEnabledPendingPushIfAnswerIs(enabled = enabled)
    }

    fun markProductAnalyticsEnabledPushRefusedIfAnswerIs(enabled: Boolean): Boolean {
        return accountPreferencesStore.markProductAnalyticsEnabledPushRefusedIfAnswerIs(enabled = enabled)
    }

    @Synchronized
    fun clearAccountPreferences() {
        clearPendingSuggestionsOff()
        metadataPreferences.edit(commit = true) {
            remove(reviewDeferralSnapshotScopeKey)
            remove(reviewSyncWarningKey)
        }
        reviewSyncWarning.value = null
        firstCardAdditionIdentityRevision++
        firstCardAdditionStore.clear()
        accountPreferencesStore.clearAccountPreferences()
        if (currentCloudSettings().cloudState == CloudAccountState.DISCONNECTED) {
            bindReviewTiming(currentCloudSettings())
            firstCardAdditionStore.bind(firstCardAdditionOwner(), true, false, null)
            accountPreferencesStore.initializeFirstReviewOnboarding(firstReviewOnboardingOwner(), false, true)
        }
    }

    fun clearAccountPreferencesForCredentialLoss() {
        accountPreferencesStore.clearAccountPreferencesForCredentialLoss()
    }

    /** Keyed by user rather than cleared at identity boundaries, so a new user id is always saved again. */
    fun loadSavedAppLocale(): SavedAppLocale? {
        val userId = metadataPreferences.getString(savedAppLocaleUserIdKey, null) ?: return null
        val locale = metadataPreferences.getString(savedAppLocaleKey, null) ?: return null
        return SavedAppLocale(userId = userId, locale = locale)
    }

    fun saveSavedAppLocale(savedAppLocale: SavedAppLocale) {
        metadataPreferences.edit(commit = true) {
            putString(savedAppLocaleUserIdKey, savedAppLocale.userId)
            putString(savedAppLocaleKey, savedAppLocale.locale)
        }
    }

    internal fun observeGuestUpgradeChanges(): Flow<Long> = pendingGuestUpgradeStore.observeGuestUpgradeChanges()

    internal fun observePendingGuestUpgrade(): Flow<Boolean> {
        return pendingGuestUpgradeStore.observePendingGuestUpgrade()
    }

    internal suspend fun awaitPendingGuestUpgradeClear() {
        pendingGuestUpgradeStore.awaitPendingGuestUpgradeClear()
    }

    internal suspend fun loadGuestUpgradeCheckpoint(): GuestUpgradeCheckpoint? =
        withContext(Dispatchers.IO) { pendingGuestUpgradeStore.loadCheckpoint() }

    internal fun loadPendingGuestUpgrade(): PendingGuestUpgradeState? {
        return pendingGuestUpgradeStore.loadPendingGuestUpgrade()
    }

    internal fun loadGuestUpgradePreparation(): PendingGuestUpgradePreparation? =
        pendingGuestUpgradeStore.loadPreparation()

    suspend fun isGuestUpgradePreparationPending(): Boolean =
        withContext(Dispatchers.IO) { loadGuestUpgradePreparation() != null }

    internal fun saveGuestUpgradePreparation(preparation: PendingGuestUpgradePreparation) {
        pendingGuestUpgradeStore.savePreparation(preparation)
    }

    internal fun guestAwaitingMergeSelection(checkpoint: GuestUpgradeCheckpoint): StoredGuestAiSession? {
        if (checkpoint !is PendingGuestUpgradePreparation || checkpoint.requiresReauthentication ||
            checkpoint.account?.mode != CloudGuestUpgradeMode.MERGE_REQUIRED || checkpoint.account.userId.isBlank()
        ) return null
        val settings = currentCloudSettings()
        return checkpoint.guestSession.takeIf {
            settings.cloudState == CloudAccountState.GUEST && settings.installationId == checkpoint.installationId &&
                settings.activeWorkspaceId == checkpoint.sourceWorkspaceId && it.workspaceId == checkpoint.sourceWorkspaceId &&
                (settings.linkedUserId == null || settings.linkedUserId == it.userId) &&
                (settings.linkedWorkspaceId == null || settings.linkedWorkspaceId == it.workspaceId) &&
                checkpoint.configuration == currentServerConfiguration() &&
                isSameCloudService(it.configurationMode, it.apiBaseUrl, checkpoint.configuration.mode, checkpoint.configuration.apiBaseUrl) &&
                !it.isAnalyticsOnly && it.userId.isNotBlank() && it.guestToken.isNotBlank()
        }
    }

    internal fun shouldPauseGuestNetwork(): Boolean {
        val checkpoint = pendingGuestUpgradeStore.loadCheckpoint() ?: return false
        return guestAwaitingMergeSelection(checkpoint) == null
    }

    internal fun savePendingGuestUpgrade(pendingGuestUpgradeState: PendingGuestUpgradeState) {
        pendingGuestUpgradeStore.savePendingGuestUpgrade(pendingGuestUpgradeState = pendingGuestUpgradeState)
    }

    internal fun saveRefreshedBoundGuestUpgrade(previous: PendingGuestUpgradeState, refreshed: PendingGuestUpgradeState) =
        pendingGuestUpgradeStore.saveRefreshedBoundGuestUpgrade(previous, refreshed)

    internal fun stagePendingGuestUpgrade(upgrade: PendingGuestUpgradeState, socialAttemptId: String?) {
        pendingGuestUpgradeStore.stagePendingGuestUpgrade(upgrade = upgrade, socialAttemptId = socialAttemptId)
    }

    internal fun rejectGuestUpgradeDestination(upgrade: PendingGuestUpgradeState, workspaceId: String) {
        pendingGuestUpgradeStore.rejectGuestUpgradeDestination(upgrade = upgrade, workspaceId = workspaceId)
    }

    internal fun reauthenticateSelectedGuestUpgrade(
        previous: PendingGuestUpgradeState,
        updated: PendingGuestUpgradeState,
        context: CloudWorkspaceLinkContext,
        emailSession: PendingCloudEmailSignIn?
    ) = pendingGuestUpgradeStore.reauthenticateSelectedGuestUpgrade(previous, updated, context, emailSession)

    internal fun releaseBoundGuestUpgradeSelection(upgrade: PendingGuestUpgradeState): PendingGuestUpgradeState =
        pendingGuestUpgradeStore.releaseBoundGuestUpgradeSelection(upgrade)

    internal fun clearPendingGuestUpgrade() {
        pendingGuestUpgradeStore.clearPendingGuestUpgrade()
    }

    internal suspend fun <Result> runWithLocalOutboxWritesBlocked(
        reason: String,
        block: suspend () -> Result
    ): Result {
        return localOutboxWriteGate.runWithLocalOutboxWritesBlocked(reason = reason, block = block)
    }

    internal suspend fun withDeletedIdentityWritesBlocked(block: suspend () -> Unit) =
        localOutboxWriteGate.withDeletedIdentityWritesBlocked(block)

    internal suspend fun <Result> runWithLocalOutboxMutationAllowed(block: suspend () -> Result): Result {
        return localOutboxWriteGate.runWithLocalOutboxMutationAllowed(block = block)
    }

    internal suspend fun <Result> runWithLocalOutboxWritesAllowed(block: suspend () -> Result): Result {
        return localOutboxWriteGate.runWithLocalOutboxWritesAllowed(block = block)
    }

    internal suspend fun hasPendingGuestUpgrade(): Boolean {
        return pendingGuestUpgradeStore.hasPendingGuestUpgrade()
    }

    suspend fun hydrateCloudSettingsFromDatabase(): CloudSettings {
        val hydratedSettings = loadPersistedCloudSettingsEntity()
        val settings = persistInMemoryCloudSettings(settings = hydratedSettings)
        initializeFirstReviewOnboarding()
        firstCardAdditionStore.bind(
            owner = firstCardAdditionOwner(settings),
            isLocalGuest = settings.cloudState == CloudAccountState.DISCONNECTED,
            hasExistingWorkspace = (settings.cloudState == CloudAccountState.DISCONNECTED ||
                settings.cloudState == CloudAccountState.GUEST) && database.workspaceDao().loadAnyWorkspace() != null,
            adoptedLocalGuestOwner = settings.linkedUserId?.takeIf { settings.cloudState == CloudAccountState.GUEST }?.let { localGuestCardAdditionOwner(currentServerConfiguration().apiBaseUrl, settings.installationId) }
        )
        return settings
    }

    suspend fun updateCloudSettings(
        cloudState: CloudAccountState,
        linkedUserId: String?,
        linkedWorkspaceId: String?,
        linkedEmail: String?,
        activeWorkspaceId: String?
    ) {
        val updatedAtMillis = System.currentTimeMillis()
        val currentSettings = currentCloudSettingsEntity()
        prepareCloudOwnerChange(currentSettings, cloudState, linkedUserId)
        val updatedSettings = currentSettings.copy(
            cloudState = cloudState.name,
            linkedUserId = linkedUserId,
            linkedWorkspaceId = linkedWorkspaceId,
            linkedEmail = linkedEmail,
            activeWorkspaceId = activeWorkspaceId,
            updatedAtMillis = updatedAtMillis
        )
        database.appLocalSettingsDao().insertSettings(updatedSettings)
        publishUpdatedCloudSettings(currentSettings, updatedSettings)
    }

    private fun prepareCloudOwnerChange(
        currentSettings: AppLocalSettingsEntity,
        cloudState: CloudAccountState,
        linkedUserId: String?
    ) {
        // The entitlement belongs to the user it was pulled for, so it never outlives a user change.
        if (currentSettings.linkedUserId != linkedUserId) {
            entitlementStore.clearEntitlement()
            if (cloudState != CloudAccountState.DISCONNECTED) {
                val installationOwner = currentServerConfiguration().apiBaseUrl + ":" + currentSettings.installationId
                accountPreferencesStore.changeFirstReviewOnboardingOwner(
                    owner = currentServerConfiguration().apiBaseUrl + ":" + (linkedUserId ?: currentSettings.installationId),
                    isNewGuestBinding = currentSettings.linkedUserId == null &&
                        cloudState == CloudAccountState.GUEST &&
                        accountPreferencesStore.firstReviewOnboardingOwner() == installationOwner
                )
            }
        }
    }

    internal suspend fun <Result> commitLinkedWorkspaceSelection(
        accountSnapshot: CloudAccountSnapshot,
        workspaceId: String,
        updateLocalWorkspaceInTransaction: suspend (CloudSettings) -> Result
    ): Result = commitWorkspaceSelection(accountSnapshot, workspaceId) { current ->
        check(current.cloudState == CloudAccountState.LINKED && current.linkedUserId == accountSnapshot.userId) {
            "Committing a workspace selection requires the current linked account."
        }
        updateLocalWorkspaceInTransaction(current)
    }

    internal suspend fun <Result> commitRecoveredGuestSelection(
        accountSnapshot: CloudAccountSnapshot,
        workspaceId: String,
        recoverInTransaction: suspend () -> Result
    ): Result = withContext(NonCancellable) {
        commitWorkspaceSelection(accountSnapshot, workspaceId) { current ->
            check(current == currentCloudSettings() && current.cloudState == CloudAccountState.DISCONNECTED &&
                current.linkedUserId == null && current.linkedWorkspaceId == null &&
                loadCloudCredentialRecoveryState()?.reason == CloudCredentialRecoveryReason.GUEST_SESSION_MISSING
            ) { "Guest recovery requires the original disconnected installation." }
            recoverInTransaction()
        }
    }

    internal suspend fun <Result> commitWorkspaceSelection(
        accountSnapshot: CloudAccountSnapshot,
        workspaceId: String,
        updateLocalWorkspaceInTransaction: suspend (CloudSettings) -> Result
    ): Result = commitWorkspaceOwner(
        CloudAccountState.LINKED, accountSnapshot.userId, accountSnapshot.email, workspaceId, updateLocalWorkspaceInTransaction
    )

    internal suspend fun <Result> commitWorkspaceOwner(
        state: CloudAccountState,
        userId: String,
        email: String?,
        workspaceId: String,
        updateLocalWorkspaceInTransaction: suspend (CloudSettings) -> Result
    ): Result = withContext(NonCancellable) {
        require(state == CloudAccountState.GUEST || state == CloudAccountState.LINKED)
        require(userId.isNotBlank() && workspaceId.isNotBlank())
        val (currentSettings, updatedSettings, result) = database.withTransaction {
            val current = requireNotNull(database.appLocalSettingsDao().loadSettings())
            check(current.toCloudSettings() == currentCloudSettings()) {
                "The local account changed before committing the workspace."
            }
            val result = updateLocalWorkspaceInTransaction(current.toCloudSettings())
            val updated = current.copy(
                cloudState = state.name,
                linkedUserId = userId,
                linkedWorkspaceId = workspaceId,
                linkedEmail = email,
                activeWorkspaceId = workspaceId,
                updatedAtMillis = System.currentTimeMillis()
            )
            database.appLocalSettingsDao().insertSettings(updated)
            Triple(current, updated, result)
        }
        prepareCloudOwnerChange(currentSettings, state, userId)
        publishUpdatedCloudSettings(currentSettings, updatedSettings)
        result
    }

    private fun publishUpdatedCloudSettings(
        currentSettings: AppLocalSettingsEntity,
        updatedSettings: AppLocalSettingsEntity
    ) {
        val newSettings = persistInMemoryCloudSettings(settings = updatedSettings)
        val cloudState = newSettings.cloudState
        val linkedUserId = newSettings.linkedUserId
        firstCardAdditionStore.bind(
            owner = firstCardAdditionOwner(newSettings),
            isLocalGuest = cloudState == CloudAccountState.DISCONNECTED,
            hasExistingWorkspace = false,
            adoptedLocalGuestOwner = linkedUserId?.takeIf { cloudState == CloudAccountState.GUEST && currentSettings.linkedUserId == null }?.let { localGuestCardAdditionOwner(currentServerConfiguration().apiBaseUrl, newSettings.installationId) }
        )
        if (cloudState == CloudAccountState.DISCONNECTED) {
            accountPreferencesStore.initializeFirstReviewOnboarding(firstReviewOnboardingOwner(), false, true)
        }
    }

    suspend fun updateActiveWorkspaceId(activeWorkspaceId: String?) {
        val updatedAtMillis = System.currentTimeMillis()
        val currentSettings = currentCloudSettingsEntity()
        val updatedSettings = currentSettings.copy(
            activeWorkspaceId = activeWorkspaceId,
            updatedAtMillis = updatedAtMillis
        )
        database.appLocalSettingsDao().insertSettings(updatedSettings)
        persistInMemoryCloudSettings(settings = updatedSettings)
    }

    fun markAccountDeletionInProgress() {
        accountDeletionStore.markAccountDeletionInProgress()
    }

    internal fun hasConfirmedAccountDeletion(): Boolean {
        return accountDeletionStore.hasConfirmedAccountDeletion()
    }

    internal fun pendingDeletedAccountDisconnection(): DeletedAccountDisconnection? {
        return accountDeletionStore.pendingDeletedAccountDisconnection()
    }

    internal fun markDeletedAccountDisconnection(owner: DeletedAccountDisconnection) {
        accountDeletionStore.markDeletedAccountDisconnection(owner = owner)
    }

    internal fun markAccountDeletionConfirmed() {
        accountDeletionStore.markAccountDeletionConfirmed()
    }

    fun markAccountDeletionFailed(message: String) {
        accountDeletionStore.markAccountDeletionFailed(message = message)
    }

    fun clearAccountDeletionState() {
        accountDeletionStore.clearAccountDeletionState()
    }

    suspend fun regenerateInstallationId(): String {
        // Installation identity is global per app install and must never be reused
        // after an explicit local identity reset.
        val installationId = UUID.randomUUID().toString()
        val updatedAtMillis = System.currentTimeMillis()
        val currentSettings = currentCloudSettingsEntity()
        val updatedSettings = currentSettings.copy(
            installationId = installationId,
            updatedAtMillis = updatedAtMillis
        )
        database.appLocalSettingsDao().insertSettings(updatedSettings)
        persistInMemoryCloudSettings(settings = updatedSettings)
        firstCardAdditionStore.clear()
        accountPreferencesStore.initializeFirstReviewOnboarding(
            owner = currentServerConfiguration().apiBaseUrl + ":" + installationId,
            hasHistory = false,
            isLocalGuest = true
        )
        return installationId
    }

    @Synchronized
    fun applyCustomServer(configuration: CloudServiceConfiguration) {
        val customOrigin = requireNotNull(configuration.customOrigin) {
            "Custom server configuration must include the original origin."
        }
        metadataPreferences.edit(commit = true) {
            putString(customOriginKey, customOrigin)
        }
        val updatedConfiguration = loadServerConfiguration()
        if (serverConfigurationState.value != updatedConfiguration) firstCardAdditionIdentityRevision++
        serverConfigurationState.value = updatedConfiguration
        bindReviewTiming(currentCloudSettings())
    }

    @Synchronized
    fun resetToOfficialServer() {
        metadataPreferences.edit(commit = true) {
            remove(customOriginKey)
        }
        val configuration = loadServerConfiguration()
        if (serverConfigurationState.value != configuration) firstCardAdditionIdentityRevision++
        serverConfigurationState.value = configuration
        bindReviewTiming(currentCloudSettings())
    }

    private fun loadServerConfiguration(): CloudServiceConfiguration {
        val customOrigin = metadataPreferences.getString(customOriginKey, null)
        return if (customOrigin == null) {
            makeOfficialCloudServiceConfiguration()
        } else {
            makeCustomCloudServiceConfiguration(customOrigin = customOrigin)
        }
    }

    private fun createInstallationId(): String {
        // The first generated installation id survives user and workspace switches.
        val installationId = UUID.randomUUID().toString()
        metadataPreferences.edit(commit = true) {
            putString(installationIdKey, installationId)
        }
        return installationId
    }

    internal suspend fun requirePersistedCloudSettings(): CloudSettings {
        val settings = currentCloudSettings()
        check(database.appLocalSettingsDao().loadSettings()?.toCloudSettings() == settings) {
            "The local account or installation changed. Restart the app before continuing."
        }
        return settings
    }

    private fun currentCloudSettingsEntity(): AppLocalSettingsEntity {
        val currentSettings = cloudSettingsState.value
        return AppLocalSettingsEntity(
            settingsId = 1,
            installationId = currentSettings.installationId,
            cloudState = currentSettings.cloudState.name,
            linkedUserId = currentSettings.linkedUserId,
            linkedWorkspaceId = currentSettings.linkedWorkspaceId,
            linkedEmail = currentSettings.linkedEmail,
            activeWorkspaceId = currentSettings.activeWorkspaceId,
            updatedAtMillis = currentSettings.updatedAtMillis
        )
    }

    private suspend fun loadPersistedCloudSettingsEntity(): AppLocalSettingsEntity {
        val storedSettings = database.appLocalSettingsDao().loadSettings()
        if (storedSettings != null) {
            return storedSettings
        }

        val migratedSettings = migrateLegacyCloudSettings()
        database.appLocalSettingsDao().insertSettings(migratedSettings)
        return migratedSettings
    }

    private suspend fun migrateLegacyCloudSettings(): AppLocalSettingsEntity {
        val installationId = metadataPreferences.getString(installationIdKey, null) ?: createInstallationId()
        val activeWorkspaceId = metadataPreferences.getString(activeWorkspaceIdKey, null)
            ?: database.workspaceDao().loadAnyWorkspace()?.workspaceId
        return AppLocalSettingsEntity(
            settingsId = 1,
            installationId = installationId,
            cloudState = metadataPreferences.getString(cloudStateKey, CloudAccountState.DISCONNECTED.name)
                ?: CloudAccountState.DISCONNECTED.name,
            linkedUserId = metadataPreferences.getString(linkedUserIdKey, null),
            linkedWorkspaceId = metadataPreferences.getString(linkedWorkspaceIdKey, null),
            linkedEmail = metadataPreferences.getString(linkedEmailKey, null),
            activeWorkspaceId = activeWorkspaceId,
            updatedAtMillis = metadataPreferences.getLong(updatedAtMillisKey, 0L)
        )
    }

    private fun loadLegacyCloudSettingsEntity(): AppLocalSettingsEntity {
        val installationId = metadataPreferences.getString(installationIdKey, null) ?: createInstallationId()
        return AppLocalSettingsEntity(
            settingsId = 1,
            installationId = installationId,
            cloudState = metadataPreferences.getString(cloudStateKey, CloudAccountState.DISCONNECTED.name)
                ?: CloudAccountState.DISCONNECTED.name,
            linkedUserId = metadataPreferences.getString(linkedUserIdKey, null),
            linkedWorkspaceId = metadataPreferences.getString(linkedWorkspaceIdKey, null),
            linkedEmail = metadataPreferences.getString(linkedEmailKey, null),
            activeWorkspaceId = metadataPreferences.getString(activeWorkspaceIdKey, null),
            updatedAtMillis = metadataPreferences.getLong(updatedAtMillisKey, 0L)
        )
    }

    @Synchronized
    private fun persistInMemoryCloudSettings(settings: AppLocalSettingsEntity): CloudSettings {
        mirrorLegacyCloudSettings(settings)
        val cloudSettings = settings.toCloudSettings()
        val previous = cloudSettingsState.value
        if (previous.installationId != cloudSettings.installationId ||
            previous.cloudState != cloudSettings.cloudState || previous.linkedUserId != cloudSettings.linkedUserId
        ) firstCardAdditionIdentityRevision++
        bindReviewTiming(cloudSettings)
        cloudSettingsState.value = cloudSettings
        return cloudSettings
    }

    private fun mirrorLegacyCloudSettings(settings: AppLocalSettingsEntity) {
        metadataPreferences.edit(commit = true) {
            putString(installationIdKey, settings.installationId)
            putString(cloudStateKey, settings.cloudState)
            putString(linkedUserIdKey, settings.linkedUserId)
            putString(linkedWorkspaceIdKey, settings.linkedWorkspaceId)
            putString(linkedEmailKey, settings.linkedEmail)
            putString(activeWorkspaceIdKey, settings.activeWorkspaceId)
            putLong(updatedAtMillisKey, settings.updatedAtMillis)
        }
    }
}

private fun CloudCredentialSecrets.storedCredentialsOrNull(): StoredCloudCredentials? {
    val refreshToken = refreshToken ?: return null
    val idToken = idToken ?: return null
    val expiresAtMillis = idTokenExpiresAtMillis?.takeIf { it > 0L } ?: return null
    return StoredCloudCredentials(refreshToken, idToken, expiresAtMillis)
}

private fun AppLocalSettingsEntity.toCloudSettings(): CloudSettings {
    return CloudSettings(
        installationId = installationId,
        cloudState = CloudAccountState.valueOf(cloudState),
        linkedUserId = linkedUserId,
        linkedWorkspaceId = linkedWorkspaceId,
        linkedEmail = linkedEmail,
        activeWorkspaceId = activeWorkspaceId,
        updatedAtMillis = updatedAtMillis
    )
}

internal fun JSONObject.getNullableString(key: String): String? {
    return if (isNull(key)) {
        null
    } else {
        getString(key)
    }
}
