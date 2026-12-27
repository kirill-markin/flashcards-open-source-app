import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useAppData } from "../../../appData";
import { normalizeOptionalCardText } from "../../../appData/domain";
import { buildTagEdit, rebaseTagDraft } from "../../../appData/domain/cardTags";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../../appError/AppErrorContext";
import { buildReloadRecoveryCardDraft } from "../../../appError/appErrorPresentation";
import { useAiCardHandoff } from "../../../chat/handoff/useAiCardHandoff";
import { useI18n } from "../../../i18n";
import { CardMaintenanceAction } from "../../settings/workspace/CardMaintenanceAction";
import {
  cancelCardFormTextareaSelectionRestore,
  captureCardFormTextareaSelection,
  CardFormFields,
  createCardFormManagedMediaState,
  isCardFormManagedMediaProcessing,
  isCardFormStateDirty,
  scheduleCardFormTextareaSelectionRestore,
  toCardFormState,
  type CardFormImageMediaRequest,
  type CardFormFieldsHandle,
  type CardFormMediaUploadRetryRequest,
  type CardFormManagedMediaField,
  type CardFormManagedMediaFieldState,
  type CardFormManagedMediaState,
  type CardFormState,
  type CardFormTextareaSelectionRestore,
  type CardFormTextareaSelectionSnapshot,
} from "./CardForm";
import type { CardFormTagEdit } from "./CardFormTagsField";
import { prepareCardImageMediaAuthoring } from "./cardImageAuthoring";
import {
  isGeneratedMediaLifecycleConflictPresent,
  mergeGeneratedMediaLifecycleConflicts,
  reconcileGeneratedMediaLifecycleChanges,
  type GeneratedMediaLifecycleConflict,
  type GeneratedMediaLifecycleTextReplacements,
} from "./cardFormMediaLifecycle";
import {
  areCardFormIdentitiesEqual,
  isWorkspaceUnavailableError,
  useCardFormInitialLoad,
  workspaceUnavailableErrorMessage,
  type CardFormIdentity,
  type CardFormLoadOutcome,
  type CardFormLoadRequest,
} from "./useCardFormInitialLoad";
import { getExpectedCardMutationInlineErrorMessage } from "../cardMutationErrors";
import { toAnalyticsMediaUploadFailureReason, track } from "../../../analytics";
import type { Card, CreateCardInput, TagSuggestion, UpdateCardInput } from "../../../types";
import { loadWorkspaceTagsSummary } from "../../../localDb/cards/workspace";
import { markMediaUploadTransferDueForRetry } from "../../../localDb/mediaTransfers";
import { UnsupportedImagePreparationError } from "../../../media/imagePreparation";
import { captureAppOperationError } from "../../../observability/appOperationObservation";
import { cardsRoute } from "../../../routes";
import { useWorkspacePath } from "../../../useWorkspacePath";

function toTagSuggestions(tags: Awaited<ReturnType<typeof loadWorkspaceTagsSummary>>["tags"]): ReadonlyArray<TagSuggestion> {
  return tags.map((tagSummary) => ({
    tag: tagSummary.tag,
    countState: "ready",
    cardsCount: tagSummary.cardsCount,
  }));
}

type PendingCardFormTextareaSelectionRestore = Readonly<{
  restore: CardFormTextareaSelectionRestore;
  restoreGeneration: number;
}>;

export function CardFormScreen(): ReactElement {
  const { cardId } = useParams();
  const navigate = useNavigate();
  const workspacePath = useWorkspacePath();
  const { t } = useI18n();
  const {
    activeWorkspace,
    cloudSettings,
    createCardItem,
    updateCardItem,
    deleteCardItem,
    setErrorMessage,
    localReadVersion,
    requireActiveWorkspaceSync,
    runMediaUploadTransfers,
    session,
    isSessionVerified,
  } = useAppData();
  const { indexedDbOpenRecoveryState, registerReloadCardDraftReader, showCapturedTechnicalError } = useAppErrorDialog();
  const cardFormFieldsRef = useRef<CardFormFieldsHandle | null>(null);
  const formIdentityRef = useRef<CardFormIdentity | null>(null);
  const reconciliationBaselineCardRef = useRef<Card | null>(null);
  const submittedCardTextRef = useRef<Readonly<{
    identity: CardFormIdentity;
    frontText: string;
    backText: string;
  }> | null>(null);
  const pendingTextareaSelectionRestoreRef = useRef<PendingCardFormTextareaSelectionRestore | null>(null);
  const textareaSelectionRestoreGenerationRef = useRef<number>(0);
  const textareaSelectionRef = useRef<CardFormTextareaSelectionSnapshot | null>(null);
  const [currentCard, setCurrentCard] = useState<Card | null>(null);
  const formStateRef = useRef<CardFormState>(toCardFormState(null));
  const [formState, setFormState] = useState<CardFormState>(formStateRef.current);
  const [tagSuggestions, setTagSuggestions] = useState<ReadonlyArray<TagSuggestion>>([]);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [isDeleting, setIsDeleting] = useState<boolean>(false);
  const [refreshErrorMessage, setRefreshErrorMessage] = useState<string>("");
  const [actionErrorMessage, setActionErrorMessage] = useState<string>("");
  const mediaLifecycleConflictRef = useRef<GeneratedMediaLifecycleConflict | null>(null);
  const [mediaLifecycleConflict, setMediaLifecycleConflict] = useState<GeneratedMediaLifecycleConflict | null>(null);
  const [managedMediaState, setManagedMediaState] = useState<CardFormManagedMediaState>(createCardFormManagedMediaState);
  const observationIdentityRef = useRef<Readonly<{
    userId: string | null;
    installationId: string | null;
  }>>({
    userId: null,
    installationId: null,
  });
  const successfulMutationGenerationRef = useRef<number>(0);
  const isCreateMode = cardId === undefined;
  const handoffCardToAi = useAiCardHandoff();
  const isAuthoringMedia = isCardFormManagedMediaProcessing(managedMediaState);
  const isGuestSessionRestoring = session?.browserGuestCapabilities?.isGuest === true
    && isSessionVerified === false;
  const isSubmissionBlocked = mediaLifecycleConflict !== null
    && isGeneratedMediaLifecycleConflictPresent(mediaLifecycleConflict, formState);
  observationIdentityRef.current = {
    userId: session?.userId ?? null,
    installationId: cloudSettings?.installationId ?? null,
  };
  const workspaceId = activeWorkspace?.workspaceId ?? null;
  const userId = session?.userId ?? null;
  const renderedFormIdentity = useMemo<CardFormIdentity>(() => ({
    cardId: cardId ?? null,
    workspaceId,
    userId,
  }), [cardId, workspaceId, userId]);

  const cancelPendingTextareaSelectionRestore = useCallback(
    function cancelPendingTextareaSelectionRestore(): void {
      textareaSelectionRestoreGenerationRef.current += 1;
      const pendingRestore = pendingTextareaSelectionRestoreRef.current;
      pendingTextareaSelectionRestoreRef.current = null;
      if (pendingRestore !== null) {
        cancelCardFormTextareaSelectionRestore(pendingRestore.restore);
      }
    },
    [],
  );

  const resetTextareaSelectionRestore = useCallback(
    function resetTextareaSelectionRestore(): void {
      cancelPendingTextareaSelectionRestore();
      textareaSelectionRef.current = null;
    },
    [cancelPendingTextareaSelectionRestore],
  );

  const captureCurrentTextareaSelection = useCallback(
    function captureCurrentTextareaSelection(): void {
      textareaSelectionRef.current = captureCardFormTextareaSelection("card-form-screen");
    },
    [],
  );

  const scheduleTextareaSelectionRestore = useCallback(
    function scheduleTextareaSelectionRestore(
      selection: CardFormTextareaSelectionSnapshot | null,
      replacements: GeneratedMediaLifecycleTextReplacements,
      nextFormState: CardFormState,
      isLatestLoadRequest: () => boolean,
    ): void {
      cancelPendingTextareaSelectionRestore();
      const restoreGeneration = textareaSelectionRestoreGenerationRef.current;
      let didFinishSynchronously = false;
      const restore = scheduleCardFormTextareaSelectionRestore(
        selection,
        replacements,
        nextFormState,
        () => (
          textareaSelectionRestoreGenerationRef.current === restoreGeneration
          && isLatestLoadRequest()
        ),
        () => {
          didFinishSynchronously = true;
          if (textareaSelectionRestoreGenerationRef.current !== restoreGeneration) {
            return;
          }

          pendingTextareaSelectionRestoreRef.current = null;
          textareaSelectionRef.current = null;
        },
      );
      if (restore === null) {
        textareaSelectionRef.current = null;
        return;
      }
      if (didFinishSynchronously) {
        return;
      }

      textareaSelectionRef.current = restore.selection;
      pendingTextareaSelectionRestoreRef.current = {
        restore,
        restoreGeneration,
      };
    },
    [cancelPendingTextareaSelectionRestore],
  );

  const beginLoadRequest = useCallback(function beginLoadRequest(
    isLatestLoadRequest: () => boolean,
  ): CardFormLoadRequest {
    const carriedTextareaSelection = (
      pendingTextareaSelectionRestoreRef.current?.restore.selection ?? null
    );
    const shouldCarryPendingSelection = carriedTextareaSelection !== null;
    if (shouldCarryPendingSelection === false) {
      captureCurrentTextareaSelection();
    }
    cancelPendingTextareaSelectionRestore();
    const isSameFormIdentity = areCardFormIdentitiesEqual(formIdentityRef.current, renderedFormIdentity);
    const isBackgroundRefresh = isSameFormIdentity
      && (isCreateMode || reconciliationBaselineCardRef.current !== null);
    if (isBackgroundRefresh === false) {
      setRefreshErrorMessage("");
      setActionErrorMessage("");
    }
    if (renderedFormIdentity.workspaceId === null) {
      resetTextareaSelectionRestore();
    }
    const restoreCarriedTextareaSelection = function restoreCarriedTextareaSelection(): void {
      if (
        isBackgroundRefresh === false
        || carriedTextareaSelection === null
      ) {
        return;
      }

      scheduleTextareaSelectionRestore(
        carriedTextareaSelection,
        {
          frontText: [],
          backText: [],
        },
        formStateRef.current,
        isLatestLoadRequest,
      );
    };

    const finishLoadRequest = function finishLoadRequest(outcome: CardFormLoadOutcome): void {
      if (outcome.kind === "refreshFailed") {
        restoreCarriedTextareaSelection();
        setRefreshErrorMessage(outcome.errorMessage);
        return;
      }

      const { tagsSummary, loadedCard } = outcome;
      if (shouldCarryPendingSelection === false) {
        captureCurrentTextareaSelection();
      }

      if (
        loadedCard === null
        && isCreateMode === false
        && isBackgroundRefresh
      ) {
        restoreCarriedTextareaSelection();
        setRefreshErrorMessage(t("cardForm.errors.cardNotFound"));
        return;
      }

      setRefreshErrorMessage("");
      setTagSuggestions(toTagSuggestions(tagsSummary.tags));
      const previousCard = reconciliationBaselineCardRef.current;
      setCurrentCard(loadedCard);
      if (loadedCard !== null) {
        if (
          isSameFormIdentity
          && previousCard !== null
          && previousCard.cardId === loadedCard.cardId
        ) {
          const reconciliation = reconcileGeneratedMediaLifecycleChanges(
            previousCard,
            loadedCard,
            formStateRef.current,
            null,
          );
          const nextFormState = {
            ...reconciliation.formState,
            status: formStateRef.current.status === previousCard.status ? loadedCard.status : formStateRef.current.status,
          };
          scheduleTextareaSelectionRestore(
            carriedTextareaSelection ?? textareaSelectionRef.current,
            reconciliation.textReplacements,
            nextFormState,
            isLatestLoadRequest,
          );
          formStateRef.current = nextFormState;
          setFormState(nextFormState);
          const existingConflict = mediaLifecycleConflictRef.current;
          const discoveredConflict = reconciliation.conflict.references.length === 0
            ? null
            : reconciliation.conflict;
          const nextConflict = discoveredConflict === null
            ? existingConflict
            : existingConflict === null
              ? discoveredConflict
              : mergeGeneratedMediaLifecycleConflicts(existingConflict, discoveredConflict);
          reconciliationBaselineCardRef.current = loadedCard;
          if (nextConflict === null) {
            mediaLifecycleConflictRef.current = null;
            setMediaLifecycleConflict(null);
          } else {
            mediaLifecycleConflictRef.current = nextConflict;
            setMediaLifecycleConflict(nextConflict);
          }
        } else {
          const initialFormState = toCardFormState(loadedCard);
          reconciliationBaselineCardRef.current = loadedCard;
          mediaLifecycleConflictRef.current = null;
          resetTextareaSelectionRestore();
          formStateRef.current = initialFormState;
          formIdentityRef.current = renderedFormIdentity;
          setMediaLifecycleConflict(null);
          setFormState(initialFormState);
        }
      } else if (isCreateMode) {
        if (isSameFormIdentity === false) {
          const initialFormState = toCardFormState(null);
          reconciliationBaselineCardRef.current = null;
          mediaLifecycleConflictRef.current = null;
          resetTextareaSelectionRestore();
          formStateRef.current = initialFormState;
          formIdentityRef.current = renderedFormIdentity;
          setMediaLifecycleConflict(null);
          setFormState(initialFormState);
        } else {
          scheduleTextareaSelectionRestore(
            carriedTextareaSelection ?? textareaSelectionRef.current,
            {
              frontText: [],
              backText: [],
            },
            formStateRef.current,
            isLatestLoadRequest,
          );
        }
      } else {
        const initialFormState = toCardFormState(null);
        reconciliationBaselineCardRef.current = null;
        mediaLifecycleConflictRef.current = null;
        resetTextareaSelectionRestore();
        formStateRef.current = initialFormState;
        formIdentityRef.current = renderedFormIdentity;
        setMediaLifecycleConflict(null);
        setFormState(initialFormState);
      }
    };

    return {
      isBackgroundRefresh,
      finish: finishLoadRequest,
    };
  }, [
    cancelPendingTextareaSelectionRestore,
    captureCurrentTextareaSelection,
    isCreateMode,
    renderedFormIdentity,
    resetTextareaSelectionRestore,
    scheduleTextareaSelectionRestore,
    t,
  ]);

  const { isLoading, loadErrorMessage, retry: loadScreenData } = useCardFormInitialLoad({
    renderedFormIdentity,
    isCreateMode,
    isSessionVerified,
    localReadVersion,
    requireActiveWorkspaceSync,
    indexedDbOpenRecoveryState,
    showCapturedTechnicalError,
    observationIdentityRef,
    successfulMutationGenerationRef,
    t,
    beginLoadRequest,
  });

  useLayoutEffect(() => {
    if (isLoading || loadErrorMessage !== "") {
      return;
    }

    return registerReloadCardDraftReader(() => {
      if (areCardFormIdentitiesEqual(formIdentityRef.current, renderedFormIdentity) === false) {
        return null;
      }

      const submittedCardText = submittedCardTextRef.current;
      const baseline = submittedCardText?.identity === renderedFormIdentity
        ? submittedCardText
        : reconciliationBaselineCardRef.current;
      return buildReloadRecoveryCardDraft(formStateRef.current, baseline);
    });
  }, [isLoading, loadErrorMessage, registerReloadCardDraftReader, renderedFormIdentity]);

  useEffect(() => () => {
    resetTextareaSelectionRestore();
  }, [resetTextareaSelectionRestore]);

  function buildUpdatePayload(): UpdateCardInput {
    const currentFormState = formStateRef.current;
    const baseline = reconciliationBaselineCardRef.current;
    if (baseline === null) throw new Error("Cannot edit a card before it is loaded.");
    const { frontText, backText, status, tags } = currentFormState;
    const tagEdit = buildTagEdit(baseline.tags, tags);
    const didEditStatus = status !== baseline.status;
    const didEditText = normalizeOptionalCardText(frontText) !== normalizeOptionalCardText(baseline.frontText)
      || normalizeOptionalCardText(backText) !== normalizeOptionalCardText(baseline.backText);
    if (didEditStatus && !didEditText && tagEdit === undefined) {
      return { status };
    }

    return {
      frontText,
      backText,
      ...(didEditStatus ? { status } : {}),
      ...(tagEdit === undefined ? {} : { tagEdit }),
    };
  }

  function handleFormStateChange(nextFormState: CardFormState, tagEdit?: CardFormTagEdit): void {
    const currentFormState = formStateRef.current;
    const resolvedFormState = tagEdit === undefined ? nextFormState : {
      ...currentFormState,
      tags: rebaseTagDraft(tagEdit.baseline, currentFormState.tags, tagEdit.draft),
    };
    formStateRef.current = resolvedFormState;
    setFormState(resolvedFormState);
  }

  function isSubmissionAllowed(): boolean {
    const conflict = mediaLifecycleConflictRef.current;
    if (conflict === null) {
      return true;
    }

    return isGeneratedMediaLifecycleConflictPresent(conflict, formStateRef.current) === false;
  }

  async function saveCurrentCard(): Promise<Card | null> {
    if (indexedDbOpenRecoveryState.hasFailed() || isGuestSessionRestoring || isSubmissionAllowed() === false) {
      return null;
    }

    if (cardId === undefined) {
      setActionErrorMessage(t("cardForm.errors.cardIdRequired"));
      return null;
    }

    setIsSaving(true);
    setActionErrorMessage("");
    setErrorMessage("");

    try {
      const savedCard = await updateCardItem(cardId, buildUpdatePayload());
      indexedDbOpenRecoveryState.throwIfFailed();
      successfulMutationGenerationRef.current += 1;
      reconciliationBaselineCardRef.current = savedCard;
      setCurrentCard(savedCard);
      const savedFormState = toCardFormState(savedCard);
      formStateRef.current = savedFormState;
      setFormState(savedFormState);
      return savedCard;
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return null;
      }
      const expectedErrorMessage = getExpectedCardMutationInlineErrorMessage(error, t("cardForm.errors.cardNotFound"));
      if (expectedErrorMessage !== null) {
        setActionErrorMessage(expectedErrorMessage);
        return null;
      }

      if (isWorkspaceUnavailableError(error)) {
        setActionErrorMessage(workspaceUnavailableErrorMessage);
        return null;
      }

      captureAppOperationError(error, {
        feature: "cards",
        operation: "card_save",
        userId: session?.userId ?? null,
        workspaceId: activeWorkspace?.workspaceId ?? null,
        installationId: cloudSettings?.installationId ?? null,
        entityId: cardId,
      });
      showCapturedTechnicalError(error);
      setActionErrorMessage(t("appError.technicalError.message"));
      return null;
    } finally {
      if (indexedDbOpenRecoveryState.hasFailed() === false) {
        setIsSaving(false);
      }
    }
  }

  async function handleSubmit(): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed() || isGuestSessionRestoring) {
      return;
    }

    cardFormFieldsRef.current?.commitTagsDraft();
    if (isSubmissionAllowed() === false) {
      return;
    }

    setIsSaving(true);
    setActionErrorMessage("");
    setErrorMessage("");

    try {
      const { frontText, backText, tags } = formStateRef.current;
      if (isCreateMode) {
        const payload: CreateCardInput = { frontText, backText, tags };
        await createCardItem(payload);
      } else if (cardId !== undefined) {
        await updateCardItem(cardId, buildUpdatePayload());
      }

      indexedDbOpenRecoveryState.throwIfFailed();
      if (areCardFormIdentitiesEqual(formIdentityRef.current, renderedFormIdentity)) {
        // A completed save can still be visible while navigation commits.
        submittedCardTextRef.current = { identity: renderedFormIdentity, frontText, backText };
      }
      if (isCreateMode) {
        track({ name: "manual_card_saved", screen: "card_editor" });
      }

      navigate(workspacePath(cardsRoute));
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      const expectedErrorMessage = getExpectedCardMutationInlineErrorMessage(error, t("cardForm.errors.cardNotFound"));
      if (expectedErrorMessage !== null) {
        setActionErrorMessage(expectedErrorMessage);
        return;
      }

      if (isWorkspaceUnavailableError(error)) {
        setActionErrorMessage(workspaceUnavailableErrorMessage);
        return;
      }

      captureAppOperationError(error, {
        feature: "cards",
        operation: "card_save",
        userId: session?.userId ?? null,
        workspaceId: activeWorkspace?.workspaceId ?? null,
        installationId: cloudSettings?.installationId ?? null,
        entityId: cardId ?? null,
      });
      showCapturedTechnicalError(error);
      setActionErrorMessage(t("appError.technicalError.message"));
    } finally {
      if (indexedDbOpenRecoveryState.hasFailed() === false) {
        setIsSaving(false);
      }
    }
  }

  async function handleEditWithAi(): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed() || isAuthoringMedia || isGuestSessionRestoring) {
      return;
    }

    cardFormFieldsRef.current?.commitTagsDraft();
    if (isSubmissionAllowed() === false) {
      return;
    }

    if (currentCard === null) {
      return;
    }

    track({ name: "review_card_ai_requested", screen: "card_editor" });
    if (isCardFormStateDirty(currentCard, formStateRef.current) === false) {
      const didHandoff = await handoffCardToAi(currentCard);
      if (didHandoff === false || indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }
      return;
    }

    const savedCard = await saveCurrentCard();
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }
    if (savedCard === null) {
      return;
    }

    const didHandoff = await handoffCardToAi(savedCard);
    if (didHandoff === false || indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }
  }

  function setManagedMediaFieldState(
    field: CardFormManagedMediaField,
    nextState: CardFormManagedMediaFieldState,
  ): void {
    setManagedMediaState((currentState) => ({
      ...currentState,
      [field]: nextState,
    }));
  }

  function setManagedMediaFieldError(field: CardFormManagedMediaField, errorMessage: string): void {
    setManagedMediaFieldState(field, {
      isProcessing: false,
      errorMessage,
    });
  }

  async function handlePrepareImageMedia(request: CardFormImageMediaRequest): Promise<string | null> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return null;
    }

    if (activeWorkspace === null) {
      setManagedMediaFieldError(request.field, t("cardForm.media.errors.workspaceUnavailable"));
      return null;
    }

    if (cloudSettings === null) {
      setManagedMediaFieldError(request.field, t("cardForm.media.errors.installationUnavailable"));
      return null;
    }

    setManagedMediaFieldState(request.field, {
      isProcessing: true,
      errorMessage: "",
    });
    setErrorMessage("");

    try {
      const result = await prepareCardImageMediaAuthoring({
        workspaceId: activeWorkspace.workspaceId,
        installationId: cloudSettings.installationId,
        file: request.file,
        altText: request.altText,
      }, indexedDbOpenRecoveryState.throwIfFailed);
      indexedDbOpenRecoveryState.throwIfFailed();
      runMediaUploadTransfers();
      // Reported where the image reaches the card's text, never where the file chooser opened: a
      // chooser someone backs out of attached nothing. The guards above return before anything was
      // attempted, so they report neither half.
      track({ name: "media_attached", source: "photo_library", screen: "card_editor" });
      return result.markdown;
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return null;
      }

      track({
        name: "media_upload_failed",
        reason: toAnalyticsMediaUploadFailureReason(error),
      });

      if (error instanceof UnsupportedImagePreparationError) {
        setManagedMediaFieldError(request.field, t("cardForm.media.errors.unsupportedImage"));
        return null;
      }

      captureAppOperationError(error, {
        feature: "cards",
        operation: "card_image_authoring",
        userId: session?.userId ?? null,
        workspaceId: activeWorkspace.workspaceId,
        installationId: cloudSettings.installationId,
        entityId: cardId ?? null,
      });
      showCapturedTechnicalError(error);
      setManagedMediaFieldError(request.field, t("cardForm.media.errors.processingFailed"));
      return null;
    } finally {
      if (indexedDbOpenRecoveryState.hasFailed() === false) {
        setManagedMediaState((currentState) => ({
          ...currentState,
          [request.field]: {
            ...currentState[request.field],
            isProcessing: false,
          },
        }));
      }
    }
  }

  async function handleRetryMediaUploadTransfer(request: CardFormMediaUploadRetryRequest): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    setActionErrorMessage("");
    setErrorMessage("");

    try {
      await markMediaUploadTransferDueForRetry({
        ...request,
        retryAt: new Date().toISOString(),
      });
      indexedDbOpenRecoveryState.throwIfFailed();
      runMediaUploadTransfers();
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      captureAppOperationError(error, {
        feature: "cards",
        operation: "card_image_upload_retry",
        userId: session?.userId ?? null,
        workspaceId: request.workspaceId,
        installationId: cloudSettings?.installationId ?? null,
        entityId: request.mediaAssetId,
      });
      showCapturedTechnicalError(error);
      setActionErrorMessage(t("appError.technicalError.message"));
    }
  }

  async function handleDelete(): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    if (cardId === undefined) {
      setActionErrorMessage(t("cardForm.errors.cardIdRequired"));
      return;
    }

    if (window.confirm(t("cardForm.deleteConfirmation")) === false) {
      return;
    }

    setIsDeleting(true);
    setActionErrorMessage("");
    setErrorMessage("");

    try {
      await deleteCardItem(cardId);
      indexedDbOpenRecoveryState.throwIfFailed();
      navigate(workspacePath(cardsRoute));
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      const expectedErrorMessage = getExpectedCardMutationInlineErrorMessage(error, t("cardForm.errors.cardNotFound"));
      if (expectedErrorMessage !== null) {
        setActionErrorMessage(expectedErrorMessage);
        return;
      }

      if (isWorkspaceUnavailableError(error)) {
        setActionErrorMessage(workspaceUnavailableErrorMessage);
        return;
      }

      captureAppOperationError(error, {
        feature: "cards",
        operation: "card_delete",
        userId: session?.userId ?? null,
        workspaceId: activeWorkspace?.workspaceId ?? null,
        installationId: cloudSettings?.installationId ?? null,
        entityId: cardId,
      });
      showCapturedTechnicalError(error);
      setActionErrorMessage(t("appError.technicalError.message"));
    } finally {
      if (indexedDbOpenRecoveryState.hasFailed() === false) {
        setIsDeleting(false);
      }
    }
  }

  if (isLoading || loadErrorMessage !== "") {
    return (
      <main className="container">
        <section className="panel screen-panel">
          <div className="screen-head">
            <h1 className="title">{isCreateMode ? t("cardForm.title.new") : t("cardForm.title.edit")}</h1>
          </div>
          <div className="screen-body card-form-load-state">
            {isLoading ? (
              <>
                <span className="page-state-spinner" aria-hidden="true" />
                <p className="subtitle" role="status">{t("cardForm.loading")}</p>
              </>
            ) : (
              <>
                <p className="subtitle card-form-load-error" role="alert" data-testid="card-form-load-error">
                  {loadErrorMessage}
                </p>
                <button
                  className="ghost-btn"
                  type="button"
                  onClick={() => void loadScreenData()}
                  data-testid="card-form-load-retry"
                >
                  {t("common.retry")}
                </button>
              </>
            )}
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="container">
      <section className="panel">
        {isSubmissionBlocked ? (
          <p className="error-banner" role="alert" data-testid="card-form-lifecycle-conflict">
            {t("cardForm.errors.mediaLifecycleConflict")}
          </p>
        ) : null}
        {refreshErrorMessage !== "" ? (
          <>
            <p className="error-banner" role="alert" data-testid="card-form-refresh-error">
              {refreshErrorMessage}
            </p>
            <button
              className="ghost-btn"
              type="button"
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={() => void loadScreenData()}
              data-testid="card-form-refresh-retry"
            >
              {t("common.retry")}
            </button>
          </>
        ) : null}
        {actionErrorMessage !== "" ? (
          <p className="error-banner" role="alert" data-testid="card-form-action-error">
            {actionErrorMessage}
          </p>
        ) : null}
        <div className="screen-head">
          <div>
            <h1 className="title">{isCreateMode ? t("cardForm.title.new") : t("cardForm.title.edit")}</h1>
            <p className="subtitle">{t("cardForm.subtitle")}</p>
          </div>
          <div className="screen-actions">
            <Link className="ghost-btn" to={workspacePath(cardsRoute)}>{t("cardForm.actions.back")}</Link>
            {!isCreateMode && currentCard !== null ? (
              <button
                type="button"
                className="ghost-btn review-editor-ai-btn"
                disabled={isSaving || isDeleting || isAuthoringMedia || isSubmissionBlocked || isGuestSessionRestoring}
                onClick={() => void handleEditWithAi()}
                data-testid="card-form-edit-with-ai"
              >
                {t("cardForm.actions.editWithAi")}
              </button>
            ) : null}
            {!isCreateMode ? (
              <button
                type="button"
                className="ghost-btn settings-danger-btn"
                disabled={isSaving || isDeleting || isAuthoringMedia}
                onClick={() => void handleDelete()}
                data-testid="card-form-delete"
              >
                {isDeleting ? t("cardForm.actions.deleting") : t("cardForm.actions.delete")}
              </button>
            ) : null}
            <button
              type="button"
              className="primary-btn"
              disabled={isSaving || isDeleting || isAuthoringMedia || isSubmissionBlocked || isGuestSessionRestoring}
              aria-busy={isSaving || isGuestSessionRestoring}
              onClick={() => void handleSubmit()}
              data-testid="card-form-save"
            >
              {isSaving ? t("cardForm.actions.saving") : t("cardForm.actions.save")}
            </button>
          </div>
        </div>

        {isGuestSessionRestoring ? <p className="subtitle" role="status">{t("loading.restoringSession")}</p> : null}

        <CardFormFields
          ref={cardFormFieldsRef}
          tagSuggestions={tagSuggestions}
          currentCard={currentCard}
          metadataAction={isCreateMode || currentCard === null ? undefined : (
            <CardMaintenanceAction
              kind="resetCard"
              target={currentCard.cardId}
              disabled={isSaving || isDeleting || isAuthoringMedia}
            />
          )}
          formState={formState}
          formIdPrefix="card-form-screen"
          isSaving={isSaving}
          localReadVersion={localReadVersion}
          managedMediaState={managedMediaState}
          workspaceId={activeWorkspace?.workspaceId ?? null}
          onChange={handleFormStateChange}
          onPrepareImageMedia={handlePrepareImageMedia}
          onRetryMediaUploadTransfer={handleRetryMediaUploadTransfer}
        >
          {currentCard !== null ? (
            <div className="form-label content-card content-card-section">
              <label htmlFor="card-form-status">
                <span>{t("common.status")}</span>
              </label>
              <select
                id="card-form-status"
                className="settings-input"
                data-testid="card-form-status"
                value={formState.status}
                disabled={isSaving || isDeleting || isGuestSessionRestoring}
                onChange={(event) => handleFormStateChange({
                  ...formStateRef.current,
                  status: event.currentTarget.value === "suspended" ? "suspended" : "active",
                })}
              >
                <option value="active">{t("cardForm.status.active")}</option>
                <option value="suspended">{t("cardForm.status.suspended")}</option>
              </select>
            </div>
          ) : null}
        </CardFormFields>
      </section>
    </main>
  );
}
