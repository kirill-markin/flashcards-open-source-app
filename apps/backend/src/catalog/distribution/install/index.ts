import {
  transactionWithWorkspaceScope,
  transactionWithWorkspaceScopeReadOnly,
  type DatabaseExecutor,
} from "../../../database";
import {
  isValidMediaAssetLastOperationIdPrefix,
  maximumMediaAssetLastOperationIdLength,
} from "../../../mediaAssets/lastOperationId";
import {
  captureBackendWarning,
  createBackendObservationScope,
  getBackendErrorLogDetails,
  type BackendObservationScope,
} from "../../../observability/sentry";
import type {
  ProductAnalyticsDeviceType,
  ProductAnalyticsOsName,
  ProductAnalyticsPlatform,
} from "../../../productAnalytics/catalog";
import { completeServerCardAdditionOnboardingInExecutor } from "../../../cards/additionOnboarding";
import { setCardAdditionWriterInExecutor } from "../../../productAnalytics/serverFacts/cardAdditions";
import {
  toWorkspaceReplicaRowAttribution,
  type WorkspaceReplicaPlatformRow,
} from "../../../productAnalytics/serverFacts/replicaPlatforms";
import {
  deriveServerDerivedProductAnalyticsEventId,
  emitServerDerivedProductAnalyticsEvent,
} from "../../../productAnalytics/serverFacts/serverEvents";
import { HttpError } from "../../../shared/errors";
import { normalizeCardImportTagOptions } from "../../../shared/cardImportTags";
import { normalizeIsoTimestamp } from "../../../sync/conflicts/lww";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../../../sync/replication/changes";
import {
  isLowercaseWorkspaceId,
  normalizeWorkspaceId,
} from "../../../workspaces/identity";
import { normalizeNonEmptyString } from "../../common";
import type {
  CatalogPackageInstallActor,
  CatalogPackageInstallConfirmInput,
  CatalogPackageInstallPreview,
  CatalogPackageInstallPreviewInput,
  CatalogPackageInstallResult,
} from "../../types";
import {
  createCatalogPackageInstallTagPlan,
  loadCatalogPackageInstallPreviewInExecutor,
  loadCatalogPackageInstallVersionForInstallInExecutor,
  loadCatalogPackageSlugInExecutor,
  loadCatalogPackageVersionCardsInExecutor,
  loadCatalogPackageVersionMediaAssetsInExecutor,
  mapCatalogPackageInstallPackageVersion,
} from "./preview";
import {
  createCatalogPackageInstallRequestIdentity,
  insertCatalogPackageInstallIdempotencyResultInExecutor,
  loadCatalogPackageInstallReplayInExecutor,
  type NormalizedCatalogPackageInstallConfirmInput,
} from "./replay";
import {
  assertCatalogInstallReplicaBelongsToWorkspaceInExecutor,
  assertInstallIdUnusedInExecutor,
  assertInstallOperationIdsUnusedInExecutor,
  buildCatalogInstallOperationIds,
  buildInstalledMediaAssetIdsByPackageMediaKey,
  installCatalogPackageCardsInExecutor,
  installCatalogPackageMediaAssetsInExecutor,
} from "./persistence";

export { loadCatalogPackageInstallContext, loadCatalogPackageInstallContextInExecutor } from "./context";
import {
  loadCatalogInstallOnboardingStateInExecutor,
  tombstoneCatalogOnboardingDemoInExecutor,
} from "./onboarding";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const maximumJavaScriptArrayIndex = 4_294_967_294;
const catalogPackageInstallMediaLastOperationIdMaximumSuffix =
  `:media:${maximumJavaScriptArrayIndex}`;
const catalogPackageInstallCardLastOperationIdMaximumSuffix =
  `:card:${maximumJavaScriptArrayIndex}`;
const catalogPackageInstallLastOperationIdMaximumSuffixLength = Math.max(
  catalogPackageInstallMediaLastOperationIdMaximumSuffix.length,
  catalogPackageInstallCardLastOperationIdMaximumSuffix.length,
);

export const catalogPackageInstallOperationIdPrefixMaximumLength =
  maximumMediaAssetLastOperationIdLength
  - catalogPackageInstallLastOperationIdMaximumSuffixLength;

function normalizeUuidString(value: string, fieldName: string): string {
  const normalizedValue = normalizeNonEmptyString(value, fieldName).toLowerCase();
  if (uuidPattern.test(normalizedValue) === false) {
    throw new HttpError(400, `${fieldName} must be a UUID`, "CATALOG_PACKAGE_INSTALL_INVALID_INPUT");
  }

  return normalizedValue;
}

function normalizeCatalogWorkspaceId(value: string): string {
  const normalizedValue = normalizeWorkspaceId(
    normalizeNonEmptyString(value, "workspaceId"),
  ).toLowerCase();
  if (isLowercaseWorkspaceId(normalizedValue) === false) {
    throw new HttpError(
      400,
      "workspaceId must be a UUID",
      "CATALOG_PACKAGE_INSTALL_INVALID_INPUT",
    );
  }

  return normalizedValue;
}

function normalizeBoundedNonEmptyString(value: string, fieldName: string, maximumLength: number): string {
  const normalizedValue = normalizeNonEmptyString(value, fieldName);
  if (normalizedValue.length > maximumLength) {
    throw new HttpError(
      400,
      `${fieldName} must contain at most ${maximumLength} characters`,
      "CATALOG_PACKAGE_INSTALL_INVALID_INPUT",
    );
  }

  return normalizedValue;
}

export function isValidCatalogPackageInstallOperationIdPrefix(
  value: string,
): boolean {
  return isValidMediaAssetLastOperationIdPrefix(
    value,
    catalogPackageInstallOperationIdPrefixMaximumLength,
  );
}

function normalizeCatalogPackageInstallOperationIdPrefix(value: string): string {
  if (isValidCatalogPackageInstallOperationIdPrefix(value)) {
    return value;
  }

  throw new HttpError(
    400,
    [
      "operationIdPrefix must be",
      `1 to ${catalogPackageInstallOperationIdPrefixMaximumLength}`,
      "printable ASCII characters without leading or trailing spaces.",
    ].join(" "),
    "CATALOG_PACKAGE_INSTALL_INVALID_INPUT",
  );
}

function normalizeCatalogInstallIsoTimestamp(value: string, fieldName: string): string {
  try {
    return normalizeIsoTimestamp(value, fieldName);
  } catch {
    throw new HttpError(
      400,
      `${fieldName} must be a valid ISO timestamp`,
      "CATALOG_PACKAGE_INSTALL_INVALID_INPUT",
    );
  }
}

function normalizeCatalogPackageInstallConfirmInput(
  input: CatalogPackageInstallConfirmInput,
): NormalizedCatalogPackageInstallConfirmInput {
  let normalizedTagOptions: ReturnType<typeof normalizeCardImportTagOptions>;
  try {
    normalizedTagOptions = normalizeCardImportTagOptions({
      addImportTag: input.addImportTag === undefined ? false : input.addImportTag,
      importTag: input.importTag === undefined ? "" : input.importTag,
      removeTags: input.removeTags === undefined ? [] : input.removeTags,
    });
  } catch (error) {
    throw new HttpError(
      400,
      `Catalog package install tag options are invalid. reason=${error instanceof Error ? error.message : String(error)}`,
      "CATALOG_PACKAGE_INSTALL_INVALID_INPUT",
    );
  }

  return {
    installId: normalizeBoundedNonEmptyString(input.installId, "installId", 128),
    installedAt: normalizeCatalogInstallIsoTimestamp(input.installedAt, "installedAt"),
    clientUpdatedAt: normalizeCatalogInstallIsoTimestamp(input.clientUpdatedAt, "clientUpdatedAt"),
    lastModifiedByReplicaId: normalizeUuidString(input.lastModifiedByReplicaId, "lastModifiedByReplicaId"),
    operationIdPrefix: normalizeCatalogPackageInstallOperationIdPrefix(input.operationIdPrefix),
    immediateOnboarding: input.immediateOnboarding === true,
    addImportTag: normalizedTagOptions.addImportTag,
    importTag: normalizedTagOptions.importTag,
    removeTags: normalizedTagOptions.removeTags,
  };
}

export async function previewCatalogPackageInstallInExecutor(
  executor: DatabaseExecutor,
  packageVersionId: string,
  input: CatalogPackageInstallPreviewInput,
): Promise<CatalogPackageInstallPreview> {
  const normalizedPackageVersionId = normalizeUuidString(packageVersionId, "packageVersionId");
  return loadCatalogPackageInstallPreviewInExecutor(
    executor,
    normalizedPackageVersionId,
    input,
  );
}

export async function installCatalogPackageVersionInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  packageVersionId: string,
  input: CatalogPackageInstallConfirmInput,
): Promise<CatalogPackageInstallResult> {
  const normalizedWorkspaceId = normalizeCatalogWorkspaceId(workspaceId);
  const normalizedPackageVersionId = normalizeUuidString(packageVersionId, "packageVersionId");
  const normalizedInput = normalizeCatalogPackageInstallConfirmInput(input);
  const requestIdentity = createCatalogPackageInstallRequestIdentity(
    normalizedPackageVersionId,
    normalizedInput,
  );
  const hotChangeWriteLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(
    executor,
    normalizedWorkspaceId,
  );
  const replayResult = await loadCatalogPackageInstallReplayInExecutor(
    executor,
    normalizedWorkspaceId,
    normalizedInput.installId,
    requestIdentity,
  );
  if (replayResult !== null) {
    return replayResult;
  }

  const onboarding = normalizedInput.immediateOnboarding
    ? await loadCatalogInstallOnboardingStateInExecutor(executor, normalizedWorkspaceId)
    : null;
  if (onboarding?.eligibility === "ineligible") {
    throw new HttpError(
      409,
      "Workspace content changed. Reload catalog import context and choose an explicit import.",
      "CATALOG_PACKAGE_INSTALL_ONBOARDING_NOT_ELIGIBLE",
    );
  }

  const versionRow = await loadCatalogPackageInstallVersionForInstallInExecutor(
    executor,
    normalizedPackageVersionId,
  );
  const packageMediaAssets = await loadCatalogPackageVersionMediaAssetsInExecutor(
    executor,
    normalizedPackageVersionId,
  );
  const packageCards = await loadCatalogPackageVersionCardsInExecutor(executor, normalizedPackageVersionId);

  if (packageCards.length === 0) {
    throw new HttpError(
      409,
      `Catalog package version has no cards to install. packageVersionId=${normalizedPackageVersionId}`,
      "CATALOG_PACKAGE_VERSION_EMPTY",
    );
  }
  const tagPlan = createCatalogPackageInstallTagPlan(packageCards, normalizedInput);

  await assertCatalogInstallReplicaBelongsToWorkspaceInExecutor(
    executor,
    normalizedWorkspaceId,
    normalizedInput.lastModifiedByReplicaId,
  );
  await assertInstallIdUnusedInExecutor(executor, normalizedWorkspaceId, normalizedInput.installId);
  await assertInstallOperationIdsUnusedInExecutor(
    executor,
    normalizedWorkspaceId,
    [
      ...buildCatalogInstallOperationIds(normalizedInput, packageMediaAssets, packageCards),
      ...(onboarding?.demoCardId === null || onboarding === null
        ? [] : [`${normalizedInput.operationIdPrefix}:onboarding-demo`]),
    ],
  );

  const installedMediaAssets = await installCatalogPackageMediaAssetsInExecutor(
    executor,
    normalizedWorkspaceId,
    hotChangeWriteLock,
    packageMediaAssets,
    normalizedInput,
  );
  const installedMediaAssetIdsByPackageMediaKey = buildInstalledMediaAssetIdsByPackageMediaKey(
    installedMediaAssets,
  );
  await setCardAdditionWriterInExecutor(executor, "import");
  const installedCards = await installCatalogPackageCardsInExecutor(
    executor,
    normalizedWorkspaceId,
    hotChangeWriteLock,
    versionRow,
    packageCards,
    tagPlan,
    normalizedInput,
    installedMediaAssetIdsByPackageMediaKey,
  );

  if (onboarding !== null && onboarding.demoCardId !== null) {
    await tombstoneCatalogOnboardingDemoInExecutor(
      executor, normalizedWorkspaceId, hotChangeWriteLock, onboarding.demoCardId, normalizedInput,
    );
  }

  const result: CatalogPackageInstallResult = {
    ...(onboarding === null ? {} : { onboarding: { removedDemoCardId: onboarding.demoCardId } }),
    packageVersion: mapCatalogPackageInstallPackageVersion(versionRow),
    installedCards,
    installedMediaAssets,
    summary: {
      cardCount: installedCards.length,
      mediaAssetCount: installedMediaAssets.length,
      installId: normalizedInput.installId,
      installedAt: normalizedInput.installedAt,
      keptTagCount: tagPlan.keptTags.length,
      removedTagCount: tagPlan.removedTags.length,
      importTag: tagPlan.importTag,
    },
  };
  await insertCatalogPackageInstallIdempotencyResultInExecutor(
    executor,
    normalizedWorkspaceId,
    normalizedInput.installId,
    requestIdentity,
    result,
  );
  if (installedCards.length > 0) {
    await completeServerCardAdditionOnboardingInExecutor(executor);
  }
  return result;
}

export async function previewCatalogPackageInstall(
  userId: string,
  workspaceId: string,
  packageVersionId: string,
  input: CatalogPackageInstallPreviewInput,
): Promise<CatalogPackageInstallPreview> {
  return transactionWithWorkspaceScopeReadOnly({ userId, workspaceId }, async (executor) => (
    previewCatalogPackageInstallInExecutor(executor, packageVersionId, input)
  ));
}

// Resolution of the one property catalog_deck_installed cannot state without a second read. It is
// kept out of CatalogPackageInstallResult on purpose: a replay returns the result JSON stored in
// sync.catalog_package_install_idempotency, and rows written before this change carry no package
// slug, so a slug taken from the result would be undefined on those replays and the emission would
// die inside its own non-fatal wrapper without ever saying why.
type CatalogDeckInstalledPackageSlug =
  | Readonly<{ resolved: true; packageSlug: string }>
  | Readonly<{
    resolved: false;
    reason: "catalog_package_row_missing" | "catalog_package_slug_read_failed";
    errorClass: string | null;
    errorMessage: string | null;
  }>;

/**
 * Reads catalog.packages.slug for an install that already committed.
 *
 * Deliberately outside the install transaction: this read exists only for analytics, and analytics
 * must never turn a committed install, or a healthy idempotent replay of one, into a failed request.
 * Every way it can come back without a slug is reported by the caller instead of thrown.
 */
async function loadCatalogDeckInstalledPackageSlug(
  userId: string,
  workspaceId: string,
  packageId: string,
): Promise<CatalogDeckInstalledPackageSlug> {
  let packageSlug: string | null;
  try {
    packageSlug = await transactionWithWorkspaceScopeReadOnly(
      { userId, workspaceId },
      async (executor) => loadCatalogPackageSlugInExecutor(executor, packageId),
    );
  } catch (error) {
    const errorDetails = getBackendErrorLogDetails(error);
    return {
      resolved: false,
      reason: "catalog_package_slug_read_failed",
      errorClass: errorDetails.errorClass,
      errorMessage: errorDetails.errorMessage,
    };
  }

  if (packageSlug === null) {
    return {
      resolved: false,
      reason: "catalog_package_row_missing",
      errorClass: null,
      errorMessage: null,
    };
  }

  return { resolved: true, packageSlug };
}

type CatalogDeckInstalledDevice = Readonly<{
  platform: ProductAnalyticsPlatform | null;
  osName: ProductAnalyticsOsName | null;
  deviceType: ProductAnalyticsDeviceType | null;
}>;

const unresolvedCatalogDeckInstalledDevice: CatalogDeckInstalledDevice = {
  platform: null,
  osName: null,
  deviceType: null,
};

/**
 * Reads the device of the replica a committed install was written as.
 *
 * Outside the install transaction for the reason loadCatalogDeckInstalledPackageSlug is. A device
 * that cannot be read costs the event its device, never the event, so every such outcome is
 * reported here and answered with nulls.
 */
async function loadCatalogDeckInstalledDevice(
  userId: string,
  workspaceId: string,
  installId: string,
  replicaId: string,
  observationScope: BackendObservationScope,
): Promise<CatalogDeckInstalledDevice> {
  let replica: WorkspaceReplicaPlatformRow | null;
  try {
    replica = await transactionWithWorkspaceScopeReadOnly(
      { userId, workspaceId },
      async (executor) => {
        // The replica read of ../../../productAnalytics/serverFacts/reviewAnswers.ts, for one replica.
        const result = await executor.query<WorkspaceReplicaPlatformRow>(
          [
            "SELECT replicas.replica_id, replicas.actor_kind, replicas.platform,",
            "installations.os_name, installations.device_type,",
            "COALESCE(installations.is_automation, FALSE) AS is_automation",
            "FROM sync.workspace_replicas AS replicas",
            "LEFT JOIN sync.installations AS installations",
            "ON installations.installation_id = replicas.installation_id",
            "WHERE replicas.replica_id = $1",
          ].join(" "),
          [replicaId],
        );
        return result.rows[0] ?? null;
      },
    );
  } catch (error) {
    const errorDetails = getBackendErrorLogDetails(error);
    captureBackendWarning({
      action: "catalog_deck_installed_device_unresolved",
      scope: observationScope,
      details: {
        installId,
        replicaId,
        reason: "workspace_replica_read_failed",
        errorClass: errorDetails.errorClass,
        errorMessage: errorDetails.errorMessage,
      },
    });
    return unresolvedCatalogDeckInstalledDevice;
  }

  if (replica === null) {
    captureBackendWarning({
      action: "catalog_deck_installed_device_unresolved",
      scope: observationScope,
      details: {
        installId,
        replicaId,
        reason: "workspace_replica_row_missing",
        errorClass: null,
        errorMessage: null,
      },
    });
    return unresolvedCatalogDeckInstalledDevice;
  }

  // The installation's automation marker is not applied to this event.
  const attribution = toWorkspaceReplicaRowAttribution(replica);
  return {
    platform: attribution.platform,
    osName: attribution.osName,
    deviceType: attribution.deviceType,
  };
}

export async function installCatalogPackageVersion(
  userId: string,
  workspaceId: string,
  packageVersionId: string,
  input: CatalogPackageInstallConfirmInput,
  actor: CatalogPackageInstallActor,
): Promise<CatalogPackageInstallResult> {
  const result = await transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => (
    installCatalogPackageVersionInExecutor(executor, workspaceId, packageVersionId, input)
  ));
  // The same normalization already succeeded inside the transaction, so it cannot throw here.
  const normalizedWorkspaceId = normalizeCatalogWorkspaceId(workspaceId);
  const observationScope = createBackendObservationScope(
    "backend-api",
    null,
    null,
    null,
    userId,
    normalizedWorkspaceId,
    null,
    null,
    actor.guestSessionId,
    null,
    null,
  );
  // package_slug means catalog.packages.slug across this repository, and the client's
  // catalog_deck_install_started carries that same value, so the pair only joins into a funnel when
  // this event carries it too. result.packageVersion.slug is the package version's frozen copy of
  // it, which the authoring path leaves behind on the next deck rename.
  const packageSlug = await loadCatalogDeckInstalledPackageSlug(
    userId,
    workspaceId,
    result.packageVersion.packageId,
  );
  if (packageSlug.resolved === false) {
    // A named skip rather than a swallowed write. The event is dropped instead of emitted with the
    // version's stale slug, because a wrong slug joins to the wrong deck forever on an append-only
    // table while a missing row only undercounts. catalog_package_row_missing is only reachable on a
    // replay of an install whose package was deleted afterwards, and that replay's row would have
    // conflicted on event_id with the original emission anyway.
    captureBackendWarning({
      action: "catalog_deck_installed_analytics_skipped",
      scope: observationScope,
      details: {
        packageId: result.packageVersion.packageId,
        installId: result.summary.installId,
        reason: packageSlug.reason,
        errorClass: packageSlug.errorClass,
        errorMessage: packageSlug.errorMessage,
      },
    });
    return result;
  }

  const device = await loadCatalogDeckInstalledDevice(
    userId,
    workspaceId,
    result.summary.installId,
    input.lastModifiedByReplicaId,
    observationScope,
  );

  // Emitted after the transaction committed, so the analytics row only ever reports an install the
  // workspace actually kept. The install is observed as it happens, so the two timestamps are one
  // moment and there is no skew to keep recoverable.
  const observedAt = new Date();
  await emitServerDerivedProductAnalyticsEvent({
    // The install is idempotent, so a client retry replays the stored result and reaches this
    // emission again. The install id is the same across those retries, so the derived id makes the
    // replay conflict on event_id and keeps exactly one installed event per install.
    eventId: deriveServerDerivedProductAnalyticsEventId(
      "catalog_deck_installed",
      [normalizedWorkspaceId, result.summary.installId],
    ),
    eventName: "catalog_deck_installed",
    occurredAt: observedAt,
    serverReceivedAt: observedAt,
    userId,
    // The identity the install acted as, which for a guest install is the guest user id that the
    // guest upgrade later links to the account. Together with guestSessionId this is what keeps a
    // guest install distinguishable from an account install on an append-only table.
    subjectUserId: actor.subjectUserId,
    guestSessionId: actor.guestSessionId,
    workspaceId: normalizedWorkspaceId,
    // The browser's own visitor id, which its site click carries too. It is what links that click to
    // a guest install whose own app events never arrived. user_id still names this row's actor, and
    // no identity link is written for the id, so it resolves no other row onto this guest.
    anonymousId: actor.analyticsVisitorId,
    platform: device.platform,
    osName: device.osName,
    deviceType: device.deviceType,
    properties: {
      package_slug: packageSlug.packageSlug,
      card_count: result.summary.cardCount,
      package_version_id: result.packageVersion.packageVersionId,
    },
    details: null,
  });
  return result;
}
