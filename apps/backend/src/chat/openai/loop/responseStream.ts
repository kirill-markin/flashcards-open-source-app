import OpenAI from "openai";
import {
  applyFunctionCallArgumentsDelta,
  applyFunctionCallArgumentsDone,
  applyToolCallStarted,
  createToolCallStateMap,
  type FunctionToolCallRawItem,
  type ToolCallPosition,
} from "../tools/toolCalls";
import { toStoredOpenAIReplayItem, type StoredOpenAIReplayItem } from "../replayItems";
import type { ChatStreamEvent } from "../../types";
import {
  ChatProviderIncompleteResponseError,
  ChatProviderStreamTransportError,
  createProviderTerminalEventError,
  readProviderStreamTransportCode,
  type ChatProviderStreamDiagnostics,
} from "../../providerFailure";

const MAX_REASONING_ITEMS = 8;
const OPENAI_STREAM_ABORT_ERROR_MESSAGE = "OpenAI response stream was aborted before a final response";

export type OpenAILoopEventSink = (
  event: ChatStreamEvent,
) => Promise<void> | void;

export type ParsedFunctionToolCall = OpenAI.Responses.ResponseFunctionToolCall & Readonly<{
  parsed_arguments?: unknown;
}>;

export type ResponseStreamWithOptionalFinalResponse = AsyncIterable<OpenAI.Responses.ResponseStreamEvent> & Readonly<{
  finalResponse?: () => Promise<OpenAI.Responses.Response>;
}>;

export type ModelCallResult = Readonly<{
  responseIndex: number;
  finalResponse: OpenAI.Responses.Response;
  functionCalls: ReadonlyArray<ParsedFunctionToolCall>;
  replayItems: ReadonlyArray<StoredOpenAIReplayItem>;
  streamedText: string;
  toolStates: ReturnType<typeof createToolCallStateMap>;
  incompleteError: ChatProviderIncompleteResponseError | null;
  // Own-key runs still finish successfully when the output cap follows streamed text.
  forceComplete: boolean;
}>;

type CollectResponseStreamParams = Readonly<{
  stream: ResponseStreamWithOptionalFinalResponse;
  signal: AbortSignal | undefined;
  onEvent: OpenAILoopEventSink;
  onProviderIncomplete?: () => void;
  callIndex: number;
  responseIndex: number;
  userSuppliedKey: boolean;
}>;

type ResponseStreamCounters = Readonly<{
  responseId: string | null;
  eventCount: number;
  lastEventType: string | null;
  sawIncompleteEvent: boolean;
  sawFailedEvent: boolean;
}>;

const EMPTY_RESPONSE_STREAM_COUNTERS: ResponseStreamCounters = {
  responseId: null,
  eventCount: 0,
  lastEventType: null,
  sawIncompleteEvent: false,
  sawFailedEvent: false,
};

function createToolCallPosition(
  event: OpenAI.Responses.ResponseOutputItemAddedEvent,
  responseIndex: number,
): ToolCallPosition {
  return {
    itemId: typeof event.item.id === "string" && event.item.id.length > 0
      ? event.item.id
      : `response-output-${String(event.output_index)}`,
    responseIndex,
    outputIndex: event.output_index,
    sequenceNumber: event.sequence_number,
  };
}

function toFunctionToolCallRawItem(
  item: OpenAI.Responses.ResponseFunctionToolCall,
): FunctionToolCallRawItem {
  return {
    type: "function_call",
    callId: item.call_id,
    id: item.id,
    name: item.name,
    arguments: item.arguments,
    status: item.status ?? undefined,
  };
}

function isReasoningSummaryDelta(
  event: OpenAI.Responses.ResponseStreamEvent,
): event is OpenAI.Responses.ResponseReasoningSummaryTextDeltaEvent {
  return event.type === "response.reasoning_summary_text.delta";
}

function isReasoningSummaryStarted(
  event: OpenAI.Responses.ResponseStreamEvent,
): event is OpenAI.Responses.ResponseReasoningSummaryPartAddedEvent {
  return event.type === "response.reasoning_summary_part.added";
}

function isOutputTextDelta(
  event: OpenAI.Responses.ResponseStreamEvent,
): event is OpenAI.Responses.ResponseTextDeltaEvent {
  return event.type === "response.output_text.delta";
}

function isResponseCompletedEvent(
  event: OpenAI.Responses.ResponseStreamEvent,
): event is OpenAI.Responses.ResponseCompletedEvent {
  return event.type === "response.completed";
}

function isResponseFailedEvent(
  event: OpenAI.Responses.ResponseStreamEvent,
): event is OpenAI.Responses.ResponseFailedEvent {
  return event.type === "response.failed";
}

function isResponseIncompleteEvent(
  event: OpenAI.Responses.ResponseStreamEvent,
): event is OpenAI.Responses.ResponseIncompleteEvent {
  return event.type === "response.incomplete";
}

function isResponseErrorEvent(
  event: OpenAI.Responses.ResponseStreamEvent,
): event is OpenAI.Responses.ResponseErrorEvent {
  return event.type === "error";
}

class OpenAIStreamAbortError extends Error {
  constructor() {
    super(OPENAI_STREAM_ABORT_ERROR_MESSAGE);
    this.name = "AbortError";
  }
}

function createOpenAIStreamAbortError(): OpenAIStreamAbortError {
  return new OpenAIStreamAbortError();
}

export function isOpenAIAbortError(error: unknown): boolean {
  return error instanceof OpenAI.APIUserAbortError
    || error instanceof OpenAIStreamAbortError;
}

function accumulateResponseStreamCounters(
  counters: ResponseStreamCounters,
  event: OpenAI.Responses.ResponseStreamEvent,
): ResponseStreamCounters {
  return {
    responseId: event.type === "response.created" ? event.response.id : counters.responseId,
    eventCount: counters.eventCount + 1,
    lastEventType: event.type,
    sawIncompleteEvent: counters.sawIncompleteEvent || isResponseIncompleteEvent(event),
    sawFailedEvent: counters.sawFailedEvent || isResponseFailedEvent(event),
  };
}

function toStreamDiagnostics(
  counters: ResponseStreamCounters,
  streamedTextLength: number,
): ChatProviderStreamDiagnostics {
  return {
    streamResponseId: counters.responseId,
    streamEventCount: counters.eventCount,
    streamLastEventType: counters.lastEventType,
    streamSawIncompleteEvent: counters.sawIncompleteEvent,
    streamSawFailedEvent: counters.sawFailedEvent,
    streamedTextLength,
  };
}

function hasProviderErrorCode(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const code = (error as Readonly<Record<string, unknown>>).code;
  return typeof code === "string" && code.trim() !== "";
}

function markFinalResponseRejection(
  error: unknown,
  streamDiagnostics: ChatProviderStreamDiagnostics,
): unknown {
  if (typeof error !== "object" || error === null) {
    return error;
  }

  if (hasProviderErrorCode(error)) {
    return Object.assign(error, { streamDiagnostics });
  }

  return Object.assign(error, {
    streamDiagnostics,
    code: "stream_final_response_rejected",
  });
}

async function getFinalResponseFromStream(
  stream: ResponseStreamWithOptionalFinalResponse,
  completedResponse: OpenAI.Responses.Response | null,
  signal: AbortSignal | undefined,
  streamDiagnostics: ChatProviderStreamDiagnostics,
): Promise<OpenAI.Responses.Response> {
  if (completedResponse !== null) {
    return completedResponse;
  }

  if (typeof stream.finalResponse === "function") {
    try {
      return await stream.finalResponse();
    } catch (error) {
      if (isOpenAIAbortError(error) || signal?.aborted === true) {
        throw error;
      }

      throw markFinalResponseRejection(error, streamDiagnostics);
    }
  }

  if (signal?.aborted === true) {
    throw createOpenAIStreamAbortError();
  }

  throw createProviderTerminalEventError({
    code: "stream_closed_without_final_response_accessor",
    message: "OpenAI response stream completed without a final response and exposed no final response accessor",
    streamDiagnostics,
  });
}

type AssistantOutputTextPart = Pick<
  Extract<ChatStreamEvent, { type: "delta" }>,
  "itemId" | "outputIndex" | "contentIndex" | "text"
>;

function readAssistantOutputTextParts(
  response: OpenAI.Responses.Response,
): ReadonlyArray<AssistantOutputTextPart> {
  return response.output.flatMap((item, outputIndex) => {
    if (item.type !== "message" || item.role !== "assistant") {
      return [];
    }

    return item.content.flatMap((content, contentIndex) => (
      content.type === "output_text" ? [{ itemId: item.id, outputIndex, contentIndex, text: content.text }] : []
    ));
  });
}

function normalizeFinalResponse(
  response: OpenAI.Responses.Response,
): OpenAI.Responses.Response {
  if (typeof response.output_text === "string") {
    return response;
  }

  return {
    ...response,
    output_text: readAssistantOutputTextParts(response).map((part) => part.text).join(""),
  };
}

function restoreIncompleteResponseOutput(
  response: OpenAI.Responses.Response,
  streamedText: string,
): OpenAI.Responses.Response {
  if (response.output != null) {
    return response;
  }

  const output: OpenAI.Responses.Response["output"] = [];
  if (response.incomplete_details?.reason === "max_output_tokens" && streamedText.length > 0) {
    output.push({
      type: "message",
      id: response.id,
      role: "assistant",
      status: "incomplete",
      content: [{ type: "output_text", text: streamedText, annotations: [] }],
    });
  }
  return { ...response, output };
}

function getRecoveredSequenceNumber(
  outputIndex: number,
  sequenceByOutputIndex: ReadonlyMap<number, number>,
): number | null {
  const ownSequenceNumber = sequenceByOutputIndex.get(outputIndex);
  if (ownSequenceNumber !== undefined) {
    return ownSequenceNumber;
  }

  // Ties are ordered by output position, so a missing item can share a later item's sequence.
  let nextSequenceNumber: number | null = null;
  for (const [knownOutputIndex, sequenceNumber] of sequenceByOutputIndex) {
    if (knownOutputIndex > outputIndex && (nextSequenceNumber === null || sequenceNumber < nextSequenceNumber)) {
      nextSequenceNumber = sequenceNumber;
    }
  }
  return nextSequenceNumber;
}

function createIncompleteModelCallResult(
  response: OpenAI.Responses.Response,
  streamedText: string,
  toolStates: ModelCallResult["toolStates"],
  streamDiagnostics: ChatProviderStreamDiagnostics,
  responseIndex: number,
): ModelCallResult {
  const reason = response.incomplete_details?.reason;
  // A capped answer can be replayed without its unfinished tool calls. Other terminal payloads
  // can include provider-filtered material, so only their prior turn context is replayed.
  const replayItems = reason === "max_output_tokens" && streamedText.length > 0
    ? response.output.filter((item) =>
      item.type === "message"
      || ((item.type === "reasoning" || item.type === "compaction")
        && typeof item.encrypted_content === "string"
        && item.encrypted_content.length > 0)
    ).map((item) => toStoredOpenAIReplayItem(item, false))
    : [];

  return {
    responseIndex,
    finalResponse: response,
    functionCalls: [],
    replayItems,
    streamedText,
    toolStates,
    incompleteError: new ChatProviderIncompleteResponseError(reason, streamDiagnostics),
    forceComplete: false,
  };
}

export async function collectResponseStream(
  params: CollectResponseStreamParams,
): Promise<ModelCallResult> {
  const reasoningSummaries = new Map<string, string>();
  const reasoningOrder: Array<string> = [];
  const sequenceByOutputIndex = new Map<number, number>();
  let toolStates = createToolCallStateMap();
  let completedResponse: OpenAI.Responses.Response | null = null;
  let streamedText = "";
  let streamCounters = EMPTY_RESPONSE_STREAM_COUNTERS;

  const providerIterator = params.stream[Symbol.asyncIterator]();
  const stream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        try {
          return await providerIterator.next();
        } catch (error) {
          if (!(error instanceof TypeError) || params.signal?.aborted === true) {
            throw error;
          }
          const code = readProviderStreamTransportCode(error);
          if (code === null) {
            throw error;
          }
          if (completedResponse !== null) {
            return { done: true, value: undefined };
          }
          throw new ChatProviderStreamTransportError(
            code,
            params.callIndex,
            toStreamDiagnostics(streamCounters, streamedText.length),
            error,
          );
        }
      },
      return: providerIterator.return?.bind(providerIterator),
    }),
  };

  for await (const event of stream) {
    streamCounters = accumulateResponseStreamCounters(streamCounters, event);
    if ("output_index" in event && !sequenceByOutputIndex.has(event.output_index)) {
      sequenceByOutputIndex.set(event.output_index, event.sequence_number);
    }

    if (isResponseCompletedEvent(event) || isResponseIncompleteEvent(event)) {
      completedResponse = event.response;
      const isIncompleteEvent = event.type === "response.incomplete";
      if (isIncompleteEvent || completedResponse.status === "incomplete") {
        params.onProviderIncomplete?.();
      }
      if (isIncompleteEvent) {
        break;
      }
      continue;
    }

    if (isResponseFailedEvent(event)) {
      throw createProviderTerminalEventError({
        code: event.response.error?.code ?? null,
        message: event.response.error?.message ?? null,
        type: event.response.error?.type ?? null,
        streamDiagnostics: toStreamDiagnostics(streamCounters, streamedText.length),
      });
    }

    if (isResponseErrorEvent(event)) {
      throw createProviderTerminalEventError({
        code: event.code ?? null,
        message: event.message,
        streamDiagnostics: toStreamDiagnostics(streamCounters, streamedText.length),
      });
    }

    if (isOutputTextDelta(event)) {
      streamedText = `${streamedText}${event.delta}`;
      await params.onEvent({
        type: "delta",
        text: event.delta,
        itemId: event.item_id,
        responseIndex: params.responseIndex,
        outputIndex: event.output_index,
        contentIndex: event.content_index,
        sequenceNumber: event.sequence_number,
      });
      continue;
    }

    if (event.type === "response.output_item.added" && event.item.type === "function_call") {
      const update = applyToolCallStarted(
        toolStates,
        toFunctionToolCallRawItem(event.item),
        createToolCallPosition(event, params.responseIndex),
        Date.now(),
      );
      toolStates = update.toolStates;
      if (update.event !== null) {
        await params.onEvent(update.event);
      }
      continue;
    }

    if (event.type === "response.function_call_arguments.delta") {
      const update = applyFunctionCallArgumentsDelta(toolStates, {
        itemId: event.item_id,
        outputIndex: event.output_index,
        sequenceNumber: event.sequence_number,
        delta: event.delta,
      });
      toolStates = update.toolStates;
      if (update.event !== null) {
        await params.onEvent(update.event);
      }
      continue;
    }

    if (event.type === "response.function_call_arguments.done") {
      const update = applyFunctionCallArgumentsDone(toolStates, {
        itemId: event.item_id,
        outputIndex: event.output_index,
        sequenceNumber: event.sequence_number,
        arguments: event.arguments,
      });
      toolStates = update.toolStates;
      if (update.event !== null) {
        await params.onEvent(update.event);
      }
      continue;
    }

    if (
      event.type === "response.output_item.done"
      && event.item.type === "reasoning"
      && (event.item.status === undefined || event.item.status === "completed")
    ) {
      const summary = reasoningSummaries.get(event.item.id);
      if (summary !== undefined) {
        await params.onEvent({
          type: "reasoning_summary",
          itemId: event.item.id,
          responseIndex: params.responseIndex,
          outputIndex: event.output_index,
          sequenceNumber: event.sequence_number,
          summary,
          streamStatus: "completed",
        });
      }
      continue;
    }

    if (isReasoningSummaryStarted(event)) {
      if (!reasoningSummaries.has(event.item_id)) {
        reasoningOrder.push(event.item_id);
        if (reasoningOrder.length > MAX_REASONING_ITEMS) {
          const removedItemId = reasoningOrder.shift();
          if (removedItemId !== undefined) {
            reasoningSummaries.delete(removedItemId);
          }
        }
      }

      reasoningSummaries.set(event.item_id, reasoningSummaries.get(event.item_id) ?? "");
      await params.onEvent({
        type: "reasoning_summary",
        itemId: event.item_id,
        responseIndex: params.responseIndex,
        outputIndex: event.output_index,
        sequenceNumber: event.sequence_number,
        summary: reasoningSummaries.get(event.item_id) ?? "",
      });
      continue;
    }

    if (isReasoningSummaryDelta(event)) {
      if (!reasoningSummaries.has(event.item_id)) {
        reasoningOrder.push(event.item_id);
        if (reasoningOrder.length > MAX_REASONING_ITEMS) {
          const removedItemId = reasoningOrder.shift();
          if (removedItemId !== undefined) {
            reasoningSummaries.delete(removedItemId);
          }
        }
      }

      const nextSummary = `${reasoningSummaries.get(event.item_id) ?? ""}${event.delta}`;
      reasoningSummaries.set(event.item_id, nextSummary);
      await params.onEvent({
        type: "reasoning_summary",
        itemId: event.item_id,
        responseIndex: params.responseIndex,
        outputIndex: event.output_index,
        sequenceNumber: event.sequence_number,
        summary: nextSummary,
      });
    }
  }

  const streamDiagnostics = toStreamDiagnostics(streamCounters, streamedText.length);
  const observedResponse = await getFinalResponseFromStream(
    params.stream,
    completedResponse,
    params.signal,
    streamDiagnostics,
  );
  const isIncomplete = streamCounters.sawIncompleteEvent || observedResponse.status === "incomplete";
  if (isIncomplete && completedResponse === null) {
    params.onProviderIncomplete?.();
  }
  const response = isIncomplete ? restoreIncompleteResponseOutput(observedResponse, streamedText) : observedResponse;
  if (isIncomplete) {
    const reason = response.incomplete_details?.reason;
    if (!params.userSuppliedKey) {
      if (reason === "max_output_tokens" && streamedText.length === 0) {
        const textParts = readAssistantOutputTextParts(response);
        const finalText = textParts.map((part) => part.text).join("");
        if (finalText.trim().length > 0) {
          streamedText = finalText;
          for (const part of textParts) {
            await params.onEvent({
              type: "delta",
              ...part,
              responseIndex: params.responseIndex,
              sequenceNumber: getRecoveredSequenceNumber(part.outputIndex, sequenceByOutputIndex),
            });
          }
        }
      }
      return createIncompleteModelCallResult(response, streamedText, toolStates, streamDiagnostics, params.responseIndex);
    }

    if (reason !== "max_output_tokens" || streamedText.length === 0) {
      throw createProviderTerminalEventError({
        code: reason ?? null,
        message: null,
        streamDiagnostics,
      });
    }
  }

  const finalResponse = normalizeFinalResponse(response);
  return {
    responseIndex: params.responseIndex,
    finalResponse,
    functionCalls: isIncomplete ? [] : finalResponse.output
      .filter((item) => item.type === "function_call")
      .map((item) => item as ParsedFunctionToolCall),
    replayItems: finalResponse.output.map((item) => toStoredOpenAIReplayItem(item, params.userSuppliedKey)),
    streamedText,
    toolStates,
    incompleteError: null,
    forceComplete: isIncomplete,
  };
}
