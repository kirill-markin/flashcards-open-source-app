import type { AdminQueryResponse, AdminQueryRow, AdminQueryValue } from "../../adminApi";
import { parseActivityCount } from "../reportValues";
import { isUserPathEventId, type UserPathEventId } from "./events";
import type { UserPathsOptions } from "./query";

export type UserPathCounts = Readonly<{
  people: number;
  sessions: number;
  occurrences: number;
}>;

export type UserPathNode = UserPathCounts & Readonly<{
  id: UserPathEventId;
  lastVisible: UserPathCounts;
  // Each person counts once, by whether any activity followed their first confirmed gap.
  inactivity: Readonly<{ returnedPeople: number; noReturnPeople: number }> | null;
}>;

export type UserPathNextStep = UserPathCounts & Readonly<{
  id: UserPathEventId | null;
}>;

export type UserPathEdge = UserPathCounts & Readonly<{
  from: UserPathEventId;
  to: UserPathEventId;
  medianSeconds: number;
  nextSteps: ReadonlyArray<UserPathNextStep>;
}>;

export type UserPathsReport = Readonly<{
  generatedAtUtc: string;
  total: UserPathCounts;
  excludedAmbiguousSessions: number;
  nodes: ReadonlyArray<UserPathNode>;
  edges: ReadonlyArray<UserPathEdge>;
}>;

function count(row: AdminQueryRow, field: string): number {
  const value = parseActivityCount(row[field], "User paths", field);
  if (value === null) throw new Error(`User paths requires a count for ${field}.`);
  return value;
}

function readCounts(row: AdminQueryRow): UserPathCounts {
  const people = count(row, "people");
  const sessions = count(row, "sessions");
  const occurrences = count(row, "occurrences");
  if (people > sessions || sessions > occurrences || (people === 0 && (row.kind !== "total" || occurrences !== 0))) {
    throw new Error(`User paths returned invalid counts for ${row.kind}.`);
  }
  return { people, sessions, occurrences };
}

function sumOccurrences(rows: ReadonlyArray<UserPathCounts>): number {
  return rows.reduce((sum, row) => sum + row.occurrences, 0);
}

export function parseUserPathsReport(
  response: AdminQueryResponse,
  { eventIds, crossSessions }: UserPathsOptions,
): UserPathsReport {
  if (response.resultSets.length !== 1) throw new Error("User paths requires one result set.");
  if (typeof response.executedAtUtc !== "string" || !Number.isFinite(Date.parse(response.executedAtUtc))) {
    throw new Error("User paths returned an invalid execution time.");
  }
  const readId = (value: AdminQueryValue): UserPathEventId => {
    if (typeof value !== "string" || !isUserPathEventId(value) || !eventIds.includes(value)) {
      throw new Error(`User paths returned an unselected event: ${value}.`);
    }
    return value;
  };

  let summary: Pick<UserPathsReport, "total" | "excludedAmbiguousSessions"> | undefined;
  let terminalCount = 0;
  const nodes: Array<UserPathNode> = [];
  const pairs: Array<Omit<UserPathEdge, "nextSteps">> = [];
  const continuations = new Map<string, Array<UserPathNextStep>>();
  for (const row of response.resultSets[0].rows) {
    const counts = readCounts(row);
    if (row.kind === "total") {
      if (summary) throw new Error("User paths returned duplicate totals.");
      summary = { total: counts, excludedAmbiguousSessions: count(row, "excluded_sessions") };
      terminalCount = count(row, "last_occurrences");
      const paths = crossSessions ? counts.people : counts.sessions;
      if (terminalCount < paths || (summary.excludedAmbiguousSessions === 0 && terminalCount !== paths)) {
        throw new Error("User paths returned invalid path endings.");
      }
    } else if (row.kind === "node") {
      const people = count(row, "last_people");
      const sessions = count(row, "last_sessions");
      const occurrences = count(row, "last_occurrences");
      if (people > sessions || sessions > occurrences || (people === 0 && occurrences > 0)
        || people > counts.people || sessions > counts.sessions || occurrences > counts.occurrences) {
        throw new Error(`User paths returned invalid last-step counts for ${row.step}.`);
      }
      const id = readId(row.step);
      const returnedPeople = count(row, "returned_people");
      if (returnedPeople > counts.people || (id !== "inactive" && returnedPeople > 0)) {
        throw new Error(`User paths returned invalid return counts for ${id}.`);
      }
      const inactivity = id === "inactive" ? { returnedPeople, noReturnPeople: counts.people - returnedPeople } : null;
      nodes.push({ id, ...counts, lastVisible: { people, sessions, occurrences }, inactivity });
    } else if (row.kind === "edge") {
      const medianSeconds = row.median_seconds;
      if (typeof medianSeconds !== "number" || !Number.isFinite(medianSeconds) || medianSeconds < 0) {
        throw new Error(`User paths returned an invalid duration for ${row.step} → ${row.destination}.`);
      }
      pairs.push({ from: readId(row.step), to: readId(row.destination), ...counts, medianSeconds });
    } else if (row.kind === "next") {
      const key = `${readId(row.step)}>${readId(row.destination)}`;
      const steps = continuations.get(key) ?? [];
      steps.push({ id: row.next_step === null ? null : readId(row.next_step), ...counts });
      continuations.set(key, steps);
    } else {
      throw new Error(`User paths returned an unknown row kind: ${row.kind}.`);
    }
  }

  const visible = new Set(nodes.map((node) => node.id));
  if (!summary || visible.size !== nodes.length || sumOccurrences(nodes) !== summary.total.occurrences
    || sumOccurrences(nodes.map((node) => node.lastVisible)) !== terminalCount
    || nodes.some((node) => sumOccurrences(pairs.filter((pair) => pair.from === node.id))
      + node.lastVisible.occurrences !== node.occurrences)) {
    throw new Error("User paths totals do not match the visible steps and transitions.");
  }
  const edges = pairs.map((pair): UserPathEdge => {
    const key = `${pair.from}>${pair.to}`;
    const nextSteps = continuations.get(key);
    if (!visible.has(pair.from) || !visible.has(pair.to) || !nextSteps
      || new Set(nextSteps.map((step) => step.id)).size !== nextSteps.length
      || sumOccurrences(nextSteps) !== pair.occurrences) {
      throw new Error(`User paths next steps do not match ${pair.from} → ${pair.to}.`);
    }
    continuations.delete(key);
    return { ...pair, nextSteps };
  });
  if (continuations.size > 0) throw new Error("User paths returned next steps without a transition.");
  nodes.sort((a, b) => eventIds.indexOf(a.id) - eventIds.indexOf(b.id));
  return { generatedAtUtc: response.executedAtUtc, ...summary, nodes, edges };
}
