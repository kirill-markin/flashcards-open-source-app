package com.flashcardsopensourceapp.data.local.cloud

import android.content.SharedPreferences
import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardAdditionGuideRefreshEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardAdditionGuideSettingsAttempt
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.model.sync.FirstCardAdditionReset
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

private const val ownerKey = "first-card-addition-owner"
private const val localGuestOwnerKey = "first-card-addition-local-guest-owner"
private const val completedKey = "first-card-addition-completed"
private const val resetAtKey = "first-card-addition-reset-at-iso"
private const val legacyResetAtMillisKey = "first-card-addition-reset-at"
private const val offlineIntentCompletedKey = "first-card-addition-offline-intent-completed"
private const val offlineIntentResetAtKey = "first-card-addition-offline-intent-reset-at"
private const val initializedKey = "first-card-addition-initialized"
internal const val outboxCardAdditionOwnerKey = "_localCardAdditionOwner"

data class OfflineCardAdditionGuideIntent(val completed: Boolean, val resetAt: Instant?)

data class CardAdditionGuidePreference(val completed: Boolean?, val reset: FirstCardAdditionReset?)

internal data class FirstCardAdditionState(
    val owner: String?,
    val localGuestOwner: String?,
    val completed: Boolean?,
    val resetAt: Instant?,
    val offlineIntent: OfflineCardAdditionGuideIntent?
) {
    fun ownsAddition(additionOwner: String?): Boolean =
        additionOwner != null && (additionOwner == owner || additionOwner == localGuestOwner)

    fun completionWithPendingAdditions(entries: List<OutboxEntryEntity>, latestAcknowledgedAddition: String?): Boolean? {
        val cutoff = resetAt ?: Instant.MIN
        if (completed == true || latestAcknowledgedAddition?.let(Instant::parse)?.isAfter(cutoff) == true) return true
        return if (entries.any { entry ->
            val payload = JSONObject(entry.payloadJson)
            ownsAddition(payload.optString(outboxCardAdditionOwnerKey)) &&
                Instant.parse(payload.getString("createdAt")).isAfter(cutoff)
        }) true else completed
    }
}

internal class FirstCardAdditionOnboardingStore(private val preferences: SharedPreferences) {
    private val savedCompleted = if (preferences.contains(completedKey)) preferences.getBoolean(completedKey, false) else null
    private val savedResetAt = preferences.getString(resetAtKey, null)?.let(Instant::parse)
        ?: preferences.getLong(legacyResetAtMillisKey, Long.MIN_VALUE).takeUnless { it == Long.MIN_VALUE }?.let(Instant::ofEpochMilli)
    private val state = MutableStateFlow(
        FirstCardAdditionState(
            owner = preferences.getString(ownerKey, null),
            localGuestOwner = preferences.getString(localGuestOwnerKey, null),
            completed = savedCompleted,
            resetAt = savedResetAt,
            offlineIntent = if (preferences.contains(offlineIntentCompletedKey)) {
                OfflineCardAdditionGuideIntent(
                    preferences.getBoolean(offlineIntentCompletedKey, false),
                    preferences.getString(offlineIntentResetAtKey, null)?.let(Instant::parse)
                )
            } else if (preferences.getString(ownerKey, null)?.contains(":installation:") == true &&
                (savedCompleted == true || savedResetAt != null)
            ) {
                OfflineCardAdditionGuideIntent(savedCompleted == true, savedResetAt)
            } else null
        )
    )

    fun current(): FirstCardAdditionState = state.value

    fun observe(): StateFlow<FirstCardAdditionState> = state.asStateFlow()

    @Synchronized
    fun bind(owner: String, isLocalGuest: Boolean, hasExistingWorkspace: Boolean, adoptedLocalGuestOwner: String?) {
        val previous = state.value
        if (previous.owner == owner) return
        val adoptedGuest = previous.takeIf { adoptedLocalGuestOwner != null && it.owner == adoptedLocalGuestOwner }
        val grandfathered = isLocalGuest && hasExistingWorkspace && !preferences.getBoolean(initializedKey, false)
        save(FirstCardAdditionState(
            owner = owner,
            localGuestOwner = adoptedGuest?.owner,
            completed = when {
                grandfathered -> true
                isLocalGuest -> false
                else -> adoptedGuest?.completed
            },
            resetAt = adoptedGuest?.resetAt,
            offlineIntent = if (grandfathered) OfflineCardAdditionGuideIntent(true, null) else adoptedGuest?.offlineIntent
        ))
    }

    @Synchronized
    fun publishAccountPreference(owner: String, preference: CardAdditionGuidePreference) {
        val previous = state.value
        if (previous.owner != owner || previous.offlineIntent != null) return
        val updated = previous.withPreference(preference)
        if (updated != previous) save(updated)
    }

    @Synchronized
    fun finishGuestInitialization(owner: String, intent: OfflineCardAdditionGuideIntent, preference: CardAdditionGuidePreference) {
        val previous = state.value
        if (previous.owner == owner && previous.offlineIntent == intent) {
            save(previous.withPreference(preference).copy(offlineIntent = null))
        }
    }

    @Synchronized
    fun setOfflineExplicitly(owner: String, completed: Boolean, nowMillis: Long) {
        val previous = state.value
        check(previous.owner == owner) { "Account changed before the first card addition setting could be saved." }
        val resetAt = if (completed) previous.resetAt else Instant.ofEpochMilli(nowMillis)
        save(previous.copy(
            completed = completed, resetAt = resetAt, offlineIntent = OfflineCardAdditionGuideIntent(completed, resetAt)
        ))
    }

    @Synchronized
    fun clear() {
        save(FirstCardAdditionState(null, null, null, null, null))
    }

    private fun save(value: FirstCardAdditionState) {
        val editor = preferences.edit()
            .putString(ownerKey, value.owner)
            .putString(localGuestOwnerKey, value.localGuestOwner)
            .putString(resetAtKey, value.resetAt?.toString())
            .remove(legacyResetAtMillisKey)
            .putString(offlineIntentResetAtKey, value.offlineIntent?.resetAt?.toString())
            .putBoolean(initializedKey, true)
        if (value.completed == null) editor.remove(completedKey) else editor.putBoolean(completedKey, value.completed)
        if (value.offlineIntent == null) editor.remove(offlineIntentCompletedKey)
        else editor.putBoolean(offlineIntentCompletedKey, value.offlineIntent.completed)
        check(editor.commit()) { "Could not persist the first card addition preference on this device." }
        state.value = value
    }
}

private fun FirstCardAdditionState.withPreference(preference: CardAdditionGuidePreference): FirstCardAdditionState =
    copy(
        completed = preference.completed ?: completed,
        resetAt = if (preference.reset != null) preference.reset.at else resetAt
    )

internal fun CardAdditionGuideSettingsAttempt.isReconciledBy(preference: CardAdditionGuidePreference): Boolean {
    val cutoff = preference.reset?.at
    val previous = previousCutoff?.let(Instant::parse)
    if (preference.reset != null && cutoff != previous) return true
    if (completed) return preference.completed == true
    return preference.reset == null && preference.completed == false && previousCompleted == true
}

internal suspend fun AppDatabase.recordCardAdditionGuideRefresh(
    accountKey: String,
    additionAt: Instant?,
    settingsAttempt: CardAdditionGuideSettingsAttempt?
): String = withTransaction {
    val dao = outboxDao()
    val previous = dao.loadCardAdditionGuideRefresh(accountKey)
    val existingAdditionAt = previous?.latestAdditionAt?.let(Instant::parse)
    val revision = UUID.randomUUID().toString()
    dao.saveCardAdditionGuideRefresh(CardAdditionGuideRefreshEntity(
        accountKey = accountKey,
        revision = revision,
        latestAdditionAt = listOfNotNull(existingAdditionAt, additionAt).maxOrNull()?.toString(),
        settingsAttempt = settingsAttempt ?: previous?.settingsAttempt
    ))
    revision
}
