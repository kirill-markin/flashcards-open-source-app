package com.flashcardsopensourceapp.feature.ai.ui

import androidx.compose.foundation.lazy.LazyListLayoutInfo

internal const val aiConversationAutoScrollBottomThresholdPx: Int = 12

internal fun aiConversationDistanceToBottomPx(layoutInfo: LazyListLayoutInfo): Int? {
    val lastItem = layoutInfo.visibleItemsInfo.lastOrNull()
        ?.takeIf { it.index == layoutInfo.totalItemsCount - 1 }
        ?: return null
    val paddedContentEnd = lastItem.offset + lastItem.size + layoutInfo.afterContentPadding
    return (paddedContentEnd - layoutInfo.viewportEndOffset).coerceAtLeast(0)
}
