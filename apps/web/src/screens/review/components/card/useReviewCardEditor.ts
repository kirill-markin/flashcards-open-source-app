import { normalizeOptionalCardText } from "../../../../appData/domain";
import { buildTagEdit } from "../../../../appData/domain/cardTags";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  toAnalyticsMediaUploadFailureReason,
  track,
  trackScreenViewed,
  trackScreenViewedOnDismiss,
} from "../../../../analytics";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../../../appError/AppErrorContext";
import { buildReloadRecoveryCardDraft } from "../../../../appError/appErrorPresentation";
import type { TranslationKey } from "../../../../i18n";
import { UnsupportedImagePreparationError } from "../../../../media/imagePreparation";
import { loadReviewQueueEditorCard } from "../../../../localDb/reviews/reviewQueueEditor";
import { SyncCacheOwnerChangedError } from "../../../../localDb/sync/cloudSettings";
import { captureAppOperationError } from "../../../../observability/appOperationObservation";
import { getExpectedCardMutationInlineErrorMessage } from "../../../cards/cardMutationErrors";
import {
  cancelCardFormTextareaSelectionRestore,
  captureCardFormTextareaSelection,
  createCardFormManagedMediaState,
  isCardFormManagedMediaProcessing,
  isCardFormStateDirty,
  scheduleCardFormTextareaSelectionRestore,
  toCardFormState,
  type CardFormImageMediaRequest,
  type CardFormMediaUploadRetryRequest,
  type CardFormManagedMediaField,
  type CardFormManagedMediaFieldState,
  type CardFormManagedMediaState,
  type CardFormState,
  type CardFormTextareaSelectionRestore,
  type CardFormTextareaSelectionSnapshot,
} from "../../../cards/form/CardForm";
import { prepareCardImageMediaAuthoring } from "../../../cards/form/cardImageAuthoring";
import {
  isGeneratedMediaLifecycleConflictPresent,
  mergeGeneratedMediaLifecycleConflicts,
  reconcileGeneratedMediaLifecycleChanges,
  type GeneratedMediaLifecycleConflict,
  type GeneratedMediaLifecycleTextReplacements,
} from "../../../cards/form/cardFormMediaLifecycle";
import { markMediaUploadTransferDueForRetry } from "../../../../localDb/mediaTransfers";
import type { Card, CloudSettings, UpdateCardInput } from "../../../../types";

export type ReviewEditorOpener = Readonly<{
  surface: "reviewPane" | "standaloneQueue" | "studyOptionsQueue";
  trigger: HTMLButtonElement;
  fallback: HTMLElement | null;
}>;

export type ReviewEditorPresentationToken = Readonly<{
  presentationGeneration: number;
}>;

type ReviewEditorIdentity = ReviewEditorPresentationToken & Readonly<{
  cardId: string;
  opener: ReviewEditorOpener;
  userId: string | null;
  workspaceId: string | null;
}>;

type ReviewCardObservationMarker = Readonly<Pick<
  Card,
  | "cardId"
  | "clientUpdatedAt"
  | "lastModifiedByReplicaId"
  | "lastOperationId"
  | "updatedAt"
>>;

type PendingReviewEditorTextareaSelectionRestore = Readonly<{
  removeBlurListener: () => void;
  restore: CardFormTextareaSelectionRestore;
}>;

type UseReviewCardEditorParams = Readonly<{
  cloudSettings: CloudSettings | null;
  deleteCardItem: (cardId: string) => Promise<Card>;
  installationId: string | null;
  localReadVersion: number;
  queueCards: ReadonlyArray<Card>;
  runMediaUploadTransfers: () => void;
  selectedCard: Card | null;
  setErrorMessage: (message: string) => void;
  t: (key: TranslationKey) => string;
  updateCardItem: (cardId: string, input: UpdateCardInput) => Promise<Card>;
  userId: string | null;
  workspaceId: string | null;
}>;

export type UseReviewCardEditorResult = Readonly<{
  editorErrorMessage: string;
  editingCard: Card | null;
  editorFormState: CardFormState;
  editorOpener: ReviewEditorOpener | null;
  captureEditorPresentationToken: () => ReviewEditorPresentationToken | null;
  handleEditorDelete: () => Promise<void>;
  handlePrepareImageMedia: (request: CardFormImageMediaRequest) => Promise<string | null>;
  handleEditorSaveForAiHandoff: () => Promise<Card | null>;
  handleRetryMediaUploadTransfer: (request: CardFormMediaUploadRetryRequest) => Promise<void>;
  handleEditorSave: () => Promise<void>;
  handleOpenEditor: (card: Card, opener: ReviewEditorOpener) => void;
  handleOpenQueueEditor: (cardId: string, opener: ReviewEditorOpener) => Promise<string | null>;
  handleCloseEditor: () => void;
  handleCloseEditorAfterAiHandoff: () => void;
  isEditorPresented: boolean;
  isEditorSaving: boolean;
  isEditorSubmissionAllowed: () => boolean;
  isEditorSubmissionBlocked: boolean;
  managedMediaState: CardFormManagedMediaState;
  shouldRestoreOpenerFocus: boolean;
  setEditorFormState: (nextFormState: CardFormState) => void;
}>;

function areReviewEditorIdentitiesEqual(
  left: ReviewEditorIdentity | null,
  right: ReviewEditorIdentity,
): boolean {
  return left !== null
    && left.cardId === right.cardId
    && left.presentationGeneration === right.presentationGeneration
    && left.userId === right.userId
    && left.workspaceId === right.workspaceId;
}

function toReviewCardObservationMarker(card: Card): ReviewCardObservationMarker {
  return {
    cardId: card.cardId,
    clientUpdatedAt: card.clientUpdatedAt,
    lastModifiedByReplicaId: card.lastModifiedByReplicaId,
    lastOperationId: card.lastOperationId,
    updatedAt: card.updatedAt,
  };
}

function areReviewCardObservationMarkersEqual(
  left: ReviewCardObservationMarker | null,
  right: ReviewCardObservationMarker,
): boolean {
  return left !== null
    && left.cardId === right.cardId
    && left.clientUpdatedAt === right.clientUpdatedAt
    && left.lastModifiedByReplicaId === right.lastModifiedByReplicaId
    && left.lastOperationId === right.lastOperationId
    && left.updatedAt === right.updatedAt;
}

function buildReviewEditorUpdate(baseline: Card, formState: CardFormState): UpdateCardInput {
  const { frontText, backText, tags } = formState;
  const tagEdit = buildTagEdit(baseline.tags, tags);
  return {
    ...(normalizeOptionalCardText(frontText) !== normalizeOptionalCardText(baseline.frontText) ? { frontText } : {}),
    ...(normalizeOptionalCardText(backText) !== normalizeOptionalCardText(baseline.backText) ? { backText } : {}),
    ...(tagEdit === undefined ? {} : { tagEdit }),
  };
}

export function useReviewCardEditor(params: UseReviewCardEditorParams): UseReviewCardEditorResult {
  const {
    cloudSettings,
    deleteCardItem,
    installationId,
    localReadVersion,
    queueCards,
    runMediaUploadTransfers,
    selectedCard,
    setErrorMessage,
    t,
    updateCardItem,
    userId,
    workspaceId,
  } = params;
  const {
    indexedDbOpenRecoveryState, registerReloadCardDraftReader, requireSyncCacheOwnerReload, showCapturedTechnicalError,
  } = useAppErrorDialog();
  const shouldRestoreOpenerFocus = useRef(true);
  const editorIdentityRef = useRef<ReviewEditorIdentity | null>(null);
  const reconciliationBaselineCardRef = useRef<Card | null>(null);
  const lastProcessedObservedCardMarkerRef = useRef<ReviewCardObservationMarker | null>(null);
  const editorFormStateRef = useRef<CardFormState>(toCardFormState(null));
  const pendingSaveRef = useRef<{ observedCard: Card | null } | null>(null);
  const mediaLifecycleConflictRef = useRef<GeneratedMediaLifecycleConflict | null>(null);
  const pendingTextareaSelectionRestoreRef = useRef<PendingReviewEditorTextareaSelectionRestore | null>(null);
  const textareaSelectionRestoreGenerationRef = useRef<number>(0);
  const syncGenerationRef = useRef<number>(0);
  const presentationGenerationRef = useRef<number>(0);
  const isEditorPresentedRef = useRef<boolean>(false);
  const [isEditorPresented, setIsEditorPresented] = useState<boolean>(false);
  const [editingCardId, setEditingCardId] = useState<string>("");
  const [queueEditingCard, setQueueEditingCard] = useState<Card | null>(null);
  const [editorFormState, setEditorFormState] = useState<CardFormState>(editorFormStateRef.current);
  const [editorErrorMessage, setEditorErrorMessage] = useState<string>("");
  const [mediaLifecycleConflict, setMediaLifecycleConflict] = useState<GeneratedMediaLifecycleConflict | null>(null);
  const [isEditorSaving, setIsEditorSaving] = useState<boolean>(false);
  const [managedMediaState, setManagedMediaState] = useState<CardFormManagedMediaState>(createCardFormManagedMediaState);
  const observedEditingCard = queueEditingCard ?? queueCards.find((card) => card.cardId === editingCardId)
    ?? (selectedCard?.cardId === editingCardId ? selectedCard : null);
  const queueEditingCardId = queueEditingCard?.cardId;
  const editingCard = isEditorPresented
    ? reconciliationBaselineCardRef.current
    : observedEditingCard;
  const isAuthoringMedia = isCardFormManagedMediaProcessing(managedMediaState);
  const isEditorSubmissionBlocked = mediaLifecycleConflict !== null
    && isGeneratedMediaLifecycleConflictPresent(mediaLifecycleConflict, editorFormState);

  useLayoutEffect(() => {
    if (!isEditorPresented) return;

    return registerReloadCardDraftReader(() => {
      const identity = editorIdentityRef.current;
      const baseline = reconciliationBaselineCardRef.current;
      if (!isEditorPresentedRef.current || identity === null || baseline?.cardId !== identity.cardId
        || identity.userId !== userId || identity.workspaceId !== workspaceId) return null;

      return buildReloadRecoveryCardDraft(editorFormStateRef.current, baseline);
    });
  }, [isEditorPresented, registerReloadCardDraftReader, userId, workspaceId]);

  const cancelPendingTextareaSelectionRestore = useCallback(
    function cancelPendingTextareaSelectionRestore(): void {
      textareaSelectionRestoreGenerationRef.current += 1;
      const pendingRestore = pendingTextareaSelectionRestoreRef.current;
      pendingTextareaSelectionRestoreRef.current = null;
      if (pendingRestore !== null) {
        pendingRestore.removeBlurListener();
        cancelCardFormTextareaSelectionRestore(pendingRestore.restore);
      }
    },
    [],
  );

  const resetTextareaSelectionRestore = useCallback(
    function resetTextareaSelectionRestore(): void {
      cancelPendingTextareaSelectionRestore();
      syncGenerationRef.current += 1;
    },
    [cancelPendingTextareaSelectionRestore],
  );

  const scheduleTextareaSelectionRestore = useCallback(
    function scheduleTextareaSelectionRestore(
      selection: CardFormTextareaSelectionSnapshot | null,
      replacements: GeneratedMediaLifecycleTextReplacements,
      nextFormState: CardFormState,
      identity: ReviewEditorIdentity,
      syncGeneration: number,
    ): void {
      cancelPendingTextareaSelectionRestore();
      const restoreGeneration = textareaSelectionRestoreGenerationRef.current;
      let didFinishSynchronously = false;
      let removeBlurListener = (): void => undefined;
      const restore = scheduleCardFormTextareaSelectionRestore(
        selection,
        replacements,
        nextFormState,
        () => (
          textareaSelectionRestoreGenerationRef.current === restoreGeneration
          && syncGenerationRef.current === syncGeneration
          && isEditorPresentedRef.current
          && areReviewEditorIdentitiesEqual(editorIdentityRef.current, identity)
        ),
        () => {
          didFinishSynchronously = true;
          removeBlurListener();
          if (textareaSelectionRestoreGenerationRef.current !== restoreGeneration) {
            return;
          }

          pendingTextareaSelectionRestoreRef.current = null;
        },
      );
      if (restore === null || didFinishSynchronously) {
        return;
      }

      const textarea = document.getElementById(restore.selection.textareaId);
      const handleTextareaBlur = function handleTextareaBlur(): void {
        cancelPendingTextareaSelectionRestore();
      };
      if (textarea instanceof HTMLTextAreaElement) {
        textarea.addEventListener("blur", handleTextareaBlur, { once: true });
        removeBlurListener = () => {
          textarea.removeEventListener("blur", handleTextareaBlur);
        };
      }
      pendingTextareaSelectionRestoreRef.current = {
        removeBlurListener,
        restore,
      };
    },
    [cancelPendingTextareaSelectionRestore],
  );

  /**
   * The single close path of the editor, so the single place the review screen is entered again.
   *
   * Every way out reaches here — the cancel button, a successful save, a delete, the workspace-change
   * guard, and the AI hand-off — and all of them leave the person on `/review`: the hand-off opens
   * the chat sidebar beside the review screen rather than navigating, and the sidebar reports no
   * screen of its own. The restore is guarded anyway, so a close that races a real departure names
   * nothing rather than a screen the person already left.
   */
  const handleCloseEditor = useCallback(function handleCloseEditor(): void {
    trackScreenViewedOnDismiss({ dismissed: "card_editor", restored: "review" });
    isEditorPresentedRef.current = false;
    editorIdentityRef.current = null;
    pendingSaveRef.current = null;
    reconciliationBaselineCardRef.current = null;
    lastProcessedObservedCardMarkerRef.current = null;
    mediaLifecycleConflictRef.current = null;
    resetTextareaSelectionRestore();
    setQueueEditingCard(null);
    setMediaLifecycleConflict(null);
    setIsEditorSaving(false);
    setIsEditorPresented(false);
  }, [resetTextareaSelectionRestore]);

  function handleCloseEditorAfterAiHandoff(): void {
    shouldRestoreOpenerFocus.current = false;
    handleCloseEditor();
  }

  function captureEditorPresentationToken(): ReviewEditorPresentationToken | null {
    return editorIdentityRef.current;
  }

  function isEditorPresentationCurrent(token: ReviewEditorPresentationToken): boolean {
    return isEditorPresentedRef.current && editorIdentityRef.current === token;
  }

  const rebaseEditorDraft = useCallback(function rebaseEditorDraft(
    previous: CardFormState,
    next: Card,
    identity: ReviewEditorIdentity,
    submittedFormState: CardFormState | null,
  ): void {
    const carriedSelection = pendingTextareaSelectionRestoreRef.current?.restore.selection ?? null;
    const selection = carriedSelection ?? captureCardFormTextareaSelection("review-card-editor");
    cancelPendingTextareaSelectionRestore();
    const reconciliation = reconcileGeneratedMediaLifecycleChanges(previous, next, editorFormStateRef.current, submittedFormState);
    const syncGeneration = syncGenerationRef.current + 1;
    syncGenerationRef.current = syncGeneration;
    reconciliationBaselineCardRef.current = next;
    editorFormStateRef.current = reconciliation.formState;
    setEditorFormState(reconciliation.formState);

    const existingConflict = mediaLifecycleConflictRef.current;
    const discoveredConflict = reconciliation.conflict.references.length === 0
      ? null
      : reconciliation.conflict;
    const nextConflict = discoveredConflict === null
      ? existingConflict
      : existingConflict === null
        ? discoveredConflict
        : mergeGeneratedMediaLifecycleConflicts(existingConflict, discoveredConflict);
    mediaLifecycleConflictRef.current = nextConflict;
    setMediaLifecycleConflict(nextConflict);
    scheduleTextareaSelectionRestore(
      selection,
      reconciliation.textReplacements,
      reconciliation.formState,
      identity,
      syncGeneration,
    );
  }, [cancelPendingTextareaSelectionRestore, scheduleTextareaSelectionRestore]);

  useLayoutEffect(() => {
    if (isEditorPresented === false) {
      return;
    }

    const identity = editorIdentityRef.current;
    if (identity === null || identity.workspaceId !== workspaceId || identity.userId !== userId) {
      handleCloseEditor();
      return;
    }
    if (observedEditingCard === null || observedEditingCard.cardId !== identity.cardId) {
      return;
    }

    const observedCardMarker = toReviewCardObservationMarker(observedEditingCard);
    if (
      areReviewCardObservationMarkersEqual(
        lastProcessedObservedCardMarkerRef.current,
        observedCardMarker,
      )
    ) {
      return;
    }

    lastProcessedObservedCardMarkerRef.current = observedCardMarker;
    const pendingSave = pendingSaveRef.current;
    if (pendingSave !== null) {
      // Keep the draft relative to the submitted fields until the write settles.
      pendingSave.observedCard = observedEditingCard;
      return;
    }

    const previousEditingCard = reconciliationBaselineCardRef.current;
    if (previousEditingCard === null || previousEditingCard.cardId !== observedEditingCard.cardId) {
      reconciliationBaselineCardRef.current = observedEditingCard;
      return;
    }

    rebaseEditorDraft(previousEditingCard, observedEditingCard, identity, null);
  }, [
    handleCloseEditor,
    isEditorPresented,
    localReadVersion,
    observedEditingCard,
    rebaseEditorDraft,
    userId,
    workspaceId,
  ]);

  const requireReloadOnOwnerMismatch = useCallback(function requireReloadOnOwnerMismatch(
    error: unknown,
    cardId: string,
  ): boolean {
    if (!(error instanceof SyncCacheOwnerChangedError)) return false;
    requireSyncCacheOwnerReload(error, () => captureAppOperationError(error, {
      feature: "review", operation: "review_queue_refresh", userId, workspaceId, installationId, entityId: cardId,
    }));
    return true;
  }, [requireSyncCacheOwnerReload, userId, workspaceId, installationId]);

  useEffect(() => {
    const identity = editorIdentityRef.current;
    if (queueEditingCardId === undefined || identity === null || workspaceId === null) return;
    let active = true;
    const isCurrent = (): boolean => active && editorIdentityRef.current === identity;

    async function refreshQueueEditingCard(workspaceId: string, cardId: string): Promise<void> {
      try {
        const card = await loadReviewQueueEditorCard(workspaceId, cardId, cloudSettings);
        if (!isCurrent()) return;
        indexedDbOpenRecoveryState.throwIfFailed();
        if (card === null) {
          setEditorErrorMessage(t("reviewEditor.errors.cardNotFound"));
          return;
        }
        setQueueEditingCard(card);
      } catch (error) {
        if (!isCurrent() || requireReloadOnOwnerMismatch(error, cardId)
          || markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) return;
        const inlineError = getExpectedCardMutationInlineErrorMessage(error, t("reviewEditor.errors.cardNotFound"));
        if (inlineError !== null) {
          setEditorErrorMessage(inlineError);
          return;
        }
        captureAppOperationError(error, {
          feature: "review", operation: "review_queue_refresh", userId, workspaceId, installationId, entityId: cardId,
        });
        showCapturedTechnicalError(error);
      }
    }

    void refreshQueueEditingCard(workspaceId, queueEditingCardId);
    return () => { active = false; };
  }, [cloudSettings, indexedDbOpenRecoveryState, installationId, localReadVersion, queueEditingCardId, requireReloadOnOwnerMismatch, showCapturedTechnicalError, t, userId, workspaceId]);

  useEffect(() => () => {
    resetTextareaSelectionRestore();
  }, [resetTextareaSelectionRestore]);

  /**
   * Presenting the editor is the entry into `card_editor`, reported here rather than from a mount
   * effect: `ReviewEditorModal` stays mounted across the whole review screen and returns null while
   * it is closed, so this state transition — after the guard that can refuse it — is the only moment
   * that means "the modal is now on screen". iOS reports the same surface from the equivalent
   * `.onAppear` on its card editor sheet.
   */
  function handleOpenEditor(card: Card, opener: ReviewEditorOpener): void {
    if (indexedDbOpenRecoveryState.hasFailed() || isEditorPresentedRef.current) {
      return;
    }

    trackScreenViewed("card_editor");
    shouldRestoreOpenerFocus.current = true;
    resetTextareaSelectionRestore();
    const initialFormState = toCardFormState(card);
    const presentationGeneration = presentationGenerationRef.current + 1;
    presentationGenerationRef.current = presentationGeneration;
    editorIdentityRef.current = {
      cardId: card.cardId,
      opener,
      presentationGeneration,
      userId,
      workspaceId,
    };
    reconciliationBaselineCardRef.current = card;
    lastProcessedObservedCardMarkerRef.current = toReviewCardObservationMarker(card);
    mediaLifecycleConflictRef.current = null;
    editorFormStateRef.current = initialFormState;
    isEditorPresentedRef.current = true;
    setEditingCardId(card.cardId);
    setEditorFormState(initialFormState);
    setEditorErrorMessage("");
    setMediaLifecycleConflict(null);
    setManagedMediaState(createCardFormManagedMediaState());
    setIsEditorSaving(false);
    setIsEditorPresented(true);
  }

  async function handleOpenQueueEditor(cardId: string, opener: ReviewEditorOpener): Promise<string | null> {
    if (indexedDbOpenRecoveryState.hasFailed() || isEditorPresentedRef.current) return null;
    const generation = presentationGenerationRef.current;
    const isCurrent = (): boolean => opener.trigger.isConnected && generation === presentationGenerationRef.current;
    try {
      if (workspaceId === null) throw new Error("Workspace is unavailable");
      const card = await loadReviewQueueEditorCard(workspaceId, cardId, cloudSettings);
      if (!isCurrent()) return null;
      indexedDbOpenRecoveryState.throwIfFailed();
      if (card === null) return t("reviewEditor.errors.cardNotFound");
      setQueueEditingCard(card);
      handleOpenEditor(card, opener);
      return null;
    } catch (error) {
      if (!isCurrent() || requireReloadOnOwnerMismatch(error, cardId)
        || markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) return null;
      const inlineError = getExpectedCardMutationInlineErrorMessage(error, t("reviewEditor.errors.cardNotFound"));
      if (inlineError !== null) return inlineError;
      captureAppOperationError(error, {
        feature: "review", operation: "review_queue_refresh", userId, workspaceId, installationId, entityId: cardId,
      });
      showCapturedTechnicalError(error);
      return t("appError.technicalError.message");
    }
  }

  function handleEditorFormStateChange(nextFormState: CardFormState): void {
    editorFormStateRef.current = nextFormState;
    setEditorFormState(nextFormState);
  }

  function isEditorSubmissionAllowed(): boolean {
    const conflict = mediaLifecycleConflictRef.current;
    return conflict === null
      || isGeneratedMediaLifecycleConflictPresent(conflict, editorFormStateRef.current) === false;
  }

  async function handleEditorSave(): Promise<void> {
    const presentation = editorIdentityRef.current;
    const savedCard = await saveEditorDraft();
    if (savedCard !== null && presentation !== null && isEditorPresentationCurrent(presentation)) {
      handleCloseEditor();
    }
  }

  async function saveEditorDraft(): Promise<Card | null> {
    if (pendingSaveRef.current !== null || indexedDbOpenRecoveryState.hasFailed()
      || isAuthoringMedia || isEditorSubmissionAllowed() === false) {
      return null;
    }

    if (editingCardId === "") {
      setEditorErrorMessage(t("reviewEditor.errors.cardNotFound"));
      return null;
    }

    const presentationToken = editorIdentityRef.current;
    if (presentationToken === null) {
      return null;
    }
    const submittedFormState = editorFormStateRef.current;
    const baseline = reconciliationBaselineCardRef.current;
    if (baseline === null) return null;
    const input = buildReviewEditorUpdate(baseline, submittedFormState);
    const pendingSave: { observedCard: Card | null } = { observedCard: null };
    pendingSaveRef.current = pendingSave;
    setIsEditorSaving(true);
    setEditorErrorMessage("");
    setErrorMessage("");

    try {
      const savedCard = await updateCardItem(editingCardId, input);
      indexedDbOpenRecoveryState.throwIfFailed();
      if (isEditorPresentationCurrent(presentationToken) === false) {
        return null;
      }

      if (isCardFormStateDirty({ ...baseline, ...submittedFormState }, editorFormStateRef.current)) {
        rebaseEditorDraft(submittedFormState, savedCard, presentationToken, null);
        return null;
      }

      reconciliationBaselineCardRef.current = savedCard;
      handleEditorFormStateChange(toCardFormState(savedCard));
      return savedCard;
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return null;
      }
      if (isEditorPresentationCurrent(presentationToken) === false) {
        return null;
      }

      if (pendingSave.observedCard !== null) {
        rebaseEditorDraft(baseline, pendingSave.observedCard, presentationToken, submittedFormState);
      }

      const expectedErrorMessage = getExpectedCardMutationInlineErrorMessage(error, t("reviewEditor.errors.cardNotFound"));
      if (expectedErrorMessage !== null) {
        setEditorErrorMessage(expectedErrorMessage);
        return null;
      }

      captureAppOperationError(error, {
        feature: "review",
        operation: "review_card_save",
        userId,
        workspaceId,
        installationId,
        entityId: editingCardId,
      });
      showCapturedTechnicalError(error);
      setEditorErrorMessage(t("appError.technicalError.message"));
      return null;
    } finally {
      if (indexedDbOpenRecoveryState.hasFailed() === false && isEditorPresentationCurrent(presentationToken)) {
        pendingSaveRef.current = null;
        setIsEditorSaving(false);
      }
    }
  }

  async function handleEditorDelete(): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed() || isAuthoringMedia) {
      return;
    }

    if (editingCardId === "") {
      setEditorErrorMessage(t("reviewEditor.errors.cardNotFound"));
      return;
    }

    if (window.confirm(t("reviewEditor.deleteConfirmation")) === false) {
      return;
    }

    setIsEditorSaving(true);
    setEditorErrorMessage("");
    setErrorMessage("");

    try {
      await deleteCardItem(editingCardId);
      indexedDbOpenRecoveryState.throwIfFailed();
      handleCloseEditor();
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      const expectedErrorMessage = getExpectedCardMutationInlineErrorMessage(error, t("reviewEditor.errors.cardNotFound"));
      if (expectedErrorMessage !== null) {
        setEditorErrorMessage(expectedErrorMessage);
        return;
      }

      captureAppOperationError(error, {
        feature: "review",
        operation: "review_card_delete",
        userId,
        workspaceId,
        installationId,
        entityId: editingCardId,
      });
      showCapturedTechnicalError(error);
      setEditorErrorMessage(t("appError.technicalError.message"));
    } finally {
      if (indexedDbOpenRecoveryState.hasFailed() === false) {
        setIsEditorSaving(false);
      }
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

    if (workspaceId === null) {
      setManagedMediaFieldError(request.field, t("cardForm.media.errors.workspaceUnavailable"));
      return null;
    }

    if (installationId === null) {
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
        workspaceId,
        installationId,
        file: request.file,
        altText: request.altText,
      }, indexedDbOpenRecoveryState.throwIfFailed);
      indexedDbOpenRecoveryState.throwIfFailed();
      runMediaUploadTransfers();
      // The same pair `CardFormScreen`'s copy of this handler reports, on the same surface: this
      // modal is what `handleOpenEditor` reports as `card_editor`, and it stays on `/review`.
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
        feature: "review",
        operation: "review_card_image_authoring",
        userId,
        workspaceId,
        installationId,
        entityId: editingCardId === "" ? null : editingCardId,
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

    setEditorErrorMessage("");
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
        feature: "review",
        operation: "review_card_image_upload_retry",
        userId,
        workspaceId: request.workspaceId,
        installationId,
        entityId: request.mediaAssetId,
      });
      showCapturedTechnicalError(error);
      setEditorErrorMessage(t("appError.technicalError.message"));
    }
  }

  return {
    captureEditorPresentationToken,
    editorErrorMessage,
    editingCard,
    editorFormState,
    editorOpener: isEditorPresented ? editorIdentityRef.current?.opener ?? null : null,
    handleEditorDelete,
    handlePrepareImageMedia,
    handleEditorSaveForAiHandoff: saveEditorDraft,
    handleRetryMediaUploadTransfer,
    handleEditorSave,
    handleOpenEditor,
    handleOpenQueueEditor,
    handleCloseEditor,
    handleCloseEditorAfterAiHandoff,
    isEditorPresented,
    isEditorSaving,
    isEditorSubmissionAllowed,
    isEditorSubmissionBlocked,
    managedMediaState,
    shouldRestoreOpenerFocus: shouldRestoreOpenerFocus.current,
    setEditorFormState: handleEditorFormStateChange,
  };
}
