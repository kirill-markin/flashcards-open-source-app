package com.flashcardsopensourceapp.app.premium

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.app.R
import com.flashcardsopensourceapp.app.store.PremiumQuote
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSubscriptionPeriod as Period

@Composable
internal fun PremiumPeriodOptions(
    quotes: Map<Period, PremiumQuote>,
    selected: Period,
    enabled: Boolean,
    onSelect: (Period) -> Unit,
    onVisible: (() -> Unit)?
) {
    val resources = LocalResources.current
    val colors = MaterialTheme.colorScheme
    val comparison = remember(quotes, resources.configuration.locales[0]) {
        quotes[Period.ANNUAL]?.let { annualComparison(it, quotes[Period.MONTHLY], resources) }
    }
    Column(Modifier.fillMaxWidth().selectableGroup(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (period in listOf(Period.ANNUAL, Period.MONTHLY)) {
            val quote = quotes[period]
            val active = period == selected
            val annual = period == Period.ANNUAL
            val selectable = enabled && quote != null
            Surface(
                shape = MaterialTheme.shapes.large,
                color = if (active) colors.primary.copy(alpha = 0.1f).compositeOver(colors.surface)
                    else colors.surfaceContainerHigh,
                border = if (active) BorderStroke(2.dp, offerAccent()) else BorderStroke(1.dp, colors.outlineVariant)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().heightIn(min = 54.dp)
                        .testTag("premium_period_${period.wireValue}")
                        .selectable(selected = active, enabled = selectable, role = Role.RadioButton, onClick = { onSelect(period) })
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    RadioButton(
                        selected = active, onClick = null, enabled = selectable,
                        colors = RadioButtonDefaults.colors(selectedColor = offerAccent())
                    )
                    if (quote == null) {
                        Text(
                            stringResource(if (annual) R.string.premium_annual_unavailable else R.string.premium_monthly_unavailable),
                            color = colors.onSurfaceVariant
                        )
                    } else {
                        PeriodQuote(quote, if (annual) comparison else null, active, onVisible)
                    }
                }
            }
        }
    }
}

@Composable
private fun PeriodQuote(
    quote: PremiumQuote,
    comparison: AnnualComparison?,
    active: Boolean,
    onVisible: (() -> Unit)?
) {
    val price = quote.recurringPrice(LocalResources.current)
    FlowRow(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalArrangement = Arrangement.spacedBy(4.dp)
    ) {
        FlowRow(
            modifier = Modifier.align(Alignment.CenterVertically).padding(end = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            Text(
                stringResource(if (quote.period == Period.ANNUAL) R.string.premium_annual else R.string.premium_monthly),
                style = MaterialTheme.typography.titleMedium
            )
            comparison?.savings?.let { savings ->
                Surface(
                    color = MaterialTheme.colorScheme.primary.copy(alpha = 0.13f),
                    contentColor = MaterialTheme.colorScheme.onSurface,
                    shape = MaterialTheme.shapes.small
                ) {
                    Text(
                        savings, style = MaterialTheme.typography.labelSmall,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 3.dp).testTag("premium_annual_savings")
                    )
                }
            }
        }
        Column(horizontalAlignment = Alignment.End) {
            Text(
                price, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold,
                textAlign = TextAlign.End,
                modifier = Modifier.testTag(if (active) "premium_price" else "premium_${quote.period.wireValue}_price")
                    .observePrice(price, quote.formattedPrice, onVisible)
            )
            if (comparison != null) {
                Text(
                    comparison.equivalent, style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.End,
                    modifier = Modifier.testTag("premium_annual_comparison")
                )
            }
        }
    }
}
