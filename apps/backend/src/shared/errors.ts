import type { BrowserGuestAiTrialQuotaDetails } from "../aiUsage/browserGuestTrial/contract";
import type { FsrsCardState } from "../scheduling";

export type ValidationIssueSummary = Readonly<{
  path: string;
  code: string;
  message: string;
}>;

export type SyncConflictEntityType = "card" | "deck" | "review_event" | "media_asset";
export type MediaAssetStoragePublicReason = "upload_not_available" | "storage_temporarily_unavailable";

export type SyncConflictDetails = Readonly<{
  phase: string;
  entityType: SyncConflictEntityType;
  entityId: string;
  conflictingWorkspaceId: string;
  constraint: string | null;
  sqlState: string | null;
  table: string | null;
  entryIndex?: number;
  reviewEventIndex?: number;
  recoverable: true;
}>;

export type MediaAssetStorageErrorDetails = Readonly<{
  operation: string;
  workspaceId: string;
  mediaAssetId: string;
  s3StatusCode: number | null;
  s3ErrorClass: string;
  reason: MediaAssetStoragePublicReason;
  retryable: boolean;
}>;

export type PublicMediaAssetStorageErrorDetails = Readonly<{
  workspaceId: string;
  mediaAssetId: string;
  reason: MediaAssetStoragePublicReason;
  retryable: boolean;
}>;

export type CatalogImageBlobErrorDetails = Readonly<
  | {
    reason: "stored_object_mismatch";
    sha256: string;
    storageKey: string;
    mismatchedFields: ReadonlyArray<string>;
  }
  | {
    reason: "storage_temporarily_unavailable";
    sha256: string;
    storageKey: string;
    s3StatusCode: number | null;
    s3ErrorClass: string;
    s3ErrorMessage: string;
  }
>;

/** The card's stored schedule, reported when a review write is refused as a duplicate so the
 * caller can still tell the learner when the card is next due. */
export type ReviewScheduleErrorDetails = Readonly<{
  cardId: string;
  dueAt: string | null;
  intervalSeconds: number | null;
  scheduledDays: number | null;
  state: FsrsCardState;
  reps: number;
  lapses: number;
}>;

export type HttpErrorDetails = Readonly<{
  browserGuestAiTrial?: BrowserGuestAiTrialQuotaDetails;
  standaloneGuestChatCanSignIn?: true;
  guestUpgradeDestinationUnavailable?: true;
  validationIssues?: ReadonlyArray<ValidationIssueSummary>;
  syncConflict?: SyncConflictDetails;
  mediaAssetStorage?: MediaAssetStorageErrorDetails;
  catalogImageBlob?: CatalogImageBlobErrorDetails;
  reviewSchedule?: ReviewScheduleErrorDetails;
  turnstileSiteKey?: string;
  retryAfterSeconds?: number;
  // Agent SQL telemetry only, never part of a response.
  sqlRejectedName?: string | null;
}>;

export type PublicSyncConflictDetails = Readonly<{
  phase: string;
  entityType: SyncConflictEntityType;
  entityId: string;
  entryIndex?: number;
  reviewEventIndex?: number;
  recoverable: true;
}>;

export type PublicHttpErrorDetails = Readonly<{
  browserGuestAiTrial?: BrowserGuestAiTrialQuotaDetails;
  standaloneGuestChatCanSignIn?: true;
  guestUpgradeDestinationUnavailable?: true;
  validationIssues?: ReadonlyArray<ValidationIssueSummary>;
  syncConflict?: PublicSyncConflictDetails;
  mediaAssetStorage?: PublicMediaAssetStorageErrorDetails;
  reviewSchedule?: ReviewScheduleErrorDetails;
  turnstileSiteKey?: string;
}>;

function createPublicSyncConflictDetails(details: SyncConflictDetails): PublicSyncConflictDetails {
  return {
    phase: details.phase,
    entityType: details.entityType,
    entityId: details.entityId,
    ...(details.entryIndex === undefined ? {} : { entryIndex: details.entryIndex }),
    ...(details.reviewEventIndex === undefined ? {} : { reviewEventIndex: details.reviewEventIndex }),
    recoverable: details.recoverable,
  };
}

export function createPublicHttpErrorDetails(details: HttpErrorDetails | null): PublicHttpErrorDetails | null {
  if (details === null) {
    return null;
  }

  const browserGuestAiTrial = details.browserGuestAiTrial;
  const standaloneGuestChatCanSignIn = details.standaloneGuestChatCanSignIn;
  const guestUpgradeDestinationUnavailable = details.guestUpgradeDestinationUnavailable;
  const validationIssues = details.validationIssues;
  const syncConflict = details.syncConflict;
  const mediaAssetStorage = details.mediaAssetStorage;
  const reviewSchedule = details.reviewSchedule;
  const turnstileSiteKey = details.turnstileSiteKey;
  if (
    browserGuestAiTrial === undefined
    && standaloneGuestChatCanSignIn === undefined
    && guestUpgradeDestinationUnavailable === undefined
    && validationIssues === undefined
    && syncConflict === undefined
    && mediaAssetStorage === undefined
    && reviewSchedule === undefined
    && turnstileSiteKey === undefined
  ) {
    return null;
  }

  return {
    ...(browserGuestAiTrial === undefined ? {} : { browserGuestAiTrial }),
    ...(standaloneGuestChatCanSignIn === undefined ? {} : { standaloneGuestChatCanSignIn }),
    ...(guestUpgradeDestinationUnavailable === undefined ? {} : { guestUpgradeDestinationUnavailable }),
    ...(validationIssues === undefined ? {} : { validationIssues }),
    ...(syncConflict === undefined ? {} : { syncConflict: createPublicSyncConflictDetails(syncConflict) }),
    ...(mediaAssetStorage === undefined ? {} : {
      mediaAssetStorage: {
        workspaceId: mediaAssetStorage.workspaceId,
        mediaAssetId: mediaAssetStorage.mediaAssetId,
        reason: mediaAssetStorage.reason,
        retryable: mediaAssetStorage.retryable,
      },
    }),
    ...(reviewSchedule === undefined ? {} : { reviewSchedule }),
    ...(turnstileSiteKey === undefined ? {} : { turnstileSiteKey }),
  };
}

export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string | null;
  readonly details: HttpErrorDetails | null;

  // `cause` carries the error this one was built from, for a caller that rewrites a failure into a
  // new HttpError and would otherwise leave a classifier with nothing but the status and the code.
  constructor(
    statusCode: number,
    message: string,
    code?: string,
    details?: HttpErrorDetails,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.statusCode = statusCode;
    this.code = code ?? null;
    this.details = details ?? null;
  }
}

export function createPublicHttpErrorMessage(error: HttpError): string {
  switch (error.code) {
    case "CATALOG_IMAGE_BLOB_OBJECT_MISMATCH":
      return "Catalog image storage conflict. Upload the image again and use requestId if the failure persists.";
    case "CATALOG_IMAGE_BLOB_STORAGE_UNAVAILABLE":
      return "Catalog image storage is temporarily unavailable. Retry shortly and use requestId if the failure persists.";
    default:
      return error.message;
  }
}
