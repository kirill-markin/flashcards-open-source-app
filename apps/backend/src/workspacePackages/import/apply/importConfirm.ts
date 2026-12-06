import type { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { listCardsByIdsInExecutor, type Card } from "../../../cards";
import { completeServerCardAdditionOnboardingInExecutor } from "../../../cards/additionOnboarding";
import {
  transactionWithWorkspaceScope,
  transactionWithWorkspaceScopeReadOnly,
  type DatabaseExecutor,
  type WorkspaceDatabaseScope,
} from "../../../database";
import { assertReplicaBelongsToWorkspaceInExecutor } from "../../../mediaAssets/workspaceReplicas";
import type { BackendObservationScope } from "../../../observability/sentry";
import { transactionWithWorkspaceScopeReportingContentWrites } from "../../../productAnalytics/serverFacts/contentWrites";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../../../sync/replication/changes";
import { HttpError } from "../../../shared/errors";
import { lockWorkspaceAccessLifecycleInExecutor } from "../../../workspaces/accessLocks";
import {
  ingestWorkspacePackageImportMediaAssets,
  type WorkspacePackageImportedMediaAsset,
  type WorkspacePackageImportMediaAssetIngestionInput,
  type WorkspacePackageImportMediaAssetIngestionResult,
} from "../media/importMediaAssets";
import {
  loadWorkspacePackageImportReferencedMedia,
  type WorkspacePackageImportReferencedMediaInput,
  type WorkspacePackageImportReferencedMediaLoadResult,
} from "../media/importMedia";
import {
  persistWorkspacePackageImportCardsInExecutor,
  type WorkspacePackageImportCardPersistenceInput,
  type WorkspacePackageImportCardPersistenceResult,
} from "./importCards";
import {
  planWorkspacePackageImport,
  validateWorkspacePackageImportPlanPreflight,
  type WorkspacePackageImportPlan,
  type WorkspacePackageImportPlanInput,
  type WorkspacePackageImportPlanOptions,
  type WorkspacePackageImportPlanPreflightInput,
} from "../planning/importPlan";
import { assertValidWorkspacePackageImportOperationIdPrefix } from "../operationIds";

export type WorkspacePackageImportConfirmInput = Readonly<{
  userId: string;
  workspaceId: string;
  packageBytes: Buffer | Uint8Array;
  options: WorkspacePackageImportPlanOptions;
  createdAt: string;
  clientUpdatedAt: string;
  lastModifiedByReplicaId: string;
  operationIdPrefix: string;
  observationScope: BackendObservationScope;
}>;

export type WorkspacePackageImportConfirmSummary = Readonly<{
  cardCount: number;
  cardBatchCount: number;
  referencedMediaCount: number;
  importedMediaAssetCount: number;
  appliedMediaAssetCount: number;
  keptTagCount: number;
  removedTagCount: number;
  importTag: string | null;
}>;

export type WorkspacePackageImportConfirmResult = Readonly<{
  cards: ReadonlyArray<Card>;
  importedMediaAssets: ReadonlyArray<WorkspacePackageImportedMediaAsset>;
  summary: WorkspacePackageImportConfirmSummary;
}>;

type WorkspacePackageImportReceipt = Omit<WorkspacePackageImportConfirmResult, "cards"> & Readonly<{
  cardIds: ReadonlyArray<string>;
}>;

type WorkspacePackageImportPreflightDependencies = Readonly<{
  loadReferencedMediaFn: (
    input: WorkspacePackageImportReferencedMediaInput,
  ) => Promise<WorkspacePackageImportReferencedMediaLoadResult>;
  assertReplicaBelongsToWorkspaceFn: (
    userId: string,
    workspaceId: string,
    replicaId: string,
  ) => Promise<void>;
  validatePlanPreflightFn: (input: WorkspacePackageImportPlanPreflightInput) => void;
}>;

type WorkspacePackageImportPreparationDependencies = Readonly<{
  ingestMediaAssetsFn: (
    input: WorkspacePackageImportMediaAssetIngestionInput,
  ) => Promise<WorkspacePackageImportMediaAssetIngestionResult>;
  planImportFn: (input: WorkspacePackageImportPlanInput) => WorkspacePackageImportPlan;
}>;

export type WorkspacePackageImportConfirmDependencies = WorkspacePackageImportPreflightDependencies
  & WorkspacePackageImportPreparationDependencies & Readonly<{
  persistCardsFn: (
    input: WorkspacePackageImportCardPersistenceInput,
  ) => Promise<WorkspacePackageImportCardPersistenceResult>;
}>;

function createMediaAssetIngestionInput(
  input: WorkspacePackageImportConfirmInput,
  mediaLoadResult: WorkspacePackageImportReferencedMediaLoadResult,
): WorkspacePackageImportMediaAssetIngestionInput {
  return {
    userId: input.userId,
    workspaceId: input.workspaceId,
    referencedMediaFiles: mediaLoadResult.referencedMediaFiles,
    createdAt: input.createdAt,
    clientUpdatedAt: input.clientUpdatedAt,
    lastModifiedByReplicaId: input.lastModifiedByReplicaId,
    operationIdPrefix: input.operationIdPrefix,
    observationScope: input.observationScope,
  };
}

function createImportPlanInput(
  input: WorkspacePackageImportConfirmInput,
  mediaLoadResult: WorkspacePackageImportReferencedMediaLoadResult,
  mediaAssetIngestionResult: WorkspacePackageImportMediaAssetIngestionResult,
): WorkspacePackageImportPlanInput {
  return {
    cardsJson: mediaLoadResult.cardsJson,
    options: input.options,
    mediaAssetIdsByPortablePath: mediaAssetIngestionResult.mediaAssetIdsByPortablePath,
  };
}

function createImportPlanPreflightInput(
  input: WorkspacePackageImportConfirmInput,
  mediaLoadResult: WorkspacePackageImportReferencedMediaLoadResult,
): WorkspacePackageImportPlanPreflightInput {
  return {
    cardsJson: mediaLoadResult.cardsJson,
    options: input.options,
  };
}

function createCardPersistenceInput(
  input: WorkspacePackageImportConfirmInput,
  plan: WorkspacePackageImportPlan,
): WorkspacePackageImportCardPersistenceInput {
  return {
    userId: input.userId,
    workspaceId: input.workspaceId,
    plannedCards: plan.cards,
    clientUpdatedAt: input.clientUpdatedAt,
    lastModifiedByReplicaId: input.lastModifiedByReplicaId,
    operationIdPrefix: input.operationIdPrefix,
  };
}

function countAppliedImportedMediaAssets(
  mediaAssets: ReadonlyArray<WorkspacePackageImportedMediaAsset>,
): number {
  return mediaAssets.filter((mediaAsset) => mediaAsset.applied).length;
}

function createConfirmResult(
  plan: WorkspacePackageImportPlan,
  mediaAssetIngestionResult: WorkspacePackageImportMediaAssetIngestionResult,
  cardPersistenceResult: WorkspacePackageImportCardPersistenceResult,
): WorkspacePackageImportConfirmResult {
  return {
    cards: cardPersistenceResult.cards,
    importedMediaAssets: mediaAssetIngestionResult.mediaAssets,
    summary: {
      cardCount: cardPersistenceResult.summary.cardCount,
      cardBatchCount: cardPersistenceResult.summary.batchCount,
      referencedMediaCount: plan.summary.referencedMediaCount,
      importedMediaAssetCount: mediaAssetIngestionResult.mediaAssets.length,
      appliedMediaAssetCount: countAppliedImportedMediaAssets(mediaAssetIngestionResult.mediaAssets),
      keptTagCount: plan.summary.keptTagCount,
      removedTagCount: plan.summary.removedTagCount,
      importTag: plan.summary.importTag,
    },
  };
}

function toWorkspacePackageImportInputError(error: unknown): Error {
  if (error instanceof TypeError && error.message.startsWith("Invalid workspace package import plan input:")) {
    return new HttpError(400, error.message, "WORKSPACE_PACKAGE_IMPORT_INPUT_INVALID");
  }

  return error instanceof Error ? error : new Error(String(error));
}

function toWorkspacePackageImportReplicaError(error: unknown): Error {
  if (error instanceof HttpError && error.code === "MEDIA_ASSET_REPLICA_INVALID") {
    return new HttpError(
      400,
      "lastModifiedByReplicaId must reference a workspace replica for this workspace.",
      "WORKSPACE_PACKAGE_IMPORT_REPLICA_INVALID",
      error.details ?? undefined,
    );
  }

  return error instanceof Error ? error : new Error(String(error));
}

function validatePlanPreflight(
  input: WorkspacePackageImportPlanPreflightInput,
  validatePlanPreflightFn: (preflightInput: WorkspacePackageImportPlanPreflightInput) => void,
): void {
  try {
    validatePlanPreflightFn(input);
  } catch (error) {
    throw toWorkspacePackageImportInputError(error);
  }
}

async function assertImportReplicaBelongsToWorkspaceInTransaction(
  executor: DatabaseExecutor,
  workspaceId: string,
  replicaId: string,
): Promise<void> {
  await assertReplicaBelongsToWorkspaceInExecutor(executor, workspaceId, replicaId);
}

async function assertImportReplicaBelongsToWorkspace(
  userId: string,
  workspaceId: string,
  replicaId: string,
): Promise<void> {
  try {
    await transactionWithWorkspaceScopeReadOnly(
      { userId, workspaceId } satisfies WorkspaceDatabaseScope,
      async (executor) => assertImportReplicaBelongsToWorkspaceInTransaction(executor, workspaceId, replicaId),
    );
  } catch (error) {
    throw toWorkspacePackageImportReplicaError(error);
  }
}

async function loadValidatedWorkspacePackage(
  input: WorkspacePackageImportConfirmInput,
  dependencies: WorkspacePackageImportPreflightDependencies,
): Promise<WorkspacePackageImportReferencedMediaLoadResult> {
  assertValidWorkspacePackageImportOperationIdPrefix(input.operationIdPrefix);
  await dependencies.assertReplicaBelongsToWorkspaceFn(
    input.userId,
    input.workspaceId,
    input.lastModifiedByReplicaId,
  );
  const mediaLoadResult = await dependencies.loadReferencedMediaFn({
    packageBytes: input.packageBytes,
  });
  validatePlanPreflight(
    createImportPlanPreflightInput(input, mediaLoadResult),
    dependencies.validatePlanPreflightFn,
  );
  return mediaLoadResult;
}

async function prepareWorkspacePackageImport(
  input: WorkspacePackageImportConfirmInput,
  mediaLoadResult: WorkspacePackageImportReferencedMediaLoadResult,
  dependencies: WorkspacePackageImportPreparationDependencies,
): Promise<Readonly<{
  plan: WorkspacePackageImportPlan;
  mediaAssetIngestionResult: WorkspacePackageImportMediaAssetIngestionResult;
}>> {
  const mediaAssetIngestionResult = await dependencies.ingestMediaAssetsFn(
    createMediaAssetIngestionInput(input, mediaLoadResult),
  );
  const plan = dependencies.planImportFn(createImportPlanInput(input, mediaLoadResult, mediaAssetIngestionResult));
  return { plan, mediaAssetIngestionResult };
}

export async function confirmWorkspacePackageImportWithDependencies(
  input: WorkspacePackageImportConfirmInput,
  dependencies: WorkspacePackageImportConfirmDependencies,
): Promise<WorkspacePackageImportConfirmResult> {
  const mediaLoadResult = await loadValidatedWorkspacePackage(input, dependencies);
  const { plan, mediaAssetIngestionResult } = await prepareWorkspacePackageImport(input, mediaLoadResult, dependencies);
  const cardPersistenceResult = await dependencies.persistCardsFn(createCardPersistenceInput(input, plan));

  return createConfirmResult(plan, mediaAssetIngestionResult, cardPersistenceResult);
}

function fingerprintImportRequest(input: WorkspacePackageImportConfirmInput): string {
  return createHash("sha256")
    .update(JSON.stringify([
      input.options.addImportTag, input.options.importTag, input.options.removeTags, input.options.importedAt,
      input.options.importId, input.createdAt, input.clientUpdatedAt, input.lastModifiedByReplicaId,
    ]))
    .update(input.packageBytes)
    .digest("hex");
}

async function loadImportReplay(
  executor: DatabaseExecutor,
  input: WorkspacePackageImportConfirmInput,
  fingerprint: string,
): Promise<WorkspacePackageImportConfirmResult | null> {
  const stored = await executor.query<Readonly<{
    request_fingerprint: string;
    import_result: WorkspacePackageImportReceipt | null;
  }>>(
    [
      "SELECT request_fingerprint, import_result FROM sync.workspace_package_import_receipts",
      "WHERE workspace_id = $1 AND user_id = $2 AND operation_id_prefix = $3",
    ].join(" "),
    [input.workspaceId, input.userId, input.operationIdPrefix],
  );
  const receipt = stored.rows[0];
  if (receipt === undefined) {
    return null;
  }
  if (receipt.request_fingerprint !== fingerprint) {
    throw new HttpError(
      409,
      "This operationIdPrefix already identifies a different workspace package import. Start a new import with a new operationIdPrefix.",
      "WORKSPACE_PACKAGE_IMPORT_OPERATION_CONFLICT",
    );
  }
  if (receipt.import_result === null) {
    return null;
  }
  // Replays return the current cards so a receipt cannot retain or bring back deleted card text.
  const { cardIds, ...result } = receipt.import_result;
  const cards = cardIds.length === 0 ? [] : await listCardsByIdsInExecutor(executor, input.workspaceId, cardIds);
  const cardsById = new Map(cards.map((card) => [card.cardId, card]));
  return {
    ...result,
    cards: cardIds.flatMap((cardId) => {
      const card = cardsById.get(cardId);
      return card === undefined ? [] : [card];
    }),
  };
}

export async function confirmWorkspacePackageImport(
  input: WorkspacePackageImportConfirmInput,
): Promise<WorkspacePackageImportConfirmResult> {
  assertValidWorkspacePackageImportOperationIdPrefix(input.operationIdPrefix);
  const scope = { userId: input.userId, workspaceId: input.workspaceId };
  const fingerprint = fingerprintImportRequest(input);
  const replay = await transactionWithWorkspaceScopeReadOnly(
    scope, (executor) => loadImportReplay(executor, input, fingerprint),
  );
  if (replay !== null) {
    return replay;
  }

  const mediaLoadResult = await loadValidatedWorkspacePackage(input, {
    loadReferencedMediaFn: loadWorkspacePackageImportReferencedMedia,
    assertReplicaBelongsToWorkspaceFn: assertImportReplicaBelongsToWorkspace,
    validatePlanPreflightFn: validateWorkspacePackageImportPlanPreflight,
  });
  // Commit the claim before storage work so a matching retry can resume an unfinished import.
  const claimedReplay = await transactionWithWorkspaceScope(scope, async (executor) => {
    await lockWorkspaceAccessLifecycleInExecutor(executor, input.userId, input.workspaceId);
    await executor.query(
      [
        "INSERT INTO sync.workspace_package_import_receipts",
        "(workspace_id, user_id, operation_id_prefix, request_fingerprint)",
        "VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, user_id, operation_id_prefix) DO NOTHING",
      ].join(" "),
      [input.workspaceId, input.userId, input.operationIdPrefix, fingerprint],
    );
    return loadImportReplay(executor, input, fingerprint);
  });
  if (claimedReplay !== null) {
    return claimedReplay;
  }

  const { plan, mediaAssetIngestionResult } = await prepareWorkspacePackageImport(input, mediaLoadResult, {
    ingestMediaAssetsFn: (mediaInput) => ingestWorkspacePackageImportMediaAssets(mediaInput, fingerprint),
    planImportFn: planWorkspacePackageImport,
  });

  return transactionWithWorkspaceScopeReportingContentWrites(scope, async (executor) => {
    await lockWorkspaceAccessLifecycleInExecutor(executor, input.userId, input.workspaceId);
    await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, input.workspaceId);
    const concurrentReplay = await loadImportReplay(executor, input, fingerprint);
    if (concurrentReplay !== null) {
      return concurrentReplay;
    }
    const cardPersistence = await persistWorkspacePackageImportCardsInExecutor(
      executor, createCardPersistenceInput(input, plan),
    );
    const result = createConfirmResult(plan, mediaAssetIngestionResult, cardPersistence);
    const receipt: WorkspacePackageImportReceipt = {
      cardIds: result.cards.map((card) => card.cardId),
      importedMediaAssets: result.importedMediaAssets,
      summary: result.summary,
    };
    const saved = await executor.query(
      [
        "UPDATE sync.workspace_package_import_receipts SET import_result = $4::jsonb",
        "WHERE workspace_id = $1 AND user_id = $2 AND operation_id_prefix = $3 AND import_result IS NULL",
      ].join(" "),
      [input.workspaceId, input.userId, input.operationIdPrefix, JSON.stringify(receipt)],
    );
    if (saved.rowCount !== 1) {
      throw new Error("Workspace package import receipt claim is missing during finalization.");
    }
    if (cardPersistence.cards.length > 0) {
      await completeServerCardAdditionOnboardingInExecutor(executor);
    }
    return result;
  });
}
