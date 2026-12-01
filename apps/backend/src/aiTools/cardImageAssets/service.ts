import { createHash, randomUUID } from "node:crypto";
import { updateCardInExecutor } from "../../cards/mutations";
import { CARD_SELECT, loadCardRowForMutation, mapCard } from "../../cards/shared";
import type { Card, CardRow, CardTextSide } from "../../cards/types";
import {
  transactionWithWorkspaceScopeReadOnly,
  type DatabaseExecutor,
  type WorkspaceDatabaseScope,
} from "../../database";
import { MEDIA_ASSET_COLUMNS, MEDIA_ASSET_JOIN_CLAUSE, toIsoString, toSafeNumber } from "../../mediaAssets/persistence";
import type { MediaAssetRow } from "../../mediaAssets/types";
import { assertReplicaBelongsToWorkspaceInExecutor } from "../../mediaAssets/workspaceReplicas";
import { transactionWithWorkspaceScopeReportingContentWrites } from "../../productAnalytics/serverFacts/contentWrites";
import { expectUuidString } from "../../server/requestParsing";
import { HttpError } from "../../shared/errors";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../../sync/replication/changes";
import {
  attachManagedImageToCardText,
  expectManagedImagePosition,
  listManagedImageOccurrences,
  normalizeCardImageAltText,
  removeManagedImageFromCardText,
  type ManagedImageOccurrence,
  type ManagedImagePlacement,
} from "./markdown";

/**
 * Attach, list and detach managed images on a card for an agent surface.
 *
 * Standalone from tool registration: a surface resolves who is calling and passes it in as a
 * trusted scope, and nothing here reads a request, a credential or an ambient selection.
 *
 * A write is one workspace-scoped transaction that takes the workspace sync lock, locks the card
 * row, edits the text that row holds at that moment, and stores it through `updateCardInExecutor`,
 * the writer every agent card edit uses. That is what gives the edit a hot sync change, the
 * onboarding-demo bookkeeping and the authoring fact for free, and what keeps a concurrent device
 * push or agent write from being overwritten with text computed from an older read.
 */

/**
 * Who a write is made as. Every field is resolved by the surface from its authenticated
 * credential, never from tool arguments: `workspaceId` through its access-checked workspace
 * resolution and `replicaId` through its own sync actor (`ensureAgentSyncReplica` on MCP and the
 * agent REST API, the workspace AI-chat replica in the in-app chat).
 */
export type CardImageTrustedScope = Readonly<{
  userId: string;
  workspaceId: string;
  replicaId: string;
}>;

/** A read is attributed to no replica. */
export type CardImageReadScope = Readonly<{
  userId: string;
  workspaceId: string;
}>;

/**
 * `ready`, `pending` and `failed` are the reference's own lifecycle state. The rest describe a
 * reference written as ready whose asset is not a usable image of this workspace: no such asset
 * (`missing`), a tombstoned one (`deleted`), or one that is not an image (`not_image`).
 */
export type CardImageStatus = "ready" | "pending" | "failed" | "missing" | "deleted" | "not_image";

export type CardImageMetadata = Readonly<{
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}>;

export type CardImageView = Readonly<{
  side: CardTextSide;
  /** 1-based among the managed images of that side, in reading order. */
  position: number;
  mediaAssetId: string;
  altText: string;
  status: CardImageStatus;
  /** Present only for a `ready` image. */
  metadata: CardImageMetadata | null;
}>;

export type AttachCardImageInput = Readonly<{
  cardId: string;
  /** The back, unless the caller asks for the front. */
  side?: CardTextSide;
  mediaAssetId: string;
  altText: string;
  /** Appended, unless the caller asks otherwise. */
  placement?: ManagedImagePlacement;
  /** A `revision` from an earlier result; a card written since then is refused. */
  expectedRevision?: string | null;
}>;

export type AttachCardImageResult = Readonly<{
  workspaceId: string;
  cardId: string;
  side: CardTextSide;
  /** False when the side already showed the image and nothing was written. */
  applied: boolean;
  revision: string;
  image: CardImageView;
}>;

export type ListCardImagesInput = Readonly<{
  cardId: string;
  /** Both sides, unless one is named. */
  side?: CardTextSide;
}>;

export type ListCardImagesResult = Readonly<{
  workspaceId: string;
  cardId: string;
  revision: string;
  images: ReadonlyArray<CardImageView>;
}>;

export type RemoveCardImageInput = Readonly<{
  cardId: string;
  side?: CardTextSide;
  position: number;
  /** The asset the caller saw at `position`; a different one there is refused. */
  expectedMediaAssetId: string;
  expectedRevision?: string | null;
}>;

export type RemoveCardImageResult = Readonly<{
  workspaceId: string;
  cardId: string;
  side: CardTextSide;
  revision: string;
  removed: Readonly<{ position: number; mediaAssetId: string; altText: string }>;
  remainingImageCount: number;
  /** Detaching never deletes the media asset: other references may still use it. */
  mediaAssetRetained: true;
}>;

export type CardImageWriteAction = "attach" | "remove";

export type CardImageServiceDependencies = Readonly<{
  runWriteTransaction: <Result>(
    scope: WorkspaceDatabaseScope,
    callback: (executor: DatabaseExecutor) => Promise<Result>,
  ) => Promise<Result>;
  runReadTransaction: <Result>(
    scope: WorkspaceDatabaseScope,
    callback: (executor: DatabaseExecutor) => Promise<Result>,
  ) => Promise<Result>;
  now: () => Date;
  createOperationId: (action: CardImageWriteAction) => string;
}>;

export const DEFAULT_CARD_IMAGE_SERVICE_DEPENDENCIES: CardImageServiceDependencies = Object.freeze({
  // The reporting wrapper, not the plain one: the card writer collects an authoring fact that is
  // dropped unless this wrapper drains it after commit.
  runWriteTransaction: transactionWithWorkspaceScopeReportingContentWrites,
  runReadTransaction: transactionWithWorkspaceScopeReadOnly,
  now: () => new Date(),
  createOperationId: (action: CardImageWriteAction) => `card-image-${action}-${randomUUID()}`,
});

export const defaultCardImageSide: CardTextSide = "back";
const cardImageRevisionPattern = /^[0-9a-f]{32}$/u;

/**
 * The version of a card an image edit was planned against: the last-write-wins identity the row
 * carries, which every writer of the row replaces. Opaque to callers.
 */
export function computeCardImageRevision(
  card: Pick<Card, "clientUpdatedAt" | "lastModifiedByReplicaId" | "lastOperationId">,
): string {
  return createHash("sha256")
    .update(JSON.stringify([
      new Date(card.clientUpdatedAt).toISOString(),
      card.lastModifiedByReplicaId,
      card.lastOperationId,
    ]))
    .digest("hex")
    .slice(0, 32);
}

function expectTrustedIdentifier(value: string, fieldName: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Card image scope ${fieldName} must be resolved by the surface before calling the service.`);
  }
  return value;
}

function normalizeReadScope(scope: CardImageReadScope): CardImageReadScope {
  return {
    userId: expectTrustedIdentifier(scope.userId, "userId"),
    workspaceId: expectTrustedIdentifier(scope.workspaceId, "workspaceId"),
  };
}

function normalizeTrustedScope(scope: CardImageTrustedScope): CardImageTrustedScope {
  return {
    ...normalizeReadScope(scope),
    replicaId: expectUuidString(scope.replicaId, "replicaId"),
  };
}

function normalizeSide(side: CardTextSide | undefined): CardTextSide {
  if (side === undefined) {
    return defaultCardImageSide;
  }
  if (side !== "front" && side !== "back") {
    throw new HttpError(400, "side must be either front or back", "CARD_IMAGE_SIDE_INVALID");
  }
  return side;
}

function normalizePlacement(placement: ManagedImagePlacement | undefined): ManagedImagePlacement {
  if (placement === undefined) {
    return { mode: "append" };
  }
  if (placement.mode === "append" || placement.mode === "prepend") {
    return { mode: placement.mode };
  }
  if (placement.mode === "replace") {
    return {
      mode: "replace",
      position: expectManagedImagePosition(placement.position),
      expectedMediaAssetId: expectUuidString(placement.expectedMediaAssetId, "placement.expectedMediaAssetId"),
    };
  }
  throw new HttpError(
    400,
    "placement.mode must be append, prepend or replace",
    "CARD_IMAGE_PLACEMENT_INVALID",
  );
}

function normalizeExpectedRevision(expectedRevision: string | null | undefined): string | null {
  if (expectedRevision === undefined || expectedRevision === null) {
    return null;
  }
  if (typeof expectedRevision !== "string" || !cardImageRevisionPattern.test(expectedRevision)) {
    throw new HttpError(
      400,
      "expectedRevision must be a revision returned by a card image result",
      "CARD_IMAGE_REVISION_INVALID",
    );
  }
  return expectedRevision;
}

function createCardNotFoundError(cardId: string): HttpError {
  return new HttpError(
    404,
    `Card ${cardId} does not exist in this workspace or was deleted. Read the card again and pass its card_id.`,
    "CARD_IMAGE_CARD_NOT_FOUND",
  );
}

function assertExpectedRevision(card: Card, expectedRevision: string | null): void {
  if (expectedRevision === null || computeCardImageRevision(card) === expectedRevision) {
    return;
  }
  throw new HttpError(
    409,
    `Card ${card.cardId} changed since revision ${expectedRevision}. List its images again and retry with the new revision.`,
    "CARD_IMAGE_REVISION_CONFLICT",
  );
}

function readSideText(card: Pick<Card, "frontText" | "backText">, side: CardTextSide): string {
  return side === "front" ? card.frontText : card.backText;
}

/**
 * Locks the card for this transaction and returns the row every later step reads.
 *
 * The workspace sync lock comes first because every card writer takes the two in that order, the
 * writer called afterwards included; taking the row first would be the one inverted order in the
 * codebase and a deadlock waiting for a concurrent sync push.
 */
async function lockLiveCardInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  cardId: string,
): Promise<CardRow> {
  await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  const row = await loadCardRowForMutation(executor, workspaceId, cardId);
  if (row === undefined || row.deleted_at !== null) {
    throw createCardNotFoundError(cardId);
  }
  return row;
}

function isImageMimeType(mimeType: string): boolean {
  return mimeType.toLowerCase().startsWith("image/");
}

function toCardImageMetadata(row: MediaAssetRow): CardImageMetadata {
  return {
    mimeType: row.mime_type,
    sizeBytes: toSafeNumber(row.size_bytes, "size_bytes"),
    sha256: row.sha256,
    createdAt: toIsoString(row.created_at),
  };
}

/**
 * The asset an attach may reference: registered in this workspace, alive, and an image. A media
 * asset row exists only once its bytes are stored, so a row is a finished upload. Read while this
 * transaction holds the workspace sync lock, which every media asset writer takes too.
 */
async function loadReadyImageAssetInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  mediaAssetId: string,
): Promise<MediaAssetRow> {
  const result = await executor.query<MediaAssetRow>(
    [
      "SELECT",
      MEDIA_ASSET_COLUMNS,
      "FROM",
      MEDIA_ASSET_JOIN_CLAUSE,
      "WHERE media_assets.workspace_id = $1 AND media_assets.media_asset_id = $2",
      "LIMIT 1",
    ].join(" "),
    [workspaceId, mediaAssetId],
  );
  const row = result.rows[0];
  if (row === undefined || row.workspace_id !== workspaceId || row.deleted_at !== null) {
    throw new HttpError(
      404,
      `Image ${mediaAssetId} is not a media asset of this workspace or was deleted. Upload the image to this workspace and pass the mediaAssetId that upload returns.`,
      "CARD_IMAGE_MEDIA_NOT_FOUND",
    );
  }
  if (!isImageMimeType(row.mime_type)) {
    throw new HttpError(
      415,
      `Media asset ${mediaAssetId} is ${row.mime_type}, not an image, so it cannot be shown as a card image.`,
      "CARD_IMAGE_MEDIA_NOT_IMAGE",
    );
  }
  return row;
}

/**
 * Stores one side's new text through the standard agent card writer.
 *
 * The stamp is never older than the row it replaces. A device clock ahead of the server would
 * otherwise leave this write with an older `client_updated_at` than the row the device still holds,
 * and a client that compares stamps on pull would keep its own text and push the image back out.
 */
async function writeCardSideInExecutor(
  executor: DatabaseExecutor,
  scope: CardImageTrustedScope,
  row: CardRow,
  side: CardTextSide,
  text: string,
  action: CardImageWriteAction,
  dependencies: CardImageServiceDependencies,
): Promise<Card> {
  const clientUpdatedAt = new Date(Math.max(
    dependencies.now().getTime(),
    new Date(row.client_updated_at).getTime() + 1,
  )).toISOString();
  return updateCardInExecutor(
    executor,
    scope.workspaceId,
    row.card_id,
    side === "front" ? { frontText: text } : { backText: text },
    {
      clientUpdatedAt,
      lastModifiedByReplicaId: scope.replicaId,
      lastOperationId: dependencies.createOperationId(action),
    },
  );
}

function toImageView(
  side: CardTextSide,
  occurrence: ManagedImageOccurrence,
  mediaRow: MediaAssetRow | undefined,
): CardImageView {
  const base = {
    side,
    position: occurrence.position,
    mediaAssetId: occurrence.mediaAssetId,
    altText: occurrence.altText,
  };
  if (occurrence.state !== "ready") {
    return { ...base, status: occurrence.state, metadata: null };
  }
  if (mediaRow === undefined) {
    return { ...base, status: "missing", metadata: null };
  }
  if (mediaRow.deleted_at !== null) {
    return { ...base, status: "deleted", metadata: null };
  }
  if (!isImageMimeType(mediaRow.mime_type)) {
    return { ...base, status: "not_image", metadata: null };
  }
  return { ...base, status: "ready", metadata: toCardImageMetadata(mediaRow) };
}

export async function attachCardImage(
  scope: CardImageTrustedScope,
  input: AttachCardImageInput,
  dependencies: CardImageServiceDependencies = DEFAULT_CARD_IMAGE_SERVICE_DEPENDENCIES,
): Promise<AttachCardImageResult> {
  const trustedScope = normalizeTrustedScope(scope);
  const cardId = expectUuidString(input.cardId, "cardId");
  const side = normalizeSide(input.side);
  const mediaAssetId = expectUuidString(input.mediaAssetId, "mediaAssetId");
  const altText = normalizeCardImageAltText(input.altText);
  const placement = normalizePlacement(input.placement);
  const expectedRevision = normalizeExpectedRevision(input.expectedRevision);
  const { userId, workspaceId } = trustedScope;

  return dependencies.runWriteTransaction({ userId, workspaceId }, async (executor) => {
    await assertReplicaBelongsToWorkspaceInExecutor(executor, workspaceId, trustedScope.replicaId);
    const row = await lockLiveCardInExecutor(executor, workspaceId, cardId);
    const card = mapCard(row);
    assertExpectedRevision(card, expectedRevision);
    const mediaRow = await loadReadyImageAssetInExecutor(executor, workspaceId, mediaAssetId);

    const attached = attachManagedImageToCardText(readSideText(card, side), { mediaAssetId, altText, placement });
    const storedCard = attached.applied
      ? await writeCardSideInExecutor(executor, trustedScope, row, side, attached.text, "attach", dependencies)
      : card;
    const occurrence = listManagedImageOccurrences(readSideText(storedCard, side))
      .find((candidate) => candidate.mediaAssetId === mediaAssetId);
    if (occurrence === undefined) {
      throw new Error(`Card ${cardId} does not show image ${mediaAssetId} on its ${side} side after the attach was stored.`);
    }

    return {
      workspaceId,
      cardId,
      side,
      applied: attached.applied,
      revision: computeCardImageRevision(storedCard),
      image: toImageView(side, occurrence, mediaRow),
    };
  });
}

function isUuidString(value: string): boolean {
  try {
    expectUuidString(value, "mediaAssetId");
    return true;
  } catch {
    return false;
  }
}

export async function listCardImages(
  scope: CardImageReadScope,
  input: ListCardImagesInput,
  dependencies: CardImageServiceDependencies = DEFAULT_CARD_IMAGE_SERVICE_DEPENDENCIES,
): Promise<ListCardImagesResult> {
  const { userId, workspaceId } = normalizeReadScope(scope);
  const cardId = expectUuidString(input.cardId, "cardId");
  const sides: ReadonlyArray<CardTextSide> = input.side === undefined
    ? ["front", "back"]
    : [normalizeSide(input.side)];

  return dependencies.runReadTransaction({ userId, workspaceId }, async (executor) => {
    const cardResult = await executor.query<CardRow>(
      [CARD_SELECT, "WHERE workspace_id = $1 AND card_id = $2 AND deleted_at IS NULL"].join(" "),
      [workspaceId, cardId],
    );
    const row = cardResult.rows[0];
    if (row === undefined) {
      throw createCardNotFoundError(cardId);
    }
    const card = mapCard(row);
    const occurrencesBySide = sides.map((side) => ({
      side,
      occurrences: listManagedImageOccurrences(readSideText(card, side)),
    }));

    // A pending or failed reference has no asset row to describe, and an id that is not a UUID can
    // never match the uuid column, so neither is looked up.
    const lookupMediaAssetIds = [...new Set(
      occurrencesBySide
        .flatMap((entry) => entry.occurrences)
        .filter((occurrence) => occurrence.state === "ready" && isUuidString(occurrence.mediaAssetId))
        .map((occurrence) => occurrence.mediaAssetId),
    )];
    const mediaRowsById = new Map<string, MediaAssetRow>();
    if (lookupMediaAssetIds.length > 0) {
      const mediaResult = await executor.query<MediaAssetRow>(
        [
          "SELECT",
          MEDIA_ASSET_COLUMNS,
          "FROM",
          MEDIA_ASSET_JOIN_CLAUSE,
          "WHERE media_assets.workspace_id = $1 AND media_assets.media_asset_id = ANY($2::uuid[])",
        ].join(" "),
        [workspaceId, lookupMediaAssetIds],
      );
      for (const mediaRow of mediaResult.rows) {
        if (mediaRow.workspace_id === workspaceId) {
          mediaRowsById.set(mediaRow.media_asset_id.toLowerCase(), mediaRow);
        }
      }
    }

    return {
      workspaceId,
      cardId,
      revision: computeCardImageRevision(card),
      images: occurrencesBySide.flatMap((entry) => entry.occurrences.map((occurrence) => (
        toImageView(entry.side, occurrence, mediaRowsById.get(occurrence.mediaAssetId))
      ))),
    };
  });
}

export async function removeCardImage(
  scope: CardImageTrustedScope,
  input: RemoveCardImageInput,
  dependencies: CardImageServiceDependencies = DEFAULT_CARD_IMAGE_SERVICE_DEPENDENCIES,
): Promise<RemoveCardImageResult> {
  const trustedScope = normalizeTrustedScope(scope);
  const cardId = expectUuidString(input.cardId, "cardId");
  const side = normalizeSide(input.side);
  const position = expectManagedImagePosition(input.position);
  const expectedMediaAssetId = expectUuidString(input.expectedMediaAssetId, "expectedMediaAssetId");
  const expectedRevision = normalizeExpectedRevision(input.expectedRevision);
  const { userId, workspaceId } = trustedScope;

  return dependencies.runWriteTransaction({ userId, workspaceId }, async (executor) => {
    await assertReplicaBelongsToWorkspaceInExecutor(executor, workspaceId, trustedScope.replicaId);
    const row = await lockLiveCardInExecutor(executor, workspaceId, cardId);
    const card = mapCard(row);
    assertExpectedRevision(card, expectedRevision);

    const removal = removeManagedImageFromCardText(readSideText(card, side), { position, expectedMediaAssetId });
    if (side === "front" && removal.text.trim() === "") {
      throw new HttpError(
        409,
        "Removing this image would leave the front of the card empty. Replace the image or write the front text first.",
        "CARD_IMAGE_FRONT_WOULD_BE_EMPTY",
      );
    }

    // Only the card text is written. The asset stays registered: the other side, another card or a
    // device that has not synced yet may still reference it, and nothing records that none does.
    const storedCard = await writeCardSideInExecutor(executor, trustedScope, row, side, removal.text, "remove", dependencies);
    return {
      workspaceId,
      cardId,
      side,
      revision: computeCardImageRevision(storedCard),
      removed: {
        position: removal.removed.position,
        mediaAssetId: removal.removed.mediaAssetId,
        altText: removal.removed.altText,
      },
      remainingImageCount: listManagedImageOccurrences(readSideText(storedCard, side)).length,
      mediaAssetRetained: true,
    };
  });
}
