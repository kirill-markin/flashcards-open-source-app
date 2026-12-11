import OpenAI from "openai";
import { z } from "zod";
import type { OpenAIResponsesUsage } from "../../aiUsage/openaiUsage";
import type { ChatRuntimeReasoningEffort } from "../config";
import { getReceiptProviderRetryDelayMs, waitForReceiptProviderRetry } from "./receiptRetry";

const MAX_IMAGE_CANDIDATES = 10;
const MAX_SOURCES = 12;
const MAX_TEXT_LENGTH = 4_000;
const MAX_URL_LENGTH = 4_096;
const ATTEMPT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_TOKENS = 8_192;

export type OpenAIWebSearchParams = Readonly<{
  client: OpenAI;
  model: string;
  reasoningEffort: ChatRuntimeReasoningEffort;
  safetyIdentifier: string;
  mode: "text" | "image";
  publicQuery: string;
  maxToolCalls: number;
  signal: AbortSignal | undefined;
  admitProviderSend: (attempt: number) => void | Promise<void>;
}>;

export type OpenAIWebSearchSource = Readonly<{ url: string; label: string }>;

type OpenAIWebSearchCitation = OpenAIWebSearchSource & Readonly<{
  startIndex: number;
  endIndex: number;
}>;

export type OpenAIWebImageCandidate = Readonly<{
  imageUrl: string;
  sourcePageUrl: string;
  caption: string | null;
  title: string | null;
}>;

type OpenAIWebSearchAccounting = Readonly<{
  usage: OpenAIResponsesUsage | null;
  completedToolCalls: number;
}>;

export type OpenAIWebSearchResult = OpenAIWebSearchAccounting & Readonly<{
  status: "completed" | "empty";
  text: string;
  sources: ReadonlyArray<OpenAIWebSearchSource>;
  citations: ReadonlyArray<OpenAIWebSearchCitation>;
  openedPageUrls: ReadonlyArray<string>;
  imageCandidates: ReadonlyArray<OpenAIWebImageCandidate>;
}>;

export class OpenAIWebSearchResponseError extends Error {
  constructor(
    public readonly code: "failed" | "incomplete" | "invalid_response" | "no_search" | "refused",
    message: string,
    public readonly accounting: OpenAIWebSearchAccounting,
    public readonly requestId: string | null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "OpenAIWebSearchResponseError";
  }
}

// The SDK's WebSearchTool omits these documented image settings.
type WebSearchImageTool = OpenAI.Responses.WebSearchTool & {
  search_content_types: ["image", "text"];
  image_settings: { max_results: number; caption: true };
};

const optionalTokenCount = z.number().int().nonnegative().optional().catch(undefined);
const usageSchema = z.object({
  input_tokens: optionalTokenCount,
  output_tokens: optionalTokenCount,
  input_tokens_details: z.object({
    cached_tokens: optionalTokenCount,
    cache_write_tokens: optionalTokenCount,
  }).optional().catch(undefined),
  output_tokens_details: z.object({
    reasoning_tokens: optionalTokenCount,
  }).optional().catch(undefined),
});

function readObject(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : null;
}

function readObjects(value: unknown): ReadonlyArray<Readonly<Record<string, unknown>>> {
  if (!Array.isArray(value)) return [];
  return value.map(readObject).filter((record) => record !== null);
}

function readHttpUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH || !/^https?:\/\/[^/]/iu.test(value)
    || /[\s\p{Cc}\p{Bidi_Control}\\<>]/u.test(value)) {
    return null;
  }
  const url = URL.parse(value);
  return url !== null && url.username === "" && url.password === "" && url.href.length <= MAX_URL_LENGTH
    ? url
    : null;
}

function readLabel(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  return value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim().slice(0, limit).trimEnd() || null;
}

function readSearchResult(
  payload: unknown,
  mode: OpenAIWebSearchParams["mode"],
  requestId: string | null,
): OpenAIWebSearchResult {
  const response = readObject(payload);
  const output = readObjects(response?.output);
  const calls = output.filter((item) => item.type === "web_search_call");
  const completedCalls = calls.filter((call) => call.status === "completed");
  const accounting: OpenAIWebSearchAccounting = {
    usage: usageSchema.safeParse(response?.usage).data ?? null,
    completedToolCalls: completedCalls.length,
  };
  if (response === null || typeof response.status !== "string" || !Array.isArray(response.output)) {
    throw new OpenAIWebSearchResponseError("invalid_response", "OpenAI returned an invalid web search response.", accounting, requestId);
  }
  if (response.status === "failed" || response.error != null || calls.some((call) => call.status === "failed")) {
    const code = readLabel(readObject(response.error)?.code, 80);
    const detail = code === null ? "" : ` (${code})`;
    throw new OpenAIWebSearchResponseError("failed", `OpenAI web search failed${detail}.`, accounting, requestId);
  }
  if (response.status !== "completed") {
    const reason = readLabel(readObject(response.incomplete_details)?.reason, 80);
    const detail = reason === null ? "" : ` (${reason})`;
    throw new OpenAIWebSearchResponseError("incomplete", `OpenAI web search did not complete${detail}.`, accounting, requestId);
  }
  const messages = output.filter((item) => item.type === "message" && item.role === "assistant");
  if (messages.some((item) => readObjects(item.content).some((part) => part.type === "refusal"))) {
    throw new OpenAIWebSearchResponseError("refused", "OpenAI declined the web search request.", accounting, requestId);
  }
  if (completedCalls.length === 0) {
    throw new OpenAIWebSearchResponseError("no_search", "OpenAI returned without completing a web search call.", accounting, requestId);
  }

  const sources = new Map<string, OpenAIWebSearchSource>();
  const imageCandidates = new Map<string, OpenAIWebImageCandidate>();
  const citations: Array<OpenAIWebSearchCitation> = [];
  const openedPageUrls = new Set<string>();
  const textParts = new Set<string>();
  let text = "";
  const addSource = (value: unknown, title: unknown): OpenAIWebSearchSource | null => {
    const url = readHttpUrl(value);
    if (url === null) return null;
    const existing = sources.get(url.href);
    if (existing !== undefined) return existing;
    if (sources.size >= MAX_SOURCES) return null;
    const source = { url: url.href, label: readLabel(title, 160) ?? url.hostname };
    sources.set(url.href, source);
    return source;
  };

  for (const item of messages) {
    if (item.status !== "completed") continue;
    for (const part of readObjects(item.content)) {
      if (part.type !== "output_text" || typeof part.text !== "string" || textParts.has(part.text)) continue;
      const separator = text === "" ? "" : "\n\n";
      const partStart = text.length + separator.length;
      const retained = part.text.slice(0, Math.max(0, MAX_TEXT_LENGTH - partStart)).trimEnd();
      if (retained === "") continue;
      textParts.add(part.text);
      text += separator + retained;
      for (const annotation of readObjects(part.annotations)) {
        const { start_index: start, end_index: end } = annotation;
        if (annotation.type !== "url_citation" || typeof start !== "number" || typeof end !== "number"
          || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > retained.length) {
          continue;
        }
        const source = addSource(annotation.url, annotation.title);
        if (source !== null) citations.push({ ...source, startIndex: partStart + start, endIndex: partStart + end });
      }
    }
  }

  for (const call of completedCalls) {
    const action = readObject(call.action);
    if (action?.type === "open_page" || action?.type === "find_in_page") {
      const url = readHttpUrl(action.url);
      if (url !== null) openedPageUrls.add(url.href);
      addSource(action.url, null);
    }
    for (const source of readObjects(action?.sources)) {
      if (source.type === "url") addSource(source.url, source.title);
    }
    if (mode !== "image") continue;
    for (const result of readObjects(call.results)) {
      if (imageCandidates.size >= MAX_IMAGE_CANDIDATES) break;
      if (result.type !== "image_result") continue;
      const imageUrl = readHttpUrl(result.image_url);
      const sourcePageUrl = readHttpUrl(result.source_website_url);
      if (imageUrl === null || sourcePageUrl === null || imageCandidates.has(imageUrl.href)) continue;
      imageCandidates.set(imageUrl.href, {
        imageUrl: imageUrl.href,
        sourcePageUrl: sourcePageUrl.href,
        caption: readLabel(result.caption, 300),
        title: readLabel(result.title, 160),
      });
    }
  }

  const foundRecords = mode === "image" ? imageCandidates.size > 0 : sources.size > 0;
  return {
    ...accounting,
    status: foundRecords ? "completed" : "empty",
    text: sources.size === 0 ? "" : text,
    sources: [...sources.values()],
    citations,
    openedPageUrls: [...openedPageUrls],
    imageCandidates: [...imageCandidates.values()],
  };
}

export async function searchOpenAIWeb(params: OpenAIWebSearchParams): Promise<OpenAIWebSearchResult> {
  const publicQuery = params.publicQuery.trim();
  if (publicQuery === "") throw new TypeError("OpenAI web search requires a focused public query.");
  if (!Number.isSafeInteger(params.maxToolCalls) || params.maxToolCalls < 1) {
    throw new RangeError("OpenAI web search requires a positive maximum number of tool calls.");
  }
  const imageTool: WebSearchImageTool = {
    type: "web_search",
    search_content_types: ["image", "text"],
    image_settings: { max_results: MAX_IMAGE_CANDIDATES, caption: true },
  };
  const request: OpenAI.Responses.ResponseCreateParamsNonStreaming = {
    model: params.model,
    reasoning: { effort: params.reasoningEffort },
    store: false,
    safety_identifier: params.safetyIdentifier,
    input: publicQuery,
    instructions: params.mode === "image"
      ? "Use web search to find existing images for this public query. Briefly summarize and cite useful supporting text sources."
      : "Use web search to answer this public query. Open any specific public URL supplied for reading. Summarize the findings briefly and cite your sources.",
    tools: [params.mode === "image" ? imageTool : { type: "web_search" }],
    include: ["web_search_call.results", "web_search_call.action.sources"],
    max_tool_calls: params.maxToolCalls,
    max_output_tokens: MAX_OUTPUT_TOKENS,
  };

  for (let attempt = 1; ; attempt += 1) {
    params.signal?.throwIfAborted();
    await params.admitProviderSend(attempt);
    params.signal?.throwIfAborted();
    const timeoutSignal = AbortSignal.timeout(ATTEMPT_TIMEOUT_MS);
    const signal = params.signal === undefined ? timeoutSignal : AbortSignal.any([params.signal, timeoutSignal]);
    try {
      // Validate the wire data before the SDK projects output items into output_text.
      const response = await params.client.responses.create(
        request,
        { maxRetries: 0, signal, timeout: ATTEMPT_TIMEOUT_MS },
      ).asResponse();
      const requestId = response.headers.get("x-request-id");
      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          throw new OpenAI.APIConnectionError({
            message: "OpenAI web search response body could not be read.",
            cause: error instanceof Error ? error : undefined,
          });
        }
        throw new OpenAIWebSearchResponseError(
          "invalid_response",
          "OpenAI web search returned invalid JSON.",
          { usage: null, completedToolCalls: 0 },
          requestId,
          { cause: error },
        );
      }
      return readSearchResult(payload, params.mode, requestId);
    } catch (error) {
      params.signal?.throwIfAborted();
      const hasHttpStatus = error instanceof OpenAI.APIError && error.status !== undefined;
      const failure = timeoutSignal.aborted && !hasHttpStatus
        ? new OpenAI.APIConnectionTimeoutError({ message: "OpenAI web search attempt exceeded its deadline." })
        : error;
      if (!(failure instanceof OpenAI.APIError)) throw failure;
      const retryDelayMs = getReceiptProviderRetryDelayMs(failure, attempt);
      if (retryDelayMs === null) throw failure;
      console.warn({
        action: "chat_web_search_provider_call_retried",
        model: params.model,
        mode: params.mode,
        status: failure.status ?? null,
        attempt,
        retryDelayMs,
      });
      await waitForReceiptProviderRetry(retryDelayMs, params.signal);
    }
  }
}
