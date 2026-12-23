package com.flashcardsopensourceapp.data.local.cloud

import android.content.SharedPreferences
import android.util.Log
import androidx.core.content.edit
import com.flashcardsopensourceapp.core.observability.analytics.ProductAnalyticsRevocation
import com.flashcardsopensourceapp.data.local.model.sync.AccentTextColor
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.data.local.model.sync.AccountTheme
import com.flashcardsopensourceapp.data.local.model.sync.ReviewDelay
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingEdit
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingEditor
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingPreferences
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingStatus
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingUpdate
import com.flashcardsopensourceapp.data.local.model.sync.defaultAccentColor
import com.flashcardsopensourceapp.data.local.model.sync.defaultAccountPreferences
import com.flashcardsopensourceapp.data.local.model.sync.defaultReviewTimingPreferences
import com.flashcardsopensourceapp.data.local.model.sync.isProductAnalyticsEnabled
import com.flashcardsopensourceapp.data.local.model.sync.parseAccountTheme
import com.flashcardsopensourceapp.data.local.watch.CompanionAccent
import com.flashcardsopensourceapp.data.local.watch.WatchHandoffSignedInAccount
import com.flashcardsopensourceapp.data.local.watch.WatchStyleReceipt
import com.flashcardsopensourceapp.data.local.watch.defaultCompanionAccent
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.util.UUID

private const val accentColorKey: String = "accent-color"
private const val accentTextColorKey: String = "accent-text-color"
private const val confirmedAccentColorKey = "confirmed-accent-color"
private const val confirmedAccentTextColorKey = "confirmed-accent-text-color"
private val accentReceipts = WatchStyleReceipts("accent-received-at", "phone-accent-received-at")
private const val themeKey: String = "theme"
private const val followSystemAppearanceKey: String = "follow-system-appearance"
private const val reviewReactionAnimationsEnabledKey: String = "review-reaction-animations-enabled"
private const val aiChatSuggestionsEnabledKey: String = "ai-chat-suggestions-enabled"
private const val reviewTimingKey = "review-timing"
private const val productAnalyticsEnabledKey: String = "product-analytics-enabled"
private const val productAnalyticsEnabledPendingPushKey: String = "product-analytics-enabled-pending-push"
private const val productAnalyticsEnabledIsDeviceAnswerKey: String = "product-analytics-enabled-is-device-answer"
private const val productAnalyticsEnabledPushRefusedKey: String = "product-analytics-enabled-push-refused"
private const val productAnalyticsGrantAfterRevocationKey = "product-analytics-grant-after-revocation"

class ProductAnalyticsPreferenceLocalSaveException(message: String) : IllegalStateException(message)

private enum class AnalyticsAnswerSource { DEVICE, ACCOUNT }

@Serializable
internal data class ReviewTimingOrigin(val editor: ReviewTimingEditor, val generation: String)

@Serializable
internal data class PendingTimingValue<T>(
    val revision: String,
    val value: T,
    val origin: ReviewTimingOrigin? = null
)

@Serializable
internal data class CachedReviewTiming(
    val owner: String,
    val confirmed: ReviewTimingPreferences,
    val visibility: PendingTimingValue<Boolean>?,
    val delays: Map<ReviewDelay, PendingTimingValue<Int>>,
    val rejected: ReviewTimingUpdate?
) {
    val pending: ReviewTimingUpdate?
        get() = if (visibility == null && delays.isEmpty()) null else ReviewTimingUpdate(
            visibility?.value, delays.mapValues { it.value.value }
        )

    val current: ReviewTimingPreferences get() = pending?.let(confirmed::applying) ?: confirmed

    fun stage(edit: ReviewTimingEdit, origin: ReviewTimingOrigin?): CachedReviewTiming {
        val changed = edit.update.changesFrom(current) ?: return this
        val revision = UUID.randomUUID().toString()
        return copy(
            visibility = changed.reviewLaterEnabled?.let { PendingTimingValue(revision, it, origin) } ?: visibility,
            delays = delays + changed.delays.mapValues { PendingTimingValue(revision, it.value, origin) },
            rejected = null
        )
    }

    fun acknowledgeRead(before: CachedReviewTiming?, remote: ReviewTimingPreferences): CachedReviewTiming {
        if (before != null && owner != before.owner) return this
        val matched = copy(
            visibility = before?.visibility?.takeIf { it.value == remote.reportedReviewLaterEnabled },
            delays = before?.delays.orEmpty().filter { (delay, edit) -> edit.value == remote.delays[delay] }
        )
        return finish(matchingRevisions(matched), remote)
    }

    // Opt-out can erase origins during a request without changing the edits it acknowledges.
    fun matchingRevisions(sent: CachedReviewTiming): CachedReviewTiming = copy(
        visibility = visibility?.takeIf { it.revision == sent.visibility?.revision },
        delays = delays.filter { (key, edit) -> edit.revision == sent.delays[key]?.revision }
    )

    fun finish(matched: CachedReviewTiming, accepted: ReviewTimingPreferences?): CachedReviewTiming {
        val refusal = if (accepted == null) matched.pending else null
        return copy(
            confirmed = if (accepted == null) confirmed else ReviewTimingPreferences(
                reportedReviewLaterEnabled = accepted.reportedReviewLaterEnabled ?: confirmed.reportedReviewLaterEnabled,
                delays = confirmed.delays + accepted.delays
            ),
            visibility = if (matched.visibility == null) visibility else null,
            delays = delays - matched.delays.keys,
            rejected = refusal ?: rejected
        )
    }
}

internal class CloudAccountPreferencesStore(
    private val metadataPreferences: CloudMetadataPreferences
) {
    private val onboardingStore = FirstReviewOnboardingPreferencesStore(metadataPreferences)
    private var reviewTiming = metadataPreferences.getString(reviewTimingKey, null)?.let {
        Json.decodeFromString<CachedReviewTiming>(it)
    }
    private val accountPreferencesState = MutableStateFlow(metadataPreferences.withWriteLock { loadAccountPreferences() })
    private val confirmedAccentState = MutableStateFlow(metadataPreferences.withWriteLock {
        val preferences = accountPreferencesState.value
        CompanionAccent(
            color = metadataPreferences.getString(confirmedAccentColorKey, null) ?: preferences.accentColor,
            textColor = metadataPreferences.getString(confirmedAccentTextColorKey, null)?.let { AccentTextColor.parse(it) }
                ?: preferences.accentTextColor
        )
    })
    val confirmedAccent: StateFlow<CompanionAccent> = confirmedAccentState.asStateFlow()

    // A device answer can race a refresh because the toggle bypasses the cloud operation lock.
    private val productAnalyticsAnswerLock = Any()
    private var onProductAnalyticsConsentChanged: ((Boolean, ProductAnalyticsRevocation?) -> Boolean)? = null
    private var lastRevocation: ProductAnalyticsRevocation? = null
    private var queueClearPersisted = true

    fun bindProductAnalyticsConsent(
        revocation: ProductAnalyticsRevocation?,
        setEnabled: (Boolean, ProductAnalyticsRevocation?) -> Boolean
    ) {
        synchronized(productAnalyticsAnswerLock) {
            onProductAnalyticsConsentChanged = setEnabled
            lastRevocation = revocation
            val enabled = isProductAnalyticsEnabled(currentAccountPreferences())
            val grant = metadataPreferences.getString(productAnalyticsGrantAfterRevocationKey, null)
            val deviceAnswer = metadataPreferences.getBoolean(productAnalyticsEnabledIsDeviceAnswerKey, false)
            // A matching grant may outlive the queue clear. An already saved opt-out keeps its
            // delivery or refusal record, even if the worker has since removed the clear marker.
            val missingDeviceAnswer = revocation?.fromDevice == true && !deviceAnswer
            if (revocation != null && revocation.revision != grant && (enabled || missingDeviceAnswer)) {
                queueClearPersisted = setEnabled(false, revocation)
                recoverOptOut(revocation)
            } else {
                queueClearPersisted = setEnabled(enabled, null)
            }
        }
    }

    private fun recoverOptOut(revocation: ProductAnalyticsRevocation) {
        val saved = metadataPreferences.edit().apply {
            if (revocation.fromDevice) {
                writeDeviceAnswer(false)
            } else {
                putBoolean(productAnalyticsEnabledKey, false)
                remove(productAnalyticsEnabledIsDeviceAnswerKey)
                remove(productAnalyticsEnabledPendingPushKey)
                remove(productAnalyticsEnabledPushRefusedKey)
            }
            clearReviewTimingOrigins()
        }.commit()
        accountPreferencesState.value = currentAccountPreferences().copy(productAnalyticsEnabled = false)
        if (!saved) Log.w("CloudAccountPreferences", "event=product_analytics_opt_out_recovery_write_failed")
    }

    // A failed commit still changes SharedPreferences in memory. Restore exactly these keys
    // before another metadata write or reconciliation can adopt the attempted grant.
    private fun consentRollbackEditor(): SharedPreferences.Editor = metadataPreferences.edit().apply {
        for (key in listOf(
            productAnalyticsEnabledKey,
            productAnalyticsEnabledIsDeviceAnswerKey,
            productAnalyticsEnabledPendingPushKey,
            productAnalyticsEnabledPushRefusedKey
        )) {
            if (metadataPreferences.contains(key)) putBoolean(key, metadataPreferences.getBoolean(key, false))
            else remove(key)
        }
        val grant = metadataPreferences.getString(productAnalyticsGrantAfterRevocationKey, null)
        putString(productAnalyticsGrantAfterRevocationKey, grant)
    }

    // A StateFlow collector can miss an off/on pair. Revoke before the disk write and grant
    // only after it, under the same lock that protects timing origins.
    private fun commitAccountPreferencesLocked(
        preferences: AccountPreferences,
        source: AnalyticsAnswerSource,
        write: SharedPreferences.Editor.() -> Unit
    ) {
        val current = currentAccountPreferences()
        val enabled = isProductAnalyticsEnabled(preferences)
        val deviceAnswer = source == AnalyticsAnswerSource.DEVICE
        val granting = enabled && !isProductAnalyticsEnabled(current)
        val revoking = !enabled && (deviceAnswer || isProductAnalyticsEnabled(current))
        fun failSave(message: String): Nothing {
            // Timing and onboarding have already committed independently of the attempted grant.
            accountPreferencesState.value = if (enabled) {
                current.copy(firstReviewOnboardingCompleted = preferences.firstReviewOnboardingCompleted).withReviewTiming()
            } else {
                preferences
            }
            throw ProductAnalyticsPreferenceLocalSaveException(message)
        }

        if (revoking) {
            lastRevocation = ProductAnalyticsRevocation(UUID.randomUUID().toString(), deviceAnswer)
        }
        if (revoking || (granting && !queueClearPersisted)) {
            queueClearPersisted = onProductAnalyticsConsentChanged?.invoke(false, lastRevocation) ?: true
            if (granting && !queueClearPersisted) {
                failSave("Cannot enable analytics until the pending queue clear is saved.")
            }
        }
        val savingAnswer = deviceAnswer || preferences.productAnalyticsEnabled != current.productAnalyticsEnabled
        val failure = metadataPreferences.withWriteLock {
            val rollback = if (enabled && savingAnswer) consentRollbackEditor() else null
            val saved = metadataPreferences.edit().apply {
                write()
                if (!enabled) clearReviewTimingOrigins()
                if (granting) putString(productAnalyticsGrantAfterRevocationKey, lastRevocation?.revision)
            }.commit()
            when {
                saved || !savingAnswer -> null
                rollback != null && !rollback.commit() ->
                    "Could not save product analytics consent or confirm restoration of the previous answer on disk."
                else -> "Could not save product analytics consent on this device."
            }
        }
        if (failure != null) failSave(failure)
        if (granting) {
            val _ = onProductAnalyticsConsentChanged?.invoke(true, null)
        }
        accountPreferencesState.value = preferences
    }

    fun observeAccountPreferences(): StateFlow<AccountPreferences> {
        return accountPreferencesState.asStateFlow()
    }

    fun currentAccountPreferences(): AccountPreferences {
        return accountPreferencesState.value
    }

    fun reviewTimingOwner(): String? = synchronized(productAnalyticsAnswerLock) { reviewTiming?.owner }

    fun bindReviewTiming(owner: String, unboundInstallation: String?) {
        synchronized(productAnalyticsAnswerLock) {
            val saved = reviewTiming
            val bound = if (saved != null && saved.owner == owner) saved else {
                val edits = saved?.takeIf { it.owner == unboundInstallation }
                CachedReviewTiming(owner, defaultReviewTimingPreferences(), edits?.visibility, edits?.delays.orEmpty(), null)
            }
            saveReviewTiming(bound)
        }
    }

    fun stageReviewTiming(edit: ReviewTimingEdit, currentOrigin: () -> ReviewTimingOrigin?): Boolean {
        synchronized(productAnalyticsAnswerLock) {
            val saved = reviewTiming
            check(saved != null && saved.owner == edit.owner) { "Account changed before review timing could be saved." }
            val origin = if (isProductAnalyticsEnabled(currentAccountPreferences())) currentOrigin() else null
            val staged = saved.stage(edit, origin)
            if (staged == saved) return false
            saveReviewTiming(staged)
            return true
        }
    }

    fun pendingReviewTiming(): CachedReviewTiming? = synchronized(productAnalyticsAnswerLock) {
        reviewTiming?.takeIf { it.pending != null }
    }

    fun acknowledgeReviewTimingRead(before: CachedReviewTiming?, remote: ReviewTimingPreferences) {
        synchronized(productAnalyticsAnswerLock) {
            val current = reviewTiming ?: return
            saveReviewTiming(current.acknowledgeRead(before, remote))
        }
    }

    fun finishReviewTiming(sent: CachedReviewTiming, accepted: ReviewTimingPreferences?): CachedReviewTiming? {
        synchronized(productAnalyticsAnswerLock) {
            val current = reviewTiming?.takeIf { it.owner == sent.owner } ?: return null
            val matched = current.matchingRevisions(sent)
            val finished = current.finish(matched, accepted)
            if (finished == current) return null
            saveReviewTiming(finished)
            return if (accepted == null) matched else null
        }
    }

    private fun SharedPreferences.Editor.clearReviewTimingOrigins() {
        val saved = reviewTiming ?: return
        val cleared = saved.copy(
            visibility = saved.visibility?.copy(origin = null),
            delays = saved.delays.mapValues { it.value.copy(origin = null) }
        )
        if (saved != cleared) {
            putString(reviewTimingKey, Json.encodeToString(cleared))
            reviewTiming = cleared
        }
    }

    private fun saveReviewTiming(value: CachedReviewTiming) {
        persistReviewTiming(value)
        accountPreferencesState.value = currentAccountPreferences().withReviewTiming()
    }

    private fun persistReviewTiming(value: CachedReviewTiming?) {
        if (reviewTiming == value) return
        val encoded = value?.let { Json.encodeToString(it) }
        check(metadataPreferences.edit().putString(reviewTimingKey, encoded).commit()) {
            "Could not persist review timing preferences on this device."
        }
        reviewTiming = value
    }

    private fun AccountPreferences.withReviewTiming(): AccountPreferences {
        val timing = this@CloudAccountPreferencesStore.reviewTiming
        return copy(
            reviewTiming = timing?.current ?: defaultReviewTimingPreferences(),
            reviewTimingStatus = timing?.let { ReviewTimingStatus(it.owner, it.pending != null, it.rejected) }
        )
    }

    /**
     * Every account snapshot this install reads lands here, so this is where the stored analytics
     * answer is defended against the one the server reports.
     *
     * An answer given on this device wins on this device, in both directions, and a remote value
     * applies only where this device has no answer of its own. The two answers carry no timestamps
     * to order them by, so recency cannot decide between them, and the person holding the device is
     * the one whose answer is about the device. Turning collection back on from this device stays
     * possible — that is this device answering again, through
     * [saveProductAnalyticsEnabledPendingPush]. This is also the rule the iOS client follows.
     *
     * Keeping a device-given `true` against a remote `false` cannot over-collect for the person who
     * gave that `false`: their opt-out is enforced server-side at ingest, so events arriving under
     * their identity are dropped there whatever this device believes. Stickiness therefore only
     * decides what this device does on its own behalf, never what is retained for somebody else.
     *
     * Only an answer given here is sticky. A value merely mirrored from the server is not this
     * device's answer and stays replaceable by a later remote value, so a device that read `true`
     * once still follows a `false` set afterwards on another device instead of showing ON forever
     * while the account reads OFF. Which kind the stored value is lives in
     * [productAnalyticsEnabledIsDeviceAnswerKey].
     *
     * A `null` from the server is "nobody answered", never "the answer was withdrawn": the column
     * can only be set, never cleared, so it never replaces a mirror either. An install that never
     * answered still reads as on, because null over null stays null.
     *
     * When the identity being read has no answer of its own, a stored opt-out is re-armed for
     * delivery so it reaches that identity too. Only an opt-out, and only against a `null`:
     * re-arming an opt-in would write `true` onto an account that never asked for it, and pushing
     * over an explicit remote `true` would take this device's answer to every other device the
     * person owns, which is further than a switch on this one may reach.
     */
    fun saveAccountPreferences(
        preferences: AccountPreferences,
        remoteTiming: ReviewTimingPreferences?,
        pendingAtRead: CachedReviewTiming?
    ) {
        writeAccountPreferences(preferences, rearmUndeliveredOptOut = true, remoteTiming, pendingAtRead)
    }

    /**
     * The response to a preferences update this device just sent, which is the server repeating
     * back what it was handed rather than news from another device.
     *
     * It therefore never re-arms the pending push. A server build that omits
     * `productAnalyticsEnabled` from its response would otherwise re-arm the very push this
     * response acknowledges, leaving the marker permanently set and re-issuing the same PATCH for
     * the life of the install.
     */
    fun savePushedAccountPreferences(preferences: AccountPreferences, remoteTiming: ReviewTimingPreferences?) {
        writeAccountPreferences(preferences, rearmUndeliveredOptOut = false, remoteTiming, pendingAtRead = null)
    }

    // Both the optimistic edit and its rollback can carry a stale consent or onboarding answer.
    fun saveLocalAccountPreferences(preferences: AccountPreferences) {
        synchronized(productAnalyticsAnswerLock) {
            // The phone persists optimistic edits. Keep the last confirmed pair across process death.
            val confirmed = confirmedAccentState.value
            metadataPreferences.edit(commit = true) {
                writeAppearance(preferences)
                if (preferences.accentColor != confirmed.color || preferences.accentTextColor != confirmed.textColor) {
                    putString(confirmedAccentColorKey, confirmed.color)
                    putString(confirmedAccentTextColorKey, confirmed.textColor.wireValue)
                }
            }
            accountPreferencesState.value = currentAccountPreferences().copy(
                accentColor = preferences.accentColor,
                accentTextColor = preferences.accentTextColor,
                theme = preferences.theme,
                followSystemAppearance = preferences.followSystemAppearance,
                reviewReactionAnimationsEnabled = preferences.reviewReactionAnimationsEnabled,
                aiChatSuggestionsEnabled = preferences.aiChatSuggestionsEnabled
            )
        }
    }

    fun watchHandoffAccent(): Pair<CompanionAccent, WatchStyleReceipt?> = synchronized(productAnalyticsAnswerLock) {
        confirmedAccentState.value to accentReceipts.current(metadataPreferences)
    }

    fun saveWatchHandoffAccent(account: WatchHandoffSignedInAccount, requestedAtMillis: Long) {
        synchronized(productAnalyticsAnswerLock) {
            val editor = metadataPreferences.edit()
            val accent = account.accent?.takeIf {
                accentReceipts.acceptPhoneReceipt(metadataPreferences, editor, account.accentReceipt, requestedAtMillis)
            }
            val access = account.styleAccess?.takeIf {
                styleAccessReceipts.acceptPhoneReceipt(
                    metadataPreferences, editor, account.styleAccessReceipt, requestedAtMillis
                )
            }
            if (accent == null && access == null) return

            val current = currentAccountPreferences()
            val preferences = if (accent == null) current else current.copy(
                accentColor = accent.color, accentTextColor = accent.textColor
            )
            if (accent != null) editor.writeAccent(preferences)
            if (access != null) editor.writeWatchStyleAccess(account.linkedUserId, access)
            check(editor.commit()) { "Could not save the watch accent for account ${account.linkedUserId}." }
            if (accent != null) {
                accountPreferencesState.value = preferences
                confirmedAccentState.value = accent
            }
        }
    }

    private fun SharedPreferences.Editor.writeAccent(preferences: AccountPreferences) {
        putString(accentColorKey, preferences.accentColor)
        putString(accentTextColorKey, preferences.accentTextColor.wireValue)
        remove(confirmedAccentColorKey)
        remove(confirmedAccentTextColorKey)
    }

    private fun SharedPreferences.Editor.writeAppearance(preferences: AccountPreferences) {
        writeAccent(preferences)
        putString(themeKey, preferences.theme.wireValue)
        putBoolean(followSystemAppearanceKey, preferences.followSystemAppearance)
        putBoolean(reviewReactionAnimationsEnabledKey, preferences.reviewReactionAnimationsEnabled)
        putBoolean(aiChatSuggestionsEnabledKey, preferences.aiChatSuggestionsEnabled)
    }

    private fun writeAccountPreferences(
        preferences: AccountPreferences,
        rearmUndeliveredOptOut: Boolean,
        remoteTiming: ReviewTimingPreferences?,
        pendingAtRead: CachedReviewTiming?
    ) {
        // The whole read-decide-commit-publish sequence is one step: the sticky device-answer check
        // below is only worth anything if no toggle can land between it and the commit it guards.
        synchronized(productAnalyticsAnswerLock) {
            if (remoteTiming != null) {
                reviewTiming?.let { persistReviewTiming(it.acknowledgeRead(pendingAtRead, remoteTiming)) }
            }
            val storedProductAnalyticsEnabled: Boolean? = currentAccountPreferences().productAnalyticsEnabled
            val storedAnswerIsFromThisDevice: Boolean = metadataPreferences.getBoolean(
                productAnalyticsEnabledIsDeviceAnswerKey,
                false
            )
            val remoteProductAnalyticsEnabled: Boolean? = preferences.productAnalyticsEnabled
            val resolvedProductAnalyticsEnabled: Boolean? = if (storedAnswerIsFromThisDevice) {
                storedProductAnalyticsEnabled
            } else {
                remoteProductAnalyticsEnabled ?: storedProductAnalyticsEnabled
            }
            val resolvedPreferences: AccountPreferences =
                preferences.copy(
                    productAnalyticsEnabled = resolvedProductAnalyticsEnabled,
                    firstCardAdditionOnboardingCompleted = null,
                    firstCardAdditionOnboardingReset = null,
                    firstReviewOnboardingCompleted = onboardingStore.reconcile(preferences.firstReviewOnboardingCompleted)
                ).withReviewTiming()
            // An answer the server already refused for good is not re-armed: re-issuing the same
            // doomed push on every account read is what the refusal record exists to stop.
            val shouldRearmPendingPush: Boolean = rearmUndeliveredOptOut
                && resolvedProductAnalyticsEnabled == false
                && preferences.productAnalyticsEnabled == null
                && metadataPreferences.getBoolean(productAnalyticsEnabledPushRefusedKey, false).not()
            commitAccountPreferencesLocked(resolvedPreferences, AnalyticsAnswerSource.ACCOUNT) {
                writeAppearance(resolvedPreferences)
                accentReceipts.recordLocal(this)
                if (resolvedProductAnalyticsEnabled == null) {
                    remove(productAnalyticsEnabledKey)
                    remove(productAnalyticsEnabledIsDeviceAnswerKey)
                } else {
                    putBoolean(productAnalyticsEnabledKey, resolvedProductAnalyticsEnabled)
                }
                if (shouldRearmPendingPush) {
                    putBoolean(productAnalyticsEnabledPendingPushKey, true)
                }
            }
            confirmedAccentState.value = CompanionAccent(resolvedPreferences.accentColor, resolvedPreferences.accentTextColor)
        }
    }

    fun saveProductAnalyticsEnabledPendingPush(enabled: Boolean) {
        synchronized(productAnalyticsAnswerLock) {
            val preferences = currentAccountPreferences().copy(productAnalyticsEnabled = enabled)
            commitAccountPreferencesLocked(preferences, AnalyticsAnswerSource.DEVICE) { writeDeviceAnswer(enabled) }
        }
    }

    private fun SharedPreferences.Editor.writeDeviceAnswer(enabled: Boolean) {
        putBoolean(productAnalyticsEnabledKey, enabled)
        putBoolean(productAnalyticsEnabledIsDeviceAnswerKey, true)
        putBoolean(productAnalyticsEnabledPendingPushKey, true)
        remove(productAnalyticsEnabledPushRefusedKey)
    }

    fun pendingProductAnalyticsEnabled(): Boolean? = synchronized(productAnalyticsAnswerLock) {
        currentAccountPreferences().productAnalyticsEnabled.takeIf {
            metadataPreferences.getBoolean(productAnalyticsEnabledPendingPushKey, false)
        }
    }

    /**
     * The refusal record, so the caller that gave an answer can read its outcome instead of
     * inferring it from having performed the push itself. A concurrent account refresh can deliver
     * — and get refused on — the pending answer, leaving that caller's own push a no-op with
     * nothing to report.
     *
     * A record found after [saveProductAnalyticsEnabledPendingPush] carries the value that call
     * armed: that call drops any earlier one in the same step, and
     * [markProductAnalyticsEnabledPushRefusedIfAnswerIs] only ever writes one while the value it
     * refuses is still the stored one. That is a value, not an answer, so the record is not
     * necessarily the verdict on this caller's own push — see the guard's own note there for
     * what that costs.
     */
    fun isProductAnalyticsEnabledPushRefused(): Boolean {
        return synchronized(productAnalyticsAnswerLock) {
            metadataPreferences.getBoolean(productAnalyticsEnabledPushRefusedKey, false)
        }
    }

    /**
     * Marks the pushed answer delivered, but only while it is still the stored one.
     *
     * Compare and clear are one step under [productAnalyticsAnswerLock], because the caller cannot
     * do it across this boundary: the durable write happens outside the operation coordinator, so a
     * second toggle can land — and re-arm the marker — between a caller's check and its clear. The
     * clear would then wipe the marker that second answer just armed, its own push would find
     * nothing pending and send nothing, and the account would be left holding the answer before it.
     */
    fun clearProductAnalyticsEnabledPendingPushIfAnswerIs(enabled: Boolean) {
        synchronized(productAnalyticsAnswerLock) {
            if (currentAccountPreferences().productAnalyticsEnabled != enabled) {
                return
            }
            metadataPreferences.edit(commit = true) {
                remove(productAnalyticsEnabledPendingPushKey)
            }
        }
    }

    /**
     * The refused answer was refused by the server in a way repeating cannot fix, so it stops being
     * owed instead of being re-issued on every account read for the life of the install — but only
     * while it is still the stored one. Returns whether the refusal was recorded.
     *
     * Compare and record are one step under [productAnalyticsAnswerLock], for the same reason
     * [clearProductAnalyticsEnabledPendingPushIfAnswerIs] compares: the durable write happens
     * outside the operation coordinator, so a second toggle can land — and re-arm the marker —
     * while a push is parked in its PATCH. Recording unconditionally would wipe the marker that
     * second answer just armed and file a verdict it never earned; its own push would then find
     * nothing pending and send nothing, the re-arm would stay blocked by that record, and its
     * caller would be told its request was refused when no request was ever made for it.
     *
     * The comparison is value-scoped, not answer-scoped: two answers holding the same value are
     * indistinguishable here, so an off → on → off interleaving still gets through it. A first
     * opt-out parked in its PATCH can return a durable 4xx after a later opt-out has been stored and
     * armed; the compare sees the `false` that later answer wrote, drops its marker and files the
     * verdict against it, and that answer then sends nothing while reporting a refusal it never
     * earned. Bounded rather than prevented, because an identical body sent to the same server earns
     * an identical verdict, so the outcome reported is the one that answer would have received.
     * Telling the two apart needs a monotonic generation compared instead of the value.
     *
     * Recorded rather than merely un-marked, because the undelivered-opt-out re-arm in
     * [saveAccountPreferences] would otherwise put the same doomed push straight back. The record
     * is dropped by [saveProductAnalyticsEnabledPendingPush], so answering again on this device
     * always gets a real attempt, and by [clearAccountPreferences], so another identity — possibly
     * on another server — is never judged by the verdict this one gave.
     *
     * The answer itself is untouched: this device keeps honoring it locally either way.
     */
    fun markProductAnalyticsEnabledPushRefusedIfAnswerIs(enabled: Boolean): Boolean {
        synchronized(productAnalyticsAnswerLock) {
            if (currentAccountPreferences().productAnalyticsEnabled != enabled) {
                return false
            }
            metadataPreferences.edit(commit = true) {
                remove(productAnalyticsEnabledPendingPushKey)
                putBoolean(productAnalyticsEnabledPushRefusedKey, true)
            }
            return true
        }
    }

    /**
     * The product-analytics answer deliberately survives an identity boundary: it is this device's
     * instruction to stop collecting, and losing a session or signing out is not permission to
     * resume. Only this device answering again replaces it, through
     * [saveProductAnalyticsEnabledPendingPush].
     *
     * An undelivered opt-out stays owed across the boundary, so a device handed to somebody else
     * can carry it onto their account. That is the deliberate direction to err in: the same person
     * reconnecting after a lost session is the far likelier case, and dropping it there would let
     * an account with no answer of its own switch collection back on.
     *
     * An undelivered opt-in is not carried. The marker is dropped, and the direction is what makes
     * the two asymmetric: an opt-out landing on the wrong account collects less than it could, an
     * opt-in landing there would flip a `false` the new holder set on another surface, for all of
     * their devices. The local answer itself still survives, and it reads the same way `null` does.
     */
    fun clearAccountPreferences() {
        synchronized(productAnalyticsAnswerLock) {
            onboardingStore.clear()
            persistReviewTiming(null)
            clearAccountPreferencesForCredentialLoss()
        }
    }

    fun clearAccountPreferencesForCredentialLoss() {
        synchronized(productAnalyticsAnswerLock) {
            val carriedProductAnalyticsEnabled: Boolean? = currentAccountPreferences().productAnalyticsEnabled
            metadataPreferences.edit(commit = true) {
                remove(accentColorKey)
                remove(accentTextColorKey)
                remove(confirmedAccentColorKey)
                remove(confirmedAccentTextColorKey)
                accentReceipts.clear(this)
                remove(themeKey)
                remove(followSystemAppearanceKey)
                remove(reviewReactionAnimationsEnabledKey)
                remove(aiChatSuggestionsEnabledKey)
                // The verdict belonged to the identity being left, not to the answer.
                remove(productAnalyticsEnabledPushRefusedKey)
                if (carriedProductAnalyticsEnabled != false) {
                    remove(productAnalyticsEnabledPendingPushKey)
                }
            }
            confirmedAccentState.value = defaultCompanionAccent
            accountPreferencesState.value = defaultAccountPreferences().copy(
                productAnalyticsEnabled = carriedProductAnalyticsEnabled,
                firstReviewOnboardingCompleted = onboardingStore.currentValue()
            ).withReviewTiming()
        }
    }

    fun firstReviewOnboardingOwner(): String? {
        return synchronized(productAnalyticsAnswerLock) { onboardingStore.currentOwner() }
    }

    fun initializeFirstReviewOnboarding(owner: String, hasHistory: Boolean, isLocalGuest: Boolean) {
        synchronized(productAnalyticsAnswerLock) {
            onboardingStore.initialize(owner, hasHistory, isLocalGuest)
            publishFirstReviewOnboarding()
        }
    }

    fun changeFirstReviewOnboardingOwner(owner: String, isNewGuestBinding: Boolean) {
        synchronized(productAnalyticsAnswerLock) {
            onboardingStore.changeOwner(owner, isNewGuestBinding)
            publishFirstReviewOnboarding()
        }
    }

    fun saveFirstReviewOnboardingCompleted(completed: Boolean, owner: String): Boolean {
        synchronized(productAnalyticsAnswerLock) {
            check(onboardingStore.isOwner(owner)) {
                "Account changed before the first review onboarding preference could be saved."
            }
            val changed = onboardingStore.save(completed)
            publishFirstReviewOnboarding()
            return changed
        }
    }

    fun pendingFirstReviewOnboardingEdit(): PendingFirstReviewOnboardingEdit? {
        return synchronized(productAnalyticsAnswerLock) { onboardingStore.pendingEdit() }
    }

    fun acknowledgeFirstReviewOnboarding(edit: PendingFirstReviewOnboardingEdit) {
        synchronized(productAnalyticsAnswerLock) { onboardingStore.acknowledge(edit) }
    }

    private fun publishFirstReviewOnboarding() {
        accountPreferencesState.value = currentAccountPreferences().copy(
            firstReviewOnboardingCompleted = onboardingStore.currentValue()
        )
    }

    private fun loadAccountPreferences(): AccountPreferences {
        return AccountPreferences(
            firstReviewOnboardingCompleted = onboardingStore.currentValue(),
            reviewTiming = defaultReviewTimingPreferences(),
            reviewTimingStatus = null,
            firstCardAdditionOnboardingCompleted = null,
            firstCardAdditionOnboardingReset = null,
            accentColor = requireNotNull(metadataPreferences.getString(accentColorKey, defaultAccentColor)),
            accentTextColor = metadataPreferences.getString(accentTextColorKey, null)?.let { AccentTextColor.parse(it) }
                ?: AccentTextColor.AUTOMATIC,
            theme = parseAccountTheme(
                wireValue = requireNotNull(metadataPreferences.getString(themeKey, AccountTheme.DARK.wireValue))
            ),
            // A cache written before the option existed has no key; that account had it off.
            followSystemAppearance = metadataPreferences.getBoolean(followSystemAppearanceKey, false),
            reviewReactionAnimationsEnabled = metadataPreferences.getBoolean(
                reviewReactionAnimationsEnabledKey,
                true
            ),
            aiChatSuggestionsEnabled = metadataPreferences.getBoolean(aiChatSuggestionsEnabledKey, true),
            // Absent is "nobody answered" and stays null; only a stored false opts out.
            productAnalyticsEnabled = if (metadataPreferences.contains(productAnalyticsEnabledKey)) {
                metadataPreferences.getBoolean(productAnalyticsEnabledKey, true)
            } else {
                null
            }
        )
    }
}
