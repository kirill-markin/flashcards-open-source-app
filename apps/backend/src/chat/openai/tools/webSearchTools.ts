import OpenAI from "openai";
import { z } from "zod";
import { assertAiConsentReceiptActiveInExecutor } from "../../../aiConsent";
import type { OpenAIResponsesUsage } from "../../../aiUsage/openaiUsage";
import { stageWebImages } from "../../../chatFiles/stageWebImages";
import { isDatabaseDeadlineExpiry, transactionWithWorkspaceScopeDeadline } from "../../../database";
import type { BackendObservationScope } from "../../../observability/sentry";
import { writeCloudWatchRecord } from "../../../observability/cloudWatch";
import type { ChatRuntimeReasoningEffort } from "../../config";
import { getSafeOpenAIRetryLogDetails } from "../../providerFailure";
import {
  InactiveChatRunClaimError,
  readActiveChatRunClaimWithoutRowLocksWithExecutor,
  type ChatRunClaimFenceParams,
} from "../../runs/claimFence";
import type { ContentPart } from "../../types";
import type { UserOpenAIApiKey } from "../../userOpenAIApiKey";
import { buildOpenAISafetyIdentifier } from "../safetyIdentifier";
import { OpenAIWebSearchResponseError, searchOpenAIWeb, type OpenAIWebSearchResult } from "../webSearch";
import {
  createPublicWebQueryAdmission,
  maskSearchResultLinks,
  MAX_PUBLIC_WEB_QUERY_CHARS,
  readPublicSearchPageUrl,
  readPublicSourceDisplayUrl,
} from "./publicWebSearchInput";
import { createToolErrorResult, createToolSuccessResult, MAX_TOOL_OUTPUT_CHARS } from "./toolResults";
import type { ExecutedChatToolCall } from "./tools";

const WEB_SEARCH_TOOL_NAME = "search_web";
const WEB_IMAGE_TOOL_NAME = "find_web_images";
const MAX_IMAGES_PER_SEARCH = 10;
const MAX_PROVIDER_SENDS_PER_RUN = 8;
const MAX_NATIVE_CALLS_PER_SEND = 3;
const MAX_IMAGE_ATTEMPTS_PER_RUN = 24;
const IMAGE_LINKS_OUTPUT_BUDGET = 16_000;

const publicQuery = z.string().trim().min(1).max(MAX_PUBLIC_WEB_QUERY_CHARS);
const searchArguments = z.object({ query: publicQuery }).strict();
const imageArguments = searchArguments.extend({
  maxImages: z.number().int().min(1).max(MAX_IMAGES_PER_SEARCH),
});
const publicQueryParameter = {
  type: "string",
  description: "Use the single public topic or supported HTTPS page URL quoted by the user in a standalone lookup. For a lookup with other context, use the public topic or URL quoted after 🔎 on its own first line. After a search, use a verbatim phrase from a returned source title or source.url when source.lookupEligible is true. Exact URL lookups support MoMA collection and artist pages, Wikipedia articles, and Wikimedia Commons file pages. URLs must have no credentials, query string or fragment.",
};

export const OPENAI_WEB_SEARCH_TOOLS: ReadonlyArray<OpenAI.Responses.FunctionTool> = [
  {
    type: "function",
    name: WEB_SEARCH_TOOL_NAME,
    description: "Search the public web or read a supported public page. Returns findings, sources and evidence of which pages were opened.",
    strict: true,
    parameters: {
      type: "object",
      properties: { query: publicQueryParameter },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: WEB_IMAGE_TOOL_NAME,
    description: "Find existing public web images and stage them as original files in /work. Returns saved paths, corresponding source pages and staging failures.",
    strict: true,
    parameters: {
      type: "object",
      properties: {
        query: publicQueryParameter,
        maxImages: { type: "integer", minimum: 1, maximum: MAX_IMAGES_PER_SEARCH },
      },
      required: ["query", "maxImages"],
      additionalProperties: false,
    },
  },
];

type WebSearchToolName = typeof WEB_SEARCH_TOOL_NAME | typeof WEB_IMAGE_TOOL_NAME;

export function isWebSearchToolName(name: string): name is WebSearchToolName {
  return name === WEB_SEARCH_TOOL_NAME || name === WEB_IMAGE_TOOL_NAME;
}

export type RunWebSearchTool = (
  name: WebSearchToolName,
  rawArguments: string,
  operationId: string,
) => Promise<ExecutedChatToolCall>;

type WebSearchRun = Readonly<{
  client: OpenAI;
  model: string;
  reasoningEffort: ChatRuntimeReasoningEffort;
  turnInput: ReadonlyArray<ContentPart>;
  claim: ChatRunClaimFenceParams;
  aiConsentId: string | null;
  beforeSendingGuestInstructions: (() => Promise<void>) | undefined;
  deadlineAtMs: number;
  signal: AbortSignal | undefined;
  observationScope: BackendObservationScope;
  userOpenAIApiKey: UserOpenAIApiKey | null;
  recordUsage: (usage: OpenAIResponsesUsage | null) => Promise<void>;
}>;

class WebSearchBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebSearchBudgetError";
  }
}

function toolFailure(
  name: WebSearchToolName,
  code: string,
  message: string,
  stopReason: ExecutedChatToolCall["stopReason"],
): ExecutedChatToolCall {
  return {
    output: createToolErrorResult(name, { code, error: { name: code, message } }),
    isMutating: false,
    succeeded: false,
    shouldInvalidateMainContent: false,
    stopReason,
    sqlTelemetry: null,
    toolErrorClass: code,
    modelContent: null,
  };
}

export function unavailableWebSearchTool(name: WebSearchToolName): ExecutedChatToolCall {
  return toolFailure(name, "web_search_unavailable", "Web search requires a hosted in-app chat run.", null);
}

function toolSuccess(
  name: WebSearchToolName,
  data: object,
  stagedCount: number,
  stopReason: ExecutedChatToolCall["stopReason"],
): ExecutedChatToolCall {
  return {
    output: createToolSuccessResult(name, data),
    isMutating: stagedCount > 0,
    succeeded: true,
    shouldInvalidateMainContent: false,
    stopReason,
    ...(stopReason === "deadline_reached" ? { persistOutputOnStop: true } : {}),
    sqlTelemetry: null,
    toolErrorClass: null,
    modelContent: null,
  };
}

function readArguments(name: WebSearchToolName, rawArguments: string): { query: string; maxImages: number } | null {
  try {
    const value: unknown = JSON.parse(rawArguments);
    if (name === WEB_IMAGE_TOOL_NAME) {
      return imageArguments.safeParse(value).data ?? null;
    }
    const parsed = searchArguments.safeParse(value);
    return parsed.success ? { ...parsed.data, maxImages: 0 } : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function takeRowsWithinBudget<Row>(rows: ReadonlyArray<Row>, budget: number): Array<Row> {
  const kept: Array<Row> = [];
  let remaining = budget;
  for (const row of rows) {
    const size = JSON.stringify(row).length + 1;
    if (size > remaining) continue;
    kept.push(row);
    remaining -= size;
  }
  return kept;
}

function describeSource(rawUrl: string, title: string | null): Readonly<{
  url: string | null;
  lookupEligible: boolean;
  label: string;
  linkStatus?: "no_safe_https_url";
}> {
  const url = readPublicSourceDisplayUrl(rawUrl);
  return {
    url,
    lookupEligible: url !== null && readPublicSearchPageUrl(url) !== null,
    label: title !== null && maskSearchResultLinks(title) === title ? title : new URL(rawUrl).hostname,
    ...(url === null ? { linkStatus: "no_safe_https_url" } : {}),
  };
}

function renderPageSearch(
  result: OpenAIWebSearchResult,
  rememberSource: ReturnType<typeof createPublicWebQueryAdmission>["rememberSource"],
): ExecutedChatToolCall {
  const sourcesByUrl = new Map(result.sources.map((source) => [source.url, source]));
  const opened = new Set(result.openedPageUrls);
  const urls = new Set([...opened, ...sourcesByUrl.keys()]);
  const citations = result.citations.slice(0, 24);
  const rows = [...urls].map((url) => ({
    ...describeSource(url, sourcesByUrl.get(url)?.label ?? null),
    opened: opened.has(url),
    spans: citations.filter((citation) => citation.url === url).map(({ startIndex, endIndex }) => [startIndex, endIndex]),
  }));
  const text = maskSearchResultLinks(result.text);
  const sources = takeRowsWithinBudget(rows, MAX_TOOL_OUTPUT_CHARS - JSON.stringify(text).length - 512);
  for (const source of sources) rememberSource(source.label, source.url);
  return toolSuccess(WEB_SEARCH_TOOL_NAME, {
    status: sources.length === 0 ? "empty" : sources.length < rows.length ? "partial" : result.status,
    text: sources.length === 0 ? "" : text,
    sources,
  }, 0, null);
}

export function createRunWebSearchTool(run: WebSearchRun): RunWebSearchTool {
  const queryAdmission = createPublicWebQueryAdmission(run.turnInput);
  const safetyIdentifier = buildOpenAISafetyIdentifier(run.claim.userId);
  let providerSends = 0;
  let attemptedImages = 0;

  const admitProviderSend = async (): Promise<void> => {
    if (providerSends >= MAX_PROVIDER_SENDS_PER_RUN) {
      throw new WebSearchBudgetError("This chat run attempt reached its web search limit. Use the results already returned.");
    }
    await run.beforeSendingGuestInstructions?.();
    await transactionWithWorkspaceScopeDeadline(run.claim, run.deadlineAtMs, async (executor) => {
      await readActiveChatRunClaimWithoutRowLocksWithExecutor(executor, run.claim);
      if (run.aiConsentId !== null) await assertAiConsentReceiptActiveInExecutor(executor, run.aiConsentId);
    });
    providerSends += 1;
  };

  return async (name, rawArguments, operationId) => {
    run.signal?.throwIfAborted();
    const remainingMs = run.deadlineAtMs - Date.now();
    if (remainingMs <= 0) {
      return toolFailure(name, "deadline_reached", "The chat deadline passed before web search could start.", "deadline_reached");
    }
    const args = readArguments(name, rawArguments);
    if (args === null) {
      return toolFailure(name, "invalid_arguments", "Provide a focused public query and follow the tool's argument schema.", null);
    }
    const query = queryAdmission.resolve(args.query);
    if (query === null) {
      return toolFailure(name, "unverified_public_query", 'Use a single quoted public topic or supported page URL from the user, a phrase from a returned source title, or source.url when source.lookupEligible is true. If none is eligible, ask the user in their language to put 🔎 "public topic" or 🔎 "public page title" on its own first line.', null);
    }
    const imageSearch = name === WEB_IMAGE_TOOL_NAME;
    const remainingImages = MAX_IMAGE_ATTEMPTS_PER_RUN - attemptedImages;
    if (imageSearch && remainingImages === 0) {
      return toolFailure(name, "image_limit", "This chat run attempt reached its image staging limit. Use the images already staged.", null);
    }
    const deadlineSignal = AbortSignal.timeout(remainingMs);
    const signal = run.signal === undefined ? deadlineSignal : AbortSignal.any([run.signal, deadlineSignal]);

    let result: OpenAIWebSearchResult;
    try {
      result = await searchOpenAIWeb({
        client: run.client,
        model: run.model,
        reasoningEffort: run.reasoningEffort,
        safetyIdentifier,
        mode: imageSearch ? "image" : "text",
        publicQuery: query,
        maxToolCalls: MAX_NATIVE_CALLS_PER_SEND,
        signal,
        admitProviderSend,
      });
    } catch (error) {
      if (error instanceof OpenAIWebSearchResponseError) await run.recordUsage(error.accounting.usage);
      run.signal?.throwIfAborted();
      if (error instanceof InactiveChatRunClaimError) {
        return toolFailure(name, "run_inactive", "The chat run is no longer active.", "run_inactive");
      }
      if (deadlineSignal.aborted || isDatabaseDeadlineExpiry(error)) {
        return Date.now() >= run.deadlineAtMs
          ? toolFailure(name, "deadline_reached", "The chat deadline passed before web search finished.", "deadline_reached")
          : toolFailure(name, "admission_timeout", "Checking whether this chat can search timed out. Retry if the search is still needed.", null);
      }
      if (error instanceof WebSearchBudgetError) {
        return toolFailure(name, "search_limit", error.message, null);
      }
      if (!(error instanceof OpenAIWebSearchResponseError || error instanceof OpenAI.APIError)) throw error;
      writeCloudWatchRecord({
        action: "chat_web_search_failed",
        scope: run.observationScope,
        details: {
          tool: name,
          providerStatus: error instanceof OpenAI.APIError ? error.status ?? null : null,
          ...getSafeOpenAIRetryLogDetails(error, run.userOpenAIApiKey),
        },
      }, "warning");
      if (error instanceof OpenAIWebSearchResponseError) {
        return toolFailure(name, error.code, run.userOpenAIApiKey?.redactFrom(error.message) ?? error.message, null);
      }
      const status = error.status === undefined ? "" : ` (HTTP ${error.status})`;
      return toolFailure(name, "provider_error", `OpenAI could not complete this web search${status}. Report the failed search if it prevents completing the request.`, null);
    }
    await run.recordUsage(result.usage);
    run.signal?.throwIfAborted();
    if (!imageSearch) return renderPageSearch(result, queryAdmission.rememberSource);

    const candidates = result.imageCandidates
      .slice(0, remainingImages)
      .map((candidate) => ({ candidate, source: describeSource(candidate.sourcePageUrl, candidate.title) }));
    const sources = takeRowsWithinBudget(candidates.map(({ source }) => source), IMAGE_LINKS_OUTPUT_BUDGET);
    const selectedSources = new Set(sources);
    const selected = candidates.filter(({ source }) => selectedSources.has(source));
    const outcomes = await stageWebImages({
      candidates: selected.map(({ candidate }) => candidate),
      maxStagedImages: args.maxImages,
      operationId,
      claim: run.claim,
      deadlineAtMs: run.deadlineAtMs,
      signal: run.signal ?? null,
      observationScope: run.observationScope,
    });
    attemptedImages += outcomes.length;
    run.signal?.throwIfAborted();
    const images = outcomes.map((outcome, index) => ({
      source: selected[index].source,
      ...(outcome.status === "staged"
        ? { path: outcome.path }
        : { reason: outcome.reason, message: outcome.message.slice(0, 300) }),
    }));
    for (const { source } of images) queryAdmission.rememberSource(source.label, source.url);
    const stagedCount = outcomes.filter((outcome) => outcome.status === "staged").length;
    const stopReason = outcomes.some((outcome) => outcome.status === "failed" && outcome.reason === "inactive_claim")
      ? "run_inactive" : Date.now() >= run.deadlineAtMs ? "deadline_reached" : null;
    return toolSuccess(name, {
      status: stagedCount >= args.maxImages ? "completed" : stagedCount === 0 ? "empty" : "partial",
      requestedCount: args.maxImages,
      candidateCount: result.imageCandidates.length,
      stagedCount,
      remainingImageAttempts: MAX_IMAGE_ATTEMPTS_PER_RUN - attemptedImages,
      omittedForOutputBudget: candidates.length - selected.length,
      images,
    }, stagedCount, stopReason);
  };
}
