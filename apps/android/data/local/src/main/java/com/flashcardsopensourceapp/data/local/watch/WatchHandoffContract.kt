package com.flashcardsopensourceapp.data.local.watch

import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.sync.AccentTextColor
import com.flashcardsopensourceapp.data.local.model.sync.defaultAccentColor
import com.flashcardsopensourceapp.data.local.review.decodePersistedReviewFilter
import com.flashcardsopensourceapp.data.local.review.encodePersistedReviewFilter
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject

/*
 The watch never signs in on its own: it sends a Wearable Data Layer RPC on `watchHandoffRpcPath` to the
 phone node advertising `watchHandoffCapabilityName` and receives the account the phone app holds. Build
 and read RPC payloads only through the functions below. The watch and the phone ship together, so a
 payload of a different contract version is rejected rather than interpreted.
 */

const val watchHandoffContractVersion: Int = 1
const val watchHandoffCapabilityName: String = "nibomo_watch_handoff"
const val watchHandoffRpcPath: String = "/nibomo/watch-handoff"

class WatchHandoffUnsupportedContractVersionException(
    received: Int,
    supported: Int
) : IllegalArgumentException(
    "Watch handoff contract version $received is not supported; this build speaks version $supported"
)

class WatchHandoffPhoneReplyFailedException : IllegalStateException(
    "The phone could not build a watch handoff reply"
)

@Serializable
data class WatchHandoffRequest(
    val contractVersion: Int
)

private val companionAccentPattern = Regex("^#[0-9A-F]{6}$")

data class CompanionAccent(val color: String, val textColor: AccentTextColor) {
    init {
        require(companionAccentPattern.matches(color)) { "Companion accent must be uppercase #RRGGBB." }
    }
}

val defaultCompanionAccent = CompanionAccent(defaultAccentColor, AccentTextColor.AUTOMATIC)

// Compare ages across devices. The original phone timestamp identifies repeats across handoffs.
@Serializable
data class WatchStyleReceipt(val receivedAtMillis: Long, val ageMillis: Long) {
    init {
        require(receivedAtMillis > 0 && ageMillis >= 0) { "Invalid watch style receipt." }
    }
}

@Serializable
data class WatchHandoffSignedInAccount(
    val credentials: StoredCloudCredentials,
    val linkedUserId: String,
    val email: String?,
    val workspaceId: String,
    @Serializable(with = PersistedReviewFilterSerializer::class)
    val reviewFilter: ReviewFilter,
    private val accentColor: String?,
    private val accentTextColor: String?,
    val styleAccess: Boolean?,
    val accentReceipt: WatchStyleReceipt?,
    val styleAccessReceipt: WatchStyleReceipt?
) {
    // Older v1 phones omit style fields. Validate inside the handoff decoder's redacted error boundary.
    @Transient
    val accent: CompanionAccent? = accentColor?.let { color ->
        CompanionAccent(
            color = color,
            textColor = accentTextColor?.let { AccentTextColor.parse(it) } ?: AccentTextColor.AUTOMATIC
        )
    }
}

/** `SignedOut` covers a phone app that is signed out or is a guest: the watch serves linked accounts only. */
sealed interface WatchHandoffReply {
    data class SignedIn(
        val account: WatchHandoffSignedInAccount
    ) : WatchHandoffReply

    data object SignedOut : WatchHandoffReply
}

@Serializable
private data class WatchHandoffContractEnvelope(
    val contractVersion: Int
)

@Serializable
private enum class WatchHandoffReplyState {
    @SerialName("signedIn")
    SIGNED_IN,

    @SerialName("signedOut")
    SIGNED_OUT
}

@Serializable
private data class WatchHandoffReplyPayload(
    val contractVersion: Int,
    val state: WatchHandoffReplyState,
    val account: WatchHandoffSignedInAccount?
)

/** Older v1 watches read All cards and ignore the exact catalog selection. */
internal object PersistedReviewFilterSerializer : KSerializer<ReviewFilter> {
    override val descriptor: SerialDescriptor = JsonObject.serializer().descriptor

    override fun serialize(encoder: Encoder, value: ReviewFilter) {
        val filter = watchHandoffJson.parseToJsonElement(encodePersistedReviewFilter(value)).jsonObject
        val wire = if (value is ReviewFilter.CatalogImport) {
            JsonObject(mapOf("kind" to JsonPrimitive("allCards"), "catalogImport" to filter))
        } else filter
        encoder.encodeSerializableValue(JsonObject.serializer(), wire)
    }

    override fun deserialize(decoder: Decoder): ReviewFilter {
        val wire = decoder.decodeSerializableValue(JsonObject.serializer())
        return decodePersistedReviewFilter((wire["catalogImport"] ?: wire).toString())
    }
}

private val watchHandoffJson: Json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
}

fun encodeWatchHandoffRequest(request: WatchHandoffRequest): ByteArray {
    return watchHandoffJson.encodeToString(WatchHandoffRequest.serializer(), request).encodeToByteArray()
}

fun decodeWatchHandoffRequest(payload: ByteArray): WatchHandoffRequest {
    val text = payload.decodeToString()
    requireSupportedWatchHandoffContractVersion(text = text)
    return watchHandoffJson.decodeFromString(WatchHandoffRequest.serializer(), text)
}

fun encodeWatchHandoffReply(reply: WatchHandoffReply): ByteArray {
    val payload = when (reply) {
        is WatchHandoffReply.SignedIn -> WatchHandoffReplyPayload(
            contractVersion = watchHandoffContractVersion,
            state = WatchHandoffReplyState.SIGNED_IN,
            account = reply.account
        )

        WatchHandoffReply.SignedOut -> WatchHandoffReplyPayload(
            contractVersion = watchHandoffContractVersion,
            state = WatchHandoffReplyState.SIGNED_OUT,
            account = null
        )
    }
    return watchHandoffJson.encodeToString(WatchHandoffReplyPayload.serializer(), payload).encodeToByteArray()
}

/**
 * Sent when the phone cannot build a reply, including for a request of another contract version, so the
 * watch fails at once instead of waiting for a timeout.
 */
fun makeWatchHandoffFailureReply(): ByteArray {
    return ByteArray(size = 0)
}

fun decodeWatchHandoffReply(payload: ByteArray): WatchHandoffReply {
    if (payload.isEmpty()) {
        throw WatchHandoffPhoneReplyFailedException()
    }
    val text = payload.decodeToString()
    requireSupportedWatchHandoffContractVersion(text = text)
    val decoded = watchHandoffJson.decodeFromString(WatchHandoffReplyPayload.serializer(), text)
    return when (decoded.state) {
        WatchHandoffReplyState.SIGNED_IN -> WatchHandoffReply.SignedIn(
            account = requireNotNull(decoded.account) {
                "Watch handoff reply is signedIn but carries no account."
            }
        )

        WatchHandoffReplyState.SIGNED_OUT -> WatchHandoffReply.SignedOut
    }
}

private fun requireSupportedWatchHandoffContractVersion(text: String) {
    val envelope = watchHandoffJson.decodeFromString(WatchHandoffContractEnvelope.serializer(), text)
    if (envelope.contractVersion != watchHandoffContractVersion) {
        throw WatchHandoffUnsupportedContractVersionException(
            received = envelope.contractVersion,
            supported = watchHandoffContractVersion
        )
    }
}
