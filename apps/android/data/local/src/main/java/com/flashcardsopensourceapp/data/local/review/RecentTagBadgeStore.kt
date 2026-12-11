package com.flashcardsopensourceapp.data.local.review

import android.util.AtomicFile
import android.util.Log
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.cards.CardDao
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
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.shareIn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private const val recentTagLifetimeMillis = 10 * 60 * 1_000L
private const val tagIdBatchSize = 500
private const val pendingBatchCapacity = 8
// One SQL batch can change 100 cards per statement across up to 50 statements.
private const val maximumCardsPerBatch = 5_000
private const val maximumCardTagPairsPerBatch = 50_000
private val chatInsertedCardIdPattern = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", RegexOption.IGNORE_CASE)
private const val recentTagBadgeLogTag = "RecentTagBadgeStore"

@Serializable
data class RecentTagBadgeScope(
    val workspaceId: String,
    val apiBaseUrl: String,
    val installationId: String,
    val userId: String?
)

data class RecentTagCardAddition(val tagKeys: Set<String>, val confirmedAtMillis: Long)

data class RecentTagAdditions(
    val scope: RecentTagBadgeScope,
    val additionsByCardId: Map<String, RecentTagCardAddition>
)

data class RecentTagBadgeToolResult(val output: String, val confirmedAtMillis: Long) {
    fun isUnexpired(now: Long): Boolean = confirmedAtMillis + recentTagLifetimeMillis > now
}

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
    private val cardDao: CardDao,
    private val preferencesStore: CloudPreferencesStore,
    private val appScope: CoroutineScope,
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
        val cardCount = additions.additionsByCardId.size
        if (cardCount > maximumCardsPerBatch) {
            Log.w(
                recentTagBadgeLogTag,
                "event=recent_tag_badge_batch_rejected reason=card_limit card_count=$cardCount limit=$maximumCardsPerBatch"
            )
            return
        }

        val pairCount = additions.additionsByCardId.values.sumOf { it.tagKeys.size.toLong() }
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

    fun submitConfirmedChatInserts(
        scope: RecentTagBadgeScope,
        results: List<RecentTagBadgeToolResult>
    ) {
        if (scope != currentScope()) return
        appScope.launch {
            val now = System.currentTimeMillis()
            if (scope != currentScope() || results.none { it.isUnexpired(now) }) return@launch
            try {
                recordChatInserts(scope = scope, results = results)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                reportFailure(error)
            }
        }
    }

    private suspend fun recordChatInserts(scope: RecentTagBadgeScope, results: List<RecentTagBadgeToolResult>) {
        val confirmationByCardId = mutableMapOf<String, Long>()
        for (result in results) {
            val insertedIds = try {
                confirmedChatInsertedCardIds(output = result.output, workspaceId = scope.workspaceId)
            } catch (error: IllegalArgumentException) {
                reportFailure(error)
                continue
            }
            for (id in insertedIds) {
                confirmationByCardId[id] = minOf(confirmationByCardId[id] ?: Long.MAX_VALUE, result.confirmedAtMillis)
            }
        }
        if (confirmationByCardId.size > maximumCardsPerBatch) {
            reportFailure(IllegalArgumentException("AI tag badge attribution exceeds $maximumCardsPerBatch cards."))
            return
        }
        val additionsByCardId = buildMap {
            for (ids in confirmationByCardId.keys.chunked(tagIdBatchSize)) {
                if (scope != currentScope()) return
                val cards = cardDao.observeCardsWithRelationsByWorkspaceAndIds(
                    workspaceId = scope.workspaceId,
                    cardIds = ids
                ).first()
                for ((card, tags) in cards) {
                    if (card.deletedAtMillis != null || card.createdAtMillis != card.updatedAtMillis) continue
                    val tagKeys = tags.filter { it.workspaceId == scope.workspaceId }
                        .mapTo(mutableSetOf()) { normalizeTagKey(it.name) }
                    val confirmedAtMillis = minOf(confirmationByCardId.getValue(card.cardId), card.createdAtMillis)
                    put(card.cardId, RecentTagCardAddition(tagKeys, confirmedAtMillis))
                }
            }
        }
        if (scope == currentScope()) {
            submitConfirmedAdditions(RecentTagAdditions(scope, additionsByCardId))
        }
    }

    private suspend fun recordConfirmedAdditions(additions: RecentTagAdditions) {
        val startedAt = System.currentTimeMillis()
        if (additions.scope != currentScope() ||
            additions.additionsByCardId.values.none { it.confirmedAtMillis + recentTagLifetimeMillis > startedAt }
        ) return

        val firstUseExpiries = loadFirstUseTagExpiries(additions)
        val now = System.currentTimeMillis()
        if (additions.scope != currentScope()) return

        val active = deadlines.value.filter { entry -> entry.expiresAtMillis > now }
        val alreadyMarked = active.filter { entry -> entry.scope == additions.scope }
            .mapTo(mutableSetOf(), RecentTagDeadline::tagKey)
        val next = active + firstUseExpiries.mapNotNull { (tagKey, expiresAt) ->
            if (expiresAt > now && tagKey !in alreadyMarked) {
                RecentTagDeadline(scope = additions.scope, tagKey = tagKey, expiresAtMillis = expiresAt)
            } else {
                null
            }
        }
        if (next != deadlines.value) {
            deadlines.value = next
            persistCache(next)
        }
    }

    private suspend fun loadFirstUseTagExpiries(additions: RecentTagAdditions): Map<String, Long> {
        val attributedCardsByTag = mutableMapOf<String, MutableSet<String>>()
        val expiryByTag = mutableMapOf<String, Long>()
        for ((cardId, addition) in additions.additionsByCardId) {
            val expiry = addition.confirmedAtMillis + recentTagLifetimeMillis
            for (tagKey in addition.tagKeys) {
                attributedCardsByTag.getOrPut(tagKey) { mutableSetOf() }.add(cardId)
                expiryByTag[tagKey] = minOf(expiryByTag[tagKey] ?: Long.MAX_VALUE, expiry)
            }
        }
        if (attributedCardsByTag.isEmpty()) return emptyMap()

        val workspaceId = additions.scope.workspaceId
        // SQLite's LOWER cannot match the Unicode and NFC rules used by normalizeTagKey.
        val tagIdsByKey = tagDao.loadTagsForWorkspace(workspaceId = workspaceId)
            .groupBy(keySelector = { tag -> normalizeTagKey(tag.name) }, valueTransform = TagEntity::tagId)
        return expiryByTag.filterKeys { tagKey ->
            val attributedCards = attributedCardsByTag.getValue(tagKey)
            var hasAttributedMember = false
            for (tagIds in tagIdsByKey[tagKey].orEmpty().chunked(tagIdBatchSize)) {
                val members = tagDao.loadLiveTagMemberCardIds(
                    workspaceId = workspaceId,
                    tagIds = tagIds,
                    limit = attributedCards.size + 1
                )
                if (members.any { cardId -> cardId !in attributedCards }) return@filterKeys false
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

private fun confirmedChatInsertedCardIds(output: String, workspaceId: String): Set<String> {
    if (output == "Interrupted before output was captured.") return emptySet()
    val result = Json.parseToJsonElement(output) as? JsonObject ?: return emptySet()
    if (result["ok"] != JsonPrimitive(true) || result["tool"] != JsonPrimitive("sql_execute")) return emptySet()
    val payload = result["data"] as? JsonObject ?: return emptySet()
    if (payload["workspaceId"] != JsonPrimitive(workspaceId) || payload["rowsOmitted"] == JsonPrimitive(true)) {
        return emptySet()
    }
    val statements = if (payload["statementType"] == JsonPrimitive("batch")) {
        (payload["statements"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
    } else {
        listOf(payload)
    }
    return buildSet {
        for (statement in statements) {
            if (statement["statementType"] != JsonPrimitive("insert") || statement["resource"] != JsonPrimitive("cards") ||
                statement["rowsOmitted"] == JsonPrimitive(true)
            ) continue
            for (row in (statement["rows"] as? JsonArray).orEmpty()) {
                val cardId = ((row as? JsonObject)?.get("card_id") as? JsonPrimitive)?.takeIf { it.isString }?.content
                if (cardId != null && chatInsertedCardIdPattern.matches(cardId)) add(cardId.lowercase())
            }
        }
    }
}
