import type { AiUsageCounters } from "../../aiUsage";
import type { BrowserGuestTrialContext } from "../../aiUsage/browserGuestTrial/policy";
import type { CardTextSide } from "../../cards";
import type { EntitlementTier } from "../../billing/tiers";
import type { DatabaseExecutor } from "../../database";
import type { ChatRunClaimToken } from "../runs";
import type { UserOpenAIApiKey } from "../userOpenAIApiKey";
import type { GeneratedCardImageObservationContext } from "./providerTypes";

export type GeneratedCardImageInput = Readonly<{
  browserGuestTrial?: BrowserGuestTrialContext;
  aiConsentId?: string | null;
  runId: string;
  operationKey: string;
  sessionId: string;
  claimToken: ChatRunClaimToken;
  userId: string;
  workspaceId: string;
  cardId: string;
  targetSide: CardTextSide;
  imagePrompt: string;
  altText: string;
  replicaId: string;
  /** The tier the appended usage fact is attributed to, resolved by the caller that checked the cap. */
  tierAtCall: EntitlementTier;
  /**
   * The person's own OpenAI key, which pays for the generation instead of the platform key and puts it under
   * the own-key ceiling instead of the platform ceilings.
   */
  userOpenAIApiKey: UserOpenAIApiKey | null;
  observationContext: GeneratedCardImageObservationContext;
  signal: AbortSignal;
  operationDeadlineMs: number;
}>;

/** Input for a surface without a chat run; its operation identity is derived from the request content. */
export type RunlessGeneratedCardImageInput = Omit<
  GeneratedCardImageInput, "runId" | "operationKey" | "sessionId" | "claimToken"
>;

/**
 * How a durable queue item (`apps/backend/src/aiTools/cardImageJobs`) binds one paid generation. The
 * operation identity is the item and its generation, never the request content, and the queue owns
 * every retry, so the provider is requested at most once per identity.
 */
export type GeneratedCardImageQueueBinding = Readonly<{
  itemId: string;
  /** Raised by the queue only once it knows the previous generation was never paid, or on an explicit retry. */
  generation: number;
  /** The queue's own paid-call fence, run last before the single provider request; a throw sends nothing. */
  beforeProviderAttempt: () => Promise<void>;
  /** Runs once the provider answered. A failure here is ignored: the image is already paid for. */
  afterProviderImage: (image: Readonly<{
    providerRequestId: string | null;
    usageCounters: AiUsageCounters | null;
  }>) => Promise<void>;
  /**
   * Runs first in the transaction that inserts the promotion job and the card placeholder, so what it
   * proves about the item and the card holds for that write; a throw rolls the placement back.
   */
  assertPlacementInExecutor: (executor: DatabaseExecutor) => Promise<void>;
}>;

export type QueuedGeneratedCardImageInput = RunlessGeneratedCardImageInput & Readonly<{
  queue: GeneratedCardImageQueueBinding;
}>;

export type GeneratedCardImageOperationInput =
  | GeneratedCardImageInput
  | RunlessGeneratedCardImageInput
  | QueuedGeneratedCardImageInput;

export type GeneratedCardImageResult = Readonly<{
  status: "queued" | "already_queued";
  cardId: string;
  mediaAssetId: string;
  targetSide: CardTextSide;
  mediaRegistrationApplied: boolean;
  cardAppendApplied: boolean;
  placeholderApplied: boolean;
  reused: boolean;
  sourceUrl: null;
}>;

export type GeneratedCardImageOperationMetadata = Readonly<{
  operationId: string;
  mediaAssetId: string;
  mediaLastOperationId: string;
  cardLastOperationId: string;
}>;
