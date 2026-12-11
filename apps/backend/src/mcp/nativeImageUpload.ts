import { createHash } from "node:crypto";
import {
  INVALID_PARAMS,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  specTypeSchemas,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { CARD_IMAGES_GUIDE_TOPIC } from "../aiTools/toolContract/sqlToolContract";
import { optionalWorkspaceIdArgument } from "../aiTools/toolRegistry/specs";
import { UPLOAD_MEDIA_TOOL_NAME } from "../aiTools/toolRegistry/uploadMedia";
import { isSupportedImageIngestionMimeType } from "../mediaAssets/ingestion/imageNormalization";
import { maximumImageIngestionOriginalBytes } from "../mediaAssets/validators";
import { HttpError } from "../shared/errors";
import type { ModernMcpAdapter, ModernMcpUploadMedia } from "./modernTransport";
import { nativeImageUploadOutputSchema } from "./outputSchemas";

const filesExtension = "io.modelcontextprotocol/files";
const extensions = { [filesExtension]: { upload: {} } };
const uploadCapability = z.looseObject({ upload: z.looseObject({}) })
  .refine((settings) => !("revision" in settings));
const fileInput = z.strictObject({
  id: z.string().min(1).max(128),
  name: z.string().optional(),
  mimeType: z.string().refine(isSupportedImageIngestionMimeType, "Use image/jpeg, image/png or image/webp."),
  size: z.number().int().min(1).max(maximumImageIngestionOriginalBytes),
  digest: z.strictObject({
    algorithm: z.literal("sha-256"),
    value: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u, "Use an unpadded base64url SHA-256."),
  }),
}).meta({
  "x-mcp-file": {
    accept: ["image/jpeg", "image/png", "image/webp"],
    maxSize: maximumImageIngestionOriginalBytes,
  },
});
const uploadInput = z.strictObject({
  workspaceId: optionalWorkspaceIdArgument.meta({ pattern: undefined }),
  file: fileInput,
});

function invalidUploadState(): ProtocolError {
  return new ProtocolError(INVALID_PARAMS, "Upload state is invalid or expired. Start a new file upload.", {
    reason: "invalid_request_state",
  });
}

const nativeImageUpload: ModernMcpUploadMedia = {
  describe: (tool) => {
    const { "openai/fileParams": _fileParams, ...meta } = tool._meta ?? {};
    const descriptor = specTypeSchemas.Tool["~standard"].validate({
      ...tool,
      description: `Save a JPEG, PNG or WebP of up to ${maximumImageIngestionOriginalBytes} bytes via host-managed File Transfers. Read get_guide(${CARD_IMAGES_GUIDE_TOPIC}) for the native file flow and card editing steps.`,
      inputSchema: z.toJSONSchema(uploadInput, { target: "draft-7", io: "input" }),
      outputSchema: z.toJSONSchema(nativeImageUploadOutputSchema, { target: "draft-7", io: "output" }),
      annotations: { ...tool.annotations, destructiveHint: true },
      _meta: Object.keys(meta).length === 0 ? undefined : meta,
    });
    if (descriptor.issues !== undefined) {
      throw new Error(`Invalid native image upload descriptor: ${descriptor.issues[0]?.message}`);
    }
    return descriptor.value;
  },
  call: async ({ arguments: args, requestState, clientCapabilities, context }) => {
    if (!uploadCapability.safeParse(clientCapabilities?.extensions?.[filesExtension]).success) {
      throw new MissingRequiredClientCapabilityError(
        { requiredCapabilities: { extensions } },
        "This app can't send files to this connector.",
      );
    }
    const input = uploadInput.safeParse(args);
    if (!input.success) {
      if (requestState !== undefined) throw invalidUploadState();
      throw new HttpError(
        400,
        `Provide one nonempty JPEG, PNG or WebP of up to ${maximumImageIngestionOriginalBytes} bytes with a base64url SHA-256 digest.`,
        "UPLOAD_MEDIA_ARGUMENTS_INVALID",
      );
    }
    const { file, workspaceId } = input.data;
    // Hash the validated request in stable field order. The session lookup also requires the resolved scope.
    const mcpRequestSha256 = createHash("sha256").update(JSON.stringify([
      UPLOAD_MEDIA_TOOL_NAME, args?.workspaceId,
      file.id, file.name, file.mimeType, file.size, file.digest.algorithm, file.digest.value,
    ])).digest("hex");
    const resolveScope = async () => ({
      userId: context.userId,
      workspaceId: await context.resolveWorkspaceId(workspaceId),
      connectionId: context.connectionId,
    });

    if (requestState !== undefined) {
      try {
        const data = await context.actions.uploadMedia(resolveScope, {
          kind: "complete", sessionId: requestState, mcpRequestSha256,
        });
        return { data };
      } catch (error) {
        if (error instanceof HttpError && (
          error.code === "IMAGE_UPLOAD_SESSION_NOT_FOUND"
          || error.code === "IMAGE_UPLOAD_SESSION_EXPIRED"
          || error.code === "IMAGE_UPLOAD_SESSION_ABORTED"
          || error.code === "MEDIA_ASSET_UPLOAD_SESSION_ID_INVALID"
          || error.code === "WORKSPACE_NOT_FOUND"
          || error.code === "WORKSPACE_ACCESS_DENIED"
          || error.code === "WORKSPACE_SELECTION_REQUIRED"
        )) {
          throw invalidUploadState();
        }
        throw error;
      }
    }

    const result = await context.actions.uploadMedia(resolveScope, {
      kind: "begin", mcpRequestSha256,
      input: {
        mimeType: file.mimeType,
        sizeBytes: file.size,
        sha256: Buffer.from(file.digest.value, "base64url").toString("hex"),
      },
    });
    if (!("upload" in result)) throw new Error("Image upload did not create a signed target.");
    // Claude supplies Content-Length. The signed target still enforces the declared size.
    const { "content-length": _contentLength, ...headers } = result.upload.headers;
    return {
      resultType: "upload_required",
      content: [],
      uploads: [{ fileId: file.id, url: result.upload.url, headers, credentials: "omit" }],
      requestState: result.sessionId,
    };
  },
};

export const nativeImageUploadAdapter: ModernMcpAdapter = {
  extensions,
  uploadMediaForConnection: (connection) => connection.mcpFileTransferEnabled === true ? nativeImageUpload : null,
};
