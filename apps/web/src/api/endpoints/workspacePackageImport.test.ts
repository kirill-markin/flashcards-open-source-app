// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import "./endpointsTestSupport";
import type {
  Card,
  MediaAsset,
  WorkspacePackageImportConfirmOptions,
  WorkspacePackageImportConfirmResponse,
  WorkspacePackageImportPreviewResponse,
} from "../../types";
import { clearWebSyncCache } from "../../localDb/cache";
import { putCloudSettings } from "../../localDb/sync/cloudSettings";
import {
  assertWorkspacePackageImportCurrent,
  captureWorkspacePackageImport,
  prepareWorkspacePackageConfirmation,
} from "../../localDb/sync/workspacePackageConfirmation";
import { createJsonResponse, createSessionResponse } from "../ApiTestSupport";
import { primeSessionCsrfToken } from "../transport/transport";
import {
  confirmWorkspacePackageImport,
  previewWorkspacePackageImport,
} from "./workspacePackageImport";

const cardFixture: Card = {
  cardId: "card-1",
  frontText: "Question",
  backText: "Answer",
  cardType: "basic",
  status: "active",
  metadata: {
    version: 1,
    source: {
      label: "Shared deck",
      author: "Author",
      comment: null,
      createdAt: "2026-04-01T09:00:00.000Z",
      importedAt: "2026-04-10T09:00:00.000Z",
      importId: "import-1",
    },
  },
  tags: ["shared"],
  dueAt: null,
  createdAt: "2026-04-01T09:00:00.000Z",
  reps: 0,
  lapses: 0,
  fsrsCardState: "new",
  fsrsStepIndex: null,
  fsrsStability: null,
  fsrsDifficulty: null,
  fsrsLastReviewedAt: null,
  fsrsScheduledDays: null,
  clientUpdatedAt: "2026-04-10T09:00:00.000Z",
  lastModifiedByReplicaId: "replica-1",
  lastOperationId: "import-1:card:0",
  updatedAt: "2026-04-10T09:00:00.000Z",
  deletedAt: null,
};

const mediaAssetFixture: MediaAsset = {
  mediaAssetId: "media-asset-1",
  workspaceId: "workspace-1",
  mimeType: "image/png",
  sizeBytes: 128,
  sha256: "sha256-1",
  sourceUrl: null,
  createdAt: "2026-04-10T09:00:00.000Z",
  clientUpdatedAt: "2026-04-10T09:00:00.000Z",
  lastModifiedByReplicaId: "replica-1",
  lastOperationId: "import-1:media:0",
  updatedAt: "2026-04-10T09:00:00.000Z",
  deletedAt: null,
};

const previewResponse: WorkspacePackageImportPreviewResponse = {
  sourceKind: "zip",
  packageMetadata: {
    label: "Shared deck",
    author: "Author",
    comment: null,
    createdAt: "2026-04-01T09:00:00.000Z",
    sourceUrl: null,
  },
  cardCount: 1,
  tagCounts: [
    { tag: "shared", cardsCount: 1 },
  ],
  referencedMediaCount: 1,
  packageMediaFileCount: 1,
  warnings: [],
  defaultOptions: {
    addImportTag: true,
    suggestedImportTag: "imported-2026-04-10",
    keptTags: ["shared"],
    removedTags: [],
  },
};

const confirmOptions: WorkspacePackageImportConfirmOptions = {
  addImportTag: true,
  importTag: "imported-2026-04-10",
  removeTags: [],
  importedAt: "2026-04-10T09:00:00.000Z",
  importId: "import-1",
  clientUpdatedAt: "2026-04-10T09:00:00.000Z",
  lastModifiedByReplicaId: "replica-1",
  operationIdPrefix: "import-1",
};

const confirmResponse: WorkspacePackageImportConfirmResponse = {
  cards: [cardFixture],
  importedMediaAssets: [
    {
      portablePath: "media/example.png",
      mediaAsset: mediaAssetFixture,
      applied: true,
    },
  ],
  summary: {
    cardCount: 1,
    cardBatchCount: 1,
    referencedMediaCount: 1,
    importedMediaAssetCount: 1,
    appliedMediaAssetCount: 1,
    keptTagCount: 1,
    removedTagCount: 0,
    importTag: "imported-2026-04-10",
  },
};

describe("workspace package import API endpoints", () => {
  it("sends raw ZIP bytes for import preview and parses preview JSON", async () => {
    primeSessionCsrfToken("csrf-token-1");
    const zipBlob = new Blob([new Uint8Array([80, 75, 3, 4])], { type: "application/zip" });
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createJsonResponse(previewResponse));
    vi.stubGlobal("fetch", fetchMock);

    await expect(previewWorkspacePackageImport("workspace-1", zipBlob)).resolves.toEqual(previewResponse);

    const requestInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:8080/v1/workspaces/workspace-1/packages/import/preview");
    expect(requestInit?.method).toBe("POST");
    expect(requestInit?.body).toBe(zipBlob);
    expect(requestInit?.headers).toBeInstanceOf(Headers);
    if (!(requestInit?.headers instanceof Headers)) {
      throw new Error("Expected request headers");
    }

    expect(requestInit.headers.get("Content-Type")).toBe("application/zip");
  });

  it("sends ZIP file and JSON options as multipart form data for import confirm", async () => {
    primeSessionCsrfToken("csrf-token-1");
    const zipFile = new File([new Uint8Array([80, 75, 3, 4])], "workspace-package.zip", { type: "application/zip" });
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createJsonResponse(confirmResponse));
    vi.stubGlobal("fetch", fetchMock);

    await expect(confirmWorkspacePackageImport("workspace-1", zipFile, confirmOptions)).resolves.toEqual(confirmResponse);

    const requestInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:8080/v1/workspaces/workspace-1/packages/import");
    expect(requestInit?.method).toBe("POST");
    expect(requestInit?.body).toBeInstanceOf(FormData);
    expect(requestInit?.headers).toBeInstanceOf(Headers);
    if (!(requestInit?.body instanceof FormData)) {
      throw new Error("Expected FormData request body");
    }
    if (!(requestInit.headers instanceof Headers)) {
      throw new Error("Expected request headers");
    }

    expect(requestInit.body.get("file")).toBe(zipFile);
    expect(requestInit.body.get("options")).toBe(JSON.stringify(confirmOptions));
    expect(requestInit.headers.get("Content-Type")).toBeNull();
  });

  it.each([
    { rebuild: "before", beforeRecovery: true },
    { rebuild: "during", beforeRecovery: false },
  ])("rejects a stale import when its cache is rebuilt $rebuild shared CSRF recovery", async ({ beforeRecovery }) => {
    const owner = { userId: "user-1", installationId: "00000000-0000-4000-8000-000000000001" };
    const workspaceId = "workspace-1";
    const settings = {
      installationId: owner.installationId,
      cloudState: "linked" as const,
      linkedUserId: owner.userId,
      linkedWorkspaceId: workspaceId,
      linkedEmail: null,
      onboardingCompleted: true,
      updatedAt: confirmOptions.importedAt,
    };
    const file = new File([new Uint8Array([80, 75, 3, 4])], "same.zip", { type: "application/zip" });
    const signal = new AbortController().signal;
    const firstPostStarted = Promise.withResolvers<void>();
    const releaseFirstPost = Promise.withResolvers<Response>();
    const recoveryStarted = Promise.withResolvers<void>();
    const releaseRecovery = Promise.withResolvers<Response>();
    const previewRefusalRead = Promise.withResolvers<void>();
    const csrfRefusal = () => new Response(JSON.stringify({
      error: "Invalid X-CSRF-Token header",
      code: "SESSION_CSRF_TOKEN_INVALID",
    }), { status: 403, headers: { "Content-Type": "application/json" } });
    const previewRefusal = csrfRefusal();
    const previewRefusalCopy = previewRefusal.clone();
    const readRefusalBody = previewRefusalCopy.text.bind(previewRefusalCopy);
    vi.spyOn(previewRefusal, "clone").mockReturnValue(previewRefusalCopy);
    vi.spyOn(previewRefusalCopy, "text").mockImplementation(async () => {
      const body = await readRefusalBody();
      // The next turn runs after the preview has joined the shared recovery.
      setTimeout(() => previewRefusalRead.resolve(), 0);
      return body;
    });
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse(null))
      .mockImplementationOnce(() => {
        firstPostStarted.resolve();
        return releaseFirstPost.promise;
      })
      .mockImplementationOnce(() => {
        recoveryStarted.resolve();
        return releaseRecovery.promise;
      })
      .mockResolvedValueOnce(createJsonResponse(confirmResponse))
      .mockResolvedValueOnce(previewRefusal)
      .mockResolvedValueOnce(createJsonResponse(previewResponse));
    vi.stubGlobal("fetch", fetchMock);
    await clearWebSyncCache();
    await putCloudSettings(settings);

    const oldDraft = await captureWorkspacePackageImport(owner, workspaceId, file, null);
    const oldRequest = await prepareWorkspacePackageConfirmation(oldDraft, confirmOptions, "explicit", signal);
    const stale = confirmWorkspacePackageImport(workspaceId, file, oldRequest.options, {
      userId: owner.userId, signal, beforeSend: () => assertWorkspacePackageImportCurrent(oldDraft),
    });
    const rebuildCache = async (): Promise<void> => {
      await clearWebSyncCache();
      await putCloudSettings(settings);
    };
    try {
      await firstPostStarted.promise;
      if (beforeRecovery) await rebuildCache();
      releaseFirstPost.resolve(csrfRefusal());
      await recoveryStarted.promise;
      if (!beforeRecovery) await rebuildCache();
      const freshDraft = await captureWorkspacePackageImport(owner, workspaceId, file, null);
      const freshRequest = await prepareWorkspacePackageConfirmation(freshDraft, confirmOptions, "explicit", signal);
      expect(freshRequest.options.importId).not.toBe(oldRequest.options.importId);

      await expect(confirmWorkspacePackageImport(workspaceId, file, freshRequest.options, {
        userId: owner.userId, signal, beforeSend: () => assertWorkspacePackageImportCurrent(freshDraft),
      })).resolves.toEqual(confirmResponse);

      const preview = previewWorkspacePackageImport(workspaceId, file);
      await previewRefusalRead.promise;
      releaseRecovery.resolve(createSessionResponse({ csrfToken: "csrf-token-2" }));
      await expect(stale).rejects.toThrow("Local sync cache changed");
      await expect(preview).resolves.toEqual(previewResponse);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/me"))).toHaveLength(2);
      const posts = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/packages/import"));
      expect(posts).toHaveLength(2);
      expect(((posts[0][1] as RequestInit).body as FormData).get("options")).toBe(JSON.stringify(oldRequest.options));
      expect(((posts[1][1] as RequestInit).body as FormData).get("options")).toBe(JSON.stringify(freshRequest.options));
    } finally {
      releaseFirstPost.resolve(csrfRefusal());
      releaseRecovery.resolve(createSessionResponse({ csrfToken: "csrf-token-2" }));
      await stale.catch(() => undefined);
      await clearWebSyncCache();
    }
  });
});
