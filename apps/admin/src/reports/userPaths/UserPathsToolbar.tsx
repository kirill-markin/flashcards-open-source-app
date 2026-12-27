import { useRef, useState, type FocusEvent, type JSX } from "react";
import { parseAcceptedMinimumCount } from "../../filters/analyticsFilters";
import { maxInactiveMinutes, maxUserPathEvents, userPathEvents, userPathPresets } from "./events";
import { userPathSessions, userPathSignInStates, type UserPathsOptions } from "./query";
import { stepLabel } from "./UserPathsDetails";
import { userPathMetrics, type UserPathsControls } from "./userPathsUrl";

function Choice<Value extends string>(props: Readonly<{
  label: string;
  testId: string;
  values: ReadonlyArray<Value>;
  labels: Readonly<Record<Value, string>>;
  selected: Value;
  onSelect: (value: Value) => void;
}>): JSX.Element {
  return (
    <label>
      {props.label}
      <select
        className="funnel-group-by-select"
        data-testid={props.testId}
        value={props.selected}
        onChange={(event) => props.onSelect(props.values[event.currentTarget.selectedIndex])}
      >
        {props.values.map((value) => <option value={value} key={value}>{props.labels[value]}</option>)}
      </select>
    </label>
  );
}

export type InactiveMinutesDraft = Readonly<{
  draft: string | null;
  setDraft: (value: string | null) => void;
  invalid: boolean;
  value: number;
}>;

export function useInactiveMinutesDraft(inactiveMinutes: number): InactiveMinutesDraft {
  const [draft, setDraft] = useState<string | null>(null);
  const minutes = draft === null ? inactiveMinutes : parseAcceptedMinimumCount(draft);
  const invalid = minutes === undefined || minutes > maxInactiveMinutes;
  return { draft, setDraft, invalid, value: invalid ? inactiveMinutes : minutes };
}

function StepPicker(props: Readonly<{
  minutes: InactiveMinutesDraft;
  options: UserPathsOptions;
  onChange: (options: UserPathsOptions) => void;
  onPreset: (preset: (typeof userPathPresets)[number]) => void;
}>): JSX.Element {
  const { options, onChange, minutes } = props;
  const { eventIds, crossSessions, inactiveMinutes } = options;
  const [search, setSearch] = useState<string | null>(null);
  const presetSelect = useRef<HTMLSelectElement>(null);
  const removeInactive = useRef<HTMLButtonElement>(null);
  const preset = minutes.invalid || minutes.value !== inactiveMinutes ? undefined
    : userPathPresets.find((item) => item.eventIds.join() === eventIds.join()
      && item.crossSessions === crossSessions && item.inactiveMinutes === inactiveMinutes);
  const term = search?.trim().toLowerCase() ?? "";
  const matches = userPathEvents.filter(({ id, label }) => !eventIds.includes(id)
    && (label.toLowerCase().includes(term) || id.includes(term)));
  const atLimit = eventIds.length === maxUserPathEvents;

  function commitMinutes(event: FocusEvent): void {
    if (minutes.draft === null || minutes.invalid) return;
    // Focus moves before click/change. Let a preset or removal discard the draft first.
    const target = event.relatedTarget;
    if (target !== null && (target === presetSelect.current || target === removeInactive.current)) return;
    minutes.setDraft(null);
    if (minutes.value !== inactiveMinutes) onChange({ ...options, inactiveMinutes: minutes.value });
  }

  return (
    <>
      <div className="user-paths-row">
        <label>
          Preset
          <select
            className="funnel-group-by-select"
            data-testid="user-paths-preset"
            ref={presetSelect}
            onBlur={commitMinutes}
            value={preset?.id ?? ""}
            onChange={(event) => {
              const next = userPathPresets.find((item) => item.id === event.currentTarget.value);
              if (next === undefined) throw new Error("Unknown User paths preset.");
              setSearch(null);
              minutes.setDraft(null);
              props.onPreset(next);
            }}
          >
            {preset === undefined && <option value="" disabled>Custom</option>}
            {userPathPresets.map((item) => <option value={item.id} key={item.id}>{item.label}</option>)}
          </select>
        </label>
        <Choice
          label="Paths" testId="user-paths-scope" values={["person", "session"] as const}
          labels={{ person: "Across sessions", session: "Within each session" }}
          selected={crossSessions ? "person" : "session"}
          onSelect={(scope) => onChange({ ...options, crossSessions: scope === "person" })}
        />
        {eventIds.includes("inactive") && (
          <label>
            Inactive after
            <input
              type="text" inputMode="numeric" data-testid="user-paths-inactive-minutes"
              value={minutes.draft ?? String(inactiveMinutes)} aria-invalid={minutes.invalid}
              onChange={(event) => minutes.setDraft(event.currentTarget.value)}
              onBlur={commitMinutes}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && !minutes.invalid) {
                  event.currentTarget.blur();
                }
              }}
            />
            min
          </label>
        )}
        {minutes.invalid && (
          <span role="alert">Enter 1–{maxInactiveMinutes} whole minutes. Still using {inactiveMinutes} min.</span>
        )}
      </div>
      <div className="user-paths-row user-paths-steps">
        {eventIds.map((id) => {
          // Keep the buttons in place between pointer down and click when blur commits.
          const label = stepLabel(id, minutes.value);
          return (
            <button
              type="button" className="filter-button filter-button-compact"
              key={id} data-testid={`user-paths-remove-${id}`}
              ref={id === "inactive" ? removeInactive : null}
              onBlur={id === "inactive" ? commitMinutes : undefined}
              aria-label={`Remove ${label}`} title={eventIds.length === 1 ? "Keep at least one step" : id}
              disabled={eventIds.length === 1}
              onClick={() => {
                if (id === "inactive") minutes.setDraft(null);
                onChange({ ...options, eventIds: eventIds.filter((step) => step !== id) });
              }}
            >{label} ×</button>
          );
        })}
        {atLimit ? <span>Remove a step to add another (max {maxUserPathEvents}).</span> : (
          <button
            type="button" className="filter-button filter-button-compact"
            data-testid="user-paths-add-step" aria-expanded={search !== null}
            onClick={() => setSearch(search === null ? "" : null)}
          >{search === null ? "+ Add step" : "Done"}</button>
        )}
      </div>
      {search !== null && !atLimit && (
        <div className="user-paths-picker" onKeyDown={(event) => {
          if (event.key === "Escape") setSearch(null);
        }}>
          <input
            type="search" autoFocus aria-label="Search steps" placeholder="Search by step or event ID"
            data-testid="user-paths-search" value={search} onChange={(event) => setSearch(event.currentTarget.value)}
          />
          <div className="user-paths-matches">
            {matches.length === 0 && <span role="status">No more steps match this search.</span>}
            {matches.map(({ id, label }) => (
              <button
                type="button" className="filter-button filter-button-compact"
                data-testid={`user-paths-add-${id}`} key={id} title={id}
                onClick={() => {
                  setSearch(null);
                  onChange({ ...options, eventIds: [...eventIds, id] });
                }}
              >+ {label}</button>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

export function UserPathsToolbar(props: Readonly<{
  minutes: InactiveMinutesDraft;
  controls: UserPathsControls;
  onChange: (controls: UserPathsControls) => void;
}>): JSX.Element {
  const { controls, onChange } = props;
  const { options, minimum } = controls;
  const [draft, setDraft] = useState(String(minimum));
  const invalid = parseAcceptedMinimumCount(draft) === undefined;
  function changeOptions(next: UserPathsOptions): void {
    const nodeId = controls.nodeId !== null && next.eventIds.includes(controls.nodeId) ? controls.nodeId : null;
    const edge = controls.edge;
    const keepEdge = edge !== null && next.eventIds.includes(edge.from) && next.eventIds.includes(edge.to)
      && (!next.collapseRepeats || edge.from !== edge.to);
    onChange({ ...controls, options: next, nodeId, edge: keepEdge ? edge : null });
  }

  return (
    <div className="user-paths-toolbar" data-testid="user-paths-controls">
      <StepPicker
        minutes={props.minutes} options={options} onChange={changeOptions}
        onPreset={({ eventIds, crossSessions, inactiveMinutes }) =>
          onChange({ ...controls, options: { ...options, eventIds, crossSessions, inactiveMinutes }, nodeId: null, edge: null })}
      />
      <div className="user-paths-row">
        <Choice
          label="Sessions" testId="user-paths-sessions" values={userPathSessions}
          labels={{ all: "All", first: "First only", later: "Later only" }}
          selected={options.sessions} onSelect={(sessions) => changeOptions({ ...options, sessions })}
        />
        <Choice
          label="Sign-in at entry" testId="user-paths-sign-in" values={userPathSignInStates}
          labels={{ all: "All", guest: "Guest", "signed-in": "Signed in" }}
          selected={options.signInState} onSelect={(signInState) => changeOptions({ ...options, signInState })}
        />
        <label>
          <input
            type="checkbox" checked={options.collapseRepeats} data-testid="user-paths-collapse"
            onChange={(event) => changeOptions({ ...options, collapseRepeats: event.currentTarget.checked })}
          />
          Collapse consecutive repeats
        </label>
        <Choice
          label="Count" testId="user-paths-metric" values={userPathMetrics}
          labels={{ people: "People", sessions: "Sessions", occurrences: "Occurrences" }}
          selected={controls.metric} onSelect={(metric) => onChange({ ...controls, metric })}
        />
        <label>
          Minimum per arrow
          <input
            type="text" inputMode="numeric" value={draft} aria-invalid={invalid} data-testid="user-paths-minimum"
            onChange={(event) => {
              const value = event.currentTarget.value;
              setDraft(value);
              const parsed = parseAcceptedMinimumCount(value);
              if (parsed !== undefined) onChange({ ...controls, minimum: parsed });
            }}
          />
        </label>
        {invalid && <span role="alert">Enter a positive whole number. Still showing arrows from {minimum}.</span>}
      </div>
    </div>
  );
}
