package com.flashcardsopensourceapp.data.local.cloud

import android.content.Context
import android.content.SharedPreferences
import android.database.sqlite.SQLiteException
import android.util.Log
import androidx.core.content.edit
import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.AppLocalSettingsEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardAdditionGuideRefreshEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardAdditionGuideSettingsAttempt
import com.flashcardsopensourceapp.data.local.cloud.sync.LocalOutboxWriteGate
import com.flashcardsopensourceapp.data.local.cloud.sync.LocalOutboxWritesBlockedException
import com.flashcardsopensourceapp.data.local.cloud.sync.guideCreateRows
import com.flashcardsopensourceapp.data.local.cloud.wire.putNullableString
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudBoolean
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudInt
import com.flashcardsopensourceapp.data.local.cloud.wire.requireCloudString
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceAttempt
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfigurationMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkContext
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.makeCustomCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.makeOfficialCloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteGateway
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferencesUpdate
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.FirstCardAdditionReset
import com.flashcardsopensourceapp.data.local.model.sync.SavedAppLocale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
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
private const val savedAppLocaleUserIdKey: String = "saved-app-locale-user-id"
private const val savedAppLocaleKey: String = "saved-app-locale"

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

internal fun AccountPreferences.cardAdditionGuidePreference(): CardAdditionGuidePreference =
    CardAdditionGuidePreference(firstCardAdditionOnboardingCompleted, firstCardAdditionOnboardingReset)

class CloudPreferencesStore(
    context: Context,
    private val database: AppDatabase,
    private val appScope: CoroutineScope?
) {
    constructor(context: Context, database: AppDatabase) : this(context, database, null)

    private val metadataPreferences: SharedPreferences =
        context.getSharedPreferences(cloudMetadataPreferencesName, Context.MODE_PRIVATE)
    private val credentialStore = CloudCredentialStore(context = context)
    internal val socialAuthStore = CloudSocialAuthStore(credentialStore = credentialStore)
    internal val accountMethodStore = CloudAccountMethodStore(credentialStore)
    private val pendingGuestUpgradeStore = CloudPendingGuestUpgradeStore(
        credentialStore = credentialStore,
        socialAuthStore = socialAuthStore
    )

    private val cloudSettingsState = MutableStateFlow(loadLegacyCloudSettingsEntity().toCloudSettings())
    private val accountPreferencesStore = CloudAccountPreferencesStore(metadataPreferences = metadataPreferences)
    private val firstCardAdditionReadGate = Mutex()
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
    private val cloudCredentialRecoveryStateJson = MutableStateFlow(loadCloudCredentialRecoveryStateJsonFromPreferences())
    private val firstReviewOnboardingDeliveryGate = Mutex()
    private val localOutboxWriteGate = LocalOutboxWriteGate(hasPendingGuestUpgrade = {
        withContext(Dispatchers.IO) {
            loadPendingGuestUpgrade()?.let { it.boundCloudLink == null } == true
        }
    })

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

    private val observedAccountPreferences = combine(
        firstCardAdditionStore.observe(),
        cardAdditionEvidence,
        cloudSettingsState,
        serverConfigurationState
    ) { onboarding, (pendingAdditions, refreshes), settings, server ->
        val owner = firstCardAdditionOwner(settings, server.apiBaseUrl, onboarding.owner)
        val debt = refreshes.firstOrNull { it.accountKey == "$owner:installation:${settings.installationId}" }
        onboarding.takeIf { it.owner == owner }?.completionWithPendingAdditions(pendingAdditions, debt?.latestAdditionAt)
    }.combine(accountPreferencesStore.observeAccountPreferences()) { completed, preferences ->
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

    fun loadCloudCredentialRecoveryState(): CloudCredentialRecoveryState? {
        return decodeCloudCredentialRecoveryStateFromRawValue(rawValue = cloudCredentialRecoveryStateJson.value)
    }

    @Synchronized
    fun saveCloudCredentialRecoveryState(recoveryState: CloudCredentialRecoveryState) {
        val rawValue = encodeCloudCredentialRecoveryState(recoveryState = recoveryState).toString()
        metadataPreferences.edit(commit = true) {
            putString(
                cloudCredentialRecoveryStateKey,
                rawValue
            )
        }
        if (cloudCredentialRecoveryStateJson.value != rawValue) firstCardAdditionIdentityRevision++
        cloudCredentialRecoveryStateJson.value = rawValue
    }

    @Synchronized
    fun clearCloudCredentialRecoveryState() {
        metadataPreferences.edit(commit = true) {
            remove(cloudCredentialRecoveryStateKey)
        }
        if (cloudCredentialRecoveryStateJson.value != null) firstCardAdditionIdentityRevision++
        cloudCredentialRecoveryStateJson.value = null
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

    fun clearCredentials() {
        credentialStore.clear()
        pendingGuestUpgradeStore.onCredentialsCleared()
    }

    fun clearCredentialsRetainingSignInHint() {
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

    internal suspend fun <T> withFirstCardAdditionRead(
        account: FirstCardAdditionAccount?,
        block: suspend (FirstCardAdditionRead?) -> T
    ): T = if (account == null) {
        block(null)
    } else {
        firstCardAdditionReadGate.withLock {
            val read = beginFirstCardAdditionRead(account)?.let {
                it.copy(refresh = loadFirstCardAdditionRefresh(account), owedRefresh = owedFirstCardAdditionRefresh(account))
            }
            block(read)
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

    internal suspend fun saveVerifiedAccountPreferences(read: FirstCardAdditionRead?, snapshot: CloudAccountSnapshot) {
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
        saveAccountPreferences(snapshot.preferences)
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
                    val revision = withFirstCardAdditionRead(account) { read ->
                        val candidate = read?.let { it.refresh?.revision to it.owedRefresh }
                        if (read == null || candidate == (null to null) || candidate == lastRevision) {
                            return@withFirstCardAdditionRead null
                        }
                        val snapshot = fetchAccount()
                        check(snapshot.userId == account.userId) { "Cloud account changed while refreshing the first card addition setting." }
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

    fun saveAccountPreferences(preferences: AccountPreferences) {
        accountPreferencesStore.saveAccountPreferences(preferences = preferences)
    }

    fun savePushedAccountPreferences(preferences: AccountPreferences) {
        accountPreferencesStore.savePushedAccountPreferences(preferences = preferences)
    }

    fun saveProductAnalyticsEnabledPendingPush(enabled: Boolean) {
        accountPreferencesStore.saveProductAnalyticsEnabledPendingPush(enabled = enabled)
    }

    fun isProductAnalyticsEnabledPendingPush(): Boolean {
        return accountPreferencesStore.isProductAnalyticsEnabledPendingPush()
    }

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
        firstCardAdditionIdentityRevision++
        firstCardAdditionStore.clear()
        accountPreferencesStore.clearAccountPreferences()
        if (currentCloudSettings().cloudState == CloudAccountState.DISCONNECTED) {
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

    internal fun shouldPauseGuestNetwork(): Boolean {
        val preparation = loadGuestUpgradePreparation()
        return if (preparation != null) preparation.account?.mode != CloudGuestUpgradeMode.MERGE_REQUIRED
        else loadPendingGuestUpgrade()?.boundCloudLink != null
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

    internal suspend fun <Result> runWithLocalOutboxMutationAllowed(block: suspend () -> Result): Result {
        return localOutboxWriteGate.runWithLocalOutboxMutationAllowed(block = block)
    }

    internal suspend fun <Result> runWithLocalOutboxWritesAllowed(block: suspend () -> Result): Result {
        return localOutboxWriteGate.runWithLocalOutboxWritesAllowed(block = block)
    }

    internal fun requireCardMaintenanceRefreshComplete(workspaceId: String) {
        val attempt = loadCardMaintenanceAttempt(workspaceId = workspaceId)
        if (attempt != null && !attempt.isRefreshComplete) {
            throw LocalOutboxWritesBlockedException(
                "Sync workspace '$workspaceId' to finish applying card maintenance before making changes."
            )
        }
    }

    internal fun loadCardMaintenanceAttempt(workspaceId: String): CloudCardMaintenanceAttempt? {
        return readCardMaintenanceAttempt(key = cardMaintenanceAttemptKey(workspaceId = workspaceId))
    }

    internal fun observeCardMaintenanceAttempt(workspaceId: String): Flow<CloudCardMaintenanceAttempt?> {
        val key = cardMaintenanceAttemptKey(workspaceId = workspaceId)
        return callbackFlow {
            val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, changedKey ->
                if (changedKey == null || changedKey == key) trySend(Unit)
            }
            metadataPreferences.registerOnSharedPreferenceChangeListener(listener)
            trySend(Unit)
            awaitClose {
                metadataPreferences.unregisterOnSharedPreferenceChangeListener(listener)
            }
        }.map { readCardMaintenanceAttempt(key = key) }
    }

    private fun readCardMaintenanceAttempt(key: String): CloudCardMaintenanceAttempt? {
        val value = metadataPreferences.getString(key, null) ?: return null
        val attempt = JSONObject(value)
        return CloudCardMaintenanceAttempt(
            attemptId = attempt.requireCloudString("attemptId", "cardMaintenanceAttempt.attemptId"),
            previewFingerprint = attempt.requireCloudString("previewFingerprint", "cardMaintenanceAttempt.previewFingerprint"),
            affectedCardsCount = if (attempt.has("affectedCardsCount")) {
                attempt.requireCloudInt("affectedCardsCount", "cardMaintenanceAttempt.affectedCardsCount")
            } else {
                null
            },
            isRefreshComplete = attempt.requireCloudBoolean("isRefreshComplete", "cardMaintenanceAttempt.isRefreshComplete")
        )
    }

    internal suspend fun saveCardMaintenanceAttempt(workspaceId: String, attempt: CloudCardMaintenanceAttempt) {
        val key = cardMaintenanceAttemptKey(workspaceId = workspaceId)
        val value = JSONObject()
            .put("attemptId", attempt.attemptId)
            .put("previewFingerprint", attempt.previewFingerprint)
            .put("affectedCardsCount", attempt.affectedCardsCount)
            .put("isRefreshComplete", attempt.isRefreshComplete)
            .toString()
        withContext(Dispatchers.IO) {
            check(metadataPreferences.edit().putString(key, value).commit()) {
                "Could not persist the card maintenance attempt for workspace '$workspaceId'."
            }
        }
    }

    internal suspend fun clearCardMaintenanceAttempt(workspaceId: String) {
        val key = cardMaintenanceAttemptKey(workspaceId = workspaceId)
        if (metadataPreferences.contains(key)) {
            withContext(Dispatchers.IO) {
                check(metadataPreferences.edit().remove(key).commit()) {
                    "Could not clear the card maintenance attempt for workspace '$workspaceId'."
                }
            }
        }
    }

    private fun cardMaintenanceAttemptKey(workspaceId: String): String {
        return "card-maintenance-attempt:${currentServerConfiguration().apiBaseUrl}:$workspaceId"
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

    internal suspend fun <Result> commitLinkedWorkspaceSelection(
        accountSnapshot: CloudAccountSnapshot,
        workspaceId: String,
        updateLocalWorkspaceInTransaction: suspend (CloudSettings) -> Result
    ): Result {
        val (currentSettings, updatedSettings, result) = database.withTransaction {
            val current = database.appLocalSettingsDao().loadSettings() ?: currentCloudSettingsEntity()
            check(current.cloudState == CloudAccountState.LINKED.name && current.linkedUserId == accountSnapshot.userId) {
                "Committing a workspace selection requires the current linked account."
            }
            val result = updateLocalWorkspaceInTransaction(current.toCloudSettings())
            val updated = current.copy(
                linkedWorkspaceId = workspaceId,
                linkedEmail = accountSnapshot.email,
                activeWorkspaceId = workspaceId,
                updatedAtMillis = System.currentTimeMillis()
            )
            database.appLocalSettingsDao().insertSettings(updated)
            Triple(current, updated, result)
        }
        publishUpdatedCloudSettings(currentSettings, updatedSettings)
        return result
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
        metadataPreferences.edit(commit = true) {
            putString(accountDeletionStatusKey, accountDeletionStatusInProgress)
            remove(accountDeletionFailureMessageKey)
            remove(accountDeletionFailureReportIdKey)
        }
        accountDeletionState.value = AccountDeletionState.InProgress
    }

    fun markAccountDeletionFailed(message: String) {
        val reportId = nextAccountDeletionFailureReportId()
        metadataPreferences.edit(commit = true) {
            putString(accountDeletionStatusKey, accountDeletionStatusFailed)
            putString(accountDeletionFailureMessageKey, message)
            putString(accountDeletionFailureReportIdKey, reportId)
        }
        accountDeletionState.value = AccountDeletionState.Failed(
            message = message,
            technicalDetailsReportId = reportId
        )
    }

    fun clearAccountDeletionState() {
        metadataPreferences.edit(commit = true) {
            putString(accountDeletionStatusKey, accountDeletionStatusHidden)
            remove(accountDeletionFailureMessageKey)
            remove(accountDeletionFailureReportIdKey)
        }
        accountDeletionState.value = AccountDeletionState.Hidden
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
    }

    @Synchronized
    fun resetToOfficialServer() {
        metadataPreferences.edit(commit = true) {
            remove(customOriginKey)
        }
        val configuration = loadServerConfiguration()
        if (serverConfigurationState.value != configuration) firstCardAdditionIdentityRevision++
        serverConfigurationState.value = configuration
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
        return when (metadataPreferences.getString(accountDeletionStatusKey, accountDeletionStatusHidden)) {
            accountDeletionStatusInProgress -> AccountDeletionState.InProgress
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
private const val accountDeletionStatusFailed: String = "failed"
