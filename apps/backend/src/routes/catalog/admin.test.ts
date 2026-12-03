import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AdminRequestContext } from "../../admin/authz";
import {
  catalogWrittenLanguageTags,
  type CatalogCollectionCover,
  type CatalogPackage,
  type CatalogPackageEducationalAlignmentCorrection,
  type CatalogPackageMediaAsset,
  type CatalogPackageStatus,
  type CatalogPackageVersion,
  type CorrectCatalogPackageEducationalAlignmentInput,
  type CreateCatalogPackageDraftInput,
  type CreateCatalogPackageVersionFromWorkspaceInput,
  type UpdateCatalogPackageDraftInput,
} from "../../catalog/types";
import type {
  CatalogCollectionCoverImageIngestionResult,
  CatalogPackageCardImageIngestionInput,
  CatalogPackageCoverImageIngestionInput,
  CatalogPackageImageIngestionResult,
} from "../../catalog/authoring/media/imageIngestion";
import type { AppEnv } from "../../server/app";
import { HttpError } from "../../shared/errors";
import { createCatalogAdminRoutes } from "./admin";
import { createCatalogAdminImageIngestionRoutes } from "./adminImageIngestion";

const packageId = "11111111-1111-4111-8111-111111111111";
const authorId = "88888888-8888-4888-8888-888888888888";
const collectionId = "66666666-6666-4666-8666-666666666666";
const packageVersionId = "22222222-2222-4222-8222-222222222222";
const cardId = "33333333-3333-4333-8333-333333333333";
const legacyWorkspaceId = "35274129-ef97-d366-954c-955b4bb0fbf0";

function createAdminRequestContext(): AdminRequestContext {
  return {
    email: "admin@example.com",
    transport: "session",
    userId: "admin-user-1",
    subjectUserId: "admin-subject-1",
    requestAuthInputs: {
      authorizationHeader: undefined,
      sessionToken: undefined,
      csrfTokenHeader: undefined,
      originHeader: undefined,
      refererHeader: undefined,
      secFetchSiteHeader: undefined,
    },
  };
}

function createCatalogPackageVersion(sourceWorkspaceId: string): CatalogPackageVersion {
  const timestamp = "2026-08-02T00:00:00.000Z";
  return {
    packageVersionId,
    packageId,
    versionNumber: 1,
    status: "draft",
    slug: "test-package-v1",
    title: "Test package",
    summary: "Test summary",
    description: "Test description",
    languageTags: [],
    audienceLanguageTags: null,
    educationalSubject: "Statistics",
    educationalFramework: null,
    educationalLevel: null,
    license: "CC-BY-4.0",
    contentWarning: null,
    coverPackageMediaKey: null,
    sourceWorkspaceId,
    cardCount: 1,
    createdByAdminEmail: "admin@example.com",
    reviewedByAdminEmail: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    submittedAt: null,
    reviewedAt: null,
    publishedAt: null,
    delistedAt: null,
  };
}

function createCatalogAdminTestApp(
  createVersion: (
    receivedPackageId: string,
    input: CreateCatalogPackageVersionFromWorkspaceInput,
    adminUserId: string,
    adminEmail: string,
  ) => Promise<CatalogPackageVersion>,
  authorize: () => Promise<AdminRequestContext>,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.onError((error, context) => {
    if (error instanceof HttpError) {
      context.status(error.statusCode as ContentfulStatusCode);
      return context.json({ error: error.message, code: error.code });
    }

    throw error;
  });
  app.route("/", createCatalogAdminRoutes({
    allowedOrigins: [],
    requireAdminRequestFn: authorize,
    createCatalogPackageVersionFromWorkspaceSelectionFn: createVersion,
  }));
  return app;
}

function createCatalogPackageDraft(
  input: CreateCatalogPackageDraftInput | UpdateCatalogPackageDraftInput,
): CatalogPackage {
  const timestamp = "2026-08-02T00:00:00.000Z";
  return {
    packageId,
    authorId: input.authorId,
    slug: input.slug,
    title: input.title,
    summary: input.summary,
    description: input.description,
    languageTags: input.languageTags,
    audienceLanguageTags: input.audienceLanguageTags ?? null,
    educationalSubject: input.educationalSubject,
    educationalFramework: input.educationalFramework,
    educationalLevel: input.educationalLevel,
    license: input.license,
    contentWarning: input.contentWarning,
    coverPackageMediaKey: null,
    status: "draft",
    createdAt: timestamp,
    updatedAt: timestamp,
    publishedAt: null,
    delistedAt: null,
  };
}

function createCatalogPackageInputCaptureApp(
  capture: (input: CreateCatalogPackageDraftInput | UpdateCatalogPackageDraftInput) => void,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const processPackageInput = async (
    input: CreateCatalogPackageDraftInput | UpdateCatalogPackageDraftInput,
  ): Promise<CatalogPackage> => {
    capture(input);
    return createCatalogPackageDraft(input);
  };
  app.route("/", createCatalogAdminRoutes({
    allowedOrigins: [],
    requireAdminRequestFn: async () => createAdminRequestContext(),
    createCatalogPackageDraftFn: processPackageInput,
    updateCatalogPackageDraftFn: processPackageInput,
  }));
  return app;
}

function createCatalogPackageInputValidationApp(
  processPackageInput: () => Promise<never>,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.onError((error, context) => {
    if (error instanceof HttpError) {
      context.status(error.statusCode as ContentfulStatusCode);
      return context.json({ error: error.message, code: error.code });
    }

    throw error;
  });
  app.route("/", createCatalogAdminRoutes({
    allowedOrigins: [],
    requireAdminRequestFn: async () => createAdminRequestContext(),
    createCatalogPackageDraftFn: processPackageInput,
    updateCatalogPackageDraftFn: processPackageInput,
  }));
  return app;
}

test("catalog package inputs normalize language and audience tags and preserve omitted audience input", async () => {
  const parsedInputs: Array<CreateCatalogPackageDraftInput | UpdateCatalogPackageDraftInput> = [];
  const app = createCatalogPackageInputCaptureApp((input) => {
    parsedInputs.push(input);
  });
  const sharedPackageInput = {
    authorId,
    slug: "test-package",
    title: "Test package",
    summary: "Test summary",
    description: "Test description",
    languageTags: ["EN", "ZH", "zh-Hant", "MS", "OR"],
    educationalSubject: "Statistics",
    license: "CC0-1.0",
    contentWarning: null,
  };

  const createResponse = await app.request("http://localhost/admin/catalog/packages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      packageId,
      ...sharedPackageInput,
      audienceLanguageTags: ["EN_GB", "zh_Hans", "ZH_TW", "no", "en-gb"],
      educationalFramework: "AP Statistics",
      educationalLevel: "High school",
    }),
  });
  // The draft PUT replaces the whole package, so a body without the framework and level asks for
  // neither. The subject is required and has to be sent on every request.
  const updateResponse = await app.request(
    `http://localhost/admin/catalog/packages/${packageId}/draft`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...sharedPackageInput, coverPackageMediaKey: null }),
    },
  );

  assert.equal(createResponse.status, 201);
  assert.equal(updateResponse.status, 200);
  assert.deepEqual(
    parsedInputs.map((input) => input.languageTags),
    [["en", "zh", "zh-hant", "ms", "or"], ["en", "zh", "zh-hant", "ms", "or"]],
  );
  assert.deepEqual(parsedInputs.map((input) => input.audienceLanguageTags), [
    ["en-gb", "zh", "zh-hant", "nb"],
    undefined,
  ]);
  assert.deepEqual(
    parsedInputs.map((input) => [
      input.educationalSubject,
      input.educationalFramework,
      input.educationalLevel,
    ]),
    [
      ["Statistics", "AP Statistics", "High school"],
      ["Statistics", null, null],
    ],
  );
});

test("catalog package inputs reject a missing educational subject", async () => {
  let processingCalls = 0;
  const app = createCatalogPackageInputValidationApp(async () => {
    processingCalls += 1;
    throw new Error(
      "Package input without an educational subject must be rejected before processing",
    );
  });
  const sharedPackageInput = {
    authorId,
    slug: "test-package",
    title: "Test package",
    summary: "Test summary",
    description: "Test description",
    languageTags: ["en"],
    license: "CC0-1.0",
    contentWarning: null,
  };
  const requests = [
    {
      method: "POST",
      path: "/admin/catalog/packages",
      body: { packageId, ...sharedPackageInput },
    },
    {
      method: "PUT",
      path: `/admin/catalog/packages/${packageId}/draft`,
      body: { ...sharedPackageInput, coverPackageMediaKey: null },
    },
    {
      method: "PUT",
      path: `/admin/catalog/packages/${packageId}/draft`,
      body: { ...sharedPackageInput, educationalSubject: null, coverPackageMediaKey: null },
    },
  ] as const;

  for (const request of requests) {
    const response = await app.request(`http://localhost${request.path}`, {
      method: request.method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request.body),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: "educationalSubject must be a string",
      code: null,
    });
  }
  assert.equal(processingCalls, 0);
});

test("catalog package inputs explicitly reject the removed topicTags field", async () => {
  let processingCalls = 0;
  const app = createCatalogPackageInputValidationApp(async () => {
    processingCalls += 1;
    throw new Error("Removed package input must be rejected before processing");
  });
  const sharedPackageInput = {
    authorId,
    slug: "test-package",
    title: "Test package",
    summary: "Test summary",
    description: "Test description",
    languageTags: ["en"],
    topicTags: ["legacy"],
    license: "CC0-1.0",
    contentWarning: null,
  };
  const requests = [
    {
      method: "POST",
      path: "/admin/catalog/packages",
      body: { packageId, ...sharedPackageInput },
    },
    {
      method: "PUT",
      path: `/admin/catalog/packages/${packageId}/draft`,
      body: { ...sharedPackageInput, coverPackageMediaKey: null },
    },
  ] as const;

  for (const request of requests) {
    const response = await app.request(`http://localhost${request.path}`, {
      method: request.method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request.body),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: "topicTags was removed; omit topicTags from catalog package requests.",
      code: "CATALOG_ADMIN_TOPIC_TAGS_REMOVED",
    });
  }
  assert.equal(processingCalls, 0);
});

test("catalog package inputs reject a language tag outside the supported audience locales", async () => {
  assert.deepEqual(catalogWrittenLanguageTags.filter((locale) => !/^[a-z]{2}$/.test(locale)), ["zh-hant"]);
  assert.equal(new Set(catalogWrittenLanguageTags).size, catalogWrittenLanguageTags.length);
  let processingCalls = 0;
  const app = createCatalogPackageInputValidationApp(async () => {
    processingCalls += 1;
    throw new Error("Unsupported language tag must be rejected before processing");
  });
  const sharedPackageInput = {
    authorId,
    slug: "test-package",
    title: "Test package",
    summary: "Test summary",
    description: "Test description",
    languageTags: ["en", "world history"],
    license: "CC0-1.0",
    contentWarning: null,
  };
  const requests = [
    {
      method: "POST",
      path: "/admin/catalog/packages",
      body: { packageId, ...sharedPackageInput },
    },
    {
      method: "PUT",
      path: `/admin/catalog/packages/${packageId}/draft`,
      body: { ...sharedPackageInput, coverPackageMediaKey: null },
    },
  ] as const;

  for (const request of requests) {
    const response = await app.request(`http://localhost${request.path}`, {
      method: request.method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request.body),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: "languageTags[1] must be a supported catalog audience locale. "
        + `tag=world history supported=${catalogWrittenLanguageTags.join(", ")}`,
      code: "CATALOG_INVALID_INPUT",
    });
  }
  assert.equal(processingCalls, 0);
});

function createEducationalAlignmentCorrection(
  input: CorrectCatalogPackageEducationalAlignmentInput,
  writtenVersions: ReadonlyArray<readonly [number, CatalogPackageStatus]>,
): CatalogPackageEducationalAlignmentCorrection {
  return {
    catalogPackage: createCatalogPackageDraft({
      packageId,
      authorId,
      slug: "test-package",
      title: "Test package",
      summary: "Test summary",
      description: "Test description",
      languageTags: ["en"],
      license: "CC0-1.0",
      contentWarning: null,
      ...input,
    }),
    packageVersions: writtenVersions.map(([versionNumber, status]) => ({
      ...createCatalogPackageVersion(legacyWorkspaceId),
      versionNumber,
      status,
      ...input,
    })),
  };
}

function createCatalogAlignmentCorrectionApp(
  correct: (
    receivedPackageId: string,
    input: CorrectCatalogPackageEducationalAlignmentInput,
  ) => Promise<CatalogPackageEducationalAlignmentCorrection>,
  refresh: () => void,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (context, next) => {
    context.set("requestId", "request-1");
    await next();
  });
  app.onError((error, context) => {
    if (error instanceof HttpError) {
      context.status(error.statusCode as ContentfulStatusCode);
      return context.json({ error: error.message, code: error.code });
    }

    throw error;
  });
  app.route("/", createCatalogAdminRoutes({
    allowedOrigins: [],
    requireAdminRequestFn: async () => createAdminRequestContext(),
    correctCatalogPackageEducationalAlignmentFn: correct,
    refreshPublicCatalogDumpFn: async () => {
      refresh();
    },
  }));
  return app;
}

test("PUT catalog educational alignment corrects published versions and refreshes the artifact", async () => {
  const correctedInputs: Array<CorrectCatalogPackageEducationalAlignmentInput> = [];
  // Only the first call writes a published version row. The second is a replay that found every
  // row already correct and wrote nothing, and the third reached an in-flight draft alone; neither
  // changes what the public artifact projects, so neither queues a rebuild.
  const writtenVersionsByCall: ReadonlyArray<ReadonlyArray<readonly [number, CatalogPackageStatus]>> = [
    [[1, "published"], [2, "published"]],
    [],
    [[3, "draft"]],
  ];
  let refreshCalls = 0;
  const app = createCatalogAlignmentCorrectionApp(
    async (receivedPackageId, input) => {
      assert.equal(receivedPackageId, packageId);
      const writtenVersions = writtenVersionsByCall[correctedInputs.length] ?? [];
      correctedInputs.push(input);
      return createEducationalAlignmentCorrection(input, writtenVersions);
    },
    () => {
      refreshCalls += 1;
    },
  );
  const requestBodies = [
    {
      educationalSubject: "Estadística",
      educationalFramework: "College Board Advanced Placement",
      educationalLevel: "Bachillerato",
    },
    { educationalSubject: "Estadística", educationalFramework: null, educationalLevel: null },
    { educationalSubject: "Estadística", educationalFramework: null, educationalLevel: null },
  ] as const;

  const responses: Array<Response> = [];
  for (const body of requestBodies) {
    responses.push(await app.request(
      `http://localhost/admin/catalog/packages/${packageId}/educational-alignment`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    ));
  }

  assert.deepEqual(responses.map((response) => response.status), [200, 200, 200]);
  assert.deepEqual(correctedInputs, [...requestBodies]);
  assert.equal(refreshCalls, 1);
  const replayPayload = await responses[1]?.json() as CatalogPackageEducationalAlignmentCorrection;
  assert.equal(replayPayload.catalogPackage.educationalSubject, "Estadística");
  assert.deepEqual(replayPayload.packageVersions, []);
  const payload = await responses[0]?.json() as CatalogPackageEducationalAlignmentCorrection;
  assert.equal(payload.catalogPackage.educationalSubject, "Estadística");
  assert.deepEqual(
    payload.packageVersions.map((packageVersion) => [
      packageVersion.versionNumber,
      packageVersion.educationalFramework,
    ]),
    [[1, "College Board Advanced Placement"], [2, "College Board Advanced Placement"]],
  );
});

test("PUT catalog educational alignment requires every value and never trims one", async () => {
  const correctedInputs: Array<CorrectCatalogPackageEducationalAlignmentInput> = [];
  const app = createCatalogAlignmentCorrectionApp(
    async (_receivedPackageId, input) => {
      correctedInputs.push(input);
      return createEducationalAlignmentCorrection(input, [[1, "published"]]);
    },
    () => {},
  );
  const requests = [
    { educationalFramework: null, educationalLevel: null },
    { educationalSubject: null, educationalFramework: null, educationalLevel: null },
    {
      educationalSubject: "Estadística",
      educationalLevel: null,
    },
  ] as const;

  for (const body of requests) {
    const response = await app.request(
      `http://localhost/admin/catalog/packages/${packageId}/educational-alignment`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    assert.equal(response.status, 400);
  }
  assert.equal(correctedInputs.length, 0);

  // A padded value reaches the authoring screen exactly as written; that screen is what rejects it,
  // so trimming it here would hide the input it exists to refuse.
  const paddedResponse = await app.request(
    `http://localhost/admin/catalog/packages/${packageId}/educational-alignment`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        educationalSubject: "  Estadística  ",
        educationalFramework: null,
        educationalLevel: null,
      }),
    },
  );
  assert.equal(paddedResponse.status, 200);
  assert.deepEqual(correctedInputs.map((input) => input.educationalSubject), ["  Estadística  "]);
});

test("POST catalog version from workspace normalizes a legacy PostgreSQL workspace ID", async () => {
  let authorizationChecks = 0;
  let processingCalls = 0;
  const app = createCatalogAdminTestApp(
    async (receivedPackageId, input, adminUserId, adminEmail) => {
      processingCalls += 1;
      assert.equal(receivedPackageId, packageId);
      assert.deepEqual(input, {
        packageVersionId,
        workspaceId: legacyWorkspaceId,
        cardIds: [cardId],
      });
      assert.equal(adminUserId, "admin-user-1");
      assert.equal(adminEmail, "admin@example.com");
      return createCatalogPackageVersion(input.workspaceId);
    },
    async () => {
      authorizationChecks += 1;
      return createAdminRequestContext();
    },
  );

  const response = await app.request(
    `http://localhost/admin/catalog/packages/${packageId}/versions/from-workspace`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packageVersionId,
        workspaceId: ` \n${legacyWorkspaceId.toUpperCase()}\t`,
        cardIds: [cardId],
      }),
    },
  );

  assert.equal(response.status, 201);
  assert.equal(authorizationChecks, 1);
  assert.equal(processingCalls, 1);
  const payload = await response.json() as Readonly<{
    packageVersion: CatalogPackageVersion;
  }>;
  assert.equal(payload.packageVersion.sourceWorkspaceId, legacyWorkspaceId);
});

test("POST catalog version from workspace preserves malformed workspace errors", async () => {
  let authorizationChecks = 0;
  let processingCalls = 0;
  const app = createCatalogAdminTestApp(
    async () => {
      processingCalls += 1;
      return createCatalogPackageVersion(legacyWorkspaceId);
    },
    async () => {
      authorizationChecks += 1;
      return createAdminRequestContext();
    },
  );

  const response = await app.request(
    `http://localhost/admin/catalog/packages/${packageId}/versions/from-workspace`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packageVersionId,
        workspaceId: "not-a-uuid",
        cardIds: [cardId],
      }),
    },
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "workspaceId must be a UUID",
    code: null,
  });
  assert.equal(authorizationChecks, 1);
  assert.equal(processingCalls, 0);
});

function createCatalogImageResult(
  packageMediaKey: string,
  altText: string | null,
  credit: string | null,
  license: string | null,
): CatalogPackageImageIngestionResult {
  const timestamp = "2026-08-11T00:00:00.000Z";
  const mediaAsset: CatalogPackageMediaAsset = {
    packageMediaAssetId: "44444444-4444-4444-8444-444444444444",
    packageId,
    packageVersionId: null,
    packageMediaKey,
    mediaBlobId: "55555555-5555-4555-8555-555555555555",
    altText,
    credit,
    license,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  return { mediaAsset, applied: true, mimeType: "image/jpeg", sizeBytes: 3 };
}

function createCatalogCollectionCoverResult(): CatalogCollectionCoverImageIngestionResult {
  const collectionCover: CatalogCollectionCover = {
    collectionId,
    coverMediaBlobId: "77777777-7777-4777-8777-777777777777",
    updatedAt: "2026-08-11T00:00:00.000Z",
  };
  return {
    collectionCover,
    applied: true,
    mimeType: "image/jpeg",
    sizeBytes: 3,
  };
}

function createCatalogImageTestApp(
  authorize: () => Promise<AdminRequestContext>,
  ingestCard: (input: CatalogPackageCardImageIngestionInput) => Promise<CatalogPackageImageIngestionResult>,
  replacePackageCover: (input: CatalogPackageCoverImageIngestionInput) => Promise<CatalogPackageImageIngestionResult>,
  replaceCollectionCover: (receivedCollectionId: string, imageBytes: Buffer) => Promise<CatalogCollectionCoverImageIngestionResult>,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (context, next) => {
    context.set("requestId", "request-1");
    context.set("clientAppVersion", null);
    context.set("clientPlatform", null);
    await next();
  });
  app.onError((error, context) => {
    if (error instanceof HttpError) {
      context.status(error.statusCode as ContentfulStatusCode);
      return context.json({ error: error.message, code: error.code });
    }
    throw error;
  });
  app.route("/", createCatalogAdminImageIngestionRoutes({
    allowedOrigins: [],
    requireAdminRequestFn: authorize,
    ingestCatalogPackageCardImageFn: ingestCard,
    replaceCatalogPackageCoverImageFn: replacePackageCover,
    replaceCatalogCollectionCoverImageFn: async (input) => replaceCollectionCover(
      input.collectionId,
      input.imageBytes,
    ),
    refreshPublicCatalogDumpFn: async () => {},
  }));
  return app;
}

test("catalog image routes authorize before validating raw bodies", async () => {
  let processingCalls = 0;
  const app = createCatalogImageTestApp(
    async () => {
      throw new HttpError(403, "Admin access required.", "ADMIN_ACCESS_REQUIRED");
    },
    async () => {
      processingCalls += 1;
      return createCatalogImageResult("diagram", null, null, null);
    },
    async () => {
      processingCalls += 1;
      return createCatalogImageResult("cover", null, null, null);
    },
    async () => {
      processingCalls += 1;
      return createCatalogCollectionCoverResult();
    },
  );

  for (const [path, method] of [
    [`/admin/catalog/packages/${packageId}/media-assets/images`, "POST"],
    [`/admin/catalog/collections/${collectionId}/cover`, "PUT"],
  ] as const) {
    const response = await app.request(
      `http://localhost${path}`,
      { method, body: "not-an-image" },
    );
    assert.equal(response.status, 403);
  }
  assert.equal(processingCalls, 0);
});

test("catalog image routes validate raw input and never expose media blob IDs", async () => {
  let cardCalls = 0;
  const cardInputs: Array<CatalogPackageCardImageIngestionInput> = [];
  const coverInputs: Array<CatalogPackageCoverImageIngestionInput> = [];
  let collectionCalls = 0;
  const app = createCatalogImageTestApp(
    async () => createAdminRequestContext(),
    async (input) => {
      cardCalls += 1;
      cardInputs.push(input);
      assert.equal(input.packageMediaKey, "diagram");
      assert.deepEqual(input.imageBytes, Buffer.from([1, 2, 3]));
      return createCatalogImageResult(
        input.packageMediaKey,
        input.altText,
        input.credit,
        input.license,
      );
    },
    async (input) => {
      coverInputs.push(input);
      assert.equal(input.packageId, packageId);
      assert.deepEqual(input.imageBytes, Buffer.from([1, 2, 3]));
      return createCatalogImageResult(
        "cover",
        input.altText,
        input.credit,
        input.license,
      );
    },
    async (receivedCollectionId, imageBytes) => {
      collectionCalls += 1;
      assert.equal(receivedCollectionId, collectionId);
      assert.deepEqual(imageBytes, Buffer.from([1, 2, 3]));
      return createCatalogCollectionCoverResult();
    },
  );
  const invalidResponse = await app.request(
    `http://localhost/admin/catalog/packages/${packageId}/media-assets/images`,
    {
      method: "POST",
      headers: { "Content-Type": "text/plain", "x-package-media-key": "diagram" },
      body: "invalid",
    },
  );
  assert.equal(invalidResponse.status, 415);
  assert.equal(cardCalls, 0);

  for (const [path, method, extraHeaders] of [
    [`media-assets/images`, "POST", { "x-package-media-key": " Diagram " }],
    ["cover", "PUT", {}],
  ] as const) {
    const response = await app.request(
      `http://localhost/admin/catalog/packages/${packageId}/${path}`,
      {
        method,
        headers: { "Content-Type": "image/png", ...extraHeaders },
        body: Buffer.from([1, 2, 3]),
      },
    );
    const payload = await response.json() as Readonly<{ mediaAsset: Readonly<Record<string, unknown>> }>;
    assert.equal(response.status, method === "POST" ? 201 : 200);
    assert.equal("mediaBlobId" in payload.mediaAsset, false);
  }
  assert.deepEqual(
    cardInputs.map((input) => ({
      altText: input.altText,
      credit: input.credit,
      license: input.license,
    })),
    [{ altText: null, credit: null, license: null }],
  );
  assert.deepEqual(
    coverInputs.map((input) => ({
      altText: input.altText,
      credit: input.credit,
      license: input.license,
    })),
    [{ altText: null, credit: null, license: null }],
  );

  const coverMetadata = {
    altText: "Ciudadanía española — niñas estudiando",
    credit: "© María Núñez",
    license: "CC BY 4.0",
  };
  const cardMetadataResponse = await app.request(
    `http://localhost/admin/catalog/packages/${packageId}/media-assets/images?${new URLSearchParams(coverMetadata)}`,
    {
      method: "POST",
      headers: { "Content-Type": "image/png", "x-package-media-key": "diagram" },
      body: Buffer.from([1, 2, 3]),
    },
  );
  const cardMetadataPayload = await cardMetadataResponse.json() as Readonly<{
    mediaAsset: Readonly<Record<string, unknown>>;
  }>;
  assert.equal(cardMetadataResponse.status, 201);
  assert.equal(cardMetadataPayload.mediaAsset.altText, coverMetadata.altText);
  assert.equal(cardMetadataPayload.mediaAsset.credit, coverMetadata.credit);
  assert.equal(cardMetadataPayload.mediaAsset.license, coverMetadata.license);
  assert.deepEqual(
    cardInputs.slice(1).map((input) => ({
      altText: input.altText,
      credit: input.credit,
      license: input.license,
    })),
    [coverMetadata],
  );

  const metadataResponse = await app.request(
    `http://localhost/admin/catalog/packages/${packageId}/cover?${new URLSearchParams(coverMetadata)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      body: Buffer.from([1, 2, 3]),
    },
  );
  const metadataPayload = await metadataResponse.json() as Readonly<{
    mediaAsset: Readonly<Record<string, unknown>>;
  }>;
  assert.equal(metadataResponse.status, 200);
  assert.equal("mediaBlobId" in metadataPayload.mediaAsset, false);
  assert.equal(metadataPayload.mediaAsset.altText, coverMetadata.altText);
  assert.equal(metadataPayload.mediaAsset.credit, coverMetadata.credit);
  assert.equal(metadataPayload.mediaAsset.license, coverMetadata.license);
  assert.deepEqual(
    coverInputs.slice(1).map((input) => ({
      altText: input.altText,
      credit: input.credit,
      license: input.license,
    })),
    [coverMetadata],
  );

  const collectionResponse = await app.request(
    `http://localhost/admin/catalog/collections/${collectionId}/cover`,
    {
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      body: Buffer.from([1, 2, 3]),
    },
  );
  const collectionPayload = await collectionResponse.json() as Readonly<{
    collectionCover: Readonly<Record<string, unknown>>;
  }>;
  assert.equal(collectionResponse.status, 200);
  assert.equal("coverMediaBlobId" in collectionPayload.collectionCover, false);
  assert.equal(cardCalls, 2);
  assert.equal(collectionCalls, 1);
});

test("catalog image routes normalize ingestion deadline errors", async () => {
  for (const error of [
    Object.assign(new Error("database deadline"), { code: "55P03" }),
    Object.assign(new Error("database deadline"), { code: "57014" }),
    new HttpError(503, "catalog deadline", "CATALOG_IMAGE_INGESTION_DEADLINE_INVALID"),
  ]) {
    const app = createCatalogImageTestApp(
      async () => createAdminRequestContext(),
      async () => {
        throw error;
      },
      async () => createCatalogImageResult("cover", null, null, null),
      async () => createCatalogCollectionCoverResult(),
    );
    const response = await app.request(
      `http://localhost/admin/catalog/packages/${packageId}/media-assets/images`,
      {
        method: "POST",
        headers: { "Content-Type": "image/png", "x-package-media-key": "diagram" },
        body: Buffer.from([1, 2, 3]),
      },
    );
    assert.equal(response.status, 503);
    assert.equal(
      (await response.json() as Readonly<{ code: string }>).code,
      "MEDIA_ASSET_INGESTION_DEADLINE_EXCEEDED",
    );
  }
});
