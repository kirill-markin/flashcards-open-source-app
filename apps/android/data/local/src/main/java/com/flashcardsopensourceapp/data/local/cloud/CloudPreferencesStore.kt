package com.flashcardsopensourceapp.data.local.cloud

import android.content.Context
import android.content.SharedPreferences
import android.database.sqlite.SQLiteException
import android.util.Log
import androidx.core.content.edit
import androidx.room.withTransaction
import com.flashcardsopensourceapp.core.observability.analytics.ProductAnalyticsRevocation
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.AppLocalSettingsEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardAdditionGuideRefreshEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardAdditionGuideSettingsAttempt
import com.flashcardsopensourceapp.data.local.cloud.sync.LocalOutboxWriteGate
import com.flashcardsopensourceapp.data.local.cloud.sync.ReviewSyncScope
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.cloud.sync.guideCreateRows
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableString
import com.flashcardsopensourceapp.data.local.model.ai.StoredGuestAiSession
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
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
import org.json.JSONException
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

private const val cloudMetadataPreferencesName: String = "flashcards-cloud-metadata"
private const val installationIdKey: String = "installation-id"
private const val cloudStateKey: String = "cloud-state"
private const val linkedUserIdKey: String = "linked-user-id"
private const val linkedWorkspaceIdKey: String = "linked-workspace-id"
private const val linkedEmailKey: String = "linked-email"
private const val activeWorkspaceIdKey: String = "active-workspace-id"
private const val updatedAtMillisKey: String = "updated-at-millis"
private const val accountDeletionStatusKey: String = "account-deletion-status"
private const val accountDeletionFailureMessageKey: String = "account-deletion-failure-message"
private const val accountDeletionFailureReportIdKey: String = "account-deletion-failure-report-id"
private const val customOriginKey: String = "custom-origin"
private const val owedCardAdditionRefreshKey = "first-card-addition-owed-refresh"
private const val cloudCredentialRecoveryStateKey: String = "cloud-credential-recovery-state"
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

private data class RefreshedLinkCredentials(
    val configuration: CloudServiceConfiguration,
    val installationId: String,
    val userId: String,
    val linkContextCredentials: StoredCloudCredentials,
    val refreshedCredentials: StoredCloudCredentials
)

@Serializable
internal data class DeletedAccountDisconnection(
    val apiBaseUrl: String,
    val installationId: String,
    val userId: String,
    val workspaceId: String?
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
    private val accountDeletionState = MutableStateFlow(loadAccountDeletionState())
    private val serverConfigurationState = MutableStateFlow(loadServerConfiguration())
    internal val cardMaintenanceAttemptStore = CloudCardMaintenanceAttemptStore(
        metadataPreferences = metadataPreferences,
        currentApiBaseUrl = { currentServerConfiguration().apiBaseUrl }
    )
    private val cloudCredentialRecoveryStateJson = MutableStateFlow(loadCloudCredentialRecoveryStateJsonFromPreferences())
    private val firstReviewOnboardingDeliveryGate = Mutex()
    private val reviewTimingWriteGate = Mutex()
    private val submittingReviewTiming = MutableStateFlow<List<ReviewTimingEdit>>(emptyList())
    private val localOutboxWriteGate = LocalOutboxWriteGate(hasPendingGuestUpgrade = {
        withContext(Dispatchers.IO) {
            loadPendingGuestUpgrade()?.let { it.boundCloudLink == null } == true
        }
    })

    init {
        bindReviewTiming(currentCloudSettings())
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
        return accountDeletionState.asStateFlow()
    }

    fun observeCloudCredentialRecoveryState(): Flow<CloudCredentialRecoveryState?> {
        return cloudCredentialRecoveryStateJson.map { rawValue ->
            decodeCloudCredentialRecoveryStateFromRawValue(rawValue = rawValue)
        }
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
        return accountDeletionState.value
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
        return decodeCloudCredentialRecoveryStateFromRawValue(rawValue = cloudCredentialRecoveryStateJson.value)
    }

    @Synchronized
    fun saveCloudCredentialRecoveryState(recoveryState: CloudCredentialRecoveryState) {
        val rawValue = encodeCloudCredentialRecoveryState(recoveryState = recoveryState).toString()
        check(metadataPreferences.edit().putString(cloudCredentialRecoveryStateKey, rawValue).commit()) {
            "Could not save credential recovery before disconnecting the account."
        }
        if (cloudCredentialRecoveryStateJson.value != rawValue) firstCardAdditionIdentityRevision++
        cloudCredentialRecoveryStateJson.value = rawValue
    }

    @Synchronized
    fun clearCloudCredentialRecoveryState() {
        metadataPreferences.edit(commit = true) {
            remove(cloudCredentialRecoveryStateKey)
        }
        if (cloudCredentialRecoveryStateJson.value != null) {
            firstCardAdditionIdentityRevision++
            cloudCredentialRecoveryStateJson.value = null
            bindReviewTiming(currentCloudSettings())
        }
    }

    fun loadCredentials(): StoredCloudCredentials? {
        val secrets = credentialStore.load()
        val refreshToken = secrets.refreshToken ?: return null
        val idToken = secrets.idToken ?: return null
        val idTokenExpiresAtMillis = secrets.idTokenExpiresAtMillis ?: return null
        if (idTokenExpiresAtMillis <= 0L) {
            return null
        }

        return StoredCloudCredentials(
            refreshToken = refreshToken,
            idToken = idToken,
            idTokenExpiresAtMillis = idTokenExpiresAtMillis
        )
    }

    fun saveCredentials(credentials: StoredCloudCredentials) {
        credentialStore.update { secrets ->
            secrets.copy(
                refreshToken = credentials.refreshToken,
                idToken = credentials.idToken,
                idTokenExpiresAtMillis = credentials.idTokenExpiresAtMillis
            )
        }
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

    fun clearCredentials() {
        credentialStore.clear()
        refreshedLinkCredentials = null
        pendingGuestUpgradeStore.onCredentialsCleared()
    }

    fun clearCredentialsRetainingSignInHint() {
        refreshedLinkCredentials = null
        credentialStore.update { secrets ->
            secrets.copy(refreshToken = null, idToken = null, idTokenExpiresAtMillis = null,
                pendingGuestUpgrade = null, pendingSocialSignIn = null, pendingEmailSignIn = null, pendingAccountMethod = null)
        }
        pendingGuestUpgradeStore.onCredentialsCleared()
    }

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
                        theme = null,
                        followSystemAppearance = null,
                        reviewReactionAnimationsEnabled = null,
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
        if (hasConfirmedAccountDeletion()) return
        saveAccountDeletionStatus(
            accountDeletionStatusInProgress, AccountDeletionState.InProgress,
            "Could not save the account deletion request. Try again."
        )
    }

    private fun storedAccountDeletionStatus(): String? = synchronized(cloudMetadataWriteLock) {
        metadataPreferences.getString(accountDeletionStatusKey, null)
    }

    internal fun hasConfirmedAccountDeletion(): Boolean = storedAccountDeletionStatus() == accountDeletionStatusConfirmed

    // A passive 410 can interrupt cleanup between Room and the two credential stores. It must never
    // become a request to delete an account or wipe the shared workspace.
    internal fun pendingDeletedAccountDisconnection(): DeletedAccountDisconnection? {
        val status = storedAccountDeletionStatus() ?: return null
        if (!status.startsWith(accountDisconnectionPrefix)) return null
        return Json.decodeFromString<DeletedAccountDisconnection>(status.removePrefix(accountDisconnectionPrefix))
    }

    internal fun markDeletedAccountDisconnection(owner: DeletedAccountDisconnection) {
        check(currentAccountDeletionState() == AccountDeletionState.Hidden)
        val status = accountDisconnectionPrefix + Json.encodeToString(owner)
        saveAccountDeletionStatus(
            status, AccountDeletionState.Hidden, "Could not save the deleted account before disconnecting it."
        )
    }

    internal fun markAccountDeletionConfirmed() {
        saveAccountDeletionStatus(
            accountDeletionStatusConfirmed, AccountDeletionState.InProgress,
            "Could not save confirmation of account deletion. Retry to finish clearing local data."
        )
    }

    fun markAccountDeletionFailed(message: String) {
        saveAccountDeletionStatus(
            accountDeletionStatusFailed, AccountDeletionState.Failed(message, nextAccountDeletionFailureReportId()),
            "Could not save the account deletion failure. $message"
        )
    }

    fun clearAccountDeletionState() {
        saveAccountDeletionStatus(
            accountDeletionStatusHidden, AccountDeletionState.Hidden, "Could not finish saving the account deletion status."
        )
    }

    private fun saveAccountDeletionStatus(status: String, state: AccountDeletionState, failureMessage: String) {
        synchronized(cloudMetadataWriteLock) {
            val previousStatus = metadataPreferences.getString(accountDeletionStatusKey, null)
            fun persist(value: String?, failure: AccountDeletionState.Failed?): Boolean = metadataPreferences.edit()
                .putString(accountDeletionStatusKey, value)
                .putString(accountDeletionFailureMessageKey, failure?.message)
                .putString(accountDeletionFailureReportIdKey, failure?.technicalDetailsReportId)
                .commit()

            if (!persist(status, state as? AccountDeletionState.Failed)) {
                // A failed commit still changes the in-memory file that the next editor will write.
                check(persist(previousStatus, accountDeletionState.value as? AccountDeletionState.Failed)) {
                    "$failureMessage Could not restore the previous deletion status on disk."
                }
                error(failureMessage)
            }
            accountDeletionState.value = state
        }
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

    private fun loadAccountDeletionState(): AccountDeletionState {
        return when (storedAccountDeletionStatus()) {
            accountDeletionStatusInProgress, accountDeletionStatusConfirmed -> AccountDeletionState.InProgress
            accountDeletionStatusFailed -> {
                val message = metadataPreferences.getString(accountDeletionFailureMessageKey, null)
                    ?: "Account deletion failed."
                AccountDeletionState.Failed(
                    message = message,
                    technicalDetailsReportId = metadataPreferences.getString(
                        accountDeletionFailureReportIdKey,
                        null
                    ) ?: legacyAccountDeletionFailureReportId(message = message)
                )
            }
            else -> AccountDeletionState.Hidden
        }
    }

    private fun nextAccountDeletionFailureReportId(): String {
        return "account-deletion-state-failed:${UUID.randomUUID()}"
    }

    private fun legacyAccountDeletionFailureReportId(message: String): String {
        return "account-deletion-state-failed:legacy:${message.hashCode()}"
    }

    private fun loadCloudCredentialRecoveryStateJsonFromPreferences(): String? {
        return metadataPreferences.getString(cloudCredentialRecoveryStateKey, null)
    }

    private fun decodeCloudCredentialRecoveryStateFromRawValue(rawValue: String?): CloudCredentialRecoveryState? {
        rawValue ?: return null
        return try {
            decodeCloudCredentialRecoveryState(jsonObject = JSONObject(rawValue))
        } catch (error: JSONException) {
            invalidStoredCloudCredentialRecoveryState()
        } catch (error: IllegalArgumentException) {
            invalidStoredCloudCredentialRecoveryState()
        } catch (error: IllegalStateException) {
            invalidStoredCloudCredentialRecoveryState()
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

private fun encodeCloudCredentialRecoveryState(recoveryState: CloudCredentialRecoveryState): JSONObject {
    return JSONObject()
        .put("reason", recoveryState.reason.name)
        .put("previousCloudState", recoveryState.previousCloudState.name)
        .put("installationId", recoveryState.installationId)
        .putNullableString(key = "linkedUserId", value = recoveryState.linkedUserId)
        .putNullableString(key = "linkedWorkspaceId", value = recoveryState.linkedWorkspaceId)
        .putNullableString(key = "activeWorkspaceId", value = recoveryState.activeWorkspaceId)
        .putNullableString(key = "linkedEmail", value = recoveryState.linkedEmail)
        .put("configurationMode", recoveryState.configurationMode.name)
        .put("apiBaseUrl", recoveryState.apiBaseUrl)
        .put("detectedAtMillis", recoveryState.detectedAtMillis)
}

private fun decodeCloudCredentialRecoveryState(jsonObject: JSONObject): CloudCredentialRecoveryState {
    requireCloudCredentialRecoveryStateKnownKeys(jsonObject = jsonObject)
    return CloudCredentialRecoveryState(
        reason = CloudCredentialRecoveryReason.valueOf(jsonObject.getString("reason")),
        previousCloudState = CloudAccountState.valueOf(jsonObject.getString("previousCloudState")),
        installationId = jsonObject.getString("installationId"),
        linkedUserId = jsonObject.getNullableString(key = "linkedUserId"),
        linkedWorkspaceId = jsonObject.getNullableString(key = "linkedWorkspaceId"),
        activeWorkspaceId = jsonObject.getNullableString(key = "activeWorkspaceId"),
        linkedEmail = jsonObject.getNullableString(key = "linkedEmail"),
        configurationMode = CloudServiceConfigurationMode.valueOf(jsonObject.getString("configurationMode")),
        apiBaseUrl = jsonObject.getString("apiBaseUrl"),
        detectedAtMillis = jsonObject.getLong("detectedAtMillis")
    )
}

private fun requireCloudCredentialRecoveryStateKnownKeys(jsonObject: JSONObject) {
    val expectedKeys = setOf(
        "reason",
        "previousCloudState",
        "installationId",
        "linkedUserId",
        "linkedWorkspaceId",
        "activeWorkspaceId",
        "linkedEmail",
        "configurationMode",
        "apiBaseUrl",
        "detectedAtMillis"
    )
    val actualKeys = jsonObject.keys().asSequence().toSet()
    val unknownKeys = actualKeys - expectedKeys
    require(unknownKeys.isEmpty()) {
        "Cloud credential recovery state contains unknown keys: ${unknownKeys.sorted().joinToString()}."
    }
}

private fun invalidStoredCloudCredentialRecoveryState(): CloudCredentialRecoveryState {
    return CloudCredentialRecoveryState(
        reason = CloudCredentialRecoveryReason.INVALID_STORED_STATE,
        previousCloudState = CloudAccountState.DISCONNECTED,
        installationId = "",
        linkedUserId = null,
        linkedWorkspaceId = null,
        activeWorkspaceId = null,
        linkedEmail = null,
        configurationMode = CloudServiceConfigurationMode.OFFICIAL,
        apiBaseUrl = "",
        detectedAtMillis = System.currentTimeMillis()
    )
}

internal fun JSONObject.getNullableString(key: String): String? {
    return if (isNull(key)) {
        null
    } else {
        getString(key)
    }
}

private const val accountDeletionStatusHidden: String = "hidden"
private const val accountDeletionStatusInProgress: String = "in_progress"
private const val accountDeletionStatusConfirmed: String = "confirmed"
private const val accountDisconnectionPrefix = "disconnect_deleted:"
private const val accountDeletionStatusFailed: String = "failed"
