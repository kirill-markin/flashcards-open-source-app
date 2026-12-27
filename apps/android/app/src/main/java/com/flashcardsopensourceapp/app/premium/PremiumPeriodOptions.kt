package com.flashcardsopensourceapp.app.premium

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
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
    Column(Modifier.fillMaxWidth().selectableGroup()) {
        for (period in listOf(Period.ANNUAL, Period.MONTHLY)) {
            val quote = quotes[period]
            val active = period == selected
            val annual = period == Period.ANNUAL
            Row(
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .testTag("premium_period_${period.wireValue}")
                    .selectable(
                        selected = active,
                        enabled = enabled && quote != null,
                        role = Role.RadioButton,
                        onClick = { onSelect(period) }
                    ),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                RadioButton(selected = active, onClick = null, enabled = enabled && quote != null)
                if (quote == null) {
                    Text(
                        stringResource(if (annual) R.string.premium_annual_unavailable else R.string.premium_monthly_unavailable),
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                } else {
                    val price = quote.recurringPrice(resources)
                    Column {
                        Text(
                            price,
                            style = MaterialTheme.typography.titleLarge,
                            modifier = Modifier.testTag(if (active) "premium_price" else "premium_${period.wireValue}_price")
                                .observePrice(price, quote.formattedPrice, onVisible)
                        )
                        if (annual) {
                            val comparison = remember(quotes, resources.configuration.locales[0]) {
                                annualComparison(quote, quotes[Period.MONTHLY], resources)
                            }
                            if (comparison != null) {
                                Text(
                                    comparison,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.testTag("premium_annual_comparison")
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
