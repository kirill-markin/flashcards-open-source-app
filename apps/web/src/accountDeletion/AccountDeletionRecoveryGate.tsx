import { forgetBrowserSignInInformation } from "../api/browserHints";
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { useAppData } from "../appData";
import { clearAllLocalBrowserData } from "../appData/session/browserSessionRecovery";
import { useAppErrorDialog } from "../appError/AppErrorContext";
import {
  ApiError,
  ApiContractError,
  buildLogoutLocalUrl,
  deleteMyAccount,
  primeSessionCsrfToken,
} from "../api";
import { flushBeforeIdentityTeardown as flushAnalyticsBeforeIdentityTeardown, track } from "../analytics";
import { clearAnalyticsVisitorCookie, resetAnalyticsSession } from "../analytics/identity";
import { StandaloneMessagePage } from "../components/StandaloneMessagePage";
import { useI18n } from "../i18n";
import { captureApiContractError } from "../observability/apiContractObservation";
import { captureAppOperationError } from "../observability/appOperationObservation";
import {
  beginAccountDeletionRetryAttempt,
  deleteAccountConfirmationText,
  hasAccountDeletionAttemptDispatched,
  isAccountDeletionPending,
  isAccountDeletionServerConfirmed,
  loadAccountDeletionAttemptId,
  loadAccountDeletionCsrfToken,
  markAccountDeletionAttemptDispatched,
  markAccountDeletionServerConfirmed,
  runWithAccountDeletionLock,
  setAccountDeletionPending,
  subscribeToAccountDeletionPending,
} from "./accountDeletionAttempt";

type AccountDeletionRecoveryGateProps = Readonly<{
  children: ReactElement;
}>;

export function AccountDeletionRecoveryGate(props: AccountDeletionRecoveryGateProps): ReactElement {
  const { children } = props;
  const { locale, t } = useI18n();
  const {
    sessionLoadState,
    isSessionVerified,
    sessionErrorMessage,
    sessionTechnicalError,
    session,
    activeWorkspace,
    initialize,
    cloudSettings,
  } = useAppData();
  const { indexedDbOpenRecoveryState, showCapturedTechnicalError } = useAppErrorDialog();
  const [isAccountDeletionPendingState, setIsAccountDeletionPendingState] = useState<boolean>(isAccountDeletionPending);
  const [accountDeletionErrorMessage, setAccountDeletionErrorMessage] = useState<string>("");
  const [accountDeletionTechnicalError, setAccountDeletionTechnicalError] = useState<Error | null>(null);
  const [isAccountDeletionSubmitting, setIsAccountDeletionSubmitting] = useState<boolean>(false);
  const visibleTechnicalErrorMessage = t("appError.technicalError.message");
  const visibleSessionErrorMessage = sessionErrorMessage === ""
    ? ""
    : sessionTechnicalError === null
      ? sessionErrorMessage
      : visibleTechnicalErrorMessage;
  const stripeCancellationFailed = accountDeletionTechnicalError instanceof ApiError
    && accountDeletionTechnicalError.code === "ACCOUNT_DELETE_STRIPE_CANCELLATION_FAILED";
  const visibleAccountDeletionErrorMessage = stripeCancellationFailed ? t("stripe.deletion.cancellationFailed") : accountDeletionErrorMessage === ""
    ? ""
    : accountDeletionTechnicalError === null
      ? accountDeletionErrorMessage
      : visibleTechnicalErrorMessage;
  const visiblePendingAccountDeletionErrorMessage = visibleAccountDeletionErrorMessage === ""
    ? visibleSessionErrorMessage
    : visibleAccountDeletionErrorMessage;

  const reportAccountDeletionError = useCallback(function reportAccountDeletionError(error: unknown): void {
    const normalizedError = error instanceof Error ? error : new Error(String(error));
    let wasCaptured = false;
    if (normalizedError instanceof ApiContractError) {
      captureApiContractError(normalizedError, {
        feature: "auth",
        sourceAction: "account_deletion_submit",
        userId: session?.userId ?? null,
        workspaceId: activeWorkspace?.workspaceId ?? null,
        installationId: cloudSettings?.installationId ?? null,
      });
      wasCaptured = true;
    } else {
      wasCaptured = captureAppOperationError(normalizedError, {
        feature: "auth",
        operation: "account_deletion_submit",
        userId: session?.userId ?? null,
        workspaceId: activeWorkspace?.workspaceId ?? null,
        installationId: cloudSettings?.installationId ?? null,
        entityId: null,
      });
    }

    setAccountDeletionErrorMessage(normalizedError.message);
    setAccountDeletionTechnicalError(wasCaptured || (normalizedError instanceof ApiError
      && normalizedError.code === "ACCOUNT_DELETE_STRIPE_CANCELLATION_FAILED") ? normalizedError : null);
    if (wasCaptured) {
      showCapturedTechnicalError(normalizedError);
    }
  }, [activeWorkspace?.workspaceId, cloudSettings?.installationId, session?.userId, showCapturedTechnicalError]);

  const completeAccountDeletion = useCallback(async function completeAccountDeletion(): Promise<void> {
    let didStartSubmission = false;
    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      if (isSessionVerified === false) {
        if (sessionLoadState !== "error") {
          return;
        }

        didStartSubmission = true;
        setIsAccountDeletionSubmitting(true);
        setAccountDeletionErrorMessage("");
        setAccountDeletionTechnicalError(null);
        await initialize();
        indexedDbOpenRecoveryState.throwIfFailed();
        return;
      }

      await runWithAccountDeletionLock(
        indexedDbOpenRecoveryState.signal,
        async (): Promise<void> => {
          indexedDbOpenRecoveryState.throwIfFailed();
          if (isAccountDeletionPending() === false) {
            return;
          }

          const isServerConfirmed = isAccountDeletionServerConfirmed();
          if (isServerConfirmed === false && hasAccountDeletionAttemptDispatched()) {
            return;
          }

          didStartSubmission = true;
          setIsAccountDeletionSubmitting(true);
          setAccountDeletionErrorMessage("");
          setAccountDeletionTechnicalError(null);

          if (isServerConfirmed === false) {
            // The last moment anything this browser queued can still be delivered. The request
            // below ends the account, and from then on the ingest answers `410 ACCOUNT_DELETED`
            // for this credential before it reads the batch body, so a drain placed after it
            // could not deliver a single row. The wait is bounded inside the analytics client and
            // the gate is already showing its submitting state, so the person sees work rather
            // than a pause.
            await flushAnalyticsBeforeIdentityTeardown();
            const persistedCsrfToken = loadAccountDeletionCsrfToken();
            if (persistedCsrfToken !== null) {
              primeSessionCsrfToken(persistedCsrfToken);
            }

            await forgetBrowserSignInInformation();
            indexedDbOpenRecoveryState.throwIfFailed();
            markAccountDeletionAttemptDispatched();
            try {
              await deleteMyAccount(deleteAccountConfirmationText);
              markAccountDeletionServerConfirmed();
            } catch (error) {
              if ((error instanceof ApiError) === false || error.code !== "ACCOUNT_DELETED") {
                indexedDbOpenRecoveryState.throwIfFailed();
                throw error;
              }

              markAccountDeletionServerConfirmed();
            }

            // The end of this session's account relationship, reported before the identity it
            // belongs to is retired below. It is knowingly undeliverable — the account is already
            // gone and the ingest refuses this credential with `410 ACCOUNT_DELETED` — and it is
            // still reported here because this is where the fact is observed; the catalog entry
            // for `signed_out` says so rather than leaving an empty series to be read as nobody
            // deleting an account.
            track({ name: "signed_out", reason: "account_deleted" });

            // Paired with the confirmation itself, synchronously and before the next guard check,
            // because everything after it is skippable: the recovery guard below aborts the cleanup
            // and the logout redirect alike, and a browser left on that abort must still stop
            // reporting under the identity the deleted account was measured with. Only a visitor
            // `GET` that threw is asked again, so what this load has left ships either under the
            // per-tab id a cookie-blocked browser already degrades to or under an id minted fresh
            // after this point, never under the retired one.
            //
            // The session goes with the identity, because the swap is otherwise bridged: the
            // `anonymous_id` is stamped at flush time, but the session id outlives the clear in
            // memory as well as in storage, and the rows reported next would carry the session the
            // retired id was reporting under — joinable to the signed-out rows the deletion's own
            // anonymization deliberately leaves in place. On the path that redirects, the analytics
            // reset the later load runs on `account_deleted_marker` repeats this, which only starts
            // one more session; on the aborted path there is no later load to rely on.
            clearAnalyticsVisitorCookie();
            resetAnalyticsSession();
          }

          indexedDbOpenRecoveryState.throwIfFailed();
          await clearAllLocalBrowserData(
            "account_deletion_submit",
            indexedDbOpenRecoveryState.throwIfFailed,
          );
          indexedDbOpenRecoveryState.throwIfFailed();
          window.location.href = buildLogoutLocalUrl();
          setAccountDeletionPending(false);
        },
      );
      indexedDbOpenRecoveryState.throwIfFailed();
    } catch (error) {
      indexedDbOpenRecoveryState.markFailed(error);
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }
      reportAccountDeletionError(error);
    } finally {
      if (didStartSubmission && indexedDbOpenRecoveryState.hasFailed() === false) {
        setIsAccountDeletionSubmitting(false);
      }
    }
  }, [indexedDbOpenRecoveryState, initialize, isSessionVerified, reportAccountDeletionError, sessionLoadState]);

  const retryAccountDeletion = useCallback(async function retryAccountDeletion(): Promise<void> {
    if (
      isAccountDeletionServerConfirmed()
      || (isSessionVerified === false && hasAccountDeletionAttemptDispatched() === false)
    ) {
      await completeAccountDeletion();
      return;
    }

    const expectedAttemptId = loadAccountDeletionAttemptId();
    if (expectedAttemptId === null) {
      return;
    }

    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      const didBeginRetryAttempt = await runWithAccountDeletionLock(
        indexedDbOpenRecoveryState.signal,
        async (): Promise<boolean> => {
          indexedDbOpenRecoveryState.throwIfFailed();
          return beginAccountDeletionRetryAttempt(expectedAttemptId);
        },
      );
      indexedDbOpenRecoveryState.throwIfFailed();
      if (didBeginRetryAttempt === false) {
        return;
      }

      await completeAccountDeletion();
    } catch (error) {
      indexedDbOpenRecoveryState.markFailed(error);
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }
      reportAccountDeletionError(error);
    }
  }, [completeAccountDeletion, indexedDbOpenRecoveryState, isSessionVerified, reportAccountDeletionError]);

  useEffect(() => subscribeToAccountDeletionPending(() => {
    setIsAccountDeletionPendingState(isAccountDeletionPending());
  }), []);

  useEffect(() => {
    if (
      isSessionVerified
      && isAccountDeletionPendingState
      && !isAccountDeletionSubmitting
      && accountDeletionErrorMessage === ""
    ) {
      void completeAccountDeletion();
    }
  }, [accountDeletionErrorMessage, completeAccountDeletion, isAccountDeletionPendingState, isAccountDeletionSubmitting, isSessionVerified]);

  if (isAccountDeletionPendingState) {
    return (
      <StandaloneMessagePage locale={locale} className="page-state">
        <section className="panel panel-center state-panel">
          <h1 className="title">{t("app.deleteAccountTitle")}</h1>
          <p className="subtitle" role="status" data-testid="delete-account-progress">
            {isSessionVerified
              ? t(isAccountDeletionSubmitting && !isAccountDeletionServerConfirmed() ? "stripe.deletion.cancelling" : "app.deleteAccountInProgress")
              : t("app.deleteAccountRestoring")}
          </p>
          {visiblePendingAccountDeletionErrorMessage !== "" ? <p className="error-banner" role="alert" data-testid="delete-account-error">{visiblePendingAccountDeletionErrorMessage}</p> : null}
          <button
            className="primary-btn"
            type="button"
            disabled={isAccountDeletionSubmitting || (isSessionVerified === false && sessionLoadState !== "error")}
            onClick={() => void retryAccountDeletion()}
          >
            {isAccountDeletionSubmitting ? t("app.deleting") : t("app.deleteAccountRetry")}
          </button>
        </section>
      </StandaloneMessagePage>
    );
  }

  return children;
}
