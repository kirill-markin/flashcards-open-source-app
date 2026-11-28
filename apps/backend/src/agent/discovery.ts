import {
  getPublicAgentDocs,
  getPublicApiBaseUrl,
  getPublicLegalLinks,
  type PublicAgentDocs,
} from "../shared/publicUrls";
import {
  GUIDE_TOPIC_DESCRIPTIONS,
  GUIDE_TOPICS,
  type GuideTopic,
} from "../aiTools/toolContract/sqlToolContract";
import { ankiExportContentType, ankiExportFileName, ankiExportMaxInlineBytes } from "../workspacePackages/export/anki/contract";
import { maximumImageIngestionOriginalBytes } from "../mediaAssets/validators";
import {
  workspacePackageImportConfirmRouteMaxZipBytes,
  workspacePackageImportPreviewRouteMaxZipBytes,
} from "../routes/workspacePackages/importContract";
import type { WorkspacePackageExportRouteInput } from "../routes/workspacePackages/export";
import { getAuthConfig } from "../auth/config";
import { isStandaloneDeployment } from "../deployment/standalone";
import { getConfiguredPrimaryMcpHost, getConfiguredStandaloneAuthOrigin } from "../mcp/config";
import { getMcpProtectedResourceMetadataUrl, getMcpResourceUrl } from "../mcp/hosts";

type AgentDiscoveryEnvelope = Readonly<{
  ok: true;
  data: Readonly<{
    service: Readonly<{
      name: string;
      version: "v1";
      description: string;
    }>;
    authentication: Readonly<{
      type: "email_otp_then_api_key";
      sendCodeUrl: string;
      verifyCodeUrl: string;
    }>;
    capabilitiesBeforeLogin: ReadonlyArray<string>;
    capabilitiesAfterLogin: ReadonlyArray<string>;
    authBaseUrl: string;
    apiBaseUrl: string;
    surface: Readonly<{
      accountUrl: string;
      workspacesUrl: string;
      sqlQueryUrl: string;
      sqlExecuteUrl: string;
      guideUrlTemplate: string;
      usageLimitsUrl: string;
      nextReviewCardUrl: string;
      revealAnswerUrl: string;
      submitReviewUrl: string;
      mediaAssetImageIngestionUrlTemplate: string;
      mediaAssetUploadSessionCreateUrlTemplate: string;
      mediaAssetUploadSessionPartsUrlTemplate: string;
      mediaAssetUploadSessionCompleteUrlTemplate: string;
      mediaAssetUploadSessionAbortUrlTemplate: string;
      mediaAssetMetadataUrlTemplate: string;
      mediaAssetDownloadUrlTemplate: string;
      workspacePackageExportPreviewUrlTemplate: string;
      workspacePackageExportUrlTemplate: string;
      workspacePackageExportAnkiUrlTemplate: string;
      workspacePackageImportPreviewUrlTemplate: string;
      workspacePackageImportUrlTemplate: string;
      catalogSnapshotUrl?: string;
      catalogPackagesUrl?: string;
      catalogPackageDetailUrlTemplate?: string;
      catalogPackageVersionUrlTemplate?: string;
      catalogPackageVersionCardsUrlTemplate?: string;
      catalogPackageMediaDownloadUrlTemplate?: string;
      catalogPackageMediaDownloadTemplate?: string;
      catalogPackageInstallPreviewUrlTemplate?: string;
      catalogPackageInstallUrlTemplate?: string;
    }>;
    workspacePackageExportRequestExample: WorkspacePackageExportRouteInput;
    mcp: Readonly<{
      url: string;
      description: string;
      authorization: Readonly<{
        type: "oauth2";
        authorizationServer: string;
        authorizationServerMetadataUrl: string;
        protectedResourceMetadataUrl: string;
      }>;
      apiKeyBearer: Readonly<{
        type: "api_key";
        header: "Authorization";
        scheme: "Bearer";
        description: string;
      }>;
    }>;
  }>;
  links: Readonly<{
    websiteUrl: string;
    privacyUrl: string;
    termsUrl: string;
    supportUrl: string;
    docsUrl: string;
  }>;
  instructions: string;
  docs: Readonly<PublicAgentDocs & {
    docsUrl: string;
  }>;
}>;

type GuestAgentDiscoveryEnvelope = Omit<AgentDiscoveryEnvelope, "data"> & Readonly<{
  data: Pick<AgentDiscoveryEnvelope["data"], "service" | "capabilitiesBeforeLogin" | "capabilitiesAfterLogin" | "authBaseUrl" | "apiBaseUrl"> & Readonly<{
    authentication: Readonly<{ type: "unavailable" }>;
    surface: Readonly<Record<string, never>>;
    workspacePackageExportRequestExample?: never;
    mcp: null;
  }>;
}>;

function stripTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function toRequestOrigin(requestUrl: string): string {
  const url = new URL(requestUrl);
  return `${url.protocol}//${url.host}`;
}

function buildAuthBaseUrl(requestUrl: string): string {
  const configuredBaseUrl = process.env.PUBLIC_AUTH_BASE_URL;
  if (configuredBaseUrl !== undefined && configuredBaseUrl !== "") {
    return stripTrailingSlash(configuredBaseUrl);
  }

  const origin = toRequestOrigin(requestUrl);
  const host = new URL(requestUrl).host;
  if (host === "localhost:8080" || host === "127.0.0.1:8080") {
    return "http://localhost:8081";
  }

  return stripTrailingSlash(origin.replace("//api.", "//auth."));
}

function buildHostedMcpBaseUrl(requestUrl: string): string {
  const configuredBaseUrl = process.env.PUBLIC_MCP_BASE_URL;
  if (configuredBaseUrl !== undefined && configuredBaseUrl !== "") {
    return stripTrailingSlash(configuredBaseUrl);
  }

  const origin = toRequestOrigin(requestUrl);
  const host = new URL(requestUrl).host;
  if (host === "localhost:8080" || host === "127.0.0.1:8080") {
    return "http://localhost:8082";
  }

  return stripTrailingSlash(origin.replace("//api.", "//mcp."));
}

function buildMcpDiscoveryUrls(requestUrl: string): Readonly<{ url: string; protectedResourceMetadataUrl: string }> {
  if (isStandaloneDeployment()) {
    const host = getConfiguredPrimaryMcpHost();
    return { url: getMcpResourceUrl(host), protectedResourceMetadataUrl: getMcpProtectedResourceMetadataUrl(host) };
  }

  const baseUrl = buildHostedMcpBaseUrl(requestUrl);
  return { url: `${baseUrl}/mcp`, protectedResourceMetadataUrl: `${baseUrl}/.well-known/oauth-protected-resource` };
}

/**
 * Rendered from `GUIDE_TOPIC_DESCRIPTIONS` rather than written out, so discovery cannot advertise a
 * topic that `GET /agent/guide/{topic}` rejects: adding, removing, or renaming a topic is a type
 * error at that map instead of stale prose here.
 */
const guideTopicClause = GUIDE_TOPICS.map(
  (topic) => `${topic} for ${GUIDE_TOPIC_DESCRIPTIONS[topic]}`,
).join("; ");

/** Typed so a rename of this one topic is a type error here too, not a stale name in the prose. */
const sqlDialectTopic: GuideTopic = "sql_dialect";

export function createAgentDiscoveryEnvelope(requestUrl: string): AgentDiscoveryEnvelope | GuestAgentDiscoveryEnvelope {
  const standalone = isStandaloneDeployment();
  const authBaseUrl = standalone ? getConfiguredStandaloneAuthOrigin() : buildAuthBaseUrl(requestUrl);
  const apiBaseUrl = getPublicApiBaseUrl(requestUrl);
  const links = getPublicLegalLinks(standalone ? apiBaseUrl : requestUrl);
  const docs = { ...getPublicAgentDocs(requestUrl), docsUrl: links.docsUrl };
  const service = { name: "flashcards-open-source-app", version: "v1" as const };
  if (standalone && getAuthConfig().mode === "guest") {
    return {
      ok: true,
      data: {
        service: { ...service, description: "Offline-first flashcards service in guest-only mode." },
        authentication: { type: "unavailable" },
        capabilitiesBeforeLogin: [],
        capabilitiesAfterLogin: [],
        authBaseUrl,
        apiBaseUrl,
        surface: {},
        mcp: null,
      },
      links,
      instructions: "This server is in guest-only mode. Continue as a guest in the app.",
      docs,
    };
  }

  const mcpUrls = buildMcpDiscoveryUrls(requestUrl);
  const guideUrlTemplate = `${apiBaseUrl}/agent/guide/{topic}`;
  const mediaAssetImageIngestionUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/media-assets/images`;
  const mediaAssetUploadSessionCreateUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/media-assets/upload-sessions`;
  const mediaAssetUploadSessionPartsUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/media-assets/upload-sessions/{sessionId}/parts`;
  const mediaAssetUploadSessionCompleteUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/media-assets/upload-sessions/{sessionId}/complete`;
  const mediaAssetUploadSessionAbortUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/media-assets/upload-sessions/{sessionId}/abort`;
  const mediaAssetMetadataUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/media-assets/{mediaAssetId}`;
  const mediaAssetDownloadUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/media-assets/{mediaAssetId}/download-url`;
  const workspacePackageExportPreviewUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/packages/export/preview`;
  const workspacePackageExportUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/packages/export`;
  const workspacePackageExportAnkiUrlTemplate = `${workspacePackageExportUrlTemplate}/anki`;
  const workspacePackageImportPreviewUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/packages/import/preview`;
  const workspacePackageImportUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/packages/import`;
  const catalogSnapshotUrl = `${apiBaseUrl}/catalog`;
  const catalogPackagesUrl = `${apiBaseUrl}/catalog/packages`;
  const catalogPackageDetailUrlTemplate = `${apiBaseUrl}/catalog/packages/{packageSlug}`;
  const catalogPackageVersionUrlTemplate = `${apiBaseUrl}/catalog/package-versions/{packageVersionId}`;
  const catalogPackageVersionCardsUrlTemplate = `${apiBaseUrl}/catalog/package-versions/{packageVersionId}/cards`;
  const catalogPackageMediaDownloadUrlTemplate = `${apiBaseUrl}/catalog/package-versions/{packageVersionId}/media-assets/{packageMediaKey}/download-url`;
  const catalogPackageMediaDownloadTemplate = `${apiBaseUrl}/catalog/package-versions/{packageVersionId}/media-assets/{packageMediaKey}/download`;
  const catalogPackageInstallPreviewUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/catalog/package-versions/{packageVersionId}/install/preview`;
  const catalogPackageInstallUrlTemplate = `${apiBaseUrl}/workspaces/{workspaceId}/catalog/package-versions/{packageVersionId}/install`;

  const catalogReadInstructions = standalone ? "" :
    `Public catalog reads do not require authentication: use GET ${catalogSnapshotUrl} for the complete normalized snapshot, which answers 302 with a Location header naming the current immutable snapshot artifact on the CDN instead of returning the snapshot body itself, so follow the redirect (a plain curl needs -L), GET ${catalogPackagesUrl} to list or search published packages, GET ${catalogPackageDetailUrlTemplate} for package detail, GET ${catalogPackageVersionUrlTemplate} for one published package version, GET ${catalogPackageVersionCardsUrlTemplate} for card previews, GET ${catalogPackageMediaDownloadUrlTemplate} for the media object URL on the CDN, and GET ${catalogPackageMediaDownloadTemplate} to be redirected to that object with 302 instead of receiving the bytes from the API, so follow the redirect (a plain curl needs -L). `;
  const authenticationInstructions =
    `For authenticated workspace operations, start with POST ${authBaseUrl}/api/agent/send-code using the user's email. After send-code, follow the returned instructions: ${standalone ? "use the 8-digit email code." : "normal accounts require the 8-digit email code, while configured review/demo accounts use a deterministic 8-digit placeholder and do not send email."} Do not immediately replay send-code. Then POST ${authBaseUrl}/api/agent/verify-code with the otpSessionToken, code, and label to obtain an API key.`;
  const catalogInstallInstructions = standalone ? "" :
    `Use POST ${catalogPackageInstallPreviewUrlTemplate} to preview installing a published catalog package version and read its source tagCounts and defaultOptions. Confirm with POST ${catalogPackageInstallUrlTemplate} and pass addImportTag, importTag, and removeTags to apply those choices alongside installId and operationIdPrefix. Treat installId as a workspace-scoped idempotency key: retry an ambiguous response with the same normalized request to receive the exact original result, and use a new installId only for an explicit repeat import. Reusing installId with a different request or colliding with unrelated operation ids is a conflict, not a successful replay. Omitting all three tag options preserves source tags without adding an import tag. The install creates normal cards in catalog ordinal order and logical media assets without copying object-storage bytes. `;

  const envelope: AgentDiscoveryEnvelope = {
    ok: true,
    data: {
      service: {
        ...service,
        description:
          "Offline-first flashcards service with user-owned workspaces, a compact SQL agent surface, and direct media transfer URLs.",
      },
      authentication: {
        type: "email_otp_then_api_key",
        sendCodeUrl: `${authBaseUrl}/api/agent/send-code`,
        verifyCodeUrl: `${authBaseUrl}/api/agent/verify-code`,
      },
      capabilitiesBeforeLogin: standalone ? [] : [
        "Read the complete public catalog snapshot, package detail, card previews, and package media download URLs",
      ],
      capabilitiesAfterLogin: [
        "Review one card at a time, reveal its answer, and submit an idempotent FSRS rating through /agent/reviews/{next,reveal,submit}",
        "Load account context",
        "Select a workspace",
        "Inspect the SQL surface through runtime discovery and SQL introspection",
        "Read cards and decks through POST /agent/sql/query (read-only)",
        "Write cards and decks through POST /agent/sql/execute (INSERT, UPDATE, DELETE)",
        "Fetch one reference guide at a time through GET /agent/guide/{topic} for the SQL dialect, card authoring, bulk authoring, and the review flow",
        "Read the plan tier, the limits resolved for it, and this month's AI consumption through GET /agent/usage-limits",
        "Ingest JPEG, PNG, and WebP image bytes through the workspace-scoped image media endpoint",
        "Upload and durably complete media assets through workspace-scoped direct transfer endpoints with retry-safe reconciliation",
        "Read media asset metadata and create download URLs through workspace-scoped media endpoints",
        "Preview and download workspace exports as Nibomo ZIP files or Anki decks, and preview or confirm Nibomo ZIP imports",
        ...(standalone ? [] : ["Preview and install published catalog package versions into a workspace"]),
      ],
      authBaseUrl,
      apiBaseUrl,
      surface: {
        accountUrl: `${apiBaseUrl}/agent/me`,
        workspacesUrl: `${apiBaseUrl}/agent/workspaces`,
        sqlQueryUrl: `${apiBaseUrl}/agent/sql/query`,
        sqlExecuteUrl: `${apiBaseUrl}/agent/sql/execute`,
        guideUrlTemplate,
        usageLimitsUrl: `${apiBaseUrl}/agent/usage-limits`,
        nextReviewCardUrl: `${apiBaseUrl}/agent/reviews/next`,
        revealAnswerUrl: `${apiBaseUrl}/agent/reviews/reveal`,
        submitReviewUrl: `${apiBaseUrl}/agent/reviews/submit`,
        mediaAssetImageIngestionUrlTemplate,
        mediaAssetUploadSessionCreateUrlTemplate,
        mediaAssetUploadSessionPartsUrlTemplate,
        mediaAssetUploadSessionCompleteUrlTemplate,
        mediaAssetUploadSessionAbortUrlTemplate,
        mediaAssetMetadataUrlTemplate,
        mediaAssetDownloadUrlTemplate,
        workspacePackageExportPreviewUrlTemplate,
        workspacePackageExportUrlTemplate,
        workspacePackageExportAnkiUrlTemplate,
        workspacePackageImportPreviewUrlTemplate,
        workspacePackageImportUrlTemplate,
        ...(standalone ? {} : {
          catalogSnapshotUrl,
          catalogPackagesUrl,
          catalogPackageDetailUrlTemplate,
          catalogPackageVersionUrlTemplate,
          catalogPackageVersionCardsUrlTemplate,
          catalogPackageMediaDownloadUrlTemplate,
          catalogPackageMediaDownloadTemplate,
          catalogPackageInstallPreviewUrlTemplate,
          catalogPackageInstallUrlTemplate,
        }),
      },
      workspacePackageExportRequestExample: {
        selection: { kind: "allActiveCards" },
        tagPolicy: { additionalRemovedTags: [] },
        packageMetadata: { label: null, author: null, comment: null, createdAt: null, sourceUrl: null },
      },
      mcp: {
        url: mcpUrls.url,
        description:
          "Remote MCP server for AI clients that connect through custom connectors (for example Claude.ai or ChatGPT). Add the url as a custom connector and authorize through OAuth, then use list_workspaces to pick a workspace, sql_query for reads, sql_execute for card/deck authoring, get_guide for detail, next_review_card, reveal_answer, submit_review for conversational reviews, and get_usage_limits for the plan tier, its limits and this month's AI usage. Headless or CLI clients may instead send Authorization: Bearer fca_… using the agent API key from email_otp_then_api_key login (the same key as the REST agent surface), with no OAuth or browser needed.",
        authorization: {
          type: "oauth2",
          authorizationServer: authBaseUrl,
          authorizationServerMetadataUrl: `${authBaseUrl}/.well-known/oauth-authorization-server`,
          protectedResourceMetadataUrl: mcpUrls.protectedResourceMetadataUrl,
        },
        apiKeyBearer: {
          type: "api_key",
          header: "Authorization",
          scheme: "Bearer",
          description:
            "Send the agent API key (fca_…) as a Bearer token for headless/CLI use; same key as the REST agent surface.",
        },
      },
    },
    links,
    instructions:
      `${catalogReadInstructions}${authenticationInstructions} After login, call GET ${apiBaseUrl}/agent/me, then GET ${apiBaseUrl}/agent/workspaces?limit=100. If no workspace is selected for this API key, call POST ${apiBaseUrl}/agent/workspaces/{workspaceId}/select or create one with POST ${apiBaseUrl}/agent/workspaces using {"name":"Personal"}. After workspace bootstrap, call GET ${apiBaseUrl}/agent/me and use data.agentWorkspaceReplicaId as lastModifiedByReplicaId when creating media assets${standalone ? "" : " and catalog installs"}. Use POST ${apiBaseUrl}/agent/sql/query for all shared card and deck reads (SHOW TABLES, DESCRIBE, SHOW COLUMNS, SELECT) and POST ${apiBaseUrl}/agent/sql/execute for card and deck authoring writes (INSERT, UPDATE, DELETE). Both SQL routes accept an optional workspaceId in the JSON body, the same argument as the sql_query and sql_execute MCP tools; omit it to use the selected workspace. For online reviews use POST ${apiBaseUrl}/agent/reviews/next, /agent/reviews/reveal, and /agent/reviews/submit with the same JSON arguments as the next_review_card, reveal_answer, and submit_review MCP tools. Before authoring cards, writing in bulk, or running a review, fetch the matching guide with GET ${guideUrlTemplate}, which serves the same bodies as the get_guide MCP tool: ${guideTopicClause}. Re-read ${sqlDialectTopic} after a rejected statement instead of guessing. Call GET ${apiBaseUrl}/agent/usage-limits for the plan tier, the limits resolved for it, and this month's AI consumption, which is the only place an agent can read that consumption; a null entitlement.limits.aiMonthlyMessages there means uncapped rather than exhausted. For JPEG, PNG, or WebP images up to ${maximumImageIngestionOriginalBytes} bytes, prefer POST ${mediaAssetImageIngestionUrlTemplate} with the image bytes as the request body and x-media-asset-id, x-media-created-at, x-media-client-updated-at, x-media-last-modified-by-replica-id, and x-media-last-operation-id headers; the backend normalizes to canonical JPEG bytes and returns the mediaAsset. For other media assets, create a multipart upload session with POST ${mediaAssetUploadSessionCreateUrlTemplate}; if status is already_available, use the returned mediaAsset and skip byte upload. If create returns 503 MEDIA_ASSET_UPLOAD_SESSION_COMPLETION_IN_PROGRESS or MEDIA_ASSET_UPLOAD_SESSION_CREATION_IN_PROGRESS, wait for Retry-After and retry the same create request unchanged; do not start a parallel byte upload. If status is upload_required, request signed part URLs with POST ${mediaAssetUploadSessionPartsUrlTemplate}, upload each part with the returned signed URL, method, and headers, then complete the upload with POST ${mediaAssetUploadSessionCompleteUrlTemplate}. If completion returns 503 MEDIA_ASSET_UPLOAD_SESSION_COMPLETION_IN_PROGRESS or MEDIA_ASSET_UPLOAD_SESSION_COMPLETION_DEADLINE_EXCEEDED, wait for Retry-After and retry the same completion with the same session and parts; do not abort or replace the upload. While a foreground writer is live, abort returns 503; while durable completion is pending or leased, abort returns 409. Both abort responses leave upload state and S3 unchanged, and replacement session creation returns 503 before creating another multipart upload. After reconciliation applies, retrying session creation returns already_available. Abort unused sessions with POST ${mediaAssetUploadSessionAbortUrlTemplate} only when completion is not active or pending. Use GET ${mediaAssetMetadataUrlTemplate} for registry metadata and GET ${mediaAssetDownloadUrlTemplate} for a range-capable direct download URL. POST data.workspacePackageExportRequestExample as application/json to ${workspacePackageExportPreviewUrlTemplate} for a preview, ${workspacePackageExportUrlTemplate} for a Nibomo ZIP, or ${workspacePackageExportAnkiUrlTemplate} for a single Anki deck. The Anki export starts cards fresh by default. Set the top-level includeStudyProgress to true only when the learner wants their saved schedule and ratings included. To import an export that includes study progress while keeping it, first enable FSRS in the destination Anki collection to use the exported FSRS state. In the import dialog, enable Import any learning progress to keep the schedule and ratings and Import any deck presets to keep the learning steps and retention settings. Set selection.kind to allActiveCards, tagFilters with includeTags and excludeTags arrays, or explicitCardIds with a nonempty cardIds array. Keep all packageMetadata fields, using null for unspecified values. packageMetadata.label names the deck, with null defaulting to Nibomo Export. HTTP 200 returns ${ankiExportFileName} bytes with Content-Type ${ankiExportContentType} up to ${ankiExportMaxInlineBytes} bytes, or application/json with downloadUrl, fileName, and contentType for larger files. Fetch downloadUrl directly with GET before it expires, without an API key or cookies. Use POST ${workspacePackageImportPreviewUrlTemplate} with application/zip bytes up to ${workspacePackageImportPreviewRouteMaxZipBytes} bytes to preview a portable workspace package import; confirm with POST ${workspacePackageImportUrlTemplate} as multipart/form-data with file ZIP bytes up to ${workspacePackageImportConfirmRouteMaxZipBytes} bytes and an options JSON string. ${catalogInstallInstructions}For routine low-risk writes, a clear user request already counts as permission. Ask again only for risky or unclear actions. Use ${docs.discoveryUrl} for runtime discovery and ${docs.source.agentRoutesUrl} for implementation details. The SQL surface is intentionally limited and is not full PostgreSQL.`,
    docs,
  };
  return {
    ...envelope,
    instructions: [
      envelope.instructions,
      "If session creation returns 503 MEDIA_ASSET_UPLOAD_SESSION_COMPLETION_IN_PROGRESS or MEDIA_ASSET_UPLOAD_SESSION_CREATION_IN_PROGRESS, wait for Retry-After and retry the same create request unchanged; do not start a parallel byte upload.",
      "If completion returns 409 MEDIA_ASSET_UPLOAD_SESSION_EXPIRED, the backend has closed the expired session; create a fresh upload session and upload the bytes again instead of retrying the same completion request.",
      "For other completion or abort conflicts, follow error.code: MEDIA_ASSET_UPLOAD_SESSION_RESTART_REQUIRED means abort the legacy session if it is still open and create a fresh upload; MEDIA_ASSET_UPLOAD_SESSION_COMPLETED means reload or replay the completed asset and do not retry abort; MEDIA_ASSET_UPLOAD_SESSION_STATE_CONFLICT, MEDIA_ASSET_UPLOAD_MISMATCH, MEDIA_ASSET_UPLOAD_PROOF_MISMATCH, or MEDIA_ASSET_UPLOAD_NOT_FOUND means reload canonical session and media-asset state before acting, without blindly replaying or assuming rollback.",
      "If completion or abort returns MEDIA_ASSET_UPLOAD_SESSION_ACCESS_DENIED, WORKSPACE_ACCESS_DENIED, or MEDIA_ASSET_REPLICA_INVALID, reload workspace access, replicas, session, and media-asset state before retrying with restored access and a currently accessible replica; do not assume rollback.",
      "If completion or abort returns 404 MEDIA_ASSET_UPLOAD_SESSION_NOT_FOUND, reload canonical upload-session and media-asset state and verify sessionId before retrying or creating replacement state; the identifier may be wrong or stale.",
      "If completion or abort returns DATABASE_COMMIT_OUTCOME_UNKNOWN, reload or replay the exact action first because rollback is not guaranteed. MEDIA_ASSET_STORAGE_UNAVAILABLE, MEDIA_BLOB_LIFECYCLE_BUSY, and SERVICE_UNAVAILABLE may also follow admitted work; follow the action-specific error instructions and do not assume rollback.",
    ].join(" "),
  };
}
