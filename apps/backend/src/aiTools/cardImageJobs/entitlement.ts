import { resolveAiUsageTierForFacts } from "../../aiUsage";
import { hasCognitoIdentityMappingForUser } from "../../auth/userIdentities";
import { resolveAccountKindForSignedInAuth } from "../../billing/snapshot";
import type { EntitlementTier } from "../../billing/tiers";
import {
  hasOperatorOpenAIApiKey,
  isStandaloneChatDeployment,
  readStandaloneAiFunding,
  standaloneAiProviderNotConfiguredCode,
  standaloneOwnOpenAIKeyRequiredCode,
} from "../../chat/deployment";
import { readCardImageGenerationFunding, readCardImageJobsMode } from "./standalone";
import type { UserOpenAIApiKey } from "../../chat/userOpenAIApiKey";
import { HttpError } from "../../shared/errors";
import type { CardImageJobFunding, ClaimedCardImageJobItem } from "./types";

export type CardImageJobEntitlement =
  | Readonly<{ allowed: true; tierAtCall: EntitlementTier }>
  | Readonly<{ allowed: false; code: string; message: string }>;

export const cardImageJobUserKeyUnsupportedCode = "CARD_IMAGE_JOB_USER_KEY_UNSUPPORTED";

/**
 * Refuses a funding this deployment cannot pay for, before anything is queued.
 *
 * A person's own OpenAI key is never stored (apps/backend/src/chat/userOpenAIApiKey.ts), and a queued
 * job outlives the request that carried it, so `user_key` funding is refused here: accepting it would
 * mean either keeping the key or silently billing the operator instead. The chat's sealed hand-off
 * (apps/backend/src/chat/runs/standaloneCredential.ts) covers one run for ten minutes, not a batch.
 *
 * Standalone admission runs in the MCP process, which never holds the operator key or the chat funding,
 * so it decides from the shared generation declaration alone (`readCardImageJobsMode`, the same value
 * that lists generation and starts the worker loop). Whether the key is really there is the worker's to
 * enforce (`resolveCardImageJobProviderCredential`).
 */
export function assertCardImageJobFundingAdmissible(
  funding: CardImageJobFunding,
  env: NodeJS.ProcessEnv,
): void {
  if (funding === "user_key") {
    throw new HttpError(
      400,
      "Queued card image jobs cannot be paid with a personal OpenAI API key yet: the key is never stored, and a queued job outlives the request that carried it.",
      cardImageJobUserKeyUnsupportedCode,
    );
  }
  if (!isStandaloneChatDeployment(env)) {
    return;
  }
  const mode = readCardImageJobsMode(env, { requireStandalone: true });
  if (!mode.enabled) {
    throw new HttpError(
      503,
      "Card image generation is not enabled on this self-hosted server; nothing was queued.",
      standaloneAiProviderNotConfiguredCode,
    );
  }
  if (mode.generation.status === "refused") {
    throw new HttpError(
      mode.generation.code === standaloneOwnOpenAIKeyRequiredCode ? 400 : 503,
      mode.generation.message,
      mode.generation.code,
    );
  }
}

/**
 * Who may generate, decided exactly as the chat image tool decides it
 * (apps/backend/src/chat/openai/tools/generatedImage/runner.ts): a signed-in account, or a guest who
 * pays with their own key. The tier is resolved for usage attribution only. Called at admission and
 * again by the worker for every item, because either can change while a batch waits.
 */
export async function resolveCardImageJobEntitlement(
  params: Readonly<{ userId: string; userSuppliedKey: boolean; deadlineAtMs: number }>,
): Promise<CardImageJobEntitlement> {
  const signedIn = await hasCognitoIdentityMappingForUser(params.userId, params.deadlineAtMs);
  if (!signedIn && !params.userSuppliedKey) {
    return {
      allowed: false,
      code: "SIGN_IN_REQUIRED",
      message: "Generating card images needs a signed-in account.",
    };
  }
  return {
    allowed: true,
    tierAtCall: await resolveAiUsageTierForFacts(
      params.userId, resolveAccountKindForSignedInAuth(signedIn), new Date(),
    ),
  };
}

export type CardImageJobProviderCredential =
  /** The platform (or operator) key the provider client is built with by default. */
  | Readonly<{ kind: "platform" }>
  | Readonly<{ kind: "user_key"; key: UserOpenAIApiKey }>
  | Readonly<{ kind: "unavailable"; code: string; message: string }>;

/**
 * The key one item is paid with. A job admitted for a personal key never falls back to the platform
 * key: with no way to obtain that key here, the item ends unpaid. On a self-hosted worker the platform
 * key is used only while this process itself is declared and configured for operator funding (the
 * declaration, operator chat funding and a non-empty OPENAI_API_KEY): admission could not check the
 * key, so a misconfigured or reconfigured worker ends items unpaid instead of calling the provider.
 */
export async function resolveCardImageJobProviderCredential(
  item: Pick<ClaimedCardImageJobItem, "userSuppliedKey">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CardImageJobProviderCredential> {
  if (item.userSuppliedKey) {
    return {
      kind: "unavailable",
      code: "USER_KEY_UNAVAILABLE",
      message: "The job was admitted for a personal OpenAI API key that the worker cannot obtain; nothing was billed.",
    };
  }
  if (isStandaloneChatDeployment(env) && !(
    readCardImageGenerationFunding(env) === "operator"
    && readStandaloneAiFunding(env) === "operator"
    && hasOperatorOpenAIApiKey(env)
  )) {
    return {
      kind: "unavailable",
      code: standaloneAiProviderNotConfiguredCode,
      message: "This self-hosted worker is not configured for operator-funded card images (the operator key or funding is missing); nothing was billed.",
    };
  }
  return { kind: "platform" };
}
