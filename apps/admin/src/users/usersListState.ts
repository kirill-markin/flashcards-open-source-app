import { firstLaunchFunnelAnchor, type FirstLaunchFunnelStepId } from "../reports/firstLaunchFunnel/firstLaunchFunnelAnchor";
import {
  parseDataTableState,
  toDataTableSearchParams,
  type DataTableColumn,
  type DataTableColumnKind,
  type DataTableFilter,
  type DataTableState,
} from "../table/dataTableModel";
import { userSettingsFields, type UserSettingsFieldId } from "./userSettingsFields";
import type { userColumnSql } from "./usersSourceSql";

export const mergedGuestColumnId = "merged-guest";
export const defaultMinimumStep: FirstLaunchFunnelStepId = "review-and-card-added";
const defaultMergedGuestFilter = { kind: "boolean", value: false } as const;
const mergedGuestFilterParam = `f.${mergedGuestColumnId}`;
const minimumStepParam = "f.main-funnel-step";

// The SQL and URL codecs consume the full field set. Only the seven display columns ever read a row.
function field(
  id: keyof typeof userColumnSql | UserSettingsFieldId,
  label: string,
  kind: DataTableColumnKind,
): DataTableColumn<never> {
  return { id, label, kind, value: (row: never) => row, renderCell: null };
}

export const userFields = [
  field("user-id", "User ID", "text"),
  field("email", "Email", "text"),
  field("kind", "Kind", "enum"),
  field(mergedGuestColumnId, "Merged guest", "boolean"),
  field("merged-into", "Merged into", "text"),
  field("guests-merged-in", "Guests merged in", "number"),
  field("guest-sessions", "Guest sessions", "number"),
  field("excluded", "Excluded", "boolean"),
  field("exclusion-reason", "Exclusion reason", "enum-list"),
  field("exclusion-list-entries", "Exclusion list entries", "number"),
  field("created", "Created", "date"),
  field("identity-created", "Sign-in identity created", "date"),
  field("first-seen", "First seen (trusted)", "date"),
  field("last-active", "Last active (trusted)", "date"),
  field("active-days", "Active days (trusted)", "number"),
  field("events", "Events (trusted)", "number"),
  field("first-seen-every-trust", "First seen (every trust level)", "date"),
  field("last-seen-every-trust", "Last seen (every trust level)", "date"),
  field("active-days-every-trust", "Active days (every trust level)", "number"),
  field("events-every-trust", "Events (every trust level)", "number"),
  field("platforms", "Platforms", "enum-list"),
  field("app-version", "Latest app version", "enum"),
  field("os-names", "OS names", "enum-list"),
  field("os-versions", "OS versions", "enum-list"),
  field("device-types", "Device types", "enum-list"),
  field("device-models", "Device models", "enum-list"),
  field("countries", "Countries (90 days)", "enum-list"),
  field("ui-locale", "Latest UI locale", "enum"),
  field("installations", "Installations", "number"),
  field("automation-installation", "Automation installation", "boolean"),
  field("installations-last-seen", "Installations last seen", "date"),
  field("analytics-installations", "Analytics installations", "number"),
  field("device-locales", "Device locales", "enum-list"),
  field("device-time-zones", "Device time zones", "enum-list"),
  field("first-countries", "First countries", "enum-list"),
  field("workspace-replicas", "Workspace replicas", "number"),
  field("reviews", "Reviews", "number"),
  field("cards", "Live cards", "number"),
  field("decks", "Live decks", "number"),
  field("workspaces", "Workspaces", "number"),
  field("workspace-name", "Current workspace name", "text"),
  field("workspace-role", "Current workspace role", "enum"),
  field("workspace-members", "Current workspace members", "number"),
  field("workspace-fsrs-algorithm", "Current workspace FSRS algorithm", "enum"),
  field("workspace-desired-retention", "Current workspace desired retention", "number"),
  field("workspace-learning-steps", "Current workspace learning steps (min)", "text"),
  field("workspace-relearning-steps", "Current workspace relearning steps (min)", "text"),
  field("workspace-maximum-interval", "Current workspace maximum interval (days)", "number"),
  field("workspace-fuzz", "Current workspace fuzz", "boolean"),
  field("workspace-fsrs-updated", "Current workspace FSRS updated", "date"),
  field("ai-messages", "AI messages sent", "number"),
  field("ai-chars", "AI chat characters", "number"),
  field("ai-calls", "AI provider calls", "number"),
  field("ai-input-tokens", "AI input tokens", "number"),
  field("ai-output-tokens", "AI output tokens", "number"),
  field("ai-cache-read-tokens", "AI cache read tokens", "number"),
  field("ai-cache-write-tokens", "AI cache write tokens", "number"),
  field("ai-reasoning-tokens", "AI reasoning tokens", "number"),
  field("access-tier", "Access tier", "enum"),
  field("access-status", "Access status", "enum"),
  field("access-trial", "Access is trial", "boolean"),
  field("access-sandbox", "Access from sandbox", "boolean"),
  field("ever-purchased", "Ever purchased", "date"),
  field("trial-consumed", "Trial consumed", "date"),
  field("trial-provider", "Trial provider", "enum"),
  field("purchases", "Purchases", "number"),
  field("purchase-tier", "Latest purchase tier", "enum"),
  field("purchase-status", "Latest purchase status", "enum"),
  field("purchase-provider", "Latest purchase provider", "enum"),
  field("purchase-kind", "Latest purchase kind", "enum"),
  field("purchase-environment", "Latest purchase environment", "enum"),
  field("purchase-trial", "Latest purchase trial", "boolean"),
  field("purchase-will-renew", "Latest purchase will renew", "boolean"),
  field("purchase-until", "Latest purchase until", "date"),
  field("purchase-grace-until", "Latest purchase grace until", "date"),
  field("grants", "Grants", "number"),
  field("grant-tiers", "Active grant tiers", "enum-list"),
  field("feedback", "Feedback", "number"),
  field("friends", "Friends", "number"),
  field("public-profile", "Public profile", "boolean"),
  field("invitations-created", "Friend invitations created", "number"),
  field("invitations-accepted-by-others", "Their invitations accepted", "number"),
  field("invitations-accepted", "Invitations they accepted", "number"),
  field("leaderboard", "Leaderboard", "boolean"),
  ...userSettingsFields.map(({ id, label, kind }) => field(id, label, kind === "boolean" ? "enum" : kind)),
];

export type UsersListState = Readonly<{
  table: DataTableState;
  minimumStep: FirstLaunchFunnelStepId | null;
}>;

export function isDefaultUserFilter(id: string, filter: DataTableFilter | undefined): boolean {
  return id === mergedGuestColumnId
    ? filter?.kind === "boolean" && filter.value === defaultMergedGuestFilter.value
    : filter === undefined;
}

export function parseUsersListState(searchParams: URLSearchParams): UsersListState {
  const table = parseDataTableState(searchParams, userFields, "");
  const steps = searchParams.getAll(minimumStepParam);
  const step = steps.length === 1 ? steps[0] : undefined;
  const mergedGuest = searchParams.getAll(mergedGuestFilterParam);
  const hasMergedGuestFilter = mergedGuest.length === 1
    && (mergedGuest[0] === "any" || table.filters[mergedGuestColumnId] !== undefined);
  return {
    table: hasMergedGuestFilter ? table : {
      ...table,
      filters: { ...table.filters, [mergedGuestColumnId]: defaultMergedGuestFilter },
    },
    minimumStep: step === "any" ? null : firstLaunchFunnelAnchor.stepIds.find((id) => id === step) ?? defaultMinimumStep,
  };
}

export function buildUsersListSearch(state: UsersListState): string {
  const params = toDataTableSearchParams(state.table, userFields, "");
  const mergedGuest = state.table.filters[mergedGuestColumnId];
  if (mergedGuest === undefined) {
    params.set(mergedGuestFilterParam, "any");
  } else if (isDefaultUserFilter(mergedGuestColumnId, mergedGuest)) {
    params.delete(mergedGuestFilterParam);
  }
  if (state.minimumStep !== defaultMinimumStep) params.set(minimumStepParam, state.minimumStep ?? "any");
  const search = params.toString();
  return search === "" ? "" : `?${search}`;
}
