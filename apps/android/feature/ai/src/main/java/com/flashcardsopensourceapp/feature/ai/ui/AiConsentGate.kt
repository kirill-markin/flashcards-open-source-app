package com.flashcardsopensourceapp.feature.ai.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedListItem
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.feature.ai.AiChatImpression
import com.flashcardsopensourceapp.feature.ai.AiPendingImport
import com.flashcardsopensourceapp.feature.ai.LocalAiChatAnalytics
import com.flashcardsopensourceapp.feature.ai.R
import com.flashcardsopensourceapp.feature.ai.aiConsentAcceptTag
import com.flashcardsopensourceapp.feature.ai.formatAiConsentWorkspaceDisclosureText
import com.flashcardsopensourceapp.core.ui.currentResourceLocale
import com.flashcardsopensourceapp.feature.settings.R as SettingsR
import com.flashcardsopensourceapp.feature.settings.openExternalUrl

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
internal fun ConsentGate(
    currentWorkspaceName: String,
    pendingImport: AiPendingImport?,
    onAcceptConsent: () -> Unit,
    modifier: Modifier
) {
    val context = LocalContext.current
    val locale = currentResourceLocale(resources = context.resources)
    val privacyUrl = stringResource(id = SettingsR.string.flashcards_privacy_policy_url)
    val termsUrl = stringResource(id = SettingsR.string.flashcards_terms_of_service_url)
    val supportUrl = stringResource(id = SettingsR.string.flashcards_support_url)
    val workspaceDisclosureTemplate = stringResource(id = R.string.ai_consent_workspace_disclosure)
    LocalAiChatAnalytics.current?.let { chat ->
        AiChatImpression(reported = chat.consentReported) {
            chat.tracker.track(AnalyticsEvent.AiConsentShown(AnalyticsSurface.AI))
        }
    }

    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier.fillMaxSize().verticalScroll(rememberScrollState())
    ) {
        Card(
            shape = MaterialTheme.shapes.extraLarge,
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
            modifier = Modifier
                .fillMaxWidth()
                .padding(20.dp)
        ) {
            Column(
                verticalArrangement = Arrangement.spacedBy(16.dp),
                modifier = Modifier.padding(24.dp)
            ) {
                Surface(
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.secondaryContainer
                ) {
                    Box(modifier = Modifier.size(56.dp), contentAlignment = Alignment.Center) {
                        Icon(
                            painter = painterResource(id = R.drawable.ms_lock_filled),
                            contentDescription = null,
                            modifier = Modifier.size(27.dp)
                        )
                    }
                }
                Text(
                    text = stringResource(id = R.string.ai_consent_title),
                    style = MaterialTheme.typography.headlineMediumEmphasized,
                    fontWeight = FontWeight.Bold
                )
                Text(
                    text = stringResource(id = R.string.ai_consent_warning),
                    color = MaterialTheme.colorScheme.onSurface
                )
                Text(
                    text = formatAiConsentWorkspaceDisclosureText(
                        template = workspaceDisclosureTemplate,
                        currentWorkspaceName = currentWorkspaceName,
                        locale = locale
                    ),
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                if (pendingImport != null) {
                    Text(stringResource(id = R.string.ai_import_consent_disclosure))
                    Text(pendingImport.fileNames.joinToString(separator = "\n"))
                }
                Button(
                    onClick = onAcceptConsent,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 56.dp)
                        .testTag(tag = aiConsentAcceptTag)
                ) {
                    Text(
                        text = stringResource(id = R.string.ai_consent_accept),
                        style = MaterialTheme.typography.titleMediumEmphasized
                    )
                }

                if (pendingImport != null) {
                    TextButton(onClick = pendingImport.onCancel, modifier = Modifier.fillMaxWidth()) {
                        Text(stringResource(id = R.string.ai_import_cancel))
                    }
                }
                val links = listOf(
                    R.string.ai_privacy_policy to privacyUrl,
                    R.string.ai_terms_of_service to termsUrl,
                    R.string.ai_support to supportUrl
                )
                Column(verticalArrangement = Arrangement.spacedBy(ListItemDefaults.SegmentedGap)) {
                    links.forEachIndexed { index, (label, url) ->
                        SegmentedListItem(
                            onClick = { openExternalUrl(context = context, url = url) },
                            modifier = Modifier.semantics { role = Role.Button },
                            shapes = ListItemDefaults.segmentedShapes(index, links.size),
                            colors = ListItemDefaults.segmentedColors(
                                containerColor = MaterialTheme.colorScheme.surfaceContainerHigh
                            ),
                            trailingContent = {
                                Icon(
                                    painter = painterResource(id = R.drawable.ms_open_in_new),
                                    contentDescription = null,
                                    modifier = Modifier.size(20.dp)
                                )
                            }
                        ) {
                            Text(
                                text = stringResource(id = label),
                                style = MaterialTheme.typography.titleSmall
                            )
                        }
                    }
                }
            }
        }
    }
}
