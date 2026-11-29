import { Hono, type Context } from "hono";
import {
  requireCatalogAdminRequest,
  type CatalogAdminRequestContext,
} from "../../admin/authz";
import { normalizeCardMetadata } from "../../cards/shared";
import { normalizeAuthoredCatalogAudienceTags } from "../../catalog/audience";
import {
  attachCatalogPackageDraftMediaAsset,
  correctCatalogPackageEducationalAlignment,
  createCatalogAuthor,
  createCatalogPackageDraft,
  createCatalogPackageVersionFromCards,
  createCatalogPackageVersionFromWorkspaceSelection,
  delistCatalogPackageVersion,
  listCatalogPackageVersionsForAudit,
  loadCatalogPackageDraft,
  publishCatalogPackageVersion,
  updateCatalogAuthor,
  updateCatalogPackageDraft,
  updateCatalogPackageVersionReviewStatus,
} from "../../catalog";
import {
  refreshPublicCatalogDump,
  type CatalogDumpRefreshTrigger,
} from "../../catalog/distribution/public/publication/dumpRefresh";
import {
  catalogPackageStatuses,
  catalogWrittenLanguageTags,
  type AttachCatalogPackageMediaAssetInput,
  type CatalogAuthor,
  type CatalogPackage,
  type CatalogPackageCardSnapshotInput,
  type CatalogPackageDraft,
  type CatalogPackageEducationalAlignmentCorrection,
  type CatalogPackageMediaAsset,
  type CatalogPackageStatus,
  type CatalogPackageVersion,
  type CatalogPackageVersionAudit,
  type CorrectCatalogPackageEducationalAlignmentInput,
  type CreateCatalogPackageDraftInput,
  type CreateCatalogPackageVersionFromWorkspaceInput,
  type CreateCatalogPackageVersionInput,
  type UpdateCatalogPackageDraftInput,
  type UpdateCatalogPackageVersionStatusInput,
  type UpsertCatalogAuthorInput,
} from "../../catalog/types";
import {
  expectNonEmptyString,
  expectRecord,
  expectUuidString,
  expectWorkspaceIdString,
  parseJsonBodyWithByteLimit,
} from "../../server/requestParsing";
import { HttpError } from "../../shared/errors";
import type { AppEnv } from "../../server/app";

type CatalogAdminRoutesOptions = Readonly<{
  allowedOrigins: ReadonlyArray<string>;
  requireAdminRequestFn?: (
    request: Request,
    allowedOrigins: ReadonlyArray<string>,
  ) => Promise<CatalogAdminRequestContext>;
  createCatalogAuthorFn?: (input: UpsertCatalogAuthorInput) => Promise<CatalogAuthor>;
  updateCatalogAuthorFn?: (input: UpsertCatalogAuthorInput) => Promise<CatalogAuthor>;
  createCatalogPackageDraftFn?: (input: CreateCatalogPackageDraftInput) => Promise<CatalogPackage>;
  updateCatalogPackageDraftFn?: (input: UpdateCatalogPackageDraftInput) => Promise<CatalogPackage>;
  loadCatalogPackageDraftFn?: (packageId: string) => Promise<CatalogPackageDraft>;
  correctCatalogPackageEducationalAlignmentFn?: (
    packageId: string,
    input: CorrectCatalogPackageEducationalAlignmentInput,
  ) => Promise<CatalogPackageEducationalAlignmentCorrection>;
  listCatalogPackageVersionsForAuditFn?: (
    packageId: string,
  ) => Promise<ReadonlyArray<CatalogPackageVersionAudit>>;
  attachCatalogPackageDraftMediaAssetFn?: (
    packageId: string,
    input: AttachCatalogPackageMediaAssetInput,
  ) => Promise<CatalogPackageMediaAsset>;
  createCatalogPackageVersionFromCardsFn?: (
    packageId: string,
    input: CreateCatalogPackageVersionInput,
    adminEmail: string,
  ) => Promise<CatalogPackageVersion>;
  createCatalogPackageVersionFromWorkspaceSelectionFn?: (
    packageId: string,
    input: CreateCatalogPackageVersionFromWorkspaceInput,
    adminUserId: string,
    adminEmail: string,
  ) => Promise<CatalogPackageVersion>;
  updateCatalogPackageVersionReviewStatusFn?: (
    packageVersionId: string,
    input: UpdateCatalogPackageVersionStatusInput,
    adminEmail: string,
  ) => Promise<CatalogPackageVersion>;
  publishCatalogPackageVersionFn?: (
    packageVersionId: string,
    adminEmail: string,
    note: string | null,
  ) => Promise<CatalogPackageVersion>;
  delistCatalogPackageVersionFn?: (
    packageVersionId: string,
    adminEmail: string,
    note: string | null,
  ) => Promise<CatalogPackageVersion>;
  refreshPublicCatalogDumpFn?: (trigger: CatalogDumpRefreshTrigger) => Promise<void>;
}>;

const catalogAdminMaximumBodyBytes = 2_000_000;
const catalogStatusSet: ReadonlySet<string> = new Set(catalogPackageStatuses);
const catalogWrittenLanguageTagSet: ReadonlySet<string> = new Set(catalogWrittenLanguageTags);

async function parseCatalogAdminJsonBody(request: Request): Promise<Readonly<Record<string, unknown>>> {
  return expectRecord(await parseJsonBodyWithByteLimit(
    request,
    catalogAdminMaximumBodyBytes,
    "Catalog admin request body is too large.",
    "CATALOG_ADMIN_BODY_TOO_LARGE",
  ));
}

function parseUuidParam(value: string | undefined, fieldName: string): string {
  if (value === undefined) {
    throw new HttpError(400, `${fieldName} is required`, "CATALOG_ADMIN_PARAM_REQUIRED");
  }

  try {
    return expectUuidString(value, fieldName);
  } catch {
    throw new HttpError(400, `${fieldName} must be a UUID`, "CATALOG_ADMIN_PARAM_INVALID");
  }
}

function expectNullableNonEmptyString(value: unknown, fieldName: string): string | null {
  if (value === null) {
    return null;
  }

  return expectNonEmptyString(value, fieldName);
}

/**
 * Reads an absent field as null rather than rejecting it, unlike every other
 * package field. `PUT /draft` replaces the whole draft instead of patching it,
 * so a request without `educationalFramework` or `educationalLevel` is a
 * request for the package to carry neither, and it clears whatever the draft
 * held. `educationalSubject` is not one of them: every deck teaches something,
 * its column is NOT NULL, and an omitted subject is rejected like any other
 * required package field.
 */
function expectOmittableNonEmptyString(value: unknown, fieldName: string): string | null {
  if (value === undefined) {
    return null;
  }

  return expectNullableNonEmptyString(value, fieldName);
}

/**
 * Returns the string exactly as written, where `expectNonEmptyString` trims it.
 *
 * Educational alignment values are stored and printed verbatim, so the presentation screen in the
 * authoring layer rejects a whitespace-padded value instead of repairing it. Trimming here would
 * hide the very input that screen exists to refuse, the same reason `expectNullableAuthorWebsiteUrl`
 * leaves a website URL untouched for `publicSafety` to judge.
 */
function expectVerbatimString(value: unknown, fieldName: string): string {
  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a string`);
  }

  return value;
}

function expectNullableVerbatimString(value: unknown, fieldName: string): string | null {
  if (value === null) {
    return null;
  }

  return expectVerbatimString(value, fieldName);
}

function expectNullableAuthorWebsiteUrl(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new HttpError(400, "websiteUrl must be a string");
  }
  if (value === "") {
    throw new HttpError(400, "websiteUrl must not be empty");
  }

  return value;
}

function expectStringArray(value: unknown, fieldName: string): ReadonlyArray<string> {
  if (!Array.isArray(value)) {
    throw new HttpError(400, `${fieldName} must be an array`);
  }

  return value.map((item, index) => expectNonEmptyString(item, `${fieldName}[${index}]`));
}

function expectCatalogWrittenLanguageTags(value: unknown, fieldName: string): ReadonlyArray<string> {
  return expectStringArray(value, fieldName).map((languageTag, index) => {
    if (catalogWrittenLanguageTagSet.has(languageTag.toLowerCase()) === false) {
      throw new HttpError(
        400,
        `${fieldName}[${index}] must be a supported catalog audience locale. `
          + `tag=${languageTag} supported=${catalogWrittenLanguageTags.join(", ")}`,
        "CATALOG_INVALID_INPUT",
      );
    }

    return languageTag.toLowerCase();
  });
}

function expectOmittableCatalogAudienceLanguageTags(value: unknown): ReadonlyArray<string> | undefined {
  return value === undefined
    ? undefined
    : normalizeAuthoredCatalogAudienceTags(expectStringArray(value, "audienceLanguageTags"));
}

function rejectRemovedTopicTagsField(record: Readonly<Record<string, unknown>>): void {
  if (Object.hasOwn(record, "topicTags")) {
    throw new HttpError(
      400,
      "topicTags was removed; omit topicTags from catalog package requests.",
      "CATALOG_ADMIN_TOPIC_TAGS_REMOVED",
    );
  }
}

function expectPositiveSafeInteger(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || Number.isSafeInteger(value) === false || value < 1) {
    throw new HttpError(400, `${fieldName} must be a positive safe integer`);
  }

  return value;
}

function expectCatalogPackageStatus(value: unknown, fieldName: string): CatalogPackageStatus {
  const status = expectNonEmptyString(value, fieldName);
  if (catalogStatusSet.has(status) === false) {
    throw new HttpError(400, `${fieldName} must be a valid catalog package status`);
  }

  return status as CatalogPackageStatus;
}

function expectCardMetadata(value: unknown): CatalogPackageCardSnapshotInput["metadata"] {
  try {
    return normalizeCardMetadata(value);
  } catch (error) {
    throw new HttpError(
      400,
      `card.metadata must be valid card metadata. reason=${error instanceof Error ? error.message : String(error)}`,
      "CATALOG_CARD_METADATA_INVALID",
    );
  }
}

function parseAuthorCreateInput(record: Readonly<Record<string, unknown>>): UpsertCatalogAuthorInput {
  return {
    authorId: expectUuidString(record.authorId, "authorId"),
    slug: expectNonEmptyString(record.slug, "slug"),
    displayName: expectNonEmptyString(record.displayName, "displayName"),
    bio: expectNullableNonEmptyString(record.bio, "bio"),
    websiteUrl: expectNullableAuthorWebsiteUrl(record.websiteUrl),
  };
}

function parseAuthorUpdateInput(
  authorId: string,
  record: Readonly<Record<string, unknown>>,
): UpsertCatalogAuthorInput {
  return {
    authorId,
    slug: expectNonEmptyString(record.slug, "slug"),
    displayName: expectNonEmptyString(record.displayName, "displayName"),
    bio: expectNullableNonEmptyString(record.bio, "bio"),
    websiteUrl: expectNullableAuthorWebsiteUrl(record.websiteUrl),
  };
}

function parsePackageCreateInput(record: Readonly<Record<string, unknown>>): CreateCatalogPackageDraftInput {
  rejectRemovedTopicTagsField(record);
  return {
    packageId: expectUuidString(record.packageId, "packageId"),
    authorId: expectUuidString(record.authorId, "authorId"),
    slug: expectNonEmptyString(record.slug, "slug"),
    title: expectNonEmptyString(record.title, "title"),
    summary: expectNonEmptyString(record.summary, "summary"),
    description: expectNonEmptyString(record.description, "description"),
    languageTags: expectCatalogWrittenLanguageTags(record.languageTags, "languageTags"),
    audienceLanguageTags: expectOmittableCatalogAudienceLanguageTags(record.audienceLanguageTags),
    educationalSubject: expectNonEmptyString(record.educationalSubject, "educationalSubject"),
    educationalFramework: expectOmittableNonEmptyString(
      record.educationalFramework,
      "educationalFramework",
    ),
    educationalLevel: expectOmittableNonEmptyString(record.educationalLevel, "educationalLevel"),
    license: expectNonEmptyString(record.license, "license"),
    contentWarning: expectNullableNonEmptyString(record.contentWarning, "contentWarning"),
  };
}

function parsePackageUpdateInput(
  packageId: string,
  record: Readonly<Record<string, unknown>>,
): UpdateCatalogPackageDraftInput {
  rejectRemovedTopicTagsField(record);
  return {
    packageId,
    authorId: expectUuidString(record.authorId, "authorId"),
    slug: expectNonEmptyString(record.slug, "slug"),
    title: expectNonEmptyString(record.title, "title"),
    summary: expectNonEmptyString(record.summary, "summary"),
    description: expectNonEmptyString(record.description, "description"),
    languageTags: expectCatalogWrittenLanguageTags(record.languageTags, "languageTags"),
    audienceLanguageTags: expectOmittableCatalogAudienceLanguageTags(record.audienceLanguageTags),
    educationalSubject: expectNonEmptyString(record.educationalSubject, "educationalSubject"),
    educationalFramework: expectOmittableNonEmptyString(
      record.educationalFramework,
      "educationalFramework",
    ),
    educationalLevel: expectOmittableNonEmptyString(record.educationalLevel, "educationalLevel"),
    license: expectNonEmptyString(record.license, "license"),
    contentWarning: expectNullableNonEmptyString(record.contentWarning, "contentWarning"),
    coverPackageMediaKey: expectNullableNonEmptyString(record.coverPackageMediaKey, "coverPackageMediaKey"),
  };
}

/**
 * Reads one explicit alignment correction. Nothing here is omittable, unlike the draft parsers
 * above: a request that leaves `educationalSubject` out is rejected rather than read as `null`, so
 * a correction can never be an accidental clearing.
 */
function parseEducationalAlignmentCorrectionInput(
  record: Readonly<Record<string, unknown>>,
): CorrectCatalogPackageEducationalAlignmentInput {
  return {
    educationalSubject: expectVerbatimString(record.educationalSubject, "educationalSubject"),
    educationalFramework: expectNullableVerbatimString(
      record.educationalFramework,
      "educationalFramework",
    ),
    educationalLevel: expectNullableVerbatimString(record.educationalLevel, "educationalLevel"),
  };
}

function parsePackageMediaAssetInput(
  record: Readonly<Record<string, unknown>>,
): AttachCatalogPackageMediaAssetInput {
  return {
    packageMediaAssetId: expectUuidString(record.packageMediaAssetId, "packageMediaAssetId"),
    packageMediaKey: expectNonEmptyString(record.packageMediaKey, "packageMediaKey"),
    mediaBlobId: expectUuidString(record.mediaBlobId, "mediaBlobId"),
    altText: expectNullableNonEmptyString(record.altText, "altText"),
    credit: expectNullableNonEmptyString(record.credit, "credit"),
    license: expectNullableNonEmptyString(record.license, "license"),
  };
}

function parseCardSnapshotInput(value: unknown, index: number): CatalogPackageCardSnapshotInput {
  const record = expectRecord(value);
  return {
    packageCardId: expectUuidString(record.packageCardId, `cards[${index}].packageCardId`),
    stableCardKey: expectNonEmptyString(record.stableCardKey, `cards[${index}].stableCardKey`),
    ordinal: expectPositiveSafeInteger(record.ordinal, `cards[${index}].ordinal`),
    frontText: expectNonEmptyString(record.frontText, `cards[${index}].frontText`),
    backText: expectNonEmptyString(record.backText, `cards[${index}].backText`),
    cardType: expectNonEmptyString(record.cardType, `cards[${index}].cardType`),
    metadata: expectCardMetadata(record.metadata),
    tags: expectStringArray(record.tags, `cards[${index}].tags`),
    mediaAssetKeys: expectStringArray(record.mediaAssetKeys, `cards[${index}].mediaAssetKeys`),
  };
}

function parseCreatePackageVersionInput(
  record: Readonly<Record<string, unknown>>,
): CreateCatalogPackageVersionInput {
  if (!Array.isArray(record.cards)) {
    throw new HttpError(400, "cards must be an array");
  }

  return {
    packageVersionId: expectUuidString(record.packageVersionId, "packageVersionId"),
    cards: record.cards.map((card, index) => parseCardSnapshotInput(card, index)),
  };
}

function parseCreatePackageVersionFromWorkspaceInput(
  record: Readonly<Record<string, unknown>>,
): CreateCatalogPackageVersionFromWorkspaceInput {
  return {
    packageVersionId: expectUuidString(record.packageVersionId, "packageVersionId"),
    workspaceId: expectWorkspaceIdString(record.workspaceId, "workspaceId"),
    cardIds: expectStringArray(record.cardIds, "cardIds").map((cardId, index) => (
      expectUuidString(cardId, `cardIds[${index}]`)
    )),
  };
}

function parseReviewStatusInput(
  record: Readonly<Record<string, unknown>>,
): UpdateCatalogPackageVersionStatusInput {
  return {
    status: expectCatalogPackageStatus(record.status, "status"),
    note: expectNullableNonEmptyString(record.note, "note"),
  };
}

function parseNoteInput(record: Readonly<Record<string, unknown>>): string | null {
  return expectNullableNonEmptyString(record.note, "note");
}

function createCatalogDumpRefreshTrigger(context: Context<AppEnv>): CatalogDumpRefreshTrigger {
  return {
    route: context.req.path,
    method: context.req.method,
    requestId: context.get("requestId"),
  };
}

export function createCatalogAdminRoutes(options: CatalogAdminRoutesOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireAdminRequestFn = options.requireAdminRequestFn ?? requireCatalogAdminRequest;
  const createCatalogAuthorFn = options.createCatalogAuthorFn ?? createCatalogAuthor;
  const updateCatalogAuthorFn = options.updateCatalogAuthorFn ?? updateCatalogAuthor;
  const createCatalogPackageDraftFn = options.createCatalogPackageDraftFn ?? createCatalogPackageDraft;
  const updateCatalogPackageDraftFn = options.updateCatalogPackageDraftFn ?? updateCatalogPackageDraft;
  const loadCatalogPackageDraftFn = options.loadCatalogPackageDraftFn ?? loadCatalogPackageDraft;
  const correctCatalogPackageEducationalAlignmentFn = options.correctCatalogPackageEducationalAlignmentFn
    ?? correctCatalogPackageEducationalAlignment;
  const listCatalogPackageVersionsForAuditFn = options.listCatalogPackageVersionsForAuditFn
    ?? listCatalogPackageVersionsForAudit;
  const attachCatalogPackageDraftMediaAssetFn = options.attachCatalogPackageDraftMediaAssetFn
    ?? attachCatalogPackageDraftMediaAsset;
  const createCatalogPackageVersionFromCardsFn = options.createCatalogPackageVersionFromCardsFn
    ?? createCatalogPackageVersionFromCards;
  const createCatalogPackageVersionFromWorkspaceSelectionFn = options.createCatalogPackageVersionFromWorkspaceSelectionFn
    ?? createCatalogPackageVersionFromWorkspaceSelection;
  const updateCatalogPackageVersionReviewStatusFn = options.updateCatalogPackageVersionReviewStatusFn
    ?? updateCatalogPackageVersionReviewStatus;
  const publishCatalogPackageVersionFn = options.publishCatalogPackageVersionFn ?? publishCatalogPackageVersion;
  const delistCatalogPackageVersionFn = options.delistCatalogPackageVersionFn ?? delistCatalogPackageVersion;
  const refreshPublicCatalogDumpFn = options.refreshPublicCatalogDumpFn ?? refreshPublicCatalogDump;

  app.post("/admin/catalog/authors", async (context) => {
    await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const author = await createCatalogAuthorFn(parseAuthorCreateInput(await parseCatalogAdminJsonBody(context.req.raw)));
    return context.json({ author }, 201);
  });

  app.put("/admin/catalog/authors/:authorId", async (context) => {
    await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const authorId = parseUuidParam(context.req.param("authorId"), "authorId");
    const author = await updateCatalogAuthorFn(parseAuthorUpdateInput(
      authorId,
      await parseCatalogAdminJsonBody(context.req.raw),
    ));
    // Author edits reach the snapshot of every already-published package.
    await refreshPublicCatalogDumpFn(createCatalogDumpRefreshTrigger(context));
    return context.json({ author });
  });

  app.post("/admin/catalog/packages", async (context) => {
    await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const catalogPackage = await createCatalogPackageDraftFn(parsePackageCreateInput(
      await parseCatalogAdminJsonBody(context.req.raw),
    ));
    return context.json({ catalogPackage }, 201);
  });

  app.get("/admin/catalog/packages/:packageId", async (context) => {
    await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const packageId = parseUuidParam(context.req.param("packageId"), "packageId");
    const draft = await loadCatalogPackageDraftFn(packageId);
    return context.json({ draft });
  });

  app.put("/admin/catalog/packages/:packageId/draft", async (context) => {
    await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const packageId = parseUuidParam(context.req.param("packageId"), "packageId");
    const catalogPackage = await updateCatalogPackageDraftFn(parsePackageUpdateInput(
      packageId,
      await parseCatalogAdminJsonBody(context.req.raw),
    ));
    if (catalogPackage.status === "published") {
      // The package slug and author feed the snapshot, but every snapshot query
      // requires `packages.status = 'published'`, so editing a package in any other
      // status provably cannot change the artifact. Skipping those keeps a batch of
      // draft saves from queuing no-op 15 s rebuilds ahead of the publish that
      // matters on a builder limited to one concurrent run. The transitions in and
      // out of published output are hooked by publish and delist instead, which
      // stay unconditional.
      await refreshPublicCatalogDumpFn(createCatalogDumpRefreshTrigger(context));
    }

    return context.json({ catalogPackage });
  });

  /**
   * Corrects the educational classification of a package and of every version row of it.
   *
   * It is a route of its own rather than part of the draft PUT above: that request replaces the
   * whole draft and reads an omitted alignment field as `null`, so folding this write into it would
   * let a routine stale-artifact re-trigger silently reclassify every published version of a deck.
   */
  app.put("/admin/catalog/packages/:packageId/educational-alignment", async (context) => {
    // `adminContext` is bound rather than discarded because this is the one admin write that
    // changes the classification of an already-public deck, so the identity behind it is worth
    // having to hand. Nothing records it yet: the correction is not a status transition and earns
    // no catalog.package_review_events row, and no route in this file emits a structured
    // log record that could carry `adminContext.email` instead.
    const adminContext = await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const packageId = parseUuidParam(context.req.param("packageId"), "packageId");
    const correction = await correctCatalogPackageEducationalAlignmentFn(
      packageId,
      parseEducationalAlignmentCorrectionInput(await parseCatalogAdminJsonBody(context.req.raw)),
    );
    // The public snapshot projects published version rows alone, and `correction.packageVersions`
    // holds only the rows this call actually wrote, so a replay that changed nothing and a
    // correction that reached no published row both skip the 15 s rebuild.
    if (correction.packageVersions.some((packageVersion) => packageVersion.status === "published")) {
      await refreshPublicCatalogDumpFn(createCatalogDumpRefreshTrigger(context));
    }

    return context.json(correction);
  });

  app.post("/admin/catalog/packages/:packageId/media-assets", async (context) => {
    await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const packageId = parseUuidParam(context.req.param("packageId"), "packageId");
    const mediaAsset = await attachCatalogPackageDraftMediaAssetFn(
      packageId,
      parsePackageMediaAssetInput(await parseCatalogAdminJsonBody(context.req.raw)),
    );
    return context.json({ mediaAsset }, 201);
  });

  app.get("/admin/catalog/packages/:packageId/versions", async (context) => {
    await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const packageId = parseUuidParam(context.req.param("packageId"), "packageId");
    const packageVersions = await listCatalogPackageVersionsForAuditFn(packageId);
    return context.json({ packageVersions });
  });

  app.post("/admin/catalog/packages/:packageId/versions", async (context) => {
    const adminContext = await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const packageId = parseUuidParam(context.req.param("packageId"), "packageId");
    const packageVersion = await createCatalogPackageVersionFromCardsFn(
      packageId,
      parseCreatePackageVersionInput(await parseCatalogAdminJsonBody(context.req.raw)),
      adminContext.email,
    );
    return context.json({ packageVersion }, 201);
  });

  app.post("/admin/catalog/packages/:packageId/versions/from-workspace", async (context) => {
    const adminContext = await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const packageId = parseUuidParam(context.req.param("packageId"), "packageId");
    const packageVersion = await createCatalogPackageVersionFromWorkspaceSelectionFn(
      packageId,
      parseCreatePackageVersionFromWorkspaceInput(await parseCatalogAdminJsonBody(context.req.raw)),
      adminContext.userId,
      adminContext.email,
    );
    return context.json({ packageVersion }, 201);
  });

  app.post("/admin/catalog/package-versions/:packageVersionId/review-status", async (context) => {
    const adminContext = await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const packageVersionId = parseUuidParam(context.req.param("packageVersionId"), "packageVersionId");
    const packageVersion = await updateCatalogPackageVersionReviewStatusFn(
      packageVersionId,
      parseReviewStatusInput(await parseCatalogAdminJsonBody(context.req.raw)),
      adminContext.email,
    );
    return context.json({ packageVersion });
  });

  app.post("/admin/catalog/package-versions/:packageVersionId/publish", async (context) => {
    const adminContext = await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const packageVersionId = parseUuidParam(context.req.param("packageVersionId"), "packageVersionId");
    const packageVersion = await publishCatalogPackageVersionFn(
      packageVersionId,
      adminContext.email,
      parseNoteInput(await parseCatalogAdminJsonBody(context.req.raw)),
    );
    await refreshPublicCatalogDumpFn(createCatalogDumpRefreshTrigger(context));
    return context.json({ packageVersion });
  });

  app.post("/admin/catalog/package-versions/:packageVersionId/delist", async (context) => {
    const adminContext = await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const packageVersionId = parseUuidParam(context.req.param("packageVersionId"), "packageVersionId");
    const packageVersion = await delistCatalogPackageVersionFn(
      packageVersionId,
      adminContext.email,
      parseNoteInput(await parseCatalogAdminJsonBody(context.req.raw)),
    );
    await refreshPublicCatalogDumpFn(createCatalogDumpRefreshTrigger(context));
    return context.json({ packageVersion });
  });

  return app;
}
