import {
  classifyInboundRequest,
  createMcpHandler,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  ProtocolError,
  Server,
  specTypeSchemas,
  type CallToolRequestParams,
  type ClientCapabilities,
  type Implementation,
  type ServerCapabilities,
  type Tool,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AgentToolContext, AgentToolResult } from "../aiTools/toolRegistry/types";
import { UPLOAD_MEDIA_TOOL_NAME, type UploadMediaResult } from "../aiTools/toolRegistry/uploadMedia";
import type { AuthenticatedMcpAccessToken } from "../auth/mcpTokens";
import { MAX_MCP_REQUEST_BODY_BYTES, MAX_MCP_TOOL_INPUT_ELEMENTS } from "./requestLimits";
import {
  buildMcpToolSuccessResult,
  createMcpToolRegistry,
  DEFAULT_MCP_SERVER_DEPENDENCIES,
  type McpMediaRequest,
  type McpRequestTelemetryChannel,
  type McpToolResult,
  SERVER_INSTRUCTIONS,
} from "./server";

export type ModernMcpUploadRequired = {
  resultType: "upload_required";
  content: [];
  uploads: Array<{
    fileId: string;
    url: string;
    headers: Record<string, string>;
    credentials: "omit";
  }>;
  requestState: string;
};

export type ModernMcpUploadMedia = Readonly<{
  describe: (tool: Tool) => Tool;
  call: (input: Readonly<{
    arguments: CallToolRequestParams["arguments"];
    requestState: string | undefined;
    clientCapabilities: ClientCapabilities | undefined;
    context: AgentToolContext;
    signal: AbortSignal;
  }>) => Promise<ModernMcpUploadRequired | AgentToolResult<UploadMediaResult>>;
}>;

export type ModernMcpAdapter = Readonly<{
  extensions: NonNullable<ServerCapabilities["extensions"]>;
  uploadMediaForConnection: (connection: AuthenticatedMcpAccessToken) => ModernMcpUploadMedia | null;
}>;

export function usesModernMcpTransport(request: Request, body: unknown): boolean {
  const version = request.headers.get("mcp-protocol-version");
  // The SDK classifies batches before reading the version header. Keep an
  // explicit modern request out of the legacy initialize path.
  if (version !== null && /^\d{4}-\d{2}-\d{2}$/u.test(version) && version >= "2026-07-28") {
    return true;
  }
  if (body === undefined) return false;

  const outcome = classifyInboundRequest({
    httpMethod: request.method,
    protocolVersionHeader: version ?? undefined,
    mcpMethodHeader: request.headers.get("mcp-method") ?? undefined,
    mcpNameHeader: request.headers.get("mcp-name") ?? undefined,
    body,
  });
  // Claimless malformed JSON-RPC must retain the legacy transport's error.
  return outcome.kind === "modern" || (outcome.kind === "reject"
    && (outcome.rung !== "jsonrpc-shape" || outcome.cell === "batch-with-modern-element"));
}

function exceedsToolInputLimit(input: CallToolRequestParams["arguments"]): boolean {
  let remaining = MAX_MCP_TOOL_INPUT_ELEMENTS;
  const pending: unknown[] = [input];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== "object" || value === null) continue;
    const children = Object.values(value);
    remaining -= children.length;
    if (remaining < 0) return true;
    pending.push(...children);
  }
  return false;
}

function completeToolError(text: string): McpToolResult & { resultType: "complete" } {
  return { resultType: "complete", content: [{ type: "text", text }], isError: true };
}

function transportError(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status });
}

export async function handleModernMcpRequest(
  request: Request,
  parsedBody: unknown,
  allowedHosts: ReadonlyArray<string>,
  serverInfo: Implementation,
  connection: AuthenticatedMcpAccessToken,
  telemetry: McpRequestTelemetryChannel,
  mediaRequest: McpMediaRequest,
  adapter: ModernMcpAdapter | undefined,
  reportUnexpectedFailure: (error: unknown) => void,
): Promise<Response> {
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  const accept = request.headers.get("accept");
  if (host === null || !allowedHosts.includes(host)) {
    return transportError(403, "Invalid Host header");
  }
  if (origin !== null && !allowedHosts.some((allowedHost) => origin === `https://${allowedHost}`)) {
    return transportError(403, "Invalid Origin header");
  }
  if (!accept?.includes("application/json") || !accept.includes("text/event-stream")) {
    return transportError(406, "Not Acceptable: Client must accept both application/json and text/event-stream");
  }

  const failures: { handler?: { error: unknown }; sdk?: Error } = {};
  const internalHandlerError = (error: unknown): ProtocolError => {
    failures.handler = { error };
    // Low-level handlers send a thrown error's message and data to the client.
    return new ProtocolError(INTERNAL_ERROR, "Internal error");
  };
  const runToolCall = async <Result>(call: () => Promise<Result>): Promise<Result> => {
    try {
      return await call();
    } catch (error) {
      if (error instanceof ProtocolError && error.code !== INTERNAL_ERROR) throw error;
      throw internalHandlerError(error);
    }
  };

  const handler = createMcpHandler(() => {
    const registry = createMcpToolRegistry(connection, telemetry, DEFAULT_MCP_SERVER_DEPENDENCIES, mediaRequest);
    const server = new Server(serverInfo, {
      capabilities: { tools: {}, extensions: adapter?.extensions },
      instructions: SERVER_INSTRUCTIONS,
    });
    const nativeUpload = adapter?.uploadMediaForConnection(connection);
    server.setRequestHandler("tools/list", () => {
      try {
        return {
          tools: Array.from(registry.tools, ([name, { config }]): Tool => {
            const descriptor = specTypeSchemas.Tool["~standard"].validate({
              ...config,
              name,
              inputSchema: z.toJSONSchema(config.inputSchema, { target: "draft-7", io: "input" }),
              outputSchema: z.toJSONSchema(config.outputSchema, { target: "draft-7", io: "output" }),
            });
            if (descriptor.issues !== undefined) {
              throw new Error(`Invalid MCP descriptor for ${name}: ${descriptor.issues[0]?.message}`);
            }
            const tool = descriptor.value;
            return name === UPLOAD_MEDIA_TOOL_NAME && nativeUpload ? nativeUpload.describe(tool) : tool;
          }),
          cacheScope: "private",
          ttlMs: 0,
        };
      } catch (error) {
        throw internalHandlerError(error);
      }
    });
    server.setRequestHandler("tools/call", ({ params }, { mcpReq }) => runToolCall(async () => {
      const tool = registry.tools.get(params.name);
      if (tool === undefined) return completeToolError(`Tool ${params.name} not found`);
      const args = params.arguments;
      if (exceedsToolInputLimit(args)) {
        return completeToolError(`Invalid arguments for tool ${params.name}: arguments contain more than the maximum of ${MAX_MCP_TOOL_INPUT_ELEMENTS} elements`);
      }

      // No requestState verifier is configured in the SDK. It exposes the original untrusted string.
      const requestState = mcpReq.requestState<string>();
      const signal = AbortSignal.any([mcpReq.signal, mediaRequest.signal]);
      const validateResult = async (result: McpToolResult): Promise<McpToolResult> => {
        const output = await tool.config.outputSchema.safeParseAsync(result.structuredContent);
        return output.success ? result : completeToolError(`Invalid structured content for tool ${params.name}`);
      };
      let result: McpToolResult | ModernMcpUploadRequired;
      if (params.name === UPLOAD_MEDIA_TOOL_NAME && nativeUpload) {
        result = await registry.runTool({
          surface: "mcp",
          toolName: params.name,
          fileUploadPhase: requestState === undefined ? "initial" : "reentry",
        }, args, async () => {
          const outcome = await nativeUpload.call({
            arguments: args,
            requestState,
            clientCapabilities: server.getClientCapabilities(),
            context: registry.buildToolContext(signal),
            signal,
          });
          return "resultType" in outcome ? outcome : validateResult(buildMcpToolSuccessResult(outcome));
        });
      } else {
        if (requestState !== undefined) {
          throw new ProtocolError(INVALID_PARAMS, `Tool ${params.name} does not accept requestState`);
        }
        const validated = await tool.config.inputSchema.safeParseAsync(args ?? {});
        if (!validated.success) return completeToolError(`Invalid arguments for tool ${params.name}: ${validated.error.message}`);
        result = await registry.runTool(
          { surface: "mcp", toolName: params.name },
          validated.data,
          async () => validateResult(await tool.execute(validated.data, signal)),
        );
      }

      if ("resultType" in result) return result;
      return { resultType: "complete", ...result };
    }));
    return server;
  }, {
    legacy: "reject",
    onerror: (error) => { failures.sdk = error; },
    maxRequestBodySize: MAX_MCP_REQUEST_BODY_BYTES,
    // Tool handlers send only terminal results. The buffered Lambda cannot serve subscription streams.
    maxSubscriptions: 0,
  });

  try {
    const response = await handler.fetch(request, { parsedBody });
    // A notification can make the SDK return an SSE response before the terminal
    // result. Keep the server and the analytics batch alive until it finishes.
    if (request.headers.get("mcp-method") === "tools/call"
      && response.headers.get("content-type")?.startsWith("text/event-stream")) {
      await response.clone().arrayBuffer();
    }
    if (failures.handler !== undefined) {
      reportUnexpectedFailure(failures.handler.error);
    } else if (response.status >= 500 && failures.sdk !== undefined) {
      // The SDK also calls onerror for expected HTTP and protocol rejections.
      reportUnexpectedFailure(failures.sdk);
    }
    return response;
  } finally {
    await handler.close();
  }
}
