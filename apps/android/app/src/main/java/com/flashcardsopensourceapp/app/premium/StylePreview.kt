package com.flashcardsopensourceapp.app.premium

import android.util.AtomicFile
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.appicon.AppIcon
import com.flashcardsopensourceapp.data.local.appicon.AppIconPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.canUseLocalPremiumFeatures
import com.flashcardsopensourceapp.data.local.model.cloud.hasStyleAccess
import com.flashcardsopensourceapp.data.local.model.sync.AccentTextColor
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferencesUpdate
import com.flashcardsopensourceapp.data.local.model.sync.AccountTheme
import com.flashcardsopensourceapp.data.local.model.sync.defaultAccentColor
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.feature.settings.accent.AccentColorUiState
import com.flashcardsopensourceapp.feature.settings.theme.ThemeChoice
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.UUID
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal const val previewDurationMillis = 300_000L

internal data class StyleSelection(
    val theme: ThemeChoice,
    val accentColor: String,
    val accentTextColor: AccentTextColor,
    val reviewReactionAnimationsEnabled: Boolean,
    val aiChatComposerSuggestionsEnabled: Boolean,
    val appIcon: AppIcon
) {
    init {
        require(Regex("^#[0-9A-F]{6}$").matches(accentColor)) { "Accent color must be uppercase #RRGGBB." }
    }

    val changed: Set<AnalyticsStyleEntryPoint> get() = buildSet {
        if (theme != ThemeChoice.DARK) add(AnalyticsStyleEntryPoint.THEME)
        if (accentColor != defaultAccentColor) add(AnalyticsStyleEntryPoint.ACCENT_COLOR)
        if (accentTextColor != AccentTextColor.AUTOMATIC) add(AnalyticsStyleEntryPoint.ACCENT_TEXT_COLOR)
        if (!reviewReactionAnimationsEnabled) add(AnalyticsStyleEntryPoint.REVIEW_ANIMATIONS)
        if (!aiChatComposerSuggestionsEnabled) add(AnalyticsStyleEntryPoint.AI_CHAT_SUGGESTIONS)
        if (appIcon != AppIcon.DEFAULT) add(AnalyticsStyleEntryPoint.APP_ICON)
    }
}

private val freeStyles = StyleSelection(
    ThemeChoice.DARK, defaultAccentColor, AccentTextColor.AUTOMATIC, true, true, AppIcon.DEFAULT
)

internal data class StylePreviewDraft(
    val previewId: String,
    val selection: StyleSelection,
    val expiresAtMillis: Long?
)

internal data class StylePreviewState(
    val owner: String?,
    val entitlement: CloudEntitlement?,
    val draft: StylePreviewDraft?,
    private val saving: StyleSelection?
) {
    val isFree = !canUseLocalPremiumFeatures(entitlement)
    val active = draft?.takeIf { it.expiresAtMillis != null }
    val expired = draft?.takeIf { it.expiresAtMillis == null }
    val changed = active?.selection?.changed.orEmpty()
    // A confirmed purchase overlays only the choices being saved. Other retained preferences win.
    private val overlay = if (isFree) active?.selection ?: freeStyles else saving
    val theme = overlay?.theme?.takeIf { isFree || it != ThemeChoice.DARK }
    val accentColor = overlay?.accentColor?.takeIf { isFree || it != defaultAccentColor }
    val accentTextColor = overlay?.accentTextColor?.takeIf { isFree || it != AccentTextColor.AUTOMATIC }
    val reviewReactionAnimationsEnabled = overlay?.reviewReactionAnimationsEnabled?.takeIf { isFree || !it }
    val aiChatComposerSuggestionsEnabled = overlay?.aiChatComposerSuggestionsEnabled?.takeIf { isFree || !it }
    val appIcon = overlay?.appIcon?.takeIf { isFree || it != AppIcon.DEFAULT }

    fun <T : Any> effectiveAccent(
        pending: PendingAccentEdit<T>?,
        previewColor: T?,
        saved: AccentColorUiState<T>
    ): T = pending?.takeIf { isFree && it.owner == owner }?.color
        ?: previewColor?.takeUnless { saved.isSaving && !isFree }
        ?: saved.selectedColor
}

private data class StylePurchase(
    val presentationId: String,
    val installationId: String?,
    val mergedFrom: String?,
    val captureOrder: Long,
    val selection: StyleSelection,
    val suggestionsRevision: Long?,
    val expectedSuggestionsRevision: String?,
    val iconRevision: Long,
    val confirmed: Boolean
) {
    fun remaining(selection: StyleSelection): StylePurchase? =
        if (selection == freeStyles) null else copy(selection = selection)
}

private data class PreviewRecord(val draft: StylePreviewDraft?, val purchases: List<StylePurchase>)

// Only the purchase PATCH carries this order into the repository's acknowledgement callback.
private class PurchaseSave(val captureOrder: Long) : AbstractCoroutineContextElement(Key) {
    companion object Key : CoroutineContext.Key<PurchaseSave>
}

// Even a repeat of the same value is a distinct queued edit.
internal class PendingAccentEdit<T>(val owner: String, val color: T)

internal class StylePreview(
    noBackupDirectory: File,
    private val scope: CoroutineScope,
    private val preferences: CloudPreferencesStore,
    private val account: CloudAccountRepository,
    private val operations: CloudOperationCoordinator,
    private val icons: AppIconPreferencesStore,
    private val analytics: Analytics,
    private val reportFailure: (Throwable) -> Unit,
    private val onIconExpired: () -> Unit
) {
    private val storage = PreviewStorage(noBackupDirectory)
    // All non-suspending preview transactions, including the Keep snapshot, run in input order.
    private val io = Dispatchers.IO.limitedParallelism(1)
    private val saves = Channel<Unit>(Channel.CONFLATED)
    private var started = false
    private val entitlement = preferences.observeEntitlement()
    private val current = MutableStateFlow(StylePreviewState(currentOwner(), entitlement.value, null, null))
    private val seconds = MutableStateFlow(0)
    private val accentEdit = MutableStateFlow<PendingAccentEdit<String>?>(null)
    private val accentTextEdit = MutableStateFlow<PendingAccentEdit<AccentTextColor>?>(null)
    val pendingAccentEdit = accentEdit.asStateFlow()
    val pendingAccentTextEdit = accentTextEdit.asStateFlow()
    val state: StateFlow<StylePreviewState> = current.asStateFlow()
    val remainingSeconds: StateFlow<Int> = seconds.asStateFlow()

    suspend fun start(): Unit = withContext(io) {
        if (started) return@withContext
        refreshOnIo()
        started = true
        scope.launch {
            combine(
                preferences.observeCloudSettings(), preferences.observeServerConfiguration(), entitlement,
                icons.appIconRevision
            ) { settings, _, access, icon ->
                Triple(currentOwner() to settings.installationId, access, icon)
            }.distinctUntilChanged().collect { refresh() }
        }
        scope.launch {
            state.map { it.active?.expiresAtMillis }.distinctUntilChanged().collectLatest { deadline ->
                if (deadline == null) return@collectLatest
                while (true) {
                    val left = deadline - System.currentTimeMillis()
                    if (left <= 0) break
                    seconds.value = secondsLeft(left)
                    delay((left - 1) % 1_000 + 1)
                }
                refresh()
            }
        }
        scope.launch(io) {
            for (request in saves) {
                try {
                    saveConfirmedSelection()
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    reportFailure(error)
                }
            }
        }
    }

    fun refresh() {
        scope.launch(io) { refreshOnIo() }
    }

    fun selectTheme(owner: String?, theme: ThemeChoice) =
        select(owner) { it.copy(theme = theme) }

    fun selectAccentColor(owner: String?, color: String) {
        selectAccentColor(owner, color, null)
    }

    fun selectAccentColor(owner: String?, color: String, onFailure: ((Throwable) -> Unit)?) {
        val job = enqueueSelection(owner) { it.copy(accentColor = color) }
        trackAccentEdit(accentEdit, owner, color, onFailure, job)
    }

    fun selectAccentTextColor(owner: String?, color: AccentTextColor, onFailure: (Throwable) -> Unit) {
        val job = enqueueSelection(owner) { it.copy(accentTextColor = color) }
        trackAccentEdit(accentTextEdit, owner, color, onFailure, job)
    }

    fun selectReviewAnimations(owner: String?, enabled: Boolean) =
        select(owner) { it.copy(reviewReactionAnimationsEnabled = enabled) }

    fun selectAiChatSuggestions(owner: String?, enabled: Boolean) =
        select(owner) { it.copy(aiChatComposerSuggestionsEnabled = enabled) }

    fun selectAppIcon(owner: String?, icon: AppIcon) =
        select(owner) { it.copy(appIcon = icon) }

    fun reset(owner: String?) {
        val job = edit(owner) { record -> record.copy(draft = null) }
        trackAccentEdit(accentEdit, owner, defaultAccentColor, null, job)
        trackAccentEdit(accentTextEdit, owner, AccentTextColor.AUTOMATIC, null, job)
    }

    private fun <T> trackAccentEdit(
        pending: MutableStateFlow<PendingAccentEdit<T>?>,
        owner: String?,
        color: T,
        onFailure: ((Throwable) -> Unit)?,
        job: Job
    ) {
        val style = current.value
        if (owner == null || owner != style.owner || !style.isFree) return
        val edit = PendingAccentEdit(owner, color)
        pending.value = edit
        job.invokeOnCompletion { error ->
            if (!pending.compareAndSet(edit, null) || error == null || error is CancellationException) {
                return@invokeOnCompletion
            }
            if (owner == currentOwner() && !canUseLocalPremiumFeatures(entitlement.value)) {
                onFailure?.invoke(error)
            }
        }
    }

    private fun select(owner: String?, change: (StyleSelection) -> StyleSelection) {
        enqueueSelection(owner, change)
    }

    private fun enqueueSelection(owner: String?, change: (StyleSelection) -> StyleSelection): Job {
        return edit(owner) { record ->
            val active = record.draft?.takeIf { it.expiresAtMillis != null }
            val previous = active?.selection ?: freeStyles
            val selection = change(previous)
            if (previous == selection) return@edit record
            val draft = when {
                selection == freeStyles -> null
                active != null -> active.copy(selection = selection)
                else -> StylePreviewDraft(UUID.randomUUID().toString(), selection, System.currentTimeMillis() + previewDurationMillis)
            }
            record.copy(draft = draft)
        }
    }

    private fun edit(owner: String?, change: (PreviewRecord) -> PreviewRecord): Job {
        return scope.launch(io) {
            val before = reconcile() ?: return@launch
            if (owner == null || owner != current.value.owner || owner != currentOwner() ||
                canUseLocalPremiumFeatures(entitlement.value)
            ) return@launch
            val after = change(before)
            if (after == before) return@launch
            storage.write(owner, after)
            if (owner != currentOwner() || canUseLocalPremiumFeatures(entitlement.value)) {
                refreshOnIo()
                return@launch
            }
            publish(StylePreviewState(owner, entitlement.value, after.draft, null))
            val draft = after.draft
            if (draft != null && draft.previewId != before.draft?.previewId) {
                analytics.track(AnalyticsEvent.StylePreviewStarted(
                    draft.previewId, draft.selection.changed.single(), AnalyticsSurface.SETTINGS
                ))
            }
        }
    }

    suspend fun draftForKeep(owner: String?): StylePreviewDraft? = withContext(io) {
        val record = reconcile()
        record?.draft?.takeIf {
            owner != null && owner == current.value.owner && owner == currentOwner() &&
                !canUseLocalPremiumFeatures(entitlement.value)
        }
    }

    suspend fun captureForPurchase(draft: StylePreviewDraft, presentationId: String) = withContext(io) {
        val revision = if (draft.selection.aiChatComposerSuggestionsEnabled) null else {
            account.refreshAccountContext()
            preferences.currentAccountPreferences().aiChatSuggestionsRevision
        }
        val record = checkNotNull(reconcile()) { "Sign in again before keeping this preview." }
        val owner = checkNotNull(current.value.owner)
        check(currentOwner() == owner && !canUseLocalPremiumFeatures(entitlement.value) &&
            record.draft != null && record.draft.previewId == draft.previewId && record.draft.selection == draft.selection
        ) { "The style preview changed before checkout." }
        check(record.purchases.none { it.presentationId == presentationId }) {
            "This checkout already has a pending style selection."
        }
        val purchase = StylePurchase(
            presentationId, preferences.currentCloudSettings().installationId, null, storage.nextCaptureOrder(),
            draft.selection, null, revision, icons.appIconRevision.value, confirmed = false
        )
        storage.write(owner, record.copy(purchases = record.purchases + purchase))
    }

    suspend fun hasMergedCapture(
        apiBaseUrl: String, guestId: String, userId: String, presentationId: String
    ): Boolean = withContext(io) {
        val owner = ownerKey(apiBaseUrl, userId)
        val settings = preferences.currentCloudSettings()
        if (owner != currentOwner() || settings.cloudState != CloudAccountState.LINKED) return@withContext false
        storage.retryPendingWrites()
        val capture = storage.read(owner).purchases.singleOrNull { it.presentationId == presentationId }
            ?: return@withContext false
        capture.mergedFrom == ownerKey(apiBaseUrl, guestId) && capture.installationId == settings.installationId
    }

    suspend fun confirmPurchase(
        apiBaseUrl: String, userId: String, presentationId: String, hasProductAccess: (CloudEntitlement) -> Boolean
    ): Unit = operations.runExclusive {
        withContext(io) {
            if (ownerKey(apiBaseUrl, userId) == currentOwner() && entitlement.value?.let(hasProductAccess) == true) {
                reconcile(presentationId)
            }
        }
    }

    suspend fun cancelPurchase(presentationId: String): Unit = withContext(io) {
        storage.cancelPurchase(presentationId)
    }

    suspend fun onGuestMerged(apiBaseUrl: String, guestId: String, userId: String) = withContext(io) {
        storage.rememberGuestMerge(ownerKey(apiBaseUrl, guestId), ownerKey(apiBaseUrl, userId))
        refreshOnIo()
    }

    fun saveAppIcon(icon: AppIcon, onFailure: (Exception) -> Unit) {
        scope.launch(io) {
            try {
                icons.updateAppIcon(icon)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                onFailure(error)
            }
        }
    }

    suspend fun onStylePreferencesSaved(apiBaseUrl: String, userId: String, update: AccountPreferencesUpdate) {
        val fields = buildSet {
            if (update.theme != null || update.followSystemAppearance != null) add("theme")
            if (update.accentColor != null) add("accentColor")
            if (update.accentTextColor != null) add("accentTextColor")
            if (update.reviewReactionAnimationsEnabled != null) add("animations")
            if (update.aiChatSuggestionsEnabled != null) add("suggestions")
        }
        if (fields.isEmpty()) return
        withContext(io + NonCancellable) {
            val owner = ownerKey(apiBaseUrl, userId)
            val remaining = try {
                storage.acknowledgePreferences(owner, fields, coroutineContext[PurchaseSave]?.captureOrder)
                    .confirmedPurchase(null)?.selection
            } catch (error: Exception) {
                reportFailure(error)
                null
            }
            if (owner == currentOwner() && hasStyleAccess(entitlement.value)) {
                publish(StylePreviewState(owner, entitlement.value, null, remaining))
            }
        }
    }

    private fun currentOwner(): String? {
        val settings = preferences.currentCloudSettings()
        if (settings.cloudState != CloudAccountState.GUEST && settings.cloudState != CloudAccountState.LINKED) return null
        return ownerKey(preferences.currentServerConfiguration().apiBaseUrl, settings.linkedUserId ?: return null)
    }

    private fun refreshOnIo() {
        try {
            reconcile()
        } catch (error: Exception) {
            // A damaged local draft must never prevent startup or keep a different owner's look.
            publish(StylePreviewState(currentOwner(), entitlement.value, null, null))
            reportFailure(error)
        }
    }

    private fun publish(state: StylePreviewState) {
        seconds.value = state.active?.expiresAtMillis?.let { secondsLeft(it - System.currentTimeMillis()) } ?: 0
        current.value = state
    }

    private fun PreviewRecord.confirmedPurchase(presentationId: String?): StylePurchase? {
        val installationId = preferences.currentCloudSettings().installationId
        return purchases.lastOrNull {
            (it.confirmed || it.presentationId == presentationId) &&
                (it.installationId == null || it.installationId == installationId)
        }
    }

    private fun reconcile(): PreviewRecord? = reconcile(confirmedPresentationId = null)

    private fun reconcile(confirmedPresentationId: String?): PreviewRecord? {
        storage.retryPendingWrites()
        val owner = currentOwner()
        val access = entitlement.value
        val record = owner?.let(storage::read)
        val draft = record?.draft
        val deadline = draft?.expiresAtMillis
        val paid = hasStyleAccess(access)
        val visible = when {
            paid -> null
            draft != null && deadline != null && deadline <= System.currentTimeMillis() -> draft.copy(expiresAtMillis = null)
            else -> draft
        }
        val purchases = record?.purchases.orEmpty()
        // Entitlement alone cannot identify which checkout paid for a preview.
        val confirmed = record?.confirmedPurchase(confirmedPresentationId)?.takeIf { paid }
        val purchase = confirmed?.let {
            // A successful device write, including a manual reset to the old value, supersedes the capture.
            val remaining = it.selection.copy(
                aiChatComposerSuggestionsEnabled = it.selection.aiChatComposerSuggestionsEnabled ||
                    (it.suggestionsRevision != null && it.suggestionsRevision != preferences.legacySuggestionsRevision),
                appIcon = if (it.iconRevision == icons.appIconRevision.value) it.selection.appIcon else AppIcon.DEFAULT
            )
            it.remaining(remaining)?.copy(confirmed = true)
        }
        val saving = purchase?.selection
        publish(StylePreviewState(owner, access, visible?.takeIf { access != null }, saving))
        val next = record?.copy(
            draft = visible,
            purchases = if (confirmed == null) purchases else
                listOfNotNull(purchase) + purchases.filter { it.captureOrder > confirmed.captureOrder }
        )
        if (owner != null && next != null && next != record) {
            val expired = visible?.takeIf { it != draft }
            if (started && expired != null && expired.selection.appIcon != AppIcon.DEFAULT) onIconExpired()
            storage.write(owner, next)
            if (expired != null) analytics.track(AnalyticsEvent.StylePreviewExpired(expired.previewId, null))
        }
        if (saving != null) saves.trySend(Unit)
        return next
    }

    private suspend fun saveConfirmedSelection(): Unit = operations.runExclusive {
        val owner = currentOwner() ?: return@runExclusive
        if (!hasStyleAccess(entitlement.value)) return@runExclusive
        storage.retryPendingWrites()
        val purchase = storage.read(owner).confirmedPurchase(null) ?: return@runExclusive
        val selection = purchase.selection
        if (selection.appIcon != AppIcon.DEFAULT) {
            saveDeviceChoice { icons.applyPreviewIcon(selection.appIcon, purchase.iconRevision) }
        }
        if (selection.theme != ThemeChoice.DARK || selection.accentColor != defaultAccentColor ||
            selection.accentTextColor != AccentTextColor.AUTOMATIC ||
            !selection.reviewReactionAnimationsEnabled || !selection.aiChatComposerSuggestionsEnabled
        ) {
            val update = AccountPreferencesUpdate(
                accentColor = selection.accentColor.takeUnless { it == defaultAccentColor },
                accentTextColor = selection.accentTextColor.takeUnless { it == AccentTextColor.AUTOMATIC },
                theme = AccountTheme.LIGHT.takeIf { selection.theme == ThemeChoice.LIGHT },
                followSystemAppearance = true.takeIf { selection.theme == ThemeChoice.SYSTEM },
                reviewReactionAnimationsEnabled = selection.reviewReactionAnimationsEnabled.takeUnless { it },
                aiChatSuggestionsEnabled = selection.aiChatComposerSuggestionsEnabled.takeUnless { it },
                legacySuggestionsSource = "checkout".takeUnless { selection.aiChatComposerSuggestionsEnabled },
                expectedSuggestionsRevision = purchase.expectedSuggestionsRevision.takeUnless { selection.aiChatComposerSuggestionsEnabled },
                productAnalyticsEnabled = null,
                locale = null,
                firstReviewOnboardingCompleted = null,
                firstCardAdditionOnboardingCompleted = null
            )
            withContext(PurchaseSave(purchase.captureOrder)) { account.updateAccountPreferences(update) }
        }
    }

    private fun saveDeviceChoice(save: () -> Unit) {
        try {
            save()
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            reportFailure(error)
        }
    }
}

internal fun secondsLeft(millis: Long): Int = ((millis.coerceAtLeast(0) + 999) / 1_000).toInt()
private fun ownerKey(apiBaseUrl: String, userId: String): String = "$apiBaseUrl|$userId"

private class PreviewStorage(directory: File) {
    private val records = PreviewFile(File(directory, "style-previews.json"))
    private val recovery = PreviewFile(File(directory, "style-preview-recovery.json"))
    private var pending = JSONObject()
    private var lastCaptureOrder: Long? = null

    fun nextCaptureOrder(): Long = checkNotNull(lastCaptureOrder) + 1L

    fun read(owner: String): PreviewRecord = records.load().record(owner)

    private fun JSONObject.record(owner: String): PreviewRecord {
        val record = optJSONObject(owner)
        val draft = record?.optJSONObject("draft")?.let {
            StylePreviewDraft(it.getString("previewId"), it.selection(), it.optLong("expiresAtMillis").takeIf { time -> time > 0 })
        }
        val purchases = buildList {
            record?.optJSONObject("purchase")?.let { add(it.purchase()) }
            record?.optJSONArray("purchases")?.let { entries ->
                for (index in 0 until entries.length()) add(entries.getJSONObject(index).purchase())
            }
        }
        return PreviewRecord(draft, purchases)
    }

    private fun JSONObject.purchase() = StylePurchase(
        getString("presentationId"), if (isNull("installationId")) null else getString("installationId"),
        if (isNull("mergedFrom")) null else getString("mergedFrom"),
        optLong("captureOrder"), selection(), if (has("suggestionsRevision")) getLong("suggestionsRevision") else null,
        if (isNull("expectedSuggestionsRevision")) null else getString("expectedSuggestionsRevision"),
        optLong("iconRevision"), optBoolean("confirmed")
    )

    fun write(owner: String, record: PreviewRecord) {
        val all = records.load()
        all.putRecord(owner, record)
        val order = record.purchases.lastOrNull()?.captureOrder ?: 0L
        if (order > all.optLong("lastCaptureOrder")) all.put("lastCaptureOrder", order)
        records.save(all)
        lastCaptureOrder = all.optLong("lastCaptureOrder")
    }

    private fun JSONObject.putRecord(owner: String, record: PreviewRecord) {
        if (record.draft == null && record.purchases.isEmpty()) {
            remove(owner)
            return
        }
        val draft = record.draft?.let {
            it.selection.json().put("previewId", it.previewId).put("expiresAtMillis", it.expiresAtMillis)
        }
        val purchases = JSONArray()
        for (purchase in record.purchases) {
            purchases.put(purchase.selection.json().put("presentationId", purchase.presentationId)
                .put("installationId", purchase.installationId).put("mergedFrom", purchase.mergedFrom)
                .put("captureOrder", purchase.captureOrder).put("suggestionsRevision", purchase.suggestionsRevision)
                .put("expectedSuggestionsRevision", purchase.expectedSuggestionsRevision)
                .put("iconRevision", purchase.iconRevision).put("confirmed", purchase.confirmed))
        }
        put(owner, JSONObject().put("draft", draft).put("purchases", purchases))
    }

    fun rememberGuestMerge(guest: String, account: String) {
        pending.section("merges").put(guest, account)
    }

    fun cancelPurchase(presentationId: String) {
        pending.section("receipts").section(presentationId).put("cancelled", true)
        retryPendingWrites()
    }

    fun acknowledgePreferences(owner: String, fields: Set<String>, captureOrder: Long?): PreviewRecord {
        val edits = pending.section("edits").section(owner)
        // Before the first readable snapshot, recovery must drain before any new checkout can be captured.
        val through = captureOrder ?: lastCaptureOrder ?: Long.MAX_VALUE
        for (field in fields) edits.put(field, maxOf(through, edits.optLong(field, -1L)))
        retryPendingWrites()
        return read(owner)
    }

    fun retryPendingWrites() {
        val saved = try {
            recovery.load()
        } catch (error: Exception) {
            // Keep the verified mapping and receipts durable without overwriting an unreadable recovery file.
            retainPending(error) {
                val all = records.load()
                all.section("recovery").include(pending)
                records.acknowledge(all)
            }
            throw error
        }
        val clearRecovery = saved.length() > 0
        try {
            val all = records.load()
            lastCaptureOrder = all.optLong("lastCaptureOrder")
            val backup = all.optJSONObject("recovery")
            if (backup != null) {
                saved.include(backup)
                all.remove("recovery")
            }
            saved.include(pending)
            if (applyReceipts(all, saved) || backup != null) records.acknowledge(all) else records.flush()
        } catch (error: Exception) {
            retainPending(error) {
                saved.include(pending)
                recovery.acknowledge(saved)
            }
            throw error
        }
        pending = JSONObject()
        if (clearRecovery) recovery.save(JSONObject())
    }

    private fun retainPending(error: Exception, save: () -> Unit) {
        if (pending.length() == 0) return
        try {
            save()
            pending = JSONObject()
        } catch (failure: Exception) {
            error.addSuppressed(failure)
        }
    }

    private fun applyReceipts(all: JSONObject, saved: JSONObject): Boolean {
        val merges = saved.optJSONObject("merges")
        val receipts = saved.optJSONObject("receipts")
        val edits = saved.optJSONObject("edits")
        var changed = false
        if (receipts != null || edits != null) {
            for (owner in all.keys().asSequence().toList()) {
                val destination = merges?.takeIf { it.has(owner) }?.getString(owner)
                val local = edits?.optJSONObject(owner)
                val linked = destination?.let { edits?.optJSONObject(it) }
                if (receipts == null && local == null && linked == null) continue
                val record = all.record(owner)
                val purchases = record.purchases.mapNotNull { purchase ->
                    purchase.afterReceipts(receipts?.optJSONObject(purchase.presentationId), local, linked)
                }
                if (purchases != record.purchases) {
                    all.putRecord(owner, record.copy(purchases = purchases))
                    changed = true
                }
            }
        }
        if (merges != null) {
            for (guest in merges.keys()) {
                if (!all.has(guest)) continue
                val account = merges.getString(guest)
                val source = all.record(guest)
                val target = all.record(account)
                val migrated = source.purchases.map { it.copy(mergedFrom = guest) }
                val purchases = (target.purchases + migrated).sortedBy { it.captureOrder }
                all.putRecord(account, PreviewRecord(source.draft ?: target.draft, purchases))
                all.remove(guest)
                changed = true
            }
        }
        return changed
    }

    private fun StylePurchase.afterReceipts(
        receipt: JSONObject?,
        local: JSONObject?,
        linked: JSONObject?
    ): StylePurchase? {
        if (!confirmed && receipt?.optBoolean("cancelled") == true) return null
        fun retired(field: String): Boolean = receipt?.has(field) == true ||
            (local?.optLong(field, -1L) ?: -1L) >= captureOrder ||
            (linked?.optLong(field, -1L) ?: -1L) >= captureOrder
        val updated = selection.copy(
            theme = if (retired("theme")) ThemeChoice.DARK else selection.theme,
            accentColor = if (retired("accentColor")) defaultAccentColor else selection.accentColor,
            accentTextColor = if (retired("accentTextColor")) AccentTextColor.AUTOMATIC else selection.accentTextColor,
            reviewReactionAnimationsEnabled = retired("animations") || selection.reviewReactionAnimationsEnabled,
            aiChatComposerSuggestionsEnabled = retired("suggestions") || selection.aiChatComposerSuggestionsEnabled,
            appIcon = if (retired("appIcon")) AppIcon.DEFAULT else selection.appIcon
        )
        // An entirely superseded pending checkout still wins over older choices until cancelled.
        return if (confirmed || receipt != null) remaining(updated) else copy(selection = updated)
    }

    private fun JSONObject.section(key: String): JSONObject =
        optJSONObject(key) ?: JSONObject().also { put(key, it) }

    private fun JSONObject.include(other: JSONObject) {
        for (key in other.keys()) {
            when (val value = other.get(key)) {
                is JSONObject -> section(key).include(value)
                is Number -> put(key, maxOf(optLong(key, -1L), value.toLong()))
                else -> put(key, value)
            }
        }
    }

    private fun StyleSelection.json() = JSONObject()
        .put("theme", theme.name)
        .put("accentColor", accentColor)
        .put("accentTextColor", accentTextColor.wireValue)
        .put("animations", reviewReactionAnimationsEnabled)
        .put("suggestions", aiChatComposerSuggestionsEnabled)
        .put("appIcon", appIcon.name)

    private fun JSONObject.selection() = StyleSelection(
        ThemeChoice.valueOf(getString("theme")),
        getString("accentColor"),
        if (has("accentTextColor")) AccentTextColor.parse(getString("accentTextColor")) else AccentTextColor.AUTOMATIC,
        getBoolean("animations"),
        getBoolean("suggestions"),
        AppIcon.valueOf(getString("appIcon"))
    )
}

private class PreviewFile(path: File) {
    private val file = AtomicFile(path)
    private var contents: String? = null
    private var dirty = false

    fun load(): JSONObject {
        contents?.let { return JSONObject(it) }
        val base = file.baseFile.toPath()
        val stored = if (Files.notExists(base) && Files.notExists(base.resolveSibling("${base.fileName}.bak"))) {
            "{}"
        } else file.readFully().decodeToString()
        return JSONObject(stored).also { contents = stored }
    }

    // Keep confirmed changes in memory if their local checkpoint needs to be retried.
    fun acknowledge(all: JSONObject) {
        contents = all.toString()
        dirty = true
        flush()
    }

    fun flush() {
        if (dirty) persist(checkNotNull(contents))
    }

    fun save(all: JSONObject) = persist(all.toString())

    private fun persist(encoded: String) {
        val bytes = encoded.encodeToByteArray()
        val stream = file.startWrite()
        try {
            stream.write(bytes)
            file.finishWrite(stream)
        } catch (error: IOException) {
            file.failWrite(stream)
            throw error
        }
        check(file.readFully().contentEquals(bytes)) { "Could not persist ${file.baseFile.name}." }
        contents = encoded
        dirty = false
    }
}
