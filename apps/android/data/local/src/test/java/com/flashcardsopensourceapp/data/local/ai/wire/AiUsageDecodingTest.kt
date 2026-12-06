package com.flashcardsopensourceapp.data.local.ai.wire

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AiUsageDecodingTest {
    @Test
    fun standaloneRemainingMessagesCanExceedTheIntRange() {
        val largestServerCap = 9_007_199_254_740_991L
        val usage = decodeAiUsageStatus(usageResponse(largestServerCap.toString()))

        assertEquals(largestServerCap, usage.remainingMessages)
    }

    @Test
    fun uncappedUsageKeepsTheNullRemainingBalance() {
        assertNull(decodeAiUsageStatus(usageResponse("null")).remainingMessages)
    }

    private fun usageResponse(remainingMessages: String): String = """
        {
            "usage": {
                "monthEndsAt": "2027-01-01T00:00:00.000Z",
                "remainingMessages": $remainingMessages,
                "ownKeyMessages": 0
            },
            "premiumAiMonthlyMessages": null
        }
    """.trimIndent()
}
