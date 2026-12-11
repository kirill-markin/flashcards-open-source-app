package com.flashcardsopensourceapp.data.local.review

import android.util.AtomicFile
import android.util.Log
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.cards.TagDao
import com.flashcardsopensourceapp.data.local.database.entities.TagEntity
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTagKey
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.shareIn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

private const val recentTagLifetimeMillis = 10 * 60 * 1_000L
private const val tagIdBatchSize = 500
private const val pendingBatchCapacity = 8
// One SQL batch can change 100 cards per statement across up to 50 statements.
private const val maximumCardsPerBatch = 5_000
private const val maximumCardTagPairsPerBatch = 50_000
private const val recentTagBadgeLogTag = "RecentTagBadgeStore"

@Serializable
data class RecentTagBadgeScope(
    val workspaceId: String,
    val apiBaseUrl: String,
    val installationId: String,
    val userId: String?
)

data class RecentTagAdditions(
    val scope: RecentTagBadgeScope,
    val confirmedAtMillis: Long,
    val addedTagKeysByCardId: Map<String, Set<String>>
)

@ConsistentCopyVisibility
data class RecentTagBadgeSnapshot internal constructor(
    internal val scope: RecentTagBadgeScope?,
    internal val tagKeys: Set<String>
)

@Serializable
private data class RecentTagDeadline(
    val scope: RecentTagBadgeScope,
    val tagKey: String,
    val expiresAtMillis: Long
)

@OptIn(ExperimentalCoroutinesApi::class)
class RecentTagBadgeStore(
    cacheDirectory: File,
    private val tagDao: TagDao,
    private val preferencesStore: CloudPreferencesStore,
    appScope: CoroutineScope,
    private val reportFailure: (Throwable) -> Unit
) {
    private val file = AtomicFile(File(cacheDirectory, "recent-tag-badges.json"))
    private val pendingBatches = Channel<RecentTagAdditions>(capacity = pendingBatchCapacity)
    private val deadlines = MutableStateFlow<List<RecentTagDeadline>>(emptyList())

    private val visibleDeadlines = combine(
        deadlines,
        preferencesStore.observeCloudSettings(),
        preferencesStore.observeServerConfiguration()
    ) { entries, settings, server ->
        val scope = settings.recentTagBadgeScope(apiBaseUrl = server.apiBaseUrl)
        scope to entries.filter { entry -> entry.scope == scope }
    }.distinctUntilChanged().transformLatest { (scope, entries) ->
        var active = entries
        do {
            active = active.filter { entry -> entry.expiresAtMillis > System.currentTimeMillis() }
            emit(scope to active)
            val nextExpiry = active.minOfOrNull(RecentTagDeadline::expiresAtMillis) ?: break
            delay(nextExpiry - System.currentTimeMillis())
        } while (true)
    }.shareIn(
        scope = appScope,
        started = SharingStarted.WhileSubscribed(replayExpirationMillis = 0),
        replay = 1
    )

    init {
        appScope.launch {
            loadCache()
            for (additions in pendingBatches) {
                try {
                    recordConfirmedAdditions(additions)
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    reportFailure(error)
                }
            }
        }.invokeOnCompletion {
            pendingBatches.cancel()
        }
    }

    fun currentScope(): RecentTagBadgeScope? =
        preferencesStore.currentCloudSettings().recentTagBadgeScope(
            apiBaseUrl = preferencesStore.currentServerConfiguration().apiBaseUrl
        )

    fun observeRecentTagBadges(): Flow<RecentTagBadgeSnapshot> =
        visibleDeadlines.map { (scope, entries) ->
            val now = System.currentTimeMillis()
            RecentTagBadgeSnapshot(
                scope = scope,
                tagKeys = entries.filter { entry -> entry.expiresAtMillis > now }
                    .mapTo(mutableSetOf(), RecentTagDeadline::tagKey)
            )
        }.distinctUntilChanged()

    fun recentTagKeysForWorkspace(snapshot: RecentTagBadgeSnapshot?, workspaceId: String?): Set<String> =
        snapshot?.takeIf { it.scope?.workspaceId == workspaceId && it.scope == currentScope() }?.tagKeys.orEmpty()

    fun submitConfirmedAdditions(additions: RecentTagAdditions) {
        val cardCount = additions.addedTagKeysByCardId.size
        if (cardCount > maximumCardsPerBatch) {
            Log.w(
                recentTagBadgeLogTag,
                "event=recent_tag_badge_batch_rejected reason=card_limit card_count=$cardCount limit=$maximumCardsPerBatch"
            )
            return
        }

        val pairCount = additions.addedTagKeysByCardId.values.sumOf { it.size.toLong() }
        if (pairCount == 0L) return
        if (pairCount > maximumCardTagPairsPerBatch) {
            Log.w(
                recentTagBadgeLogTag,
                "event=recent_tag_badge_batch_rejected reason=card_tag_pair_limit pair_count=$pairCount limit=$maximumCardTagPairsPerBatch"
            )
            return
        }

        val result = pendingBatches.trySend(additions)
        if (result.isFailure) {
            val reason = if (result.isClosed) "worker_closed" else "queue_full"
            Log.w(
                recentTagBadgeLogTag,
                "event=recent_tag_badge_batch_rejected reason=$reason card_count=$cardCount pair_count=$pairCount capacity=$pendingBatchCapacity"
            )
        }
    }

    private suspend fun recordConfirmedAdditions(additions: RecentTagAdditions) {
        val expiresAt = additions.confirmedAtMillis + recentTagLifetimeMillis
        if (additions.scope != currentScope() || expiresAt <= System.currentTimeMillis()) return

        val freshKeys = loadFirstUseTagKeys(additions)
        val now = System.currentTimeMillis()
        if (additions.scope != currentScope() || expiresAt <= now) return

        val active = deadlines.value.filter { entry -> entry.expiresAtMillis > now }
        val alreadyMarked = active.filter { entry -> entry.scope == additions.scope }
            .mapTo(mutableSetOf(), RecentTagDeadline::tagKey)
        val next = active + (freshKeys - alreadyMarked).map { tagKey ->
            RecentTagDeadline(scope = additions.scope, tagKey = tagKey, expiresAtMillis = expiresAt)
        }
        if (next != deadlines.value) {
            deadlines.value = next
            persistCache(next)
        }
    }

    private suspend fun loadFirstUseTagKeys(additions: RecentTagAdditions): Set<String> {
        val attributedCardsByTag = mutableMapOf<String, MutableSet<String>>()
        for ((cardId, tagKeys) in additions.addedTagKeysByCardId) {
            for (tagKey in tagKeys) {
                attributedCardsByTag.getOrPut(tagKey) { mutableSetOf() }.add(cardId)
            }
        }
        if (attributedCardsByTag.isEmpty()) return emptySet()

        val workspaceId = additions.scope.workspaceId
        // SQLite's LOWER cannot match the Unicode and NFC rules used by normalizeTagKey.
        val tagIdsByKey = tagDao.loadTagsForWorkspace(workspaceId = workspaceId)
            .groupBy(keySelector = { tag -> normalizeTagKey(tag.name) }, valueTransform = TagEntity::tagId)
        return attributedCardsByTag.keys.filterTo(mutableSetOf()) { tagKey ->
            val attributedCards = attributedCardsByTag.getValue(tagKey)
            var hasAttributedMember = false
            for (tagIds in tagIdsByKey[tagKey].orEmpty().chunked(tagIdBatchSize)) {
                val members = tagDao.loadLiveTagMemberCardIds(
                    workspaceId = workspaceId,
                    tagIds = tagIds,
                    limit = attributedCards.size + 1
                )
                if (members.any { cardId -> cardId !in attributedCards }) return@filterTo false
                hasAttributedMember = hasAttributedMember || members.isNotEmpty()
            }
            hasAttributedMember
        }
    }

    private fun loadCache() {
        if (!file.baseFile.exists()) return

        try {
            val stored = Json.decodeFromString<List<RecentTagDeadline>>(file.readFully().decodeToString())
            val now = System.currentTimeMillis()
            val active = stored.filter { entry -> entry.expiresAtMillis > now }
            deadlines.value = active
            if (active != stored) persistCache(active)
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            reportFailure(error)
        }
    }

    private fun persistCache(entries: List<RecentTagDeadline>) {
        try {
            val payload = Json.encodeToString(entries).encodeToByteArray()
            val stream = file.startWrite()
            try {
                stream.write(payload)
                stream.fd.sync()
            } catch (error: IOException) {
                file.failWrite(stream)
                throw error
            }
            file.finishWrite(stream)
            if (!file.readFully().contentEquals(payload)) {
                throw IOException("The recent tag badge cache did not commit the complete payload.")
            }
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            reportFailure(error)
        }
    }
}

private fun CloudSettings.recentTagBadgeScope(apiBaseUrl: String): RecentTagBadgeScope? =
    activeWorkspaceId?.let { workspaceId ->
        RecentTagBadgeScope(
            workspaceId = workspaceId,
            apiBaseUrl = apiBaseUrl,
            installationId = installationId,
            userId = linkedUserId
        )
    }
