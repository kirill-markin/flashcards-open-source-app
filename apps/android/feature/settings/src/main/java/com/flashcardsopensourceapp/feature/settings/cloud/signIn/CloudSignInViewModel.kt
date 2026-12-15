package com.flashcardsopensourceapp.feature.settings.cloud.signIn

import android.content.Context
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.flashcardsopensourceapp.core.ui.TransientMessageController
import com.flashcardsopensourceapp.core.ui.nextAppTechnicalErrorReportId
import com.flashcardsopensourceapp.core.ui.renderTechnicalErrorDetails
import com.flashcardsopensourceapp.data.local.cloud.remote.CloudRemoteException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSignInReauthenticationRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudAccountDeletedException
import com.flashcardsopensourceapp.data.local.model.cloud.BoundCloudSourceRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeDestinationUnavailableException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudGuestUpgradeMode
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSendCodeResult
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkContext
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspacePostAuthRoute
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.CloudSocialSignInRepository
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsAuthMethod
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsAuthCodeRequestAction
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsAuthCodeRequestOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsAuthCodeVerificationOutcome
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsAuthGuestUpgradeOutcome
import com.flashcardsopensourceapp.data.local.repository.SyncRepository
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.SettingsStringResolver
import com.flashcardsopensourceapp.feature.settings.cloud.buildCloudPostAuthWorkspaceItems
import com.flashcardsopensourceapp.feature.settings.cloud.credentialRecovery.buildCloudPostAuthPendingSelection
import com.flashcardsopensourceapp.feature.settings.cloud.credentialRecovery.cloudPostAuthRecoveryErrorMessage
import com.flashcardsopensourceapp.feature.settings.cloud.credentialRecovery.cloudPostAuthRecoveryExceptionMessage
import com.flashcardsopensourceapp.feature.settings.cloud.workspaceSelectionTitle
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.CloudPostAuthFailureAction
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.CloudPostAuthMode
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.CloudPostAuthRetryAction
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.CloudPostAuthUiState
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.canRunCloudPostAuthFailureAction
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.cloudPostAuthFailureActionLabel
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.completeCloudPostAuthSyncOnly
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.completeCloudPostAuthWorkspaceSelection
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.failCloudPostAuth
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.finishCloudPostAuthSuccess
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.isCloudPostAuthProcessing
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.isInvalidCloudCredentialRecovery
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.prepareCloudPostAuthGuestLocalRecovery
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.prepareCloudPostAuthSyncOnly
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.prepareCloudPostAuthWorkspaceCompletion
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.requiresCloudGuestUpgrade
import com.flashcardsopensourceapp.feature.settings.cloud.postAuth.resolveCloudPostAuthFailureAction
import com.flashcardsopensourceapp.feature.settings.createSettingsStringResolver
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSignInFailureReason
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSignedOutReason
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.core.observability.analytics.PendingSignOutReport
import java.net.SocketTimeoutException
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

private val cloudSendCodeUserCorrectableErrorCodes: Set<String> = setOf(
    "INVALID_EMAIL",
    "RATE_LIMITED"
)

private val cloudVerifyCodeUserCorrectableErrorCodes: Set<String> = setOf(
    "OTP_CHALLENGE_CONSUMED",
    "OTP_CODE_INVALID",
    "OTP_SESSION_EXPIRED",
    "OTP_TOO_MANY_ATTEMPTS",
    "OTP_VERIFY_FAILED"
)

/**
 * [originSurface] is the product surface the person opened this sign-in from, and it is what
 * `signin_failed` reports — the entry point, never `signin` itself. Every entry point this client
 * has can now name one, including the credential-recovery gate, which the catalog gave its own
 * `credential_recovery` surface precisely because it replaces the app root rather than opening from
 * a screen and so used to be reportable only as no surface at all.
 *
 * It stays nullable regardless. The catalog leaves the set of sign-in entry points open on purpose:
 * a surface that grows a sign-in control and cannot be attributed must report no `screen` rather
 * than the nearest wrong one, because a wrong entry point is worse than a missing one.
 *
 * [signInStepSurface] is the other reading of `screen`, and the two are deliberately separate
 * arguments rather than one: `signin_code_requested` and `signin_succeeded` say where the person is
 * while the sign-in runs, which is the sign-in screen for every entry point that navigates to it
 * and `credential_recovery` for the gate that replaces the app root instead. It is not nullable,
 * because the catalog requires a surface on both steps and this client always knows which of the
 * two it is showing.
 */
class CloudSignInViewModel(
    private val cloudAccountRepository: CloudAccountRepository,
    private val syncRepository: SyncRepository,
    private val messageController: TransientMessageController,
    private val analytics: Analytics,
    private val originSurface: AnalyticsSurface?,
    private val signInStepSurface: AnalyticsSurface,
    private val strings: SettingsStringResolver,
    /**
     * Defaulted only so the unit tests, which construct this model directly, do not each have to
     * name it. Every production path goes through [createCloudSignInViewModelFactory], where the
     * parameter has no default and the process-wide instance has to be passed in.
     */
    private val pendingSignOutReport: PendingSignOutReport = PendingSignOutReport()
) : ViewModel() {
    private var socialRepository: CloudSocialSignInRepository? = null
    private var socialAttemptId: String? = null
    val acceptedSocialAttemptId: String?
        get() = socialAttemptId
    private var initiatingMethod: AnalyticsAuthMethod = AnalyticsAuthMethod.EMAIL
    private var sessionAcceptedReported: Boolean = false
    private var emailAttemptOpen: Boolean = false
    lateinit var providerSignIn: CloudProviderSignInController
        private set

    fun attachSocialRepository(repository: CloudSocialSignInRepository) {
        check(socialRepository == null)
        socialRepository = repository
        providerSignIn = CloudProviderSignInController(repository, viewModelScope, analytics, signInStepSurface, originSurface, strings) {
                attempt, method, context, selection ->
            socialAttemptId = attempt
            initiatingMethod = method
            val id = nextAuthAttemptId(draftState.value)
            draftState.update { startCloudVerifyCodeAttempt(it, id) }
            publishVerifiedLinkContext(id, context, false, false)
            if (selection != null && context.guestUpgradeMode != CloudGuestUpgradeMode.BOUND) {
                draftState.update { it.copy(pendingSelection = selection) }
            } else if (context.unavailableGuestUpgradeWorkspaceId != null) {
                val retry = CloudPostAuthRetryAction.RefreshGuestUpgradeWorkspaces(id, context)
                draftState.update { it.copy(retryAction = retry) }
                viewModelScope.launch { refreshGuestUpgradeWorkspaces(retry) }
            }
        }
    }
    private val draftState = MutableStateFlow(
        value = initialCloudSignInDraftState()
    )

    /**
     * Whether the sign-in the person opened this surface for still owes one `signin_failed`.
     * Reporting a failure and verifying the credentials both settle it, so a later dismissal cannot
     * add a second event for the same attempt.
     */
    private var isSignInAttemptOpen: Boolean = true

    /**
     * Whether the person is on the sign-in surface this model backs.
     *
     * `sendCode` and `verifyCode` run in the navigation host's scope rather than `viewModelScope`,
     * so a request outlives the surface: leaving on a hanging network would otherwise report the
     * abandonment and then the timeout, two events for one attempt. Two failures the person actually
     * saw stay two events, because the surface is present for both and neither is an abandonment.
     */
    private var isSignInSurfacePresent: Boolean = true

    private val isPostAuthFailureActionInFlightState = MutableStateFlow(value = false)
    private val shouldLeaveStalePostAuthState = MutableStateFlow(value = false)
    val shouldLeaveStalePostAuth: StateFlow<Boolean> = shouldLeaveStalePostAuthState.asStateFlow()

    /**
     * Whether the post-auth failure action — a log out, which waits for the analytics drain before
     * it clears the credential — is running.
     *
     * On this ViewModel rather than on the screen that shows it, and for the same reason the action
     * itself runs on [viewModelScope]: a configuration change disposes the composition, and a flag
     * remembered there would reset to `false` across exactly the rotation the action was moved here
     * to survive, re-enabling the button and Back while the sign-out is still running. This
     * ViewModel is scoped to the auth graph's back stack entry, which the configuration change does
     * not take with it.
     */
    val isPostAuthFailureActionInFlight: StateFlow<Boolean> =
        isPostAuthFailureActionInFlightState.asStateFlow()

    val uiState: StateFlow<CloudSignInUiState> = draftState.mapToStateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        transform = { draft ->
            CloudSignInUiState(
                email = draft.email,
                code = draft.code,
                isGuestUpgrade = draft.linkContext?.guestUpgradeMode != null,
                isSendingCode = draft.isSendingCode,
                isVerifyingCode = draft.isVerifyingCode,
                errorMessage = draft.errorMessage,
                errorTechnicalDetails = draft.errorTechnicalDetails,
                errorTechnicalDetailsReportId = draft.errorTechnicalDetailsReportId,
                challengeEmail = draft.challenge?.email
            )
        },
        initialValue = CloudSignInUiState(
            email = "",
            code = "",
            isGuestUpgrade = false,
            isSendingCode = false,
            isVerifyingCode = false,
            errorMessage = "",
            errorTechnicalDetails = null,
            errorTechnicalDetailsReportId = null,
            challengeEmail = null
        )
    )

    val postAuthUiState: StateFlow<CloudPostAuthUiState> = draftState.mapToStateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(stopTimeoutMillis = 5_000L),
        transform = { draft ->
            val isGuestLocalRecovery = draft.linkContext?.postAuthRoute ==
                CloudWorkspacePostAuthRoute.GUEST_LOCAL_RECOVERY
            CloudPostAuthUiState(
                mode = when {
                    draft.postAuthErrorMessage.isNotEmpty() -> CloudPostAuthMode.FAILED
                    draft.processingTitle.isNotEmpty() -> CloudPostAuthMode.PROCESSING
                    draft.pendingSelection != null -> CloudPostAuthMode.READY_TO_AUTO_LINK
                    draft.linkContext != null -> CloudPostAuthMode.CHOOSE_WORKSPACE
                    else -> CloudPostAuthMode.IDLE
                },
                verifiedEmail = draft.linkContext?.email,
                isGuestUpgrade = draft.linkContext?.guestUpgradeMode != null,
                isGuestLocalRecovery = isGuestLocalRecovery,
                workspaces = if (isGuestLocalRecovery) {
                    emptyList()
                } else {
                    buildCloudPostAuthWorkspaceItems(
                        preferredWorkspaceId = draft.linkContext?.preferredWorkspaceId,
                        workspaces = draft.linkContext?.workspaces ?: emptyList(),
                        strings = strings,
                        allowCreateNew = draft.linkContext?.let {
                            it.postAuthRoute == CloudWorkspacePostAuthRoute.NONE && it.guestUpgradeMode != CloudGuestUpgradeMode.BOUND
                        } == true
                    )
                },
                pendingWorkspaceTitle = if (isGuestLocalRecovery) {
                    null
                } else {
                    draft.pendingSelection?.let { selection ->
                        workspaceSelectionTitle(
                            selection = selection,
                            workspaces = draft.linkContext?.workspaces ?: emptyList(),
                            strings = strings
                        )
                    }
                },
                processingTitle = draft.processingTitle,
                processingMessage = draft.processingMessage,
                errorMessage = draft.postAuthErrorMessage,
                errorTechnicalDetails = draft.postAuthErrorTechnicalDetails,
                errorTechnicalDetailsReportId = draft.postAuthErrorTechnicalDetailsReportId,
                canRetry = draft.retryAction != null && draft.postAuthRecoveryBlocked.not(),
                canLogout = canRunCloudPostAuthFailureAction(draft = draft),
                failureActionLabel = cloudPostAuthFailureActionLabel(
                    resetAllowed = draft.postAuthResetAllowed,
                    strings = strings
                ),
                completionToken = draft.completionToken,
                needsGuestUpgradeReselection = draft.linkContext?.unavailableGuestUpgradeWorkspaceId != null,
                boundSourceRecoveryMessage = draft.linkContext?.boundSourceRecovery?.let {
                    strings.get(R.string.settings_post_auth_bound_keep_local_workspace)
                },
                canOpenLocalCards = draft.linkContext?.guestUpgradeMode == CloudGuestUpgradeMode.BOUND &&
                    draft.pendingSelection == null && draft.postAuthErrorMessage.isEmpty(),
                requiresFreshSignIn = draft.retryAction == CloudPostAuthRetryAction.SignInAgain
            )
        },
        initialValue = CloudPostAuthUiState(
            mode = CloudPostAuthMode.IDLE,
            verifiedEmail = null,
            isGuestUpgrade = false,
            isGuestLocalRecovery = false,
            workspaces = emptyList(),
            pendingWorkspaceTitle = null,
            processingTitle = "",
            processingMessage = "",
            errorMessage = "",
            errorTechnicalDetails = null,
            errorTechnicalDetailsReportId = null,
            canRetry = false,
            canLogout = false,
            failureActionLabel = strings.get(R.string.settings_logout),
            completionToken = null,
            needsGuestUpgradeReselection = false
        )
    )

    fun updateEmail(email: String) {
        draftState.update { state ->
            updateCloudSignInEmail(state = state, email = email)
        }
    }

    fun updateCode(code: String) {
        draftState.update { state ->
            updateCloudSignInCode(state = state, code = code)
        }
    }

    private fun nextAuthAttemptId(state: CloudSignInDraftState): Long {
        return nextCloudAuthAttemptId(state = state)
    }

    private fun technicalDetailsReportIdFor(
        source: String,
        technicalDetails: String?
    ): String? {
        if (technicalDetails.isNullOrBlank()) {
            return null
        }
        return nextAppTechnicalErrorReportId(source = source)
    }

    private fun CloudSignInErrorPresentation.withTechnicalDetailsReportId(
        source: String
    ): CloudSignInErrorPresentation {
        return copy(
            technicalDetailsReportId = technicalDetailsReportIdFor(
                source = source,
                technicalDetails = technicalDetails
            )
        )
    }

    private fun isCurrentAuthAttempt(authAttemptId: Long): Boolean {
        return draftState.value.authAttemptId == authAttemptId
    }

    private fun publishVerifiedLinkContext(
        authAttemptId: Long,
        linkContext: CloudWorkspaceLinkContext,
        isSendingCode: Boolean,
        isVerifyingCode: Boolean
    ): Boolean {
        if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
            return false
        }

        val pendingSelection = buildCloudPostAuthPendingSelection(linkContext = linkContext)
        val recoveryErrorMessage = cloudPostAuthRecoveryErrorMessage(
            linkContext = linkContext,
            pendingSelection = pendingSelection,
            strings = strings
        )
        draftState.update { state ->
            publishCloudVerifiedLinkContext(
                state = state,
                authAttemptId = authAttemptId,
                linkContext = linkContext,
                pendingSelection = pendingSelection,
                recoveryErrorMessage = recoveryErrorMessage,
                isSendingCode = isSendingCode,
                isVerifyingCode = isVerifyingCode
            )
        }
        isSignInAttemptOpen = false
        emailAttemptOpen = false
        return true
    }

    suspend fun sendCode(): CloudSendCodeNavigationOutcome {
        if (draftState.value.isSendingCode || draftState.value.isVerifyingCode) return CloudSendCodeNavigationOutcome.NoNavigation
        initiatingMethod = AnalyticsAuthMethod.EMAIL
        sessionAcceptedReported = false
        emailAttemptOpen = true
        socialAttemptId = null
        val authAttemptId = nextAuthAttemptId(draftState.value)
        draftState.update { state ->
            startCloudSendCodeAttempt(state = state, authAttemptId = authAttemptId)
        }
        return try {
            when (val result = cloudAccountRepository.sendCode(draftState.value.email)) {
                is CloudSendCodeResult.OtpRequired -> {
                    if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
                        return CloudSendCodeNavigationOutcome.NoNavigation
                    }
                    trackSignInStep(
                        authAttemptId = authAttemptId,
                        event = AnalyticsEvent.SignInCodeRequestedWithMethod(initiatingMethod, signInStepSurface)
                    )
                    analytics.track(AnalyticsEvent.AuthCodeRequestFinished(initiatingMethod,
                        AnalyticsAuthCodeRequestAction.INITIAL, AnalyticsAuthCodeRequestOutcome.ACCEPTED, signInStepSurface))
                    draftState.update { state ->
                        acceptCloudOtpChallenge(
                            state = state,
                            authAttemptId = authAttemptId,
                            challenge = result.challenge
                        )
                    }
                    CloudSendCodeNavigationOutcome.OtpRequired
                }

                is CloudSendCodeResult.Verified -> {
                    trackSignInStep(
                        authAttemptId = authAttemptId,
                        event = AnalyticsEvent.SignInSucceededWithMethod(initiatingMethod, signInStepSurface)
                    )
                    val linkContext = cloudAccountRepository.prepareVerifiedSignIn(result.credentials)
                    val didPublish = publishVerifiedLinkContext(
                        authAttemptId = authAttemptId,
                        linkContext = linkContext,
                        isSendingCode = false,
                        isVerifyingCode = false
                    )
                    if (didPublish) {
                        CloudSendCodeNavigationOutcome.Verified
                    } else {
                        CloudSendCodeNavigationOutcome.NoNavigation
                    }
                }
            }
        } catch (error: CancellationException) {
            draftState.update { state ->
                cancelCloudSendCodeAttempt(state = state, authAttemptId = authAttemptId)
            }
            throw error
        } catch (error: Exception) {
            if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
                return CloudSendCodeNavigationOutcome.NoNavigation
            }
            trackSignInFailed(reason = analyticsSignInFailureReason(error = error))
            analytics.track(AnalyticsEvent.AuthCodeRequestFinished(initiatingMethod,
                AnalyticsAuthCodeRequestAction.INITIAL, cloudCodeRequestOutcome(error), signInStepSurface))
            val errorPresentation = createSendCodeErrorPresentation(
                error = error,
                strings = strings
            ).withTechnicalDetailsReportId(source = "cloud-sign-in-send-code")
            draftState.update { state ->
                failCloudSendCode(
                    state = state,
                    authAttemptId = authAttemptId,
                    errorPresentation = errorPresentation
                )
            }
            CloudSendCodeNavigationOutcome.NoNavigation
        }
    }

    suspend fun verifyCode(): Boolean {
        if (draftState.value.isSendingCode || draftState.value.isVerifyingCode) return false
        val challenge = draftState.value.challenge
        val method = AnalyticsAuthMethod.EMAIL
        val authAttemptId = nextAuthAttemptId(draftState.value)
        draftState.update { state ->
            startCloudVerifyCodeAttempt(state = state, authAttemptId = authAttemptId)
        }
        if (challenge == null) {
            draftState.update { state ->
                failCloudVerifyCode(
                    state = state,
                    authAttemptId = authAttemptId,
                    errorPresentation = CloudSignInErrorPresentation(
                        message = strings.get(R.string.settings_sign_in_request_code_first),
                        technicalDetails = null,
                        technicalDetailsReportId = null
                    )
                )
            }
            return false
        }
        var proofVerified = false
        var verificationInvoked = false
        return try {
            analytics.track(AnalyticsEvent.AuthCodeSubmitted(method, signInStepSurface))
            val verified: () -> Unit = {
                proofVerified = true
                emailAttemptOpen = false
                trackSignInStep(authAttemptId, AnalyticsEvent.SignInSucceededWithMethod(method, signInStepSurface))
                analytics.track(AnalyticsEvent.AuthCodeVerificationFinished(method,
                    AnalyticsAuthCodeVerificationOutcome.VERIFIED, signInStepSurface))
            }
            val repository = socialRepository
            val linkContext = if (repository != null) repository.verifyEmailCode(
                challenge = challenge,
                code = draftState.value.code,
                onVerificationStarted = { verificationInvoked = true },
                onVerified = verified
            ) else cloudAccountRepository.verifyCode(
                challenge = challenge,
                code = draftState.value.code,
                onVerified = verified
            )
            publishVerifiedLinkContext(
                authAttemptId = authAttemptId,
                linkContext = linkContext,
                isSendingCode = false,
                isVerifyingCode = false
            )
        } catch (error: CancellationException) {
            draftState.update { state ->
                cancelCloudVerifyCodeAttempt(state = state, authAttemptId = authAttemptId)
            }
            throw error
        } catch (error: Exception) {
            if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
                return false
            }
            trackSignInFailed(reason = analyticsSignInFailureReason(error = error))
            if (verificationInvoked && !proofVerified) cloudCodeVerificationOutcome(error)?.let { outcome ->
                analytics.track(AnalyticsEvent.AuthCodeVerificationFinished(initiatingMethod, outcome, signInStepSurface))
            }
            val errorPresentation = createVerifyCodeErrorPresentation(
                error = error,
                strings = strings
            ).withTechnicalDetailsReportId(source = "cloud-sign-in-verify-code")
            draftState.update { state ->
                val failed = failCloudVerifyCode(
                    state = state,
                    authAttemptId = authAttemptId,
                    errorPresentation = errorPresentation
                )
                if (socialRepository != null &&
                    (proofVerified || (error as? CloudRemoteException)?.errorCode != "OTP_CODE_INVALID")) {
                    failed.copy(challenge = null, code = "", errorMessage = strings.get(R.string.settings_auth_fresh_email_code))
                } else failed
            }
            false
        }
    }

    fun reportEmailCodeFormShown() {
        analytics.track(AnalyticsEvent.AuthCodeFormShown(AnalyticsAuthMethod.EMAIL, signInStepSurface))
    }

    fun restoreAcceptedPostAuth(attemptId: String?) {
        if (draftState.value.authAttemptId != 0L) return
        viewModelScope.launch {
            restoreAcceptedPostAuth(CloudPostAuthRetryAction.RestoreAcceptedSignIn(attemptId))
        }
    }

    private suspend fun restoreAcceptedPostAuth(retry: CloudPostAuthRetryAction.RestoreAcceptedSignIn) {
        if (isCloudPostAuthProcessing(draftState.value)) return
        val authAttemptId = nextAuthAttemptId(draftState.value)
        draftState.update { state ->
            state.copy(
                authAttemptId = authAttemptId,
                processingTitle = strings.get(R.string.settings_post_auth_processing_title),
                postAuthErrorMessage = "",
                postAuthErrorTechnicalDetails = null,
                postAuthErrorTechnicalDetailsReportId = null,
                retryAction = retry
            )
        }
        val errorMessage = strings.get(R.string.settings_post_auth_setup_failed)
        val historyDeferral = syncRepository.deferPracticeHistoryForPostAuth()
        try {
            if (providerSignIn.restoreAcceptedSignIn(retry.attemptId)) return
            val cloudSettings = cloudAccountRepository.observeCloudSettings().first()
            if (!isCurrentAuthAttempt(authAttemptId)) return
            if (cloudSettings.cloudState == CloudAccountState.LINKED) {
                shouldLeaveStalePostAuthState.value = true
                return
            }
            draftState.update { state ->
                failCloudPostAuth(
                    state = state,
                    authAttemptId = authAttemptId,
                    errorMessage = strings.get(R.string.settings_auth_fresh_attempt),
                    errorTechnicalDetails = null,
                    errorTechnicalDetailsReportId = null,
                    recoveryErrorBlocked = true,
                    postAuthResetAllowed = false
                )
            }
        } catch (error: CancellationException) {
            failPostAuthCancellationIfStillProcessing(authAttemptId, errorMessage)
            throw error
        } catch (error: Exception) {
            val requiresFreshSignIn = error is BoundCloudSignInReauthenticationRequiredException || error is BoundCloudAccountDeletedException
            val details = if (requiresFreshSignIn) null else technicalDetailsFor(error)
            draftState.update { state ->
                failCloudPostAuth(
                    state = state,
                    authAttemptId = authAttemptId,
                    errorMessage = if (requiresFreshSignIn) boundSignInAgainMessage(error) else errorMessage,
                    errorTechnicalDetails = details,
                    errorTechnicalDetailsReportId = details?.let { technicalDetailsReportIdFor("cloud-post-auth-restore", it) },
                    recoveryErrorBlocked = requiresFreshSignIn,
                    postAuthResetAllowed = false,
                    requiresFreshSignIn = requiresFreshSignIn
                )
            }
        } finally {
            historyDeferral.close()
        }
    }

    suspend fun completePendingPostAuthIfNeeded() {
        val state = draftState.value
        val selection = state.pendingSelection ?: return
        val linkContext = state.linkContext ?: return
        if (isCloudPostAuthProcessing(state = state) || state.postAuthErrorMessage.isNotEmpty()) {
            return
        }
        completePostAuth(
            authAttemptId = state.authAttemptId,
            linkContext = linkContext,
            selection = selection
        )
    }

    fun startCompletePendingPostAuthIfNeeded() {
        viewModelScope.launch {
            completePendingPostAuthIfNeeded()
        }
    }

    suspend fun selectPostAuthWorkspace(selection: CloudWorkspaceLinkSelection) {
        val state = draftState.value
        val linkContext = state.linkContext ?: return
        completePostAuth(
            authAttemptId = state.authAttemptId,
            linkContext = linkContext,
            selection = selection
        )
    }

    fun startSelectPostAuthWorkspace(selection: CloudWorkspaceLinkSelection) {
        viewModelScope.launch {
            selectPostAuthWorkspace(selection = selection)
        }
    }

    suspend fun retryPostAuth() {
        val currentAttemptId = draftState.value.authAttemptId
        when (val retryAction = draftState.value.retryAction) {
            null, CloudPostAuthRetryAction.SignInAgain -> Unit
            is CloudPostAuthRetryAction.RestoreAcceptedSignIn -> restoreAcceptedPostAuth(retryAction)
            is CloudPostAuthRetryAction.CompleteCloudLink -> {
                if (retryAction.authAttemptId != currentAttemptId) {
                    return
                }
                completePostAuth(
                    authAttemptId = retryAction.authAttemptId,
                    linkContext = retryAction.linkContext,
                    selection = retryAction.selection
                )
            }
            is CloudPostAuthRetryAction.CompleteGuestUpgrade -> {
                if (retryAction.authAttemptId != currentAttemptId) {
                    return
                }
                completePostAuth(
                    authAttemptId = retryAction.authAttemptId,
                    linkContext = retryAction.linkContext,
                    selection = retryAction.selection
                )
            }
            is CloudPostAuthRetryAction.RefreshGuestUpgradeWorkspaces -> {
                refreshGuestUpgradeWorkspaces(retryAction)
            }
            is CloudPostAuthRetryAction.CompleteGuestLocalRecovery -> {
                if (retryAction.authAttemptId != currentAttemptId) {
                    return
                }
                completeGuestLocalRecovery(
                    authAttemptId = retryAction.authAttemptId,
                    linkContext = retryAction.linkContext
                )
            }
            is CloudPostAuthRetryAction.SyncOnly -> {
                if (retryAction.authAttemptId != currentAttemptId) {
                    return
                }
                runPostAuthSyncOnly(
                    authAttemptId = retryAction.authAttemptId,
                    workspaceTitle = retryAction.workspaceTitle
                )
            }
        }
    }

    fun startRetryPostAuth() {
        viewModelScope.launch {
            retryPostAuth()
        }
    }

    /**
     * The body runs on [viewModelScope] and the caller only joins it.
     *
     * The caller is a composable's `rememberCoroutineScope`, which a configuration change disposes;
     * the sign-out branch below emits an analytics row and then waits for a bounded drain before
     * `logout()` clears the credential, and a cancellation landing between the two would leave the
     * person signed in with a row already delivered. Joining a job owned by this ViewModel — which
     * outlives the composition — keeps the emit and the teardown together. Cancelling the join only
     * skips the caller's navigation.
     */
    suspend fun runPostAuthFailureAction() {
        viewModelScope.launch { runPostAuthFailureActionOnOwnScope() }.join()
    }

    private suspend fun runPostAuthFailureActionOnOwnScope() {
        val action: CloudPostAuthFailureAction =
            resolveCloudPostAuthFailureAction(draft = draftState.value) ?: return
        // The button is disabled and Back is closed while this runs, but the guard is still here:
        // `viewModelScope` dispatches on `Dispatchers.Main.immediate`, so this body runs eagerly on
        // the caller's thread up to its first suspension, and the flag below is set before any of
        // them. A second press therefore cannot get past this line, which on the LOGOUT branch is
        // the difference between one `signed_out` row and two.
        if (isPostAuthFailureActionInFlightState.value) {
            return
        }
        isPostAuthFailureActionInFlightState.value = true
        try {
            runPostAuthFailureActionBody(action = action)
        } finally {
            isPostAuthFailureActionInFlightState.value = false
        }
    }

    private suspend fun runPostAuthFailureActionBody(action: CloudPostAuthFailureAction) {
        when (action) {
            CloudPostAuthFailureAction.RESET_INVALID_RECOVERY -> {
                cloudAccountRepository.resetInvalidCloudCredentialRecoveryState()
                clearPostAuthState()
                messageController.showMessage(
                    message = strings.get(R.string.settings_post_auth_invalid_recovery_state_cleared_message)
                )
            }

            CloudPostAuthFailureAction.LOGOUT -> {
                // The deliberate sign-out this flow offers, reported at the press rather than at
                // the teardown: one press is one row, so no once-per-sign-out marker is needed. The
                // drain that follows is the last moment this and everything else queued can leave,
                // because the boundary inside `logout()` rotates `anonymous_id` and discards the
                // queue — see `AppGraph`'s `onCloudIdentityReset` hook. The sheet's log out button
                // shows its in-flight state for the wait, which the client bounds.
                //
                // [PendingSignOutReport] guards one narrow case and nothing else: `logout()` can
                // throw, the sheet invites another press, and the row for the first press has
                // already left. It is the process-wide instance rather than a field here because
                // the failed press is often the account screen's own Log out and this flow is where
                // the person retries it. It keys on nothing the teardown clears and the identity
                // boundary releases it once the credentials are gone.
                if (pendingSignOutReport.claim()) {
                    analytics.track(
                        event = AnalyticsEvent.SignedOut(
                            reason = AnalyticsSignedOutReason.USER_INITIATED,
                            screen = signInStepSurface
                        )
                    )
                }
                analytics.drainBeforeIdentityTeardown()
                cloudAccountRepository.logout()
                clearPostAuthState()
                messageController.showMessage(
                    message = strings.get(R.string.settings_sign_in_cancelled_message)
                )
            }
        }
    }

    fun cancelSignIn() {
        if (emailAttemptOpen) {
            analytics.track(AnalyticsEvent.SignInFailedWithMethod(
                AnalyticsAuthMethod.EMAIL, AnalyticsSignInFailureReason.CANCELLED, originSurface
            ))
            emailAttemptOpen = false
        } else if (socialRepository == null) reportSignInAbandonment()
        isSignInSurfacePresent = false
        clearPostAuthState()
    }

    /**
     * The person tapped *Sign in* on a surface that keeps this model across the whole flow, so a
     * fresh attempt starts on a clean draft.
     */
    fun startSignIn() {
        if (socialRepository != null) providerSignIn.resetEntry()
        clearPostAuthState()
        isSignInAttemptOpen = true
        isSignInSurfacePresent = true
    }

    /**
     * Clears the sign-in draft without recording an abandonment, and leaves the sign-in surface.
     *
     * Entering a surface that hosts sign-in and finishing a local erase both need a clean draft, and
     * neither is a person giving up: a composition entered on every configuration change and every
     * process start, and a completed erase, would otherwise fill the `cancelled` bucket on an
     * append-only table with rows that mean the opposite of what they say.
     *
     * Callers must put the surface back on its entry step in the same act, so the person is never
     * left mid-flow on a closed latch; `CloudCredentialRecoveryGateContainer` keeps the two
     * together in one helper for that reason.
     */
    fun resetSignInState() {
        clearPostAuthState()
        isSignInAttemptOpen = false
        isSignInSurfacePresent = false
    }

    private fun reportSignInAbandonment() {
        if (isSignInAttemptOpen.not()) {
            return
        }

        trackSignInFailed(reason = AnalyticsSignInFailureReason.CANCELLED)
    }

    /**
     * Reports one middle funnel step under [trackSignInFailed]'s two guards, for the same reasons:
     * a superseded attempt is not this attempt, and a request that outlives the surface must not
     * append a step behind the abandonment row that already closed the attempt.
     */
    private fun trackSignInStep(authAttemptId: Long, event: AnalyticsEvent) {
        if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
            return
        }

        if (isSignInSurfacePresent.not()) {
            return
        }

        analytics.track(event = event)
    }

    private fun trackSignInFailed(reason: AnalyticsSignInFailureReason) {
        if (isSignInSurfacePresent.not()) {
            return
        }

        isSignInAttemptOpen = false
        emailAttemptOpen = false
        analytics.track(
            event = AnalyticsEvent.SignInFailedWithMethod(
                method = initiatingMethod,
                reason = reason,
                screen = originSurface
            )
        )
    }

    fun acknowledgePostAuthCompletion() {
        draftState.update { state ->
            acknowledgeCloudPostAuthCompletion(state = state)
        }
    }

    private suspend fun completePostAuth(
        authAttemptId: Long,
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection
    ) {
        if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
            return
        }

        if (isCloudPostAuthProcessing(state = draftState.value)) {
            return
        }

        if (socialAttemptId == null && linkContext.postAuthRoute == CloudWorkspacePostAuthRoute.GUEST_LOCAL_RECOVERY) {
            require(selection is CloudWorkspaceLinkSelection.CreateNew) {
                "Guest local recovery must create the recovered linked workspace."
            }
            completeGuestLocalRecovery(
                authAttemptId = authAttemptId,
                linkContext = linkContext
            )
            return
        }

        draftState.update { state ->
            prepareCloudPostAuthWorkspaceCompletion(
                state = state,
                authAttemptId = authAttemptId,
                linkContext = linkContext,
                selection = selection,
                strings = strings
            )
        }

        if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
            return
        }

        var guestCompletionInvoked = false
        val historyDeferral = syncRepository.deferPracticeHistoryForPostAuth()
        try {
            val socialId = socialAttemptId
            val completion = if (socialId != null) {
                val workspace = requireNotNull(socialRepository).completeSignIn(socialId, selection,
                    onGuestCompletionStarted = { guestCompletionInvoked = true },
                    onGuestCompletionFinished = {
                        guestCompletionInvoked = false
                        if (isCurrentAuthAttempt(authAttemptId)) reportGuestUpgradeCompleted()
                    })
                com.flashcardsopensourceapp.feature.settings.cloud.postAuth.CloudPostAuthWorkspaceCompletion(
                    workspace.name, linkContext.postAuthRoute == CloudWorkspacePostAuthRoute.NONE
                )
            } else {
                val completed = completeCloudPostAuthWorkspaceSelection(
                    cloudAccountRepository = cloudAccountRepository,
                    linkContext = linkContext,
                    selection = selection,
                    onGuestCompletionStarted = { guestCompletionInvoked = true },
                    onGuestCompletionFinished = {
                        guestCompletionInvoked = false
                        if (isCurrentAuthAttempt(authAttemptId)) reportGuestUpgradeCompleted()
                    }
                )
                completed
            }
            reportAcceptedEmailSession()
            if (completion.requiresInitialSync) {
                runPostAuthSyncOnly(
                    authAttemptId = authAttemptId,
                    workspaceTitle = completion.workspaceTitle
                )
            } else {
                finishPostAuthSuccess(
                    authAttemptId = authAttemptId,
                    workspaceTitle = completion.workspaceTitle
                )
            }
        } catch (error: CancellationException) {
            failPostAuthCancellationIfStillProcessing(
                authAttemptId = authAttemptId,
                errorMessage = if (requiresCloudGuestUpgrade(linkContext = linkContext)) {
                    strings.get(R.string.settings_post_auth_guest_upgrade_failed)
                } else {
                    strings.get(R.string.settings_post_auth_setup_failed)
                }
            )
            throw error
        } catch (error: Exception) {
            if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
                return
            }
            if (guestCompletionInvoked) {
                analytics.track(AnalyticsEvent.AuthGuestUpgradeFinished(initiatingMethod,
                    when {
                        error is SocketTimeoutException -> AnalyticsAuthGuestUpgradeOutcome.TIMEOUT
                        error is android.database.sqlite.SQLiteException ||
                            error is java.io.FileNotFoundException ||
                            error is IOException && error.message?.startsWith("Encrypted cloud") == true ->
                            AnalyticsAuthGuestUpgradeOutcome.STORAGE_ERROR
                        error is IOException -> AnalyticsAuthGuestUpgradeOutcome.OFFLINE
                        error is CloudGuestUpgradeDestinationUnavailableException ||
                            error is CloudRemoteException && error.statusCode == 409 -> AnalyticsAuthGuestUpgradeOutcome.CONFLICT
                        else -> AnalyticsAuthGuestUpgradeOutcome.SERVER_ERROR
                    }, signInStepSurface))
            }
            if (error is BoundCloudSourceRecoveryRequiredException) {
                publishVerifiedLinkContext(authAttemptId, error.linkContext, isSendingCode = false, isVerifyingCode = false)
                return
            }
            if (error is CloudGuestUpgradeDestinationUnavailableException) {
                val retry = CloudPostAuthRetryAction.RefreshGuestUpgradeWorkspaces(
                    authAttemptId = authAttemptId,
                    linkContext = error.linkContextForReselection(linkContext)
                )
                draftState.update { it.copy(processingTitle = "", retryAction = retry) }
                refreshGuestUpgradeWorkspaces(retry)
                return
            }
            if (selection is CloudWorkspaceLinkSelection.Existing && selection.discardDemoOnly &&
                error is CloudRemoteException && error.statusCode == 409 &&
                error.errorCode == "GUEST_UPGRADE_DEMO_ONLY_NOT_ELIGIBLE") {
                draftState.update { state ->
                    if (state.authAttemptId != authAttemptId) state else state.copy(
                        linkContext = linkContext.copy(demoOnlyDestinationWorkspaceId = null),
                        pendingSelection = null,
                        processingTitle = "",
                        processingMessage = "",
                        postAuthErrorMessage = "",
                        retryAction = null
                    )
                }
                return
            }
            val recoveryError = error as? CloudCredentialRecoveryRequiredException
            val requiresFreshSignIn = error is BoundCloudSignInReauthenticationRequiredException || error is BoundCloudAccountDeletedException
            val errorPresentation = if (requiresFreshSignIn) {
                CloudPostAuthErrorPresentation(
                    message = boundSignInAgainMessage(error),
                    technicalDetails = null,
                    technicalDetailsReportId = null
                )
            } else if (recoveryError != null) {
                CloudPostAuthErrorPresentation(
                    message = cloudPostAuthRecoveryExceptionMessage(error = recoveryError, strings = strings),
                    technicalDetails = null,
                    technicalDetailsReportId = null
                )
            } else {
                val technicalDetails = technicalDetailsFor(error = error)
                CloudPostAuthErrorPresentation(
                    message = if (requiresCloudGuestUpgrade(linkContext = linkContext)) {
                        strings.get(R.string.settings_post_auth_guest_upgrade_failed)
                    } else {
                        strings.get(R.string.settings_post_auth_setup_failed)
                    },
                    technicalDetails = technicalDetails,
                    technicalDetailsReportId = technicalDetailsReportIdFor(
                        source = "cloud-post-auth-complete",
                        technicalDetails = technicalDetails
                    )
                )
            }
            draftState.update { state ->
                failCloudPostAuth(
                    state = state,
                    authAttemptId = authAttemptId,
                    errorMessage = errorPresentation.message,
                    errorTechnicalDetails = errorPresentation.technicalDetails,
                    errorTechnicalDetailsReportId = errorPresentation.technicalDetailsReportId,
                    recoveryErrorBlocked = recoveryError != null || requiresFreshSignIn,
                    postAuthResetAllowed = isInvalidCloudCredentialRecovery(error = recoveryError),
                    requiresFreshSignIn = requiresFreshSignIn
                )
            }
        } finally {
            historyDeferral.close()
        }
    }

    private fun boundSignInAgainMessage(error: Exception): String = strings.get(
        if (error is BoundCloudAccountDeletedException) R.string.settings_post_auth_bound_account_deleted
        else R.string.settings_post_auth_bound_sign_in_again
    )

    private suspend fun refreshGuestUpgradeWorkspaces(retry: CloudPostAuthRetryAction.RefreshGuestUpgradeWorkspaces) {
        val authAttemptId = retry.authAttemptId
        if (!isCurrentAuthAttempt(authAttemptId) || isCloudPostAuthProcessing(draftState.value)) {
            return
        }
        draftState.update { state ->
            state.copy(
                pendingSelection = null,
                processingTitle = strings.get(R.string.settings_post_auth_refreshing_workspaces),
                processingMessage = "",
                postAuthErrorMessage = "",
                postAuthErrorTechnicalDetails = null,
                postAuthErrorTechnicalDetailsReportId = null
            )
        }
        val errorMessage = strings.get(R.string.settings_post_auth_refresh_workspaces_failed)
        val historyDeferral = syncRepository.deferPracticeHistoryForPostAuth()
        try {
            val context = cloudAccountRepository.refreshGuestUpgradeWorkspaces(retry.linkContext, socialAttemptId)
            publishVerifiedLinkContext(authAttemptId, context, isSendingCode = false, isVerifyingCode = false)
        } catch (error: CancellationException) {
            failPostAuthCancellationIfStillProcessing(authAttemptId, errorMessage)
            throw error
        } catch (error: Exception) {
            val requiresFreshSignIn = error is BoundCloudSignInReauthenticationRequiredException || error is BoundCloudAccountDeletedException
            val details = if (requiresFreshSignIn) null else technicalDetailsFor(error)
            draftState.update { state ->
                failCloudPostAuth(
                    state = state,
                    authAttemptId = authAttemptId,
                    errorMessage = if (requiresFreshSignIn) boundSignInAgainMessage(error) else errorMessage,
                    errorTechnicalDetails = details,
                    errorTechnicalDetailsReportId = details?.let { technicalDetailsReportIdFor("cloud-post-auth-workspaces", it) },
                    recoveryErrorBlocked = requiresFreshSignIn,
                    postAuthResetAllowed = false,
                    requiresFreshSignIn = requiresFreshSignIn
                )
            }
        } finally {
            historyDeferral.close()
        }
    }

    private suspend fun completeGuestLocalRecovery(
        authAttemptId: Long,
        linkContext: CloudWorkspaceLinkContext
    ) {
        if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
            return
        }

        if (isCloudPostAuthProcessing(state = draftState.value)) {
            return
        }

        draftState.update { state ->
            prepareCloudPostAuthGuestLocalRecovery(
                state = state,
                authAttemptId = authAttemptId,
                linkContext = linkContext,
                strings = strings
            )
        }

        if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
            return
        }

        val historyDeferral = syncRepository.deferPracticeHistoryForPostAuth()
        try {
            val completion = completeCloudPostAuthWorkspaceSelection(
                cloudAccountRepository = cloudAccountRepository,
                linkContext = linkContext,
                selection = CloudWorkspaceLinkSelection.CreateNew(name = null),
                onGuestCompletionStarted = {},
                onGuestCompletionFinished = {}
            )
            finishPostAuthSuccess(
                authAttemptId = authAttemptId,
                workspaceTitle = completion.workspaceTitle
            )
        } catch (error: CancellationException) {
            failPostAuthCancellationIfStillProcessing(
                authAttemptId = authAttemptId,
                errorMessage = strings.get(R.string.settings_post_auth_guest_local_recovery_failed)
            )
            throw error
        } catch (error: BoundCloudAccountDeletedException) {
            failDeletedAccountSignIn(authAttemptId, error)
        } catch (error: Exception) {
            if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
                return
            }
            val recoveryError = error as? CloudCredentialRecoveryRequiredException
            val errorPresentation = if (recoveryError != null) {
                CloudPostAuthErrorPresentation(
                    message = cloudPostAuthRecoveryExceptionMessage(error = recoveryError, strings = strings),
                    technicalDetails = null,
                    technicalDetailsReportId = null
                )
            } else {
                val technicalDetails = technicalDetailsFor(error = error)
                CloudPostAuthErrorPresentation(
                    message = strings.get(R.string.settings_post_auth_guest_local_recovery_failed),
                    technicalDetails = technicalDetails,
                    technicalDetailsReportId = technicalDetailsReportIdFor(
                        source = "cloud-post-auth-guest-local-recovery",
                        technicalDetails = technicalDetails
                    )
                )
            }
            draftState.update { state ->
                failCloudPostAuth(
                    state = state,
                    authAttemptId = authAttemptId,
                    errorMessage = errorPresentation.message,
                    errorTechnicalDetails = errorPresentation.technicalDetails,
                    errorTechnicalDetailsReportId = errorPresentation.technicalDetailsReportId,
                    recoveryErrorBlocked = recoveryError != null,
                    postAuthResetAllowed = isInvalidCloudCredentialRecovery(error = recoveryError)
                )
            }
        } finally {
            historyDeferral.close()
        }
    }

    private suspend fun runPostAuthSyncOnly(
        authAttemptId: Long,
        workspaceTitle: String
    ) {
        if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
            return
        }

        if (
            isCloudPostAuthProcessing(state = draftState.value) &&
            draftState.value.processingTitle == strings.get(R.string.settings_post_auth_syncing_title)
        ) {
            return
        }

        draftState.update { state ->
            prepareCloudPostAuthSyncOnly(
                state = state,
                authAttemptId = authAttemptId,
                workspaceTitle = workspaceTitle,
                strings = strings
            )
        }

        if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
            return
        }

        val historyDeferral = syncRepository.deferPracticeHistoryForPostAuth()
        try {
            completeCloudPostAuthSyncOnly(syncRepository = syncRepository)
            if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
                return
            }
            finishPostAuthSuccess(
                authAttemptId = authAttemptId,
                workspaceTitle = workspaceTitle
            )
        } catch (error: CancellationException) {
            failPostAuthCancellationIfStillProcessing(
                authAttemptId = authAttemptId,
                errorMessage = strings.get(R.string.settings_post_auth_sync_failed)
            )
            throw error
        } catch (error: BoundCloudAccountDeletedException) {
            failDeletedAccountSignIn(authAttemptId, error)
        } catch (error: Exception) {
            if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
                return
            }
            val recoveryError = error as? CloudCredentialRecoveryRequiredException
            val errorPresentation = if (recoveryError != null) {
                CloudPostAuthErrorPresentation(
                    message = cloudPostAuthRecoveryExceptionMessage(error = recoveryError, strings = strings),
                    technicalDetails = null,
                    technicalDetailsReportId = null
                )
            } else {
                val technicalDetails = technicalDetailsFor(error = error)
                CloudPostAuthErrorPresentation(
                    message = strings.get(R.string.settings_post_auth_sync_failed),
                    technicalDetails = technicalDetails,
                    technicalDetailsReportId = technicalDetailsReportIdFor(
                        source = "cloud-post-auth-sync",
                        technicalDetails = technicalDetails
                    )
                )
            }
            draftState.update { state ->
                failCloudPostAuth(
                    state = state,
                    authAttemptId = authAttemptId,
                    errorMessage = errorPresentation.message,
                    errorTechnicalDetails = errorPresentation.technicalDetails,
                    errorTechnicalDetailsReportId = errorPresentation.technicalDetailsReportId,
                    recoveryErrorBlocked = recoveryError != null,
                    postAuthResetAllowed = isInvalidCloudCredentialRecovery(error = recoveryError)
                )
            }
        } finally {
            historyDeferral.close()
        }
    }

    private fun failDeletedAccountSignIn(authAttemptId: Long, error: BoundCloudAccountDeletedException) {
        draftState.update { state ->
            failCloudPostAuth(
                state = state,
                authAttemptId = authAttemptId,
                errorMessage = boundSignInAgainMessage(error),
                errorTechnicalDetails = null,
                errorTechnicalDetailsReportId = null,
                recoveryErrorBlocked = true,
                postAuthResetAllowed = false,
                requiresFreshSignIn = true
            )
        }
    }

    private fun failPostAuthCancellationIfStillProcessing(
        authAttemptId: Long,
        errorMessage: String
    ) {
        draftState.update { state ->
            if (state.authAttemptId != authAttemptId || state.processingTitle.isEmpty()) {
                state
            } else {
                failCloudPostAuth(
                    state = state,
                    authAttemptId = authAttemptId,
                    errorMessage = errorMessage,
                    errorTechnicalDetails = null,
                    errorTechnicalDetailsReportId = null,
                    recoveryErrorBlocked = false,
                    postAuthResetAllowed = false
                )
            }
        }
    }

    private suspend fun finishPostAuthSuccess(
        authAttemptId: Long,
        workspaceTitle: String
    ) {
        if (isCurrentAuthAttempt(authAttemptId = authAttemptId).not()) {
            return
        }
        val socialId = socialAttemptId
        if (socialId != null) {
            requireNotNull(socialRepository).completeSignInHint(socialId)
        } else {
            draftState.value.linkContext?.let { context -> socialRepository?.completeEmailSignInHint(context) }
        }
        reportAcceptedEmailSession()
        analytics.track(AnalyticsEvent.AuthAccountReady(initiatingMethod, signInStepSurface))
        draftState.update { state ->
            finishCloudPostAuthSuccess(
                state = state,
                authAttemptId = authAttemptId,
                completionToken = System.currentTimeMillis()
            )
        }
        messageController.showMessage(
            message = strings.get(R.string.settings_post_auth_signed_in_and_synced, workspaceTitle)
        )
    }

    private fun clearPostAuthState() {
        emailAttemptOpen = false
        socialAttemptId = null
        initiatingMethod = AnalyticsAuthMethod.EMAIL
        sessionAcceptedReported = false
        draftState.update { state ->
            clearCloudPostAuthDraftState(state = state)
        }
    }

    private fun reportGuestUpgradeCompleted() {
        analytics.track(AnalyticsEvent.AuthGuestUpgradeFinished(
            initiatingMethod, AnalyticsAuthGuestUpgradeOutcome.COMPLETED, signInStepSurface
        ))
    }

    private fun reportAcceptedEmailSession() {
        if (socialAttemptId == null && !sessionAcceptedReported) {
            analytics.track(AnalyticsEvent.AuthSessionAccepted(initiatingMethod, signInStepSurface))
            sessionAcceptedReported = true
        }
    }
}

private fun createSendCodeErrorPresentation(
    error: Exception,
    strings: SettingsStringResolver
): CloudSignInErrorPresentation {
    val expectedUserFailureMessage = expectedCloudSendCodeUserFailureMessage(
        error = error,
        strings = strings
    )
    return when {
        expectedUserFailureMessage != null -> {
            CloudSignInErrorPresentation(
                message = expectedUserFailureMessage,
                technicalDetails = null,
                technicalDetailsReportId = null
            )
        }

        isCloudTransportFailure(error = error) -> {
            CloudSignInErrorPresentation(
                message = strings.get(R.string.settings_sign_in_send_code_transport_failed),
                technicalDetails = technicalDetailsFor(error = error),
                technicalDetailsReportId = null
            )
        }

        else -> {
            CloudSignInErrorPresentation(
                message = strings.get(R.string.settings_sign_in_send_code_failed),
                technicalDetails = technicalDetailsFor(error = error),
                technicalDetailsReportId = null
            )
        }
    }
}

private fun createVerifyCodeErrorPresentation(
    error: Exception,
    strings: SettingsStringResolver
): CloudSignInErrorPresentation {
    return when {
        isExpectedCloudVerifyCodeUserFailure(error = error) -> {
            CloudSignInErrorPresentation(
                message = strings.get(R.string.settings_sign_in_verify_failed),
                technicalDetails = null,
                technicalDetailsReportId = null
            )
        }

        isCloudTransportFailure(error = error) -> {
            CloudSignInErrorPresentation(
                message = strings.get(R.string.settings_sign_in_verify_transport_failed),
                technicalDetails = technicalDetailsFor(error = error),
                technicalDetailsReportId = null
            )
        }

        else -> {
            CloudSignInErrorPresentation(
                message = strings.get(R.string.settings_sign_in_verify_failed),
                technicalDetails = technicalDetailsFor(error = error),
                technicalDetailsReportId = null
            )
        }
    }
}

private fun expectedCloudSendCodeUserFailureMessage(
    error: Exception,
    strings: SettingsStringResolver
): String? {
    val remoteError = error as? CloudRemoteException ?: return null
    if (remoteError.statusCode !in 400..499) {
        return null
    }
    val errorCode = remoteError.errorCode ?: return null
    if (errorCode !in cloudSendCodeUserCorrectableErrorCodes) {
        return null
    }
    return when (errorCode) {
        "INVALID_EMAIL" -> strings.get(R.string.settings_sign_in_send_code_invalid_email)
        "RATE_LIMITED" -> strings.get(R.string.settings_sign_in_send_code_rate_limited)
        else -> strings.get(R.string.settings_sign_in_send_code_failed)
    }
}

private fun isExpectedCloudVerifyCodeUserFailure(error: Exception): Boolean {
    val remoteError = error as? CloudRemoteException ?: return false
    val errorCode = remoteError.errorCode ?: return false
    return remoteError.statusCode in 400..499 &&
        errorCode in cloudVerifyCodeUserCorrectableErrorCodes
}

private fun isCloudTransportFailure(error: Exception): Boolean {
    return error is IOException
}

private fun technicalDetailsFor(error: Exception): String {
    return renderTechnicalErrorDetails(error = error)
}

fun createCloudSignInViewModelFactory(
    cloudAccountRepository: CloudAccountRepository,
    cloudSocialSignInRepository: CloudSocialSignInRepository,
    syncRepository: SyncRepository,
    messageController: TransientMessageController,
    analytics: Analytics,
    pendingSignOutReport: PendingSignOutReport,
    originSurface: AnalyticsSurface?,
    signInStepSurface: AnalyticsSurface,
    applicationContext: Context
): ViewModelProvider.Factory {
    return viewModelFactory {
        initializer {
            CloudSignInViewModel(
                cloudAccountRepository = cloudAccountRepository,
                syncRepository = syncRepository,
                messageController = messageController,
                analytics = analytics,
                originSurface = originSurface,
                signInStepSurface = signInStepSurface,
                strings = createSettingsStringResolver(context = applicationContext),
                pendingSignOutReport = pendingSignOutReport
            ).also { it.attachSocialRepository(cloudSocialSignInRepository) }
        }
    }
}

private const val maxAnalyticsSignInFailureCauseDepth: Int = 8

/** Maps a sign-in failure onto the closed reason set the server catalog declares. */
private fun analyticsSignInFailureReason(error: Throwable): AnalyticsSignInFailureReason {
    var currentError: Throwable? = error
    var depth = 0
    while (currentError != null && depth < maxAnalyticsSignInFailureCauseDepth) {
        val inspectedError: Throwable = currentError
        when (inspectedError) {
            is SocketTimeoutException -> return AnalyticsSignInFailureReason.OFFLINE
            is IOException -> return AnalyticsSignInFailureReason.OFFLINE
            is CloudRemoteException -> return analyticsCloudSignInFailureReason(error = inspectedError)
            else -> Unit
        }
        currentError = inspectedError.cause
        depth += 1
    }
    return AnalyticsSignInFailureReason.SERVER_ERROR
}

private fun analyticsCloudSignInFailureReason(error: CloudRemoteException): AnalyticsSignInFailureReason {
    if (error.statusCode == 429) {
        return AnalyticsSignInFailureReason.RATE_LIMITED
    }

    return when (error.errorCode) {
        "OTP_CODE_INVALID", "INVALID_EMAIL" -> AnalyticsSignInFailureReason.INVALID_CODE
        "OTP_SESSION_EXPIRED" -> AnalyticsSignInFailureReason.EXPIRED_CODE
        "OTP_CHALLENGE_CONSUMED" -> AnalyticsSignInFailureReason.CODE_ALREADY_USED
        "OTP_TOO_MANY_ATTEMPTS", "RATE_LIMITED" -> AnalyticsSignInFailureReason.RATE_LIMITED
        else -> AnalyticsSignInFailureReason.SERVER_ERROR
    }
}

private fun <Input, Output> Flow<Input>.mapToStateIn(
    scope: CoroutineScope,
    started: SharingStarted,
    transform: suspend (Input) -> Output,
    initialValue: Output
): StateFlow<Output> {
    return this.map(transform).stateIn(
        scope = scope,
        started = started,
        initialValue = initialValue
    )
}
