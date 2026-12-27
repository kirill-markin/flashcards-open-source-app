import { firstLaunchSteps } from "../globalMetrics/levelOneFunnelSteps";

export const adminFunnelProgressSchemaVersion = 1;
export type FirstLaunchFunnelStepId = (typeof firstLaunchSteps)[number][0];
export const firstLaunchFunnelStepIds: ReadonlyArray<FirstLaunchFunnelStepId> = firstLaunchSteps.map(([id]) => id);

type ActorProgress = Readonly<{
  actorId: string;
  highestStep: FirstLaunchFunnelStepId;
}>;

export type AdminFunnelProgress = Readonly<{
  schemaVersion: typeof adminFunnelProgressSchemaVersion;
  generatedAtUtc: string;
  actors: ReadonlyArray<ActorProgress>;
}>;

export function isFirstLaunchFunnelStepId(value: unknown): value is FirstLaunchFunnelStepId {
  return firstLaunchFunnelStepIds.some((id) => id === value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseAdminFunnelProgress(value: unknown): AdminFunnelProgress {
  if (
    !isRecord(value) || Object.keys(value).length !== 3
    || value.schemaVersion !== adminFunnelProgressSchemaVersion || !Array.isArray(value.actors)
  ) {
    throw new Error("Admin funnel progress has an invalid envelope.");
  }

  const { generatedAtUtc } = value;
  if (
    typeof generatedAtUtc !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(generatedAtUtc)
    || !Number.isFinite(Date.parse(generatedAtUtc)) || new Date(generatedAtUtc).toISOString() !== generatedAtUtc
  ) {
    throw new Error("Admin funnel progress must have a valid UTC generation timestamp with milliseconds.");
  }

  const seen = new Set<string>();
  const actors: Array<ActorProgress> = [];
  for (const actor of value.actors) {
    if (
      !isRecord(actor) || Object.keys(actor).length !== 2
      || typeof actor.actorId !== "string" || actor.actorId.trim() === "" || actor.actorId.includes("\0")
      || !isFirstLaunchFunnelStepId(actor.highestStep)
    ) {
      throw new Error("Admin funnel progress has an invalid actor or step.");
    }
    if (seen.has(actor.actorId)) {
      throw new Error("Admin funnel progress has a duplicate actor.");
    }
    seen.add(actor.actorId);
    actors.push({ actorId: actor.actorId, highestStep: actor.highestStep });
  }
  return { schemaVersion: value.schemaVersion, generatedAtUtc, actors };
}

export function selectAdminFunnelActorIds(
  progress: AdminFunnelProgress,
  minimumStep: FirstLaunchFunnelStepId,
): ReadonlyArray<string> {
  const minimumIndex = firstLaunchFunnelStepIds.indexOf(minimumStep);
  if (minimumIndex < 0) throw new Error("Unsupported first launch funnel step.");
  return progress.actors
    .filter(({ highestStep }) => firstLaunchFunnelStepIds.indexOf(highestStep) >= minimumIndex)
    .map(({ actorId }) => actorId);
}
