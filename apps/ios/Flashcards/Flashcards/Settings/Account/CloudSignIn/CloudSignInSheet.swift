import SwiftUI

/**
 * The sign-in sheet's content, which SwiftUI may destroy and rebuild while the sheet stays on
 * screen. Everything that describes the attempt lives in `store.cloudSignInAttempt` so that rebuild
 * is invisible to the person; only what describes this view instance is `@State` here.
 */
struct CloudSignInSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore

    let presentationContext: CloudSignInPresentationContext

    @State private var technicalErrorPresentation: TechnicalErrorPresentation?
    @State private var isLogoutConfirmationPresented: Bool = false
    @State private var hasRecordedSurfacePresence: Bool = false

    init(presentationContext: CloudSignInPresentationContext) {
        self.presentationContext = presentationContext
    }

    private enum SignInStep: Hashable {
        case email
        case code
    }

    var body: some View {
        ZStack {
            if self.store.cloudSignInAttempt.postAuthLoadingState != nil {
                CloudPostAuthLoadingSheet()
            } else if self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationState != nil {
                CloudPostAuthGuestLocalRecoveryPreparationSheet()
            } else if let syncState = self.store.cloudSignInAttempt.postAuthSyncState {
                CloudPostAuthSyncSheet(operation: syncState.operation)
            } else if let failureState = self.store.cloudSignInAttempt.postAuthFailureState {
                CloudPostAuthFailureSheet(
                    state: failureState,
                    isRetryDisabled: self.store.cloudSignInAttempt.isPostAuthActionInFlight,
                    allowsCloseAction: failureState.allowsAccountExitActions
                        || self.presentationContext == .credentialRecoveryGate,
                    allowsLogoutAction: failureState.allowsAccountExitActions && self.isStandardPresentation,
                    isLogoutInFlight: self.store.cloudSignInAttempt.isLoggingOut,
                    onRetry: { self.retryPostAuthFailure(failureState) },
                    onClose: { self.dismiss() },
                    onLogout: { self.isLogoutConfirmationPresented = true }
                )
                .environment(self.store)
            } else if let recoveryState = self.store.cloudSignInAttempt.postAuthRecoveryNeededState {
                CloudPostAuthRecoveryNeededSheet(
                    state: recoveryState,
                    allowsLogoutAction: self.isStandardPresentation && self.store.cloudSignInAttempt.verifiedMethod != nil,
                    isLogoutInFlight: self.store.cloudSignInAttempt.isLoggingOut,
                    onClose: { self.dismiss() },
                    onLogout: { self.isLogoutConfirmationPresented = true }
                )
            } else if let linkContext = self.store.cloudSignInAttempt.workspaceLinkContext {
                CloudWorkspaceSelectionSheet(
                    linkContext: linkContext,
                    isSelectionDisabled: self.store.cloudSignInAttempt.isPostAuthActionInFlight,
                    onSelection: { self.completeLink(linkContext: linkContext, selection: $0) }
                )
                .environment(self.store)
            } else if self.store.cloudSignInAttempt.isMailboxPresented {
                let attemptId = self.store.cloudSignInAttempt.id
                CloudMailboxVerificationSheet(
                    attemptId: attemptId,
                    screen: self.presentationContext.signInStepSurface,
                    onVerified: { self.handleVerifiedAuthContext($0, attemptId: attemptId) }
                )
                .environment(self.store)
            } else {
                self.signInForm
            }
        }
        .accessibilityIdentifier(UITestIdentifier.cloudSignInScreen)
        .interactiveDismissDisabled(
            self.store.cloudSignInAttempt.isPostAuthActionInFlight || self.store.cloudSignInAttempt.isLoggingOut
                || (self.store.cloudSignInAttempt.isMailboxPresented && self.store.cloudSignInAttempt.isNativeRequestInFlight)
                || self.store.cloudSignInAttempt.postAuthFailureState?.kind == .guestLocalRecovery
                || self.store.cloudSignInAttempt.workspaceLinkContext != nil
        )
        .onChange(of: self.store.cloudSignInAttempt.isMailboxPresented) { _, isPresented in
            if !isPresented && !self.store.cloudSignInAttempt.usesNativeSession {
                self.store.cloudNativeSignIn.resetPendingSignIn()
            }
        }
        .alert(aiSettingsLocalized("settings.account.status.logoutAlertTitle", "Log out and clear this device?"), isPresented: self.$isLogoutConfirmationPresented) {
            Button(aiSettingsLocalized("common.cancel", "Cancel"), role: .cancel) {}
            Button(aiSettingsLocalized("settings.account.status.logOut", "Log out"), role: .destructive) {
                self.logoutAndDismiss {
                    try await self.store.signOutCloudAccountFromPressedControl(screen: .signin)
                }
            }
        } message: {
            Text(aiSettingsLocalized("settings.account.status.logoutAlertMessage", "All local workspaces and synced data will be removed from this device."))
        }
        .sheet(item: self.$technicalErrorPresentation) { presentation in
            TechnicalErrorSheet(
                presentation: presentation,
                onClose: {
                    self.technicalErrorPresentation = nil
                }
            )
        }
        .onChange(of: self.store.cloudSignInAttempt.postAuthSyncState?.id, initial: true) { _, _ in
            guard let sync = self.store.cloudSignInAttempt.postAuthSyncState,
                  sync.resumedGuestUpgrade != nil,
                  !self.store.cloudSignInAttempt.isCompleted,
                  self.store.cloudSignInAttempt.postAuthSyncTask?.stateId != sync.id else { return }
            self.startPostAuthSyncTask(sync)
        }
        .onChange(of: self.store.cloudSignInAttempt.isCompleted, initial: true) { _, isCompleted in
            guard isCompleted else {
                return
            }

            self.dismiss()
        }
        .onAppear {
            self.recordSurfacePresenceIfNeeded()
        }
        .onDisappear {
            self.clearSurfacePresenceIfNeeded()
        }
    }

    private var signInPath: Binding<[SignInStep]> {
        Binding(
            get: {
                guard self.store.cloudSignInAttempt.isEmailSelected else { return [] }
                return self.store.cloudSignInAttempt.otpSheetState == nil ? [.email] : [.email, .code]
            },
            set: { path in
                guard !self.store.cloudSignInAttempt.isMethodChangeBlocked else { return }
                if !path.contains(.code) {
                    self.store.cloudSignInAttempt.otpSheetState = nil
                }
                self.store.cloudSignInAttempt.isEmailSelected = path.contains(.email)
            }
        )
    }

    private var signInForm: some View {
        NavigationStack(path: self.signInPath) {
            ReadableContentLayout(
                maxWidth: flashcardsReadableFormMaxWidth,
                horizontalPadding: 0
            ) {
                Form {
                    self.authErrorSection
                    CloudNativeSignInOptions(
                        screen: self.presentationContext.signInStepSurface,
                        onVerified: { context in
                            self.handleVerifiedAuthContext(context, attemptId: self.store.cloudSignInAttempt.id)
                        }
                    )
                }
            }
            .navigationTitle(aiSettingsLocalized("settings.account.cloudSignIn.unifiedTitle", "Sign in or create an account"))
            .navigationBarTitleDisplayMode(.inline)
            .accessibilityIdentifier(UITestIdentifier.cloudSignInScreen)
            .toolbar { self.closeToolbar }
            .navigationDestination(for: SignInStep.self) { step in
                switch step {
                case .email:
                    self.emailForm
                case .code:
                    self.codeForm
                }
            }
        }
    }

    private var closeToolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Button(aiSettingsLocalized("common.close", "Close")) {
                self.dismiss()
            }
            .disabled(
                self.store.cloudSignInAttempt.isSendingCode
                    || self.store.cloudSignInAttempt.isNativeRequestInFlight
                    || self.store.cloudSignInAttempt.isVerifyingOtpCode
                    || self.store.cloudSignInAttempt.isResendingOtpCode
                    || self.store.cloudSignInAttempt.isPostAuthActionInFlight
            )
        }
    }

    private var emailForm: some View {
        CloudSignInEmailForm(
            errorSection: self.authErrorSection,
            onSendCode: { self.sendCode() }
        )
        .navigationTitle(aiSettingsLocalized("common.email", "Email"))
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(self.store.cloudSignInAttempt.isMethodChangeBlocked)
        .toolbar { self.closeToolbar }
    }

    private var codeForm: some View {
        @Bindable var store = self.store
        let attemptId = self.store.cloudSignInAttempt.id

        return CloudOtpVerificationSheet(
            attemptId: attemptId,
            signInStepSurface: self.presentationContext.signInStepSurface,
            otpSheetState: $store.cloudSignInAttempt.otpSheetState,
            onVerified: { self.handleVerifiedAuthContext($0, attemptId: attemptId) }
        )
        .toolbar { self.closeToolbar }
    }

    @ViewBuilder
    private var authErrorSection: some View {
        if let authErrorPresentation = self.store.cloudSignInAttempt.authErrorPresentation {
            Section {
                CloudAuthInlineErrorView(
                    presentation: authErrorPresentation,
                    onTechnicalError: { technicalError in
                        self.presentTechnicalError(technicalError)
                    }
                )
            }
        }
    }

    private func cancelPostAuthTasksAndClearInFlightState() {
        self.store.cancelCloudSignInPostAuthTasks()
        self.store.cloudSignInAttempt.postAuthLoadingState = nil
        self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationState = nil
        self.store.cloudSignInAttempt.postAuthSyncState = nil
    }

    private func clearPostAuthLoadingTaskIfCurrent(stateId: String) {
        guard self.store.cloudSignInAttempt.postAuthLoadingTask?.stateId == stateId else {
            return
        }
        self.store.cloudSignInAttempt.postAuthLoadingTask = nil
    }

    private func clearPostAuthGuestLocalRecoveryPreparationTaskIfCurrent(stateId: String) {
        guard self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationTask?.stateId == stateId else {
            return
        }
        self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationTask = nil
    }

    private func clearPostAuthSyncTaskIfCurrent(stateId: String) {
        guard self.store.cloudSignInAttempt.postAuthSyncTask?.stateId == stateId else {
            return
        }
        self.store.cloudSignInAttempt.postAuthSyncTask = nil
    }

    private func startPostAuthLoadingTask(_ loadingState: CloudPostAuthLoadingState) {
        self.store.cloudSignInAttempt.postAuthLoadingTask?.task.cancel()
        self.store.captureGuestRecoveryForSignIn()
        if case .failure? = self.store.cloudSignInAttempt.guestRecovery {
            self.store.cloudSignInAttempt.postAuthLoadingState = nil
            self.store.cloudSignInAttempt.postAuthFailureState = nil
            return
        }
        let task = Task { @MainActor in
            await self.prepareCloudLink(loadingState)
            self.clearPostAuthLoadingTaskIfCurrent(stateId: loadingState.id)
        }
        self.store.cloudSignInAttempt.postAuthLoadingTask = CloudSignInPostAuthTaskHandle(
            stateId: loadingState.id,
            task: task
        )
    }

    private func startPostAuthGuestLocalRecoveryPreparationTask(
        _ recoveryState: CloudPostAuthGuestLocalRecoveryPreparationState
    ) {
        self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationTask?.task.cancel()
        let task = Task { @MainActor in
            await self.runGuestLocalRecoveryPreparation(recoveryState)
            self.clearPostAuthGuestLocalRecoveryPreparationTaskIfCurrent(stateId: recoveryState.id)
        }
        self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationTask = CloudSignInPostAuthTaskHandle(
            stateId: recoveryState.id,
            task: task
        )
    }

    private func startPostAuthSyncTask(_ syncState: CloudPostAuthSyncState) {
        self.store.cloudSignInAttempt.postAuthSyncTask?.task.cancel()
        let task = Task { @MainActor in
            await self.runPostAuthSync(syncState)
            self.clearPostAuthSyncTaskIfCurrent(stateId: syncState.id)
        }
        self.store.cloudSignInAttempt.postAuthSyncTask = CloudSignInPostAuthTaskHandle(
            stateId: syncState.id,
            task: task
        )
    }

    private var isStandardPresentation: Bool {
        switch self.presentationContext {
        case .standard:
            return true
        case .credentialRecoveryGate:
            return false
        }
    }

    private func recordSurfacePresenceIfNeeded() {
        guard self.hasRecordedSurfacePresence == false else {
            return
        }

        self.hasRecordedSurfacePresence = true
        self.store.beginCloudSignInSurfacePresence()
    }

    private func clearSurfacePresenceIfNeeded() {
        guard self.hasRecordedSurfacePresence else {
            return
        }

        self.hasRecordedSurfacePresence = false
        self.store.endCloudSignInSurfacePresence()
    }

    private func sendCode() {
        guard !self.store.cloudSignInAttempt.isMethodChangeBlocked,
              self.store.cloudSignInAttempt.isEmailSelected else { return }

        guard isValidCloudEmail(self.store.cloudSignInAttempt.email) else {
            self.store.cloudSignInAttempt.authErrorPresentation = CloudAuthInlineErrorPresentation(
                role: .error,
                message: aiSettingsLocalized("settings.account.cloudSignIn.enterValidEmail", "Enter a valid email address"),
                technicalError: nil
            )
            return
        }

        let attemptId = self.store.cloudSignInAttempt.id
        let nextEmail = normalizedCloudEmail(self.store.cloudSignInAttempt.email)
        let nextOtpSheetState = CloudOtpSheetState(email: nextEmail, challenge: nil)
        self.store.cloudSignInAttempt.email = nextEmail
        self.store.cloudSignInAttempt.authErrorPresentation = nil
        self.store.cloudSignInAttempt.resetOtpEntryState()
        self.store.cloudSignInAttempt.otpSheetState = nextOtpSheetState
        // Raised here rather than inside the task, so it is always the attempt that owns the request
        // that carries the flag. `finishSendingCode` lowers it only for that same attempt, and a
        // raise deferred to the task's first hop could land on an attempt that replaced this one and
        // leave it with both "Send one-time code" and Close disabled for good.
        self.store.cloudSignInAttempt.isSendingCode = true

        // This request is deliberately not tied to the sheet's lifetime: it outlives a rebuilt view
        // instance, and its result now reaches the attempt that started it instead of a view nobody
        // can see. The `attemptId` guards keep it out of whichever attempt replaced that one.
        Task { @MainActor in
            let captureContext = self.store.beginTechnicalErrorCaptureContext()
            defer {
                self.finishSendingCode(attemptId: attemptId)
            }

            do {
                let sendCodeResult = try await self.store.sendCloudSignInCode(
                    email: nextEmail,
                    captureContext: captureContext
                )

                guard self.store.cloudSignInAttempt.id == attemptId else {
                    return
                }

                switch sendCodeResult {
                case .otpChallenge(let nextChallenge):
                    // A code was sent. Reported at attempt level, where this request's failure is
                    // reported too: the step guard below only decides what may be written into the
                    // code step on screen, and a step that replaced this one does not make the code
                    // the server sent untrue.
                    Analytics.track(.authCodeRequestFinished(method: .email, action: .initial,
                        outcome: .accepted, screen: self.presentationContext.signInStepSurface))
                    Analytics.track(.signInCodeRequestedWithMethod(method: .email, screen: self.presentationContext.signInStepSurface))

                    guard self.store.cloudSignInAttempt.otpSheetState?.id == nextOtpSheetState.id else {
                        return
                    }

                    self.store.cloudSignInAttempt.email = nextChallenge.email
                    self.store.cloudSignInAttempt.otpSheetState = nextOtpSheetState.withChallenge(nextChallenge)
                case .verifiedCredentials(let credentials):
                    // This intentionally insecure path exists only for
                    // configured review account emails on the auth service.
                    self.store.cloudSignInAttempt.otpSheetState = nil
                    self.handleVerifiedAuthContext(
                        CloudVerifiedAuthContext(
                            apiBaseUrl: try self.store.currentCloudServiceConfiguration().apiBaseUrl,
                            credentials: credentials
                        ),
                        attemptId: attemptId
                    )
                }
            } catch {
                guard self.store.cloudSignInAttempt.id == attemptId else {
                    return
                }
                if self.store.cloudSignInAttempt.otpSheetState?.id == nextOtpSheetState.id {
                    self.store.cloudSignInAttempt.otpSheetState = nil
                }
                if isRequestCancellationError(error: error) {
                    return
                }
                Analytics.track(.authCodeRequestFinished(method: .email, action: .initial,
                    outcome: nativeCodeRequestOutcome(error), screen: self.presentationContext.signInStepSurface))
                self.store.reportCloudSignInFailure(reason: analyticsSignInFailureReason(error: error))
                self.presentAuthErrorPresentation(
                    makeCloudAuthInlineErrorPresentation(
                        error: error,
                        context: .sendCode
                    ),
                    captureContext: captureContext
                )
            }
        }
    }

    private func finishSendingCode(attemptId: String) {
        guard self.store.cloudSignInAttempt.id == attemptId else {
            return
        }

        self.store.cloudSignInAttempt.isSendingCode = false
    }

    private func handlePreparedLinkContext(_ linkContext: CloudWorkspaceLinkContext) throws {
        self.store.cloudSignInAttempt.authErrorPresentation = nil
        self.store.cloudSignInAttempt.postAuthLoadingState = nil
        self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationState = nil
        self.store.cloudSignInAttempt.postAuthRecoveryNeededState = nil

        switch makeCloudWorkspacePostAuthRoute(
            linkContext: linkContext,
            pendingGuestUpgradeState: try self.store.cloudSignInAttempt.guestRecovery?.get().checkpoint
                ?? self.store.loadPendingGuestUpgradeState()
        ) {
        case .autoLink(let selection):
            if linkContext.postAuthRecoveryRoute == .guestLocalRecovery {
                let nextState = CloudPostAuthGuestLocalRecoveryPreparationState(
                    linkContext: linkContext,
                    selection: selection
                )
                self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationState = nextState
                self.startPostAuthGuestLocalRecoveryPreparationTask(nextState)
            } else {
                self.completeLink(linkContext: linkContext, selection: selection)
            }
        case .chooseWorkspace:
            self.store.cloudSignInAttempt.postAuthFailureState = nil
            self.store.cloudSignInAttempt.workspaceLinkContext = linkContext
        case .guestLocalRecoveryNeeded:
            self.store.cloudSignInAttempt.postAuthFailureState = nil
            self.store.cloudSignInAttempt.postAuthRecoveryNeededState = CloudPostAuthRecoveryNeededState(
                title: aiSettingsLocalized("settings.account.cloudSignIn.failure.cloudSetupFailed", "Signed in, but cloud setup failed."),
                message: localizedCloudCredentialRecoveryBlockedMessage(reason: .guestSessionMissing)
            )
            self.store.cloudSignInAttempt.workspaceLinkContext = nil
        }
    }

    /**
     * Credentials came back verified. Both callers reach here from a request that outlives the view
     * that started it, so the attempt this verification belongs to is checked before anything is
     * written: a verification that lands after its attempt was cancelled must not settle the attempt
     * that replaced it, and must not start post-auth work — linking a workspace and uploading local
     * data — behind a presentation nobody is showing.
     *
     * The per-state `id` guards further down cannot stand in for this one. They compare against state
     * this call would have just written, so they all pass; this is the entry point where the attempt
     * is still the only thing that can be compared.
     */
    private func handleVerifiedAuthContext(
        _ verifiedContext: CloudVerifiedAuthContext,
        attemptId: String
    ) {
        guard self.store.cloudSignInAttempt.id == attemptId,
              !self.store.cloudSignInAttempt.isLoggingOut,
              self.store.cloudSignInAttempt.postAuthRecoveryNeededState == nil else { return }

        self.store.cloudSignInAttempt.verifiedMethod = self.store.cloudSignInAttempt.selectedMethod
        self.store.recordCloudSignInVerified(screen: self.presentationContext.signInStepSurface)

        let loadingState = CloudPostAuthLoadingState(verifiedContext: verifiedContext)
        self.store.cloudSignInAttempt.otpSheetState = nil
        self.store.cloudSignInAttempt.postAuthLoadingState = loadingState
        self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationState = nil
        self.store.cloudSignInAttempt.postAuthSyncState = nil
        self.store.cloudSignInAttempt.workspaceLinkContext = nil
        self.store.cloudSignInAttempt.authErrorPresentation = nil

        self.startPostAuthLoadingTask(loadingState)
    }

    private func prepareCloudLink(_ loadingState: CloudPostAuthLoadingState) async {
        guard self.store.cloudSignInAttempt.postAuthLoadingState?.id == loadingState.id else { return }
        let isRecoveringGuest = self.store.cloudSignInAttempt.guestRecovery != nil
        do {
            try Task.checkCancellation()
            self.store.cloudSignInAttempt.sessionConfiguration = try self.store.currentCloudServiceConfiguration()
            let linkContext: CloudWorkspaceLinkContext
            if self.store.cloudSignInAttempt.usesNativeSession {
                linkContext = try await self.store.cloudNativeSignIn.prepareAccount(store: self.store)
            } else {
                linkContext = try await self.store.prepareSignInLink(verifiedContext: loadingState.verifiedContext)
            }
            guard self.store.cloudSignInAttempt.postAuthLoadingState?.id == loadingState.id else {
                return
            }
            try Task.checkCancellation()
            try self.handlePreparedLinkContext(linkContext)
        } catch {
            guard self.store.cloudSignInAttempt.postAuthLoadingState?.id == loadingState.id,
                  !self.store.cloudSignInAttempt.isLoggingOut else { return }
            if !isRecoveringGuest && isRequestCancellationError(error: error) {
                self.store.cloudSignInAttempt.postAuthLoadingState = nil
                return
            }
            self.presentLinkPreparationFailure(error, loadingState: loadingState)
        }
    }

    private func presentLinkPreparationFailure(_ error: Error, loadingState: CloudPostAuthLoadingState) {
        let interrupted = isRequestCancellationError(error: error)
        let retry = CloudPostAuthRetryAction.prepareLink(verifiedContext: loadingState.verifiedContext)
        let recovery = self.store.cloudCredentialRecoveryState?.reason == .guestSessionMissing
            ? makeGuestLocalRecoveryPostAuthFailurePresentation(retryAction: retry) : nil
        self.presentPostAuthFailure(
            title: recovery?.title ?? aiSettingsLocalized("settings.account.cloudSignIn.failure.cloudSetupFailed", "Signed in, but cloud setup failed."),
            message: recovery?.message ?? makeCloudPostAuthVisibleFailureMessage(error: error),
            technicalError: interrupted || self.isNonTechnicalPostAuthFailure(error: error)
                ? nil : makeTechnicalErrorAction(error: error),
            retryAction: retry,
            kind: recovery?.kind ?? (interrupted ? .interruptedGuestPreparation : .standard),
            isLocalStorageFull: CloudSyncFailurePolicy.isLocalStorageFull(error: error)
        )
    }

    private func completeLink(linkContext: CloudWorkspaceLinkContext, selection: CloudWorkspaceLinkSelection) {
        guard self.store.cloudSignInAttempt.isPostAuthActionInFlight == false else {
            return
        }

        self.presentPostAuthSync(
            operation: linkContext.guestUpgradeMode != nil
                ? .completeGuestLink(linkContext: linkContext, selection: selection)
                : .completeLink(linkContext: linkContext, selection: selection)
        )
    }

    private func runGuestLocalRecoveryPreparation(_ recoveryState: CloudPostAuthGuestLocalRecoveryPreparationState) async {
        guard self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationState?.id == recoveryState.id else {
            return
        }

        self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationState = nil
        self.presentPostAuthSync(
            operation: .completeLink(
                linkContext: recoveryState.linkContext,
                selection: recoveryState.selection
            )
        )
    }

    private func retryPostAuthFailure(_ failureState: CloudPostAuthFailureState) {
        guard self.store.cloudSignInAttempt.postAuthFailureState?.id == failureState.id,
              !self.store.cloudSignInAttempt.isLoggingOut,
              !self.store.cloudSignInAttempt.isPostAuthActionInFlight else { return }

        switch failureState.retryAction {
        case .prepareLink(let verifiedContext):
            if let upgrade = self.store.cloudSignInAttempt.guestUpgrade, upgrade.checkpoint.requiresCompletion {
                self.presentPostAuthSync(operation: upgrade.operation)
                return
            }
            let loadingState = CloudPostAuthLoadingState(verifiedContext: verifiedContext)
            self.store.cloudSignInAttempt.postAuthLoadingState = loadingState
            self.startPostAuthLoadingTask(loadingState)
        case .completeLink(let linkContext, let selection):
            self.completeLink(linkContext: linkContext, selection: selection)
        case .completeGuestLink(let linkContext, let selection):
            self.presentPostAuthSync(operation: .completeGuestLink(linkContext: linkContext, selection: selection))
        case .chooseWorkspace(let linkContext):
            self.store.cloudSignInAttempt.postAuthFailureState = nil
            self.store.cloudSignInAttempt.createdWorkspace = nil
            self.store.cloudSignInAttempt.workspaceLinkContext = linkContext
        case .syncOnly:
            self.presentPostAuthSync(operation: .syncOnly)
        }
    }

    private func presentPostAuthSync(operation: CloudPostAuthSyncOperation) {
        let nextState: CloudPostAuthSyncState
        if let upgrade = self.store.cloudSignInAttempt.guestUpgrade, upgrade.operation == operation,
           let active = self.store.cloudRuntime.state.activeWorkspaceCompletionTask {
            // Retry can run between registration of automatic recovery and its first actor turn.
            nextState = CloudPostAuthSyncState(operation: operation, resumedGuestUpgrade: (active.task, upgrade.ownership))
        } else {
            nextState = CloudPostAuthSyncState(operation: operation, resumedGuestUpgrade: nil)
        }

        self.store.cloudSignInAttempt.authErrorPresentation = nil
        self.store.cloudSignInAttempt.postAuthLoadingState = nil
        self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationState = nil
        self.store.cloudSignInAttempt.postAuthSyncState = nil
        self.store.cloudSignInAttempt.workspaceLinkContext = nil
        self.store.cloudSignInAttempt.postAuthRecoveryNeededState = nil
        self.store.cloudSignInAttempt.postAuthSyncState = nextState

        self.startPostAuthSyncTask(nextState)
    }

    private func runPostAuthSync(_ syncState: CloudPostAuthSyncState) async {
        guard self.store.cloudSignInAttempt.postAuthSyncState?.id == syncState.id else { return }
        let attemptId = self.store.cloudSignInAttempt.id
        let method = self.store.cloudSignInAttempt.selectedMethod.analyticsMethod
        let captureContext = self.store.beginTechnicalErrorCaptureContext()
        do {
            try Task.checkCancellation()
            if let context = try await self.store.joinGuestUpgradeForSignIn(syncState) {
                try Task.checkCancellation()
                guard self.store.cloudSignInAttempt.id == attemptId,
                      self.store.cloudSignInAttempt.postAuthSyncState?.id == syncState.id,
                      !self.store.cloudSignInAttempt.isLoggingOut else { return }
                if self.store.cloudSignInAttempt.usesNativeSession {
                    _ = try self.store.cloudNativeSignIn.acceptLinkedAccount(store: self.store, context: context)
                    try self.store.cloudNativeSignIn.rememberAcceptedSession()
                }
            } else if self.store.cloudSignInAttempt.usesNativeSession {
                if self.store.cloudNativeSignIn.completedAccount != nil {
                    try self.store.cloudNativeSignIn.rememberAcceptedSession()
                } else {
                    let selection: CloudWorkspaceLinkSelection
                    switch syncState.operation {
                    case .completeLink(_, let value), .completeGuestLink(_, let value): selection = value
                    case .syncOnly: throw LocalStoreError.validation("Native sign-in requires its prepared workspace selection")
                    }
                    _ = try await self.store.cloudNativeSignIn.completeAccount(
                        store: self.store, selection: selection, captureContext: captureContext)
                }
            } else {
                switch syncState.operation {
                case .completeLink(let linkContext, let selection):
                    try await self.store.completeCloudLink(
                        linkContext: linkContext,
                        selection: selection,
                        technicalErrorCaptureContext: captureContext
                    )
                case .completeGuestLink(let linkContext, let selection):
                    try await self.store.completeGuestCloudLink(
                        linkContext: linkContext,
                        selection: selection,
                        technicalErrorCaptureContext: captureContext
                    )
                case .syncOnly:
                    try await self.store.syncCloudNow(
                        trigger: self.store.postAuthCloudSyncTrigger(
                            now: Date(),
                            technicalErrorCaptureContext: captureContext
                        )
                    )
                }
            }

            try Task.checkCancellation()
            guard self.store.cloudSignInAttempt.id == attemptId,
                  self.store.cloudSignInAttempt.postAuthSyncState?.id == syncState.id,
                  !self.store.cloudSignInAttempt.isLoggingOut else { return }

            self.recordStoredSessionIfNeeded(operation: syncState.operation, method: method)
            self.store.cloudSignInAttempt.postAuthFailureState = nil
            // Keep progress on screen until the presentation owner receives its dismissal.
            if !self.store.cloudSignInAttempt.hasRecordedAccountReady {
                self.store.cloudSignInAttempt.hasRecordedAccountReady = true
                self.recordAccountCompletion(operation: syncState.operation, method: method)
            }
            self.store.cloudSignInAttempt.isCompleted = true
        } catch {
            guard self.store.cloudSignInAttempt.id == attemptId,
                  self.store.cloudSignInAttempt.postAuthSyncState?.id == syncState.id else {
                return
            }
            if Task.isCancelled || isRequestCancellationError(error: error) {
                self.store.cloudSignInAttempt.postAuthSyncState = nil
                let attempt = self.store.cloudSignInAttempt
                guard !attempt.isLoggingOut, !attempt.isCompleted,
                      attempt.postAuthFailureState == nil || attempt.postAuthFailureState?.kind == .interruptedGuestPreparation,
                      let upgrade = attempt.guestUpgrade, upgrade.operation == syncState.operation,
                      upgrade.checkpoint.requiresCompletion else { return }
                do {
                    let configuration = try self.store.currentCloudServiceConfiguration()
                    guard self.store.cloudRuntime.credentialOwnership(configuration: configuration) == upgrade.ownership,
                          try self.store.loadPendingGuestUpgradeState() == upgrade.checkpoint else { return }
                } catch {
                    self.store.presentTechnicalError(error)
                    return
                }
                let failure = makeCloudPostAuthFailurePresentation(
                    operation: upgrade.operation, cloudState: self.store.cloudSettings?.cloudState
                )
                self.presentPostAuthFailure(
                    title: failure.title,
                    message: failure.message ?? makeCloudPostAuthVisibleFailureMessage(error: error),
                    technicalError: nil,
                    retryAction: failure.retryAction,
                    kind: upgrade.operation.linkContext?.postAuthRecoveryRoute == .pendingGuestUpgradeRecovery
                        ? .interruptedGuestUpgradeRecovery : failure.kind,
                    isLocalStorageFull: false
                )
                return
            }
            self.recordStoredSessionIfNeeded(operation: syncState.operation, method: method)
            if self.store.cloudSignInAttempt.usesNativeSession,
               self.store.cloudNativeSignIn.completedAccount != nil {
                if !self.store.cloudSignInAttempt.hasRecordedAccountReady {
                    self.store.cloudSignInAttempt.hasRecordedAccountReady = true
                    self.recordAccountCompletion(operation: syncState.operation, method: method)
                }
                self.store.cloudSignInAttempt.postAuthSyncState = nil
                self.presentPostAuthFailure(
                    title: aiSettingsLocalized("settings.account.cloudSignIn.unifiedTitle", "Sign in or create an account"),
                    message: aiSettingsLocalized("settings.account.cloudSignIn.rememberFailed", "Signed in. The sign-in hint could not be saved. Try again or close."),
                    technicalError: self.store.makeTechnicalErrorAction(error: error, captureContext: captureContext),
                    retryAction: .syncOnly,
                    kind: .standard,
                    isLocalStorageFull: false
                )
                return
            }
            if case .completeGuestLink = syncState.operation {
                Analytics.track(.authGuestUpgradeFinished(method: method,
                    outcome: nativeGuestUpgradeOutcome(error), screen: self.presentationContext.signInStepSurface))
            }

            let failurePresentation = makeCloudPostAuthFailurePresentation(
                operation: syncState.operation,
                cloudState: self.store.cloudSettings?.cloudState
            )
            let retryAction: CloudPostAuthRetryAction
            // The server refuses the same non-empty workspace on every retry, so retry means picking another.
            let source = technicalErrorPresentationSource(error: error)
            if case .remoteWorkspaceIsNotEmpty? = source as? CloudBootstrapEligibilityError,
               let linkContext = syncState.operation.linkContext {
                retryAction = .chooseWorkspace(linkContext: linkContext)
            } else if self.store.cloudSignInAttempt.usesNativeSession {
                switch syncState.operation {
                case .completeLink(let context, let selection): retryAction = .completeLink(linkContext: context, selection: selection)
                case .completeGuestLink: retryAction = failurePresentation.retryAction
                case .syncOnly: retryAction = .syncOnly
                }
            } else {
                retryAction = failurePresentation.retryAction
            }

            let message: String
            if let recoveryError = source as? StudySyncRecoveryError {
                message = recoveryError.localizedDescription
            } else if source is CloudCredentialStoreError,
                      syncState.operation.linkContext?.postAuthRecoveryRoute == .pendingGuestUpgradeRecovery,
                      self.store.cloudCredentialRecoveryState?.reason == .linkedCredentialsMissing {
                message = localizedCloudCredentialRecoveryBlockedMessage(reason: .linkedCredentialsMissing)
            } else if source is StudyTransferError && self.store.cloudCredentialRecoveryState?.reason == .guestSessionMissing {
                message = aiSettingsLocalized(
                    "settings.account.cloudSignIn.guestLocalRecovery.studyHistory",
                    "Restore the original guest session to transfer study history. Your answers are saved on this device."
                )
            } else {
                message = failurePresentation.message ?? makeCloudPostAuthVisibleFailureMessage(error: source)
            }
            self.store.cloudSignInAttempt.postAuthSyncState = nil
            self.presentPostAuthFailure(
                title: failurePresentation.title,
                message: message,
                technicalError: self.isNonTechnicalPostAuthFailure(error: error)
                    ? nil
                    : self.store.makeTechnicalErrorAction(
                        error: error,
                        captureContext: captureContext
                    ),
                retryAction: retryAction,
                kind: failurePresentation.kind,
                isLocalStorageFull: CloudSyncFailurePolicy.isLocalStorageFull(error: error)
            )
        }
    }

    private func recordStoredSessionIfNeeded(operation: CloudPostAuthSyncOperation, method: AnalyticsAuthMethod) {
        guard !self.store.cloudSignInAttempt.hasRecordedSessionAccepted,
              let configuration = self.store.cloudSignInAttempt.sessionConfiguration else { return }
        let context: CloudWorkspaceLinkContext
        switch operation {
        case .completeLink(let value, _), .completeGuestLink(let value, _): context = value
        case .syncOnly: return
        }
        do {
            guard try self.store.currentCloudServiceConfiguration() == configuration,
                  context.apiBaseUrl == configuration.apiBaseUrl,
                  let stored = try self.store.cloudRuntime.loadCredentials(),
                  stored.refreshToken == context.credentials.refreshToken else { return }
            self.store.cloudSignInAttempt.hasRecordedSessionAccepted = true
            Analytics.track(.authSessionAccepted(method: method, screen: self.presentationContext.signInStepSurface))
        } catch { self.store.presentTechnicalError(error) }
    }

    private func recordAccountCompletion(operation: CloudPostAuthSyncOperation, method: AnalyticsAuthMethod) {
        let screen = self.presentationContext.signInStepSurface
        Analytics.track(.authAccountReady(method: method, screen: screen))
        if case .completeGuestLink = operation {
            Analytics.track(.authGuestUpgradeFinished(method: method, outcome: .completed, screen: screen))
        }
    }

    private func presentPostAuthFailure(
        title: String,
        message: String,
        technicalError: TechnicalErrorAction?,
        retryAction: CloudPostAuthRetryAction,
        kind: CloudPostAuthFailureKind,
        isLocalStorageFull: Bool
    ) {
        self.store.cancelCloudSignInPostAuthTasks()
        self.store.cloudSignInAttempt.authErrorPresentation = nil
        self.store.cloudSignInAttempt.postAuthLoadingState = nil
        self.store.cloudSignInAttempt.postAuthGuestLocalRecoveryPreparationState = nil
        self.store.cloudSignInAttempt.postAuthSyncState = nil
        self.store.cloudSignInAttempt.postAuthRecoveryNeededState = nil
        self.store.cloudSignInAttempt.postAuthFailureState = CloudPostAuthFailureState(
            title: title,
            message: message,
            technicalError: technicalError.map { action in
                self.store.captureTechnicalErrorActionIfNeeded(action: action)
            },
            retryAction: retryAction,
            kind: kind,
            isLocalStorageFull: isLocalStorageFull
        )
    }

    private func isNonTechnicalPostAuthFailure(error: Error) -> Bool {
        if isSafeCloudPostAuthDomainFailure(error: error) {
            return true
        }
        if isRetryableNetworkTransportFailure(error: error) {
            return true
        }
        if self.store.blockedCloudIdentityConflictMessage(error: error) != nil {
            return true
        }
        return false
    }

    private func presentAuthErrorPresentation(
        _ presentation: CloudAuthInlineErrorPresentation,
        captureContext: TechnicalErrorCaptureContext
    ) {
        self.store.cloudSignInAttempt.authErrorPresentation = CloudAuthInlineErrorPresentation(
            role: presentation.role,
            message: presentation.message,
            technicalError: presentation.technicalError.map { action in
                self.store.captureTechnicalErrorActionIfNeeded(
                    action: self.store.makeTechnicalErrorAction(
                        error: action.error,
                        captureContext: captureContext
                    )
                )
            }
        )
    }

    private func presentTechnicalError(_ action: TechnicalErrorAction) {
        self.technicalErrorPresentation = self.store.makeTechnicalErrorPresentationIfNeeded(action: action)
    }

    private func logoutAndDismiss(operation: @escaping @MainActor () async throws -> Void) {
        guard self.store.cloudSignInAttempt.isLoggingOut == false else {
            return
        }

        let attemptId = self.store.cloudSignInAttempt.id
        self.store.cloudSignInAttempt.isLoggingOut = true
        self.store.cloudSignInAttempt.guestUpgrade = nil
        self.store.cloudSignInAttempt.guestRecovery = nil
        self.cancelPostAuthTasksAndClearInFlightState()
        Task { @MainActor in
            do {
                try await operation()
            } catch {
                guard self.store.cloudSignInAttempt.id == attemptId else { return }
                self.store.cloudSignInAttempt.authErrorPresentation = CloudAuthInlineErrorPresentation(
                    role: .error,
                    message: Flashcards.errorMessage(error: error),
                    technicalError: nil
                )
            }

            guard self.store.cloudSignInAttempt.id == attemptId else { return }
            self.store.cloudSignInAttempt.postAuthFailureState = nil
            self.store.cloudSignInAttempt.workspaceLinkContext = nil
            self.store.cloudSignInAttempt.postAuthRecoveryNeededState = nil
            self.store.cloudSignInAttempt.otpSheetState = nil
            self.dismiss()
        }
    }
}

/**
 * The one place that decides a person closed the sign-in sheet.
 *
 * `onDismiss` fires when the presentation itself goes away. The sheet's own `onAppear`/`onDisappear`
 * do not mean that: SwiftUI rebuilds the sheet's content while the sheet stays on screen — switching
 * tabs under the Settings presenter is enough — and reading a dismissal from that reports an
 * abandoned sign-in for a sheet the person is still typing in. `CloudSignInSheet` keeps nothing of
 * the attempt for the same reason, so ending the attempt here is what tears its work down.
 *
 * Every presentation this modifier makes opens exactly one attempt, and it opens it before the sheet
 * can be closed. That needs both halves of `onChange(initial:)`, because a presentation does not
 * always start from a false→true edge this modifier can see. `RootTabView` keeps
 * `isGuestSignInCloudSignInPresented` in `@State` on itself while the `.cloudSignInSheet` that reads
 * it lives in the `else` branch of its body, so a credential-recovery gate that opens and closes
 * under a presented sheet destroys this modifier with the binding still `true` and installs a fresh
 * one that presents immediately. `initial: true` arms that presentation; without it the sheet is on
 * screen owing an event nobody opened, and the person's Close reports the previous presenter's
 * `screen` or nothing at all.
 *
 * `hasOpenedAttemptForCurrentPresentation` is what keeps that safe. `beginCloudSignInAttempt` starts
 * a *new* attempt — it re-reads the credential-recovery gate into the latch that decides whether a
 * later dismissal is the person or the system, and it clears the attempt's screen state and work —
 * so running it twice inside one presentation would re-latch the gate mid-attempt, turn a
 * system-caused teardown back into a reported cancellation, and throw away what the person typed.
 * The flag makes "one begin per presentation" a property of this modifier rather than of SwiftUI's
 * delivery order: it is `@State`, so a modifier that is destroyed and reinstalled starts clear and
 * arms its new presentation, while one that merely re-evaluates does not re-arm the presentation it
 * already owns.
 */
struct CloudSignInSheetModifier: ViewModifier {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore

    @Binding private var isPresented: Bool
    @State private var hasOpenedAttemptForCurrentPresentation: Bool = false
    @State private var isConnectionSuggestionPresented = false
    private let presentationContext: CloudSignInPresentationContext

    init(isPresented: Binding<Bool>, presentationContext: CloudSignInPresentationContext) {
        self._isPresented = isPresented
        self.presentationContext = presentationContext
    }

    func body(content: Content) -> some View {
        content
            .onChange(of: self.isPresented, initial: true) { _, isNowPresented in
                self.openAttemptForPresentationIfNeeded(isNowPresented: isNowPresented)
            }
            .sheet(
                isPresented: self.$isPresented,
                onDismiss: {
                    let completed = self.store.cloudSignInAttempt.isCompleted
                    self.hasOpenedAttemptForCurrentPresentation = false
                    self.store.endCloudSignInAttempt()
                    self.isConnectionSuggestionPresented = completed
                        && self.store.cloudNativeSignIn.availableConnectionSuggestion(store: self.store) != nil
                },
                content: {
                    CloudSignInSheet(presentationContext: self.presentationContext)
                        .environment(self.store)
                }
            )
            .accountMethodsSheet(isPresented: self.$isConnectionSuggestionPresented, store: self.store, entry: .suggestedConnection)
    }

    private func openAttemptForPresentationIfNeeded(isNowPresented: Bool) {
        guard isNowPresented else {
            self.hasOpenedAttemptForCurrentPresentation = false
            return
        }
        guard self.hasOpenedAttemptForCurrentPresentation == false else {
            return
        }

        self.hasOpenedAttemptForCurrentPresentation = true
        self.store.beginCloudSignInAttempt(
            originSurface: self.presentationContext.originSurface
        )
    }
}

extension View {
    func cloudSignInSheet(
        isPresented: Binding<Bool>,
        presentationContext: CloudSignInPresentationContext
    ) -> some View {
        self.modifier(
            CloudSignInSheetModifier(
                isPresented: isPresented,
                presentationContext: presentationContext
            )
        )
    }
}

#Preview {
    CloudSignInSheet(presentationContext: .standard(originSurface: .settings))
        .environment(FlashcardsStore())
}
