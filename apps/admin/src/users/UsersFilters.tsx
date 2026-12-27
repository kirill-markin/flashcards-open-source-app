import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import { getNormalizedSearchValue } from "../filters/userFilters";
import { firstLaunchSteps } from "../reports/firstLaunchFunnel/FirstLaunchFunnelSection";
import { firstLaunchFunnelStartDate } from "../reports/firstLaunchFunnel/query";
import { funnelConversionWindowDays } from "../reports/funnels/funnelConversionWindow";
import { ColumnFilter } from "../table/DataTable";
import {
  getNextDataTableSort,
  withDataTableFilter,
  type DataTableColumn,
  type DataTableFilter,
} from "../table/dataTableModel";
import {
  defaultMinimumStep,
  isDefaultUserFilter,
  mergedGuestColumnId,
  parseUsersListState,
  userFields,
  type UsersListState,
} from "./usersListState";
import { loadUsersEnumOptions } from "./usersQuery";
import { useUsersLookup, type UsersQueryContext } from "./useUsersLookup";

const commonFields = new Set(["user-id", "email", "kind", mergedGuestColumnId, "excluded", "created", "last-active", "platforms", "countries"]);
const funnelId = "main-funnel-step";
const moreId = "more";
const funnelLabel = "Minimum Main funnel step";

function optionLabel(value: string): string {
  return value === "" ? "(empty)" : value;
}

function filterSummary(filter: DataTableFilter | undefined): string {
  switch (filter?.kind) {
    case undefined: return "Any";
    case "text": return filter.contains;
    case "boolean": return filter.value ? "Yes" : "No";
    case "enum": return filter.values.map(optionLabel).join(", ");
    case "date": return `${filter.from ?? "Start"} – ${filter.to ?? "No end date"}`;
    case "number": return `${filter.min ?? "Min"} – ${filter.max ?? "Max"}`;
  }
}

function EnumPicker(props: UsersQueryContext & Readonly<{
  field: DataTableColumn<never>;
  selected: ReadonlyArray<string>;
  onChange: (filter: DataTableFilter) => void;
}>): JSX.Element {
  const { config, field, selected } = props;
  const [search, setSearch] = useState("");
  const load = useCallback((signal: AbortSignal) => loadUsersEnumOptions(config, field.id, signal), [config, field]);
  const options = useUsersLookup(props, load);
  const values = new Set([...(options.status === "ready" ? options.value : []), ...selected]);
  const query = getNormalizedSearchValue(search);
  const matches = [...values].filter((value) => getNormalizedSearchValue(optionLabel(value)).includes(query));

  return (
    <>
      <label className="filter-option-search">
        Search values
        <input type="search" value={search} onChange={(event) => setSearch(event.currentTarget.value)} />
      </label>
      {options.status === "loading" ? <span className="filter-option-empty" role="status">Loading options…</span> : null}
      {options.status === "error" ? (
        <div className="filter-error" role="alert" data-testid="users-enum-options-error">
          Could not load {field.label} options. {options.message}
          <button type="button" className="filter-button filter-button-compact"
            data-testid={`users-table-filter-${field.id}-retry`} onClick={options.retry}>Retry</button>
        </div>
      ) : null}
      {options.status === "ready" && matches.length === 0 ? <p className="filter-option-empty">No matching values.</p> : null}
      <div className="filter-option-list" data-testid={`users-table-filter-${field.id}`}>
        {matches.map((value) => {
          const checked = selected.includes(value);
          return (
            <label key={value} className={`filter-checkbox-option${checked ? " selected" : ""}`}>
              <input
                type="checkbox"
                value={value}
                checked={checked}
                onChange={() => props.onChange({
                  kind: "enum",
                  values: checked ? selected.filter((item) => item !== value) : [...selected, value],
                })}
              />
              <span>{optionLabel(value)}</span>
            </label>
          );
        })}
      </div>
    </>
  );
}

function FieldSearch(props: Readonly<{ onPick: (field: string) => void }>): JSX.Element {
  const [search, setSearch] = useState("");
  const query = getNormalizedSearchValue(search);
  const fields = userFields.filter(({ id, label }) => getNormalizedSearchValue(`${label} ${id}`).includes(query));
  return (
    <>
      <label className="filter-option-search">
        Search all fields
        <input type="search" data-testid="users-filter-search" value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && fields.length === 1) props.onPick(fields[0].id);
          }} />
      </label>
      {fields.length === 0 ? <p className="filter-option-empty">No matching fields.</p> : null}
      <div className="filter-option-list">
        {fields.map(({ id, label }) => (
          <button key={id} type="button" className="filter-checkbox-option"
            data-testid={`users-filter-pick-${id}`} onClick={() => props.onPick(id)}>{label}</button>
        ))}
      </div>
    </>
  );
}

type UsersFiltersProps = UsersQueryContext & Readonly<{
  state: UsersListState;
  isLoading: boolean;
  onChange: (state: UsersListState, delayMs: number) => void;
}>;

function FieldEditor(props: UsersFiltersProps & Readonly<{ field: DataTableColumn<never> }>): JSX.Element {
  const { field, state, onChange } = props;
  const { table } = state;
  const filter = table.filters[field.id];
  const sort = table.sort?.columnId === field.id ? table.sort : null;

  function update(value: DataTableFilter | null): void {
    const delayMs = value?.kind === "text" || value?.kind === "number" ? 300 : 0;
    onChange({ ...state, table: withDataTableFilter(table, field.id, value) }, delayMs);
  }

  return (
    <>
      <div className="filter-popover-header">
        <span>{field.label}</span>
        <span>{filterSummary(filter)}</span>
      </div>
      {field.kind === "enum" || field.kind === "enum-list" ? (
        <EnumPicker config={props.config} onTerminalAdminError={props.onTerminalAdminError}
          field={field} selected={filter?.kind === "enum" ? filter.values : []} onChange={update} />
      ) : (
        <ColumnFilter testId={`users-table-filter-${field.id}`} column={field}
          filter={filter} enumOptions={[]} server={null} onChange={update} />
      )}
      <div className="filter-popover-actions">
        <button type="button" className="filter-button filter-button-compact" data-testid={`users-filter-sort-${field.id}`}
          onClick={() => onChange({ ...state, table: { ...table, sort: getNextDataTableSort(sort, field.id), page: 0 } }, 0)}>
          {sort === null ? "Sort ascending" : sort.direction === "asc" ? "Sort descending" : "Clear sort"}
        </button>
        <button type="button" className="filter-button filter-button-compact" aria-disabled={filter === undefined}
          data-testid={`users-table-filter-${field.id}-clear`} onClick={() => {
            if (filter !== undefined) update(null);
          }}>Clear filter</button>
      </div>
    </>
  );
}

function FunnelPicker(props: UsersFiltersProps): JSX.Element {
  const { state, onChange } = props;
  return (
    <>
      <div className="filter-popover-header">{funnelLabel}</div>
      <p className="filter-option-empty">
        Reached this step or further within {funnelConversionWindowDays} days of first launch.
        Includes all eligible first launches since {firstLaunchFunnelStartDate}, even if the window is still open.
        Funnel progress updates every 10 minutes. Choose Any to include users regardless of progress.
      </p>
      <div className="filter-option-list" role="radiogroup" aria-label={funnelLabel}>
        {[{ id: null, label: "Any" }, ...firstLaunchSteps].map(({ id, label }) => (
          <label key={id ?? "any"} className={`filter-checkbox-option${state.minimumStep === id ? " selected" : ""}`}>
            <input type="radio" name="main-funnel-step" value={id ?? "any"}
              data-testid={`users-funnel-${id ?? "any"}`} checked={state.minimumStep === id}
              onChange={() => onChange({ table: { ...state.table, page: 0 }, minimumStep: id }, 0)} />
            {label}
          </label>
        ))}
      </div>
    </>
  );
}

export function UsersFilters(props: UsersFiltersProps): JSX.Element {
  const { state, onChange } = props;
  const { table, minimumStep } = state;
  const [open, setOpen] = useState<string | null>(null);
  const panel = useRef<HTMLElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const editor = useRef<HTMLDivElement>(null);
  const step = firstLaunchSteps.find(({ id }) => id === minimumStep);
  const field = userFields.find(({ id }) => id === open);
  const sorted = userFields.find(({ id }) => id === table.sort?.columnId);

  useLayoutEffect(() => {
    if (open === null) return;
    const popover = editor.current;
    if (popover === null) return;
    popover.style.left = `min(${trigger.current?.offsetLeft ?? 0}px, max(0px, 100% - 370px))`;
    popover.querySelector<HTMLElement>("input:checked, input:not([type=radio]), select")?.focus();
  }, [open]);

  useEffect(() => {
    if (open === null) return;
    function closeOutside(event: Event): void {
      if (event.target instanceof Node && !panel.current?.contains(event.target)) setOpen(null);
    }
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
    };
  }, [open]);

  function closeEditor(): void {
    setOpen(null);
    const target = trigger.current?.isConnected ? trigger.current : moreButton.current;
    target?.focus();
  }

  function button(id: string, label: string, summary: string, changed: boolean): JSX.Element {
    const name = `${label}: ${summary}`;
    const expanded = open === id || (id === moreId && field !== undefined
      && !commonFields.has(field.id) && table.filters[field.id] === undefined);
    return (
      <button key={id} ref={id === moreId ? moreButton : undefined} type="button" className={`filter-menu-button${expanded ? " active" : ""}${changed ? " filtered" : ""}`}
        aria-expanded={expanded} aria-label={name} title={name} data-testid={`users-filter-${id}`}
        aria-controls={expanded ? "users-filter-editor" : undefined}
        onClick={(event) => {
          trigger.current = event.currentTarget;
          setOpen(open === id ? null : id);
        }}>
        {changed ? <span className="filter-menu-dot" aria-hidden="true" /> : null}
        {id === funnelId || id === mergedGuestColumnId ? name : label}
      </button>
    );
  }

  return (
    <section className="filter-panel users-filters" aria-label="User filters" ref={panel} data-testid="users-filters"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open !== null) {
          event.preventDefault();
          closeEditor();
        }
      }}>
      <div className="filter-bar">
        <h2 className="eyebrow">Filters</h2>
        {userFields.filter(({ id }) => commonFields.has(id) || table.filters[id] !== undefined).map(({ id, label }) => (
          button(id, label, filterSummary(table.filters[id]), !isDefaultUserFilter(id, table.filters[id]))
        ))}
        {button(funnelId, funnelLabel, step?.label ?? "Any", minimumStep !== defaultMinimumStep)}
        {button(moreId, "More filters", "Search all fields", false)}
        <button className="filter-button filter-button-reset-all" type="button" data-testid="users-table-clear-filters"
          onClick={() => {
            setOpen(null);
            onChange({ table: { ...table, filters: {}, page: 0 }, minimumStep: null }, 0);
          }}>Clear all filters</button>
        <button className="filter-button filter-button-reset-all" type="button" data-testid="users-reset"
          onClick={() => {
            setOpen(null);
            onChange(parseUsersListState(new URLSearchParams()), 0);
          }}>Reset all</button>
        {sorted === undefined ? null : (
          <button className="filter-button filter-button-reset-all" type="button" data-testid="users-clear-sort"
            aria-label={`Clear sort by ${sorted.label}`}
            onClick={() => {
              setOpen(null);
              onChange({ ...state, table: { ...table, sort: null, page: 0 } }, 0);
            }}>
            {sorted.label} {table.sort?.direction === "asc" ? "↑" : "↓"} ×
          </button>
        )}
        <span className={`filter-status${props.isLoading ? " active" : ""}`} role="status">
          {props.isLoading ? "Updating" : ""}
        </span>
      </div>
      {open === null ? null : (
        <div key={open} ref={editor} className="filter-popover" id="users-filter-editor">
          <div className="filter-popover-content">
            {open === moreId ? <FieldSearch onPick={setOpen} /> : null}
            {open === funnelId ? <FunnelPicker {...props} /> : null}
            {field === undefined ? null : <FieldEditor {...props} field={field} />}
            <button type="button" className="filter-button filter-button-compact" onClick={closeEditor}
              data-testid="users-filter-done">Done</button>
          </div>
        </div>
      )}
    </section>
  );
}
